// ---------------------------------------------------------------------------
// Frame clock: which AudioContext frame an AnalyserNode read is from.
//
// The crossover reads the element's output off an AnalyserNode and needs the
// context frame of its newest sample. ctx.currentTime is that frame most of
// the time, but the browser updates it at a different moment from the
// analyser's buffer, so a read now and then lands between the two and is one
// render quantum (128 frames) off. Measured, on reads at arbitrary moments:
// WebKit 4 in 300, Chrome rarer but frequent just after the clock ticks.
//
// So a second, silent analyser watches a looping ramp whose value counts
// frames since a known start: its newest sample gives that sample's frame
// directly. It can tear against the element analyser too (Chrome, just after
// a tick), but never on the same read as currentTime: a read is accepted only
// when both agree. Measured: 500 of 500 reads exact in Chrome and WebKit, at
// most one retry.
// ---------------------------------------------------------------------------

/** Ramp length (frames): the loop count is resolved from currentTime, so it must dwarf any tear. */
const RAMP_FRAMES = 32768;

interface Clock {
  analyser: AnalyserNode;
  /** Context time the ramp's sample 0 plays at (fractional frames are fine: a ramp stays linear). */
  startAt: number;
  scratch: Float32Array<ArrayBuffer>;
}

const clocks = new WeakMap<BaseAudioContext, Clock>();

/** Start the context's frame clock if it isn't running (one per context, kept for its life). */
export function startFrameClock(ctx: AudioContext): void {
  if (clocks.has(ctx)) return;
  try {
    const ramp = ctx.createBuffer(1, RAMP_FRAMES, ctx.sampleRate);
    const data = ramp.getChannelData(0);
    for (let i = 0; i < RAMP_FRAMES; i++) data[i] = i;
    const source = ctx.createBufferSource();
    source.buffer = ramp;
    source.loop = true;
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 32;
    source.connect(analyser);
    const startAt = ctx.currentTime + 0.05;
    source.start(startAt);
    clocks.set(ctx, { analyser, startAt, scratch: new Float32Array(analyser.fftSize) });
  } catch {
    /* no clock: reads go unchecked (see readFrameClock) */
  }
}

/**
 * The context frame of the clock analyser's newest sample, or null before the
 * clock runs (or without one).
 */
export function readFrameClock(ctx: AudioContext): number | null {
  const clock = clocks.get(ctx);
  if (!clock) return null;
  const sr = ctx.sampleRate;
  if (ctx.currentTime < clock.startAt + clock.scratch.length / sr) return null;
  clock.analyser.getFloatTimeDomainData(clock.scratch);
  const n = clock.scratch.length;
  // Newest sample's ramp value; across the loop's wrap, the one before it + 1.
  let v = clock.scratch[n - 1];
  if (!(v >= 1)) v = clock.scratch[n - 2] + 1;
  const sinceStart = ctx.currentTime * sr - clock.startAt * sr;
  const loops = Math.round((sinceStart - v) / RAMP_FRAMES);
  return Math.round(clock.startAt * sr + loops * RAMP_FRAMES + v);
}

/**
 * Read `analyser` into `out` and return the context time just after its
 * newest sample (the time its audio reached, as ctx.currentTime would say
 * when right), or null if no read could be confirmed. Retries a torn read a
 * few times, ~2 ms apart.
 */
export function readAnalyserAt(
  ctx: AudioContext,
  analyser: AnalyserNode,
  out: Float32Array<ArrayBuffer>
): { at: number; confirmed: boolean } | null {
  const sr = ctx.sampleRate;
  for (let attempt = 0; attempt < 5; attempt++) {
    const before = readFrameClock(ctx);
    const at = ctx.currentTime;
    analyser.getFloatTimeDomainData(out);
    const after = readFrameClock(ctx);
    if (before === null) return { at, confirmed: false }; // no clock: as before, unchecked
    if (before === after && before === Math.round(at * sr) - 1) return { at, confirmed: true };
    const t0 = performance.now();
    while (performance.now() - t0 < 2) {
      /* let the render move on */
    }
  }
  return null;
}
