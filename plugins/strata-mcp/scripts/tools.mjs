/**
 * Tool executors available to the Strata agent.
 * One set, used by both the MCP server and the agent loop.
 * Relative paths resolve against the agent's working directory.
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';

const MAX_TOOL_RESULT_CHARS = 12000;
// Builds (gradle, npm install, long test suites) routinely take minutes — a
// 120 s default killed them mid-run. Override with STRATA_BASH_TIMEOUT_S.
const DEFAULT_BASH_TIMEOUT_MS = parseInt(process.env.STRATA_BASH_TIMEOUT_S || '600', 10) * 1000;

function clip(value) {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  if (text.length <= MAX_TOOL_RESULT_CHARS) return value;
  return text.slice(0, MAX_TOOL_RESULT_CHARS)
    + `\n…[truncated ${text.length - MAX_TOOL_RESULT_CHARS} chars]`;
}

function resolveIn(baseDir, p) {
  if (!p) return p;
  return path.isAbsolute(p) ? p : path.resolve(baseDir, p);
}

/** Windows drives are case-insensitive; containment checks must ignore case. */
function isInside(baseDir, target) {
  const rel = path.relative(baseDir, target);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

export function createExecutors({ baseDir = process.cwd(), signal = null } = {}) {
  const base = path.resolve(baseDir);

  /** Kill a spawned process tree; used on timeout and on client cancellation. */
  const killTree = pid => spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
    .on('error', () => { /* process already gone */ });

  return {
    read_file: async ({ file_path, offset = 0, limit = 2000 }) => {
      try {
        const p = resolveIn(base, file_path);
        const content = await fs.readFile(p, 'utf-8');
        const lines = content.split('\n');
        const start = Math.max(0, offset);
        const end = limit > 0 ? Math.min(lines.length, start + limit) : lines.length;
        const body = lines.slice(start, end)
          .map((line, i) => `${String(start + i + 1).padStart(5)}\t${line}`)
          .join('\n');
        return clip({ file: p, total_lines: lines.length, content: body });
      } catch (error) {
        return { error: error.message };
      }
    },

    write_file: async ({ file_path, content }) => {
      try {
        const p = resolveIn(base, file_path);
        await fs.mkdir(path.dirname(p), { recursive: true });
        await fs.writeFile(p, content, 'utf-8');
        return { success: true, file: p, bytes: Buffer.byteLength(content) };
      } catch (error) {
        return { error: error.message };
      }
    },

    edit_file: async ({ file_path, old_string, new_string, replace_all = false }) => {
      try {
        const p = resolveIn(base, file_path);
        let content = await fs.readFile(p, 'utf-8');
        if (!content.includes(old_string)) {
          return { error: 'old_string not found in file' };
        }
        if (replace_all) {
          content = content.replaceAll(old_string, new_string);
        } else {
          const first = content.indexOf(old_string);
          const second = content.indexOf(old_string, first + 1);
          if (second !== -1) {
            return { error: 'old_string matches multiple places; add surrounding context or set replace_all' };
          }
          content = content.slice(0, first) + new_string + content.slice(first + old_string.length);
        }
        await fs.writeFile(p, content, 'utf-8');
        return { success: true, file: p };
      } catch (error) {
        return { error: error.message };
      }
    },

    bash: async ({ command, description, timeout }) => {
      const timeoutMs = Number(timeout) > 0 ? Number(timeout) : DEFAULT_BASH_TIMEOUT_MS;
      return new Promise((resolve) => {
        const proc = spawn('bash', ['-c', command], {
          cwd: base,
          windowsHide: true,
          env: { ...process.env, STRATA_QUIET: '1' },
        });
        let stdout = '', stderr = '', timedOut = false, cancelled = false;
        // node's spawn `timeout` option only kills bash.exe — children (gradle
        // daemons, python servers) survive, keep the pipes open and hang the
        // executor. Kill the whole tree instead (timeout AND cancellation).
        const killNow = why => { timedOut = why === 'timeout'; cancelled = why === 'cancelled'; killTree(proc.pid); };
        const killer = setTimeout(() => killNow('timeout'), timeoutMs);
        const onAbort = () => killNow('cancelled');
        signal?.addEventListener('abort', onAbort, { once: true });
        proc.stdout.on('data', d => { stdout += d; });
        proc.stderr.on('data', d => { stderr += d; });
        proc.on('error', err => { clearTimeout(killer); signal?.removeEventListener('abort', onAbort); resolve({ error: err.message }); });
        proc.on('close', code => {
          clearTimeout(killer);
          signal?.removeEventListener('abort', onAbort);
          const result = cancelled
            ? { code: null, stdout: stdout.slice(0, MAX_TOOL_RESULT_CHARS), stderr: stderr.slice(0, 4000), error: 'cancelled by client' }
            : timedOut
              ? { code: null, stdout: stdout.slice(0, MAX_TOOL_RESULT_CHARS), stderr: stderr.slice(0, 4000), error: `Command timed out after ${Math.round(timeoutMs / 1000)} s and was killed` }
              : { code, stdout: stdout.slice(0, MAX_TOOL_RESULT_CHARS), stderr: stderr.slice(0, 4000) };
          resolve(clip(result));
        });
      });
    },

    glob: async ({ pattern }) => {
      try {
        const proc = spawn('bash', ['-c', `cd ${JSON.stringify(base)} && ls -d ${pattern} 2>/dev/null | head -200`], { windowsHide: true });
        let out = '';
        proc.stdout.on('data', d => { out += d; });
        return new Promise(resolve => {
          proc.on('error', err => resolve({ error: err.message }));
          proc.on('close', () => resolve({ files: out.split('\n').filter(Boolean) }));
        });
      } catch (error) {
        return { error: error.message };
      }
    },

    grep: async ({ pattern, include }) => {
      try {
        const inc = include ? ` --include ${JSON.stringify(include)}` : '';
        const cmd = `cd ${JSON.stringify(base)} && grep -rn${inc} -e ${JSON.stringify(pattern)} . 2>/dev/null | head -100`;
        const proc = spawn('bash', ['-c', cmd], { windowsHide: true });
        let out = '';
        proc.stdout.on('data', d => { out += d; });
        return new Promise(resolve => {
          proc.on('error', err => resolve({ error: err.message }));
          proc.on('close', code => resolve(clip({ code, matches: out })));
        });
      } catch (error) {
        return { error: error.message };
      }
    },

    list_dir: async ({ path: dir = '.' }) => {
      try {
        const p = resolveIn(base, dir);
        const entries = await fs.readdir(p, { withFileTypes: true });
        return {
          dir: p,
          entries: entries.slice(0, 500).map(e => ({ name: e.name, type: e.isDirectory() ? 'directory' : 'file' })),
        };
      } catch (error) {
        return { error: error.message };
      }
    },

    todo_write: async ({ todos }) => ({ success: true, todos }),
  };
}

/** Default executors bound to the process working directory (MCP server use). */
export const toolExecutors = createExecutors();

/** Path containment guard shared by the agent loop. */
export const pathGuard = { resolveIn, isInside };
