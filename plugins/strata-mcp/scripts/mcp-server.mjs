/**
 * Strata MCP Server - stdio transport
 * Compatible with ZCode plugin system
 * Lazy initialization - initializes on first tool call
 */

import { createInterface } from "node:readline";
import { 
  chatCompletion, 
  simpleChatCompletion, 
  executeToolCall,
  getReasoningLevels,
  REASONING_LEVELS,
  REASONING_LEVEL_NAMES,
  ZCODE_TOOLS
} from './strata-client.mjs';
import { initializeServer, getInitializationStatus } from './lazy-init.mjs';
import { getStatus, startServer, stopServer, ensureReady } from './server-manager.mjs';

/**
 * Retries around chat calls: if the engine flipped off/between loads between
 * the init check and this call, wait for readiness and try again (max 3).
 */
async function withEngineReadyRetry(fn, attempts = 3) {
  let lastError;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn();
    } catch (error) {
      lastError = error;
      const message = String(error?.message ?? error);
      if (!/Strata API error|fetch failed|ECONNREFUSED|502|503/i.test(message)) throw error;
      await ensureReady(180000);
    }
  }
  throw lastError;
}

// Current reasoning depth (global state)
let currentReasoningDepth = 'medium';

// Shared tool executors and quality checks (also used by the agent loop)
import { toolExecutors } from './tools.mjs';
import { checkQ2Quality } from './quality.mjs';
import { runAgent } from './agent-tool.mjs';

/**
 * Generate report in Russian and English
 */
function generateReport(task, result, reasoningDepth, qualityCheck) {
  const usage = result.usage || {};
  const tokens = {
    prompt: usage.prompt_tokens || 0,
    completion: usage.completion_tokens || 0,
    reasoning: usage.reasoning_tokens || 0,
    total: usage.total_tokens || 0
  };
  
  const report_ru = `
## Отчёт о выполнении задачи (Strata Engine)

**Задача:** ${task}
**Глубина рассуждений:** ${REASONING_LEVEL_NAMES[reasoningDepth] || reasoningDepth}
**Модель:** swift-iq2_xs (125B, Q2_K)

### Использование токенов
- Промпт: ${tokens.prompt}
- Ответ: ${tokens.completion}
- Рассуждения: ${tokens.reasoning}
- Всего: ${tokens.total}

### Проверка качества (Q2 квантизация)
- Уровень риска: ${qualityCheck.risk_level === 'low' ? 'Низкий ✅' : qualityCheck.risk_level === 'medium' ? 'Средний ⚠️' : 'Высокий ❌'}
${qualityCheck.issues.length > 0 ? `- Проблемы:\n${qualityCheck.issues.map(i => `  - ${i}`).join('\n')}` : '- Проблем не обнаружено'}

### Результат
${result.choices?.[0]?.message?.content || 'Нет ответа'}

---
*Сгенерировано: ${new Date().toLocaleString('ru-RU')}*
`.trim();

  const report_en = `
## Task Execution Report (Strata Engine)

**Task:** ${task}
**Reasoning Depth:** ${reasoningDepth}
**Model:** swift-iq2_xs (125B, Q2_K)

### Token Usage
- Prompt: ${tokens.prompt}
- Completion: ${tokens.completion}
- Reasoning: ${tokens.reasoning}
- Total: ${tokens.total}

### Quality Check (Q2 Quantization)
- Risk Level: ${qualityCheck.risk_level === 'low' ? 'Low ✅' : qualityCheck.risk_level === 'medium' ? 'Medium ⚠️' : 'High ❌'}
${qualityCheck.issues.length > 0 ? `- Issues:\n${qualityCheck.issues.map(i => `  - ${i}`).join('\n')}` : '- No issues detected'}

### Result
${result.choices?.[0]?.message?.content || 'No response'}

---
*Generated: ${new Date().toLocaleString('en-US')}*
`.trim();

  return { report_ru, report_en, tokens, quality: qualityCheck };
}

/**
 * Execute tool calls from Strata response
 */
async function executeToolCalls(toolCalls) {
  const results = [];
  for (const toolCall of toolCalls) {
    const { name, arguments: args } = toolCall.function;
    const executor = toolExecutors[name];
    
    if (!executor) {
      results.push({
        tool_call_id: toolCall.id,
        role: 'tool',
        content: JSON.stringify({ error: `Tool not found: ${name}` })
      });
      continue;
    }
    
    try {
      const parsedArgs = typeof args === 'string' ? JSON.parse(args) : args;
      const result = await executor(parsedArgs);
      results.push({
        tool_call_id: toolCall.id,
        role: 'tool',
        content: JSON.stringify(result)
      });
    } catch (error) {
      results.push({
        tool_call_id: toolCall.id,
        role: 'tool',
        content: JSON.stringify({ error: error.message })
      });
    }
  }
  return results;
}

/**
 * Handle chat_completion tool
 */
async function handleChatCompletion(args) {
  const { messages, reasoning_depth = 'medium', temperature = 0.7, max_tokens = 16384, use_tools = true, model = 'swift' } = args;
  const { modelTarget, ensureModelReady } = await import('./server-manager.mjs');
  const target = modelTarget(model);
  if (target.engine === 'inkling') await ensureModelReady('inkling');
  else await initializeServer();
  currentReasoningDepth = reasoning_depth;

  const extra = target.engine === 'inkling'
    ? { baseUrl: target.baseUrl, modelId: target.modelId, reasoningDepth: 'medium' }
    : { reasoningDepth: reasoning_depth };

  let result = await withEngineReadyRetry(() => chatCompletion(messages, {
    ...extra,
    temperature,
    maxTokens: max_tokens,
    tools: use_tools ? ZCODE_TOOLS : undefined,
    toolChoice: use_tools ? 'auto' : 'none'
  }));

  if (use_tools && result.choices?.[0]?.message?.tool_calls) {
    const toolCalls = result.choices[0].message.tool_calls;
    const toolResults = await executeToolCalls(toolCalls);
    const newMessages = [...messages, result.choices[0].message, ...toolResults];
    result = await withEngineReadyRetry(() => chatCompletion(newMessages, {
      ...extra,
      temperature,
      maxTokens: max_tokens,
      tools: ZCODE_TOOLS,
      toolChoice: 'auto'
    }));
  }
  
  const qualityCheck = checkQ2Quality(result);
  const task = messages.find(m => m.role === 'user')?.content || 'Unknown task';
  const report = generateReport(task, result, reasoning_depth, qualityCheck);
  
  return {
    content: result.choices?.[0]?.message?.content || '',
    reasoning: result.choices?.[0]?.message?.reasoning_content || '',
    usage: result.usage,
    quality_check: qualityCheck,
    report_ru: report.report_ru,
    report_en: report.report_en,
    tool_calls_made: result.choices?.[0]?.message?.tool_calls?.length || 0
  };
}

/**
 * Handle agent tool — the Strata twin of ZCode's built-in Agent: give it a
 * task, it runs the full tool loop autonomously and returns a Russian report.
 * exec: { signal, onProgress } supplied by the stdio loop (cancellation +
 * progress forwarding for long runs).
 */
async function handleAgent(args, exec = {}) {
  currentReasoningDepth = args.reasoning_depth ?? 'high';

  const requested = String(args.model ?? 'swift');
  if (requested.toLowerCase().startsWith('inkling')) {
    // Verdict 2026-11-27 (owner decision): Inkling is BANNED for agent runs.
    // The mini model cannot sustain the tool loop (stalls after 1-2 calls,
    // repeats itself, copies the prompt template). Fail FAST and clean so
    // callers lose seconds, not hours.
    throw new Error("Inkling is disabled for agent runs (owner verdict 2026-11-27: the mini model cannot sustain the agent tool loop). Use model 'swift' — it completed a full Android project autonomously. No work was started.");
  }

  return runAgent({
    task: args.task,
    reasoning_depth: args.reasoning_depth ?? 'high',
    max_turns: args.max_turns ?? 0,   // owner rule: steps UNLIMITED by default
    context_files: args.context_files ?? [],
    working_dir: args.working_dir ?? process.env.AGENT_WORK_DIR ?? process.cwd(),
    temperature: 0.3,
    // Cap per-turn generation: any engine request that generates for more than
    // ~300 s dies in the host→engine HTTP leg (502 fetch failed at exactly
    // 302-303 s, engine completes but the connection is gone). At 10-19 tok/s
    // that is ~3000 tokens; the model can still write ~12 KB of code per turn
    // and split larger files across turns. Override with STRATA_AGENT_MAX_TOKENS.
    max_tokens: parseInt(process.env.STRATA_AGENT_MAX_TOKENS || '3000', 10),
    model: args.model ?? 'swift',
    signal: exec.signal,
    onProgress: exec.onProgress,
  });
}

/**
 * Handle run_task_as_subagent tool (kept for compatibility; same engine as agent)
 */
async function handleRunTaskAsSubagent(args, exec = {}) {
  currentReasoningDepth = args.reasoning_depth ?? 'high';

  const requested = String(args.model ?? 'swift');
  if (requested.toLowerCase().startsWith('inkling')) {
    // Verdict 2026-11-27 (owner decision): Inkling is BANNED for agent runs.
    throw new Error("Inkling is disabled for agent runs (owner verdict 2026-11-27: the mini model cannot sustain the agent tool loop). Use model 'swift'. No work was started.");
  }

  return runAgent({
    task: args.task,
    reasoning_depth: args.reasoning_depth ?? 'high',
    max_turns: args.max_turns ?? 0,   // owner rule: steps UNLIMITED by default
    context_files: args.context_files ?? [],
    working_dir: args.working_dir ?? process.env.AGENT_WORK_DIR ?? process.cwd(),
    model: args.model ?? 'swift',
    signal: exec.signal,
    onProgress: exec.onProgress,
  });
}

/**
 * Handle set_reasoning_depth tool
 */
async function handleSetReasoningDepth(args) {
  currentReasoningDepth = args.depth;
  return {
    success: true,
    reasoning_depth: currentReasoningDepth,
    name: REASONING_LEVEL_NAMES[currentReasoningDepth],
    config: REASONING_LEVELS[currentReasoningDepth]
  };
}

/**
 * Handle get_reasoning_depth tool
 */
async function handleGetReasoningDepth() {
  return {
    reasoning_depth: currentReasoningDepth,
    name: REASONING_LEVEL_NAMES[currentReasoningDepth],
    config: REASONING_LEVELS[currentReasoningDepth],
    available_levels: getReasoningLevels()
  };
}

/**
 * Handle list_zcode_tools tool
 */
async function handleListZCodeTools() {
  return {
    tools: ZCODE_TOOLS.map(t => ({
      name: t.function.name,
      description: t.function.description,
      parameters: t.function.parameters
    })),
    count: ZCODE_TOOLS.length
  };
}

/**
 * Handle health_check tool (full stack status: both engines, instances, jobs)
 */
async function handleHealthCheck() {
  const status = await getStatus();
  const { getInklingStatus } = await import('./server-manager.mjs');
  const inkling = await getInklingStatus();
  const { getLlamaStatus } = await import('./server-manager.mjs');
  const llama = await getLlamaStatus();
  return {
    ...status,
    inkling,
    llama,
    current_reasoning_depth: currentReasoningDepth,
    strata_url: process.env.STRATA_API_URL || 'http://127.0.0.1:47831',
    auto_start: process.env.STRATA_AUTO_START !== '0',
  };
}

/**
 * Handle server_start tool — bring an engine stack up and wait until ready.
 * model: 'swift' (desktop-host stack) or an inkling preset name (port 47832):
 * 'inkling'/'inkling-128k' (working default), 'inkling-64k' (fastest),
 * 'inkling-256k' (vision CPU), 'inkling-256k-nv' (no vision).
 */
async function handleServerStart(args = {}) {
  const model = args.model ?? 'swift';
  if (model !== 'swift') {
    if (model === 'qwen36') {
      const { startLlama, getLlamaStatus } = await import('./server-manager.mjs');
      const result = await startLlama();
      const status = await getLlamaStatus();
      return { started: true, engine: 'llama', action: result.action, ...status };
    }
    const { startInkling, getInklingStatus, modelTarget } = await import('./server-manager.mjs');
    const preset = modelTarget(model).preset;
    const waitS = Number(args.wait_seconds || 0) || undefined;
    const result = await startInkling(waitS ? { waitMs: waitS * 1000, preset } : { preset });
    const status = await getInklingStatus();
    return { started: true, engine: 'inkling', preset, action: result.action, warning: result.warning ?? null, ...status };
  }
  const waitS = Number(args.wait_seconds || 0) || undefined;
  const result = await startServer(waitS ? { waitMs: waitS * 1000 } : {});
  const status = await getStatus();
  return { started: true, engine: 'swift', action: result.action, host_pid: result.hostPid, ...status };
}

/**
 * Handle server_stop tool — stop the engine stack this MCP server manages.
 */
async function handleServerStop(args = {}) {
  if ((args.model ?? 'swift') === 'qwen36') {
    const { stopLlama } = await import('./server-manager.mjs');
    return { engine: 'llama', ...(await stopLlama()) };
  }
  if ((args.model ?? 'swift') !== 'swift') {
    const { stopInkling } = await import('./server-manager.mjs');
    return { engine: 'inkling', ...(await stopInkling({ preset: args.preset })) };
  }
  const result = await stopServer();
  return { engine: 'swift', ...result };
}

// Tool handlers map
const toolHandlers = {
  agent: handleAgent,
  chat_completion: handleChatCompletion,
  run_task_as_subagent: handleRunTaskAsSubagent,
  list_models: async () => {
    const { listCustomModelsSafe, customModelsError, customDataDir } = await import('./custom-models.mjs');
    return {
      built_in: [
        { name: 'swift', note: 'Strata 125B — default, stable agent engine' },
        { name: 'qwen36', note: 'Qwen3.6-35B-A3B IQ4 via llama-server — fast agent engine (thinking ON)' },
        { name: 'inkling*', note: 'BANNED for agent runs (owner verdict)' },
      ],
      custom: listCustomModelsSafe(),
      config_error: customModelsError(),
      config_path: customDataDir(),
      note: 'Fill models.json (keys allowed there) and call seal_models to DPAPI-encrypt it. Keys are never shown here.',
    };
  },
  seal_models: async () => {
    const { sealModels } = await import('./custom-models.mjs');
    return sealModels();
  },
  unseal_models: async () => {
    const { unsealModels } = await import('./custom-models.mjs');
    return unsealModels();
  },
  stop_llama: async () => {
    const { stopLlama } = await import('./server-manager.mjs');
    const result = await stopLlama();
    return { tool: 'stop_llama', ...result, note: 'Qwen3.6 sidecar stopped. It auto-restarts on the next agent/chat call for model qwen36.' };
  },
  set_reasoning_depth: handleSetReasoningDepth,
  get_reasoning_depth: handleGetReasoningDepth,
  list_zcode_tools: handleListZCodeTools,
  health_check: handleHealthCheck,
  server_health: handleHealthCheck,
  server_start: handleServerStart,
  server_stop: handleServerStop
};

// Tool definitions for tools/list
const toolDefinitions = [
  {
    name: 'agent',
    description: 'Run a coding task on the Strata agent (local 125B model), a twin of the built-in Agent tool: it autonomously uses file/bash/search tools inside the working directory, verifies its work, and returns a report in Russian. Reasoning depth is controlled by the caller (off/low/medium/high/max).',
    inputSchema: {
      type: 'object',
      properties: {
        task: { type: 'string', description: 'Complete, self-contained task for the agent' },
        reasoning_depth: { type: 'string', enum: ['off', 'medium', 'high'], default: 'high', description: 'Reasoning depth for the whole run' },
        max_turns: { type: ['number', 'string'], minimum: 0, maximum: 1000, default: 0, description: 'Maximum model turns; 0 = UNLIMITED (default; runs until done, cancelled, or time_budget_s). Accepts a number or a numeric string.' },
        time_budget_s: { type: ['number', 'string'], minimum: 0, description: 'Optional wall-clock budget in seconds; 0/omitted = run as long as needed' },
        context_files: { type: 'array', items: { type: 'string' }, description: 'Files the agent should read first' },
        working_dir: { type: 'string', description: 'Directory the agent works in (default: current workspace)' },
        model: { type: 'string', default: 'swift', description: 'swift (default, 125B), qwen36 (Qwen3.6 IQ4 llama-server, thinking ON), or any custom provider name from models.json (list_models). inkling* banned for agents' }
      },
      required: ['task']
    }
  },
  {
    name: 'chat_completion',
    description: 'Chat completion with Strata Engine (swift-iq2_xs 125B) with reasoning depth control',
    inputSchema: {
      type: 'object',
      properties: {
        messages: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              role: { type: 'string', enum: ['system', 'user', 'assistant', 'tool'] },
              content: { type: ['string', 'null'] },
              tool_calls: { type: 'array' },
              tool_call_id: { type: 'string' }
            },
            required: ['role']
          }
        },
        reasoning_depth: { type: 'string', enum: ['off', 'low', 'medium', 'high', 'max'], default: 'medium' },
        temperature: { type: 'number', minimum: 0, maximum: 2, default: 0.7 },
        max_tokens: { type: 'number', minimum: 1, maximum: 16384, default: 16384 },
        use_tools: { type: 'boolean', default: true },
        model: { type: 'string', default: 'swift', description: 'swift (default), qwen36, or any custom provider name from models.json. inkling* banned for agents' }
      },
      required: ['messages']
    }
  },
  {
    name: 'run_task_as_subagent',
    description: 'Run a complete coding task as a subagent with Strata, returns structured report with quality checks',
    inputSchema: {
      type: 'object',
      properties: {
        task: { type: 'string' },
        reasoning_depth: { type: 'string', enum: ['off', 'medium', 'high'], default: 'high' },
        max_turns: { type: ['number', 'string'], minimum: 0, maximum: 1000, default: 0, description: 'Maximum model turns; 0 = UNLIMITED (default). Accepts a number or a numeric string.' },
        time_budget_s: { type: ['number', 'string'], minimum: 0, description: 'Optional wall-clock budget in seconds; 0/omitted = run as long as needed' },
        context_files: { type: 'array', items: { type: 'string' } },
        working_dir: { type: 'string', description: 'Directory the agent works in (default: current workspace)' },
        model: { type: 'string', default: 'swift', description: 'swift (default), qwen36, or any custom provider name from models.json. inkling* banned for agents' }
      },
      required: ['task']
    }
  },
  {
    name: 'set_reasoning_depth',
    description: 'Set the global reasoning depth for Strata (off, low, medium, high, max)',
    inputSchema: {
      type: 'object',
      properties: {
        depth: { type: 'string', enum: ['off', 'low', 'medium', 'high', 'max'] }
      },
      required: ['depth']
    }
  },
  {
    name: 'get_reasoning_depth',
    description: 'Get the current reasoning depth setting',
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'list_zcode_tools',
    description: 'List all ZCode tools available to Strata',
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'stop_llama',
    description: 'Stop the Qwen3.6 llama-server sidecar (port 47833) when it is no longer needed. Frees ~4.4 GiB VRAM + ~19 GB RAM. Auto-restarts on the next agent/chat call for model qwen36; also stops itself automatically after 1 hour of no work.',
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'list_models',
    description: 'List every model the agent can run: built-in engines plus custom providers from models.json. API keys are never included. Also shows the models.json path to edit.',
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'seal_models',
    description: 'DPAPI-encrypt models.json into models.sealed (CurrentUser — only this Windows account can decrypt) and REMOVE the plaintext. Edit keys via unseal_models first.',
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'unseal_models',
    description: 'Decrypt models.sealed back to plaintext models.json for human editing (sealed copy is removed). Re-seal when done editing.',
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'server_health',
    description: 'Check the full Strata stack status: API reachable, model loaded, engine instances, running operations',
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'server_start',
    description: 'Start the Strata stack automatically: spawns the host server (which brings up the engine) and loads the model, waiting until it is ready. Safe to call when already running.',
    inputSchema: {
      type: 'object',
      properties: {
        wait_seconds: { type: 'number', minimum: 10, maximum: 3600, description: 'How long to wait for the model to become ready (default: 960 s)' },
        model: { type: 'string', default: 'swift', description: 'Which stack to start: swift, qwen36 (llama-server), or inkling' }
      }
    }
  },
  {
    name: 'server_stop',
    description: 'Stop the engine stack: model=swift stops the host this MCP spawned; model=inkling stops the Inkling launch.',
    inputSchema: {
      type: 'object',
      properties: {
        model: { type: 'string', enum: ['swift', 'inkling'], default: 'swift', description: 'swift=desktop-host stack; inkling=the running strata launch' },
        preset: { type: 'string', description: 'Inkling preset name to stop (default: the one configured)' }
      }
    }
  },
  {
    name: 'health_check',
    description: 'Check if Strata Engine is running and responsive',
    inputSchema: { type: 'object', properties: {} }
  }
];

// Main stdio loop
//
// Design notes (why this is not a plain `await handler()` loop):
// - A Strata agent run can last hours. ZCode's MCP client times tool calls out
//   (30 s by default) but resets that timer on every `notifications/progress`
//   it receives — so long-running tools MUST emit progress while they work.
// - While a run is in flight the server must stay responsive: pings, tools/list
//   and NEW tool calls are answered concurrently, and the client may cancel a
//   call at any time (`notifications/cancelled`) — e.g. when the user presses
//   Stop. Handlers therefore run detached from the readline loop and take an
//   AbortSignal.

console.error('[Strata MCP] Starting stdio transport server');
console.error('[Strata MCP] Lazy init: any tool call auto-starts the Strata stack (host + engine) when it is down');
console.error('[Strata MCP] Strata API:', process.env.STRATA_API_URL || 'http://127.0.0.1:47831');
console.error('[Strata MCP] Model:', process.env.STRATA_MODEL_ID || process.env.STRATA_MODEL || 'swift-iq2_xs');

const PROGRESS_INTERVAL_MS = 10000;   // keep-alive progress; resets the client's call timer
const LONG_RUNNING_TOOLS = new Set(['agent', 'run_task_as_subagent', 'chat_completion', 'server_start', 'server_stop', 'server_health', 'health_check']);
const inflight = new Map();           // request id -> AbortController

function sendMessage(message) {
  process.stdout.write(JSON.stringify(message) + '\n');
}

function sendResult(id, result) {
  sendMessage({ jsonrpc: '2.0', id, result });
}

/**
 * Tool results must be MCP CallToolResult-shaped: a `content` array. The MCP
 * SDK client strict-parses tool results and DROPS bare JSON objects (yielding
 * an empty "content": [] on the caller side), so raw objects silently lose
 * their payload. Structured JSON goes in as text plus `structuredContent`.
 */
function sendToolResult(id, result) {
  // Compact JSON: agent reports can be large, and ZCode inlines tool results
  // up to ~100 KB before truncating.
  const text = JSON.stringify(result ?? {});
  sendMessage({
    jsonrpc: '2.0',
    id,
    result: {
      content: [{ type: 'text', text }],
      structuredContent: result ?? {},
      isError: false,
    },
  });
}

function sendError(id, code, message) {
  sendMessage({ jsonrpc: '2.0', id, error: { code, message } });
}

/** notifications/progress — extends the client-side tool call timer. */
function sendProgress(progressToken, progress, message) {
  if (progressToken === undefined || progressToken === null) return;
  const params = { progressToken, progress };
  if (message) params.message = String(message).slice(0, 200);
  sendMessage({ jsonrpc: '2.0', method: 'notifications/progress', params });
}

const rl = createInterface({ input: process.stdin });

for await (const line of rl) {
  if (!line.trim()) continue;

  let message;
  try {
    message = JSON.parse(line);
  } catch {
    continue;
  }

  // Notifications first: cancellation must work while any handler is running.
  if (message.method === 'notifications/cancelled') {
    const requestId = message.params?.requestId;
    const controller = inflight.get(requestId);
    if (controller) {
      inflight.delete(requestId);
      console.error(`[Strata MCP] call ${requestId} cancelled by client`);
      controller.abort(new Error('cancelled by client'));
    }
    continue;
  }
  if (message.id === undefined) continue;   // any other notification: nothing to answer

  const { method, id } = message;

  // Fast-path methods (never blocked by a running agent).
  if (method === 'initialize') {
    sendResult(id, {
      protocolVersion: message.params?.protocolVersion || '2024-11-05',
      capabilities: { tools: {} },
      serverInfo: { name: 'strata-mcp', version: '1.0.0' }
    });
    continue;
  }
  if (method === 'ping') {
    sendResult(id, {});
    continue;
  }
  if (method === 'tools/list') {
    sendResult(id, { tools: toolDefinitions });
    continue;
  }

  if (method === 'tools/call') {
    const { name, arguments: args } = message.params || {};
    const handler = toolHandlers[name];
    if (!handler) {
      sendError(id, -32601, `Unknown tool: ${name}`);
      continue;
    }

    const progressToken = message.params?._meta?.progressToken;
    const controller = new AbortController();
    inflight.set(id, controller);
    const startedAt = Date.now();

    // Keep-alive ticker: without it ZCode kills the call after 30 s. With it,
    // every notification resets the client timer, so the call can run for hours.
    let ticker = null;
    if (progressToken !== undefined && LONG_RUNNING_TOOLS.has(name)) {
      ticker = setInterval(() => {
        if (controller.signal.aborted) return;
        sendProgress(progressToken, Math.round((Date.now() - startedAt) / 1000), `${name} running…`);
      }, PROGRESS_INTERVAL_MS);
      ticker.unref?.();
    }
    // Rich progress from inside the handler (e.g. agent turns); elapsed seconds
    // keep the value monotonic across both sources.
    const onProgress = progressToken !== undefined
      ? info => sendProgress(progressToken, Number.isFinite(info?.progress) ? info.progress : Math.round((Date.now() - startedAt) / 1000), info?.message)
      : null;

    Promise.resolve()
      .then(() => handler(args, { signal: controller.signal, onProgress }))
      .then(result => {
        if (!controller.signal.aborted) sendToolResult(id, result);
      })
      .catch(error => {
        if (controller.signal.aborted) {
          // Client stopped waiting; a late reply is dropped by the client anyway.
          console.error(`[Strata MCP] call ${id} aborted: ${error?.message ?? error}`);
          return;
        }
        console.error(`[Strata MCP] tool ${name} failed: ${error?.stack || error}`);
        sendError(id, -32000, String(error?.message ?? error));
      })
      .finally(() => {
        if (ticker) clearInterval(ticker);
        if (inflight.get(id) === controller) inflight.delete(id);
      });
    continue;
  }

  sendError(id, -32601, `Method not found: ${method}`);
}