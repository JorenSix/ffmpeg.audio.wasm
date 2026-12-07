// Decode any supported audio (or the audio of a video) to a 16-bit WAV file.
//   node examples/node/decode_to_wav.mjs input.opus output.wav [sampleRate] [channels]
import { readFile, writeFile } from 'node:fs/promises';
import { createDecoder } from '../../dist/decode/decode.js';

const [input = new URL('input_sine_wave.mp3', import.meta.url).pathname,
       output = 'decode_out.wav', rate = '0', channels = '0'] = process.argv.slice(2);

const decoder = await createDecoder();
const file = decoder.open(await readFile(input));
const fmt = file.configure({ sampleRate: Number(rate), channels: Number(channels) });

// Stream through the file in chunks: memory use stays flat for long inputs.
const chunks = [];
for (const chunk of file.chunks(1 << 16)) chunks.push(chunk);
file.close();

const samples = chunks.reduce((n, c) => n + c.length, 0);
const wav = Buffer.alloc(44 + samples * 2);
wav.write('RIFF', 0); wav.writeUInt32LE(36 + samples * 2, 4); wav.write('WAVE', 8);
wav.write('fmt ', 12); wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20);
wav.writeUInt16LE(fmt.channels, 22); wav.writeUInt32LE(fmt.sampleRate, 24);
wav.writeUInt32LE(fmt.sampleRate * fmt.channels * 2, 28); wav.writeUInt16LE(fmt.channels * 2, 32);
wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(samples * 2, 40);
let o = 44;
for (const c of chunks) for (const v of c) { wav.writeInt16LE(Math.round(Math.max(-1, Math.min(1, v)) * 32767), o); o += 2; }
await writeFile(output, wav);
console.log(`${input}: ${samples / fmt.channels} frames, ${fmt.sampleRate} Hz, ${fmt.channels} ch -> ${output}`);
