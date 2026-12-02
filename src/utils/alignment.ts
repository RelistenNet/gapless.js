// ---------------------------------------------------------------------------
// Find where a short capture of the HTML5 element's output sits in the
// decoded buffer, by normalized cross-correlation.
//
// Used at the mid-song HTML5 → Web Audio crossover: audio.currentTime is not
// a reliable position for the buffer. Measured (see Track's crossover):
//   - Safari: currentTime lags the element's audio in the graph by 15–25 ms,
//     on every file, so a source started there repeats that much.
//   - Chrome and Safari, after a seek in a VBR MP3 (archive.org derivatives
//     are VBR LAME): the element lands where the Xing TOC estimate puts it,
//     and currentTime reports the requested time: off by up to 2.4 s.
// So we look for the element's actual audio in the buffer instead.
//
// Cost: the search runs on ~6 kHz decimated audio via FFT, then refines at
// full rate over ±1.5 ms. Measured in Chrome and Safari: 3–5 ms for the
// narrow search, 20–30 ms for a wide one (after a seek), once per track.
// ---------------------------------------------------------------------------

/** Target rate (Hz) for the coarse search. Keeps energy below ~3 kHz, plenty for music. */
const COARSE_RATE = 6000;
/** Below this RMS (≈ −60 dBFS) the capture is treated as silence: nothing to match. */
const MIN_RMS = 1e-3;
/** The best match must correlate at least this well (1 = identical waveform). */
const MIN_PEAK = 0.9;
/**
 * The best peak must beat every other one (further than SECOND_PEAK_GAP_SEC
 * away) by this factor, or the match is ambiguous (repetitive material).
 */
const MAX_SECOND_RATIO = 0.9;
const SECOND_PEAK_GAP_SEC = 0.005;
/**
 * How far (s) around the coarse peak the full-rate search looks. The coarse
 * peak of box-decimated audio can sit a few coarse steps off the true one
 * (measured: up to 0.6 ms on bass-heavy material).
 */
const FINE_RADIUS_SEC = 0.0015;
/**
 * The newest this-many seconds of the capture must match on their own, at the
 * matched position. The position is taken from the capture's end, so a
 * dropout near the end (the element stalled), which the whole-capture peak
 * barely notices, would otherwise shift it.
 */
const TAIL_SEC = 0.05;

export interface AlignmentResult {
  /** Buffer sample index of the capture's first sample. */
  index: number;
  /** Full-rate normalized correlation at the match (≤ 1). */
  peak: number;
  /** Best coarse correlation away from the match, relative to the coarse peak (0..1+). */
  secondRatio: number;
}

export type AlignmentFailure = 'silent' | 'weak' | 'ambiguous' | 'out-of-range';

/**
 * Find `capture` (mono, buffer sample rate) in `buffer` near `guess` (the
 * buffer index its first sample is expected at), searching ±`radius`
 * samples. Returns the match, or why there isn't a trustworthy one.
 */
export function findAlignment(
  capture: Float32Array,
  buffer: AudioBuffer,
  guess: number,
  radius: number
): AlignmentResult | AlignmentFailure {
  const n = capture.length;
  if (n === 0) return 'silent';
  let energy = 0;
  for (let i = 0; i < n; i++) energy += capture[i] * capture[i];
  if (Math.sqrt(energy / n) < MIN_RMS) return 'silent';

  const sr = buffer.sampleRate;
  const factor = Math.max(1, Math.round(sr / COARSE_RATE));
  // The part of the buffer any lag in range can touch, with margin for the
  // fine search.
  const fine = Math.max(2 * factor, Math.round(FINE_RADIUS_SEC * sr));
  const lo = Math.max(0, Math.floor(guess - radius) - fine);
  const hi = Math.min(buffer.length, Math.ceil(guess + radius) + n + fine);
  if (hi - lo < n) return 'out-of-range';
  const segment = monoSlice(buffer, lo, hi);

  // ---- coarse: decimated NCC over every lag, by FFT
  const cx = decimate(capture, factor);
  const cy = decimate(segment, factor);
  const scores = normalizedCorrelation(cx, cy);
  if (scores.length === 0) return 'out-of-range';
  let best = 0;
  for (let i = 1; i < scores.length; i++) if (scores[i] > scores[best]) best = i;
  const gap = Math.max(1, Math.round((SECOND_PEAK_GAP_SEC * sr) / factor));
  let second = 0;
  for (let i = 0; i < scores.length; i++) {
    if (Math.abs(i - best) > gap && scores[i] > second) second = scores[i];
  }
  const secondRatio = scores[best] > 0 ? second / scores[best] : 1;

  // ---- fine: full-rate NCC around the coarse lag
  const coarse = best * factor;
  let fineBest = -1;
  let finePeak = -Infinity;
  for (let lag = coarse - fine; lag <= coarse + fine; lag++) {
    if (lag < 0 || lag + n > segment.length) continue;
    const s = ncc(capture, energy, segment, lag);
    if (s > finePeak) {
      finePeak = s;
      fineBest = lag;
    }
  }
  if (fineBest < 0) return 'out-of-range';
  if (finePeak < MIN_PEAK) return 'weak';
  if (secondRatio > MAX_SECOND_RATIO) return 'ambiguous';
  const tailLength = Math.min(n, Math.round(TAIL_SEC * sr));
  const tail = capture.subarray(n - tailLength);
  let tailEnergy = 0;
  for (let i = 0; i < tailLength; i++) tailEnergy += tail[i] * tail[i];
  if (Math.sqrt(tailEnergy / tailLength) < MIN_RMS) return 'silent';
  if (ncc(tail, tailEnergy, segment, fineBest + n - tailLength) < MIN_PEAK) return 'weak';
  const index = lo + fineBest;
  if (Math.abs(index - guess) > radius) return 'out-of-range';
  return { index, peak: finePeak, secondRatio };
}

/** Mono mix (channel average) of buffer[start, end). */
function monoSlice(buffer: AudioBuffer, start: number, end: number): Float32Array {
  const out = new Float32Array(end - start);
  const channels = buffer.numberOfChannels;
  for (let c = 0; c < channels; c++) {
    const data = buffer.getChannelData(c);
    for (let i = start; i < end; i++) out[i - start] += data[i] / channels;
  }
  return out;
}

/** Box-filter decimation: the average of each run of `factor` samples. */
function decimate(x: Float32Array, factor: number): Float64Array {
  const out = new Float64Array(Math.floor(x.length / factor));
  for (let i = 0; i < out.length; i++) {
    let s = 0;
    for (let k = 0; k < factor; k++) s += x[i * factor + k];
    out[i] = s / factor;
  }
  return out;
}

/** NCC of x (with energy ex) against y at one lag. */
function ncc(x: Float32Array, ex: number, y: Float32Array, lag: number): number {
  let dot = 0;
  let ey = 0;
  for (let i = 0; i < x.length; i++) {
    const v = y[lag + i];
    dot += x[i] * v;
    ey += v * v;
  }
  return ex > 0 && ey > 0 ? dot / Math.sqrt(ex * ey) : 0;
}

/**
 * Normalized cross-correlation of x against y at every lag where x fits
 * inside y: scores[L] = Σ x[i]·y[L+i] / √(Σx² · Σ y[L..L+n)²).
 */
export function normalizedCorrelation(x: Float64Array, y: Float64Array): Float64Array {
  const n = x.length;
  const lags = y.length - n + 1;
  if (n === 0 || lags <= 0) return new Float64Array(0);
  let size = 1;
  while (size < y.length) size <<= 1;
  // Circular correlation of zero-padded x against y is exact for these lags
  // (L + i < y.length ≤ size, so nothing wraps).
  const xr = new Float64Array(size);
  const xi = new Float64Array(size);
  const yr = new Float64Array(size);
  const yi = new Float64Array(size);
  xr.set(x);
  yr.set(y);
  fft(xr, xi, false);
  fft(yr, yi, false);
  // conj(X)·Y
  for (let k = 0; k < size; k++) {
    const re = xr[k] * yr[k] + xi[k] * yi[k];
    const im = xr[k] * yi[k] - xi[k] * yr[k];
    yr[k] = re;
    yi[k] = im;
  }
  fft(yr, yi, true);

  let ex = 0;
  for (let i = 0; i < n; i++) ex += x[i] * x[i];
  // Running energy of each y window.
  let ey = 0;
  for (let i = 0; i < n; i++) ey += y[i] * y[i];
  const out = new Float64Array(lags);
  for (let L = 0; L < lags; L++) {
    if (L > 0) ey += y[L + n - 1] * y[L + n - 1] - y[L - 1] * y[L - 1];
    const denom = Math.sqrt(ex * Math.max(ey, 0));
    out[L] = denom > 1e-12 ? yr[L] / size / denom : 0;
  }
  return out;
}

/** In-place iterative radix-2 complex FFT. `re.length` must be a power of two. */
function fft(re: Float64Array, im: Float64Array, inverse: boolean): void {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      let t = re[i];
      re[i] = re[j];
      re[j] = t;
      t = im[i];
      im[i] = im[j];
      im[j] = t;
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = ((inverse ? 2 : -2) * Math.PI) / len;
    const wr = Math.cos(ang);
    const wi = Math.sin(ang);
    const half = len >> 1;
    for (let i = 0; i < n; i += len) {
      let cr = 1;
      let ci = 0;
      for (let k = 0; k < half; k++) {
        const a = i + k;
        const b = a + half;
        const tr = re[b] * cr - im[b] * ci;
        const ti = re[b] * ci + im[b] * cr;
        re[b] = re[a] - tr;
        im[b] = im[a] - ti;
        re[a] += tr;
        im[a] += ti;
        const nr = cr * wr - ci * wi;
        ci = cr * wi + ci * wr;
        cr = nr;
      }
    }
  }
}
