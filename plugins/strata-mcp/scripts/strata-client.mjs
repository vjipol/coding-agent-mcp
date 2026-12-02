/**
 * Strata Engine API Client
 * Handles communication with the Strata Engine (swift-iq2_xs 125B model)
 * Supports reasoning depth control: off, low, medium, high, max
 */

const STRATA_BASE_URL = process.env.STRATA_API_URL || process.env.STRATA_BASE_URL || 'http://127.0.0.1:47831';
const STRATA_MODEL = process.env.STRATA_MODEL_ID || process.env.STRATA_MODEL || 'swift-iq2_xs';
const MAX_OUTPUT_TOKENS = parseInt(process.env.STRATA_MAX_OUTPUT_TOKENS || '16384');
const REASONING_BUDGET = parseInt(process.env.STRATA_REASONING_BUDGET || '8192');

/**
 * Reasoning depth levels supported by Strata
 * Maps to extra_body.reasoning.effort parameter
 */
export const REASONING_LEVELS = {
  off: { effort: 'off' },
  low: { effort: 'low' },
  medium: { effort: 'medium' },
  high: { effort: 'high', budget_tokens: 8192 },   // owner rule: high always thinks ~8k; MAX is forbidden (loops)
  max: { effort: 'max', budget_tokens: REASONING_BUDGET }
};

export const REASONING_LEVEL_NAMES = {
  off: 'Отключено',
  low: 'Низкий',
  medium: 'Средний',
  high: 'Высокий',
  max: 'Максимальный'
};

/**
 * Default tools available to Strata (ZCode tools)
 * These are passed to Strata so it can call them
 */
export const ZCODE_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'read_file',
      description: 'Read the contents of a file',
      parameters: {
        type: 'object',
        properties: {
          file_path: { type: 'string', description: 'Absolute path to the file' },
          offset: { type: 'number', description: 'Line number to start reading from' },
          limit: { type: 'number', description: 'Number of lines to read' }
        },
        required: ['file_path']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'write_file',
      description: 'Write content to a file (creates or overwrites)',
      parameters: {
        type: 'object',
        properties: {
          file_path: { type: 'string', description: 'Absolute path to the file' },
          content: { type: 'string', description: 'Content to write' }
        },
        required: ['file_path', 'content']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'edit_file',
      description: 'Edit a file by replacing text',
      parameters: {
        type: 'object',
        properties: {
          file_path: { type: 'string', description: 'Absolute path to the file' },
          old_string: { type: 'string', description: 'Text to replace (must match exactly)' },
          new_string: { type: 'string', description: 'Text to replace with' },
          replace_all: { type: 'boolean', description: 'Replace all occurrences', default: false }
        },
        required: ['file_path', 'old_string', 'new_string']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'bash',
      description: 'Execute a bash command',
      parameters: {
        type: 'object',
        properties: {
          command: { type: 'string', description: 'Command to execute' },
          description: { type: 'string', description: 'Description of what the command does' },
          timeout: { type: 'number', description: 'Timeout in milliseconds', default: 120000 }
        },
        required: ['command', 'description']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'glob',
      description: 'Find files matching a pattern',
      parameters: {
        type: 'object',
        properties: {
          pattern: { type: 'string', description: 'Glob pattern' },
          path: { type: 'string', description: 'Base directory' }
        },
        required: ['pattern']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'grep',
      description: 'Search for text in files',
      parameters: {
        type: 'object',
        properties: {
          pattern: { type: 'string', description: 'Search pattern (regex)' },
          path: { type: 'string', description: 'Base directory' },
          include: { type: 'string', description: 'File pattern to include' }
        },
        required: ['pattern']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'list_dir',
      description: 'List files in a directory',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Directory path' }
        },
        required: ['path']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'todo_write',
      description: 'Create and update a task list',
      parameters: {
        type: 'object',
        properties: {
          todos: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                content: { type: 'string' },
                status: { type: 'string', enum: ['pending', 'in_progress', 'completed'] },
                priority: { type: 'string', enum: ['high', 'medium', 'low'] }
              },
              required: ['content', 'status', 'priority']
            }
          }
        },
        required: ['todos']
      }
    }
  }
];

/**
 * Make HTTP request to Strata API
 */
const HTML_RETRY_LIMIT = 5;   // the host serves its SPA for a few seconds right after an engine (re)load
const HTML_RETRY_DELAY_MS = 4000;
// Hard ceiling for ONE chat request. Generation of 16k tokens on the local GPU
// can take well over 10 minutes, so this must stay generous — but it MUST exist:
// without it a wedged engine leaves the request hanging forever (the "ZCode is
// frozen" failure mode). Override with STRATA_CHAT_TIMEOUT_S.
const CHAT_COMPLETION_TIMEOUT_MS = parseInt(process.env.STRATA_CHAT_TIMEOUT_S || '1800', 10) * 1000;

async function postJson(url, body, { timeoutMs = CHAT_COMPLETION_TIMEOUT_MS, signal, apiKey, headers: extraHeaders = {} } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`Strata API request timed out after ${Math.round(timeoutMs / 1000)} s`)), timeoutMs);
  // External cancellation (client stopped the tool call) wins over the timer.
  const onExternalAbort = () => controller.abort(signal?.reason);
  signal?.addEventListener('abort', onExternalAbort, { once: true });
  const auth = apiKey ? { authorization: `Bearer ${apiKey}` } : {};
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...auth, ...extraHeaders },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const text = await response.text();
    let data = null;
    const isHtml = /^\s*<!doctype html/i.test(text);
    if (!isHtml) {
      try { data = JSON.parse(text); } catch { /* leave null */ }
    }
    return { response, text, data, isHtml };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onExternalAbort);
  }
}

async function strataRequest(endpoint, body, { baseUrl, signal, apiKey, headers: extraHeaders } = {}) {
  const url = `${baseUrl || STRATA_BASE_URL}${endpoint}`;

  let last = null;
  for (let attempt = 0; attempt <= HTML_RETRY_LIMIT; attempt++) {
    if (attempt > 0) {
      console.error(`[strata-client] ${endpoint}: got HTML (engine switching?), retry ${attempt}/${HTML_RETRY_LIMIT} in ${HTML_RETRY_DELAY_MS} ms`);
      await new Promise(r => setTimeout(r, HTML_RETRY_DELAY_MS));
    }
    last = await postJson(url, body, { signal, apiKey, headers: extraHeaders });
    if (!last.isHtml) break;
  }

  if (last.isHtml) {
    throw new Error(`Strata API error (${last.response.status}): got the web UI page instead of JSON from ${endpoint} — the engine is (re)loading, retry shortly`);
  }
  if (!last.response.ok) {
    throw new Error(`Strata API error (${last.response.status}): ${JSON.stringify(last.data?.error ?? last.data).slice(0, 300)}`);
  }
  return last.data;
}

/**
 * Chat completion with reasoning depth control.
 * baseUrl/modelId: target a different engine (e.g. Inkling on :47832).
 */
export async function chatCompletion(messages, options = {}) {
  const {
    reasoningDepth = 'medium',
    tools,
    toolChoice,
    temperature = 0.7,
    maxTokens = MAX_OUTPUT_TOKENS,
    stream = false,
    baseUrl,
    modelId,
    signal,
    extraBody,
    timeoutMs,
    apiKey,
    headers: extraHeaders = {}
  } = options;

  const reasoningConfig = REASONING_LEVELS[reasoningDepth] || REASONING_LEVELS.medium;

  const body = {
    model: modelId || STRATA_MODEL,
    messages,
    max_tokens: maxTokens,
    temperature,
    stream
  };

  // Inkling has no reasoning_content trace — only send effort to engines that use it.
  if (!baseUrl) {
    body.extra_body = { reasoning: reasoningConfig };
  }
  // llama-server sidecar: merge caller extras (e.g. chat_template_kwargs).
  if (extraBody) {
    Object.assign(body, extraBody);
  }

  // Only add tools if provided
  if (tools !== undefined) {
    body.tools = tools;
    body.tool_choice = toolChoice || 'auto';
  }

  const result = await strataRequest('/v1/chat/completions', body, { baseUrl, signal, ...(timeoutMs ? { timeoutMs } : {}), ...(apiKey || extraHeaders && Object.keys(extraHeaders).length ? { apiKey, headers: extraHeaders } : {}) });
  return result;
}

/**
 * Simple chat completion without tools (for reasoning-only tasks)
 */
export async function simpleChatCompletion(messages, reasoningDepth = 'medium', maxTokens = MAX_OUTPUT_TOKENS) {
  const reasoningConfig = REASONING_LEVELS[reasoningDepth] || REASONING_LEVELS.medium;

  const body = {
    model: STRATA_MODEL,
    messages,
    max_tokens: maxTokens,
    temperature: 0.7,
    extra_body: {
      reasoning: reasoningConfig
    }
  };

  const result = await strataRequest('/v1/chat/completions', body);
  return result;
}

/**
 * Execute a tool call and return result
 * This is called when Strata requests a tool execution
 */
export async function executeToolCall(toolCall, availableTools) {
  const { name, arguments: args } = toolCall.function;
  
  // Find the tool implementation
  const tool = availableTools.find(t => t.function.name === name);
  if (!tool) {
    return {
      error: `Tool not found: ${name}`,
      available: availableTools.map(t => t.function.name)
    };
  }

  try {
    // Parse arguments
    const parsedArgs = typeof args === 'string' ? JSON.parse(args) : args;
    
    // Execute the tool (this would be implemented by the MCP server)
    // For now, return a placeholder - actual execution happens in mcp-server.mjs
    return {
      tool: name,
      args: parsedArgs,
      // Result will be filled by the actual tool executor
      _needsExecution: true
    };
  } catch (error) {
    return { error: `Failed to parse tool arguments: ${error.message}` };
  }
}

/**
 * Get available reasoning levels
 */
export function getReasoningLevels() {
  return Object.entries(REASONING_LEVELS).map(([key, value]) => ({
    id: key,
    name: REASONING_LEVEL_NAMES[key],
    config: value
  }));
}

/**
 * Check if Strata is available
 */
export async function checkStrataHealth() {
  try {
    const response = await fetch(`${STRATA_BASE_URL}/v1/models`);
    return response.ok;
  } catch {
    return false;
  }
}

/**
 * Get model info
 */
export async function getModelInfo() {
  const response = await fetch(`${STRATA_BASE_URL}/v1/models`);
  return response.json();
}