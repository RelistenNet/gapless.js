// ---------------------------------------------------------------------------
// Streaming sample-rate converter (windowed-sinc, polyphase, rational ratio).
//
// Decoders give us PCM at the file's rate; the AudioContext usually runs at
// another (44.1 kHz files on 48 kHz hardware). If each chunk's AudioBuffer
// were left at the file rate, every AudioBufferSourceNode would resample its
// chunk on its own (linear interpolation in Chrome) with nothing on the far
// side of either edge: every seam would be a small discontinuity. Converting
// here, with state carried across chunks, makes chunk boundaries invisible
// and lets every chunk start on a whole context frame.
// ---------------------------------------------------------------------------

function gcd(a: number, b: number): number {
  while (b) [a, b] = [b, a % b];
  return a;
}

function besselI0(x: number): number {
  let sum = 1;
  let term = 1;
  for (let k = 1; k < 50; k++) {
    term *= (x / (2 * k)) ** 2;
    sum += term;
    if (term < 1e-12 * sum) break;
  }
  return sum;
}

/** Half-width of the kernel, in input samples (taps = 2 * HALF). */
export const RESAMPLER_HALF = 32;
const HALF = RESAMPLER_HALF;
const KAISER_BETA = 8.6;

/**
 * Converts `inRate` → `outRate`, statefully: output sample n is exactly
 * input time n * inRate / outRate, regardless of how input is chunked. The
 * stream is taken to be silent before its first sample.
 */
export class StreamResampler {
  readonly inRate: number;
  readonly outRate: number;
  readonly channels: number;
  /** Output sample n sits at input time n * M / L. */
  private readonly L: number;
  private readonly M: number;
  private readonly kernel: Float32Array | null;
  /** Input history: [HALF zeros of pre-roll ... input so far not yet consumed]. */
  private hist: Float32Array[];
  /** Absolute input index of hist[c][0]. */
  private histBase: number;
  private histLen: number;
  /** Next output sample to produce. */
  private n = 0;
  /** Total input samples pushed. */
  private inTotal = 0;

  constructor(inRate: number, outRate: number, channels: number) {
    this.inRate = inRate;
    this.outRate = outRate;
    this.channels = channels;
    const g = gcd(inRate, outRate);
    this.L = outRate / g;
    this.M = inRate / g;
    this.hist = Array.from({ length: channels }, () => new Float32Array(4096));
    this.histBase = -HALF;
    this.histLen = HALF; // HALF zeros before the first sample
    if (inRate === outRate) {
      this.kernel = null;
      return;
    }
    // One kernel row of 2*HALF taps per phase. Cutoff below the lower Nyquist.
    const cutoff = (0.97 * Math.min(1, outRate / inRate)) / 2; // cycles per input sample
    const L = this.L;
    const k = new Float32Array(L * 2 * HALF);
    const i0b = besselI0(KAISER_BETA);
    for (let ph = 0; ph < L; ph++) {
      const frac = ph / L; // output sits frac input samples after the tap at offset 0
      let sum = 0;
      for (let j = 0; j < 2 * HALF; j++) {
        // tap j is input index i0 - HALF + 1 + j, at distance d from the output
        const d = j - HALF + 1 - frac;
        const x = 2 * cutoff * d;
        const sinc = x === 0 ? 1 : Math.sin(Math.PI * x) / (Math.PI * x);
        const w = d / HALF;
        const win = Math.abs(w) >= 1 ? 0 : besselI0(KAISER_BETA * Math.sqrt(1 - w * w)) / i0b;
        const v = 2 * cutoff * sinc * win;
        k[ph * 2 * HALF + j] = v;
        sum += v;
      }
      // Normalize each phase to unity DC gain (no ripple from phase to phase).
      for (let j = 0; j < 2 * HALF; j++) k[ph * 2 * HALF + j] /= sum;
    }
    this.kernel = k;
  }

  /** Output samples that `inSamples` input samples will eventually produce. */
  static outputLength(inSamples: number, inRate: number, outRate: number): number {
    return Math.ceil((inSamples * outRate) / inRate);
  }

  /**
   * Push planar input; returns whatever output is now computable (output
   * near the end waits for HALF samples of look-ahead). `final` flushes,
   * treating the stream as silent after its end.
   */
  push(input: Float32Array[], final = false): Float32Array[] {
    const len = input[0]?.length ?? 0;
    if (!this.kernel) {
      this.inTotal += len;
      this.n += len;
      return input.map((c) => c.slice());
    }
    this.append(input, len);
    this.inTotal += len;
    if (final) {
      const pad = Array.from({ length: this.channels }, () => new Float32Array(HALF));
      this.append(pad, HALF);
    }
    const L = this.L;
    const M = this.M;
    const lastOut = final
      ? StreamResampler.outputLength(this.inTotal, this.inRate, this.outRate)
      : Infinity;
    // Output n needs input up to floor(n*M/L) + HALF.
    const haveUpTo = this.histBase + this.histLen - 1; // last input index held
    // floor(n*M/L) <= haveUpTo - HALF  ⟺  n < ceil((haveUpTo - HALF + 1) * L / M)
    const nEnd = Math.min(Math.ceil(((haveUpTo - HALF + 1) * L) / M), lastOut);
    const count = Math.max(0, nEnd - this.n);
    const out = Array.from({ length: this.channels }, () => new Float32Array(count));
    const k = this.kernel;
    const T = 2 * HALF;
    for (let o = 0; o < count; o++) {
      const n = this.n + o;
      const num = n * M;
      const i0 = Math.floor(num / L);
      const ph = num - i0 * L;
      const kb = ph * T;
      const start = i0 - HALF + 1 - this.histBase;
      for (let c = 0; c < this.channels; c++) {
        const h = this.hist[c];
        let acc = 0;
        for (let j = 0; j < T; j++) acc += h[start + j] * k[kb + j];
        out[c][o] = acc;
      }
    }
    this.n += count;
    // Drop history no future output needs.
    const need = Math.floor((this.n * M) / L) - HALF + 1;
    const drop = Math.max(0, Math.min(need - this.histBase, this.histLen));
    if (drop > 0) {
      for (const h of this.hist) h.copyWithin(0, drop, this.histLen);
      this.histBase += drop;
      this.histLen -= drop;
    }
    return out;
  }

  private append(input: Float32Array[], len: number): void {
    if (this.histLen + len > this.hist[0].length) {
      let cap = this.hist[0].length;
      while (cap < this.histLen + len) cap *= 2;
      this.hist = this.hist.map((h) => {
        const n = new Float32Array(cap);
        n.set(h.subarray(0, this.histLen));
        return n;
      });
    }
    for (let c = 0; c < this.channels; c++) {
      this.hist[c].set(input[Math.min(c, input.length - 1)].subarray(0, len), this.histLen);
    }
    this.histLen += len;
  }
}
