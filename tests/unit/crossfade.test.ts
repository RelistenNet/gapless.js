// ---------------------------------------------------------------------------
// Crossfades: the next track starts `fade` seconds before the current one
// ends, on equal-power ramps on each track's own fade node. Runs on the fake
// streaming harness (tests/fakeStreaming.ts): a preloaded track is ready at
// once, and a playing one has an exact end on the mock AudioContext clock.
// ---------------------------------------------------------------------------

import { describe, it, expect, vi, afterEach } from 'vitest';
import { Queue as RealQueue } from '../../src/Queue';
import type { Track } from '../../src/Track';
import type { Entry, GaplessOptions } from '../../src/types';
import { advanceTime } from '../setup';
import { playersFor, type FakePlayer } from '../fakeStreaming';

// Every queue a test makes is destroyed after it, so its progress loops
// can't run on into the next test's mocks.
const queues: RealQueue[] = [];
class Queue extends RealQueue {
  constructor(...args: ConstructorParameters<typeof RealQueue>) {
    super(...args);
    queues.push(this);
  }
}
afterEach(() => {
  for (const q of queues.splice(0)) q.destroy();
});

const flush = async (n = 15) => {
  for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0));
};

const SR = 44100;

type Gain = {
  value: number;
  setValueAtTime: ReturnType<typeof vi.fn>;
  setValueCurveAtTime: ReturnType<typeof vi.fn>;
  cancelScheduledValues: ReturnType<typeof vi.fn>;
  linearRampToValueAtTime: ReturnType<typeof vi.fn>;
};
const fadeGain = (t: Track): Gain => (t as any)._fade.gain;
const lastCurve = (t: Track) => {
  const calls = fadeGain(t).setValueCurveAtTime.mock.calls;
  return calls.length ? (calls[calls.length - 1] as [Float32Array, number, number]) : null;
};
/** Whether the fade node's latest automation is a reset to full level (not a fade curve). */
const endsAtFull = (t: Track) => {
  const g = fadeGain(t);
  const order = (fn: ReturnType<typeof vi.fn>, keep: (c: unknown[]) => boolean) =>
    Math.max(0, ...fn.mock.calls.map((c, i) => (keep(c) ? fn.mock.invocationCallOrder[i] : 0)));
  return order(g.setValueAtTime, (c) => c[0] === 1) > order(g.setValueCurveAtTime, () => true);
};
/** The (newest) fake streaming player of a track. */
const player = (t: Track): FakePlayer => playersFor(t.sourceUrl).at(-1)!;
const ops = (p: FakePlayer, op: string) => p.calls.filter((c) => c.op === op);
const ctxNow = (): number => (globalThis as any)._mockAudioContext.currentTime;

/**
 * Two entries of different files, the first playing, the next one ready.
 * `secondsLeft` puts the current track that close to its end.
 */
async function playing(
  entries: Entry[],
  opts: GaplessOptions = {},
  secondsLeft = 10
): Promise<{ q: Queue; a: Track; b: Track }> {
  const q = new Queue({ preloadNumTracks: 1, ...opts });
  q.setEntries(entries);
  q.play();
  await flush();
  const [a, b] = (q as any)._tracks as Track[];
  expect(a.playbackType).toBe('WEBAUDIO');
  expect(b.isBufferLoaded).toBe(true);
  q.seek(a.duration - secondsLeft);
  await flush(2);
  return { q, a, b };
}

const AB: Entry[] = [
  { key: 'a', url: 'a.mp3' },
  { key: 'b', url: 'b.mp3' },
];

describe('crossfade selection', () => {
  it('is gapless by default', async () => {
    const { a, b } = await playing(AB);
    const end = a.playbackEndContextTime!;
    expect(b.scheduledStartContextTime).toBeCloseTo(end, 5);
    expect(ops(player(b), 'play').at(-1)!.arg).toBe(Math.round(end * SR));
    expect(lastCurve(b)).toBeNull();
    expect(lastCurve(a)).toBeNull();
  });

  it('applies the queue default: next starts early and both tracks ramp', async () => {
    const { a, b } = await playing(AB, { crossfade: 4 });
    const end = a.playbackEndContextTime!;
    const start = b.scheduledStartContextTime!;
    expect(start).toBeCloseTo(end - 4, 5);
    expect((ops(player(b), 'play').at(-1)!.arg as number) / SR).toBeCloseTo(start, 4);

    const [inCurve, inAt, inDur] = lastCurve(b)!;
    expect([inAt, inDur]).toEqual([start, expect.closeTo(4, 5)]);
    expect(inCurve[0]).toBe(0);
    expect(inCurve[inCurve.length - 1]).toBeCloseTo(1, 5);

    const [outCurve, outAt, outDur] = lastCurve(a)!;
    expect([outAt, outDur]).toEqual([start, expect.closeTo(4, 5)]);
    expect(outCurve[0]).toBeCloseTo(1, 5);
    expect(outCurve[outCurve.length - 1]).toBeCloseTo(0, 5);
    // Equal power: the squares of the two gains sum to 1 midway.
    const mid = Math.floor(inCurve.length / 2);
    expect(inCurve[mid] ** 2 + outCurve[mid] ** 2).toBeCloseTo(1, 5);
  });

  it("an entry's crossfade overrides the default, both ways", async () => {
    const off = await playing([AB[0], { ...AB[1], crossfade: 0 }], { crossfade: 4 });
    expect(off.b.scheduledStartContextTime).toBeCloseTo(off.a.playbackEndContextTime!, 5);
    expect(lastCurve(off.a)).toBeNull();

    const on = await playing([AB[0], { ...AB[1], crossfade: 2 }]);
    expect(on.b.scheduledStartContextTime).toBeCloseTo(on.a.playbackEndContextTime! - 2, 5);
  });

  it('is cut to fit a next entry shorter than the fade', async () => {
    const { a, b } = await playing([AB[0], { ...AB[1], start: 10, end: 11.5 }], { crossfade: 4 });
    // At most half the incoming clip overlaps, so it plays on after the handoff.
    expect(b.scheduledStartContextTime).toBeCloseTo(a.playbackEndContextTime! - 0.75, 5);
  });

  it('is shortened to the time left, and dropped when too little is left', async () => {
    const short = await playing(AB, { crossfade: 4 }, 2);
    const end = short.a.playbackEndContextTime!;
    const start = short.b.scheduledStartContextTime!;
    expect(end - start).toBeLessThan(2);
    expect(end - start).toBeGreaterThan(1.9);
    expect(lastCurve(short.a)![1]).toBeCloseTo(start, 5);

    const none = await playing(AB, { crossfade: 4 }, 0.12);
    expect(none.b.scheduledStartContextTime).toBeCloseTo(none.a.playbackEndContextTime!, 5);
  });

  it('fades out of a streaming track, but not in HTML5_ONLY mode', () => {
    const q = new Queue({ crossfade: 4 });
    q.setEntries(AB);
    const [a, b] = (q as any)._tracks as Track[];
    expect(a.playbackType).toBe('WEBAUDIO');
    expect((q as any)._crossfadeWindow(a, b, 100, 90)).toEqual({ start: 96, fade: 4 });

    const html5Only = new Queue({ crossfade: 4, playbackMethod: 'HTML5_ONLY' });
    html5Only.setEntries(AB);
    const [c, d] = (html5Only as any)._tracks as Track[];
    expect(c.playbackType).toBe('HTML5');
    expect((html5Only as any)._crossfadeWindow(c, d, 100, 90)).toEqual({ start: 100, fade: 0 });
  });

  it('setCrossfade reschedules a pending transition', async () => {
    const { q, a, b } = await playing(AB);
    q.setCrossfade(3);
    await flush(2);
    expect(b.scheduledStartContextTime).toBeCloseTo(a.playbackEndContextTime! - 3, 5);
    expect(() => q.setCrossfade(-1)).toThrow(/crossfade/);
  });

  it('shortening a pending fade reschedules it at once, at the new length', async () => {
    // (Was a retry-timer test: with the next track ready, the shorter fade is
    // scheduled straight away; nothing is deferred.)
    const { q, a, b } = await playing(AB, { crossfade: 8 }, 12);
    expect(b.scheduledStartContextTime).toBeCloseTo(a.playbackEndContextTime! - 8, 5);
    q.setCrossfade(2);
    expect(b.hasScheduledStart).toBe(true);
    expect(b.scheduledStartContextTime).toBeCloseTo(a.playbackEndContextTime! - 2, 5);
    expect(lastCurve(b)![2]).toBeCloseTo(2, 5);
    expect(lastCurve(a)![2]).toBeCloseTo(2, 5);
  });
});

describe('during a crossfade', () => {
  it('volume changes leave the fade ramps alone', async () => {
    const { q, a, b } = await playing(AB, { crossfade: 4 });
    const before = [fadeGain(a).cancelScheduledValues.mock.calls.length, lastCurve(b)];
    q.setVolume(0.3);
    expect(fadeGain(a).cancelScheduledValues.mock.calls.length).toBe(before[0]);
    expect(lastCurve(b)).toBe(before[1]);
    expect((a as any)._gain.gain.value).toBe(0.3);
  });

  it('pause stops the incoming track and restores the outgoing level', async () => {
    const { q, a, b } = await playing(AB, { crossfade: 4 });
    advanceTime(7); // 1 s into the fade
    const incoming = player(b);
    expect(incoming.isPlaying).toBe(true);
    expect(endsAtFull(a)).toBe(false); // fading out
    q.pause();
    expect(incoming.isPlaying).toBe(false);
    expect(b.isPlaying).toBe(false);
    expect(b.scheduledStartContextTime).toBeNull();
    expect(endsAtFull(a)).toBe(true);
  });

  it('resuming mid-fade fades over the time that is left', async () => {
    const { q, a, b } = await playing(AB, { crossfade: 4 });
    advanceTime(7); // 3 s left
    q.pause();
    q.play();
    await flush(2);
    const end = a.playbackEndContextTime!;
    const start = b.scheduledStartContextTime!;
    expect(end - start).toBeGreaterThan(2.9);
    expect(end - start).toBeLessThan(3);
    expect(lastCurve(a)![1]).toBeCloseTo(start, 5);
  });

  it('the queue moves to the incoming track when the outgoing one ends', async () => {
    const { q, a, b } = await playing(AB, { crossfade: 4 });
    advanceTime(10);
    const players = playersFor('b.mp3').length;
    const plays = ops(player(b), 'play').length;
    player(a).end();
    await flush(2);
    expect(q.currentTrack?.key).toBe('b');
    expect(b.isPlaying).toBe(true);
    // Kept playing, not restarted.
    expect(playersFor('b.mp3')).toHaveLength(players);
    expect(ops(player(b), 'play')).toHaveLength(plays);
    expect(q.currentTrack!.currentTime).toBeCloseTo(4, 1);
  });

  it('a faded-out track still ready plays at full level when started again', async () => {
    // Under repeat 'all' with two entries, a is also b's next, so it is
    // preloaded again: going back starts it at once, a fresh start.
    const { q, a } = await playing(AB, { crossfade: 4, repeat: 'all' });
    advanceTime(10);
    player(a).end();
    await flush(2);
    expect(q.currentTrack?.key).toBe('b');
    expect(a.isBufferLoaded).toBe(true);
    const g = fadeGain(a);
    g.setValueAtTime.mockClear();
    g.setValueCurveAtTime.mockClear();
    q.previous();
    await flush(2);
    expect(q.currentTrack?.key).toBe('a');
    expect(a.playbackType).toBe('WEBAUDIO');
    expect(a.isPlaying).toBe(true);
    expect(g.setValueAtTime.mock.calls.some((c) => c[0] === 1)).toBe(true);
  });

  it('a track that faded out plays at full level when started again', async () => {
    // The fade completes (a faded to silence and ended), then we go back to it.
    // (Leaving the queue's current position now resets a's fade node at
    // once; the fresh start resets it again.)
    const { q, a } = await playing(AB, { crossfade: 4 });
    advanceTime(10);
    player(a).end();
    await flush(2);
    expect(q.currentTrack?.key).toBe('b');
    const g = fadeGain(a);
    const resetsBefore = g.setValueAtTime.mock.calls.filter((c) => c[0] === 1).length;
    q.previous();
    await flush(2);
    expect(q.currentTrack?.key).toBe('a');
    expect(a.isPlaying).toBe(true);
    // Back at full level now; the only fade after that is its next fade-out,
    // due at its own end.
    expect(g.setValueAtTime.mock.calls.filter((c) => c[0] === 1).length).toBeGreaterThan(
      resetsBefore
    );
    const now = ctxNow();
    if (!endsAtFull(a)) expect(lastCurve(a)![1]).toBeGreaterThan(now + 100);
  });

  it('a next track not ready by the end starts when the current one ends, at full level', async () => {
    // preloadNumTracks 0: b is never made ready, so no fade is scheduled.
    const q = new Queue({ crossfade: 4, preloadNumTracks: 0 });
    q.setEntries(AB);
    q.play();
    await flush();
    const [a, b] = (q as any)._tracks as Track[];
    expect(b.hasScheduledStart).toBe(false);
    advanceTime(180);
    player(a).end();
    await flush(2);
    expect(q.currentTrack?.key).toBe('b');
    expect(b.isPlaying).toBe(true);
    expect(endsAtFull(b)).toBe(true);
  });
});

describe('crossfade values', () => {
  it('rejects bad values and keeps good ones in the snapshot', () => {
    expect(() => new Queue({ crossfade: -1 })).toThrow(/crossfade/);
    const q = new Queue({ crossfade: 2 });
    expect(q.crossfade).toBe(2);
    expect(() => q.addTrack('x.mp3', { crossfade: NaN })).toThrow(/crossfade/);
    q.setEntries([
      { key: 'a', url: 'a.mp3', crossfade: 5 },
      { key: 'b', url: 'b.mp3' },
    ]);
    expect(q.snapshot().entries).toEqual([
      { key: 'a', url: 'a.mp3', metadata: {}, crossfade: 5 },
      { key: 'b', url: 'b.mp3', metadata: {} },
    ]);
  });
});

describe('rescheduling during a crossfade', () => {
  it('reaching the lookahead mid-fade leaves the incoming track alone', async () => {
    // Regression: at 5 s left the current track reports TRACK_LOADED again,
    // and cancel-and-reschedule restarted the incoming track from its start,
    // 3 s into an 8 s fade.
    const { q, a, b } = await playing(AB, { crossfade: 8 });
    advanceTime(5); // 3 s into the fade, 5 s left
    const incoming = player(b);
    const players = playersFor('b.mp3').length;
    const calls = incoming.calls.length;
    const start = b.scheduledStartContextTime;
    q.onTrackBufferReady(a);
    await flush(2);
    expect(incoming.calls.slice(calls)).toEqual([]); // not paused, re-prepared or replayed
    expect(playersFor('b.mp3')).toHaveLength(players);
    expect(b.scheduledStartContextTime).toBe(start);
  });

  it('a seek mid-fade still reschedules', async () => {
    const { q, a, b } = await playing(AB, { crossfade: 8 });
    advanceTime(5);
    const incoming = player(b);
    const calls = incoming.calls.length;
    q.seek(a.duration - 20);
    await flush(2);
    // The incoming track was stopped (it had begun: it is prepared again from its start).
    expect(incoming.calls.slice(calls).map((c) => c.op)).toContain('pause');
    expect(b.scheduledStartContextTime).toBeCloseTo(a.playbackEndContextTime! - 8, 5);
  });

  it('an end-time notice with the same end leaves the transition alone', async () => {
    const { a, b } = await playing(AB, { crossfade: 4 });
    const start = b.scheduledStartContextTime;
    const curves = fadeGain(a).setValueCurveAtTime.mock.calls.length;
    player(a).cb.onEndChanged();
    await flush(2);
    expect(b.scheduledStartContextTime).toBe(start);
    expect(fadeGain(a).setValueCurveAtTime.mock.calls.length).toBe(curves);
  });
});

describe('scheduling lead for long fades', () => {
  it('a fade longer than the 5 s lookahead is scheduled in time, at full length', async () => {
    // Regression: with the next track already ready when the current one
    // started, nothing scheduled it until 5 s before the end, so every fade
    // was cut to about 5 s. (The lookahead now also leads by the fade.)
    const q = new Queue({ crossfade: 8, preloadNumTracks: 2 });
    q.setEntries([{ key: 'x', url: 'x.mp3' }, ...AB]);
    q.play();
    await flush();
    const [x, a, b] = (q as any)._tracks as Track[];
    // x runs into a (a fades in), with b already ready.
    q.seek(x.duration - 10);
    await flush(2);
    advanceTime(10);
    player(x).end();
    await flush(2);
    expect(q.currentTrack?.key).toBe('a');
    expect(a.playbackType).toBe('WEBAUDIO');
    expect(b.isBufferLoaded).toBe(true);
    // Scheduled at the handoff, with the full fade (not cut to the 5 s lookahead).
    expect(b.scheduledStartContextTime).toBeCloseTo(a.playbackEndContextTime! - 8, 5);
  });
});

describe('the transition after a crossfade', () => {
  it('is scheduled at the handoff, even if the track used up its lookahead while fading in', async () => {
    // Regression: a track that started early (fading in) can spend its one
    // lookahead notice while still incoming, when the queue ignores it. After
    // the handoff nothing asked for its next transition, so it ended in a cut.
    const q = new Queue({ crossfade: 4, preloadNumTracks: 2 });
    q.setEntries([...AB, { key: 'c', url: 'c.mp3' }]);
    q.play();
    await flush();
    const [a, b, c] = (q as any)._tracks as Track[];
    b.preload();
    c.preload();
    await flush();
    expect(c.isBufferLoaded).toBe(true);
    // b fades in over a's last 4 s, then a ends.
    advanceTime(a.playbackEndContextTime! - 8 - ctxNow());
    q.onTrackBufferReady(a);
    await flush(2);
    expect(b.hasScheduledStart).toBe(true);
    (b as any)._notifiedLookahead = true; // spent while incoming
    advanceTime(8);
    player(a).end();
    await flush(2);
    expect(q.currentTrack?.key).toBe('b');
    expect(c.hasScheduledStart).toBe(true);
  });
});

describe('codex review: edge cases', () => {
  it('removing the incoming entry cancels the outgoing fade', async () => {
    const { q, a } = await playing(AB, { crossfade: 4 });
    expect(lastCurve(a)).not.toBeNull();
    const resets = fadeGain(a).cancelScheduledValues.mock.calls.length;
    q.removeTrack(1);
    expect(fadeGain(a).cancelScheduledValues.mock.calls.length).toBeGreaterThan(resets);
    expect(endsAtFull(a)).toBe(true);
    expect((q as any)._scheduledNext).toBeNull();
  });

  it('an incoming clip keeps playing time after the handoff', async () => {
    const { a, b } = await playing([AB[0], { ...AB[1], start: 10, end: 11.5 }], { crossfade: 4 });
    const fade = a.playbackEndContextTime! - b.scheduledStartContextTime!;
    expect(fade).toBeLessThanOrEqual(0.75 + 1e-9);
  });

  it('an incoming entry that already ended by the handoff ends the queue, not hangs it', async () => {
    const onEnded = vi.fn();
    const { q, a, b } = await playing([AB[0], { ...AB[1], start: 10, end: 11.5 }], {
      crossfade: 4,
      onEnded,
    });
    advanceTime(10);
    player(b).end(); // the incoming one reports first
    player(a).end();
    await flush(4);
    expect(onEnded).toHaveBeenCalled();
    expect(q.isPlaying).toBe(false);
  });

  it('a seek to the same spot mid-fade keeps the outgoing fade', async () => {
    const { q, a } = await playing(AB, { crossfade: 4 });
    advanceTime(7); // 1 s into the fade
    const curves = fadeGain(a).setValueCurveAtTime.mock.calls.length;
    q.seek(a.currentTime);
    await flush(2);
    // The seek restarted a's run (resetting its fade): the fade-out is redone.
    expect(fadeGain(a).setValueCurveAtTime.mock.calls.length).toBeGreaterThan(curves);
    expect(endsAtFull(a)).toBe(false);
  });
});

describe('review: speed changes, entry edits, destroyed tracks', () => {
  it('setPlaybackRate is ignored under STREAMING: a scheduled fade stays as it is', async () => {
    const { q, a, b } = await playing(AB, { crossfade: 4 });
    const start = b.scheduledStartContextTime;
    q.setPlaybackRate(2);
    await flush(2);
    expect(q.playbackRate).toBe(1);
    expect(b.scheduledStartContextTime).toBe(start);
    expect(b.scheduledStartContextTime).toBeCloseTo(a.playbackEndContextTime! - 4, 5);
  });

  it('setEntries applies a new crossfade to an entry already in the queue', async () => {
    const { q, a, b } = await playing(AB);
    expect(b.scheduledStartContextTime).toBeCloseTo(a.playbackEndContextTime!, 5);
    q.setEntries([AB[0], { ...AB[1], crossfade: 4 }]);
    await flush(2);
    expect(b.scheduledStartContextTime).toBeCloseTo(a.playbackEndContextTime! - 4, 5);
    expect(q.snapshot().entries[1].crossfade).toBe(4);
  });

  it('setEntries with a new clip range rebuilds an entry that is not playing', async () => {
    const q = new Queue();
    q.setEntries(AB);
    const before = (q as any)._tracks[1];
    q.setEntries([AB[0], { ...AB[1], start: 30, end: 40 }]);
    const after = (q as any)._tracks[1] as Track;
    expect(after).not.toBe(before);
    expect([after.clipStart, after.clipEnd]).toEqual([30, 40]);
    expect(q.snapshot().entries[1]).toMatchObject({ start: 30, end: 40 });
  });

  it('the playing entry keeps its range when setEntries changes it', async () => {
    const { q, a } = await playing(AB);
    q.setEntries([{ ...AB[0], start: 5 }, AB[1]]);
    expect((q as any)._tracks[0]).toBe(a);
    expect(a.isPlaying).toBe(true);
    expect(a.clipStart).toBe(0);
  });

  it('removing the current track does not rebuild audio nodes on it', async () => {
    const { q, a } = await playing(AB, { crossfade: 4 });
    const ctx = (globalThis as any)._mockAudioContext;
    q.removeTrack(0);
    const gains = ctx.createGain.mock.calls.length;
    await flush(2);
    expect((a as any)._gain).toBeNull();
    expect((a as any)._output()).toBeNull();
    expect(ctx.createGain.mock.calls.length).toBe(gains);
  });
});

describe('the outgoing track stalls while streaming', () => {
  /** a playing, b ready; a 4 s fade scheduled with 8 s left. */
  async function scheduled() {
    const { q, a, b } = await playing(AB, { crossfade: 4 }, 8);
    expect(b.hasScheduledStart).toBe(true);
    return { q, a, b, t0: ctxNow() };
  }

  it('before the fade: the transition moves with the new end', async () => {
    const { a, b, t0 } = await scheduled();
    expect(b.scheduledStartContextTime).toBeCloseTo(t0 + 4, 5);
    player(a).stall();
    await flush(2);
    // No end while it waits for audio: nothing is scheduled against it.
    expect(a.playbackEndContextTime).toBeNull();
    expect(b.hasScheduledStart).toBe(false);
    expect(endsAtFull(a)).toBe(true);
    advanceTime(3);
    player(a).resume();
    await flush(2);
    expect(a.playbackEndContextTime).toBeCloseTo(t0 + 3 + 8, 5);
    expect(b.scheduledStartContextTime).toBeCloseTo(t0 + 3 + 4, 5);
  });

  it('mid-fade: the fade is dropped, then redone over the time left on resume', async () => {
    const { a, b, t0 } = await scheduled();
    advanceTime(5); // 1 s into the fade, 3 s left
    player(a).stall();
    await flush(2);
    expect(b.hasScheduledStart).toBe(false);
    expect(b.isPlaying).toBe(false);
    expect(endsAtFull(a)).toBe(true);
    advanceTime(2);
    player(a).resume();
    await flush(2);
    const end = a.playbackEndContextTime!;
    expect(end).toBeCloseTo(t0 + 5 + 2 + 3, 5);
    const start = b.scheduledStartContextTime!;
    expect(end - start).toBeGreaterThan(2.9);
    expect(end - start).toBeLessThan(3);
    expect(lastCurve(a)![1]).toBeCloseTo(start, 5);
    expect(lastCurve(b)![1]).toBeCloseTo(start, 5);
  });
});

describe('a track whose length is not known yet', () => {
  it('schedules nothing', async () => {
    const q = new Queue({ crossfade: 4 });
    q.setEntries(AB);
    const [a, b] = (q as any)._tracks as Track[];
    a.preload();
    // No frame count (no Xing header): the length is known once it has all downloaded.
    player(a).source.info.totalSamples = null;
    q.play();
    await flush();
    expect(a.isPlaying).toBe(true);
    expect(b.isBufferLoaded).toBe(true);
    q.onTrackBufferReady(a);
    await flush(2);
    expect((q as any)._computeTrackEndTime(a)).toBeNull();
    expect(b.hasScheduledStart).toBe(false);
  });
});

describe('buffering one further ahead during a transition', () => {
  it('while a fade into b is scheduled, c (fading in after b) is kept loaded', async () => {
    const q = new Queue({ crossfade: 4, preloadNumTracks: 1 });
    q.setEntries([...AB, { key: 'c', url: 'c.mp3' }]);
    q.play();
    await flush();
    const [a, b, c] = (q as any)._tracks as Track[];
    expect(playersFor('c.mp3')).toHaveLength(0); // c is two ahead: not yet
    c.preload();
    expect(c.isBufferLoaded).toBe(true);
    advanceTime(a.playbackEndContextTime! - 8 - ctxNow());
    q.onTrackBufferReady(a); // schedules the fade into b
    await flush(2);
    expect(b.hasScheduledStart).toBe(true);
    (q as any)._preloadAhead(a); // a later window pass must not release c
    expect(c.isBufferLoaded).toBe(true);
    expect(player(c).destroyed).toBe(false);
  });
});

describe('no buffering further ahead after a gapless start', () => {
  it('a gapless a → b leaves c (fading in after b) alone until b is current', async () => {
    const q = new Queue({ preloadNumTracks: 1 });
    q.setEntries([...AB, { key: 'c', url: 'c.mp3', crossfade: 4 }]);
    q.play();
    await flush();
    const [a, b, c] = (q as any)._tracks as Track[];
    expect(a.playbackType).toBe('WEBAUDIO');
    expect(b.hasScheduledStart).toBe(true); // a → b is gapless, scheduled early
    expect(b.scheduledStartContextTime).toBeCloseTo(a.playbackEndContextTime!, 5);
    // Never started at all, and a window pass releases it if it was.
    expect(playersFor('c.mp3')).toHaveLength(0);
    c.preload();
    (q as any)._preloadAhead(a);
    expect(c.isBufferLoaded).toBe(false);
    expect(player(c).destroyed).toBe(true);
  });
});

describe('early buffering respects preloadNumTracks: 0', () => {
  it('does not load the next entry ahead, so nothing is scheduled into it', async () => {
    const q = new Queue({ crossfade: 4, preloadNumTracks: 0 });
    q.setEntries(AB);
    q.play();
    await flush();
    const [a, b] = (q as any)._tracks as Track[];
    (q as any)._preloadAhead(a);
    (q as any)._preloadAhead(a);
    expect(playersFor('b.mp3')).toHaveLength(0);
    expect(b.isBufferLoaded).toBe(false);

    // Near the transition there is still nothing ready to fade into: the
    // queue moves on when a ends.
    advanceTime(a.playbackEndContextTime! - 8 - ctxNow());
    q.onTrackBufferReady(a);
    await flush(2);
    expect(b.hasScheduledStart).toBe(false);
  });
});
