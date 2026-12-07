// ffmpeg.audio.wasm – decode build.
// Plain ESM, no dependencies. Works in browsers, workers, Node >= 18, Deno and Bun.
// No SharedArrayBuffer, so no COOP/COEP headers are needed.

const WASI_EBADF = 8;
const WASI_ENOSYS = 52;

// The decoder never touches files, so WASI only needs a log sink and a clock.
function wasiImports(getMemory, log) {
  const dec = new TextDecoder();
  let line = '';
  const nosys = () => WASI_ENOSYS;
  return {
    fd_write(fd, iovs, iovsLen, nwritten) {
      const view = new DataView(getMemory().buffer);
      let total = 0;
      for (let i = 0; i < iovsLen; i++) {
        const ptr = view.getUint32(iovs + i * 8, true);
        const len = view.getUint32(iovs + i * 8 + 4, true);
        line += dec.decode(new Uint8Array(getMemory().buffer, ptr, len));
        total += len;
      }
      let nl;
      while ((nl = line.indexOf('\n')) >= 0) {
        log(line.slice(0, nl), fd);
        line = line.slice(nl + 1);
      }
      view.setUint32(nwritten, total, true);
      return 0;
    },
    clock_time_get(_id, _precision, out) {
      const ns = BigInt(Math.round(performance.now() * 1e6));
      new DataView(getMemory().buffer).setBigUint64(out, ns, true);
      return 0;
    },
    environ_sizes_get(count, size) {
      const v = new DataView(getMemory().buffer);
      v.setUint32(count, 0, true);
      v.setUint32(size, 0, true);
      return 0;
    },
    environ_get: () => 0,
    fd_prestat_get: () => WASI_EBADF, // no preopened directories
    fd_prestat_dir_name: () => WASI_EBADF,
    fd_close: nosys,
    fd_fdstat_get: nosys,
    fd_fdstat_set_flags: nosys,
    fd_read: nosys,
    fd_seek: nosys,
    path_open: nosys,
    poll_oneoff: nosys,
    proc_exit(code) {
      throw new Error(`ffmpeg.audio.wasm exited with code ${code}`);
    },
  };
}

const moduleCache = new Map(); // compiled modules, keyed by URL

function loadModule(source) {
  if (source instanceof WebAssembly.Module || source instanceof ArrayBuffer || ArrayBuffer.isView(source))
    return compileModule(source);
  const key = String(source ?? '');
  if (!moduleCache.has(key)) {
    const p = compileModule(source);
    p.catch(() => moduleCache.delete(key));
    moduleCache.set(key, p);
  }
  return moduleCache.get(key);
}

async function compileModule(source) {
  if (source instanceof WebAssembly.Module) return source;
  if (source instanceof ArrayBuffer || ArrayBuffer.isView(source)) return WebAssembly.compile(source);
  const url = source instanceof URL ? source : new URL(source ?? './decode.wasm', import.meta.url);
  if (url.protocol === 'file:') {
    const { readFile } = await import('node:fs/promises');
    return WebAssembly.compile(await readFile(url));
  }
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Failed to fetch ${url}: ${res.status}`);
  // compileStreaming needs the application/wasm MIME type; fall back if a server gets it wrong.
  return WebAssembly.compileStreaming
    ? WebAssembly.compileStreaming(res).catch(async () => WebAssembly.compile(await (await fetch(url)).arrayBuffer()))
    : WebAssembly.compile(await res.arrayBuffer());
}

const LOG_LEVELS = { quiet: -8, panic: 0, fatal: 8, error: 16, warning: 24, info: 32, verbose: 40, debug: 48 };

/**
 * Load the decoder module. Loading is the expensive part: create one module and
 * open as many files with it as needed (one at a time per module instance).
 * @param {import('./decode').DecoderOptions} [options]
 */
export async function createDecoder(options = {}) {
  const module = await loadModule(options.wasm);
  let memory;
  const log = options.log ?? ((msg) => console.warn('[ffmpeg]', msg));
  const instance = await WebAssembly.instantiate(module, {
    wasi_snapshot_preview1: wasiImports(() => memory, log),
    // Emscripten STANDALONE_WASM builds report memory growth; views are recreated on every access anyway.
    env: { emscripten_notify_memory_growth() {} },
  });
  const x = instance.exports;
  memory = x.memory;
  x._initialize?.();
  x.dec_set_log_level(LOG_LEVELS[options.logLevel ?? 'error']);

  const u8 = () => new Uint8Array(memory.buffer);
  const cstr = (ptr) => {
    if (!ptr) return null;
    const m = u8();
    let end = ptr;
    while (m[end]) end++;
    return new TextDecoder().decode(m.subarray(ptr, end));
  };

  return {
    /** FFmpeg version string of this build. */
    version: cstr(x.dec_version()),

    /** Current size of the wasm linear memory, in bytes. */
    memoryBytes: () => memory.buffer.byteLength,

    /**
     * Open a file from memory. The bytes are copied into wasm memory.
     * @param {ArrayBuffer | ArrayBufferView} bytes
     */
    open(bytes, { filename } = {}) {
      const src = bytes instanceof ArrayBuffer ? new Uint8Array(bytes)
        : new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      const ptr = x.malloc(src.byteLength || 1);
      if (!ptr) throw new Error('Out of memory while copying input');
      u8().set(src, ptr);
      const h = x.dec_open(ptr, src.byteLength); // takes ownership of ptr
      if (!h) throw new Error('Out of memory');
      const fail = (what) => new Error(`${what}: ${cstr(x.dec_error(h)) ?? 'unknown error'}`);
      const openError = cstr(x.dec_error(h));
      if (openError) {
        x.dec_close(h);
        throw new Error(openError);
      }
      let closed = false;
      let selected = false;
      const check = () => { if (closed) throw new Error('Decoder is closed'); };

      const file = {
        /**
         * Container and stream information in the same structure as
         * `ffprobe -show_format -show_streams -of json`.
         */
        probe() {
          check();
          const info = JSON.parse(cstr(x.dec_probe_json(h)));
          if (filename != null) info.format = { filename, ...info.format };
          return info;
        },

        /** Whether this build has a decoder for stream `index` (see probe().streams). */
        canDecode(index) {
          check();
          return x.dec_can_decode(h, index) === 1;
        },

        /** Index of the best audio stream, or -1 if there is none this build can decode. */
        bestAudioStream() {
          check();
          return Math.max(-1, x.dec_best_audio_stream(h));
        },

        /**
         * Choose the audio stream and output format. Defaults: best audio stream,
         * source sample rate and channel count.
         */
        configure({ stream = -1, sampleRate = 0, channels = 0 } = {}) {
          check();
          if (x.dec_select_stream(h, stream) < 0) throw fail('Cannot select stream');
          if (x.dec_set_output(h, sampleRate, channels) < 0) throw fail('Cannot set output format');
          selected = true;
          return { sampleRate: x.dec_out_rate(h), channels: x.dec_out_channels(h) };
        },

        /**
         * Decode the next chunk as interleaved Float32 samples. Returns null at the end.
         * @param {number} [frames] maximum frames per chunk
         */
        read(frames = 16384) {
          check();
          if (!selected) file.configure();
          const n = x.dec_read(h, frames);
          if (n < 0) throw fail('Decoding failed');
          if (n === 0) return null;
          const ch = x.dec_out_channels(h);
          return new Float32Array(memory.buffer, x.dec_out_ptr(h), n * ch).slice();
        },

        /** Iterate over interleaved Float32 chunks. */
        *chunks(frames) {
          for (let c; (c = file.read(frames)); ) yield c;
        },

        /**
         * Decode everything. Returns one Float32Array per channel (planar), the
         * layout AudioBuffer.copyToChannel() expects.
         */
        decodeAll(opts) {
          const fmt = file.configure(opts);
          const parts = [...file.chunks()];
          const total = parts.reduce((s, p) => s + p.length, 0) / fmt.channels;
          const out = Array.from({ length: fmt.channels }, () => new Float32Array(total));
          let o = 0;
          for (const p of parts) {
            const n = p.length / fmt.channels;
            for (let i = 0; i < n; i++)
              for (let c = 0; c < fmt.channels; c++) out[c][o + i] = p[i * fmt.channels + c];
            o += n;
          }
          return { ...fmt, length: total, channelData: out };
        },

        /** Seek to a position in seconds (approximate for some formats). */
        seek(seconds) {
          check();
          if (!selected) file.configure();
          if (x.dec_seek(h, seconds) < 0) throw fail('Seek failed');
        },

        close() {
          if (!closed) x.dec_close(h);
          closed = true;
        },
        [Symbol.dispose]() { file.close(); },
      };
      return file;
    },
  };
}

let shared; // decoder used by the one-shot helpers below

function sharedDecoder(opts) {
  if (opts.wasm || opts.log || opts.logLevel) return createDecoder(opts);
  return (shared ??= createDecoder());
}

/** One-shot helper: ffprobe-style JSON for a file in memory. */
export async function probe(bytes, opts = {}) {
  const file = (await sharedDecoder(opts)).open(bytes, opts);
  try {
    return file.probe();
  } finally {
    file.close();
  }
}

/** One-shot helper: decode a whole file to planar Float32 arrays. */
export async function decodeAudio(bytes, opts = {}) {
  const file = (await sharedDecoder(opts)).open(bytes, opts);
  try {
    return { probe: file.probe(), ...file.decodeAll(opts) };
  } finally {
    file.close();
  }
}
