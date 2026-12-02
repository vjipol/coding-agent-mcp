/**
 * Custom user-defined model providers (plugin v1.0).
 *
 * The human fills models.json (in the plugin data dir); each entry describes
 * an OpenAI-compatible endpoint. The main agent then picks a model by NAME in
 * agent/chat calls and requests go to that endpoint with its Bearer key.
 *
 * Key protection (Windows): models.sealed holds the DPAPI-encrypted config
 * (CurrentUser scope — decryptable only by this Windows account). Tools:
 *   seal_models  — encrypt models.json → models.sealed, then REMOVE the plaintext
 *   unseal_models — decrypt back to models.json for editing
 * Keys are never logged and never returned by list_models.
 *
 * File precedence: models.sealed (encrypted) > models.json (plaintext).
 */

import { existsSync, readFileSync, writeFileSync, unlinkSync, renameSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const pluginRoot = dirname(dirname(fileURLToPath(import.meta.url)));
// ZCode sets ZCODE_PLUGIN_DATA for MCP servers — the data dir survives plugin
// reinstalls, unlike the plugin folder itself. Fall back to the plugin root.
const dataDir = process.env.ZCODE_PLUGIN_DATA || process.env.CLAUDE_PLUGIN_DATA || pluginRoot;
export const PLAIN_PATH = join(dataDir, 'models.json');
export const SEALED_PATH = join(dataDir, 'models.sealed');
const EXAMPLE_PATH = join(pluginRoot, 'models.example.json');

const RESERVED = new Set(['swift', 'qwen36', 'stop_llama']);
const NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i;

let cache = null;          // name -> cfg (includes apiKey; never leaves this module)
let cacheErr = null;

function dpapiPs(script) {
  // Base64-encoded PowerShell command: no quoting hell with !-paths and keys.
  const enc = Buffer.from(script, 'utf16le').toString('base64');
  const r = spawnSync('powershell.exe', ['-NoProfile', '-EncodedCommand', enc], { windowsHide: true, timeout: 30000 });
  if (r.status !== 0) throw new Error(`DPAPI ${r.stderr?.toString().slice(0, 200) || 'failed'}`);
  return r.stdout.toString('utf8').trim();
}

function dpapiProtectFile(path) {
  return dpapiPs(`Add-Type -AssemblyName System.Security; $b=[Text.Encoding]::UTF8.GetBytes([IO.File]::ReadAllText('${path}')); [IO.File]::WriteAllText('${path}.dpapi', [Convert]::ToBase64String([System.Security.Cryptography.ProtectedData]::Protect($b, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)))`);
}

function dpapiUnprotectFile(path) {
  return dpapiPs(`Add-Type -AssemblyName System.Security; $b=[Convert]::FromBase64String([IO.File]::ReadAllText('${path}')); [IO.File]::WriteAllText('${path}.plain', [Text.Encoding]::UTF8.GetString([System.Security.Cryptography.ProtectedData]::Unprotect($b, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)))`);
}

function validateEntry(e, i) {
  const where = `models.json[${i}]`;
  if (!e || typeof e !== 'object') throw new Error(`${where}: must be an object`);
  const name = String(e.name ?? '').trim();
  if (!NAME_RE.test(name)) throw new Error(`${where}: "name" must match ${NAME_RE}`);
  if (RESERVED.has(name.toLowerCase()) || name.toLowerCase().startsWith('inkling')) throw new Error(`${where}: name "${name}" collides with a built-in engine`);
  const baseUrl = String(e.baseUrl ?? '').trim().replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(baseUrl)) throw new Error(`${where}: "baseUrl" must be an http(s) URL`);
  const modelId = String(e.modelId ?? '').trim();
  if (!modelId) throw new Error(`${where}: "modelId" is required`);
  return {
    name,
    baseUrl,
    apiKey: typeof e.apiKey === 'string' ? e.apiKey : '',
    modelId,
    contextLength: Number(e.contextLength) > 0 ? Number(e.contextLength) : null,
    maxTokens: Number(e.maxTokens) > 0 ? Number(e.maxTokens) : 16384,
    timeoutMs: Number(e.timeoutMs) > 0 ? Number(e.timeoutMs) : 600000,
    thinking: e.thinking === undefined ? true : e.thinking === true,   // thinking-capable model?
    extraBody: (e.extraBody && typeof e.extraBody === 'object' && !Array.isArray(e.extraBody)) ? e.extraBody : {},
    headers: (e.headers && typeof e.headers === 'object' && !Array.isArray(e.headers)) ? Object.fromEntries(Object.entries(e.headers).map(([k, v]) => [String(k), String(v)])) : {},
  };
}

function ensurePlaceholder() {
  if (!existsSync(PLAIN_PATH) && !existsSync(SEALED_PATH)) {
    writeFileSync(PLAIN_PATH, JSON.stringify({ models: [] }, null, 2) + '\n', 'utf8');
  }
  if (!existsSync(EXAMPLE_PATH)) {
    writeFileSync(EXAMPLE_PATH, JSON.stringify({
      models: [
        {
          name: 'my-provider',
          baseUrl: 'https://api.example.com/v1',
          apiKey: 'sk-...',
          modelId: 'their-model-id',
          contextLength: 131072,
          maxTokens: 8192,
          timeoutMs: 600000,
          thinking: true,
          extraBody: {},
          headers: {},
        },
      ],
    }, null, 2) + '\n', 'utf8');
  }
}

/** Load (once per process) and validate the custom model registry. */
export function loadCustomModels() {
  if (cache) return cache;
  cacheErr = null;
  cache = new Map();
  try {
    ensurePlaceholder();
    let raw;
    let source;
    if (existsSync(SEALED_PATH)) {
      dpapiUnprotectFile(SEALED_PATH);
      raw = readFileSync(SEALED_PATH + '.plain', 'utf8');
      unlinkSync(SEALED_PATH + '.plain');
      source = SEALED_PATH;
    } else if (existsSync(PLAIN_PATH)) {
      raw = readFileSync(PLAIN_PATH, 'utf8');
      source = PLAIN_PATH;
    } else {
      return cache;
    }
    const parsed = JSON.parse(raw);
    const list = Array.isArray(parsed) ? parsed : parsed.models;
    if (!Array.isArray(list)) throw new Error(`${source}: expected {"models": [...]} or a top-level array`);
    list.forEach((e, i) => {
      const cfg = validateEntry(e, i);
      if (cache.has(cfg.name)) throw new Error(`${source}: duplicate model name "${cfg.name}"`);
      cache.set(cfg.name, cfg);
    });
  } catch (error) {
    cache = new Map();
    cacheErr = String(error?.message ?? error);
    console.error(`[strata-mcp] custom models: ${cacheErr}`);
  }
  return cache;
}

export function findCustomModel(name) {
  loadCustomModels();
  return cache.get(String(name ?? '').trim()) ?? null;
}

export function customModelsError() { return cacheErr; }

/** Names + metadata WITHOUT keys — safe for tool results. */
export function listCustomModelsSafe() {
  loadCustomModels();
  return [...cache.values()].map(({ name, baseUrl, modelId, contextLength, maxTokens, thinking }) => ({
    name, baseUrl, modelId, contextLength, maxTokens, thinking,
  }));
}

/** seal: encrypt plaintext → models.sealed, then remove the plaintext file. */
export function sealModels() {
  if (!existsSync(PLAIN_PATH)) return { sealed: false, reason: 'models.json not found (nothing to seal)' };
  JSON.parse(readFileSync(PLAIN_PATH, 'utf8'));   // refuse to seal broken JSON
  dpapiProtectFile(PLAIN_PATH);
  renameSync(PLAIN_PATH + '.dpapi', SEALED_PATH);
  unlinkSync(PLAIN_PATH);                          // the plaintext is the point
  cache = null;
  return { sealed: true, sealedPath: SEALED_PATH, plainRemoved: true };
}

/** unseal: decrypt models.sealed back to models.json for human editing. */
export function unsealModels() {
  if (!existsSync(SEALED_PATH)) return { unsealed: false, reason: 'models.sealed not found' };
  dpapiUnprotectFile(SEALED_PATH);
  writeFileSync(PLAIN_PATH, readFileSync(SEALED_PATH + '.plain', 'utf8'), 'utf8');
  unlinkSync(SEALED_PATH + '.plain');
  unlinkSync(SEALED_PATH);
  cache = null;
  return { unsealed: true, plainPath: PLAIN_PATH };
}

export function resetCustomModelsCache() { cache = null; }
export function customDataDir() { return dataDir; }
