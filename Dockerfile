# Build environment for ffmpeg.audio.wasm; versions are pinned in versions.env.
# Normally used through the Makefile: `make` builds this image and runs the build in it.
ARG EMSDK_VERSION
FROM emscripten/emsdk:${EMSDK_VERSION}

RUN apt-get update \
 && apt-get install -y --no-install-recommends make pkg-config meson ninja-build xz-utils bzip2 brotli \
 && rm -rf /var/lib/apt/lists/*
