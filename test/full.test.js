// Run: node --test test/full.test.js   (fixtures: test/make-fixtures.sh)
// FULL_JS selects the full.js to test (default: dist/full/full.js),
// DECODE_WASM the decode.wasm used to check outputs (default: dist/decode/decode.wasm).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { createDecoder } from '../js/decode.js';

const root = new URL('../', import.meta.url);
const fullJs = process.env.FULL_JS ? pathToFileURL(process.env.FULL_JS) : new URL('dist/full/full.js', root);
const decodeWasm = process.env.DECODE_WASM
  ? pathToFileURL(process.env.DECODE_WASM)
  : new URL('dist/decode/decode.wasm', root);
const fixture = (name) => readFile(new URL(`test/fixtures/${name}`, root));

const { createFFmpeg } = await import(fullJs.href);
const ff = await createFFmpeg();
const dec = await createDecoder({ wasm: decodeWasm });

const TIMEOUT = { timeout: 30_000 };

function decode(bytes) {
  const file = dec.open(bytes);
  try {
    const audio = file.decodeAll({ sampleRate: 44100, channels: 2 });
    return { ...audio, seconds: audio.length / audio.sampleRate };
  } finally {
    file.close();
  }
}

async function convert(input, args, output) {
  const name = `in.${input.split('.').pop()}`;
  const result = await ff.run(['-i', name, ...args, output], {
    inputs: { [name]: await fixture(input) },
    outputs: [output],
  });
  assert.equal(result.exitCode, 0, result.log.join('\n'));
  assert.ok(result.outputs[output]?.length > 0, `${output} was not written`);
  return result;
}

test('version', () => {
  assert.match(ff.version, /^9\./);
});

const TRANSCODES = {
  'out.mp3': ['-c:a', 'libmp3lame', '-b:a', '128k'],
  'out.opus': ['-c:a', 'libopus', '-b:a', '96k'],
  'out.wav': [],
  'out.flac': [],
  'out.m4a': ['-c:a', 'aac', '-b:a', '128k'],
};

for (const [output, args] of Object.entries(TRANSCODES)) {
  test(`s16.wav -> ${output}`, TIMEOUT, async () => {
    const { outputs } = await convert('s16.wav', args, output);
    const audio = decode(outputs[output]);
    assert.equal(audio.channels, 2);
    assert.ok(Math.abs(audio.seconds - 1) < 0.06, `duration ${audio.seconds}`);
  });
}

test('rubberband tempo=1.5 shortens 1 s to ~0.667 s', TIMEOUT, async () => {
  const { outputs } = await convert('s16.wav', ['-af', 'rubberband=tempo=1.5'], 'out.wav');
  const { seconds } = decode(outputs['out.wav']);
  assert.ok(Math.abs(seconds - 1 / 1.5) < 0.05 / 1.5, `duration ${seconds}`);
});

test('rubberband pitch shift keeps the duration', TIMEOUT, async () => {
  const { outputs } = await convert('s16.wav', ['-af', 'rubberband=pitch=1.2'], 'out.wav');
  const { seconds } = decode(outputs['out.wav']);
  assert.ok(Math.abs(seconds - 1) < 0.05, `duration ${seconds}`);
});

test('onProgress is called and ends at ratio 1', TIMEOUT, async () => {
  const seen = [];
  const result = await ff.run(['-i', 'in.wav', 'out.mp3'], {
    inputs: { 'in.wav': await fixture('s16.wav') },
    outputs: ['out.mp3'],
    onProgress: (p) => seen.push(p),
  });
  assert.equal(result.exitCode, 0);
  assert.ok(seen.length >= 1);
  const last = seen.at(-1);
  assert.equal(last.ratio, 1);
  assert.equal(last.duration, 1);
  for (const p of seen) assert.ok(p.ratio === null || (p.ratio >= 0 && p.ratio <= 1));
});

test('garbage input fails with a non-zero exit code', TIMEOUT, async () => {
  const lines = [];
  const result = await ff.run(['-i', 'garbage.bin', 'out.mp3'], {
    inputs: { 'garbage.bin': await fixture('garbage.bin') },
    outputs: ['out.mp3'],
    onLog: (l) => lines.push(l),
  });
  assert.notEqual(result.exitCode, 0);
  assert.equal(result.outputs['out.mp3'], undefined);
  assert.ok(lines.some((l) => /Invalid data/.test(l)), lines.join('\n'));
});

test('unknown option fails with a non-zero exit code', TIMEOUT, async () => {
  const result = await ff.run(['-no-such-option', '-i', 'in.wav', 'out.mp3'], {
    inputs: { 'in.wav': await fixture('s16.wav') },
  });
  assert.notEqual(result.exitCode, 0);
});

test('two sequential runs on one instance both succeed', TIMEOUT, async () => {
  const a = await convert('s16.wav', [], 'a.flac');
  const b = await convert('mp3.mp3', [], 'b.wav');
  assert.ok(Math.abs(decode(a.outputs['a.flac']).seconds - 1) < 0.06);
  assert.ok(Math.abs(decode(b.outputs['b.wav']).seconds - 1) < 0.1);
});

test('concurrent run() calls are queued', TIMEOUT, async () => {
  const input = await fixture('s16.wav');
  const results = await Promise.all(['x.mp3', 'y.opus', 'z.flac'].map((out) =>
    ff.run(['-i', 'in.wav', out], { inputs: { 'in.wav': input }, outputs: [out] })));
  for (const r of results) assert.equal(r.exitCode, 0);
});

test('Blob input', TIMEOUT, async () => {
  const blob = new Blob([await fixture('s16.wav')]);
  const result = await ff.run(['-i', 'dir/in.wav', 'out/out.flac'], {
    inputs: { 'dir/in.wav': blob },
    outputs: ['out/out.flac'],
  });
  assert.equal(result.exitCode, 0, result.log.join('\n'));
  assert.ok(Math.abs(decode(result.outputs['out/out.flac']).seconds - 1) < 0.06);
});

test('audio from video_aac.mp4 with -vn -> mp3', TIMEOUT, async () => {
  const { outputs } = await convert('video_aac.mp4', ['-vn'], 'out.mp3');
  const audio = decode(outputs['out.mp3']);
  assert.equal(audio.channels, 2);
  assert.ok(Math.abs(audio.seconds - 1) < 0.1, `duration ${audio.seconds}`);
});
