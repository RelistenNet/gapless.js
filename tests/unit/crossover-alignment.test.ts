// ---------------------------------------------------------------------------
// The HTML5 → Web Audio crossover starts the buffer where the element's audio
// really is (matched from a tap on its output), not at audio.currentTime;
// see Track._measureHtml5Position. Replaces the old "alignment shift
// disabled" test: these cover the measured path and every fallback to
// currentTime.
// ---------------------------------------------------------------------------

import { describe, it, expect, vi } from 'vitest';
import { Track } from '../../src/Track';
import type { TrackQueueRef } from '../../src/Track';
import { _resetAudioContext } from '../../src/utils/audioContext';
import { readAnalyserAt } from '../../src/utils/frameClock';
// Pass-through, so a test can make one read unconfirmable or move its time.
vi.mock('../../src/utils/frameClock', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/utils/frameClock')>();
  return { ...real, readAnalyserAt: vi.fn(real.readAnalyserAt) };
});

import {
  advanceTime,
  MockAudioBuffer,
  type MockAnalyserNode,
  type MockAudioBufferSourceNode,
  type MockAudioElement,
  type MockGainNode,
} from '../setup';

const SR = 44100;
/** The mock context's start lead: max(0.02, 2 × baseLatency + 0.01) with baseLatency 0. */
const LEAD = 0.02;
/**
 * Context time of the crossover (unless a test seeks): the element has
 * played this long since the tap was connected, so its history is fresh.
 */
const T0 = 1;

function noise(length: number, seed = 1): Float32Array {
  let s = seed;
  const out = new Float32Array(length);
  for (let i = 0; i < length; i++) {
    s = (s * 16807) % 2147483647;
    out[i] = s / 2147483647 - 0.5;
  }
  return out;
}

const FILE = noise(SR * 60);

interface Setup {
  /** What audio.currentTime reports (file seconds). */
  reported: number;
  /** Where the element's audio really is (file seconds): the tap's newest sample. */
  actual: number;
  /** The tap hears this instead of the file (default: the file up to `actual`). */
  tapSamples?: Float32Array;
  /** The buffer holds this instead of FILE. */
  bufferData?: Float32Array;
  seeked?: boolean;
  /** Seconds between that seek completing and the crossover (default 1). */
  sinceSeek?: number;
  /** The element resumed after a stall this many seconds before the crossover. */
  resumedAgo?: number;
  /** The element seeked, but to the very start of the file (an exact seek). */
  seekedToStart?: boolean;
  rate?: number;
  start?: number;
  end?: number;
  pauseFirst?: boolean;
  /** Let the HTML5 clip-end check arm its mute (from currentTime) before the crossover. */
  armClipEndMute?: boolean;
  /** Seconds that pass (context clock and element) while the tap is read and matched. */
  searchTakes?: number;
  /** The element's readyState at the crossover (default 4, playing smoothly). */
  readyState?: number;
  seekTarget?: number;
  /**
   * The first play of a session: no AudioContext yet, so play() creates it
   * (after the element has started).
   */
  contextCreatedByPlay?: boolean;
}

function crossover(opts: Setup) {
  const debug: string[] = [];
  const queue: TrackQueueRef = {
    onTrackEnded: vi.fn(),
    onTrackBufferReady: vi.fn(),
    onPreloadReady: vi.fn(),
    onProgress: vi.fn(),
    onError: vi.fn(),
    onPlayBlocked: vi.fn(),
    onDebug: (m: string) => debug.push(m),
    volume: 1,
    playbackMethod: 'HYBRID',
    playbackRate: opts.rate ?? 1,
    currentKey: null,
    indexOf: () => 0,
  };
  const t = new Track({ trackUrl: 'a.mp3', queue, start: opts.start, end: opts.end });
  const audio = t.audio as unknown as MockAudioElement;
  audio.duration = 60;
  if (opts.contextCreatedByPlay) {
    const ctx = (globalThis as any)._mockAudioContext;
    _resetAudioContext();
    vi.stubGlobal(
      'AudioContext',
      vi.fn(function () {
        return ctx;
      })
    );
  }
  t.play();
  advanceTime(T0);
  audio.readyState = opts.readyState ?? 4; // HAVE_ENOUGH_DATA: playing smoothly
  const tap = (t as any)._tapNode as MockAnalyserNode;
  expect(tap).toBeTruthy();
  if (opts.seekedToStart) (audio as any)._dispatchListeners('seeking');
  audio.currentTime = opts.reported;
  if (opts.seeked) {
    (audio as any)._dispatchListeners('seeking');
    (audio as any)._dispatchListeners('seeked');
    advanceTime(opts.sinceSeek ?? 1);
  }
  if (opts.resumedAgo !== undefined) {
    (audio as any)._dispatchListeners('playing');
    advanceTime(opts.resumedAgo);
  }
  tap.samples = opts.tapSamples ?? FILE.subarray(0, Math.round(opts.actual * SR));
  if (opts.armClipEndMute) (t as any)._checkHtml5ClipEnd();
  if (opts.searchTakes) {
    const read = tap.getFloatTimeDomainData.getMockImplementation()!;
    tap.getFloatTimeDomainData.mockImplementation((out: Float32Array) => {
      read(out);
      advanceTime(opts.searchTakes!);
      audio.currentTime += opts.searchTakes!;
    });
  }
  if (opts.seekTarget !== undefined) t.seek(opts.seekTarget);
  if (opts.pauseFirst) t.pause();

  t.audioBuffer = MockAudioBuffer.from(opts.bufferData ?? FILE, SR) as unknown as AudioBuffer;
  (t as any)._actor.send({ type: 'BUFFER_READY' });

  const create = (t as any).ctx.createBufferSource as ReturnType<typeof vi.fn>;
  const started = create.mock.results
    .map((r) => r.value as MockAudioBufferSourceNode)
    .filter((s) => s.start.mock.calls.length > 0);
  const start = started.at(-1)?.start.mock.calls[0] as [number, number] | undefined;
  return { t, tap, debug, audio, start };
}

describe('crossover alignment: measured', () => {
  it('starts the source where the element really is, not at currentTime (Safari: ~20 ms behind)', () => {
    const { t, start, debug } = crossover({ reported: 10, actual: 9.978 });
    expect(t.playbackType).toBe('WEBAUDIO');
    const [when, offset] = start!;
    expect(when).toBeCloseTo(T0 + LEAD, 9);
    // The element reaches actual + LEAD by `when`.
    expect(Math.abs(offset - (9.978 + LEAD))).toBeLessThan(2 / SR);
    const line = debug.find((m) => m.startsWith('crossover align'))!;
    expect(line).toContain('currentTime=10.0000');
    expect(line).toContain('measured=9.9780');
    expect(line).toContain('diff=-22.0ms');
    expect(debug.some((m) => m.includes('aligned=measured'))).toBe(true);
    // Track time follows the measured position.
    expect(t.currentTime).toBeCloseTo(9.978, 3);
  });

  it('agrees with currentTime when they match (Chrome from the start)', () => {
    const { start } = crossover({ reported: 12.5, actual: 12.5 });
    expect(Math.abs(start![1] - (12.5 + LEAD))).toBeLessThan(2 / SR);
  });

  it('after a seek, finds the element up to seconds from where currentTime says', () => {
    const { start, debug } = crossover({ reported: 30, actual: 30.7, seeked: true });
    expect(Math.abs(start![1] - (30.7 + LEAD))).toBeLessThan(2 / SR);
    expect(debug.find((m) => m.startsWith('crossover align'))).toContain('search=±2.00s');
  });

  it('uses clip-relative time and mutes the element where its audio reaches clipEnd', () => {
    // currentTime says 10 ms before clipEnd; the audio is really 30 ms before it.
    const { t, start } = crossover({ reported: 19.99, actual: 19.97, start: 5, end: 20 });
    expect(Math.abs(start![1] - (19.97 + LEAD))).toBeLessThan(2 / SR); // file time
    expect(t.currentTime).toBeCloseTo(14.97, 3);
    const gain = ((t as any)._html5GainNode as MockGainNode).gain;
    const ramp = gain.linearRampToValueAtTime.mock.calls.at(-1) as [number, number];
    expect(ramp[0]).toBe(0);
    expect(ramp[1]).toBeCloseTo(T0 + 0.03, 4); // not T0 + 0.01, where currentTime would put it
  });

  it('drops a clip-end mute armed from currentTime before re-aiming it at the measured end', () => {
    // currentTime says the clip ends in 10 ms, so the clip-end check armed a
    // mute there; the audio really ends in 30 ms. The old mute must not
    // survive: it would silence the element 10 ms into the start lead.
    const { t } = crossover({
      reported: 19.99,
      actual: 19.97,
      start: 5,
      end: 20,
      armClipEndMute: true,
    });
    const gain = ((t as any)._html5GainNode as MockGainNode).gain;
    const armed = gain.setValueAtTime.mock.calls.findIndex(
      ([v, at]) => v === 0 && Math.abs((at as number) - (T0 + 0.01)) < 1e-9
    );
    expect(armed).toBeGreaterThanOrEqual(0);
    const armedOrder = gain.setValueAtTime.mock.invocationCallOrder[armed];
    // Cancelled from now (0), not just from where the crossover ramp starts.
    const cleared = gain.cancelScheduledValues.mock.calls.some(
      ([from], i) =>
        (from as number) <= T0 + 0.01 &&
        gain.cancelScheduledValues.mock.invocationCallOrder[i] > armedOrder
    );
    expect(cleared).toBe(true);
    const ramp = gain.linearRampToValueAtTime.mock.calls.at(-1) as [number, number];
    expect(ramp[1]).toBeCloseTo(T0 + 0.03, 4);
  });

  it('taps the first track of a session, whose play() creates the context', () => {
    const { start, debug } = crossover({ reported: 10, actual: 9.978, contextCreatedByPlay: true });
    expect(debug.some((m) => m.includes('measured=9.9780'))).toBe(true);
    expect(Math.abs(start![1] - (9.978 + LEAD))).toBeLessThan(2 / SR);
  });

  it('carries on from before the clip start when the element landed short of it', () => {
    // A seek to the clip start (30 s) landed at 29.6 s in a VBR file; the
    // element is playing audio from before the clip. Skipping to 30 s would
    // jump; starting where it is plays on seamlessly and the clip catches up.
    const { t, start } = crossover({ reported: 31, actual: 29.6, start: 30, seeked: true });
    expect(Math.abs(start![1] - (29.6 + LEAD))).toBeLessThan(2 / SR); // file time, before 30
    expect(t.currentTime).toBe(0); // reported as the clip start until it gets there
    // It ends 0.4 s later than a start at the clip start would: at
    // when + (30 s of clip + the 0.38 s still before it).
    expect(t.playbackEndContextTime!).toBeCloseTo(start![0] + 30 + 0.38, 3);
  });

  it('tells repeats apart with the whole analyser buffer when 0.4 s is ambiguous', () => {
    // 0.1 s of noise repeats from 9.45 s on: the last 0.4 s before 10 s
    // matches every 0.1 s. The whole buffer (0.74 s) reaches back into
    // unique audio and matches only once.
    const loop = noise(Math.round(0.1 * SR), 9);
    const data = FILE.slice();
    for (let i = Math.round(9.45 * SR); i < Math.round(10.5 * SR); i++) {
      data[i] = loop[i % loop.length];
    }
    const { start, debug } = crossover({
      reported: 10,
      actual: 10,
      bufferData: data,
      tapSamples: data.subarray(0, 10 * SR),
    });
    expect(debug.some((m) => m.includes('measured=10.0000'))).toBe(true);
    expect(Math.abs(start![1] - (10 + LEAD))).toBeLessThan(2 / SR);
  });

  it('starts from the time a confirmed analyser read gives', () => {
    // The read is confirmed for 10 ms ago (as if currentTime had run ahead
    // of the analyser): the element has played 10 ms more by now.
    vi.mocked(readAnalyserAt).mockImplementationOnce((ctx, analyser, out) => {
      analyser.getFloatTimeDomainData(out);
      return { at: ctx.currentTime - 0.01, confirmed: true };
    });
    const { start } = crossover({ reported: 10, actual: 9.978 });
    expect(Math.abs(start![1] - (9.978 + LEAD + 0.01))).toBeLessThan(2 / SR);
  });

  it('lets go of the tap once crossed over', () => {
    const { t } = crossover({ reported: 10, actual: 9.98 });
    expect((t as any)._tapNode).toBeNull();
  });
});

describe('crossover alignment: falls back to currentTime', () => {
  const byCurrentTime = (start: [number, number] | undefined, reported: number) =>
    expect(start![1]).toBeCloseTo(reported + LEAD, 6);

  it('when the tap is silent', () => {
    const { start, debug } = crossover({
      reported: 10,
      actual: 10,
      tapSamples: new Float32Array(0),
    });
    byCurrentTime(start, 10);
    expect(debug.some((m) => m.includes('fallback=silent'))).toBe(true);
    expect(debug.some((m) => m.includes('aligned=currentTime'))).toBe(true);
  });

  it('when the element is far from currentTime without having seeked', () => {
    // Only a seek can put the element that far off; without one a distant
    // match is not searched for (it would more likely be a repeat).
    const { start, debug } = crossover({ reported: 30, actual: 30.7 });
    byCurrentTime(start, 30);
    expect(debug.some((m) => m.includes('fallback=weak'))).toBe(true);
  });

  it('when the element is far off but only ever seeked to the start (an exact seek)', () => {
    const { start, debug } = crossover({ reported: 30, actual: 30.7, seekedToStart: true });
    byCurrentTime(start, 30);
    expect(debug.some((m) => m.includes('search=±0.25s'))).toBe(true);
  });

  it('when the match is ambiguous (repetitive material)', () => {
    const loop = noise(Math.round(0.1 * SR), 5);
    const looped = new Float32Array(SR * 60).map((_, i) => loop[i % loop.length]);
    const { start, debug } = crossover({
      reported: 10,
      actual: 9.98,
      bufferData: looped,
      tapSamples: looped.subarray(0, Math.round(9.98 * SR)),
    });
    byCurrentTime(start, 10);
    expect(debug.some((m) => m.includes('fallback=ambiguous'))).toBe(true);
  });

  it('when the tap hears something else (weak match)', () => {
    const { start, debug } = crossover({ reported: 10, actual: 10, tapSamples: noise(SR, 777) });
    byCurrentTime(start, 10);
    expect(debug.some((m) => m.includes('fallback=weak'))).toBe(true);
  });

  it('at a playback rate other than 1, without reading the tap', () => {
    const { start, tap } = crossover({ reported: 10, actual: 9.98, rate: 1.5 });
    expect(tap.getFloatTimeDomainData).not.toHaveBeenCalled();
    expect(start![1]).toBeCloseTo(10 + LEAD * 1.5, 6);
  });

  it('from where the element is after a rejected search, not before it', () => {
    // The search takes 30 ms and is rejected; the element plays on meanwhile.
    // Going by the pre-search read would repeat those 30 ms.
    const { start } = crossover({
      reported: 10,
      actual: 10,
      tapSamples: noise(SR, 777),
      searchTakes: 0.03,
    });
    const [when, offset] = start!;
    expect(when).toBeCloseTo(T0 + 0.03 + LEAD, 9);
    expect(offset).toBeCloseTo(10.03 + LEAD, 6);
  });

  it('just after a seek, while the tap still holds audio from before it', () => {
    // The seek to 11 s finished 100 ms ago; the newest 0.4 s of the tap is
    // mostly the old position (10 s). Matching it would undo the seek.
    const { start, tap, debug } = crossover({
      reported: 11,
      actual: 10,
      seeked: true,
      sinceSeek: 0.1,
    });
    expect(tap.getFloatTimeDomainData).not.toHaveBeenCalled();
    byCurrentTime(start, 11);
    expect(debug.some((m) => m.includes('fallback=stale-tap'))).toBe(true);
  });

  it('just after the element resumed from a stall', () => {
    const { start, tap } = crossover({ reported: 10, actual: 9.98, resumedAgo: 0.2 });
    expect(tap.getFloatTimeDomainData).not.toHaveBeenCalled();
    byCurrentTime(start, 10);
  });

  it("when no analyser read can be confirmed (a render quantum's doubt)", () => {
    vi.mocked(readAnalyserAt).mockReturnValueOnce(null);
    const { start, debug } = crossover({ reported: 10, actual: 9.98 });
    byCurrentTime(start, 10);
    expect(debug.some((m) => m.includes('fallback=timing'))).toBe(true);
  });

  it('when the element is stalled to buffer, without reading the tap', () => {
    const { start, tap } = crossover({ reported: 10, actual: 9.98, readyState: 2 });
    expect(tap.getFloatTimeDomainData).not.toHaveBeenCalled();
    byCurrentTime(start, 10);
  });

  it('when the element dropped out just before the crossover', () => {
    // Its last 30 ms are silence: the rest still matches well, but the
    // position read off the capture's end would be 30 ms ahead.
    const tapSamples = FILE.slice(0, Math.round(9.98 * SR));
    tapSamples.fill(0, tapSamples.length - Math.round(0.03 * SR));
    const { start, debug } = crossover({ reported: 10, actual: 9.98, tapSamples });
    byCurrentTime(start, 10);
    expect(debug.some((m) => m.includes('fallback='))).toBe(true);
  });

  it('when a seek is still pending, going to the seek target', () => {
    const { start, tap } = crossover({ reported: 10, actual: 9.98, seekTarget: 40 });
    expect(tap.getFloatTimeDomainData).not.toHaveBeenCalled();
    expect(start![1]).toBeCloseTo(40 + LEAD, 6);
  });
});

describe('crossover alignment: paused', () => {
  it('crosses over without measuring or starting a source, and lets go of the tap', () => {
    const { t, tap, start } = crossover({ reported: 10, actual: 9.98, pauseFirst: true });
    expect(t.machineState).toBe('webaudio');
    expect(t.isPlaying).toBe(false);
    expect(start).toBeUndefined();
    expect(tap.getFloatTimeDomainData).not.toHaveBeenCalled();
    expect((t as any)._tapNode).toBeNull();
  });
});
