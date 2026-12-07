// probe() must match native `ffprobe -show_format -show_streams -of json`.
// Requires ffprobe on PATH (same major FFmpeg version as the build).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createDecoder, probe } from '../js/decode.js';

const root = new URL('../', import.meta.url);
const fixtures = new URL('test/fixtures/', root);
const wasm = process.env.DECODE_WASM
  ? pathToFileURL(process.env.DECODE_WASM)
  : new URL('dist/decode/decode.wasm', root);
const dec = await createDecoder({ wasm });

const names = (await readdir(fixtures)).filter((n) => n !== 'garbage.bin').sort();

// Fields that depend on decoders this build does not have (video) are skipped.
const SKIP_STREAM = new Set(['coded_width', 'coded_height']);

for (const name of names) {
  test(`ffprobe parity: ${name}`, async () => {
    const path = fileURLToPath(new URL(name, fixtures));
    const expected = JSON.parse(execFileSync('ffprobe',
      ['-v', 'error', '-show_format', '-show_streams', '-of', 'json', path]));
    const file = dec.open(await readFile(path), { filename: path });
    const actual = file.probe();
    file.close();

    // Same keys in the same order, same values and value types.
    assert.deepEqual(Object.keys(actual.format), Object.keys(expected.format));
    assert.deepEqual(actual.format, expected.format);
    assert.equal(actual.streams.length, expected.streams.length);
    actual.streams.forEach((s, i) => {
      const e = Object.fromEntries(Object.entries(expected.streams[i]).filter(([k]) => !SKIP_STREAM.has(k)));
      if (s.codec_type === 'audio') {
        // Audio: exactly ffprobe's output, same keys in the same order.
        assert.deepEqual(Object.keys(s), Object.keys(e), `stream ${i} keys`);
        assert.deepEqual(s, e, `stream ${i}`);
      } else {
        // Other streams: fields that need a decoder this build lacks (pix_fmt,
        // video profile, decoder private options) are missing; the rest match.
        for (const [k, v] of Object.entries(s)) assert.deepEqual(v, e[k], `stream ${i}.${k}`);
        for (const k of ['codec_name', 'codec_long_name', 'codec_type', 'width', 'height', 'time_base', 'duration'])
          assert.ok(k in s, `stream ${i} has ${k}`);
      }
    });
  });
}

test('one-shot probe() helper', async () => {
  const info = await probe(await readFile(new URL('flac.flac', fixtures)), { filename: 'x.flac', wasm });
  assert.equal(info.format.filename, 'x.flac');
  assert.equal(info.streams[0].codec_name, 'flac');
});
