// ---------------------------------------------------------------------------
// Tests for queue options: preloadNumTracks, playbackMethod, playbackRate
// ---------------------------------------------------------------------------

import { describe, it, expect, vi } from 'vitest';
import { Queue } from '../../src/Queue';
import { Track } from '../../src/Track';
import type { TrackQueueRef } from '../../src/Track';
import type { MockAudioElement } from '../setup';
import { advanceTime } from '../setup';
import { playersFor, setFakeDuration } from '../fakeStreaming';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function tracksOf(q: Queue): Track[] {
  return (q as unknown as { _tracks: Track[] })._tracks;
}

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

const flush = async () => {
  for (let i = 0; i < 4; i++) await Promise.resolve();
};

// ---------------------------------------------------------------------------
// Feature 1: preloadNumTracks
// ---------------------------------------------------------------------------

describe('preloadNumTracks', () => {
  it('defaults to 1: the next track, all gapless playback needs', () => {
    const q = new Queue({ tracks: ['a.mp3', 'b.mp3', 'c.mp3', 'd.mp3'] });
    expect(q.preloadNumTracks).toBe(1);
  });

  it('accepts custom preloadNumTracks via options', () => {
    const q = new Queue({ tracks: ['a.mp3'], preloadNumTracks: 5 });
    expect(q.preloadNumTracks).toBe(5);
  });

  it('clamps negative values to 0', () => {
    const q = new Queue({ tracks: ['a.mp3'], preloadNumTracks: -3 });
    expect(q.preloadNumTracks).toBe(0);
  });

  it('preloadNumTracks: 0 — no preloading on play', async () => {
    const q = new Queue({ tracks: ['a.mp3', 'b.mp3', 'c.mp3'], preloadNumTracks: 0 });
    q.play();
    await flush();
    expect(q.currentTrack?.isPlaying).toBe(true);
    const tracks = tracksOf(q);
    expect(tracks[1].isBufferLoaded).toBe(false);
    expect(playersFor('b.mp3')).toHaveLength(0);
    expect(playersFor('c.mp3')).toHaveLength(0);
  });

  it('preloadNumTracks: 1 — only 1 track ahead', async () => {
    const onDebug = vi.fn();
    const q = new Queue({ tracks: ['a.mp3', 'b.mp3', 'c.mp3'], preloadNumTracks: 1, onDebug });
    q.play();
    await flush();
    const tracks = tracksOf(q);
    // Well past the speculative-load threshold: still only the next one.
    advanceTime(60);
    q.onPreloadReady(tracks[0]);
    await flush();
    expect(tracks[1].isBufferLoaded).toBe(true);
    expect(tracks[2].isBufferLoaded).toBe(false);
    expect(playersFor('c.mp3')).toHaveLength(0);
    const debugCalls = onDebug.mock.calls.map((c) => c[0] as string);
    expect(debugCalls.some((m) => m.includes('_preloadAhead'))).toBe(true);
  });

  it('runtime setter works', () => {
    const q = new Queue({ tracks: ['a.mp3'], preloadNumTracks: 2 });
    expect(q.preloadNumTracks).toBe(2);
    q.preloadNumTracks = 5;
    expect(q.preloadNumTracks).toBe(5);
  });

  it('runtime setter clamps negative to 0', () => {
    const q = new Queue({ tracks: ['a.mp3'] });
    q.preloadNumTracks = -10;
    expect(q.preloadNumTracks).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Feature 2: playbackMethod
// ---------------------------------------------------------------------------

describe('playbackMethod', () => {
  it('defaults to STREAMING', async () => {
    const q = new Queue({ tracks: ['a.mp3'] });
    expect(q.playbackMethod).toBe('STREAMING');
    q.play();
    await flush();
    expect(q.currentTrack?.playbackType).toBe('WEBAUDIO');
    expect(q.currentTrack?.machineState).toBe('streaming');
    expect(playersFor('a.mp3')).toHaveLength(1);
  });

  it('can be set to HTML5_ONLY: plays on an <audio> element', async () => {
    const q = new Queue({ tracks: ['a.mp3'], playbackMethod: 'HTML5_ONLY' });
    expect(q.playbackMethod).toBe('HTML5_ONLY');
    q.play();
    await flush();
    const t = tracksOf(q)[0];
    expect(t.playbackType).toBe('HTML5');
    expect(t.machineState).toBe('html5');
    expect((t.audio as unknown as MockAudioElement).play).toHaveBeenCalled();
    expect(playersFor('a.mp3')).toHaveLength(0);
  });

  it.each(['HYBRID', 'WEBAUDIO_ONLY'] as const)(
    "deprecated '%s' plays as STREAMING, with a debug note",
    async (method) => {
      const debug: string[] = [];
      const q = new Queue({
        tracks: ['a.mp3'],
        playbackMethod: method,
        onDebug: (m) => debug.push(m),
      });
      expect(q.playbackMethod).toBe('STREAMING');
      expect(debug.some((m) => m.includes(`'${method}' is deprecated`))).toBe(true);
      q.play();
      await flush();
      const t = tracksOf(q)[0];
      expect(t.playbackType).toBe('WEBAUDIO');
      expect(t.machineState).toBe('streaming');
      expect(t.audio).toBeNull();
      expect(playersFor('a.mp3')).toHaveLength(1);
    }
  );
});

// ---------------------------------------------------------------------------
// Feature 3: playbackRate (HTML5_ONLY; STREAMING plays at rate 1, see
// streaming-queue.test.ts)
// ---------------------------------------------------------------------------

describe('playbackRate', () => {
  it('defaults to 1', () => {
    const q = new Queue({ tracks: ['a.mp3'] });
    expect(q.playbackRate).toBe(1);
  });

  it('accepts initial playbackRate via options', () => {
    const q = new Queue({ tracks: ['a.mp3'], playbackMethod: 'HTML5_ONLY', playbackRate: 1.5 });
    expect(q.playbackRate).toBe(1.5);
  });

  it('clamps low values to 0.25', () => {
    const q = new Queue({ tracks: ['a.mp3'], playbackMethod: 'HTML5_ONLY', playbackRate: 0 });
    expect(q.playbackRate).toBe(0.25);
  });

  it('clamps high values to 4.0', () => {
    const q = new Queue({ tracks: ['a.mp3'], playbackMethod: 'HTML5_ONLY', playbackRate: 100 });
    expect(q.playbackRate).toBe(4);
  });

  it('setPlaybackRate updates getter', () => {
    const q = new Queue({ tracks: ['a.mp3'], playbackMethod: 'HTML5_ONLY' });
    q.setPlaybackRate(2);
    expect(q.playbackRate).toBe(2);
  });

  it('setPlaybackRate clamps to range', () => {
    const q = new Queue({ tracks: ['a.mp3'], playbackMethod: 'HTML5_ONLY' });
    q.setPlaybackRate(0);
    expect(q.playbackRate).toBe(0.25);
    q.setPlaybackRate(100);
    expect(q.playbackRate).toBe(4);
  });

  it('rate applied to HTML5 audio.playbackRate', () => {
    const q = new Queue({ tracks: ['a.mp3'], playbackMethod: 'HTML5_ONLY', playbackRate: 2 });
    q.play();
    const audio0 = tracksOf(q)[0].audio as unknown as MockAudioElement;
    expect(audio0.playbackRate).toBe(2);
  });

  it('setPlaybackRate applies to current track HTML5 audio', () => {
    const q = new Queue({ tracks: ['a.mp3'], playbackMethod: 'HTML5_ONLY' });
    q.play();
    q.setPlaybackRate(1.5);
    const audio0 = tracksOf(q)[0].audio as unknown as MockAudioElement;
    expect(audio0.playbackRate).toBe(1.5);
  });

  it('playbackRate in TrackInfo snapshot', () => {
    const q = new Queue({ tracks: ['a.mp3'], playbackMethod: 'HTML5_ONLY', playbackRate: 2.5 });
    const info = q.currentTrack;
    expect(info).toBeDefined();
    expect(info!.playbackRate).toBe(2.5);
  });

  it('Track.setPlaybackRate updates the <audio> element', () => {
    const q = makeQueue({ playbackMethod: 'HTML5_ONLY', playbackRate: 1 });
    const t = new Track({ trackUrl: 'test.mp3', queue: q });
    t.play();
    t.setPlaybackRate(2);
    expect((t.audio as unknown as MockAudioElement).playbackRate).toBe(2);
    t.destroy();
  });

  describe('_computeTrackEndTime (STREAMING)', () => {
    const endTimeOf = (q: Queue, t: Track) =>
      (
        q as unknown as { _computeTrackEndTime: (t: Track) => number | null }
      )._computeTrackEndTime.call(q, t);

    it('scheduled path: the scheduled start plus the duration', () => {
      setFakeDuration('a.mp3', 100);
      const q = new Queue({ tracks: ['a.mp3', 'b.mp3'] });
      const tracks = tracksOf(q);
      tracks[0].preload();
      advanceTime(5);
      expect(tracks[0].scheduleGaplessStart(5)).toBe(true);
      expect(endTimeOf(q, tracks[0])).toBeCloseTo(105, 3);
    });

    it('pause/resume of a gapless-started track: end time follows the resumed anchor, not the stale scheduled start', () => {
      // Regression: a track started via scheduleGaplessStart kept its
      // scheduledStartContextTime after pause/resume, so the next track was
      // scheduled at scheduledStart + duration — a time that falls mid-track
      // once the pause shifted real playback later. Both tracks then played
      // simultaneously from that point.
      setFakeDuration('a.mp3', 100);
      const q = new Queue({ tracks: ['a.mp3', 'b.mp3'] });
      const tracks = tracksOf(q);
      tracks[0].preload();

      advanceTime(5);
      expect(tracks[0].scheduleGaplessStart(5)).toBe(true); // gapless start at ctx=5, dur=100
      advanceTime(25); // position 25 @ ctx 30
      tracks[0].pause();
      advanceTime(40); // paused for 40s → ctx 70
      tracks[0].play(); // resume from 25 @ ctx 70
      expect(tracks[0].scheduledStartContextTime).toBeNull();

      // Correct: 70 + (100 - 25) = 145. The stale scheduled-start math gave
      // 5 + 100 = 105 — i.e. the next track started 40s (the pause duration)
      // before this one actually ends.
      expect(endTimeOf(q, tracks[0])).toBeCloseTo(145, 3);
      q.destroy();
    });
  });
});
