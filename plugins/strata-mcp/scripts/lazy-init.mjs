/**
 * Lazy initialization for the Strata MCP server.
 *
 * The MCP server itself is stateless; "initializing" means making sure the
 * Strata stack (host server + engine) is up and the model is ready. When a
 * tool is called while the stack is down, it is started automatically
 * (STRATA_AUTO_START=0 turns that off).
 */

import { checkHealth, startServer, ensureReady } from './server-manager.mjs';

let initialized = false;      // model was ready at least once in this process
let ensurePromise = null;     // singleton for concurrent tool calls

export function autoStartEnabled() {
  return process.env.STRATA_AUTO_START !== '0';
}

/**
 * Make sure Strata is usable. Fast path: health probe + instance state (the
 * native state is warm-cached by the host after its first refresh). Slow path:
 * start the stack and wait for the engine to be ready (lazy engine start).
 */
export async function initializeServer() {
  if (initialized) {
    const health = await checkHealth();
    if (health.modelReady) {
      const state = await getReadyInstance();
      if (state) return { action: 'ready' };
    }
    initialized = false;     // stack went away — fall through and bring it back
  }
  if (ensurePromise) return ensurePromise;

  ensurePromise = (async () => {
    const health = await checkHealth();
    if (health.modelReady) {
      const state = await getReadyInstance();
      if (state) {
        initialized = true;
        return { action: 'ready' };
      }
    }
    if (!autoStartEnabled()) {
      throw new Error(
        `Strata is not running (api up=${health.up}, model ready=${health.modelReady}). `
        + `Auto-start is disabled; start Strata or call the server_start tool.`,
      );
    }
    const result = await startServer();
    await ensureReady();
    initialized = true;
    return result;
  })().finally(() => { ensurePromise = null; });

  return ensurePromise;
}

/** Instance readiness gate; null when the native state is unreachable. */
async function getReadyInstance() {
  try {
    const { getNativeState } = await import('./server-manager.mjs');
    const state = await getNativeState(25000);
    const mine = state?.instances.find(i => i.model === (process.env.STRATA_MODEL_ID || 'swift-iq2_xs'));
    return mine?.status === 'ready' ? mine : null;
  } catch {
    return null;
  }
}

/**
 * Kept for compatibility with the existing imports; the real state lives in
 * server-manager now.
 */
export async function getInitializationStatus() {
  const health = await checkHealth();
  return {
    initialized,
    initializing: ensurePromise !== null,
    apiUp: health.up,
    modelReady: health.modelReady,
  };
}
