// Transcode an audio file with the full build (ffmpeg CLI in WebAssembly).
//   node transcode.mjs [input] [output]
// Default: input_sine_wave.mp3 -> transcode_out.opus (libopus). The output format
// follows from the output file extension, exactly as with native ffmpeg.
import { readFile, writeFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { createFFmpeg } from '../../dist/full/full.js';

const here = (name) => new URL(name, import.meta.url);
const input = process.argv[2] ?? here('input_sine_wave.mp3');
const output = process.argv[3] ?? here('transcode_out.opus');
const inName = `input.${basename(String(input)).split('.').pop()}`;
const outName = `output.${basename(String(output)).split('.').pop()}`;

const ff = await createFFmpeg();
console.log(`ffmpeg ${ff.version}`);

const result = await ff.run(['-i', inName, '-vn', outName], {
  inputs: { [inName]: await readFile(input) },
  outputs: [outName],
  onProgress: ({ ratio, time, duration }) => {
    const pct = ratio === null ? '?' : (ratio * 100).toFixed(0);
    console.log(`progress ${pct}%  (${time.toFixed(2)} s of ${duration ?? '?'} s)`);
  },
});

if (result.exitCode !== 0) {
  console.error(result.log.join('\n'));
  console.error(`ffmpeg failed with exit code ${result.exitCode}`);
  process.exit(1);
}
await writeFile(output, result.outputs[outName]);
console.log(`wrote ${output instanceof URL ? output.pathname : output} (${result.outputs[outName].length} bytes)`);
