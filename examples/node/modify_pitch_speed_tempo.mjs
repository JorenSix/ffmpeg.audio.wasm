// Change pitch and tempo independently with Rubber Band (full build).
//   node modify_pitch_speed_tempo.mjs [pitch] [tempo] [input] [output]
// pitch 1.2 = 20 % higher; tempo 0.8 = 20 % slower (output is 1.25x as long).
import { readFile, writeFile } from 'node:fs/promises';
import { createFFmpeg } from '../../dist/full/full.js';

const here = (name) => new URL(name, import.meta.url);
const pitch = Number(process.argv[2] ?? 1.2);
const tempo = Number(process.argv[3] ?? 0.8);
const input = process.argv[4] ?? here('input_sine_wave.mp3');
const output = process.argv[5] ?? here('pitch_speed_mod_out.mp3');

const ff = await createFFmpeg();
const result = await ff.run(
  ['-i', 'in.mp3', '-vn', '-af', `rubberband=tempo=${tempo}:pitch=${pitch}`, '-c:a', 'libmp3lame', '-q:a', '2', 'out.mp3'],
  {
    inputs: { 'in.mp3': await readFile(input) },
    outputs: ['out.mp3'],
    onProgress: ({ ratio, time }) =>
      console.log(`progress ${ratio === null ? '?' : (ratio * 100).toFixed(0)}%  (${time.toFixed(2)} s written)`),
  },
);

if (result.exitCode !== 0) {
  console.error(result.log.join('\n'));
  console.error(`ffmpeg failed with exit code ${result.exitCode}`);
  process.exit(1);
}
await writeFile(output, result.outputs['out.mp3']);
console.log(`pitch x${pitch}, tempo x${tempo}: wrote ${output instanceof URL ? output.pathname : output}`);
