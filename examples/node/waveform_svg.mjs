// Draw the waveform of an audio file as an SVG (min/max per pixel column).
//   node examples/node/waveform_svg.mjs input.mp3 waveform.svg [width] [height]
import { readFile, writeFile } from 'node:fs/promises';
import { decodeAudio } from '../../dist/decode/decode.js';

const [input = new URL('input_sine_wave.mp3', import.meta.url).pathname,
       output = 'waveform.svg', w = '800', h = '160'] = process.argv.slice(2);
const width = Number(w), height = Number(h);

// Mono at a low rate is plenty for a picture and keeps memory small.
const { channelData: [x], length } = await decodeAudio(await readFile(input), { channels: 1, sampleRate: 8000 });

let path = '';
for (let px = 0; px < width; px++) {
  const a = Math.floor((px * length) / width), b = Math.max(a + 1, Math.floor(((px + 1) * length) / width));
  let min = 1, max = -1;
  for (let i = a; i < b && i < length; i++) { if (x[i] < min) min = x[i]; if (x[i] > max) max = x[i]; }
  const y1 = ((1 - max) / 2) * height, y2 = ((1 - min) / 2) * height;
  path += `M${px + 0.5} ${y1.toFixed(1)}V${Math.max(y2, y1 + 0.5).toFixed(1)}`;
}
await writeFile(output, `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}">
<rect width="100%" height="100%" fill="#fff"/><path d="${path}" stroke="#3b5bdb" stroke-width="1"/></svg>\n`);
console.log(`${input}: ${(length / 8000).toFixed(2)} s -> ${output}`);
