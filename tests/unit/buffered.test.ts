import { describe, it, expect, vi } from 'vitest';
import { toClipRanges, fromTimeRanges } from '../../src/utils/ranges';
import { Queue } from '../../src/Queue';
import { Track } from '../../src/Track';
import type { TrackQueueRef } from '../../src/Track';
import { playersFor } from '../fakeStreaming';

vi.mock('../../src/streaming/decoders', async (orig) => ({
  ...(await orig<typeof import('../../src/streaming/decoders')>()),
  prewarmDecoders: vi.fn(async () => {}),
}));

describe('toClipRanges', () => {
  it('shifts to the clip, clips to [0, duration], drops empties, sorts and merges', () => {
    expect(
      toClipRanges(
        [
          [40, 50],
          [5, 20], // starts before the clip
          [12, 18], // inside the previous one
          [19.99, 25], // touches it (a frame's gap)
          [200, 300], // past the clip end
          [2, 3], // entirely before the clip
        ],
        10,
        60
      )
    ).toEqual([
      [0, 15],
      [30, 40],
    ]);
  });

  it('has no upper bound while the duration is unknown', () => {
    expect(toClipRanges([[0, Infinity]], 0, NaN)).toEqual([[0, Infinity]]);
  });

  it('reads TimeRanges', () => {
    const tr = { length: 2, start: (i: number) => [1, 5][i], end: (i: number) => [2, 9][i] };
    expect(fromTimeRanges(tr as unknown as TimeRanges)).toEqual([
      [1, 2],
      [5, 9],
    ]);
    expect(fromTimeRanges(undefined)).toEqual([]);
  });
});

function queueRef(): TrackQueueRef {
  return {
    onTrackEnded: vi.fn(),
    onTrackBufferReady: vi.fn(),
    onPreloadReady: vi.fn(),
    onProgress: vi.fn(),
    onError: vi.fn(),
    onPlayBlocked: vi.fn(),
    onDebug: vi.fn(),
    volume: 1,
    playbackMethod: 'HTML5_ONLY',
    playbackRate: 1,
    currentKey: null,
    indexOf: () => 0,
  };
}

describe('TrackInfo.buffered: <audio> element', () => {
  it("is the element's buffered ranges, clip-relative", () => {
    const t = new Track({ trackUrl: 'a.mp3', queue: queueRef(), start: 30, end: 90 });
    t.play();
    (t.audio as unknown as { buffered: unknown }).buffered = {
      length: 2,
      start: (i: number) => [20, 70][i],
      end: (i: number) => [50, 120][i],
    };
    expect(t.toInfo().buffered).toEqual([
      [0, 20],
      [40, 60],
    ]);
  });

  it('is empty before anything has loaded', () => {
    const t = new Track({ trackUrl: 'a.mp3', queue: queueRef() });
    expect(t.toInfo().buffered).toEqual([]);
  });
});

describe('TrackInfo.buffered: STREAMING', () => {
  const SR = 44100;
  const SPF = 1152;
  const START_TRIM = 1105;
  const TOTAL_FRAMES = 20000;
  /** File time where frame `f` starts. */
  const at = (f: number) => (f * SPF - START_TRIM) / SR;

  /**
   * A streaming track whose (fake) source has downloaded `source.count`
   * frames, and whose player is at `player.now`, decoded to `player.decodedTo`.
   */
  function streamTrack(
    source: { count: number; evictedBefore?: number; complete?: boolean },
    player: { now: number | null; decodedTo: number | null } | null,
    clip: { start?: number; end?: number } = {}
  ) {
    const q = new Queue({ playbackMethod: 'STREAMING' });
    q.addTrack('a.mp3', clip);
    const t = (q as unknown as { _tracks: Track[] })._tracks[0];
    t.preload();
    const p = playersFor('a.mp3')[0];
    const src = p.source;
    src.info.samplesPerFrame = SPF;
    src.info.sampleRate = SR;
    src.info.startTrim = START_TRIM;
    src.info.totalSamples = TOTAL_FRAMES * SPF - START_TRIM;
    src.index.count = source.count;
    src.evictedBefore = source.evictedBefore ?? 0;
    src.complete = source.complete ?? false;
    if (player) {
      Object.defineProperty(p, 'currentFileTime', { get: () => player.now });
      Object.defineProperty(p, 'decodedToFileTime', { get: () => player.decodedTo });
    }
    return t;
  }
  const duration = (TOTAL_FRAMES * SPF - START_TRIM) / SR;

  it('covers what has downloaded, from the start', () => {
    const t = streamTrack({ count: 4000 }, { now: 10, decodedTo: 30 });
    expect(t.toInfo().buffered).toEqual([[0, at(4000)]]);
  });

  it('drops what the cache evicted', () => {
    const t = streamTrack(
      { count: 9000, evictedBefore: 3000 },
      { now: at(5000), decodedTo: at(5800) }
    );
    expect(t.toInfo().buffered).toEqual([[at(3000), at(9000)]]);
  });

  it('shows a hole after a seek past the download: the run decodes ahead by itself', () => {
    // Downloaded to frame 2000 (~52 s); playing at 300 s, decoded to 320 s.
    const t = streamTrack({ count: 2000 }, { now: 300, decodedTo: 320 });
    expect(t.toInfo().buffered).toEqual([
      [0, at(2000)],
      [300, 320],
    ]);
  });

  it('is the whole track once it has all downloaded', () => {
    const t = streamTrack({ count: TOTAL_FRAMES, complete: true }, { now: 10, decodedTo: 30 });
    expect(t.toInfo().buffered).toEqual([[0, duration]]);
  });

  it('is clip-relative and clipped to the clip', () => {
    const t = streamTrack({ count: TOTAL_FRAMES, complete: true }, null, { start: 100, end: 160 });
    expect(t.toInfo().buffered).toEqual([[0, 60]]);
  });

  it('is empty before the file has opened', () => {
    const q = new Queue({ tracks: ['a.mp3'], playbackMethod: 'STREAMING' });
    expect(q.currentTrack?.buffered).toEqual([]);
  });
});
