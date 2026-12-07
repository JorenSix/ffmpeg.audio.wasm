# Building ffmpeg.audio.wasm

## Requirements

- Docker. The build runs in `emscripten/emsdk:<EMSDK_VERSION>` with a few extra packages (see the `Dockerfile`).
- `make`.
- For the tests: Node 18 or later, and a native `ffmpeg`/`ffprobe` of the same major version as the build. They generate the fixtures, and the probe test compares against them.

```sh
make             # = make build: Docker image, then `make check-flags decode full info` inside it
make test
make sizes
make shell       # a shell inside the build container
make clean       # remove the build trees (keeps downloaded sources and the Emscripten cache)
make distclean   # remove .cache-docker completely
```

Build state lives in `.cache-docker/`, which is not committed:
- `src/`: downloaded, checksum-verified tarballs and their unpacked sources
- `build/`: build trees
- `emscripten/`: Emscripten's compiled system libraries, so they are built only once

The outputs go to `dist/`, which **is** committed. `dist/BUILD_INFO.txt` records the versions, flags and sha256 of every artifact.

## Layout

| Path | Purpose |
|---|---|
| `versions.env` | every version and source sha256 |
| `config/decode.flags` | FFmpeg configure flags for the decode build: `--disable-everything` plus a whitelist |
| `config/full.flags` | applied *after* `decode.flags` for the full build (the last occurrence of a flag wins) |
| `config/emscripten.cross` | Meson cross file (Rubber Band) |
| `config/print.mk` | prints FFmpeg's make variables (the fftools object list) |
| `patches/` | patches applied to copies of upstream sources (`<lib>-<version>-*.patch`) |
| `src/decode.c` | the decode/probe C API |
| `scripts/gen-names.py` | regenerates the names `--enable-small` strips (see below) |
| `js/` | the JS wrappers and types, copied into `dist/` |
| `test/` | `node --test` suites; `make-fixtures.sh` generates the inputs |

## The decode build

- FFmpeg is configured with `--target-os=none --arch=wasm --disable-pthreads --enable-small`. It contains libavformat, libavcodec and libswresample only.
- `src/decode.c` is linked with `-sSTANDALONE_WASM --no-entry -sFILESYSTEM=0 -sMALLOC=emmalloc -Oz -flto` and then run through `wasm-opt -Oz`.
- The result is a WASI-style "reactor" module. It imports a handful of `wasi_snapshot_preview1` functions and one `env.emscripten_notify_memory_growth`, and `js/decode.js` implements those in a few lines. So no Emscripten JS runtime is shipped.

The input is read from memory through a custom `AVIOContext`. Decoded frames go through swresample into an `AVAudioFifo`, and `dec_read()` hands out chunks of interleaved float samples.

`dec_probe_json()` is a port of `show_format` and `show_streams` from ffprobe.c, so it produces the same JSON. One complication: `--enable-small` replaces every `long_name` and profile table with NULL. Dropping `--enable-small` would cost about 180 KB of brotli. Instead, `scripts/gen-names.py` takes the codec long names, profile tables and enabled demuxer long names from the FFmpeg source at build time, and `names.c` adds them back (about 8 KB of brotli). `test/probe.test.js` checks parity with the native ffprobe.

## The full build

1. LAME and Opus are built with `emconfigure`/autotools. Rubber Band is built with meson and `config/emscripten.cross`, using its built-in FFT and resampler. Everything is compiled with `-pthread`.
2. FFmpeg is configured with both flag files and `--ld=em++`, because Rubber Band is C++. Only the libraries and the fftools objects are built.
3. The objects are linked by our own rule, with `-pthread -sPROXY_TO_PTHREAD -sMODULARIZE -sEXPORT_ES6 -sEXIT_RUNTIME -sINVOKE_RUN=0`, WORKERFS, and 2 MB pthread stacks.

`js/full.js` creates a fresh runtime for each `run()` and reuses the compiled `WebAssembly.Module`. It resolves on Emscripten's `onExit`, never on log text, and parses `-progress pipe:1` for the progress callback.

## Updating FFmpeg (or another library)

1. Change the version and sha256 in `versions.env`. To get the hash: `curl -fsSL <url> | sha256sum`.
2. Run `make check-flags`. It reports every component name in `config/*.flags` that no longer exists in the new version.
3. Run `make`. If configure or the build fails, the last lines of the log are printed; the full logs are in `.cache-docker/build/*/`.
4. Run `make test` with a native ffmpeg/ffprobe of the **same** version, because the probe test compares field by field. If ffprobe gains new fields, port them from `fftools/ffprobe.c` into `probe_stream()` in `src/decode.c`.
5. Commit `versions.env`, `dist/` and any changes to the flags.

## Adding a codec or format

1. Add `--enable-decoder=<name>`, plus the demuxer and parser it needs, to `config/decode.flags`. The names come from `./configure --list-decoders` (and `--list-demuxers`, `--list-parsers`) in `.cache-docker/src/ffmpeg-*`.
2. Run `make check-flags && make`.
3. Add a line to `test/make-fixtures.sh` that writes a fixture, if the native ffmpeg can encode the format, and add its expected codec name to `test/decode.test.js`.
4. Check `make sizes`. The decode build should stay below about 1 MB brotli: say in the PR what a new codec costs.

Only native FFmpeg decoders go into the decode build. External libraries would add size and could change the license. GPL components may only go into the full build.
