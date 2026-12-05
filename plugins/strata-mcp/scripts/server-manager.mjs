/**
 * Strata server lifecycle manager.
 *
 * The Strata stack is: strata-desktop.exe → host server (node index.mjs, owns the
 * OpenAI-compatible API on :47831) → Control (python, G:\Strata\control) → engine
 * (strata.exe under Control's owner runtime). "Starting the server" here means
 * spawning the host server, then asking it (POST /api/native/operations) to load
 * the model, then waiting until /v1/models lists it.
 */

import { spawn } from 'node:child_process';
import { findCustomModel, customDataDir } from './custom-models.mjs';
import { appendFileSync, closeSync, existsSync, openSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import * as pathModule from 'node:path';
import { fileURLToPath } from 'node:url';

const API_URL = process.env.STRATA_API_URL || 'http://127.0.0.1:47831';
const MODEL_ID = process.env.STRATA_MODEL_ID || 'swift-iq2_xs';
const NODE_EXE = process.env.STRATA_NODE_EXE || 'G:\\Strata\\node\\node.exe';
const HOST_INDEX = process.env.STRATA_HOST_INDEX || 'G:\\Strata\\host\\server\\index.mjs';
const HOST_PORT = process.env.STRATA_HOST_PORT || '47831';
const LOG_FILE = process.env.STRATA_HOST_LOG
  || join(dirname(dirname(fileURLToPath(import.meta.url))), 'strata-host.log');
const PID_FILE = `${LOG_FILE}.pid`;

/* --- Inkling-2-Mini (second model, standalone via `strata launch`) --------- */
const INKLING_URL = process.env.STRATA_INKLING_URL || 'http://127.0.0.1:47832';
const INKLING_MODEL_ID = process.env.STRATA_INKLING_MODEL || 'inkling-2-mini-sq-10';
const STRATA_PY = process.env.STRATA_PY
  || 'C:\\Users\\User\\AppData\\Local\\Strata\\terminal\\0.1.65\\strata.py';
const INKLING_PORT = process.env.STRATA_INKLING_PORT || '47832';

/** Inkling presets (all: kv=k8v4, parallel 1, gpu 0, port 47832; experts stay in VRAM):
 *   Inkling 64k   — 4.41 GiB experts in VRAM (52%), fastest
 *   Inkling 128k  — 3.66 GiB (43%), the working default
 *   Inkling 256k v2 — 2.40 GiB (28%), 256k ctx, vision on CPU (personal tasks)
 *   Inkling 256k nv — 2.40 GiB, 256k ctx, no vision */
function inklingPreset(name) {
  const key = String(name || '').toLowerCase();
  if (key.includes('64k')) return 'Inkling 64k';
  if (key.includes('256k')) return 'sq-10-256k';   // original 256k personal preset
  return 'Inkling 128k';   // 'inkling' and 'inkling-128k' — the working default
}
// The host's own engine-start ceiling is 900 s; give the poll a little more.
const START_TIMEOUT_MS = Number(process.env.STRATA_START_TIMEOUT_S || 960) * 1000;
const POLL_MS = 2000;
const AGENT_CHAT_TIMEOUT_MS = 600000; // 10 minutes for agent chat completions

let spawnedHost = null;   // our own child process (null when the API was already up)
let startPromise = null;  // singleton so concurrent tool calls share one start

async function fetchJson(path, { timeoutMs = 3000, method = 'GET', body } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${API_URL}${path}`, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* non-JSON error page */ }
    return { ok: res.ok, status: res.status, json, text };
  } finally {
    clearTimeout(timer);
  }
}

/** Is the OpenAI-compatible API up, and which models does it list? */
export async function checkHealth(timeoutMs = 3000) {
  try {
    const { ok, json } = await fetchJson('/v1/models', { timeoutMs });
    if (!ok) return { up: false, modelReady: false, models: [] };
    const models = (json?.data ?? []).map(m => m.id);
    return { up: true, modelReady: models.includes(MODEL_ID), models };
  } catch {
    return { up: false, modelReady: false, models: [] };
  }
}

/** Native layer state: instances + running jobs (load/unload operations).
 * The first /api/native call after a host start runs a heavy refresh (~15-20 s:
 * hardware probe + Control CLI), so the default timeout is generous. */
export async function getNativeState(timeoutMs = 20000) {
  try {
    const { ok, json } = await fetchJson('/api/native', { timeoutMs });
    if (!ok) return null;
    return {
      instances: (json?.instances ?? []).map(i => ({
        id: i.id, model: i.model, label: i.label, status: i.status,
        phase: i.phase, port: i.port, loadedAt: i.loadedAt, error: i.error,
      })),
      jobs: (json?.jobs ?? [])
        .filter(j => j.state === 'running' || j.state === 'error')
        .map(j => ({ id: j.id, kind: j.kind, state: j.state, summary: j.summary, error: j.error })),
    };
  } catch {
    return null;
  }
}

function hostEnv() {
  // The preload forces windowsHide on every child the host spawns; without it
  // each nvidia-smi / python CLI call flashes a console window because the host
  // itself runs console-less. Applied via NODE_OPTIONS — no Strata files change.
  // Forward slashes: node eats backslashes in NODE_OPTIONS as escapes.
  const preload = join(dirname(fileURLToPath(import.meta.url)), 'hide-child-windows.cjs')
    .replace(/\\/g, '/');
  const nodeOptions = [process.env.NODE_OPTIONS, `--require "${preload}"`].filter(Boolean).join(' ');
  return {
    ...process.env,
    STRATA_PORT: HOST_PORT,
    STRATA_REAL_ENGINE: '1',   // without this the host runs a simulated engine
    STRATA_NO_ACQUIRE: '1',
    NODE_OPTIONS: nodeOptions,
  };
}

function spawnHost() {
  if (!existsSync(NODE_EXE)) throw new Error(`Strata node runtime not found: ${NODE_EXE}`);
  if (!existsSync(HOST_INDEX)) throw new Error(`Strata host entry not found: ${HOST_INDEX}`);
  const out = openSync(LOG_FILE, 'a');   // host stdout+stderr go to the log fd
  // cmd.exe wrapper: with windowsHide it owns a hidden console which the whole
  // chain (node host → Control python → owner runtime → engine, nvidia-smi)
  // inherits, so no child ever allocates its own (flashing) console window.
  // Quoting: cmd /s /c strips the outer quote pair it is given, so a quoted
  // path must arrive as ""a b" "c d""; paths without spaces go bare.
  const q = value => /\s/.test(value) ? `"${value}"` : value;
  const cmdline = /\s/.test(NODE_EXE) || /\s/.test(HOST_INDEX)
    ? `"${q(NODE_EXE)} ${q(HOST_INDEX)}"`
    : `${NODE_EXE} ${HOST_INDEX}`;
  const child = spawn('cmd.exe', ['/d', '/s', '/c', cmdline], {
    cwd: dirname(HOST_INDEX),
    env: hostEnv(),
    stdio: ['ignore', out, out],
    windowsVerbatimArguments: true,        // the cmdline above is already cmd-ready
    // NOTE: no `detached` here. On Windows detached maps to DETACHED_PROCESS,
    // which fights windowsHide (mutually exclusive flags): cmd.exe ends up with
    // NO console and the python/console children it spawns then get a brand-new
    // VISIBLE console (the flashing-window bug). Survival after this process
    // exits is inherent on Windows — nothing auto-kills the tree.
    windowsHide: true,
  });
  child.unref();
  closeSync(out);                          // our copy of the fd can close; the child keeps its own
  spawnedHost = child;
  writePidFile(child.pid);
  appendFileSync(LOG_FILE, `\n[strata-mcp] spawned host (cmd wrapper pid=${child.pid}) at ${new Date().toISOString()}\n`);
  return child;
}

async function waitFor(predicate, timeoutMs, label) {
  const deadline = Date.now() + (timeoutMs || START_TIMEOUT_MS);
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await new Promise(r => setTimeout(r, POLL_MS));
  }
  throw new Error(`Timed out after ${Math.round((timeoutMs || START_TIMEOUT_MS) / 1000)} s waiting for ${label}`);
}

function killOrphansEnabled() {
  return process.env.STRATA_KILL_ORPHANS !== '0';
}

/* --- pidfile: the host we spawn must be stoppable by later MCP processes --- */

function readPidFile() {
  try {
    const data = JSON.parse(readFileSync(PID_FILE, 'utf8'));
    return typeof data.pid === 'number' ? data : null;
  } catch {
    return null;
  }
}

function writePidFile(pid) {
  try {
    writeFileSync(PID_FILE, JSON.stringify({ pid, spawnedAt: new Date().toISOString(), port: HOST_PORT }));
  } catch { /* best effort */ }
}

function clearPidFile() {
  try { rmSync(PID_FILE, { force: true }); } catch { /* best effort */ }
}

async function pidAlive(pid) {
  return new Promise(resolve => {
    // The recorded pid is the cmd.exe wrapper; any live process with that pid
    // from our launcher family means the stack is still ours and running.
    const proc = spawn('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    proc.stdout?.on('data', d => { out += d; });
    proc.on('exit', () => resolve(/"(cmd|node)\.exe"/i.test(out)));
    proc.on('error', () => resolve(false));
  });
}

/** Tree-kill a pid and its children (host → Control → engine). */
async function killTree(pid) {
  await new Promise(resolve => {
    const kill = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    kill.on('exit', resolve);
    kill.on('error', resolve);
  });
}

/**
 * When the API is down but an engine process survived (the desktop host died
 * without taking its engine with it), the host refuses every load with
 * "A Strata server is already running outside this UI". A stranded engine also
 * holds ~22 GB of RAM, so the only way auto-start can recover is to stop it.
 *
 * Kill scope is deliberately narrow: the exact image name "strata.exe" only.
 * Nothing else is ever touched (the user's own servers — transfer-server,
 * strata-desktop, shells — are not console images and are outside this filter;
 * taskkill /T also walks downward from a pid, never up to unrelated processes).
 */
async function killOrphanEngines() {
  const tasklist = await new Promise(resolve => {
    const proc = spawn('tasklist', ['/FI', 'IMAGENAME eq strata.exe', '/FO', 'CSV', '/NH'], { windowsHide: true });
    let out = '';
    proc.stdout.on('data', d => { out += d; });
    proc.on('exit', () => resolve(out));
    proc.on('error', () => resolve(''));
  });
  const pids = tasklist.split('\n')
    .map(line => line.trim())
    .filter(line => line.startsWith('"strata.exe"'))
    .map(line => line.split('","')[1])
    .filter(Boolean);
  if (!pids.length) return [];
  for (const pid of pids) {
    await new Promise(resolve => {
      const kill = spawn('taskkill', ['/PID', String(pid).replace(/"/g, ''), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      kill.on('exit', resolve);
      kill.on('error', resolve);
    });
  }
  // Let the GPU/RAM actually free up before the new engine claims it.
  await new Promise(r => setTimeout(r, 3000));
  return pids;
}

/**
 * Single entry point for "make the model servable". Idempotent and job-aware:
 * the host auto-loads the last model on startup (STRATA_REAL_ENGINE=1), so a
 * load job may already be running — in that case we wait instead of posting a
 * second (rejected) load.
 */
export async function ensureReady(waitMs = START_TIMEOUT_MS) {
  let loadPosted = false;
  return waitFor(async () => {
    let state = null;
    for (let attempt = 0; attempt < 3 && !state; attempt++) {
      state = await getNativeState(20000);
      if (!state) await new Promise(r => setTimeout(r, 3000));
    }
    if (!state) return false;                       // host still warming up

    const mine = state.instances.find(i => i.model === MODEL_ID);
    if (mine?.status === 'ready') return mine;
    if (mine?.status === 'error') throw new Error(`Engine instance error: ${mine.error ?? 'unknown'}`);

    const loadJobRunning = state.jobs.some(j => j.kind === 'load' && j.state === 'running');
    if (!mine && !loadJobRunning && !loadPosted) {
      loadPosted = true;
      const started = await fetchJson('/api/native/operations', {
        method: 'POST',
        timeoutMs: 10000,
        body: { kind: 'load', args: { model: MODEL_ID } },
      }).catch(() => null);
      if (!started?.ok) loadPosted = false;         // transient: allow another try
      else if (started.json?.error?.message) loadPosted = false;
    }
    return false;
  }, waitMs, `${MODEL_ID} ready`);
}

/**
 * Bring the whole stack up. Safe to call when it is already running.
 * Returns { action, health, hostPid }.
 */
export async function startServer({ waitMs = START_TIMEOUT_MS } = {}) {
  const before = await checkHealth();
  if (before.up && before.modelReady) return { action: 'already-running', health: before, hostPid: spawnedHost?.pid ?? null };

  if (startPromise) return startPromise;
  startPromise = (async () => {
    let action = 'started-host';
    let health = before;
    let killedOrphans = [];
    if (!before.up) {
      // A host we spawned earlier (another MCP process) may still be booting.
      const previous = readPidFile();
      const previousAlive = previous ? await pidAlive(previous.pid) : false;
      if (previousAlive) {
        const up = await waitFor(async () => {
          const h = await checkHealth(3000);
          return h.up ? h : false;
        }, 60_000, 'existing host server API').catch(() => null);
        if (up) {
          action = 'adopted-host';
          health = up;
        } else {
          await killTree(previous.pid);   // wedged host from an earlier run
          clearPidFile();
          await new Promise(r => setTimeout(r, 2000));
        }
      }
      health = health.up ? health : await checkHealth();
      if (!health.up) {
        if (killOrphansEnabled()) killedOrphans = await killOrphanEngines();
        spawnHost();
        health = await waitFor(async () => {
          const h = await checkHealth(3000);
          return h.up ? h : false;
        }, 60_000, 'host server API');
      }
    } else {
      action = 'loaded-model';   // host up, model missing
    }
    await ensureReady(AGENT_CHAT_TIMEOUT_MS);
    const final = await checkHealth();
    return { action, health: final, hostPid: spawnedHost?.pid ?? readPidFile()?.pid ?? null, killedOrphans };
  })().finally(() => { startPromise = null; });

  return startPromise;
}

/** Stop the host this MCP server spawned (this process or an earlier one).
 * A stack started by Strata Desktop is left alone. */
export async function stopServer() {
  const recorded = readPidFile();
  const pid = spawnedHost?.pid ?? recorded?.pid ?? null;
  if (!pid) {
    return { stopped: false, reason: 'No host was spawned by this MCP server; the running stack belongs to Strata Desktop.' };
  }
  const alive = await pidAlive(pid);
  spawnedHost = null;
  clearPidFile();
  if (!alive) return { stopped: false, reason: `Recorded host pid ${pid} is not running any more.` };
  await killTree(pid);
  // The engine runs under Control's owner runtime; give the tree a moment, then
  // sweep any engine process that outlived its host.
  await new Promise(r => setTimeout(r, 3000));
  if (killOrphansEnabled()) await killOrphanEngines();
  return { stopped: true, pid };
}

/** Everything server_health needs. */
export async function getStatus() {
  const health = await checkHealth();
  const native = health.up ? await getNativeState() : null;
  const pid = spawnedHost?.pid ?? readPidFile()?.pid ?? null;
  return {
    api: { url: API_URL, up: health.up },
    model: { id: MODEL_ID, ready: health.modelReady, listed: health.models },
    instances: native?.instances ?? [],
    jobs: native?.jobs ?? [],
    host_spawned_by_mcp: pid ? { pid, log: LOG_FILE } : null,
  };
}

/* ==========================================================================
 * Inkling-2-Mini (strata-inkling.exe, launched via `strata launch --preset`)
 * Standalone stack: python serve.server owns the HTTP port, engine talks stdin.
 * Presets (both: 256k ctx, kv=k8v4, 2.40 GiB experts in VRAM, port 47832):
 *   - "Inkling 256k nv" — no vision  (tested)
 *   - "Inkling 256k v2" — vision on CPU
 * ========================================================================== */

let inklingStarting = null;   // singleton for concurrent inkling starts

/** Is the Inkling API up, and which model does it list? */
export async function checkInklingHealth(timeoutMs = 3000) {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const res = await fetch(`${INKLING_URL}/v1/models`, { signal: controller.signal });
    clearTimeout(timer);
    if (!res.ok) return { up: false, modelReady: false };
    const json = await res.json();
    const ids = (json?.data ?? []).map(m => m.id);
    return { up: true, modelReady: ids.includes(INKLING_MODEL_ID), models: ids };
  } catch {
    return { up: false, modelReady: false };
  }
}

function runStrataCli(args, timeoutMs = 300000) {
  // Same hidden-console trick as the host: cmd owns the console, python inherits
  // it, so no child flashes a window.
  const cmdline = `${q('python')} ${q(STRATA_PY)} ${args}`;
  return new Promise((resolve) => {
    const proc = spawn('cmd.exe', ['/d', '/s', '/c', cmdline], {
      cwd: dirname(STRATA_PY),
      env: { ...process.env },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsVerbatimArguments: true,
      windowsHide: true,
      timeout: timeoutMs,
    });
    let out = '', err = '';
    proc.stdout.on('data', d => { out += d; });
    proc.stderr.on('data', d => { err += d; });
    proc.on('exit', code => resolve({ code, out, err }));
    proc.on('error', e => resolve({ code: -1, out, err: String(e) }));
  });
}

function q(value) { return /\s/.test(value) ? `"${value}"` : value; }

/* --- Inkling supervisor pidfile ------------------------------------------- */
const INKLING_PID_FILE = join(dirname(dirname(fileURLToPath(import.meta.url))), 'strata-inkling-cli.pid');
const INKLING_LOG_FILE = join(dirname(dirname(fileURLToPath(import.meta.url))), 'inkling-supervisor.log');

function readInklingPidFile() {
  try {
    const data = JSON.parse(readFileSync(INKLING_PID_FILE, 'utf8'));
    return typeof data.pid === 'number' ? data : null;
  } catch { return null; }
}

function writeInklingPidFile(pid, preset) {
  try { writeFileSync(INKLING_PID_FILE, JSON.stringify({ pid, preset, startedAt: new Date().toISOString(), port: INKLING_PORT })); } catch { /* best effort */ }
}

function clearInklingPidFile() {
  try { rmSync(INKLING_PID_FILE, { force: true }); } catch { /* best effort */ }
}

/** Which Inkling preset is currently serving? serve.server writes a ready-file
 * named launch-<preset-slug>-<hash>.ready.json per start; newest wins. */
function currentInklingPresetSlug() {
  const runtime = 'C:\\Users\\User\\AppData\\Local\\Strata\\runtime';
  try {
    const files = readdirSync(runtime)
      .filter(f => f.startsWith('launch-') && f.endsWith('.ready.json'))
      .map(f => ({ f, m: statSync(join(runtime, f)).mtimeMs }))
      .sort((a, b) => b.m - a.m);
    if (!files.length) return null;
    const m = files[0].f.match(/^launch-(.+)-[0-9a-f]{32}\.ready\.json$/);
    return m ? m[1] : null;
  } catch { return null; }
}

const slug = s => String(s || '').toLowerCase().replace(/\s+/g, '-');

/** Bring Inkling up. preset: which context preset to launch (default: 128k).
 * VRAM note: swift and inkling cannot share the 8 GB card at the same time.
 *
 * ROOT CAUSE FOUND (engine 0.1.65 on hybrid graphics): passing tuning flags
 * (--kv k8v4, --vram-experts-gb>0, --gpus, --ep-split) switches the engine
 * from the stable single-GPU InkCUDA runner (auto expert placement + auto
 * context sizing) to the broken inkling2-ep dual-GPU path, which treats the
 * AMD iGPU as a fake second card and segfaults on prefill > ~40 tokens.
 * Fix: launch presets CLEAN — no tuning flags; the preset's own choices are
 * correct (verified 12/12 + 8/8 + 8/8 on 256k/128k/64k).
 *
 * The CLI supervisor is spawned DETACHED with NUL stdin and kept alive: it
 * owns serve.server, which owns the engine via stdin (--owner-fd 0). If the
 * supervisor's stdin closed, serve would self-terminate within ~30 s — so it
 * must live as long as the engine does. */
export async function startInkling({ waitMs = 420000, preset } = {}) {
  const presetName = preset || inklingPreset('inkling');
  const before = await checkInklingHealth();
  if (before.up && before.modelReady) {
    const current = currentInklingPresetSlug();
    if (current === slug(presetName)) return { action: 'already-running', health: before, preset: presetName };
    // A different Inkling preset is serving — restart it under the requested one.
  }

  if (inklingStarting) return inklingStarting;
  inklingStarting = (async () => {
    const swift = await checkHealth();
    const warning = swift.modelReady
      ? `Swift (swift-iq2_xs) is loaded and holds most of the 8 GB VRAM — Inkling may fail to fit. Stop Swift first if it errors.`
      : null;

    // Cross-process coordination: another MCP process may have just launched
    // the same preset (its supervisor is alive and young). Adopt it and wait —
    // killing it would start a launch war (each process stopping the other's
    // engine mid-load: repeated console windows, model reload churn, and in
    // the worst case system-wide process-creation failures).
    const stale = readInklingPidFile();
    if (stale && await pidAlive(stale.pid)) {
      const startedAt = Date.parse(stale.startedAt || 0) || 0;
      const young = (Date.now() - startedAt) < 300000;   // supervisor younger than 5 min
      const samePreset = !stale.preset || slug(stale.preset) === slug(presetName);
      if (young && samePreset) {
        try {
          const health = await waitFor(async () => {
            const h = await checkInklingHealth(4000);
            return h.modelReady ? h : false;
          }, waitMs, `Inkling API (adopted supervisor pid=${stale.pid})`);
          return { action: 'adopted-start', health, warning, preset: presetName, supervisor_pid: stale.pid };
        } catch {
          // Adopted supervisor never became ready — it is wedged; take over.
        }
      }
      await killTree(stale.pid);
    }
    clearInklingPidFile();

    // NO engine tuning flags here (--kv/--vram-experts-gb/--ep-split/--gpus
    // switch the engine from the stable InkCUDA runner to the broken
    // inkling2-ep dual-GPU path on hybrid graphics — the root cause of the
    // instability). The preset's own choices are correct.
    const stop = await runStrataCli(q('launch') + ' --stop', 120000).catch(() => null);
    // Race guard: while we were preparing (launch --stop takes a while) another
    // process may have spawned its own supervisor — adopt it instead of fighting.
    const raced = readInklingPidFile();
    if (raced && raced.pid !== stale?.pid && await pidAlive(raced.pid)) {
      try {
        const health = await waitFor(async () => {
          const h = await checkInklingHealth(4000);
          return h.modelReady ? h : false;
        }, waitMs, `Inkling API (adopted after race, pid=${raced.pid})`);
        return { action: 'adopted-start', health, warning, preset: presetName, supervisor_pid: raced.pid };
      } catch { /* wedged — fall through and launch our own */ }
    }
    const cmdline = `${q('python')} ${q(STRATA_PY)} launch --preset ${q(presetName)} --port ${INKLING_PORT} --no-tui --yes`;
    const logFd = openSync(INKLING_LOG_FILE, 'a');
    const child = spawn('cmd.exe', ['/d', '/s', '/c', cmdline], {
      cwd: dirname(STRATA_PY),
      env: { ...process.env, PYTHONUNBUFFERED: '1', PYTHONUTF8: '1', STRATA_REAL_ENGINE: '1', CUDA_VISIBLE_DEVICES: '0' },
      stdio: ['ignore', logFd, logFd],   // NUL stdin: serve's owner-fd 0 never closes
      // No `detached`: DETACHED_PROCESS + windowsHide are mutually exclusive on
      // Windows — cmd ends up console-less and python.exe then gets a fresh
      // VISIBLE console. Without detached, windowsHide holds for the whole chain.
      // The tree still outlives this process (nothing auto-kills it on Windows).
      windowsHide: true,
      windowsVerbatimArguments: true,
    });
    child.unref();
    closeSync(logFd);
    writeInklingPidFile(child.pid, presetName);
    appendFileSync(INKLING_LOG_FILE, `
[strata-mcp] inkling supervisor pid=${child.pid} (${presetName}) at ${new Date().toISOString()}
`);

    const health = await waitFor(async () => {
      const h = await checkInklingHealth(4000);
      return h.modelReady ? h : false;
    }, waitMs, 'Inkling API');
    return { action: 'started', health, warning, preset: presetName, supervisor_pid: child.pid };
  })().finally(() => { inklingStarting = null; });

  return inklingStarting;
}

/** Stop the Inkling stack: CLI supervisor tree + any orphan engine. */
export async function stopInkling() {
  const before = await checkInklingHealth();
  const stale = readInklingPidFile();
  if (!before.up && !stale) return { stopped: false, reason: 'Inkling stack is not running.' };
  if (stale) {
    if (await pidAlive(stale.pid)) await killTree(stale.pid);
    clearInklingPidFile();
  }
  // `strata launch --stop` as a safety net (also stops a launch started elsewhere).
  const run = await runStrataCli(q('launch') + ' --stop', 120000).catch(() => null);
  await new Promise(r => setTimeout(r, 3000));
  if (killOrphansEnabled()) await killOrphanEngines();
  const after = await checkInklingHealth();
  return { stopped: !after.up, wasRunning: before.up, output: run ? (run.out || run.err || '').slice(-200) : '' };
}

/** Inkling status for server_health. */
export async function getInklingStatus() {
  const health = await checkInklingHealth();
  return {
    api: { url: INKLING_URL, up: health.up },
    model: { id: INKLING_MODEL_ID, ready: health.modelReady, listed: health.models ?? [] },
  };
}

/* ==========================================================================
 * llama-server sidecar: Qwen3.6-35B-A3B IQ4 (19 GB, 3B active MoE) on :47833.
 * Verified 2026-11-27: gen 22.6 t/s, prefill 239 t/s, 131k ctx, KV q8_0,
 * native OpenAI tool_calls. NOT run together with swift (VRAM: 4.2 + ~5 GB).
 * ========================================================================== */
let llamaStartPromise = null;
let llamaProc = null;   // our sidecar child handle (polystrata serve; null = not running)

export async function checkLlamaHealth(timeoutMs = 3000) {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const res = await fetch(`http://127.0.0.1:${POLY_PORT}/v1/models`, { signal: controller.signal });
    clearTimeout(timer);
    if (!res.ok) return { up: false, modelReady: false };
    const json = await res.json();
    // New llama-server builds answer {"models":[{name,...}]}; older ones {"data":[{id,...}]}.
    const items = (json?.data ?? json?.models ?? []);
    const ids = items.map(m => m.id ?? m.name ?? m.model).filter(Boolean);
    return { up: true, modelReady: ids.length > 0, models: ids };
  } catch {
    return { up: false, modelReady: false };
  }
}

export async function startLlama({ waitMs = 240000, target: llamaTarget } = {}) {
  const before = await checkLlamaHealth();
  if (before.up && before.modelReady) { llamaProc = null; touchLlama(); return { action: 'already-running', health: before }; }
  if (llamaStartPromise) return llamaStartPromise;
  llamaStartPromise = (async () => {
    const pp = polyPaths(llamaTarget?.quant, llamaTarget?.family);
    if (!pp) throw new Error('PolyStrata not found — run SETUP.bat in the project folder (it clones and configures PolyStrata), or set STRATA_POLY_REPO.');
    if (!existsSync(pp.py) || !existsSync(pp.config)) {
      const hint = llamaTarget?.family === 'qwen4'
        ? ` Model "qwen4" needs its PolyStrata config (${pathModule.basename(pp.config)}) — download it via PolyStrata setup (--family qwen4), or call the agent with model "qwen36".`
        : ' Run SETUP.bat in the project folder.';
      throw new Error(`PolyStrata files missing: ${pp.py} / ${pp.config}.${hint}`);
    }
    const logFd = openSync(pp.log, 'a');
    const child = spawn(pp.py, [pp.serve, '--engine', 'strata', '--config', pp.config, '--port', POLY_PORT], {
      // No `detached` (Windows DETACHED_PROCESS breaks windowsHide — visible console).
      windowsHide: true,
      cwd: pp.repo + '/terminal',
      stdio: ['ignore', logFd, logFd],
    });
    // A spawn failure (ENOENT etc.) arrives as an async 'error' event — without
    // this handler it CRASHES the whole MCP process (unhandled 'error' event).
    let spawnFailed = null;
    child.on('error', err => {
      console.error(`[strata-mcp] poly serve spawn error: ${err.message}`);
      spawnFailed = err.message;
    });
    child.on('spawn', () => { spawnFailed = null; });
    appendFileSync(pp.log, `
[strata-mcp] polystrata serve spawned pid=${child.pid} at ${new Date().toISOString()}
`);
    llamaProc = child;
    touchLlama();
    try {
      const health = await waitFor(async () => {
        if (spawnFailed) throw new Error(`poly serve spawn failed: ${spawnFailed}`);
        const h = await checkLlamaHealth(3000);
        return h.modelReady ? h : false;
      }, waitMs, 'PolyStrata API');
      return { action: 'started', health, pid: child.pid };
    } catch (error) {
      try { child.kill(); } catch { /* already gone */ }
      llamaProc = null;
      throw error;
    } finally {
      closeSync(logFd);
    }
  })().finally(() => { llamaStartPromise = null; });
  return llamaStartPromise;
}

export async function stopLlama() {
  const before = await checkLlamaHealth();
  const pid = llamaProc?.pid ?? null;
  if (!before.up || !pid) { llamaProc = null; return { stopped: false, reason: 'PolyStrata server is not running.' }; }
  await new Promise(resolve => {
    // kill OUR tracked tree by pid (python.exe is shared by other programs)
    const kill = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    kill.on('exit', resolve);
    kill.on('error', resolve);
  });
  await new Promise(r => setTimeout(r, 2000));
  const after = await checkLlamaHealth();
  llamaProc = null;
  return { stopped: !after.up, wasRunning: before.up };
}

/* --- Idle auto-shutdown (owner rule): no work for >1 h → the stack dies. ---
 * llamaLastActivity is touched on every chat round-trip; llamaInFlight is >0
 * while a request is on the wire, so a long thinking turn never trips it. */
let llamaLastActivity = 0;
let llamaInFlight = 0;
/* --- PolyStrata sidecar (qwen36, port 8080) — replaces llama-server ---
 * PolyStrata (github.com/simplexai-labs/PolyStrata, MIT; built on Strata) adds
 * the strata-poly engine: expert tiering gives Qwen3.6-35B-A3B gen 42-66 t/s
 * and prefill ~1131 t/s on this 8 GB laptop (llama.cpp: 20-23 t/s). Everything
 * lives in the project area: the repo clone + PolyStrata-data (models, packs,
 * engine) — nothing on C: except the pip cache. */
const POLY_PORT = process.env.STRATA_POLY_PORT || '8080';
const POLY_MODEL_ID = process.env.STRATA_POLY_MODEL_ID || 'qwen36';
const POLY_QUANT = process.env.STRATA_POLY_QUANT || 'ud-q3_k_m';

/* Portable PolyStrata repo resolution (v1.0 for GitHub):
 * 1. env STRATA_POLY_REPO — explicit override
 * 2. <dataDir>/polystrata-path.txt — written by SETUP.bat at install time
 * 3. sibling scan: walk up from this plugin's folder looking for polystrata/
 * Returns null when not found — startLlama throws a SETUP.bat pointer. */
function polyDataDir() {
  if (process.env.STRATA_POLY_DATA) return process.env.STRATA_POLY_DATA;
  try {
    const marker = pathModule.join(customDataDir(), 'polystrata-data-path.txt');
    const p = readFileSync(marker, 'utf8').trim();
    if (p && existsSync(p)) return p;
  } catch { /* fall through */ }
  return null;
}
function customDataDirSafe() {
  try { return customDataDir(); } catch { return process.env.ZCODE_PLUGIN_DATA || process.env.CLAUDE_PLUGIN_DATA || pathModule.dirname(pathModule.dirname(fileURLToPath(import.meta.url))); }
}
function polyRepo() {
  if (process.env.STRATA_POLY_REPO) return process.env.STRATA_POLY_REPO;
  try {
    const marker = pathModule.join(customDataDirSafe(), 'polystrata-path.txt');
    const p = readFileSync(marker, 'utf8').trim();
    if (p && existsSync(pathModule.join(p, 'terminal', 'serve', 'server.py'))) return p;
  } catch { /* fall through */ }
  let dir = pathModule.dirname(pathModule.dirname(fileURLToPath(import.meta.url)));  // plugin root
  for (let i = 0; i < 6; i++) {
    const cand = pathModule.join(dir, 'polystrata');
    if (existsSync(pathModule.join(cand, 'terminal', 'serve', 'server.py'))) return cand;
    const parent = pathModule.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}
function polyPaths(quant, family) {
  const repo = polyRepo();
  if (!repo) return null;
  const q = quant || POLY_QUANT;
  const fam = family || 'qwen36';
  return {
    repo,
    py: repo + '/terminal/.venv/Scripts/python.exe',
    serve: repo + '/terminal/serve/server.py',
    config: repo + '/terminal/strata-' + fam + '-' + q + '.json',
    log: process.env.STRATA_POLY_LOG || repo + '/polyserve.log',
  };
}
let polyProc = null;
const LLAMA_IDLE_MS = parseInt(process.env.STRATA_LLAMA_IDLE_MS || '3600000', 10);

export function touchLlama() { llamaLastActivity = Date.now(); }
export function enterLlama() { llamaInFlight++; touchLlama(); }
export function exitLlama() { llamaInFlight = Math.max(0, llamaInFlight - 1); touchLlama(); }

const llamaIdleTimer = setInterval(() => {
  if (!llamaProc || llamaProc.killed) return;
  if (llamaInFlight > 0) return;
  const idleMs = Date.now() - llamaLastActivity;
  if (idleMs < LLAMA_IDLE_MS) return;
  console.error(`[strata-mcp] llama idle for ${Math.round(idleMs / 60000)} min — stopping the sidecar to free VRAM/RAM`);
  void stopLlama().then(r => console.error(`[strata-mcp] llama idle-stop: ${JSON.stringify(r)}`));
}, Math.max(2000, Math.min(30000, LLAMA_IDLE_MS / 2)));
llamaIdleTimer.unref();

export async function getLlamaStatus() {
  const health = await checkLlamaHealth();
  return { api: { url: `http://127.0.0.1:${POLY_PORT}`, up: health.up }, model: { id: POLY_MODEL_ID, ready: health.modelReady } };
}

/** Resolve a model name to {baseUrl, modelId, engine, preset} for chat calls.
 * 'swift' (default) keeps env defaults; 'inkling*' target :47832 and pick the
 * preset: inkling / inkling-128k (working default), inkling-64k (fastest),
 * inkling-256k (vision CPU, personal), inkling-256k-nv (no vision).
 * 'qwen36' targets the llama-server sidecar (:47833).
 * Anything else: looked up in the user's models.json (custom OpenAI-compatible
 * providers, keys DPAPI-sealed) — engine 'custom'. */
export function modelTarget(name) {
  const key = String(name || 'swift').toLowerCase();
  if (key.startsWith('inkling')) {
    return {
      baseUrl: INKLING_URL,
      modelId: INKLING_MODEL_ID,
      engine: 'inkling',
      preset: inklingPreset(key),
    };
  }
  if (key === 'qwen36') {
    return {
      baseUrl: `http://127.0.0.1:${POLY_PORT}`,
      modelId: POLY_MODEL_ID,
      engine: 'poly',
      preset: undefined,
    };
  }
  if (key === 'qwen4') {
    return {
      baseUrl: `http://127.0.0.1:${POLY_PORT}`,
      modelId: 'qwen4',
      engine: 'poly',
      preset: undefined,
      quant: 'ud-iq4_xs',
      family: 'qwen4',
    };
  }
  const custom = findCustomModel(key);
  if (custom) {
    return {
      baseUrl: custom.baseUrl,
      modelId: custom.modelId,
      engine: 'custom',
      preset: undefined,
      custom: { apiKey: custom.apiKey, headers: custom.headers, extraBody: custom.extraBody, maxTokens: custom.maxTokens, timeoutMs: custom.timeoutMs, contextLength: custom.contextLength },
    };
  }
  return { baseUrl: undefined, modelId: undefined, engine: 'swift' };
}

/** Make sure the chosen engine is up (lazy start for both engines). */
export async function ensureModelReady(name) {
  const target = modelTarget(name);
  if (target.engine === 'inkling') {
    const health = await checkInklingHealth();
    if (health.modelReady) {
      // A different Inkling preset than requested is serving (e.g. 256k for a
      // 128k call) — restart it under the requested preset, like startInkling.
      const current = currentInklingPresetSlug();
      if (current === slug(target.preset)) return { action: 'ready', target };
      console.error(`[strata-mcp] inkling preset mismatch: serving "${current ?? '?'}", requested "${slug(target.preset)}" — restarting`);
    }
    const result = await startInkling({ preset: target.preset });
    return { ...result, target };
  }
  if (target.engine === 'llama' || target.engine === 'poly') {
    const result = await startLlama({ target });
    return { ...result, target };
  }
  if (target.engine === 'custom') {
    // External OpenAI-compatible API — nothing to start locally; request-time
    // failures surface through the agent's retry/watchdog path.
    return { action: 'ready', target };
  }
  const result = await initializeServer();
  return { ...result, target };
}

// Re-exported so callers (agent loop, MCP handlers) need a single import.
import { initializeServer } from './lazy-init.mjs';
