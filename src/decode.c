// ffmpeg.audio.wasm - minimal decode API over libavformat/libavcodec/libswresample.
//
// Single threaded, no filesystem: input is a memory buffer owned by the decoder,
// output is interleaved 32-bit float PCM at a requested sample rate / channel count.
//
// Typical use (from JS):
//   d = dec_open(ptr, len)            // takes ownership of ptr (allocated with malloc)
//   json = dec_probe_json(d)          // format + stream info as JSON
//   dec_select_stream(d, -1)          // -1: best audio stream
//   dec_set_output(d, 44100, 1)       // 0 keeps the source value
//   while ((n = dec_read(d, 4096)) > 0) consume(dec_out_ptr(d), n * channels)
//   dec_close(d)

#include <stdarg.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include <libavcodec/avcodec.h>
#include <libavformat/avformat.h>
#include <inttypes.h>
#include <libavutil/audio_fifo.h>
#include <libavutil/avutil.h>
#include <libavutil/bprint.h>
#include <libavutil/pixdesc.h>
#include <libavutil/channel_layout.h>
#include <libavutil/opt.h>
#include <libswresample/swresample.h>

#include "names.h"

#if defined(__EMSCRIPTEN__)
#include <emscripten/emscripten.h>
#define API EMSCRIPTEN_KEEPALIVE
#elif defined(__wasm__)
#define API __attribute__((visibility("default"), used))
#else
#define API
#endif

#define IO_BUF_SIZE 32768

typedef struct {
    // input
    uint8_t *data;
    int64_t size;
    int64_t pos;
    AVIOContext *avio;
    AVFormatContext *fmt;

    // decoding
    int stream_index;
    AVCodecContext *codec;
    AVPacket *pkt;
    AVFrame *frame;
    int demux_eof;
    int decoder_eof;

    // output
    int out_rate;
    int out_channels;
    SwrContext *swr;
    AVAudioFifo *fifo;
    float *out;
    int out_capacity; // in frames
    uint8_t *tmp;      // resampler scratch buffer
    int tmp_capacity;  // in frames

    char *json;
    char error[256];
} Dec;

// ---------------------------------------------------------------- helpers --

static void set_error(Dec *d, const char *what, int err) {
    char msg[AV_ERROR_MAX_STRING_SIZE] = {0};
    if (err) av_strerror(err, msg, sizeof msg);
    snprintf(d->error, sizeof d->error, "%s%s%s", what, err ? ": " : "", msg);
}

static int read_cb(void *opaque, uint8_t *buf, int n) {
    Dec *d = opaque;
    int64_t left = d->size - d->pos;
    if (left <= 0) return AVERROR_EOF;
    if (n > left) n = (int)left;
    memcpy(buf, d->data + d->pos, n);
    d->pos += n;
    return n;
}

static int64_t seek_cb(void *opaque, int64_t offset, int whence) {
    Dec *d = opaque;
    int64_t p;
    switch (whence & ~AVSEEK_FORCE) {
    case AVSEEK_SIZE: return d->size;
    case SEEK_SET: p = offset; break;
    case SEEK_CUR: p = d->pos + offset; break;
    case SEEK_END: p = d->size + offset; break;
    default: return AVERROR(EINVAL);
    }
    if (p < 0 || p > d->size) return AVERROR(EINVAL);
    d->pos = p;
    return p;
}

// Small growable string for JSON output.
typedef struct { char *s; size_t len, cap; } Str;

static void str_add(Str *b, const char *t, size_t n) {
    if (b->len + n + 1 > b->cap) {
        size_t cap = b->cap ? b->cap : 1024;
        while (cap < b->len + n + 1) cap *= 2;
        char *s = av_realloc(b->s, cap);
        if (!s) return;
        b->s = s;
        b->cap = cap;
    }
    memcpy(b->s + b->len, t, n);
    b->len += n;
    b->s[b->len] = 0;
}

static void str_puts(Str *b, const char *t) { str_add(b, t, strlen(t)); }

static void str_printf(Str *b, const char *f, ...) {
    char tmp[256];
    va_list ap;
    va_start(ap, f);
    int n = vsnprintf(tmp, sizeof tmp, f, ap);
    va_end(ap);
    if (n > 0) str_add(b, tmp, n < (int)sizeof tmp ? (size_t)n : sizeof tmp - 1);
}

static void str_json(Str *b, const char *t) {
    str_add(b, "\"", 1);
    if (t) {
        for (const unsigned char *p = (const unsigned char *)t; *p; p++) {
            switch (*p) {
            case '"': str_add(b, "\\\"", 2); break;
            case '\\': str_add(b, "\\\\", 2); break;
            case '\n': str_add(b, "\\n", 2); break;
            case '\r': str_add(b, "\\r", 2); break;
            case '\t': str_add(b, "\\t", 2); break;
            default:
                if (*p < 0x20) str_printf(b, "\\u%04x", *p);
                else str_add(b, (const char *)p, 1);
            }
        }
    }
    str_add(b, "\"", 1);
}

static void str_tags(Str *b, const AVDictionary *m) {
    const AVDictionaryEntry *e = NULL;
    int first = 1;
    str_puts(b, "{");
    while ((e = av_dict_iterate(m, e))) {
        if (!first) str_puts(b, ",");
        first = 0;
        str_json(b, e->key);
        str_puts(b, ":");
        str_json(b, e->value);
    }
    str_puts(b, "}");
}

// -------------------------------------------------------------- lifecycle --

API const char *dec_version(void) { return av_version_info(); }

API void dec_set_log_level(int level) { av_log_set_level(level); }

API Dec *dec_open(uint8_t *data, int size) {
    Dec *d = av_mallocz(sizeof *d);
    if (!d) return NULL;
    d->data = data;
    d->size = size;
    d->stream_index = -1;

    uint8_t *iobuf = av_malloc(IO_BUF_SIZE);
    d->avio = iobuf ? avio_alloc_context(iobuf, IO_BUF_SIZE, 0, d, read_cb, NULL, seek_cb) : NULL;
    d->fmt = avformat_alloc_context();
    if (!d->avio || !d->fmt) {
        if (!d->avio) av_free(iobuf);
        set_error(d, "out of memory", 0);
        return d;
    }
    d->fmt->pb = d->avio;

    int err = avformat_open_input(&d->fmt, NULL, NULL, NULL);
    if (err < 0) {
        set_error(d, "cannot open input", err);
        return d; // fmt is freed by avformat_open_input on failure
    }
    err = avformat_find_stream_info(d->fmt, NULL);
    if (err < 0) set_error(d, "cannot find stream info", err);
    return d;
}

static void close_decoder(Dec *d) {
    avcodec_free_context(&d->codec);
    swr_free(&d->swr);
    if (d->fifo) av_audio_fifo_free(d->fifo);
    d->fifo = NULL;
    d->demux_eof = d->decoder_eof = 0;
}

API void dec_close(Dec *d) {
    if (!d) return;
    close_decoder(d);
    av_packet_free(&d->pkt);
    av_frame_free(&d->frame);
    avformat_close_input(&d->fmt);
    if (d->avio) av_freep(&d->avio->buffer);
    avio_context_free(&d->avio);
    av_free(d->out);
    av_free(d->tmp);
    av_free(d->json);
    free(d->data); // allocated by the caller with malloc()
    av_free(d);
}

API const char *dec_error(Dec *d) { return d && d->error[0] ? d->error : NULL; }

// ------------------------------------------------------------------ probe --
// Mirrors `ffprobe -show_format -show_streams -of json` (FFmpeg 9.1 ffprobe.c:
// show_stream / show_format): same keys, same order, same string/number types,
// and "N/A" values left out exactly as ffprobe's JSON writer leaves them out.
// --enable-small strips long names and profile names from the libraries; they
// come from a table generated at build time (names.h, scripts/gen-names.py).
// Fields that need a decoder this build lacks (video: coded size, pix_fmt,
// decoder private fields) are left out, as ffprobe does when it has no decoder.
// format.filename is added by the JS wrapper.

typedef struct { Str *b; int n; } Obj; // JSON object writer with comma handling

static void key(Obj *o, const char *k) {
    if (o->n++) str_puts(o->b, ",");
    str_json(o->b, k);
    str_puts(o->b, ":");
}
static void kv_str(Obj *o, const char *k, const char *v) { key(o, k); str_json(o->b, v); }
static void kv_int(Obj *o, const char *k, int64_t v) { key(o, k); str_printf(o->b, "%lld", (long long)v); }
static void kv_fmt(Obj *o, const char *k, const char *fmt, int64_t v) {
    char t[64];
    snprintf(t, sizeof t, fmt, (long long)v);
    kv_str(o, k, t);
}
static void kv_q(Obj *o, const char *k, AVRational q, char sep) {
    char t[44];
    snprintf(t, sizeof t, "%d%c%d", q.num, sep, q.den);
    kv_str(o, k, t);
}
static void kv_time(Obj *o, const char *k, int64_t ts, AVRational tb) {
    if (ts == AV_NOPTS_VALUE) return;
    char t[64];
    snprintf(t, sizeof t, "%f", av_q2d(tb) * ts);
    kv_str(o, k, t);
}
static void kv_ts(Obj *o, const char *k, int64_t ts, int is_duration) {
    if ((!is_duration && ts == AV_NOPTS_VALUE) || (is_duration && ts == 0)) return;
    kv_int(o, k, ts);
}
static void kv_private(Obj *o, void *priv) {
    const AVOption *opt = NULL;
    while ((opt = av_opt_next(priv, opt))) {
        uint8_t *str;
        if (!(opt->flags & AV_OPT_FLAG_EXPORT)) continue;
        if (av_opt_get(priv, opt->name, 0, &str) >= 0) {
            kv_str(o, opt->name, (const char *)str);
            av_free(str);
        }
    }
}
static void kv_tags(Obj *o, const AVDictionary *m) {
    if (!av_dict_count(m)) return;
    key(o, "tags");
    str_tags(o->b, m);
}

static void probe_stream(Str *b, AVFormatContext *f, AVStream *st) {
    AVCodecParameters *p = st->codecpar;
    const AVCodecDescriptor *cd = avcodec_descriptor_get(p->codec_id);
    Obj o = {b, 0};
    char tmp[128];

    // ffprobe opens a decoder per stream; some fields come from it.
    AVCodecContext *dc = NULL;
    const AVCodec *codec = avcodec_find_decoder(p->codec_id);
    if (codec && (dc = avcodec_alloc_context3(codec))) {
        if (avcodec_parameters_to_context(dc, p) < 0 ||
            (dc->pkt_timebase = st->time_base, avcodec_open2(dc, codec, NULL)) < 0)
            avcodec_free_context(&dc);
    }

    str_puts(b, "{");
    kv_int(&o, "index", st->index);
    if (cd) {
        kv_str(&o, "codec_name", cd->name);
        const char *ln = cd->long_name ? cd->long_name : nm_codec_long_name(cd->id);
        kv_str(&o, "codec_long_name", ln ? ln : "unknown");
    }
    const char *profile = avcodec_profile_name(p->codec_id, p->profile);
    if (!profile) profile = nm_profile_name(p->codec_id, p->profile);
    if (profile) kv_str(&o, "profile", profile);
    else if (p->profile != AV_PROFILE_UNKNOWN) kv_fmt(&o, "profile", "%lld", p->profile);
    if (p->level != AV_LEVEL_UNKNOWN) kv_int(&o, "level", p->level);
    const char *type = av_get_media_type_string(p->codec_type);
    if (type) kv_str(&o, "codec_type", type);
    kv_str(&o, "codec_tag_string", av_fourcc2str(p->codec_tag));
    snprintf(tmp, sizeof tmp, "0x%04" PRIx32, p->codec_tag);
    kv_str(&o, "codec_tag", tmp);
    AVBPrint mime;
    av_bprint_init(&mime, 1, AV_BPRINT_SIZE_UNLIMITED);
    if (!av_mime_codec_str(p, st->avg_frame_rate, &mime)) kv_str(&o, "mime_codec_string", mime.str);
    av_bprint_finalize(&mime, NULL);

    if (p->codec_type == AVMEDIA_TYPE_VIDEO) {
        kv_int(&o, "width", p->width);
        kv_int(&o, "height", p->height);
        if (dc) {
            kv_int(&o, "coded_width", dc->coded_width);
            kv_int(&o, "coded_height", dc->coded_height);
        }
        kv_int(&o, "has_b_frames", p->video_delay);
        AVRational sar = av_guess_sample_aspect_ratio(f, st, NULL), dar;
        if (sar.num) {
            kv_q(&o, "sample_aspect_ratio", sar, ':');
            av_reduce(&dar.num, &dar.den, (int64_t)p->width * sar.num,
                      (int64_t)p->height * sar.den, 1024 * 1024);
            kv_q(&o, "display_aspect_ratio", dar, ':');
        }
        const char *pix = av_get_pix_fmt_name(p->format);
        if (pix) kv_str(&o, "pix_fmt", pix);
    } else if (p->codec_type == AVMEDIA_TYPE_AUDIO) {
        const char *sf = av_get_sample_fmt_name(p->format);
        if (sf) kv_str(&o, "sample_fmt", sf);
        kv_fmt(&o, "sample_rate", "%lld", p->sample_rate);
        kv_int(&o, "channels", p->ch_layout.nb_channels);
        if (p->ch_layout.order != AV_CHANNEL_ORDER_UNSPEC) {
            av_channel_layout_describe(&p->ch_layout, tmp, sizeof tmp);
            kv_str(&o, "channel_layout", tmp);
        }
        kv_int(&o, "bits_per_sample", av_get_bits_per_sample(p->codec_id));
        kv_int(&o, "initial_padding", p->initial_padding);
        kv_int(&o, "seek_preroll", p->seek_preroll);
    } else if (p->codec_type == AVMEDIA_TYPE_SUBTITLE) {
        if (p->width) kv_int(&o, "width", p->width);
        if (p->height) kv_int(&o, "height", p->height);
    }

    // Exported private options of the decoder and demuxer (ffprobe's show_private_data).
    if (dc && dc->codec->priv_class) kv_private(&o, dc->priv_data);
    if (f->iformat->priv_class) kv_private(&o, f->priv_data);

    if (f->iformat->flags & AVFMT_SHOW_IDS) kv_fmt(&o, "id", "0x%llx", st->id);
    kv_q(&o, "r_frame_rate", st->r_frame_rate, '/');
    kv_q(&o, "avg_frame_rate", st->avg_frame_rate, '/');
    kv_q(&o, "time_base", st->time_base, '/');
    kv_ts(&o, "start_pts", st->start_time, 0);
    kv_time(&o, "start_time", st->start_time, st->time_base);
    kv_ts(&o, "duration_ts", st->duration, 0);
    kv_time(&o, "duration", st->duration, st->time_base);
    if (p->bit_rate > 0) kv_fmt(&o, "bit_rate", "%lld", p->bit_rate);
    if (dc && dc->rc_max_rate > 0) kv_fmt(&o, "max_bit_rate", "%lld", dc->rc_max_rate);
    if (dc && dc->bits_per_raw_sample > 0) kv_fmt(&o, "bits_per_raw_sample", "%lld", dc->bits_per_raw_sample);
    if (st->nb_frames) kv_fmt(&o, "nb_frames", "%lld", st->nb_frames);
    if (p->extradata_size > 0) kv_int(&o, "extradata_size", p->extradata_size);

    key(&o, "disposition");
    Obj disp = {b, 0};
    str_puts(b, "{");
    for (unsigned i = 0; i < 32; i++) {
        const char *name = av_disposition_to_string(1U << i);
        if (name) kv_int(&disp, name, !!(st->disposition & (1U << i)));
    }
    str_puts(b, "}");
    kv_tags(&o, st->metadata);
    str_puts(b, "}");
    avcodec_free_context(&dc);
}

API const char *dec_probe_json(Dec *d) {
    if (!d || !d->fmt) return NULL;
    AVFormatContext *f = d->fmt;
    Str b = {0};

    str_puts(&b, "{\"streams\":[");
    for (unsigned i = 0; i < f->nb_streams; i++) {
        if (i) str_puts(&b, ",");
        probe_stream(&b, f, f->streams[i]);
    }
    str_puts(&b, "],\"format\":{");
    Obj o = {&b, 0};
    kv_int(&o, "nb_streams", f->nb_streams);
    kv_int(&o, "nb_programs", f->nb_programs);
    kv_int(&o, "nb_stream_groups", f->nb_stream_groups);
    kv_str(&o, "format_name", f->iformat->name);
    const char *fln = f->iformat->long_name ? f->iformat->long_name : nm_demuxer_long_name(f->iformat->name);
    if (fln) kv_str(&o, "format_long_name", fln);
    kv_time(&o, "start_time", f->start_time, AV_TIME_BASE_Q);
    kv_time(&o, "duration", f->duration, AV_TIME_BASE_Q);
    kv_fmt(&o, "size", "%lld", d->size);
    if (f->bit_rate > 0) kv_fmt(&o, "bit_rate", "%lld", f->bit_rate);
    kv_int(&o, "probe_score", f->probe_score);
    kv_tags(&o, f->metadata);
    str_puts(&b, "}}");

    av_free(d->json);
    d->json = b.s;
    return d->json;
}

// 1 if this build has a decoder for stream `index`, 0 if not, < 0 for a bad index.
API int dec_can_decode(Dec *d, int index) {
    if (!d || !d->fmt || index < 0 || (unsigned)index >= d->fmt->nb_streams) return AVERROR(EINVAL);
    return avcodec_find_decoder(d->fmt->streams[index]->codecpar->codec_id) != NULL;
}

// Index of the stream FFmpeg considers the best audio stream, or < 0.
API int dec_best_audio_stream(Dec *d) {
    if (!d || !d->fmt) return AVERROR(EINVAL);
    return av_find_best_stream(d->fmt, AVMEDIA_TYPE_AUDIO, -1, -1, NULL, 0);
}

// ----------------------------------------------------------------- decode --

API int dec_select_stream(Dec *d, int index) {
    if (!d || !d->fmt) return AVERROR(EINVAL);
    close_decoder(d);

    const AVCodec *codec = NULL;
    if (index < 0) {
        index = av_find_best_stream(d->fmt, AVMEDIA_TYPE_AUDIO, -1, -1, &codec, 0);
        if (index < 0) {
            set_error(d, "no decodable audio stream", index);
            return index;
        }
    } else {
        if ((unsigned)index >= d->fmt->nb_streams ||
            d->fmt->streams[index]->codecpar->codec_type != AVMEDIA_TYPE_AUDIO) {
            set_error(d, "not an audio stream", 0);
            return AVERROR(EINVAL);
        }
        codec = avcodec_find_decoder(d->fmt->streams[index]->codecpar->codec_id);
    }
    if (!codec) {
        set_error(d, "no decoder for this codec in this build", AVERROR_DECODER_NOT_FOUND);
        return AVERROR_DECODER_NOT_FOUND;
    }

    // Discard all other streams so the demuxer skips them cheaply.
    for (unsigned i = 0; i < d->fmt->nb_streams; i++)
        d->fmt->streams[i]->discard = (int)i == index ? AVDISCARD_DEFAULT : AVDISCARD_ALL;

    d->codec = avcodec_alloc_context3(codec);
    if (!d->codec) return AVERROR(ENOMEM);
    int err = avcodec_parameters_to_context(d->codec, d->fmt->streams[index]->codecpar);
    if (err >= 0) {
        d->codec->pkt_timebase = d->fmt->streams[index]->time_base;
        err = avcodec_open2(d->codec, codec, NULL);
    }
    if (err < 0) {
        set_error(d, "cannot open decoder", err);
        avcodec_free_context(&d->codec);
        return err;
    }
    if (!d->pkt) d->pkt = av_packet_alloc();
    if (!d->frame) d->frame = av_frame_alloc();
    if (!d->pkt || !d->frame) return AVERROR(ENOMEM);
    d->stream_index = index;
    return index;
}

// Output format: interleaved float. rate/channels of 0 keep the source value.
API int dec_set_output(Dec *d, int rate, int channels) {
    if (!d || !d->codec) return AVERROR(EINVAL);
    d->out_rate = rate > 0 ? rate : d->codec->sample_rate;
    d->out_channels = channels > 0 ? channels : d->codec->ch_layout.nb_channels;
    swr_free(&d->swr);
    if (d->fifo) av_audio_fifo_free(d->fifo);
    d->fifo = av_audio_fifo_alloc(AV_SAMPLE_FMT_FLT, d->out_channels, 4096);
    return d->fifo ? 0 : AVERROR(ENOMEM);
}

API int dec_out_rate(Dec *d) { return d ? d->out_rate : 0; }
API int dec_out_channels(Dec *d) { return d ? d->out_channels : 0; }

// (Re)create the resampler from the layout of the first frame (it can differ
// from the codec parameters, e.g. for HE-AAC or mid-stream changes).
static int ensure_swr(Dec *d, const AVFrame *fr) {
    if (d->swr) return 0;
    AVChannelLayout out_layout;
    if (fr->ch_layout.nb_channels == d->out_channels)
        av_channel_layout_copy(&out_layout, &fr->ch_layout);
    else
        av_channel_layout_default(&out_layout, d->out_channels);
    int err = swr_alloc_set_opts2(&d->swr, &out_layout, AV_SAMPLE_FMT_FLT, d->out_rate,
                                  &fr->ch_layout, fr->format, fr->sample_rate, 0, NULL);
    av_channel_layout_uninit(&out_layout);
    if (err >= 0) err = swr_init(d->swr);
    if (err < 0) set_error(d, "cannot initialise resampler", err);
    return err;
}

static int grow(uint8_t **buf, int *cap, int frames, int channels) {
    if (*cap >= frames) return 0;
    av_free(*buf);
    *buf = av_malloc((size_t)frames * channels * sizeof(float));
    *cap = *buf ? frames : 0;
    return *buf ? 0 : AVERROR(ENOMEM);
}

// Push the decoded frame (or a flush, when fr is NULL) through swr into the fifo.
static int resample_into_fifo(Dec *d, const AVFrame *fr) {
    if (!d->swr) return 0; // flushing before any frame was decoded
    int in = fr ? fr->nb_samples : 0;
    int need = swr_get_out_samples(d->swr, in);
    if (need <= 0) return 0;
    int err = grow(&d->tmp, &d->tmp_capacity, need, d->out_channels);
    if (err < 0) return err;
    uint8_t *outp[1] = {d->tmp};
    int n = swr_convert(d->swr, outp, need,
                        fr ? (const uint8_t **)fr->extended_data : NULL, in);
    if (n < 0) {
        set_error(d, "resampling failed", n);
        return n;
    }
    return n ? av_audio_fifo_write(d->fifo, (void **)outp, n) : 0;
}

static int receive_frames(Dec *d) {
    for (;;) {
        int err = avcodec_receive_frame(d->codec, d->frame);
        if (err == AVERROR(EAGAIN)) return 0;
        if (err == AVERROR_EOF) {
            d->decoder_eof = 1;
            return resample_into_fifo(d, NULL);
        }
        if (err < 0) {
            set_error(d, "decoding failed", err);
            return err;
        }
        err = ensure_swr(d, d->frame);
        if (err >= 0) err = resample_into_fifo(d, d->frame);
        av_frame_unref(d->frame);
        if (err < 0) return err;
    }
}

// Decode until at least `want` frames are buffered or the stream ends.
static int fill(Dec *d, int want) {
    while (av_audio_fifo_size(d->fifo) < want && !d->decoder_eof) {
        if (d->demux_eof) {
            int err = receive_frames(d);
            if (err < 0) return err;
            continue;
        }
        int err = av_read_frame(d->fmt, d->pkt);
        if (err == AVERROR_EOF) {
            d->demux_eof = 1;
            avcodec_send_packet(d->codec, NULL);
            continue;
        }
        if (err < 0) {
            set_error(d, "demuxing failed", err);
            return err;
        }
        if (d->pkt->stream_index == d->stream_index) {
            err = avcodec_send_packet(d->codec, d->pkt);
            // Corrupt packets are skipped instead of aborting the whole file.
            if (err < 0 && err != AVERROR(EAGAIN) && err != AVERROR_INVALIDDATA) {
                av_packet_unref(d->pkt);
                set_error(d, "decoding failed", err);
                return err;
            }
        }
        av_packet_unref(d->pkt);
        err = receive_frames(d);
        if (err < 0 && err != AVERROR_INVALIDDATA) return err;
    }
    return 0;
}

// Decode up to max_frames frames into the output buffer (see dec_out_ptr).
// Returns the number of frames, 0 at the end of the stream, < 0 on error.
API int dec_read(Dec *d, int max_frames) {
    if (!d || !d->codec || max_frames <= 0) return AVERROR(EINVAL);
    if (!d->fifo) {
        int err = dec_set_output(d, 0, 0);
        if (err < 0) return err;
    }
    int err = fill(d, max_frames);
    if (err < 0) return err;
    int n = FFMIN(max_frames, av_audio_fifo_size(d->fifo));
    if (n == 0) return 0;
    err = grow((uint8_t **)&d->out, &d->out_capacity, n, d->out_channels);
    if (err < 0) return err;
    void *outp[1] = {d->out};
    return av_audio_fifo_read(d->fifo, outp, n);
}

API float *dec_out_ptr(Dec *d) { return d ? d->out : NULL; }

// Seek to a position in seconds. Decoding resumes from the nearest preceding
// keyframe/packet, so the position is approximate for some formats.
API int dec_seek(Dec *d, double seconds) {
    if (!d || !d->codec) return AVERROR(EINVAL);
    int64_t ts = (int64_t)(seconds * AV_TIME_BASE);
    int err = avformat_seek_file(d->fmt, -1, INT64_MIN, ts, ts, 0);
    if (err < 0) {
        set_error(d, "seek failed", err);
        return err;
    }
    avcodec_flush_buffers(d->codec);
    swr_free(&d->swr);
    if (d->fifo) av_audio_fifo_reset(d->fifo);
    d->demux_eof = d->decoder_eof = 0;
    return 0;
}
