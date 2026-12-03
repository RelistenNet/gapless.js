import { describe, it, expect } from 'vitest';
import { readAnalyserAt, readFrameClock, startFrameClock } from '../../src/utils/frameClock';

const SR = 48000;
const RAMP = 32768;

/**
 * A fake context: the frame clock's ramp and the analyser under test are
 * driven from `frame` (the context frame one past the newest rendered
 * sample). `tear` lets a test make one read of either analyser stale.
 */
function fakeContext() {
  const state = {
    frame: 10 * SR,
    /** What ctx.currentTime says, in frames (defaults to `frame`). */
    currentFrame: null as number | null,
    rampStartFrame: 0,
    /** Per read, how many frames behind `frame` the clock analyser's data is. */
    clockLag: [] as number[],
    /** Per read, how many frames behind `frame` the analyser under test is. */
    tapLag: [] as number[],
  };
  const clockAnalyser = {
    fftSize: 32,
    getFloatTimeDomainData(out: Float32Array) {
      const lag = state.clockLag.shift() ?? 0;
      const newest = state.frame - 1 - lag;
      for (let i = 0; i < out.length; i++) {
        const f = newest - (out.length - 1 - i);
        out[i] = (((f - state.rampStartFrame) % RAMP) + RAMP) % RAMP;
      }
    },
  };
  const tap = {
    fftSize: 8,
    newest: -1,
    getFloatTimeDomainData(out: Float32Array) {
      const lag = state.tapLag.shift() ?? 0;
      tap.newest = state.frame - 1 - lag;
      out.fill(tap.newest);
    },
  };
  const ctx = {
    sampleRate: SR,
    get currentTime() {
      return (state.currentFrame ?? state.frame) / SR;
    },
    createBuffer: (_c: number, length: number) => {
      const data = new Float32Array(length);
      return { getChannelData: () => data };
    },
    createBufferSource: () => ({
      buffer: null,
      loop: false,
      connect: () => {},
      start(when: number) {
        state.rampStartFrame = Math.round(when * SR);
      },
    }),
    createAnalyser: () => clockAnalyser,
  };
  return {
    ctx: ctx as unknown as AudioContext,
    state,
    tap: tap as unknown as AnalyserNode & { newest: number },
  };
}

describe('frame clock', () => {
  it('reads nothing before it is started, or before its ramp plays', () => {
    const { ctx, state } = fakeContext();
    expect(readFrameClock(ctx)).toBeNull();
    startFrameClock(ctx);
    expect(readFrameClock(ctx)).toBeNull(); // starts 50 ms from now
    state.frame += 0.1 * SR;
    expect(readFrameClock(ctx)).toBe(state.frame - 1);
  });

  it('counts frames across many loops of its ramp, and across the wrap', () => {
    const { ctx, state } = fakeContext();
    startFrameClock(ctx);
    for (const ahead of [
      0.2 * SR,
      5 * RAMP + 3,
      7 * RAMP - state.frame + state.rampStartFrame + 2,
    ]) {
      state.frame = state.rampStartFrame + Math.round(ahead);
      expect(readFrameClock(ctx)).toBe(state.frame - 1);
    }
  });
});

describe('readAnalyserAt', () => {
  function started() {
    const f = fakeContext();
    startFrameClock(f.ctx);
    f.state.frame += SR;
    return f;
  }

  it('confirms a read when the frame clock and currentTime agree', () => {
    const { ctx, tap, state } = started();
    const out = new Float32Array(8);
    const r = readAnalyserAt(ctx, tap, out);
    expect(r).toEqual({ at: state.frame / SR, confirmed: true });
    expect(tap.newest).toBe(state.frame - 1);
  });

  it('retries a read where currentTime is a render quantum behind the analysers (WebKit)', () => {
    const { ctx, tap, state } = started();
    // The analysers already hold the newest quantum; currentTime hasn't
    // moved on yet. It has by the second attempt.
    state.currentFrame = state.frame - 128;
    const orig = tap.getFloatTimeDomainData.bind(tap);
    let reads = 0;
    (tap as any).getFloatTimeDomainData = (o: Float32Array<ArrayBuffer>) => {
      orig(o);
      reads++;
      state.currentFrame = null;
    };
    const r = readAnalyserAt(ctx, tap, new Float32Array(8));
    expect(reads).toBe(2);
    expect(r).toEqual({ at: state.frame / SR, confirmed: true });
  });

  it('retries a read where the clock moved during it (a render in between)', () => {
    const { ctx, tap, state } = started();
    // The clock's first read is a quantum stale, its second current: they differ.
    state.clockLag = [128, 0];
    const out = new Float32Array(8);
    const r = readAnalyserAt(ctx, tap, out);
    expect(r).toEqual({ at: state.frame / SR, confirmed: true });
  });

  it('gives up when no read can be confirmed', () => {
    const { ctx, tap, state } = started();
    state.currentFrame = state.frame - 128; // never agrees
    const out = new Float32Array(8);
    expect(readAnalyserAt(ctx, tap, out)).toBeNull();
  });

  it('reads unchecked without a frame clock', () => {
    const { ctx, tap, state } = fakeContext();
    const out = new Float32Array(8);
    expect(readAnalyserAt(ctx, tap, out)).toEqual({ at: state.frame / SR, confirmed: false });
  });
});
