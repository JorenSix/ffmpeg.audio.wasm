# ffmpeg.audio.wasm — FFmpeg for audio on the web

[FFmpeg](https://ffmpeg.org/) 9.1 compiled to WebAssembly and stripped down to audio. It decodes almost any audio format, or the audio track of a video, in the browser or in Node. It also probes media files and returns the same JSON as `ffprobe`. An optional second build contains the full `ffmpeg` command line, with Rubber Band for pitch shifting and time stretching.

![Transcode audio in the browser](./media/screen_recording_small.apng)

## Two builds

| | **decode** (`dist/decode`) | **full** (`dist/full`) |
|---|---|---|
| What | Small C API: probe (ffprobe-compatible JSON), decode to Float32 PCM, resample, seek | The `ffmpeg` CLI: transcode, filter, encode |
| Size (brotli) | **0.92 MB** (2.09 MB raw) | 1.57 MB (4.05 MB raw + 97 KB JS) |
| Threads | none | pthreads |
| Hosting | **any static host**, no special headers | needs COOP/COEP headers (cross-origin isolation) |
| JS runtime | ~250 lines, no Emscripten runtime | Emscripten runtime + `full.js` |
| License | LGPL-2.1-or-later | GPL-2.0-or-later (because of Rubber Band) |

For comparison, the previous FFmpeg 5 builds were 5.5 MB (audio) and 25 MB (full).

Use **decode** if you need to read audio: waveforms, analysis, feeding Web Audio or ML models, metadata. Use **full** only if you need to write files in another format, or need FFmpeg's filters.

## Live demos

<https://jorensix.github.io/ffmpeg.audio.wasm/>, served by GitHub Pages from [`docs/`](docs):

- **Media info** (decode): shows format, streams and tags, and the ffprobe JSON
- **Decode** (decode): decodes, draws the waveform and plays it with Web Audio
- **Transcode** (full): converts to mp3, opus, wav, flac or m4a
- **Tempo and pitch** (full): changes tempo and pitch with Rubber Band

## Quick start

```sh
npm install ffmpeg.audio.wasm
```

or import it directly from a CDN:

```js
import { probe, decodeAudio } from 'https://cdn.jsdelivr.net/npm/ffmpeg.audio.wasm@2/dist/decode/decode.js';
```

### Probe a file (like ffprobe)

```js
import { probe } from 'ffmpeg.audio.wasm/decode';

const info = await probe(await file.arrayBuffer(), { filename: file.name });
info.format.format_long_name;    // "QuickTime / MOV"
info.streams[1].codec_name;      // "aac"
info.streams[1].sample_rate;     // "44100" (a string, as in ffprobe)
```

The result has the same keys, order and value types as `ffprobe -show_format -show_streams -of json`. The tests compare it with the native ffprobe for every fixture. Only streams this build cannot decode (video) lack the fields that need a decoder, such as `pix_fmt`. `format.filename` is only present when you pass a `filename`.

### Decode to PCM

```js
import { decodeAudio } from 'ffmpeg.audio.wasm/decode';

const { sampleRate, channels, length, channelData } =
  await decodeAudio(bytes, { sampleRate: 16000, channels: 1 }); // 0 or omitted = keep the source value
// channelData: one Float32Array per channel

// e.g. play it
const buf = new AudioBuffer({ numberOfChannels: channels, length, sampleRate });
channelData.forEach((d, c) => buf.copyToChannel(d, c));
```

For long files, decode in chunks so memory stays flat. You can also pick a stream or seek:

```js
import { createDecoder } from 'ffmpeg.audio.wasm/decode';

const decoder = await createDecoder();          // compile once, open many files
const file = decoder.open(bytes, { filename: 'talk.mkv' });
file.configure({ stream: file.bestAudioStream(), sampleRate: 48000, channels: 2 });
file.seek(60);
for (const chunk of file.chunks(48000)) {       // interleaved Float32Array chunks
  // ...
}
file.close();
```

The full API and its types are in [`dist/decode/decode.d.ts`](dist/decode/decode.d.ts).

### Transcode with the full build

```js
import { createFFmpeg } from 'ffmpeg.audio.wasm/full';

const ff = await createFFmpeg();
const { exitCode, outputs, log } = await ff.run(
  ['-i', 'in.m4a', '-af', 'rubberband=tempo=1.25:pitch=0.9', '-c:a', 'libmp3lame', '-q:a', '2', 'out.mp3'],
  { inputs: { 'in.m4a': file }, outputs: ['out.mp3'], onProgress: ({ ratio }) => console.log(ratio) },
);
if (exitCode === 0) download(new Blob([outputs['out.mp3']], { type: 'audio/mpeg' }));
```

Notes on `run()`:
- `exitCode` is the value ffmpeg's `main()` returned. On failure that is often a negative FFmpeg error code (for example `-1094995529` for "Invalid data found"), not 1 as for a native process. The reason is in `log`.
- `onProgress` reports `ratio` as output time divided by input duration. With filters that change the tempo (`atempo`, `rubberband=tempo=…`), multiply by the tempo factor yourself. `ratio` is always 1 at a successful end.
- It resolves when ffmpeg exits, also when it fails; then `exitCode` is non-zero and `log` says why.
- Runs on one instance are queued.
- Each run starts from a fresh runtime, but the wasm is compiled only once.

The types are in [`dist/full/full.d.ts`](dist/full/full.d.ts).

### Serving the full build

The full build uses threads, which need `SharedArrayBuffer`. Browsers only allow that on pages that are *cross-origin isolated*, which means the page must be served with these headers:

```
Cross-Origin-Opener-Policy: same-origin
Cross-Origin-Embedder-Policy: require-corp
```

Sub-resources from other origins must then allow embedding (`Cross-Origin-Resource-Policy: cross-origin`). Some hosts cannot set headers, for example GitHub Pages. There, [coi-serviceworker](https://github.com/gzuidhof/coi-serviceworker) can add them from a service worker.

`createFFmpeg()` throws a clear error when the page is not isolated.

Input files:
- In a Web Worker, `File`/`Blob` inputs are mounted with WORKERFS and read without copying. This is the way to handle large files.
- On the main thread, inputs are copied into memory.

The **decode build needs none of this.**

The demo site uses coi-serviceworker, because GitHub Pages cannot set headers.

For local testing, run `make serve` (or `python3 scripts/serve.py`) and open <http://localhost:8005/>. The server sends the COOP/COEP headers. Pass `--no-isolation` to check that a page works without them.

### Node

Both builds work in Node 18 and later. See [`examples/node`](examples/node):

| Example | What it does |
|---|---|
| `probe.mjs` | prints the ffprobe JSON |
| `decode_to_wav.mjs` | decodes any input to WAV, optionally resampled or downmixed |
| `waveform_svg.mjs` | draws the waveform as an SVG |
| `transcode.mjs` | transcodes with the full build |
| `modify_pitch_speed_tempo.mjs` | changes pitch and tempo with Rubber Band |

## Supported formats

The decode build, and so also the full build, reads:

- **Containers**: WAV, W64, AIFF, AU, CAF, MP3, MP2, AAC (ADTS, LOAS), AC-3/E-AC-3, DTS, TrueHD/MLP, FLAC, Ogg, Matroska/WebM, MP4/M4A/MOV/3GP, ASF/WMA, AVI, FLV, MPEG-PS, MPEG-TS, RealMedia, APE, WavPack, TTA, TAK, Shorten, Musepack, DSF, IFF, VOC, QOA, raw PCM.
- **Codecs**:
  - lossy: MP1, MP2, MP3, AAC (LC, HE, HE v2, LD, ELD, xHE), AC-3, E-AC-3, DTS, Opus, Vorbis, WMA v1/v2/Pro/Voice, AMR-NB/WB, ATRAC1/3/3+/9, Cook, RealAudio 1.0/2.0, QDM2, Nellymoser, Speex, GSM, Musepack, QOA
  - lossless: FLAC, ALAC, ALS, APE, WavPack, TTA, TAK, Shorten, TrueHD, MLP, WMA Lossless, RALF
  - DSD, ADPCM (MS, IMA WAV/QT, G.722, G.726), and all common PCM variants

The exact list is in [`config/decode.flags`](config/decode.flags).

The full build adds:
- **encoders**: MP3 (LAME), Opus (libopus), AAC, Vorbis, FLAC, ALAC, WavPack, PCM
- **muxers**: mp3, ogg/opus, flac, wav/w64, m4a/mp4, mkv/webm, caf, aiff, adts
- **filters**: about 90 audio filters, including `rubberband`, `atempo`, `loudnorm`, `dynaudnorm`, EQ and dynamics, silence detection and removal, mixing and channel mapping. See [`config/full.flags`](config/full.flags).

## Building

Everything builds in a pinned Docker image (Emscripten 7.0.3). All versions and source checksums are in [`versions.env`](versions.env).

```sh
make            # builds the image, then dist/decode and dist/full (a few minutes the first time)
make test       # node tests; needs a native ffmpeg/ffprobe 9.x for fixtures and the parity check
make sizes
```

The built `dist/` is committed, so you only need to build if you change something. [docs/BUILDING.md](docs/BUILDING.md) explains how the builds work, how to update FFmpeg, and how to add a codec.

## License

The two builds have different licenses:

- **`dist/decode`**: FFmpeg built without GPL components, under the **LGPL-2.1-or-later** ([`dist/decode/LICENSE`](dist/decode/LICENSE)).
- **`dist/full`**: contains the [Rubber Band Library](https://breakfastquay.com/rubberband/), so the whole build is **GPL-2.0-or-later** ([`dist/full/LICENSE`](dist/full/LICENSE), which also includes the LAME (LGPL) and Opus (BSD) notices). If you need Rubber Band in a closed-source product, buy a commercial Rubber Band license.
- The JavaScript wrappers, build scripts and examples in this repository are under the LGPL-2.1-or-later as well. See [LICENSE](LICENSE).

## Credits

- [FFmpeg](https://ffmpeg.org/): "a complete, cross-platform solution to record, convert and stream audio and video".
- [Rubber Band Library](https://breakfastquay.com/rubberband/): high-quality time-stretching and pitch-shifting.
- [LAME](https://lame.sourceforge.io/) and [Opus](https://opus-codec.org/) encoders.
- [Emscripten](https://emscripten.org/).
- Earlier builds learned a lot from [ffmpeg.wasm](https://github.com/ffmpegwasm/ffmpeg.wasm) and [wide-video/ffmpeg-wasm](https://github.com/wide-video/ffmpeg-wasm).

The rationale is in the blog post [An audio focused ffmpeg build for the web](https://0110.be/posts/An_audio_focused_ffmpeg_build_for_the_web).

ffmpeg.audio.wasm is by Joren Six at IPEM, Ghent University.
