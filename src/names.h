// Names stripped by --enable-small, restored from a table generated at build
// time by scripts/gen-names.py (see the Makefile).
#ifndef NAMES_H
#define NAMES_H

#include <libavcodec/codec_id.h>

const char *nm_codec_long_name(enum AVCodecID id);
const char *nm_profile_name(enum AVCodecID id, int profile);
const char *nm_demuxer_long_name(const char *name);

#endif
