// ffmpeg.audio.wasm – full build (GPL-2.0-or-later): the ffmpeg CLI with
// LAME, Opus and Rubber Band, compiled with pthreads.

export type LogStream = 'stdout' | 'stderr';

export interface FFmpegOptions {
  /**
   * Receives every log line of every run (ffmpeg's stderr, and stdout lines that
   * are not `-progress` key=value lines).
   */
  log?: (line: string, stream: LogStream) => void;
  /**
   * Where to load ffmpeg.wasm from. Default: next to full.js. Compiled modules
   * loaded from a URL are cached per URL, so several instances share one compile.
   */
  wasm?: string | URL | ArrayBuffer | ArrayBufferView | WebAssembly.Module;
}

/** An input file: File/Blob (mounted without copying when running in a worker) or bytes. */
export type FFmpegInput = Blob | File | Uint8Array | ArrayBuffer | ArrayBufferView;

export interface FFmpegProgress {
  /** time / duration, clamped to 0..1; null when the input duration is unknown. 1 at a successful end. */
  ratio: number | null;
  /** Seconds of output written so far (ffmpeg's out_time_us). */
  time: number;
  /** Duration of the first input in seconds, from its `Duration:` log line; null if unknown. */
  duration: number | null;
}

export interface RunOptions {
  /**
   * Files to place in the working directory before the run, by relative name
   * (as used in `args`). Sub directories are created as needed.
   */
  inputs?: Record<string, FFmpegInput>;
  /** Relative names of files to read back after the run. Files that were not written are left out of the result. */
  outputs?: string[];
  /** Called after each `-progress` block, and once with ratio 1 when the run succeeds. */
  onProgress?: (progress: FFmpegProgress) => void;
  /** Receives this run's log lines. */
  onLog?: (line: string) => void;
}

export interface RunResult {
  /**
   * The value ffmpeg's main() returned: 0 on success. On failure it is non-zero,
   * often a negative AVERROR code (not truncated to 0..255 as a native process would).
   */
  exitCode: number;
  /** The requested outputs that exist after the run. */
  outputs: Record<string, Uint8Array>;
  /** All log lines of this run (stderr, and non-progress stdout). */
  log: string[];
}

export interface FFmpeg {
  /** FFmpeg version, e.g. "9.1". Filled in before createFFmpeg() resolves. */
  readonly version: string;
  /**
   * Run ffmpeg with `args`. `-hide_banner -nostdin -y -nostats -progress pipe:1`
   * are prepended. Each run uses a fresh runtime instance; runs on one FFmpeg
   * are queued and executed one at a time. Resolves when ffmpeg exits (also on
   * failure, with a non-zero exitCode); rejects if the runtime aborts.
   */
  run(args: string[], options?: RunOptions): Promise<RunResult>;
}

/**
 * Compile (or reuse) ffmpeg.wasm and create an instance. Throws in a browser
 * that is not cross-origin isolated: serve the page with
 * `Cross-Origin-Opener-Policy: same-origin` and
 * `Cross-Origin-Embedder-Policy: require-corp`.
 */
export function createFFmpeg(options?: FFmpegOptions): Promise<FFmpeg>;
export default createFFmpeg;
