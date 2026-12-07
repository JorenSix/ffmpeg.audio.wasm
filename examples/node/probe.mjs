// Print ffprobe-style JSON for a media file (decode build, no native ffmpeg needed).
//   node examples/node/probe.mjs some-file.m4a
import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { probe } from '../../dist/decode/decode.js';

const path = process.argv[2] ?? new URL('input_sine_wave.mp3', import.meta.url).pathname;
const info = await probe(await readFile(path), { filename: basename(path) });
console.log(JSON.stringify(info, null, 2));
