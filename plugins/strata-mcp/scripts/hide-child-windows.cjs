'use strict';
/**
 * Preload patch (NODE_OPTIONS=--require <this file>): every child process the
 * host spawns gets windowsHide=true. Without it a console-less host makes each
 * console child (nvidia-smi, python CLI, …) open its own conhost window, which
 * flashes on screen. Applied only to stacks started by the strata-mcp plugin —
 * no Strata files are modified.
 */
const cp = require('node:child_process');
const { promisify } = require('node:util');

function withHide(options) {
  if (options && typeof options === 'object') {
    return options.windowsHide === true ? options : { ...options, windowsHide: true };
  }
  return { windowsHide: true };
}

// ---- spawn ----------------------------------------------------------------
const origSpawn = cp.spawn;
cp.spawn = function patchedSpawn(command, args, options) {
  // (command, options) / (command) forms
  if (options === undefined && (args === undefined || (typeof args === 'object' && !Array.isArray(args)))) {
    return origSpawn.call(this, command, args, withHide());
  }
  if (options && typeof options === 'object' && !Array.isArray(options)) {
    return origSpawn.call(this, command, args, withHide(options));
  }
  return origSpawn.call(this, command, args, options);
};

// ---- execFile (callback and promise forms) --------------------------------
const origExecFile = cp.execFile;
function patchedExecFile(file, a, b, c) {
  if (typeof a === 'function') return origExecFile.call(this, file, withHide(), a);
  if (typeof b === 'function') {
    if (Array.isArray(a)) return origExecFile.call(this, file, a, withHide(), b);
    return origExecFile.call(this, file, withHide(a), b);
  }
  if (typeof c === 'function') return origExecFile.call(this, file, a, withHide(b), c);
  if (a === undefined) return origExecFile.call(this, file, withHide());
  if (Array.isArray(a)) return origExecFile.call(this, file, a, withHide(b));
  return origExecFile.call(this, file, withHide(a));
}
// Custom promisify that mirrors node's own execFile promise ({ stdout, stderr }):
// the generic promisify loses the second value (stderr) and — worse — resolves
// with undefined for hosts that destructure { stdout } (GPU probe went "CPU only").
const kCustom = Symbol.for('nodejs.util.promisify.custom');
patchedExecFile[kCustom] = (file, args, opts) => new Promise((resolve, reject) => {
  origExecFile(file, Array.isArray(args) ? args : [], withHide(opts), (err, stdout, stderr) => {
    if (err) { err.stdout = stdout; err.stderr = stderr; reject(err); }
    else resolve({ stdout, stderr });
  });
});
cp.execFile = patchedExecFile;

// ---- exec (shell) ----------------------------------------------------------
const origExec = cp.exec;
cp.exec = function patchedExec(cmd, opts, cb) {
  if (typeof opts === 'function') return origExec.call(this, cmd, withHide(), opts);
  if (typeof cb === 'function') return origExec.call(this, cmd, withHide(opts), cb);
  if (opts === undefined) return origExec.call(this, cmd, withHide());
  return origExec.call(this, cmd, withHide(opts));
};
