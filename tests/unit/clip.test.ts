// ---------------------------------------------------------------------------
// Clipped tracks: play [start, end) of a file. Times the API reports are
// clip-relative; the player and the element are addressed in file time.
// ---------------------------------------------------------------------------

import { describe, it, expect, vi } from 'vitest';
import { Queue } from '../../src/Queue';
import { Track } from '../../src/Track';
import type { TrackQueueRef } from '../../src/Track';
import { advanceTime, type MockAudioElement } from '../setup';
import { playersFor, setFakeDuration, type FakePlayer } from '../fakeStreaming';

function makeQueue(overrides: Partial<TrackQueueRef> = {}): TrackQueueRef {
  return {
    onTrackEnded: vi.fn(),
    onTrackBufferReady: vi.fn(),
    onPreloadReady: vi.fn(),
    onProgress: vi.fn(),
    onError: vi.fn(),
    onPlayBlocked: vi.fn(),
    onDebug: vi.fn(),
    volume: 1,
    playbackMethod: 'STREAMING' as const,
    playbackRate: 1,
    currentKey: null,
    indexOf: () => 0,
    ...overrides,
  };
}

const html5Queue = () => makeQueue({ playbackMethod: 'HTML5_ONLY' });

const flush = async (n = 4) => {
  for (let i = 0; i < n; i++) await Promise.resolve();
};

/** File times this player was prepared at, in order. */
const prepares = (p: FakePlayer) =>
  p.calls.filter((c) => c.op === 'prepare').map((c) => c.arg as number);

// happy-dom has no HTMLMediaElement.HAVE_METADATA, so the element defers a
// seek to 'loadedmetadata'; fire it after the call that seeks.
const loadMetadata = (t: Track) =>
  (t.audio as unknown as MockAudioElement).simulateLoadedMetadata(180);

describe('clip duration', () => {
  it('is end - start, known before anything loads', () => {
    const t = new Track({ trackUrl: 'a.mp3', queue: makeQueue(), start: 30, end: 75 });
    expect(t.duration).toBe(45);
  });

  it('with only a start, is file duration - start once known', () => {
    setFakeDuration('a.mp3', 180);
    const t = new Track({ trackUrl: 'a.mp3', queue: makeQueue(), start: 30 });
    expect(t.duration).toBeNaN();
    t.preload();
    expect(t.duration).toBe(150);
  });

  it('an end past the file is cut to the file', () => {
    setFakeDuration('a.mp3', 180);
    const t = new Track({ trackUrl: 'a.mp3', queue: makeQueue(), start: 170, end: 500 });
    t.preload();
    expect(t.duration).toBe(10);
  });
});

describe('clip on streaming', () => {
  it('prepares at clipStart and ends exactly at clipEnd', async () => {
    const queue = makeQueue();
    const t = new Track({ trackUrl: 'a.mp3', queue, start: 30, end: 75 });
    advanceTime(2);
    t.play();
    const [p] = playersFor('a.mp3');
    expect(prepares(p)).toEqual([30]);
    // 45 s of music after it starts.
    expect(t.playbackEndContextTime).toBeCloseTo(2 + 45, 5);

    advanceTime(45);
    expect(t.currentTime).toBeCloseTo(45, 5);
    p.end();
    await flush();
    expect(queue.onTrackEnded).toHaveBeenCalledWith(t);
    expect(t.isPlaying).toBe(false);
  });

  it('reports clip-relative currentTime and seeks in clip time', () => {
    const t = new Track({ trackUrl: 'a.mp3', queue: makeQueue(), start: 30, end: 75 });
    t.play();
    advanceTime(10);
    expect(t.currentTime).toBeCloseTo(10, 5);

    t.seek(20);
    const [p] = playersFor('a.mp3');
    expect(prepares(p).at(-1)).toBeCloseTo(50, 5);
    expect(t.currentTime).toBeCloseTo(20, 5);
    expect(t.playbackEndContextTime).toBeCloseTo(10 + 25, 5);

    t.seek(999);
    expect(t.seekTarget).toBe(45); // clamped to the clip
  });

  it('ends at once when started with no clip time left', () => {
    // Regression (was on buffer sources): with zero remaining, the track
    // must not play on from clipEnd through the rest of the file.
    const t = new Track({ trackUrl: 'a.mp3', queue: makeQueue(), start: 30, end: 75 });
    t.play();
    advanceTime(1);
    t.seek(45);
    const [p] = playersFor('a.mp3');
    expect(prepares(p).at(-1)).toBeCloseTo(75, 5);
    expect(t.playbackEndContextTime).toBeCloseTo(1, 5);
  });

  it('ends a very short clip on time', () => {
    const t = new Track({ trackUrl: 'a.mp3', queue: makeQueue(), start: 30, end: 30.01 });
    t.play();
    expect(t.playbackEndContextTime).toBeCloseTo(0.01, 5);
  });
});

describe('clip on HTML5', () => {
  it('seeks the element to clipStart on play and reports relative time', () => {
    const t = new Track({ trackUrl: 'a.mp3', queue: html5Queue(), start: 30, end: 75 });
    const el = t.audio as unknown as MockAudioElement;
    t.play();
    loadMetadata(t);
    expect(el.currentTime).toBe(30);
    el.currentTime = 42;
    expect(t.currentTime).toBeCloseTo(12, 5);
  });

  it('seeks the element in file time', () => {
    const t = new Track({ trackUrl: 'a.mp3', queue: html5Queue(), start: 30, end: 75 });
    const el = t.audio as unknown as MockAudioElement;
    t.play();
    loadMetadata(t);
    t.seek(10);
    loadMetadata(t);
    expect(el.currentTime).toBe(40);
  });

  it('ends the track when the element reaches clipEnd', async () => {
    const queue = html5Queue();
    const t = new Track({ trackUrl: 'a.mp3', queue, start: 30, end: 75 });
    const el = t.audio as unknown as MockAudioElement;
    el.simulateLoadedMetadata(180);
    t.play();
    expect(t.machineState).toBe('html5');

    el.currentTime = 74.9;
    (el as any).ontimeupdate();
    expect(t.isPlaying).toBe(true);
    expect(el.pause).not.toHaveBeenCalled();

    el.currentTime = 75.02;
    (el as any).ontimeupdate();
    await flush();
    expect(el.pause).toHaveBeenCalled();
    expect(t.isPlaying).toBe(false);
    expect(queue.onTrackEnded).toHaveBeenCalledTimes(1);
    expect(queue.onTrackEnded).toHaveBeenCalledWith(t);

    // A later timeupdate (or the element's own end) doesn't end it again.
    el.currentTime = 75.1;
    (el as any).ontimeupdate();
    await flush();
    expect(queue.onTrackEnded).toHaveBeenCalledTimes(1);
  });
});

describe('clips in the queue', () => {
  it('schedules the next clip gaplessly at the current clip end', async () => {
    setFakeDuration('set.mp3', 300);
    const q = new Queue({ preloadNumTracks: 1 });
    q.setEntries([
      { key: 'a', url: 'set.mp3', start: 30, end: 75 },
      { key: 'b', url: 'set.mp3', start: 120, end: 150 },
    ]);
    q.play();
    await flush();
    const [a, b] = (q as any)._tracks as Track[];
    expect(a.playbackType).toBe('WEBAUDIO');
    expect(a.playbackEndContextTime).toBeCloseTo(45, 5);
    expect(b.scheduledStartContextTime).toBeCloseTo(45, 5);

    // Seeking reschedules it.
    q.seek(42); // 3 s before the clip end
    await flush();

    const endAt = a.playbackEndContextTime!;
    expect(endAt).toBeCloseTo(3, 5);
    expect(b.scheduledStartContextTime).toBeCloseTo(endAt, 5);
    const bp = playersFor('set.mp3').find((p) => prepares(p).includes(120))!;
    expect(prepares(bp).at(-1)).toBe(120);
    const plays = bp.calls.filter((c) => c.op === 'play');
    expect(plays.at(-1)?.arg).toBe(Math.round(endAt * 44100));
  });

  it('snapshot keeps start and end, and restore brings them back', () => {
    const q = new Queue();
    q.setEntries([
      { key: 'a', url: 'set.mp3', start: 30, end: 75 },
      { key: 'b', url: 'set.mp3', start: 120 },
      { key: 'c', url: 'other.mp3' },
    ]);
    const snap = q.snapshot();
    expect(snap.entries).toEqual([
      { key: 'a', url: 'set.mp3', metadata: {}, start: 30, end: 75 },
      { key: 'b', url: 'set.mp3', metadata: {}, start: 120 },
      { key: 'c', url: 'other.mp3', metadata: {} },
    ]);

    const q2 = new Queue();
    q2.restore(snap);
    const [a, b] = (q2 as any)._tracks as Track[];
    expect([a.clipStart, a.clipEnd, b.clipStart, b.clipEnd]).toEqual([30, 75, 120, null]);
  });

  it('rejects a bad range without changing the queue', () => {
    const q = new Queue();
    q.setEntries([{ key: 'a', url: 'a.mp3' }]);
    expect(() => q.addTrack('b.mp3', { start: 10, end: 10 })).toThrow(/clip end/);
    expect(() => q.insert([{ key: 'b', url: 'b.mp3', start: -1 }])).toThrow(/clip start/);
    expect(() =>
      q.setEntries([
        { key: 'x', url: 'x.mp3' },
        { key: 'y', url: 'y.mp3', start: 5, end: 2 },
      ])
    ).toThrow(/clip end/);
    expect(q.snapshot().entries.map((e) => e.key)).toEqual(['a']);
  });
});
