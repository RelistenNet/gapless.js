import { describe, it, expect } from 'vitest';
import { findAlignment, normalizedCorrelation } from '../../src/utils/alignment';
import { MockAudioBuffer } from '../setup';

const SR = 44100;

/** Deterministic white noise in [-0.5, 0.5): no two stretches of it correlate. */
function noise(length: number, seed = 1): Float32Array {
  let s = seed;
  const out = new Float32Array(length);
  for (let i = 0; i < length; i++) {
    s = (s * 16807) % 2147483647;
    out[i] = s / 2147483647 - 0.5;
  }
  return out;
}

const bufferOf = (data: Float32Array) => MockAudioBuffer.from(data, SR) as unknown as AudioBuffer;
const T = Math.round(0.4 * SR);

describe('normalizedCorrelation', () => {
  it('matches a direct computation at every lag', () => {
    const y = Float64Array.from(noise(300, 3));
    const x = y.slice(40, 90).map((v, i) => v + 0.1 * Math.sin(i));
    const got = normalizedCorrelation(x, y);
    expect(got.length).toBe(y.length - x.length + 1);
    let ex = 0;
    for (const v of x) ex += v * v;
    for (const lag of [0, 1, 40, 123, got.length - 1]) {
      let dot = 0;
      let ey = 0;
      for (let i = 0; i < x.length; i++) {
        dot += x[i] * y[lag + i];
        ey += y[lag + i] ** 2;
      }
      expect(got[lag]).toBeCloseTo(dot / Math.sqrt(ex * ey), 6);
    }
  });

  it('is empty when the template is longer than the signal', () => {
    expect(normalizedCorrelation(new Float64Array(10), new Float64Array(5)).length).toBe(0);
  });
});

describe('findAlignment', () => {
  const data = noise(SR * 20);
  const buffer = bufferOf(data);

  it('finds the capture to the sample when the guess is off', () => {
    const at = 5 * SR + 123;
    const capture = data.slice(at, at + T);
    for (const off of [0, 0.02 * SR, -0.2 * SR]) {
      const r = findAlignment(capture, buffer, at + off, 0.25 * SR);
      expect(r).toMatchObject({ index: at });
      if (typeof r !== 'string') expect(r.peak).toBeGreaterThan(0.99);
    }
  });

  it('tolerates noise and a gain change (the element is not bit-identical)', () => {
    const at = 8 * SR;
    const n = noise(T, 99);
    const capture = data.slice(at, at + T).map((v, i) => 0.3 * v + 0.01 * n[i]);
    expect(findAlignment(capture, buffer, at + 500, 0.25 * SR)).toMatchObject({ index: at });
  });

  it('finds a capture far off with a wide search, but not with a narrow one', () => {
    const at = 10 * SR;
    const capture = data.slice(at, at + T);
    const guess = at - 0.9 * SR;
    expect(findAlignment(capture, buffer, guess, 0.25 * SR)).not.toHaveProperty('index');
    expect(findAlignment(capture, buffer, guess, 2 * SR)).toMatchObject({ index: at });
  });

  it('rejects a capture whose newest samples do not match there (a dropout)', () => {
    const at = 6 * SR;
    const capture = data.slice(at, at + T);
    // The element stalled for 20 ms and resumed: the end is 20 ms later audio.
    const gap = Math.round(0.02 * SR);
    const tailLen = Math.round(0.03 * SR);
    capture.set(data.subarray(at + T - tailLen + gap, at + T + gap), T - tailLen);
    expect(findAlignment(capture, buffer, at, 0.25 * SR)).toBe('weak');
  });

  it('reports silence', () => {
    expect(findAlignment(new Float32Array(T), buffer, 5 * SR, 0.25 * SR)).toBe('silent');
  });

  it('rejects audio that is not in the buffer', () => {
    const other = noise(T, 12345);
    expect(findAlignment(other, buffer, 5 * SR, 0.25 * SR)).toBe('weak');
  });

  it('rejects an ambiguous match on repeating material', () => {
    // A 100 ms loop: every period matches equally well.
    const loop = noise(Math.round(0.1 * SR), 5);
    const looped = new Float32Array(SR * 5).map((_, i) => loop[i % loop.length]);
    const r = findAlignment(
      looped.slice(2 * SR, 2 * SR + T),
      bufferOf(looped),
      2 * SR + 0.01 * SR,
      0.25 * SR
    );
    expect(r).toBe('ambiguous');
  });

  it('handles a guess near either end of the buffer', () => {
    const capture = data.slice(0, T);
    expect(findAlignment(capture, buffer, 0.1 * SR, 0.25 * SR)).toMatchObject({ index: 0 });
    const end = data.length - T;
    expect(findAlignment(data.slice(end), buffer, end, 0.25 * SR)).toMatchObject({ index: end });
  });
});
