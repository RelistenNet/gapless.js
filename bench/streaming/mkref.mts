// Reference for the streaming path: ffmpeg's (gapless-trimmed) native decode
// run through the prototype's own resampler to 48 kHz, then mono.
import fs from 'node:fs';
import { StreamResampler } from '../../src/streaming/resampler.ts';
const [name, sr] = process.argv.slice(2);
const b = fs.readFileSync(`media/${name}.native.f32`);
const f = new Float32Array(b.buffer, b.byteOffset, b.length / 4);
const n = f.length / 2;
const r = new StreamResampler(+sr, 48000, 2);
const out = fs.openSync(`media/${name}.mine48.f32`, 'w');
const step = 1 << 16;
for (let i = 0; i < n; i += step) {
  const m = Math.min(step, n - i);
  const L = new Float32Array(m), R = new Float32Array(m);
  for (let j = 0; j < m; j++) { L[j] = f[2 * (i + j)]; R[j] = f[2 * (i + j) + 1]; }
  const o = r.push([L, R], i + m >= n);
  const mono = new Float32Array(o[0].length);
  for (let j = 0; j < mono.length; j++) mono[j] = (o[0][j] + o[1][j]) / 2;
  fs.writeSync(out, mono);
}
fs.closeSync(out);
console.log(name, fs.statSync(`media/${name}.mine48.f32`).size / 4);
