# ffmpeg.audio.wasm build. Everything runs inside the pinned emsdk Docker image.
#
#   make                 # build both artifacts in Docker (= make build)
#   make test            # node tests (needs a native ffmpeg/ffprobe for the fixtures)
#   make sizes           # raw / gzip / brotli sizes of the wasm files
#   make shell           # interactive shell in the build container
#
# Inside the container (what `make build` runs):
#   make decode          # dist/decode: small, single-threaded, LGPL decode + ffprobe-style API
#   make full            # dist/full:   ffmpeg CLI + LAME + Opus + Rubber Band, pthreads, GPL
#   make check-flags     # every component in config/*.flags exists in this FFmpeg version

include versions.env

comma := ,
space := $(empty) $(empty)

ROOT      := $(CURDIR)
CACHE     ?= $(ROOT)/.cache-docker
SRC       := $(CACHE)/src
DIST      := $(ROOT)/dist
JOBS      ?= $(shell getconf _NPROCESSORS_ONLN 2>/dev/null || echo 4)
FFMPEG    := $(SRC)/ffmpeg-$(FFMPEG_VERSION)

# Size matters most for decode; full trades a little size for encoding speed.
DECODE_OPT ?= -Oz -flto
FULL_OPT   ?= -O2 -flto

# Binaryen ships with emsdk; the image's entrypoint does not put it on PATH.
WASM_OPT ?= $(firstword $(wildcard $(EMSDK)/upstream/bin/wasm-opt) $(shell command -v wasm-opt 2>/dev/null))

# Flag files: one flag per line, '#' starts a comment.
flags = $(shell grep -v '^[[:space:]]*\#' $(1) | grep -v '^[[:space:]]*$$')

FFMPEG_CROSS := --enable-cross-compile --target-os=none --arch=wasm \
  --cc=emcc --cxx=em++ --ar=emar --ranlib=emranlib --nm=$(EMSDK)/upstream/bin/llvm-nm \
  --pkg-config=pkg-config --pkg-config-flags=--static --disable-stripping

.DEFAULT_GOAL := build
.PHONY: build site serve decode full test sizes clean distclean check-flags fetch shell docker-image info require-emcc

# =============================================================== docker ==

DOCKER_IMAGE := ffmpeg-audio-wasm-build:$(EMSDK_VERSION)
# EM_CACHE keeps Emscripten's compiled system libraries between container runs.
DOCKER_RUN    = docker run --rm -v "$(ROOT)":/src -w /src -u $$(id -u):$$(id -g) -e HOME=/tmp \
                  -e EM_CACHE=/src/.cache-docker/emscripten

docker-image:
	docker build -q --build-arg EMSDK_VERSION=$(EMSDK_VERSION) -t $(DOCKER_IMAGE) . >/dev/null

build: docker-image
	$(DOCKER_RUN) $(DOCKER_IMAGE) make check-flags decode full info
	@$(MAKE) --no-print-directory site sizes

# The demos in docs/ are served by GitHub Pages, which does not follow symlinks
# out of docs/: copy the build in (git stores identical files only once).
site:
	rm -rf docs/dist && mkdir -p docs/dist
	cp -R $(DIST)/decode $(DIST)/full docs/dist/

serve: site
	python3 scripts/serve.py

shell: docker-image
	$(DOCKER_RUN) -it $(DOCKER_IMAGE) bash

require-emcc:
	@command -v emcc >/dev/null || { echo "emcc not found: run 'make' (Docker) or 'make shell' first"; exit 1; }

# ============================================================== sources ==

LAME_URL       := https://downloads.sourceforge.net/project/lame/lame/$(LAME_VERSION)/lame-$(LAME_VERSION).tar.gz
OPUS_URL       := https://github.com/xiph/opus/releases/download/v$(OPUS_VERSION)/opus-$(OPUS_VERSION).tar.gz
RUBBERBAND_URL := https://breakfastquay.com/files/releases/rubberband-$(RUBBERBAND_VERSION).tar.bz2
FFMPEG_URL     := https://ffmpeg.org/releases/ffmpeg-$(FFMPEG_VERSION).tar.xz

# $(call download,url,sha256,dest)
define download
	mkdir -p $(SRC)
	curl -fsSL -o $(3).tmp $(1)
	echo "$(2)  $(3).tmp" | sha256sum -c -
	mv $(3).tmp $(3)
endef

$(SRC)/ffmpeg-$(FFMPEG_VERSION).tar.xz:         ; $(call download,$(FFMPEG_URL),$(FFMPEG_SHA256),$@)
$(SRC)/lame-$(LAME_VERSION).tar.gz:             ; $(call download,$(LAME_URL),$(LAME_SHA256),$@)
$(SRC)/opus-$(OPUS_VERSION).tar.gz:             ; $(call download,$(OPUS_URL),$(OPUS_SHA256),$@)
$(SRC)/rubberband-$(RUBBERBAND_VERSION).tar.bz2: ; $(call download,$(RUBBERBAND_URL),$(RUBBERBAND_SHA256),$@)

# $(call unpack,tarball) -> extracts into $(SRC)
unpack = cd $(SRC) && tar -xf $(1) && touch $@

$(FFMPEG)/.unpacked: $(SRC)/ffmpeg-$(FFMPEG_VERSION).tar.xz
	$(call unpack,$<)
$(SRC)/lame-$(LAME_VERSION)/.unpacked: $(SRC)/lame-$(LAME_VERSION).tar.gz
	$(call unpack,$<)
$(SRC)/opus-$(OPUS_VERSION)/.unpacked: $(SRC)/opus-$(OPUS_VERSION).tar.gz
	$(call unpack,$<)
$(SRC)/rubberband-$(RUBBERBAND_VERSION)/.unpacked: $(SRC)/rubberband-$(RUBBERBAND_VERSION).tar.bz2
	$(call unpack,$<)

fetch: $(FFMPEG)/.unpacked $(SRC)/lame-$(LAME_VERSION)/.unpacked \
       $(SRC)/opus-$(OPUS_VERSION)/.unpacked $(SRC)/rubberband-$(RUBBERBAND_VERSION)/.unpacked

# Every --enable-<kind>=<name> in the flag files must exist in this FFmpeg version.
check-flags: $(FFMPEG)/.unpacked
	@set -e; for f in config/*.flags; do \
	  for kind in demuxer decoder parser muxer encoder filter protocol bsf; do \
	    names=$$(grep -o "^--enable-$$kind=[a-z0-9_]*" $$f | cut -d= -f2); \
	    [ -z "$$names" ] && continue; \
	    list=$$(cd $(FFMPEG) && ./configure --list-$${kind}s | tr -s ' \t' '\n'); \
	    for n in $$names; do echo "$$list" | grep -qx $$n || { echo "$$f: unknown $$kind '$$n'"; exit 1; }; done; \
	  done; \
	done; echo "flag files OK"

# ======================================================== decode build ==
# Single threaded, no filesystem, no ffmpeg CLI. A standalone WASI-style module
# that js/decode.js instantiates directly (no Emscripten JS runtime).

DEC_BUILD := $(CACHE)/build/decode
DEC_OUT   := $(DIST)/decode
DECODE_EXPORTS := dec_version dec_set_log_level dec_open dec_close dec_error \
  dec_probe_json dec_best_audio_stream dec_can_decode dec_select_stream dec_set_output dec_out_rate \
  dec_out_channels dec_read dec_out_ptr dec_seek malloc free

$(DEC_BUILD)/config.h: config/decode.flags versions.env | $(FFMPEG)/.unpacked require-emcc
	rm -rf $(DEC_BUILD) && mkdir -p $(DEC_BUILD)
	cd $(DEC_BUILD) && $(FFMPEG)/configure --prefix=$(DEC_BUILD)/install $(FFMPEG_CROSS) \
	  --extra-cflags="$(DECODE_OPT)" $(call flags,config/decode.flags) > configure.log 2>&1 \
	  || { tail -30 configure.log; tail -30 ffbuild/config.log; exit 1; }

$(DEC_BUILD)/install/lib/libavcodec.a: $(DEC_BUILD)/config.h
	$(MAKE) -C $(DEC_BUILD) -j$(JOBS) install > $(DEC_BUILD)/make.log 2>&1 \
	  || { grep -m20 -i error $(DEC_BUILD)/make.log; exit 1; }

# Long/profile names stripped by --enable-small, regenerated from the FFmpeg source.
$(DEC_BUILD)/names.c: scripts/gen-names.py $(DEC_BUILD)/config.h
	python3 scripts/gen-names.py $(FFMPEG) $(DEC_BUILD) $@

$(DEC_OUT)/decode.wasm: $(DEC_BUILD)/install/lib/libavcodec.a $(DEC_BUILD)/names.c src/decode.c src/names.h
	mkdir -p $(DEC_OUT)
	emcc $(DECODE_OPT) -sSTANDALONE_WASM --no-entry -sALLOW_MEMORY_GROWTH=1 \
	  -sMALLOC=emmalloc -sFILESYSTEM=0 -sSUPPORT_LONGJMP=0 \
	  -sEXPORTED_FUNCTIONS=$(subst $(space),$(comma),$(addprefix _,$(DECODE_EXPORTS))) \
	  -I$(DEC_BUILD)/install/include -Isrc src/decode.c $(DEC_BUILD)/names.c -L$(DEC_BUILD)/install/lib \
	  -lavformat -lavcodec -lswresample -lavutil -lm -o $@
	$(WASM_OPT) -Oz --enable-bulk-memory --enable-nontrapping-float-to-int --enable-sign-ext \
	  --enable-mutable-globals --strip-debug --strip-producers $@ -o $@

decode: $(DEC_OUT)/decode.wasm
	cp js/decode.js js/decode.d.ts $(DEC_OUT)/
	cp $(FFMPEG)/COPYING.LGPLv2.1 $(DEC_OUT)/LICENSE

# ========================================================== full build ==
# ffmpeg CLI with pthreads (needs SharedArrayBuffer => COOP/COEP headers),
# plus LAME, Opus and Rubber Band. GPL because of Rubber Band.

FULL        := $(CACHE)/build/full
PREFIX      := $(FULL)/prefix
FULL_OUT    := $(DIST)/full
FULL_CFLAGS := -pthread $(FULL_OPT) -I$(PREFIX)/include
export PKG_CONFIG_PATH   := $(PREFIX)/lib/pkgconfig
export PKG_CONFIG_LIBDIR := $(PREFIX)/lib/pkgconfig

$(PREFIX)/lib/libmp3lame.a: | $(SRC)/lame-$(LAME_VERSION)/.unpacked require-emcc
	rm -rf $(FULL)/lame && mkdir -p $(FULL)/lame
	cd $(FULL)/lame && CFLAGS="$(FULL_CFLAGS)" emconfigure $(SRC)/lame-$(LAME_VERSION)/configure \
	  --prefix=$(PREFIX) --host=i686-linux --disable-shared --disable-frontend \
	  --disable-analyzer-hooks --disable-decoder --disable-gtktest --disable-dependency-tracking \
	  > configure.log 2>&1 || { tail -20 configure.log; exit 1; }
	$(MAKE) -C $(FULL)/lame -j$(JOBS) install > $(FULL)/lame/make.log 2>&1 \
	  || { grep -m20 -i error $(FULL)/lame/make.log; exit 1; }

$(PREFIX)/lib/libopus.a: | $(SRC)/opus-$(OPUS_VERSION)/.unpacked require-emcc
	rm -rf $(FULL)/opus && mkdir -p $(FULL)/opus
	cd $(FULL)/opus && CFLAGS="$(FULL_CFLAGS)" emconfigure $(SRC)/opus-$(OPUS_VERSION)/configure \
	  --prefix=$(PREFIX) --host=i686-linux --disable-shared --disable-doc --disable-extra-programs \
	  --disable-asm --disable-rtcd --disable-intrinsics --disable-stack-protector \
	  --disable-dependency-tracking > configure.log 2>&1 || { tail -20 configure.log; exit 1; }
	$(MAKE) -C $(FULL)/opus -j$(JOBS) install > $(FULL)/opus/make.log 2>&1 \
	  || { grep -m20 -i error $(FULL)/opus/make.log; exit 1; }

# Rubber Band is built from a patched copy (patches/rubberband-*.patch), so the
# unpacked source in $(SRC) stays pristine.
RB_PATCHES := $(sort $(wildcard patches/rubberband-$(RUBBERBAND_VERSION)-*.patch))

$(PREFIX)/lib/librubberband.a: config/emscripten.cross $(RB_PATCHES) | $(SRC)/rubberband-$(RUBBERBAND_VERSION)/.unpacked require-emcc
	rm -rf $(FULL)/rubberband $(FULL)/rubberband-src && mkdir -p $(FULL)
	cp -R $(SRC)/rubberband-$(RUBBERBAND_VERSION) $(FULL)/rubberband-src
	for p in $(RB_PATCHES); do patch -d $(FULL)/rubberband-src -p1 < $$p || exit 1; done
	meson setup $(FULL)/rubberband $(FULL)/rubberband-src \
	  --cross-file config/emscripten.cross --prefix=$(PREFIX) --libdir=lib \
	  --default-library=static --buildtype=release \
	  -Dfft=builtin -Dresampler=builtin -Djni=disabled -Dladspa=disabled -Dlv2=disabled \
	  -Dvamp=disabled -Dcmdline=disabled -Dtests=disabled \
	  -Dc_args="$(FULL_CFLAGS)" -Dcpp_args="$(FULL_CFLAGS)" > $(FULL)/rubberband.log 2>&1 \
	  || { tail -30 $(FULL)/rubberband.log; exit 1; }
	meson install -C $(FULL)/rubberband >> $(FULL)/rubberband.log 2>&1 \
	  || { tail -30 $(FULL)/rubberband.log; exit 1; }

FULL_LIBS := $(PREFIX)/lib/libmp3lame.a $(PREFIX)/lib/libopus.a $(PREFIX)/lib/librubberband.a

$(FULL)/ffmpeg/config.h: config/decode.flags config/full.flags versions.env $(FULL_LIBS) | $(FFMPEG)/.unpacked
	rm -rf $(FULL)/ffmpeg && mkdir -p $(FULL)/ffmpeg
	cd $(FULL)/ffmpeg && $(FFMPEG)/configure --prefix=$(PREFIX) $(FFMPEG_CROSS) \
	  --ld=em++ \
	  --extra-cflags="$(FULL_CFLAGS)" --extra-cxxflags="$(FULL_CFLAGS)" \
	  --extra-ldflags="-pthread -L$(PREFIX)/lib" \
	  $(call flags,config/decode.flags) $(call flags,config/full.flags) > configure.log 2>&1 \
	  || { tail -30 configure.log; tail -40 ffbuild/config.log; exit 1; }

# FFmpeg's make builds and installs the libraries, then only the fftools objects
# (its own LTO link of ffmpeg_g would be wasted time); we link those objects
# ourselves with the Emscripten settings below.
print-ffmpeg-objs = $(MAKE) -s --no-print-directory -C $(FULL)/ffmpeg -f Makefile -f $(ROOT)/config/print.mk print-OBJS-ffmpeg

$(FULL)/ffmpeg/.built: $(FULL)/ffmpeg/config.h
	{ $(MAKE) -C $(FULL)/ffmpeg -j$(JOBS) install-libs install-headers \
	  && $(MAKE) -C $(FULL)/ffmpeg -j$(JOBS) $$($(print-ffmpeg-objs)); } > $(FULL)/ffmpeg/make.log 2>&1 \
	  || { grep -m20 -i 'error' $(FULL)/ffmpeg/make.log; exit 1; }
	touch $@

FULL_LDFLAGS := $(FULL_OPT) -pthread -sPROXY_TO_PTHREAD=1 -sMODULARIZE=1 -sEXPORT_ES6=1 \
  -sEXPORT_NAME=createFFmpegCore -sINVOKE_RUN=0 -sEXIT_RUNTIME=1 \
  -sALLOW_MEMORY_GROWTH=1 -sINITIAL_MEMORY=64mb -sMAXIMUM_MEMORY=4gb \
  -sSTACK_SIZE=2mb -sDEFAULT_PTHREAD_STACK_SIZE=2mb \
  -sENVIRONMENT=web,worker,node -lworkerfs.js -sFORCE_FILESYSTEM=1 \
  -sEXPORTED_RUNTIME_METHODS=callMain,FS,WORKERFS -sEXPORTED_FUNCTIONS=_main

$(FULL_OUT)/ffmpeg.js: $(FULL)/ffmpeg/.built
	mkdir -p $(FULL_OUT)
	cd $(FULL)/ffmpeg && \
	  objs=$$($(print-ffmpeg-objs)) && \
	  em++ $(FULL_LDFLAGS) $$objs -L$(PREFIX)/lib \
	    $$(pkg-config --static --libs libavfilter libavformat libavcodec libswresample libavutil) \
	    -o $@
	$(WASM_OPT) -O2 --enable-threads --enable-bulk-memory --enable-nontrapping-float-to-int \
	  --enable-sign-ext --enable-mutable-globals --strip-debug --strip-producers \
	  $(FULL_OUT)/ffmpeg.wasm -o $(FULL_OUT)/ffmpeg.wasm

full: $(FULL_OUT)/ffmpeg.js
	cp js/full.js js/full.d.ts $(FULL_OUT)/
	{ echo "ffmpeg.audio.wasm full build: FFmpeg $(FFMPEG_VERSION) with Rubber Band $(RUBBERBAND_VERSION) (GPL-2.0-or-later),"; \
	  echo "LAME $(LAME_VERSION) (LGPL-2.0-or-later) and Opus $(OPUS_VERSION) (BSD-3-Clause)."; \
	  echo "The combined work is distributed under the GNU General Public License, version 2 or later."; \
	  echo; cat $(FFMPEG)/COPYING.GPLv2; \
	  echo; echo "======== Opus $(OPUS_VERSION) license ========"; echo; cat $(SRC)/opus-$(OPUS_VERSION)/COPYING; \
	  echo; echo "======== LAME $(LAME_VERSION) license ========"; echo; cat $(SRC)/lame-$(LAME_VERSION)/COPYING; \
	} > $(FULL_OUT)/LICENSE

# ================================================================ misc ==

info:
	@{ echo "ffmpeg.audio.wasm build info"; echo; \
	  echo "emsdk $(EMSDK_VERSION)  ffmpeg $(FFMPEG_VERSION)  lame $(LAME_VERSION)  opus $(OPUS_VERSION)  rubberband $(RUBBERBAND_VERSION)"; \
	  emcc --version | head -1; echo; \
	  echo "decode: $(DECODE_OPT)"; echo "full:   $(FULL_OPT)"; echo; \
	  cd $(DIST) && sha256sum decode/*.wasm full/*.wasm full/*.js decode/*.js; } > $(DIST)/BUILD_INFO.txt
	@cat $(DIST)/BUILD_INFO.txt

test: test/fixtures/s16.wav
	node --test test/*.test.js

test/fixtures/s16.wav:
	test/make-fixtures.sh

sizes:
	@for f in $(DIST)/*/*.wasm; do \
	  printf '%-22s raw %9d  gzip %9d  brotli %9d\n' $${f#$(DIST)/} \
	    $$(wc -c < $$f) $$(gzip -9 -c $$f | wc -c) \
	    $$( (brotli -c -q 11 $$f 2>/dev/null || true) | wc -c); \
	done

clean:
	rm -rf $(CACHE)/build

distclean:
	rm -rf $(CACHE)
