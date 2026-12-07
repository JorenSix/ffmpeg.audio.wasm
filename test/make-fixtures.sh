#!/usr/bin/env bash
# Generate test fixtures with a native ffmpeg (not committed; CI runs this too).
# Each fixture: 1 s, 44.1 kHz stereo, 440 Hz left / 660 Hz right, amplitude 0.5.
set -euo pipefail
cd "$(dirname "$0")"
mkdir -p fixtures
cd fixtures

SINE=(-f lavfi -i "sine=f=440:r=44100:d=1" -f lavfi -i "sine=f=660:r=44100:d=1")
MIX="amerge=inputs=2,volume=4"   # lavfi sine has amplitude 1/8

ff() {
  local out=$1; shift
  ffmpeg -hide_banner -loglevel error -y "${SINE[@]}" -filter_complex "$MIX" "$@" "$out"
}

ff s16.wav     -c:a pcm_s16le
ff s24.wav     -c:a pcm_s24le
ff f32.wav     -c:a pcm_f32le
ff s16.aiff    -c:a pcm_s16be
ff s16.au      -c:a pcm_s16be
ff s16.w64     -c:a pcm_s16le
ff mp3.mp3     -c:a libmp3lame -b:a 128k
ff mp2.mp2     -c:a mp2 -b:a 192k
ff mp2.ts      -c:a mp2 -b:a 192k
ff aac.m4a     -c:a aac -b:a 128k
ff aac.aac     -c:a aac -b:a 128k
ff alac.caf    -c:a alac
ff alac.m4a    -c:a alac
ff flac.flac   -c:a flac
ff flac.mka    -c:a flac
ff opus.opus   -c:a libopus -b:a 96k
ff opus.webm   -c:a libopus -b:a 96k
ff vorbis.ogg  -c:a vorbis -strict -2
ff wv.wv       -c:a wavpack
ff tta.tta     -c:a tta
ff wma.wma     -c:a wmav2 -b:a 128k
ff ac3.ac3     -c:a ac3 -b:a 192k
ff eac3.eac3   -c:a eac3 -b:a 192k
ff dts.dts     -c:a dca -strict -2
ff truehd.mka  -c:a truehd -strict -2

# Audio inside a video container, video stream first.
ffmpeg -hide_banner -loglevel error -y -f lavfi -i "testsrc=s=64x48:r=10:d=1" "${SINE[@]}" \
  -filter_complex "[1][2]$MIX[a]" -map 0:v -map "[a]" -c:v mpeg4 -c:a aac -b:a 128k video_aac.mp4

# Not audio at all: must fail cleanly.
printf 'this is not a media file' > garbage.bin

ls | wc -l | xargs echo "fixtures:"
