// ffmpeg.audio.wasm – full build (GPL-2.0-or-later): the ffmpeg command line
// tool with LAME, Opus and Rubber Band, compiled with pthreads.
//
//   import { createFFmpeg } from './full.js';
//   const ff = await createFFmpeg();
//   const { exitCode, outputs } = await ff.run(['-i', 'in.wav', 'out.mp3'],
//     { inputs: { 'in.wav': bytes }, outputs: ['out.mp3'] });
//
// Plain ESM, no dependencies. Works in browsers (main thread or worker; the
// page must be cross-origin isolated, see the README section "Serving the full
// build") and in Node >= 18. Expects ffmpeg.js and ffmpeg.wasm next to this file.
//
// Every run() gets a fresh Emscripten instance (the runtime is torn down when
// ffmpeg exits), but the compiled WebAssembly.Module is shared, so only the
// first run fetches and compiles the wasm. Runs on one instance are queued and
// executed one after another.

import createFFmpegCore from './ffmpeg.js';

const IS_NODE = typeof process !== 'undefined' && !!process.versions?.node && process.type !== 'renderer';
const DEFAULT_ARGS = ['-hide_banner', '-nostdin', '-y', '-nostats', '-progress', 'pipe:1'];
const WORK_DIR = '/work';
const BLOB_DIR = '/blobs';
// Lines ffmpeg's -progress writes to stdout: key=value.
const PROGRESS_LINE = /^([a-z_0-9]+)=(.*)$/;
const DURATION_LINE = /^\s*Duration:\s*(\d+):(\d\d):(\d\d(?:\.\d+)?)/;

const moduleCache = new Map();

function checkEnvironment() {
  if (typeof crossOriginIsolated !== 'undefined' && !crossOriginIsolated) {
    throw new Error(
      'ffmpeg.audio.wasm full build: this page is not cross-origin isolated, so SharedArrayBuffer ' +
      '(needed for the threaded ffmpeg build) is not available. Serve the page with the headers ' +
      '"Cross-Origin-Opener-Policy: same-origin" and "Cross-Origin-Embedder-Policy: require-corp" ' +
      '(see the README section "Serving the full build").');
  }
  if (typeof SharedArrayBuffer === 'undefined') {
    throw new Error('ffmpeg.audio.wasm full build: SharedArrayBuffer is not available in this environment.');
  }
}

async function compileWasm(source) {
  if (source instanceof WebAssembly.Module) return source;
  if (source instanceof ArrayBuffer || ArrayBuffer.isView(source)) return WebAssembly.compile(source);
  const url = source instanceof URL ? source : new URL(source, import.meta.url);
  if (IS_NODE && url.protocol === 'file:') {
    const { readFile } = await import('node:fs/promises');
    return WebAssembly.compile(await readFile(url));
  }
  const response = await fetch(url);
  if (!response.ok) throw new Error(`ffmpeg.audio.wasm: fetching ${url} failed: ${response.status}`);
  if (WebAssembly.compileStreaming && (response.headers.get('content-type') || '').startsWith('application/wasm')) {
    return WebAssembly.compileStreaming(response);
  }
  return WebAssembly.compile(await response.arrayBuffer());
}

function loadWasm(source) {
  const key = source ?? new URL('./ffmpeg.wasm', import.meta.url).href;
  if (typeof key !== 'string' && !(key instanceof URL)) return compileWasm(key);
  const k = String(key);
  if (!moduleCache.has(k)) {
    const p = compileWasm(key);
    moduleCache.set(k, p);
    p.catch(() => moduleCache.delete(k));
  }
  return moduleCache.get(k);
}

function toBytes(data) {
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  throw new TypeError('ffmpeg.audio.wasm: an input must be a File, Blob, Uint8Array or ArrayBuffer');
}

function parentDirs(path) {
  const parts = path.split('/').filter(Boolean);
  parts.pop();
  return parts.length ? parts.join('/') : null;
}

/**
 * Run ffmpeg once in a fresh Emscripten instance.
 * Completion comes from Emscripten's onExit (the exit code of main), not from log text.
 */
async function runOnce(wasmModule, args, opts, globalLog) {
  const { inputs = {}, outputs = [], onProgress, onLog } = opts;
  const log = [];
  let duration = null;
  let time = 0;
  let settled = false;
  let resolveDone, rejectDone;
  const done = new Promise((resolve, reject) => { resolveDone = resolve; rejectDone = reject; });
  const finish = (fn, value) => { if (!settled) { settled = true; fn(value); } };

  const emit = (line, stream) => {
    log.push(line);
    try { onLog?.(line); } catch (e) { console.error(e); }
    try { globalLog?.(line, stream); } catch (e) { console.error(e); }
  };
  const progress = (ratio) => {
    if (!onProgress) return;
    try { onProgress({ ratio, time, duration }); } catch (e) { console.error(e); }
  };

  const onStdout = (line) => {
    const m = PROGRESS_LINE.exec(line);
    if (!m) { emit(line, 'stdout'); return; }
    if (m[1] === 'out_time_us') {
      const us = Number(m[2]);
      if (Number.isFinite(us) && us >= 0) time = us / 1e6;
    } else if (m[1] === 'progress') {
      // One progress block is complete.
      progress(duration ? Math.min(1, time / duration) : null);
    }
  };
  const onStderr = (line) => {
    if (duration === null) {
      const m = DURATION_LINE.exec(line);
      if (m) duration = Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
      if (duration === 0) duration = null;
    }
    emit(line, 'stderr');
  };

  // Emscripten's Node quit handler sets process.exitCode to ffmpeg's exit code;
  // a failed conversion must not make the host process fail.
  const savedExitCode = IS_NODE ? process.exitCode : undefined;

  const core = await createFFmpegCore({
    // Reuse the compiled module; pthread workers receive it from here as well.
    instantiateWasm(imports, receive) {
      WebAssembly.instantiate(wasmModule, imports).then(
        (instance) => receive(instance, wasmModule),
        (e) => finish(rejectDone, e));
      return {};
    },
    print: onStdout,
    printErr: onStderr,
    onExit: (code) => finish(resolveDone, code),
    onAbort: (what) => finish(rejectDone, new Error(`ffmpeg aborted: ${what}`)),
  });

  try {
    const FS = core.FS;
    FS.mkdirTree(WORK_DIR);
    FS.chdir(WORK_DIR);

    const canMountBlobs = typeof FileReaderSync !== 'undefined' && typeof Blob !== 'undefined';
    const blobs = [];
    for (const [name, data] of Object.entries(inputs)) {
      if (name.startsWith('/')) throw new Error(`ffmpeg.audio.wasm: input names must be relative (${name})`);
      const dir = parentDirs(name);
      if (dir) FS.mkdirTree(`${WORK_DIR}/${dir}`);
      if (typeof Blob !== 'undefined' && data instanceof Blob) {
        if (canMountBlobs) blobs.push({ name, data });
        else FS.writeFile(name, new Uint8Array(await data.arrayBuffer()));
      } else {
        FS.writeFile(name, toBytes(data));
      }
    }
    if (blobs.length) {
      // WORKERFS reads File/Blob contents lazily with FileReaderSync: no copy.
      FS.mkdir(BLOB_DIR);
      FS.mount(core.WORKERFS, { blobs }, BLOB_DIR);
      for (const { name } of blobs) FS.symlink(`${BLOB_DIR}/${name}`, `${WORK_DIR}/${name}`);
    }
    for (const name of outputs) {
      const dir = parentDirs(name);
      if (dir) FS.mkdirTree(`${WORK_DIR}/${dir}`);
    }

    // With PROXY_TO_PTHREAD, callMain starts main() on a pthread and returns at once;
    // the exit code arrives through onExit.
    try {
      core.callMain([...DEFAULT_ARGS, ...args]);
    } catch (e) {
      if (!(e && e.name === 'ExitStatus')) finish(rejectDone, e);
    }
    const exitCode = await done;

    const result = { exitCode, outputs: {}, log };
    for (const name of outputs) {
      try {
        result.outputs[name] = FS.readFile(name);
      } catch {
        // Output not written (failed run); leave it out.
      }
    }
    if (exitCode === 0) {
      if (duration !== null) time = Math.max(time, duration);
      progress(1);
    }
    return result;
  } finally {
    if (IS_NODE) process.exitCode = savedExitCode;
  }
}

/**
 * Create an ffmpeg instance. Resolves once the wasm is compiled and the version
 * is known (a quick `ffmpeg -version` run).
 */
export async function createFFmpeg(options = {}) {
  checkEnvironment();
  const wasmModule = await loadWasm(options.wasm);
  let queue = Promise.resolve();

  const ff = {
    version: '',
    run(args, runOptions = {}) {
      if (!Array.isArray(args)) return Promise.reject(new TypeError('ffmpeg.audio.wasm: args must be an array of strings'));
      const p = queue.then(() => runOnce(wasmModule, args.map(String), runOptions, options.log));
      queue = p.catch(() => {});
      return p;
    },
  };

  const versionRun = await runOnce(wasmModule, ['-version'], {}, null);
  const m = versionRun.log.map((l) => /^ffmpeg version (\S+)/.exec(l)).find(Boolean);
  ff.version = m ? m[1] : '';
  return ff;
}

export default createFFmpeg;
