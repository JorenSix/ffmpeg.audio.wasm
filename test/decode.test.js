// Run: node --test test/   (fixtures: test/make-fixtures.sh)
// DECODE_WASM selects the wasm file to test (default: dist/decode.wasm).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { createDecoder } from '../js/decode.js';

const root = new URL('../', import.meta.url);
const wasm = process.env.DECODE_WASM
  ? pathToFileURL(process.env.DECODE_WASM)
  : new URL('dist/decode/decode.wasm', root);
const fixture = (name) => readFile(new URL(`test/fixtures/${name}`, root));

// file -> expected codec name (as reported by FFmpeg's codec descriptor)
const FIXTURES = {
  's16.wav': 'pcm_s16le', 's24.wav': 'pcm_s24le', 'f32.wav': 'pcm_f32le',
  's16.aiff': 'pcm_s16be', 's16.au': 'pcm_s16be', 's16.w64': 'pcm_s16le',
  'mp3.mp3': 'mp3', 'mp2.mp2': 'mp2', 'mp2.ts': 'mp2',
  'aac.m4a': 'aac', 'aac.aac': 'aac', 'alac.caf': 'alac', 'alac.m4a': 'alac',
  'flac.flac': 'flac', 'flac.mka': 'flac', 'opus.opus': 'opus', 'opus.webm': 'opus',
  'vorbis.ogg': 'vorbis', 'wv.wv': 'wavpack', 'tta.tta': 'tta', 'wma.wma': 'wmav2',
  'ac3.ac3': 'ac3', 'eac3.eac3': 'eac3', 'dts.dts': 'dts', 'truehd.mka': 'truehd',
  'video_aac.mp4': 'aac',
};

const rms = (x) => Math.sqrt(x.reduce((s, v) => s + v * v, 0) / x.length);
// Estimated frequency from zero crossings, ignoring the first/last 10 %
// (encoder delay, padding, fades).
function frequency(x, rate) {
  const a = Math.floor(x.length * 0.1), b = Math.floor(x.length * 0.9);
  let n = 0;
  for (let i = a + 1; i < b; i++) if ((x[i - 1] < 0) !== (x[i] < 0)) n++;
  return n / 2 / ((b - a) / rate);
}

const dec = await createDecoder({ wasm });

test('version', () => {
  assert.match(dec.version, /^9\./);
});

for (const [name, codec] of Object.entries(FIXTURES)) {
  test(`decode ${name}`, async () => {
    const file = dec.open(await fixture(name));
    try {
      const info = file.probe();
      const s = info.streams[file.bestAudioStream()];
      assert.ok(s, 'has an audio stream');
      assert.equal(s.codec_name, codec);
      assert.equal(s.channels, 2);

      const out = file.decodeAll({ sampleRate: 44100, channels: 2 });
      assert.equal(out.sampleRate, 44100);
      assert.equal(out.channels, 2);
      // 1 s of audio; lossy codecs add up to a few thousand samples of delay/padding
      assert.ok(Math.abs(out.length - 44100) < 4096, `length ${out.length}`);
      const [l, r] = out.channelData;
      assert.ok(Math.abs(rms(l) - 0.354) < 0.05, `rms L ${rms(l)}`);
      assert.ok(Math.abs(frequency(l, 44100) - 440) < 10, `freq L ${frequency(l, 44100)}`);
      assert.ok(Math.abs(frequency(r, 44100) - 660) < 10, `freq R ${frequency(r, 44100)}`);
    } finally {
      file.close();
    }
  });
}

test('video container: audio stream is picked, video stream reported', async () => {
  const file = dec.open(await fixture('video_aac.mp4'));
  const info = file.probe();
  assert.equal(info.streams.length, 2);
  assert.equal(info.streams[0].codec_type, 'video');
  assert.equal(file.bestAudioStream(), 1);
  assert.equal(file.canDecode(0), false); // mpeg4 video: no video decoders in this build
  assert.equal(file.canDecode(1), true);
  file.close();
});

test('resample to 16 kHz mono', async () => {
  const file = dec.open(await fixture('mp3.mp3'));
  const out = file.decodeAll({ sampleRate: 16000, channels: 1 });
  file.close();
  assert.equal(out.channels, 1);
  assert.ok(Math.abs(out.length - 16000) < 2048, `length ${out.length}`);
});

test('streaming read returns chunks of at most the requested size', async () => {
  const file = dec.open(await fixture('flac.flac'));
  file.configure();
  let frames = 0;
  for (const c of file.chunks(1000)) {
    assert.ok(c.length <= 2000);
    frames += c.length / 2;
  }
  file.close();
  assert.equal(frames, 44100);
});

test('seek', async () => {
  const file = dec.open(await fixture('s16.wav'));
  file.configure();
  file.seek(0.5);
  let frames = 0;
  for (const c of file.chunks()) frames += c.length / 2;
  file.close();
  assert.ok(Math.abs(frames - 22050) < 1024, `frames after seek ${frames}`);
});

test('garbage input throws a readable error', async () => {
  const bytes = await fixture('garbage.bin');
  assert.throws(() => dec.open(bytes), /cannot open input/i);
});

test('open/close cycles do not leak wasm memory', async () => {
  const bytes = await fixture('opus.opus');
  const cycle = () => { const f = dec.open(bytes); f.decodeAll(); f.close(); };
  for (let i = 0; i < 20; i++) cycle();
  const before = dec.memoryBytes();
  for (let i = 0; i < 200; i++) cycle();
  assert.equal(dec.memoryBytes(), before);
});
