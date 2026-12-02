# Strata MCP Plugin for ZCode

MCP server for Strata Engine (swift-iq2_xs 125B model) with reasoning depth control and subagent support.

## Features

- 🚀 **HTTP/SSE MCP Server** on port 3456
- 🧠 **Reasoning Control**: off, low, medium, high, max (8k budget)
- 🤖 **Subagent Execution**: Run complete coding tasks
- 📊 **Quality Reports**: Bilingual (RU/EN) with Q2 quantization checks
- ⚡ **Lazy Initialization**: Starts on first tool call
- 🔧 **ZCode Tools Access**: Strata can use read/write/edit/bash/glob/grep tools

## Quick Start

### Prerequisites

1. Strata Engine running with swift-iq2_xs model at `http://127.0.0.1:47831/v1`
2. Node.js 18+ installed

### Installation

```bash
# From the coding-agent-mcp workspace root
cd plugins/strata-mcp
npm install

# Start the server (for testing)
npm start
```

### As ZCode Plugin

1. Open ZCode → Plugin Marketplace → Add → Add Plugin Marketplace
2. Select the `plugins/` folder (parent of strata-mcp)
3. Find "Strata MCP" in the marketplace and click Install
4. Use tools via `mcp__strata-mcp__<tool_name>`

## Tools

| Tool | Description |
|------|-------------|
| `chat_completion` | Chat with reasoning depth control |
| `run_task_as_subagent` | Execute complete coding task |
| `set_reasoning_depth` | Set global reasoning level |
| `get_reasoning_depth` | Get current reasoning level |
| `list_zcode_tools` | List available tools |
| `health_check` | Check Strata connectivity |

## Reasoning Depth

| Level | Effort | Budget | Best For |
|-------|--------|--------|----------|
| `off` | none | 0 | Simple facts |
| `low` | low | ~2k | Quick answers |
| `medium` | medium | ~4k | General (default) |
| `high` | high | ~6k | Coding, analysis |
| `max` | max | 8192 | Architecture, deep reasoning |

## Configuration

Environment variables (in `.mcp.json`):
```json
{
  "STRATA_BASE_URL": "http://127.0.0.1:47831/v1",
  "STRATA_MODEL": "swift-iq2_xs",
  "STRATA_MAX_OUTPUT_TOKENS": "16384",
  "STRATA_REASONING_BUDGET": "8192",
  "PORT": "3456"
}
```

## Example Usage

```javascript
// Simple chat with high reasoning
const result = await mcp__strata-mcp__chat_completion({
  messages: [{ role: "user", content: "Explain React hooks" }],
  reasoning_depth: "high"
});

// Run a coding task as subagent
const result = await mcp__strata-mcp__run_task_as_subagent({
  task: "Create a React component for a todo list with add/remove/toggle",
  reasoning_depth: "high",
  max_turns: 10,
  context_files: ["package.json", "src/App.jsx"]
});
```

## Quality Checks

Each response includes Q2 quantization quality assessment:
- **Low risk ✅** - Clean output
- **Medium risk ⚠️** - Minor artifacts detected
- **High risk ❌** - Significant issues, review carefully

## License

MIT