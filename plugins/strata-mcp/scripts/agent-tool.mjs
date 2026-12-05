/**
 * Strata agent — ZCode's built-in Agent tool, reborn on the local 125B model.
 *
 * The main agent calls this tool the same way it calls the built-in Agent:
 * give a task, get a finished result plus a report. Inside, the model runs a
 * full tool loop (read/write/edit/bash/glob/grep/list/todo) against the
 * working directory, with the reasoning depth chosen by the main agent.
 *
 * Hard-wired to Strata: model swift-iq2_xs, OpenAI-compatible tool calls.
 */

import { appendFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chatCompletion } from './strata-client.mjs';
import { initializeServer } from './lazy-init.mjs';
import { createExecutors } from './tools.mjs';
import { checkQ2Quality } from './quality.mjs';

// Owner rule (2026-11-27) for swift: working levels are none/medium/high
// (high = default, always with an 8k thinking budget). MAX loops, LOW is
// useless — both are clamped away, never passed to the engine.
const REASONING_FOR_CODING = { off: 'off', none: 'off', low: 'off', max: 'high' };

const SYSTEM_PROMPT = `You are a focused software-engineering subagent (Strata, a 125B local model).

You are given ONE task by the main agent. Complete it autonomously using the tools.
You cannot ask questions: make reasonable assumptions and state them in the report.

Rules:
- Work inside the given working directory. Use relative paths for project files.
- Read files before editing them; never invent file contents.
- After writing code, run it or its tests with bash to verify it actually works.
- Prefer several small verified steps over one big unverified change.
- If a command fails, fix the cause and retry; do not report an unverified success.
- Keep tool outputs short: read targeted ranges, grep before dumping.

Final answer (no tool calls): write a concise report in RUSSIAN (the user is
learning Russian). Structure: what was done, which files were created/changed,
how it was verified (commands + results), assumptions, and anything left
unfinished. Code and file contents stay in their original language.`;

function buildToolSchemas(executors) {
  return [
    { type: 'function', function: { name: 'read_file', description: 'Read a text file (with line numbers). Args: file_path, offset?, limit? (lines, default 2000)', parameters: { type: 'object', properties: { file_path: { type: 'string' }, offset: { type: 'number' }, limit: { type: 'number' } }, required: ['file_path'] } } },
    { type: 'function', function: { name: 'write_file', description: 'Create or overwrite a file. Args: file_path, content', parameters: { type: 'object', properties: { file_path: { type: 'string' }, content: { type: 'string' } }, required: ['file_path', 'content'] } } },
    { type: 'function', function: { name: 'edit_file', description: 'Replace exact text in a file. old_string must match once unless replace_all. Args: file_path, old_string, new_string, replace_all?', parameters: { type: 'object', properties: { file_path: { type: 'string' }, old_string: { type: 'string' }, new_string: { type: 'string' }, replace_all: { type: 'boolean' } }, required: ['file_path', 'old_string', 'new_string'] } } },
    { type: 'function', function: { name: 'bash', description: 'Run a bash command in the working directory (tests, builds, git, python…). Args: command, description, timeout? (ms, default 600000 — raise it for long builds)', parameters: { type: 'object', properties: { command: { type: 'string' }, description: { type: 'string' }, timeout: { type: 'number' } }, required: ['command', 'description'] } } },
    { type: 'function', function: { name: 'glob', description: 'List files matching a shell glob pattern (relative to working dir). Args: pattern', parameters: { type: 'object', properties: { pattern: { type: 'string' } }, required: ['pattern'] } } },
    { type: 'function', function: { name: 'grep', description: 'Search file contents recursively (regex). Args: pattern, include? (glob like "*.py")', parameters: { type: 'object', properties: { pattern: { type: 'string' }, include: { type: 'string' } }, required: ['pattern'] } } },
    { type: 'function', function: { name: 'list_dir', description: 'List a directory. Args: path? (default ".")', parameters: { type: 'object', properties: { path: { type: 'string' } } } } },
    { type: 'function', function: { name: 'todo_write', description: 'Track your own plan. Args: todos: [{content, status: pending|in_progress|completed, priority: high|medium|low}]', parameters: { type: 'object', properties: { todos: { type: 'array', items: { type: 'object', properties: { content: { type: 'string' }, status: { type: 'string' }, priority: { type: 'string' } }, required: ['content', 'status', 'priority'] } } }, required: ['todos'] } } },
  ];
}

/* --- Text tool protocol (engines whose API crashes on `tools`: inkling) --- */

const TOOL_PROTOCOL_TEXT = `
## Tools

You call tools by printing a call block, then STOP (end your turn). The runtime
executes it and sends the result back as the next user message.

Format (exactly):
<tool_call>
{"name": "tool_name", "arguments": { ... }}
</tool_call>

The JSON must be plain: ONE object, ONE line, NO markdown code fences (never wrap it in triple backticks or "json" fences), no comments, no trailing commas.

Available tools:
- read_file(file_path, offset?, limit?) — read a text file, output has line numbers
- write_file(file_path, content) — create or overwrite a file
- edit_file(file_path, old_string, new_string, replace_all?) — replace exact text in a file
- bash(command, description) — run a bash command in the working directory
- glob(pattern) — list files matching a glob pattern
- grep(pattern, include?) — search file contents (regex)
- list_dir(path?) — list a directory
- todo_write(todos) — track your plan

Rules: one call block per turn, then stop. After receiving the result, continue
the task or make the next call. When everything is done and verified, write the
final report with NO tool_call block.`;

/**
 * Balanced-brace scanner: returns every complete top-level JSON object in the
 * text after `from`. A lazy regex (\{.*?\}) stops at the FIRST closing brace,
 * which truncates any call with a nested `arguments` object — so this scans
 * brace depth instead, respecting string literals (with escapes) and turning
 * bare newlines inside the JSON into escaped ones before JSON.parse.
 */
function scanJsonObjects(text, from = 0) {
  const objects = [];
  let i = from;
  while (i < text.length) {
    const start = text.indexOf('{', i);
    if (start === -1) break;
    let depth = 0, inStr = false, end = -1;
    for (let j = start; j < text.length; j++) {
      const ch = text[j];
      if (inStr) {
        if (ch === '\\') { j++; continue; }
        if (ch === '"') inStr = false;
      } else if (ch === '"') {
        inStr = true;
      } else if (ch === '{') {
        depth++;
      } else if (ch === '}') {
        depth--;
        if (depth === 0) { end = j; break; }
      }
    }
    if (end === -1) break;   // truncated JSON — nothing more to extract
    let raw = text.slice(start, end + 1);
    try {
      objects.push(JSON.parse(raw));
    } catch {
      // Real newlines inside string values (write_file content) are invalid
      // JSON escapes — escape them and retry once.
      const fixed = raw.replace(/\r/g, '').replace(/\n/g, '\\n');
      try { objects.push(JSON.parse(fixed)); } catch { /* malformed: skipped */ }
    }
    i = end + 1;
  }
  return objects;
}

/** Extract tool calls the model printed as text (its native trained format).
 * This model prints its calls in several shapes depending on mood:
 *   1. <tool_call> with a JSON object (its documented format; the closing tag
 *      is sometimes MISSING when it gets cut off mid-answer)
 *   2. ```json / ```tool_call fenced JSON
 *   3. <tool_call> with XML-ish "arg_key: value" lines (no JSON at all)
 * The scanner extracts every balanced JSON object per block; the native
 * XML shape is parsed key-by-key. Args without "arguments" nesting are
 * accepted as flat args. */
function parseTextToolCalls(content) {
  const text = content ?? '';
  const calls = [];
  const blocks = [];
  const TAG = '<' + 'tool_call>';
  const CLOSE = '<' + '/tool_call>';
  const fenceRe = /```(?:tool_call|json)?[ \t]*\r?\n?([\s\S]*?)```/g;
  for (const m of text.matchAll(new RegExp(TAG + '([\\s\\S]*?)' + CLOSE, 'g'))) {
    blocks.push(m[1]);
  }
  // Dangling <tool_call> with no closing tag: the model opened a call and got
  // cut off. The JSON after it is still intact — treat the rest as the block.
  if (!blocks.length) {
    const dangling = text.indexOf(TAG);
    if (dangling !== -1) {
      blocks.push(text.slice(dangling + TAG.length));
    }
  }
  if (!blocks.length) {
    for (const m of text.matchAll(fenceRe)) {
      blocks.push(m[1]);
    }
  }
  for (const block of blocks) {
    for (const obj of scanJsonObjects(block)) {
      if (obj && typeof obj.name === 'string' && obj.name && !/^(tool_name|json|tool_call)$/i.test(obj.name)) {
        calls.push({ name: obj.name, arguments: obj.arguments ?? obj });
      }
    }
  }
  // Native XML shape (no JSON): lines of "arg_key: value" — only when the
  // JSON passes produced nothing.
  if (!calls.length) {
    for (const m of text.matchAll(new RegExp(TAG + '([\\s\\S]*?)(?:' + CLOSE + '|$)', 'g'))) {
      const args = {};
      for (const kv of m[1].matchAll(/arg_key\s*[:=]\s*"?([\w.]+)"?\s*\r?\n([\s\S]*?)(?=arg_key\s*[:=]|<\/tool_call>|$)/g)) {
        args[kv[1]] = kv[2].trim().replace(/^"|"$/g, '').replace(/^arg_value\s*[:=]\s*/i, '');
      }
      // The name may sit right before the arg lines ("name: bash") or not exist.
      let name = null;
      const nm = m[1].match(/(?:^|\n)\s*(?:name|tool)\s*[:=]\s*"?([a-zA-Z_][\w]*)"?/);
      if (nm) name = nm[1];
      else if (Object.keys(args).length) name = inferToolName(Object.keys(args));
      if (name && Object.keys(args).length) calls.push({ name, arguments: args });
    }
  }
  return calls;
}

/** The native XML shape often omits the tool name; guess it from the args. */
function inferToolName(argKeys) {
  const keys = new Set(argKeys);
  if (keys.has('command') || keys.has('cmd')) return 'bash';
  if (keys.has('old_string') || keys.has('new_string')) return 'edit_file';
  if (keys.has('file_path')) return keys.has('content') ? 'write_file' : 'read_file';
  if (keys.has('pattern')) return keys.size === 1 ? 'glob' : 'grep';
  if (keys.has('path') || keys.has('dir')) return 'list_dir';
  if (keys.has('todos')) return 'todo_write';
  return null;
}

async function readContextFiles(executors, files) {
  let context = '';
  for (const file of files ?? []) {
    const result = await executors.read_file({ file_path: file, limit: 400 });
    context += `\n--- ${file} ---\n${typeof result === 'string' ? result : (result.content ?? JSON.stringify(result))}\n`;
  }
  return context;
}

/**
 * Run the agent loop.
 * model: 'swift' (default) or 'inkling'/'inkling-nv' — the engine is picked
 * per run and lazily started.
 * Returns { report, summary, turns, files_touched, tool_calls, usage,
 *           quality_check, completed }.
 */
export async function runAgent({
  task,
  reasoning_depth = 'high',
  max_turns = 20,
  context_files = [],
  working_dir = process.cwd(),
  temperature = 0.3,
  max_tokens = 16384,
  model = 'qwen4',   // owner rule: Qwen4 is the primary agent
  time_budget_s = null, // optional wall-clock budget; null/0 = run as long as needed
  signal = null,        // AbortSignal — set when the client cancels the tool call
  onProgress = null,    // ({progress, message}) => void — forwarded as MCP progress
}) {
  const startedAt = Date.now();
  const executors = createExecutors({ baseDir: working_dir, signal });
  const toolSchemas = buildToolSchemas(executors);

  const context = await readContextFiles(executors, context_files);

  const messages = [
    { role: 'system', content: SYSTEM_PROMPT + `\n\nWorking directory: ${working_dir}` + (context ? `\n\nContext files provided by the main agent:\n${context}` : '') },
    { role: 'user', content: task },
  ];

  const filesTouched = new Set();
  const toolStats = {};
  let turns = 0;
  let completed = false;
  let stopReason = null;
  let usage = null;
  let lastError = null;
  let apiRetries = 0;
  let lengthRetries = 0;   // consecutive replies cut by the per-turn output cap
  let lastProgressAt = Date.now();   // RUN-level watchdog: 1 h without progress = emergency

  // Route to the chosen engine and make sure it is up (lazy start).
  // ensureModelReady handles all engines: swift (host :47831), inkling
  // (launch stack :47832), llama-server sidecar (:47833).
  const { modelTarget, ensureModelReady } = await import('./server-manager.mjs');
  const target = modelTarget(model);
  await ensureModelReady(model);

  // Inkling's engine segfaults on API-level `tools` (build 0.1.65 bug), so its
  // agent runs the text protocol: tools described in the prompt, calls parsed
  // from the model's native <tool_call> format, results fed back as user turns.
  const textMode = target.engine === 'inkling';

  const effectiveDepth = REASONING_FOR_CODING[reasoning_depth] ?? reasoning_depth;
  const maxTurnsNum = typeof max_turns === 'string' ? parseInt(max_turns, 10) : max_turns;
  // max_turns <= 0 (or 0) means UNLIMITED: run until the model reports
  // completion, the time budget runs out, or the client cancels.
  const maxTurns = (isNaN(maxTurnsNum) ? 20 : maxTurnsNum) <= 0 ? Infinity : (isNaN(maxTurnsNum) ? 20 : maxTurnsNum);
  const timeBudgetMs = Number(time_budget_s) > 0 ? Number(time_budget_s) * 1000 : Infinity;
  // Context compaction: when the prompt grows past this, old turns are dropped
  // (system + task + a progress note + the tail are kept). 0 disables.
  // PolyStrata qwen36: decode is fast only under ~32k ctx (42-66 t/s); past it the KV squeezes experts out of VRAM (4-10 t/s). Compact EARLY to keep turns in the fast zone.
const compactAtTokens = parseInt(process.env.STRATA_COMPACT_AT_TOKENS || '18000', 10);
  let lastCompactAt = 0;   // hysteresis: require fresh growth before compacting again
  // Per-turn output cap: the ~300-s wire-death limit applies to the STRATA
  // engines only (their host proxy kills long requests). The llama-server
  // sidecar holds connections indefinitely, so it gets the FULL budget —
  // a mid-tool-call cut makes llama fail JSON parsing of the arguments (500).
  const custom = target.custom ?? null;
  // Per-turn output cap: the ~300-s wire-death limit applies to the STRATA
  // engines only (their host proxy kills long requests). llama-server and
  // custom APIs hold connections indefinitely — they get the full budget.
  const chatMaxTokens = (target.engine === 'llama' || target.engine === 'poly') ? 16384 : (custom?.maxTokens ?? max_tokens);
  // HOURLY WATCHDOG timeout per chat request: 1 h llama / 10 min custom
  // (internet latency) / 30 min swift.
  const chatTimeoutMs = (target.engine === 'llama' || target.engine === 'poly') ? 3600e3 : custom?.timeoutMs ?? parseInt(process.env.STRATA_CHAT_TIMEOUT_S || '1800', 10) * 1000;
  const chatOptions = {
    temperature,
    maxTokens: chatMaxTokens,
    ...(chatTimeoutMs ? { timeoutMs: chatTimeoutMs } : {}),
    ...(signal ? { signal } : {}),
    ...(textMode
      ? { baseUrl: target.baseUrl, modelId: target.modelId }
      : (target.engine === 'llama' || target.engine === 'poly')
        // llama-server / PolyStrata: native tool API. Owner rule: Qwen3.6
        // ALWAYS thinks at full length (no_thinking mode produced a fatal
        // number of bugs) — thinking is left ON, uncapped; steps are unlimited.
        ? { baseUrl: target.baseUrl, modelId: target.modelId, timeoutMs: chatTimeoutMs }
        : target.engine === 'custom'
          // Custom user-defined API: key/headers/extraBody come from models.json.
          ? { baseUrl: target.baseUrl, modelId: target.modelId, apiKey: custom.apiKey, headers: custom.headers, ...(Object.keys(custom.extraBody).length ? { extraBody: custom.extraBody } : {}) }
          : { reasoningDepth: effectiveDepth, tools: toolSchemas, toolChoice: 'auto' }),
  };
  if (target.engine === 'llama' || target.engine === 'custom' || target.engine === 'poly') {
    // Native OpenAI tool API path: llama-server sidecar + PolyStrata + custom providers.
    chatOptions.tools = toolSchemas;
    chatOptions.toolChoice = 'auto';
  }

  const systemText = textMode
    ? SYSTEM_PROMPT + '\n' + TOOL_PROTOCOL_TEXT + `\n\nWorking directory: ${working_dir}` + (context ? `\n\nContext files provided by the main agent:\n${context}` : '')
    : SYSTEM_PROMPT + `\n\nWorking directory: ${working_dir}` + (context ? `\n\nContext files provided by the main agent:\n${context}` : '');
  messages[0].content = systemText;

  while (turns < maxTurns) {
    if (signal?.aborted) { stopReason = 'cancelled'; break; }
    if (Date.now() - startedAt > timeBudgetMs) { stopReason = 'time-budget'; break; }
    turns++;
    onProgress?.({
      progress: Math.round((Date.now() - startedAt) / 1000),
      message: Number.isFinite(maxTurns) ? `turn ${turns}/${maxTurns}` : `turn ${turns} (unlimited)`,
    });

    let result;
    try {
      if (target.engine === 'llama' || target.engine === 'poly') {
        const { enterLlama } = await import('./server-manager.mjs');
        enterLlama();   // keeps the idle watchdog from stopping a live request
      }
      result = await chatCompletion(messages, chatOptions);
    } catch (error) {
      if (target.engine === 'llama') {
        const { exitLlama } = await import('./server-manager.mjs');
        exitLlama();   // failed request — release the idle-watchdog guard
      }
      // The client stopped this run — stop immediately, never retry.
      if (signal?.aborted) { stopReason = 'cancelled'; lastError = error; break; }
      const msg = String(error?.message ?? error);
      const isTimeout = /timed out/i.test(msg);
      // HOURLY WATCHDOG (owner rule): a chat request stuck for its full
      // timeout (1 h llama / 30 min swift) must not hang the run. Ping the
      // engine; if it does not answer, return an EMERGENCY result so the main
      // agent learns exactly what happened instead of waiting forever.
      if (isTimeout) {
        let ping = 'engine did not answer the health ping';
        try {
          if (target.engine === 'llama') {
            const { checkLlamaHealth } = await import('./server-manager.mjs');
            const h = await checkLlamaHealth(10000);
            ping = h.up ? `engine alive, models=[${(h.models ?? []).join(', ').slice(0, 120)}]` : 'engine API dead';
          } else if (target.engine === 'custom') {
            const r = await fetch(`${target.baseUrl}/models`, { signal: AbortSignal.timeout(10000) });
            ping = r.ok ? `API alive (models ${r.status})` : `API answered ${r.status}`;
          } else {
            const { checkHealth } = await import('./server-manager.mjs');
            const h = await checkHealth(10000);
            ping = h.up ? (h.modelReady ? `engine alive, model ready` : `engine alive, model NOT ready`) : 'engine API dead';
          }
        } catch (e) { ping = `health check failed: ${e?.message ?? e}`; }
        const verdict = /dead|failed|NOT ready/.test(ping)
          ? 'engine is unresponsive — emergency stop, the run is aborted safely'
          : 'engine alive but the request stalled — retrying the turn';
        console.error(`[agent] watchdog: chat timed out after ${chatTimeoutMs / 1000} s; ping: ${ping}; ${verdict}`);
        if (/dead|failed|NOT ready/.test(ping)) {
          lastError = new Error(`emergency stop after watchdog: ${msg}; ping: ${ping}`);
          stopReason = 'engine-unresponsive';
          break;
        }
      }
      // CONTEXT OVERFLOW: one huge turn jumped past the window. The retries
      // would resend the same oversized history — hard-compact first, then
      // the retry carries a shrunk conversation.
      if (/exceeds the context window|context window/i.test(msg) && messages.length > 10) {
        const dropFrom = 2;
        const cutUntil = messages.length - 4;
        if (cutUntil > dropFrom) {
          const dropped = cutUntil - dropFrom;
          const note = { role: 'user', content: `[CONTEXT OVERFLOW RECOVERY] ${dropped} older messages were dropped: the conversation exceeded the model's context window. Progress so far: ${turns} turns, files touched: ${[...filesTouched].slice(-15).join(', ') || 'none'}. Continue from the current state; re-read files when unsure.` };
          messages.splice(dropFrom, dropped, note);
          console.error(`[agent] overflow recovery: dropped ${dropped} messages at ~${turns} turns`);
          turns--;   // the turn did not complete — do not burn the budget
          continue;
        }
      }
      // The engine may reload under us (auto-recovery elsewhere); wait and retry.
      if (apiRetries < 3 && /Strata API error|fetch failed|ECONNREFUSED|aborted|timed out/i.test(msg)) {
        apiRetries++;
        try {
          if (target.engine === 'inkling') {
            const { startInkling } = await import('./server-manager.mjs');
            await startInkling();
          } else if (target.engine === 'llama' || target.engine === 'poly') {
            const { startLlama } = await import('./server-manager.mjs');
            await startLlama({ target });
          } else {
            const { ensureReady } = await import('./server-manager.mjs');
            await ensureReady(180000);
          }
        } catch { /* keep looping; the chat retry below decides */ }
        turns--;   // this turn produced nothing — do not burn the budget
        // RUN-level watchdog: the engine answers pings but the REQUEST stalls
        // (hung generation) — 3 retries x timeout with zero progress = abort.
        if (Date.now() - lastProgressAt > 3600e3) {
          lastError = new Error(`emergency stop: no progress for over an hour (last successful turn ~${turns}); last error: ${error?.message ?? 'unknown'}`);
          stopReason = 'engine-unresponsive';
          break;
        }
        continue;
      }
      lastError = error;
      stopReason = 'api-error';
      break;
    }

    lastProgressAt = Date.now();
    usage = result.usage ?? usage;
    if (target.engine === 'llama' || target.engine === 'poly') {
      const { exitLlama } = await import('./server-manager.mjs');
      exitLlama();   // request done — the idle watchdog may count again
    }
    const message = result.choices?.[0]?.message;
    const finish = result.choices?.[0]?.finish_reason;
    if (!message) { stopReason = 'empty-response'; break; }

    messages.push(message);

    // Native tool_calls (swift) or text-parsed calls (inkling text protocol).
    const calls = textMode
      ? parseTextToolCalls(message.content ?? '')
          .filter(c => c && typeof c.name === 'string')
          .map((c, idx) => ({ id: `text_${turns}_${idx}`, function: { name: c.name, arguments: c.arguments ?? {} } }))
      : (message.tool_calls ?? []);
    if (!calls.length) {
      // The reply hit the per-turn output cap before any tool call
      // (reasoning ate the budget) - do NOT end the run; nudge the model.
      if (finish === 'length' && lengthRetries < 16) {
        lengthRetries++;
        messages.push({ role: 'user', content: '[NOTE] Your reply was cut off by the output limit before a complete tool call or report. Continue: issue ONE complete tool call next - or, if truly done, a SHORT final report. If writing a LARGE file, split it: first write the top half, then append the rest with edit_file. Keep reasoning minimal and act.' });
        continue;
      }
      // Text-mode models sometimes print a malformed <tool_call> (broken JSON):
      // feed it back so they retry instead of treating it as a final answer.
      if (textMode && /<tool_call>/.test(message.content ?? '')) {
        logUnparsed(working_dir, turns, message.content ?? '');
        messages.push({ role: 'user', content: '[TOOL RESULTS] Your last <tool_call> block contained no parsable JSON. Re-issue the tool call with valid JSON on a single line, or — if you are done and verified — write the final report in Russian with no <tool_call> block.' });
        continue;
      }
      completed = finish === 'stop';
      stopReason = finish ?? 'stop';
      break;
    }

    for (const call of calls) {
      const name = call.function?.name;
      toolStats[name] = (toolStats[name] ?? 0) + 1;
    }
    lengthRetries = 0;

    const toolResults = [];
    const resultTexts = [];
    for (const call of calls) {
      const { name, arguments: rawArgs } = call.function ?? {};
      const executor = executors[name];
      let output;
      if (!executor) {
        output = { error: `Unknown tool: ${name}. Available: ${Object.keys(executors).join(', ')}` };
      } else {
        try {
          const args = typeof rawArgs === 'string' ? JSON.parse(rawArgs) : rawArgs;
          output = await executor(args);
          const target = args?.file_path ?? args?.path;
          if (target) filesTouched.add(target);
        } catch (error) {
          output = { error: `Tool ${name} failed: ${error.message}` };
        }
      }
      const content = typeof output === 'string' ? output : JSON.stringify(output);
      toolResults.push({ role: 'tool', tool_call_id: call.id, content });
      resultTexts.push(`[${name}] ${content}`);
    }

    if (textMode) {
      messages.push({
        role: 'user',
        content: '[TOOL RESULTS]\n' + resultTexts.join('\n')
          + '\n\nSTRICT RULES for your next message:\n'
          + '1. If you need a tool, print ONE tool-call block: the opening tool_call tag, then a single-line JSON object with "name" and "arguments", then the closing tool_call tag. Never two blocks, never a missing closing tag.\n'
          + '2. You MUST make progress with a NEW action (never repeat a tool call with identical arguments).\n'
          + '3. Do NOT repeat arguments you have already used; move the task forward.\n'
          + '4. A final report (Russian) is allowed ONLY when everything in the task is done and verified - and it must contain NO tool-call block at all. The task is NOT done yet.\n',
      });
    } else {
      messages.push(...toolResults);
    }

    // Context compaction: once the prompt outgrows the budget, drop the middle
    // of the history (system + original task + a progress note + the newest
    // messages survive). Deterministic — works the same on every model.
    if (compactAtTokens > 0 && usage?.prompt_tokens > compactAtTokens
        && usage.prompt_tokens - lastCompactAt > Math.floor(compactAtTokens / 3)) {
      const keep = 8;
      const cutUntil = messages.length - keep;
      if (cutUntil > 2) {
        const dropped = cutUntil - 2;
        const note = {
          role: 'user',
          content: `[CONTEXT COMPACTED] ${dropped} older messages were dropped to fit the context window. Progress so far: ${turns} turns completed, files touched: ${[...filesTouched].slice(-15).join(', ') || 'none'}. Continue the task from the current state; re-read files when unsure.`,
        };
        messages.splice(2, dropped, note);
        if (target.engine === 'poly' || target.engine === 'llama') {
          // The engine's conversation cache assumes a growing prefix; a
          // rewritten (shrunk) one hangs it — restart the sidecar so the
          // compacted history starts as a fresh conversation.
          console.error(`[agent] restarting the sidecar after compaction`);
          try {
            const { stopLlama, startLlama } = await import('./server-manager.mjs');
            await stopLlama();
            await startLlama({ target });
          } catch (e) { console.error(`[agent] sidecar restart failed: ${e?.message ?? e}`); }
        }
        lastCompactAt = usage.prompt_tokens;
        console.error(`[agent] compacted: dropped ${dropped} messages at ~${usage.prompt_tokens} prompt tokens`);
      }
    }
  }

  if (turns >= maxTurns && !completed) stopReason = stopReason ?? 'max-turns';

  // The final assistant text is the report (the model was asked to write it in Russian).
  const lastAssistant = [...messages].reverse().find(m => m.role === 'assistant' && m.content);
  const report = (lastAssistant?.content ?? '').trim();

  const qualityCheck = checkQ2Quality({ choices: [{ message: { content: report } }] });

  const summary = report.split('\n').find(line => line.trim()) ?? '';

  return {
    report: report || `_[no final report; stop reason: ${stopReason}${lastError ? `: ${lastError.message}` : ''}]_`,
    summary,
    completed,
    stop_reason: stopReason,
    turns,
    files_touched: [...filesTouched],
    tool_calls: toolStats,
    usage,
    quality_check: qualityCheck,
    elapsed_s: Math.round((Date.now() - startedAt) / 1000),
    // Emergency diagnostics: on abnormal stops the main agent gets exactly
    // what happened (engine state, last error) instead of silence.
    ...(stopReason === 'engine-unresponsive' || stopReason === 'api-error'
      ? { diagnostics: { engine: target.engine, last_error: lastError?.message ?? null, note: 'The subagent was stopped abnormally. Check the engine health before retrying; the partial work above is preserved on disk.' } }
      : {}),
  };
}
