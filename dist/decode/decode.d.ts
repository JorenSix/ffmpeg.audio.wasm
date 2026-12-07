// ffmpeg.audio.wasm – decode build (LGPL-2.1-or-later).

export interface DecoderOptions {
  /** Where to load decode.wasm from. Default: next to decode.js. */
  wasm?: string | URL | ArrayBuffer | ArrayBufferView | WebAssembly.Module;
  /** FFmpeg log level. Default 'error'. */
  logLevel?: 'quiet' | 'panic' | 'fatal' | 'error' | 'warning' | 'info' | 'verbose' | 'debug';
  /** Receives FFmpeg log lines. Default: console.warn. */
  log?: (message: string, fd: number) => void;
}

export interface OpenOptions {
  /** Reported as format.filename in probe(), like ffprobe does. */
  filename?: string;
}

/**
 * One entry of `streams` in `ffprobe -show_format -show_streams -of json`.
 * Keys, order and value types follow ffprobe (FFmpeg 9.1): note that several
 * numeric values are strings, exactly as ffprobe writes them. Keys whose value
 * is unknown are left out, as ffprobe does.
 */
export interface FFprobeStream {
  index: number;
  codec_name?: string;
  codec_long_name?: string;
  profile?: string;
  level?: number;
  codec_type?: 'audio' | 'video' | 'subtitle' | 'data' | 'attachment';
  codec_tag_string: string;
  codec_tag: string;
  mime_codec_string?: string;
  // video
  width?: number;
  height?: number;
  coded_width?: number;
  coded_height?: number;
  has_b_frames?: number;
  sample_aspect_ratio?: string;
  display_aspect_ratio?: string;
  pix_fmt?: string;
  // audio
  sample_fmt?: string;
  sample_rate?: string;
  channels?: number;
  channel_layout?: string;
  bits_per_sample?: number;
  initial_padding?: number;
  seek_preroll?: number;
  // common
  id?: string;
  r_frame_rate: string;
  avg_frame_rate: string;
  time_base: string;
  start_pts?: number;
  start_time?: string;
  duration_ts?: number;
  duration?: string;
  bit_rate?: string;
  max_bit_rate?: string;
  bits_per_raw_sample?: string;
  nb_frames?: string;
  extradata_size?: number;
  disposition: Record<string, 0 | 1>;
  tags?: Record<string, string>;
}

/** `format` in `ffprobe -show_format -show_streams -of json`. */
export interface FFprobeFormat {
  filename?: string;
  nb_streams: number;
  nb_programs: number;
  nb_stream_groups: number;
  format_name: string;
  format_long_name?: string;
  start_time?: string;
  duration?: string;
  size: string;
  bit_rate?: string;
  probe_score: number;
  tags?: Record<string, string>;
}

export interface FFprobeResult {
  streams: FFprobeStream[];
  format: FFprobeFormat;
}

export interface OutputFormat {
  sampleRate: number;
  channels: number;
}

export interface ConfigureOptions {
  /** Stream index; -1 (default) picks the best audio stream. */
  stream?: number;
  /** Output sample rate; 0 (default) keeps the source rate. */
  sampleRate?: number;
  /** Output channel count; 0 (default) keeps the source channels. */
  channels?: number;
}

export interface DecodedAudio extends OutputFormat {
  /** Frames per channel. */
  length: number;
  /** One Float32Array per channel (planar), ready for AudioBuffer.copyToChannel(). */
  channelData: Float32Array[];
}

export interface OpenFile extends Disposable {
  /** Same structure as `ffprobe -show_format -show_streams -of json`. */
  probe(): FFprobeResult;
  /** Whether this build has a decoder for stream `index` (false for video, or unknown/missing codecs). */
  canDecode(index: number): boolean;
  /** Index of the best audio stream, or -1 if there is none this build can decode. */
  bestAudioStream(): number;
  /** Select the stream and output format; returns the actual output format. */
  configure(options?: ConfigureOptions): OutputFormat;
  /** Next chunk of interleaved samples, or null at the end. */
  read(frames?: number): Float32Array | null;
  /** Iterate over interleaved chunks. */
  chunks(frames?: number): Generator<Float32Array>;
  /** Decode everything (calls configure). */
  decodeAll(options?: ConfigureOptions): DecodedAudio;
  /** Seek to a position in seconds (approximate for some formats). */
  seek(seconds: number): void;
  close(): void;
}

export interface Decoder {
  /** FFmpeg version of this build, e.g. "9.1". */
  readonly version: string;
  /** Current size of the wasm memory in bytes. */
  memoryBytes(): number;
  /** Open a file from memory (the bytes are copied). Several files may be open at once. */
  open(bytes: ArrayBuffer | ArrayBufferView, options?: OpenOptions): OpenFile;
}

/** Load the module (compiled modules are cached per URL). */
export function createDecoder(options?: DecoderOptions): Promise<Decoder>;

/** ffprobe-style JSON for a file in memory. */
export function probe(
  bytes: ArrayBuffer | ArrayBufferView,
  options?: DecoderOptions & OpenOptions,
): Promise<FFprobeResult>;

/** Decode a whole file to planar Float32 arrays. */
export function decodeAudio(
  bytes: ArrayBuffer | ArrayBufferView,
  options?: DecoderOptions & OpenOptions & ConfigureOptions,
): Promise<DecodedAudio & { probe: FFprobeResult }>;
