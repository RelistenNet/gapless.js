import { describe, it, expect } from 'vitest';
import { StreamResampler } from '../../src/streaming/resampler';

function sine(freq: number, rate: number, n: number, offset = 0): Float32Array {
  return Float32Array.from({ length: n }, (_, i) =>
    Math.sin((2 * Math.PI * freq * (i + offset)) / rate)
  );
}

function snrDb(got: Float32Array, want: Float32Array, from: number, to: number): number {
  let e = 0;
  let s = 0;
  for (let i = from; i < to; i++) {
    e += (got[i] - want[i]) ** 2;
    s += want[i] ** 2;
  }
  return 10 * Math.log10(s / e);
}

function run(r: StreamResampler, x: Float32Array, step: number): Float32Array {
  const parts: Float32Array[] = [];
  for (let o = 0; o < x.length; o += step) {
    parts.push(r.push([x.subarray(o, o + step)], o + step >= x.length)[0]);
  }
  const out = new Float32Array(parts.reduce((a, p) => a + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

describe('StreamResampler', () => {
  it.each([
    [44100, 48000],
    [48000, 44100],
    [22050, 48000],
    [32000, 44100],
  ])('converts %i → %i accurately (sines through the passband)', (inRate, outRate) => {
    for (const f of [440, 3000, 0.4 * Math.min(inRate, outRate)]) {
      const x = sine(f, inRate, inRate / 2);
      const y = new StreamResampler(inRate, outRate, 1).push([x], true)[0];
      expect(y.length).toBe(StreamResampler.outputLength(x.length, inRate, outRate));
      const want = sine(f, outRate, y.length);
      expect(snrDb(y, want, 200, y.length - 200)).toBeGreaterThan(80);
    }
  });

  it('gives the same output however the input is chunked (no seams)', () => {
    const x = Float32Array.from(
      { length: 30000 },
      (_, i) => Math.sin(i * 0.37) * 0.5 + Math.sin(i * 0.011)
    );
    const whole = run(new StreamResampler(44100, 48000, 1), x, x.length);
    for (const step of [1, 7, 576, 1152, 4097]) {
      const chunked = run(new StreamResampler(44100, 48000, 1), x, step);
      expect(chunked.length).toBe(whole.length);
      let maxd = 0;
      for (let i = 0; i < whole.length; i++) maxd = Math.max(maxd, Math.abs(chunked[i] - whole[i]));
      expect(maxd).toBeLessThan(1e-6);
    }
  });

  it('keeps time: output sample n is input time n * inRate / outRate', () => {
    // An impulse at input 4410 (0.1 s) peaks at output 4800.
    const x = new Float32Array(10000);
    x[4410] = 1;
    const y = new StreamResampler(44100, 48000, 1).push([x], true)[0];
    let best = 0;
    for (let i = 1; i < y.length; i++) if (y[i] > y[best]) best = i;
    expect(best).toBe(4800);
  });

  it('passes through at equal rates and handles several channels', () => {
    const a = Float32Array.of(1, 2, 3);
    const b = Float32Array.of(4, 5, 6);
    const [l, r] = new StreamResampler(48000, 48000, 2).push([a, b]);
    expect(Array.from(l)).toEqual([1, 2, 3]);
    expect(Array.from(r)).toEqual([4, 5, 6]);
    const st = new StreamResampler(44100, 48000, 2).push([a, b], true);
    expect(st).toHaveLength(2);
    expect(st[0].length).toBe(StreamResampler.outputLength(3, 44100, 48000));
  });
});
