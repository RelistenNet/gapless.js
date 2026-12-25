// ---------------------------------------------------------------------------
// Queue class integration tests
//
// Tests the full Queue public API using mocked audio infrastructure.
// Verifies callbacks, state transitions, track management, and preloading.
//
// STREAMING (the default) runs on the fake streaming player (tests/fakeStreaming):
// a preloaded track is ready at once, a playing one knows its end at once, and
// positions follow the mock AudioContext clock (advanceTime). HTML5_ONLY tests
// drive the <audio> element mocks directly.
// ---------------------------------------------------------------------------

import { describe, it, expect, vi } from 'vitest';
import { Queue } from '../../src/Queue';
import type { Track } from '../../src/Track';
import type { TrackInfo } from '../../src/types';
import { MockAudioContext, MockAudioElement, advanceTime, mockFetchSuccess } from '../setup';
import { playersFor, setFakeDuration } from '../fakeStreaming';
import type { FakePlayer } from '../fakeStreaming';
import { _streamingDeps } from '../../src/engines/StreamingEngine';
import { _resetAudioContext } from '../../src/utils/audioContext';

const SR = 44100;

type InternalQueue = { _tracks: Track[]; _scheduledNextIndex: number | null };

function internal(q: Queue): InternalQueue {
  return q as unknown as InternalQueue;
}

/** The <audio> element mock of an HTML5 track. */
function audioOf(q: Queue, i: number): MockAudioElement {
  const a = internal(q)._tracks[i].audio;
  if (!a) throw new Error(`track ${i} has no <audio> element`);
  return a as unknown as MockAudioElement;
}

/** The newest fake streaming player for `url`. */
function player(url: string): FakePlayer {
  const ps = playersFor(url);
  if (ps.length === 0) throw new Error(`no fake player for ${url}`);
  return ps[ps.length - 1];
}

/** Context times (seconds) `url`'s players were told to start at (null: now). */
function playStarts(url: string): Array<number | null> {
  return playersFor(url)
    .flatMap((p) => p.calls)
    .filter((c) => c.op === 'play')
    .map((c) => (c.arg === null ? null : (c.arg as number) / SR));
}

/** Let queued microtasks (track callbacks, queue notifications) run. */
async function flush(n = 4): Promise<void> {
  for (let i = 0; i < n; i++) await Promise.resolve();
}

/** Tweak each fake player made for `url` as it is created (before its first prepare). */
function onPlayerFor(url: string, fn: (p: FakePlayer) => void): void {
  const make = _streamingDeps.createPlayer;
  _streamingDeps.createPlayer = (o) => {
    const p = make(o);
    const fake = p as unknown as FakePlayer;
    if (fake.source.url === url) fn(fake);
    return p;
  };
}

describe('Queue construction', () => {
  it('creates with empty tracks array', () => {
    const q = new Queue();
    expect(q.tracks).toHaveLength(0);
    expect(q.currentTrackIndex).toBe(0);
    expect(q.isPlaying).toBe(false);
    expect(q.isPaused).toBe(false);
  });

  it('creates with initial tracks', () => {
    const q = new Queue({ tracks: ['a.mp3', 'b.mp3', 'c.mp3'] });
    expect(q.tracks).toHaveLength(3);
  });

  it('respects playbackMethod option', () => {
    const q = new Queue({ playbackMethod: 'HTML5_ONLY' });
    expect(q.playbackMethod).toBe('HTML5_ONLY');
  });

  it('applies initial volume to all tracks', () => {
    const q = new Queue({ tracks: ['a.mp3', 'b.mp3'] });
    for (const t of q.tracks) {
      expect(t.volume).toBe(1);
    }
  });
});

describe('Queue play/pause/toggle', () => {
  it('play() transitions to playing state', () => {
    const q = new Queue({ tracks: ['a.mp3'] });
    q.play();
    expect(q.isPlaying).toBe(true);
  });

  it('pause() transitions to paused state', () => {
    const q = new Queue({ tracks: ['a.mp3'] });
    q.play();
    q.pause();
    expect(q.isPaused).toBe(true);
    expect(q.isPlaying).toBe(false);
  });

  it('togglePlayPause toggles between playing and paused', () => {
    const q = new Queue({ tracks: ['a.mp3'] });
    q.play();
    expect(q.isPlaying).toBe(true);
    q.togglePlayPause();
    expect(q.isPaused).toBe(true);
    q.togglePlayPause();
    expect(q.isPlaying).toBe(true);
  });

  it('play() on empty queue does nothing', () => {
    const q = new Queue();
    expect(() => q.play()).not.toThrow();
  });
});

describe('Queue navigation', () => {
  it('next() advances currentTrackIndex', () => {
    const q = new Queue({ tracks: ['a.mp3', 'b.mp3', 'c.mp3'] });
    q.play();
    q.next();
    expect(q.currentTrackIndex).toBe(1);
  });

  it('next() does not advance past last track', () => {
    const q = new Queue({ tracks: ['a.mp3', 'b.mp3'] });
    q.play();
    q.next(); // → 1
    q.next(); // stays at 1 (last)
    expect(q.currentTrackIndex).toBe(1);
  });

  it('previous() decrements currentTrackIndex', () => {
    const q = new Queue({ tracks: ['a.mp3', 'b.mp3', 'c.mp3'] });
    q.gotoTrack(2, true);
    q.previous();
    expect(q.currentTrackIndex).toBe(1);
  });

  it('previous() does not go below 0', () => {
    const q = new Queue({ tracks: ['a.mp3', 'b.mp3'] });
    q.play();
    q.previous();
    expect(q.currentTrackIndex).toBe(0);
  });

  it('previous() restarts current track if currentTime > 8s', () => {
    const q = new Queue({ tracks: ['a.mp3', 'b.mp3'] });
    q.gotoTrack(1, true);
    q.seek(30);
    expect(q.currentTrack?.currentTime).toBe(30);
    q.previous();
    // Seeks to 0 instead of changing track
    expect(q.currentTrackIndex).toBe(1);
    expect(q.currentTrack?.currentTime).toBe(0);
    expect(q.isPlaying).toBe(true);
  });

  it('gotoTrack() jumps to correct index', () => {
    const q = new Queue({ tracks: ['a.mp3', 'b.mp3', 'c.mp3'] });
    q.gotoTrack(2, false);
    expect(q.currentTrackIndex).toBe(2);
  });

  it('gotoTrack() ignores out-of-range index', () => {
    const q = new Queue({ tracks: ['a.mp3'] });
    q.gotoTrack(99, false);
    expect(q.currentTrackIndex).toBe(0);
  });
});

describe('Queue track management', () => {
  it('addTrack() appends a new track', () => {
    const q = new Queue({ tracks: ['a.mp3'] });
    q.addTrack('b.mp3');
    expect(q.tracks).toHaveLength(2);
    expect(q.tracks[1].trackUrl).toBe('b.mp3');
  });

  it('addTrack() with metadata stores metadata', () => {
    const q = new Queue();
    q.addTrack('a.mp3', { metadata: { title: 'Track A' } });
    expect(q.tracks[0].metadata?.title).toBe('Track A');
  });

  it('removeTrack() removes by index', () => {
    const q = new Queue({ tracks: ['a.mp3', 'b.mp3', 'c.mp3'] });
    q.removeTrack(1);
    expect(q.tracks).toHaveLength(2);
    expect(q.tracks[1].trackUrl).toBe('c.mp3');
  });

  it('removeTrack() ignores out-of-range', () => {
    const q = new Queue({ tracks: ['a.mp3'] });
    expect(() => q.removeTrack(99)).not.toThrow();
    expect(q.tracks).toHaveLength(1);
  });
});

describe('Queue volume', () => {
  it('setVolume clamps to [0, 1]', () => {
    const q = new Queue({ tracks: ['a.mp3'] });
    q.setVolume(1.5);
    expect(q.volume).toBe(1);
    q.setVolume(-0.5);
    expect(q.volume).toBe(0);
    q.setVolume(0.5);
    expect(q.volume).toBeCloseTo(0.5);
  });

  it('setVolume propagates to all tracks', () => {
    const q = new Queue({ tracks: ['a.mp3', 'b.mp3'] });
    q.setVolume(0.3);
    for (const t of q.tracks) {
      expect(t.volume).toBeCloseTo(0.3);
    }
  });
});

describe('Queue callbacks', () => {
  it('calls onPlayNextTrack when next() is called', () => {
    const onPlayNextTrack = vi.fn();
    const q = new Queue({ tracks: ['a.mp3', 'b.mp3'], onPlayNextTrack });
    q.play();
    q.next();
    expect(onPlayNextTrack).toHaveBeenCalledOnce();
    expect(onPlayNextTrack.mock.calls[0][0].index).toBe(1);
  });

  it('calls onPlayPreviousTrack when previous() is called', () => {
    const onPlayPreviousTrack = vi.fn();
    const q = new Queue({ tracks: ['a.mp3', 'b.mp3'], onPlayPreviousTrack });
    q.gotoTrack(1, true);
    q.previous();
    expect(onPlayPreviousTrack).toHaveBeenCalledOnce();
  });

  it('calls onStartNewTrack for next()', () => {
    const onStartNewTrack = vi.fn();
    const q = new Queue({ tracks: ['a.mp3', 'b.mp3'], onStartNewTrack });
    q.play();
    q.next();
    expect(onStartNewTrack).toHaveBeenCalledOnce();
  });

  it('calls onError when audio errors (HTML5_ONLY element)', () => {
    const onError = vi.fn();
    const q = new Queue({
      tracks: ['a.mp3'],
      onError,
      playbackMethod: 'HTML5_ONLY',
    });
    q.play();
    // Trigger the onerror handler directly
    Object.assign(audioOf(q, 0), { error: { code: 4, message: '' } });
    audioOf(q, 0).onerror?.(new Event('error'));
    expect(onError).toHaveBeenCalledOnce();
  });

  it('calls onError when streaming fails and the track falls back', () => {
    const onError = vi.fn();
    const q = new Queue({ tracks: ['a.mp3'], onError });
    q.play();
    player('a.mp3').fail(new Error('download failed'));
    expect(onError).toHaveBeenCalledOnce();
    expect(String(onError.mock.calls[0][0].message)).toContain('download failed');
    // Still playing, now on an <audio> element
    expect(q.currentTrack?.playbackType).toBe('HTML5');
    expect(q.isPlaying).toBe(true);
  });

  it('calls onEnded when last track ends', async () => {
    const onEnded = vi.fn();
    const q = new Queue({ tracks: ['a.mp3'], onEnded });
    q.play();
    advanceTime(180);
    player('a.mp3').end();
    await flush();
    expect(onEnded).toHaveBeenCalledOnce();
  });
});

describe('Queue currentTrack getter', () => {
  it('returns undefined for empty queue', () => {
    const q = new Queue();
    expect(q.currentTrack).toBeUndefined();
  });

  it('returns TrackInfo for current track', () => {
    const q = new Queue({ tracks: ['a.mp3'] });
    const info = q.currentTrack;
    expect(info).toBeDefined();
    expect(info!.index).toBe(0);
    expect(info!.trackUrl).toBe('a.mp3');
  });
});

describe('Queue destroy', () => {
  it('destroy() does not throw', () => {
    const q = new Queue({ tracks: ['a.mp3', 'b.mp3'] });
    q.play();
    expect(() => q.destroy()).not.toThrow();
  });

  it('tracks array is empty after destroy', () => {
    const q = new Queue({ tracks: ['a.mp3'] });
    q.destroy();
    expect(q.tracks).toHaveLength(0);
  });
});

// An <audio> element can still fire 'ended' after the queue paused (its
// buffered audio drained): the queue moves on but stays paused.
describe('Queue TRACK_ENDED while paused (HTML5_ONLY)', () => {
  const html5 = { playbackMethod: 'HTML5_ONLY' } as const;

  it('queue stays paused when a non-last track ends while paused', async () => {
    const q = new Queue({ tracks: ['a.mp3', 'b.mp3', 'c.mp3'], ...html5 });
    q.play();
    q.pause();
    expect(q.isPaused).toBe(true);

    audioOf(q, 0).simulateEnded();
    await flush();

    expect(q.isPaused).toBe(true);
    expect(q.isPlaying).toBe(false);
  });

  it('index advances to the next track when a track ends while paused', async () => {
    const q = new Queue({ tracks: ['a.mp3', 'b.mp3', 'c.mp3'], ...html5 });
    q.play();
    q.pause();

    audioOf(q, 0).simulateEnded();
    await flush();

    expect(q.currentTrackIndex).toBe(1);
  });

  it('onStartNewTrack is fired with the next track when ended while paused', async () => {
    const onStartNewTrack = vi.fn();
    const q = new Queue({
      tracks: ['a.mp3', 'b.mp3'],
      onStartNewTrack,
      ...html5,
    });
    q.play();
    q.pause();
    onStartNewTrack.mockClear();

    audioOf(q, 0).simulateEnded();
    await flush();

    expect(onStartNewTrack).toHaveBeenCalledOnce();
    expect(onStartNewTrack.mock.calls[0][0].index).toBe(1);
  });

  it('onEnded is called when the last track ends while paused', async () => {
    const onEnded = vi.fn();
    const q = new Queue({ tracks: ['a.mp3'], onEnded, ...html5 });
    q.play();
    q.pause();

    audioOf(q, 0).simulateEnded();
    await flush();

    expect(onEnded).toHaveBeenCalledOnce();
  });

  it('play() after a track ends while paused starts the advanced track', async () => {
    const q = new Queue({ tracks: ['a.mp3', 'b.mp3'], ...html5 });
    q.play();
    q.pause();

    audioOf(q, 0).simulateEnded();
    await flush();
    q.play();

    expect(q.isPlaying).toBe(true);
    expect(q.currentTrackIndex).toBe(1);
    expect(audioOf(q, 1).play).toHaveBeenCalled();
  });

  it('does NOT auto-play onPlayNextTrack when ended while paused', async () => {
    const onPlayNextTrack = vi.fn();
    const q = new Queue({
      tracks: ['a.mp3', 'b.mp3'],
      onPlayNextTrack,
      ...html5,
    });
    q.play();
    q.pause();
    onPlayNextTrack.mockClear();

    audioOf(q, 0).simulateEnded();
    await flush();

    expect(onPlayNextTrack).not.toHaveBeenCalled();
  });
});

describe('Queue onTrackEnded resets finished track', () => {
  it('finished track currentTime resets to 0 after ending', async () => {
    const q = new Queue({ tracks: ['a.mp3', 'b.mp3'] });
    q.play();
    advanceTime(120);
    expect(q.tracks[0].currentTime).toBe(120);

    advanceTime(60);
    player('a.mp3').end();
    await flush();

    expect(q.currentTrackIndex).toBe(1);
    expect(q.tracks[0].currentTime).toBe(0);
  });

  it('finished track stops at once and is idle once the queue has moved on', async () => {
    const q = new Queue({ tracks: ['a.mp3', 'b.mp3'] });
    q.play();
    advanceTime(180);
    player('a.mp3').end();
    // The track stops synchronously; the queue hears about it in a microtask
    expect(q.tracks[0].isPlaying).toBe(false);
    await flush();
    expect(q.tracks[0].machineState).toBe('idle');
    expect(q.tracks[0].isPlaying).toBe(false);
  });

  it('new track starts at currentTime 0 after track transition', async () => {
    const q = new Queue({ tracks: ['a.mp3', 'b.mp3'] });
    q.play();
    advanceTime(180);
    player('a.mp3').end();
    await flush();

    expect(q.currentTrackIndex).toBe(1);
    expect(q.currentTrack?.currentTime).toBe(0);
  });

  it('finished track that was seeked resets its position fields', async () => {
    setFakeDuration('a.mp3', 300);
    const q = new Queue({ tracks: ['a.mp3', 'b.mp3'] });
    q.play();
    q.seek(250);
    expect(internal(q)._tracks[0].seekTarget).toBe(250);
    advanceTime(50);
    player('a.mp3').end();
    await flush();

    expect(q.currentTrackIndex).toBe(1);
    expect(internal(q)._tracks[0].seekTarget).toBe(0);
    expect(internal(q)._tracks[0].currentTime).toBe(0);
  });

  it('finished HTML5_ONLY track goes back to its start', async () => {
    const q = new Queue({
      tracks: ['a.mp3', 'b.mp3'],
      playbackMethod: 'HTML5_ONLY',
    });
    q.play();
    audioOf(q, 0).currentTime = 120;
    audioOf(q, 0).simulateEnded();
    await flush();

    expect(q.currentTrackIndex).toBe(1);
    expect(internal(q)._tracks[0].currentTime).toBe(0);
    // The element is the next track's now.
    expect(audioOf(q, 0).src).toBe('b.mp3');
    expect(q.tracks[0].machineState).toBe('idle');
  });
});

describe('Queue MediaSession pause guard', () => {
  // Bug: Chrome fires the MediaSession 'pause' action when the HTML5 audio
  // element pauses at end-of-track (before 'onended'). Without a guard, this
  // called Queue.pause(), sending the queue to 'paused' before TRACK_ENDED
  // could fire, so the next track never started automatically.
  //
  // happy-dom has no mediaSession, so we test the observable behavior directly:
  // Queue.pause() called while already paused must be a safe no-op that does
  // not corrupt state. This is what the guard prevents Chrome from doing.

  it('calling pause() while already paused does not corrupt state', () => {
    const q = new Queue({ tracks: ['a.mp3', 'b.mp3'] });
    q.play();
    q.pause();
    expect(q.isPaused).toBe(true);

    q.pause();

    expect(q.isPaused).toBe(true);
    expect(q.isPlaying).toBe(false);
  });

  it('TRACK_ENDED after a spurious pause still advances to next track when play() is called', async () => {
    // Sequence: playing → spurious pause (MediaSession) → track ends → play()
    const q = new Queue({
      tracks: ['a.mp3', 'b.mp3'],
      playbackMethod: 'HTML5_ONLY',
    });

    q.play();
    q.pause();
    expect(q.isPaused).toBe(true);
    expect(q.currentTrackIndex).toBe(0);

    audioOf(q, 0).simulateEnded();
    await flush();

    expect(q.currentTrackIndex).toBe(1);
    expect(q.isPaused).toBe(true);

    // User hits Play — should start track 1, not replay track 0
    q.play();
    expect(q.isPlaying).toBe(true);
    expect(q.currentTrackIndex).toBe(1);
    expect(audioOf(q, 1).play).toHaveBeenCalled();
  });
});

describe('Queue media session position updates via onProgress', () => {
  it('onProgress forwards to user callback during playback', () => {
    const spy = vi.fn();
    const q = new Queue({ tracks: ['a.mp3'], onProgress: spy });
    q.play();
    const [a] = internal(q)._tracks;
    q.onProgress(a, { index: 0, currentTime: 10, duration: 120 } as TrackInfo);
    expect(spy).toHaveBeenCalledWith(expect.objectContaining({ currentTime: 10, duration: 120 }));
  });

  it('onProgress ignores reports from non-current tracks', () => {
    const spy = vi.fn();
    const q = new Queue({ tracks: ['a.mp3', 'b.mp3'], onProgress: spy });
    q.play();
    const [, b] = internal(q)._tracks;
    q.onProgress(b, { index: 1, currentTime: 5, duration: 60 } as TrackInfo);
    expect(spy).not.toHaveBeenCalled();
  });
});

describe('Queue gapless transition progress', () => {
  // Bug: when a track started via scheduleGaplessStart became active,
  // onProgress was never called because startProgressLoop() wasn't invoked
  // in the gapless branch of onTrackEnded.

  it('startProgressLoop() is called on the next track after a gapless transition', async () => {
    const q = new Queue({ tracks: ['a.mp3', 'b.mp3'] });
    q.play();
    expect(internal(q)._scheduledNextIndex).toBe(1);

    const loopSpy = vi.spyOn(internal(q)._tracks[1], 'startProgressLoop');

    advanceTime(180);
    player('a.mp3').end();
    await flush();

    expect(q.currentTrackIndex).toBe(1);
    expect(loopSpy).toHaveBeenCalledOnce();
  });

  it('playbackType of gaplessly-started track is WEBAUDIO', () => {
    const q = new Queue({ tracks: ['a.mp3', 'b.mp3'] });
    q.play();
    expect(internal(q)._scheduledNextIndex).toBe(1);
    expect(q.tracks[1].playbackType).toBe('WEBAUDIO');
    expect(q.tracks[1].machineState).toBe('streaming');
  });
});

describe('Queue pause after gapless transition reports correct state', () => {
  it('onProgress reports isPaused=true after pausing a gaplessly-started track', async () => {
    const progressSpy = vi.fn();
    const q = new Queue({
      tracks: ['a.mp3', 'b.mp3'],
      onProgress: progressSpy,
    });
    q.play();
    expect(internal(q)._scheduledNextIndex).toBe(1);

    advanceTime(180);
    player('a.mp3').end();
    await flush();

    expect(q.currentTrackIndex).toBe(1);
    expect(q.tracks[1].playbackType).toBe('WEBAUDIO');

    progressSpy.mockClear();
    q.pause();
    await flush();

    const lastCall = progressSpy.mock.calls[progressSpy.mock.calls.length - 1]?.[0];
    expect(lastCall).toBeDefined();
    expect(lastCall.isPaused).toBe(true);
    expect(lastCall.isPlaying).toBe(false);
  });
});

describe('Queue pause/resume after gapless transition', () => {
  // Regression: two tracks audible simultaneously after pause/resume.
  //
  // Real-world sequence (Relisten, GD 6/3/76): track 9 started via gapless
  // scheduling; the user paused and resumed; the next track was scheduled
  // from track 9's stale scheduled start, not its resumed position, so it
  // started mid-way through track 9. Both played at once.

  it('reschedules the next track from the resumed position, not the stale scheduled start', async () => {
    setFakeDuration('b.mp3', 200);
    setFakeDuration('c.mp3', 150);
    const q = new Queue({ tracks: ['a.mp3', 'b.mp3', 'c.mp3'] });
    q.play();
    expect(playStarts('b.mp3')).toEqual([180]);

    // Track 0 ends → gapless takeover, track 1 (started at ctx 180) is current
    advanceTime(180);
    player('a.mp3').end();
    await flush();
    expect(q.currentTrackIndex).toBe(1);

    advanceTime(50); // track 1 at 50 (ctx 230)
    expect(q.currentTrack?.currentTime).toBe(50);
    q.pause();
    advanceTime(30); // paused for 30 s (ctx 260)
    q.play(); // resume from 50 at ctx 260

    // Track 2 must start where track 1 now ends: 260 + (200 - 50) = 410.
    // The stale scheduled start would give 180 + 200 = 380: 30 s of overlap.
    expect(internal(q)._scheduledNextIndex).toBe(2);
    const when = internal(q)._tracks[2].scheduledStartContextTime;
    expect(when).not.toBeNull();
    expect(when!).toBeCloseTo(410, 3);
    expect(playStarts('c.mp3').at(-1)).toBeCloseTo(410, 3);
  });

  it('a gapless-started track has no scheduled start once current, nor after pause', async () => {
    setFakeDuration('b.mp3', 200);
    const q = new Queue({ tracks: ['a.mp3', 'b.mp3'] });
    q.play();
    expect(internal(q)._tracks[1].scheduledStartContextTime).toBe(180);

    advanceTime(180);
    player('a.mp3').end();
    await flush();
    expect(q.currentTrackIndex).toBe(1);
    expect(internal(q)._tracks[1].scheduledStartContextTime).toBeNull();

    advanceTime(10);
    q.pause();
    expect(internal(q)._tracks[1].scheduledStartContextTime).toBeNull();
    expect(q.currentTrack?.currentTime).toBe(10);
  });
});

describe('Queue seek cancels stale gapless schedule', () => {
  it('seek() cancels a scheduled gapless start on the next track and reschedules it', () => {
    setFakeDuration('a.mp3', 300);
    const q = new Queue({ tracks: ['a.mp3', 'b.mp3'] });
    q.play();

    expect(internal(q)._scheduledNextIndex).toBe(1);
    expect(internal(q)._tracks[1].scheduledStartContextTime).toBe(300);

    q.seek(295);

    // Rescheduled (both tracks are still ready) at the new end: now + 5 s
    expect(internal(q)._scheduledNextIndex).toBe(1);
    const newStart = internal(q)._tracks[1].scheduledStartContextTime;
    expect(newStart).not.toBeNull();
    expect(newStart!).toBeCloseTo(5, 3);
  });

  it('seek() reschedules gapless on the next track with updated timing', () => {
    setFakeDuration('a.mp3', 300);
    const q = new Queue({ tracks: ['a.mp3', 'b.mp3'] });
    q.play();

    const oldStart = internal(q)._tracks[1].scheduledStartContextTime;
    expect(oldStart).not.toBeNull();

    q.seek(295);

    const newStart = internal(q)._tracks[1].scheduledStartContextTime;
    expect(newStart).not.toBeNull();
    expect(newStart!).toBeLessThan(oldStart!);
  });

  it('seek() cancels the old start on the next track before scheduling the new one', async () => {
    setFakeDuration('a.mp3', 300);
    const q = new Queue({ tracks: ['a.mp3', 'b.mp3'] });
    q.play();
    expect(q.tracks[1].machineState).toBe('streaming');

    q.seek(295);
    await flush();

    const ops = player('b.mp3').calls.map((c) => c.op);
    // play at 300, pause (cancel), play at 5
    expect(ops.slice(ops.indexOf('play'))).toEqual(['play', 'pause', 'play']);
    expect(playStarts('b.mp3')).toEqual([300, 5]);
    expect(q.tracks[1].machineState).toBe('streaming');
  });

  it('seek() with no scheduled gapless is a safe no-op', () => {
    // preloadNumTracks 0: the next track is never ready, so nothing is scheduled
    const q = new Queue({ tracks: ['a.mp3', 'b.mp3'], preloadNumTracks: 0 });
    q.play();

    expect(internal(q)._scheduledNextIndex).toBeNull();
    expect(() => q.seek(10)).not.toThrow();
    expect(internal(q)._scheduledNextIndex).toBeNull();
    expect(q.currentTrack?.currentTime).toBe(10);
  });

  it('seek() on last track with no next track is a safe no-op', () => {
    setFakeDuration('a.mp3', 300);
    const q = new Queue({ tracks: ['a.mp3'] });
    q.play();

    expect(() => q.seek(200)).not.toThrow();
    expect(q.currentTrack?.currentTime).toBe(200);
  });
});

describe('Queue pause cancels stale gapless schedule', () => {
  it('pause() cancels the scheduled gapless start on the next track', () => {
    setFakeDuration('a.mp3', 300);
    const q = new Queue({ tracks: ['a.mp3', 'b.mp3'] });
    q.play();

    expect(internal(q)._scheduledNextIndex).toBe(1);
    expect(internal(q)._tracks[1].scheduledStartContextTime).not.toBeNull();

    q.pause();

    expect(internal(q)._scheduledNextIndex).toBeNull();
    expect(internal(q)._tracks[1].scheduledStartContextTime).toBeNull();
    expect(internal(q)._tracks[1].isPlaying).toBe(false);
  });

  it('pause() then play() reschedules gapless for the next track', () => {
    setFakeDuration('a.mp3', 300);
    const q = new Queue({ tracks: ['a.mp3', 'b.mp3'] });
    q.play();

    expect(internal(q)._scheduledNextIndex).toBe(1);
    advanceTime(10);
    q.pause();
    expect(internal(q)._scheduledNextIndex).toBeNull();
    expect(internal(q)._tracks[1].scheduledStartContextTime).toBeNull();

    advanceTime(20); // ctx 30, track 0 still at 10
    q.play();
    expect(internal(q)._scheduledNextIndex).toBe(1);
    // 290 s left from ctx 30
    expect(internal(q)._tracks[1].scheduledStartContextTime).toBeCloseTo(320, 3);
  });

  it('pause() with no scheduled gapless is a safe no-op', () => {
    const q = new Queue({ tracks: ['a.mp3', 'b.mp3'], preloadNumTracks: 0 });
    q.play();

    expect(internal(q)._scheduledNextIndex).toBeNull();

    expect(() => q.pause()).not.toThrow();
    expect(q.isPaused).toBe(true);
  });
});

describe('Queue next/previous/gotoTrack cancel stale gapless schedule', () => {
  it('next() cancels all scheduled gapless starts', () => {
    setFakeDuration('a.mp3', 300);
    const q = new Queue({ tracks: ['a.mp3', 'b.mp3', 'c.mp3'] });
    q.play();

    expect(internal(q)._scheduledNextIndex).toBe(1);

    q.next();

    expect(internal(q)._scheduledNextIndex).not.toBe(1);
    expect(internal(q)._tracks[1].scheduledStartContextTime).toBeNull();
  });

  it('next() plays the previously-scheduled track now, not at its scheduled time', () => {
    setFakeDuration('a.mp3', 300);
    const q = new Queue({ tracks: ['a.mp3', 'b.mp3', 'c.mp3'] });
    q.play();

    expect(q.tracks[1].machineState).toBe('streaming');

    q.next();

    expect(q.currentTrackIndex).toBe(1);
    expect(q.isPlaying).toBe(true);
    expect(q.tracks[1].isPlaying).toBe(true);
    // Scheduled at 300, then started now
    expect(playStarts('b.mp3')).toEqual([300, null]);
    expect(q.tracks[0].machineState).toBe('idle');
  });

  it('previous() cancels all scheduled gapless starts', () => {
    setFakeDuration('a.mp3', 300);
    const q = new Queue({ tracks: ['a.mp3', 'b.mp3', 'c.mp3'] });
    q.play();

    expect(internal(q)._scheduledNextIndex).toBe(1);

    // At 0 s, previous() on the first track restarts it
    q.previous();

    expect(internal(q)._scheduledNextIndex).not.toBe(1);
    expect(internal(q)._tracks[1].scheduledStartContextTime).toBeNull();
  });

  it('gotoTrack() cancels all scheduled gapless starts', () => {
    setFakeDuration('a.mp3', 300);
    const q = new Queue({ tracks: ['a.mp3', 'b.mp3', 'c.mp3'] });
    q.play();

    expect(internal(q)._scheduledNextIndex).toBe(1);

    q.gotoTrack(2, true);

    expect(internal(q)._scheduledNextIndex).not.toBe(1);
    expect(q.currentTrackIndex).toBe(2);
  });

  it('gotoTrack() resets the previously-scheduled track to idle and unloads it', () => {
    setFakeDuration('a.mp3', 300);
    const q = new Queue({ tracks: ['a.mp3', 'b.mp3', 'c.mp3'] });
    q.play();

    expect(q.tracks[1].machineState).toBe('streaming');
    expect(q.tracks[1].webAudioLoadingState).toBe('LOADED');

    q.gotoTrack(2, true);

    // Behind the current track now, outside the preload window: released too.
    expect(q.tracks[1].machineState).toBe('idle');
    expect(q.tracks[1].webAudioLoadingState).toBe('NONE');
    expect(player('b.mp3').destroyed).toBe(true);
  });

  it('gotoTrack(_, false) cancels gapless without playing', () => {
    setFakeDuration('a.mp3', 300);
    const q = new Queue({ tracks: ['a.mp3', 'b.mp3', 'c.mp3'] });
    q.play();

    expect(internal(q)._scheduledNextIndex).toBe(1);

    q.gotoTrack(2, false);

    expect(internal(q)._scheduledNextIndex).not.toBe(1);
    expect(q.currentTrackIndex).toBe(2);
    expect(q.isPlaying).toBe(false);
    expect(q.tracks.every((t) => !t.isPlaying)).toBe(true);
  });

  it('next() with no scheduled gapless is a safe no-op', () => {
    const q = new Queue({
      tracks: ['a.mp3', 'b.mp3', 'c.mp3'],
      preloadNumTracks: 0,
    });
    q.play();

    expect(internal(q)._scheduledNextIndex).toBeNull();

    expect(() => q.next()).not.toThrow();
    expect(q.currentTrackIndex).toBe(1);
  });

  it('gotoTrack() on single-track queue with no schedule is a safe no-op', () => {
    const q = new Queue({ tracks: ['a.mp3'] });
    q.play();

    expect(() => q.gotoTrack(0, true)).not.toThrow();
    expect(q.isPlaying).toBe(true);
  });
});

describe('Queue track states', () => {
  it('a preloaded (ready) track plays when gone to', () => {
    const q = new Queue({ tracks: ['a.mp3', 'b.mp3'] });
    q.gotoTrack(0); // paused: preloads track 1
    expect(q.tracks[1].machineState).toBe('streaming:ready');

    q.gotoTrack(1, true);
    expect(q.tracks[1].machineState).toBe('streaming');
    expect(q.tracks[1].isPlaying).toBe(true);
    expect(q.isPlaying).toBe(true);
  });

  it('deactivate() from html5 puts track in idle (HTML5_ONLY)', () => {
    const q = new Queue({
      tracks: ['a.mp3', 'b.mp3'],
      playbackMethod: 'HTML5_ONLY',
    });
    q.play();
    expect(q.tracks[0].machineState).toBe('html5');
    q.next();
    expect(q.tracks[0].machineState).toBe('idle');
    expect(q.tracks[1].machineState).toBe('html5');
  });

  it('deactivate() from streaming puts track in idle', () => {
    const q = new Queue({ tracks: ['a.mp3', 'b.mp3'] });
    q.play();
    expect(q.tracks[0].machineState).toBe('streaming');
    q.next();
    expect(q.tracks[0].machineState).toBe('idle');
  });
});

describe('Queue preloading', () => {
  it('does not start the current track over HTTP in HTML5_ONLY mode', () => {
    // HTML5_ONLY plays on the element: nothing is fetched or streamed.
    const fetchSpy = mockFetchSuccess();
    const q = new Queue({
      tracks: ['a.mp3', 'b.mp3'],
      playbackMethod: 'HTML5_ONLY',
    });
    q.play();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(playersFor('a.mp3')).toHaveLength(0);
    expect(playersFor('b.mp3')).toHaveLength(0);
  });

  it('next track is loaded after play()', () => {
    const q = new Queue({ tracks: ['a.mp3', 'b.mp3'] });
    q.play();
    expect(q.tracks[1].webAudioLoadingState).toBe('LOADED');
    expect(internal(q)._tracks[1].isBufferLoaded).toBe(true);
  });

  it('a next track that fails to prepare falls back to HTML5 and reports the error', () => {
    onPlayerFor('b.mp3', (p) => (p.failNextPrepare = new Error('download failed')));
    const onError = vi.fn();
    const q = new Queue({ tracks: ['a.mp3', 'b.mp3'], onError });
    q.play();

    expect(onError).toHaveBeenCalledOnce();
    expect(q.tracks[1].playbackType).toBe('HTML5');
    expect(internal(q)._tracks[1].isBufferLoaded).toBe(false);
    // Nothing can be scheduled against an element
    expect(internal(q)._scheduledNextIndex).toBeNull();
  });

  it('track 1 plays via HTML5 after its streaming failed, when track 0 ends', async () => {
    onPlayerFor('b.mp3', (p) => (p.failNextPrepare = new Error('download failed')));
    const onStartNewTrack = vi.fn();
    const q = new Queue({ tracks: ['a.mp3', 'b.mp3'], onStartNewTrack });
    q.play();
    onStartNewTrack.mockClear();

    advanceTime(180);
    player('a.mp3').end();
    await flush();

    expect(onStartNewTrack).toHaveBeenCalledOnce();
    expect(q.currentTrackIndex).toBe(1);
    expect(q.isPlaying).toBe(true);
    expect(audioOf(q, 1).play).toHaveBeenCalled();
  });

  it('gapless scheduling fires when both tracks are ready', () => {
    const q = new Queue({ tracks: ['a.mp3', 'b.mp3'] });
    q.play();
    expect(internal(q)._tracks[0].isBufferLoaded).toBe(true);
    expect(internal(q)._tracks[1].isBufferLoaded).toBe(true);
    expect(internal(q)._scheduledNextIndex).toBe(1);
    expect(playStarts('b.mp3')).toEqual([180]);
  });

  it('preloads at most preloadNumTracks (2) beyond current once past the speculative-load threshold', async () => {
    const q = new Queue({
      tracks: ['a.mp3', 'b.mp3', 'c.mp3', 'd.mp3', 'e.mp3'],
      preloadNumTracks: 2,
    });
    q.play();
    const tracks = internal(q)._tracks;
    // Below the threshold only the immediate next track loads
    expect(tracks[1].isBufferLoaded).toBe(true);
    expect(tracks[2].isBufferLoaded).toBe(false);

    advanceTime(20); // past min(180 * 0.2, 15)
    await vi.waitFor(() => expect(tracks[2].isBufferLoaded).toBe(true));
    expect(tracks[1].isBufferLoaded).toBe(true);
    expect(tracks[3].isBufferLoaded).toBe(false);
    expect(tracks[4].isBufferLoaded).toBe(false);
    expect(playersFor('d.mp3')).toHaveLength(0);
  });

  it('preloads next tracks after advancing via next()', async () => {
    const q = new Queue({
      tracks: ['a.mp3', 'b.mp3', 'c.mp3', 'd.mp3', 'e.mp3'],
      preloadNumTracks: 2,
    });
    q.play();
    const tracks = internal(q)._tracks;
    advanceTime(20);
    await vi.waitFor(() => expect(tracks[2].isBufferLoaded).toBe(true));

    q.next();
    advanceTime(20);
    await vi.waitFor(() => expect(tracks[3].isBufferLoaded).toBe(true));
    expect(tracks[2].isBufferLoaded).toBe(true);
    expect(tracks[4].isBufferLoaded).toBe(false);
  });

  it('going back triggers preloading of tracks ahead of the new position', async () => {
    const q = new Queue({
      tracks: ['a.mp3', 'b.mp3', 'c.mp3', 'd.mp3', 'e.mp3'],
      preloadNumTracks: 2,
    });
    q.play();
    q.gotoTrack(3, true);
    const tracks = internal(q)._tracks;
    q.gotoTrack(1, true);
    // The immediate next loads at once…
    expect(tracks[2].isBufferLoaded).toBe(true);
    // …the one after once track 1 is past the speculative-load threshold
    advanceTime(20);
    await vi.waitFor(() => expect(tracks[3].isBufferLoaded).toBe(true));
    expect(tracks[4].isBufferLoaded).toBe(false);
  });

  it('previous() from paused state triggers preloading', () => {
    const q = new Queue({
      tracks: ['a.mp3', 'b.mp3', 'c.mp3', 'd.mp3', 'e.mp3'],
    });
    q.play();
    q.gotoTrack(3, true);
    q.pause();
    const tracks = internal(q)._tracks;
    q.previous(); // → track 2
    expect(q.currentTrackIndex).toBe(2);
    expect(tracks[3].isBufferLoaded).toBe(true);
  });

  it('gotoTrack() without playImmediately triggers preloading', () => {
    const q = new Queue({
      tracks: ['a.mp3', 'b.mp3', 'c.mp3', 'd.mp3', 'e.mp3'],
    });
    q.gotoTrack(2);
    const tracks = internal(q)._tracks;
    expect(tracks[3].isBufferLoaded).toBe(true);
    expect(tracks[4].isBufferLoaded).toBe(false);
  });

  it('next() on preloaded track transitions to playing state', () => {
    const onStartNewTrack = vi.fn();
    const q = new Queue({
      tracks: ['a.mp3', 'b.mp3', 'c.mp3'],
      onStartNewTrack,
    });
    q.play();
    expect(internal(q)._tracks[1].isBufferLoaded).toBe(true);
    q.next();
    expect(q.currentTrackIndex).toBe(1);
    expect(q.isPlaying).toBe(true);
    expect(onStartNewTrack).toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Deferred preloading — the next track waits until the current one is audible
// ---------------------------------------------------------------------------
describe('Queue deferred preloading', () => {
  it('does not preload the next track until the current one has started (settled)', async () => {
    onPlayerFor('a.mp3', (p) => (p.holdSettle = true));
    const q = new Queue({ tracks: ['a.mp3', 'b.mp3', 'c.mp3'] });
    q.play();
    const tracks = internal(q)._tracks;
    expect(tracks[1].isBufferLoaded).toBe(false);
    expect(playersFor('b.mp3')).toHaveLength(0);

    player('a.mp3').settle();
    await flush();
    expect(tracks[1].isBufferLoaded).toBe(true);
    // And once ready, its gapless start is scheduled
    expect(internal(q)._scheduledNextIndex).toBe(1);
    expect(playStarts('b.mp3')).toEqual([180]);
  });

  it('preloads immediately from paused/idle state', () => {
    const q = new Queue({ tracks: ['a.mp3', 'b.mp3', 'c.mp3'] });
    q.gotoTrack(0);
    expect(internal(q)._tracks[1].isBufferLoaded).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Preload without prior AudioContext initialisation
//
// Regression: preload() used to silently no-op when the AudioContext had never
// been created (e.g. play() was never called). Preloading creates it lazily.
// ---------------------------------------------------------------------------
describe('Queue preloading without prior AudioContext', () => {
  it('preload via gotoTrack() loads tracks even when AudioContext was never created', () => {
    _resetAudioContext();
    vi.stubGlobal('AudioContext', MockAudioContext);

    const q = new Queue({ tracks: ['a.mp3', 'b.mp3', 'c.mp3'] });
    q.gotoTrack(0);

    expect(internal(q)._tracks[1].isBufferLoaded).toBe(true);
    expect(playersFor('b.mp3')).toHaveLength(1);
  });

  it('track.preload() creates the AudioContext lazily and loads', () => {
    _resetAudioContext();
    vi.stubGlobal('AudioContext', MockAudioContext);

    const q = new Queue({ tracks: ['a.mp3', 'b.mp3'] });
    const tracks = internal(q)._tracks;
    tracks[1].preload();

    expect(playersFor('b.mp3')).toHaveLength(1);
    expect(tracks[1].isBufferLoaded).toBe(true);
  });

  it('preload is a no-op when AudioContext is unavailable (no browser API)', () => {
    _resetAudioContext();
    delete (window as unknown as Record<string, unknown>).AudioContext;
    delete (window as unknown as Record<string, unknown>).webkitAudioContext;

    const q = new Queue({ tracks: ['a.mp3', 'b.mp3'] });
    const tracks = internal(q)._tracks;
    tracks[1].preload();

    expect(playersFor('b.mp3')).toHaveLength(0);
    expect(tracks[1].isBufferLoaded).toBe(false);
  });

  it('preloads the window after the AudioContext is created lazily', async () => {
    _resetAudioContext();
    vi.stubGlobal('AudioContext', MockAudioContext);

    const q = new Queue({
      tracks: ['a.mp3', 'b.mp3', 'c.mp3', 'd.mp3'],
      preloadNumTracks: 2,
    });
    const tracks = internal(q)._tracks;

    // Paused: no speculative-load deferral. One load at a time: the second
    // starts once the first reports ready.
    q.gotoTrack(0);
    await flush();

    expect(tracks[1].isBufferLoaded).toBe(true);
    expect(tracks[2].isBufferLoaded).toBe(true);
    expect(tracks[3].isBufferLoaded).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Core invariants — only one track playing at a time
// ---------------------------------------------------------------------------
describe('Queue invariant: only one track playing at a time', () => {
  function countPlaying(q: Queue): number {
    // Count tracks with isPlaying=true, EXCLUDING the gapless-scheduled next track
    const int = internal(q);
    let count = 0;
    for (let i = 0; i < int._tracks.length; i++) {
      if (int._tracks[i].isPlaying && int._scheduledNextIndex !== i) count++;
    }
    return count;
  }

  it('after play(), exactly one track is playing', () => {
    const q = new Queue({ tracks: ['a.mp3', 'b.mp3', 'c.mp3'] });
    q.play();
    expect(countPlaying(q)).toBe(1);
    expect(q.tracks[0].isPlaying).toBe(true);
  });

  it('after next(), old track is not playing', () => {
    const q = new Queue({ tracks: ['a.mp3', 'b.mp3', 'c.mp3'] });
    q.play();
    q.next();
    expect(q.tracks[0].isPlaying).toBe(false);
    expect(q.tracks[0].machineState).toBe('idle');
    expect(q.tracks[1].isPlaying).toBe(true);
    expect(countPlaying(q)).toBe(1);
  });

  it('after rapid next() calls, only the final track is playing', () => {
    const q = new Queue({ tracks: ['a.mp3', 'b.mp3', 'c.mp3', 'd.mp3'] });
    q.play();
    q.next();
    q.next();
    q.next();
    expect(q.currentTrackIndex).toBe(3);
    for (let i = 0; i < 3; i++) {
      expect(q.tracks[i].isPlaying).toBe(false);
      expect(q.tracks[i].machineState).toBe('idle');
    }
    expect(q.tracks[3].isPlaying).toBe(true);
    expect(countPlaying(q)).toBe(1);
  });

  it('after gotoTrack(), old track is not playing', () => {
    const q = new Queue({ tracks: ['a.mp3', 'b.mp3', 'c.mp3'] });
    q.play();
    q.gotoTrack(2, true);
    expect(q.tracks[0].isPlaying).toBe(false);
    expect(q.tracks[0].machineState).toBe('idle');
    expect(q.tracks[2].isPlaying).toBe(true);
    expect(countPlaying(q)).toBe(1);
  });

  it('after pause(), current track is not playing', () => {
    const q = new Queue({ tracks: ['a.mp3', 'b.mp3'] });
    q.play();
    q.pause();
    expect(q.tracks[0].isPlaying).toBe(false);
    expect(q.tracks[1].isPlaying).toBe(false);
    expect(q.isPlaying).toBe(false);
    expect(q.isPaused).toBe(true);
  });

  it('pause then play resumes the correct track', () => {
    const q = new Queue({ tracks: ['a.mp3', 'b.mp3', 'c.mp3'] });
    q.play();
    q.next(); // → track 1
    q.pause();
    expect(q.currentTrackIndex).toBe(1);
    q.play();
    expect(q.currentTrackIndex).toBe(1);
    expect(q.tracks[1].isPlaying).toBe(true);
    expect(countPlaying(q)).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// seekCurrent uses correct track
// ---------------------------------------------------------------------------
describe('Queue seek targets correct track', () => {
  it('seek() operates on the current track, not a stale reference', () => {
    const q = new Queue({ tracks: ['a.mp3', 'b.mp3', 'c.mp3'] });
    q.play();
    q.next(); // → track 1
    q.seek(42);
    const tracks = internal(q)._tracks;
    expect(tracks[1].seekTarget).toBe(42);
    expect(tracks[0].seekTarget).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// _scheduledNextIndex cleanup after gapless transition
// ---------------------------------------------------------------------------
describe('Queue _scheduledNextIndex cleanup', () => {
  it('gapless-transitioned track is removed from _scheduledNextIndex', async () => {
    const q = new Queue({ tracks: ['a.mp3', 'b.mp3', 'c.mp3'] });
    q.play();
    expect(internal(q)._scheduledNextIndex).toBe(1);

    advanceTime(180);
    player('a.mp3').end();
    await flush();

    expect(q.currentTrackIndex).toBe(1);
    expect(internal(q)._scheduledNextIndex).not.toBe(1);
  });

  it('after gapless transition, pause then play works correctly', async () => {
    const q = new Queue({ tracks: ['a.mp3', 'b.mp3', 'c.mp3'] });
    q.play();

    advanceTime(180);
    player('a.mp3').end();
    await flush();
    expect(q.currentTrackIndex).toBe(1);

    q.pause();
    q.play();
    expect(q.isPlaying).toBe(true);
    expect(q.currentTrackIndex).toBe(1);
    expect(q.tracks[1].isPlaying).toBe(true);
  });

  it('after gapless transition, next() properly deactivates gapless-transitioned track', async () => {
    const q = new Queue({ tracks: ['a.mp3', 'b.mp3', 'c.mp3'] });
    q.play();

    advanceTime(180);
    player('a.mp3').end();
    await flush();
    expect(q.currentTrackIndex).toBe(1);

    q.next();
    expect(q.currentTrackIndex).toBe(2);
    expect(q.tracks[1].isPlaying).toBe(false);
    expect(q.tracks[1].machineState).toBe('idle');
  });
});

// ---------------------------------------------------------------------------
// Re-entrancy safety: TRACK_ENDED → NEXT transition via queueMicrotask
// ---------------------------------------------------------------------------
describe('Queue re-entrancy safety', () => {
  it('TRACK_ENDED does not cause stale state reads via re-entrant sends', async () => {
    // A track's end reaches the queue in a microtask, not on the engine's
    // call stack, so the queue never re-enters a track mid-callback.
    const onStartNewTrack = vi.fn();
    const q = new Queue({
      tracks: ['a.mp3', 'b.mp3', 'c.mp3'],
      onStartNewTrack,
    });
    q.play();
    onStartNewTrack.mockClear();

    advanceTime(180);
    player('a.mp3').end();

    // Before the microtask, the queue is still at track 0, which has stopped
    expect(q.currentTrackIndex).toBe(0);
    expect(q.tracks[0].isPlaying).toBe(false);
    expect(onStartNewTrack).not.toHaveBeenCalled();

    await flush();
    expect(q.currentTrackIndex).toBe(1);
    expect(q.isPlaying).toBe(true);
    expect(q.tracks[0].machineState).toBe('idle');
    expect(onStartNewTrack).toHaveBeenCalledOnce();
  });

  it('rapid track endings via microtask do not corrupt queue state', async () => {
    const q = new Queue({ tracks: ['a.mp3', 'b.mp3', 'c.mp3'] });
    q.play();

    advanceTime(180);
    player('a.mp3').end();
    await flush();
    expect(q.currentTrackIndex).toBe(1);

    advanceTime(180);
    player('b.mp3').end();
    await flush();
    expect(q.currentTrackIndex).toBe(2);

    expect(q.tracks[0].isPlaying).toBe(false);
    expect(q.tracks[1].isPlaying).toBe(false);
    expect(q.tracks[2].isPlaying).toBe(true);
    // Track 2 was started gaplessly at 360
    expect(playStarts('c.mp3')).toEqual([360]);
  });
});

// ---------------------------------------------------------------------------
// Gapless scheduling context verification
// ---------------------------------------------------------------------------
describe('Queue gapless scheduling state', () => {
  it('scheduledNextIndex matches the actually-scheduled track', () => {
    setFakeDuration('a.mp3', 300);
    const q = new Queue({ tracks: ['a.mp3', 'b.mp3'] });
    q.play();

    expect(internal(q)._scheduledNextIndex).toBe(1);
    expect(internal(q)._tracks[1].scheduledStartContextTime).toBe(300);
  });

  it('scheduledNextIndex is null when no gapless is scheduled', () => {
    // The next track is never preloaded, so it isn't ready to schedule
    const q = new Queue({ tracks: ['a.mp3', 'b.mp3'], preloadNumTracks: 0 });
    q.play();
    expect(internal(q)._tracks[1].isBufferLoaded).toBe(false);
    expect(internal(q)._scheduledNextIndex).toBeNull();
  });

  it('scheduledNextIndex is null in HTML5_ONLY mode', () => {
    const q = new Queue({
      tracks: ['a.mp3', 'b.mp3'],
      playbackMethod: 'HTML5_ONLY',
    });
    q.play();
    expect(internal(q)._scheduledNextIndex).toBeNull();
  });

  it('scheduledNextIndex is cleared after track transition', async () => {
    setFakeDuration('a.mp3', 300);
    const q = new Queue({ tracks: ['a.mp3', 'b.mp3', 'c.mp3'] });
    q.play();

    expect(internal(q)._scheduledNextIndex).toBe(1);

    q.next();
    // Track 1 is now current, not a future scheduled track
    expect(internal(q)._scheduledNextIndex).toBeNull();

    // Once track 2 reports ready, it is scheduled at track 1's end
    await flush();
    expect(internal(q)._scheduledNextIndex).toBe(2);
    expect(playStarts('c.mp3')).toEqual([180]);
  });
});

describe('Queue autoplay blocked', () => {
  function getTrackAudio(q: Queue, i: number): HTMLAudioElement {
    return audioOf(q, i) as unknown as HTMLAudioElement;
  }

  function mockPlayBlocked(audio: HTMLAudioElement): void {
    const err = new DOMException('Autoplay blocked', 'NotAllowedError');
    vi.spyOn(audio, 'play').mockReturnValue(Promise.reject(err));
  }

  it('transitions to paused when autoplay is blocked', async () => {
    const q = new Queue({
      tracks: ['a.mp3', 'b.mp3'],
      playbackMethod: 'HTML5_ONLY',
    });
    mockPlayBlocked(getTrackAudio(q, 0));

    q.play();
    await new Promise((r) => setTimeout(r, 0));

    expect(q.isPaused).toBe(true);
    expect(q.isPlaying).toBe(false);
    q.destroy();
  });

  it('play() works after autoplay was blocked', async () => {
    const q = new Queue({
      tracks: ['a.mp3', 'b.mp3'],
      playbackMethod: 'HTML5_ONLY',
    });
    const audio = getTrackAudio(q, 0);
    mockPlayBlocked(audio);

    q.play();
    await new Promise((r) => setTimeout(r, 0));

    expect(q.isPaused).toBe(true);

    vi.spyOn(audio, 'play').mockReturnValue(Promise.resolve());
    q.play();

    expect(q.isPlaying).toBe(true);
    q.destroy();
  });

  it('gotoTrack with playImmediately transitions to paused when autoplay is blocked', async () => {
    const q = new Queue({
      tracks: ['a.mp3', 'b.mp3', 'c.mp3'],
      playbackMethod: 'HTML5_ONLY',
    });
    mockPlayBlocked(getTrackAudio(q, 1));

    q.gotoTrack(1, true);
    await new Promise((r) => setTimeout(r, 0));

    expect(q.isPaused).toBe(true);
    expect(q.isPlaying).toBe(false);
    expect(q.currentTrackIndex).toBe(1);
    q.destroy();
  });
});

// ---------------------------------------------------------------------------
// Gapless scheduling lookahead
// ---------------------------------------------------------------------------
describe('Queue gapless scheduling lookahead', () => {
  it('schedules a streaming → streaming transition however far off the end is', () => {
    setFakeDuration('a.mp3', 300);
    const q = new Queue({ tracks: ['a.mp3', 'b.mp3'] });
    q.play();

    // 300 s remaining: still scheduled (exact end on the AudioContext clock)
    expect(internal(q)._scheduledNextIndex).toBe(1);
    expect(internal(q)._tracks[1].scheduledStartContextTime).toBe(300);
  });

  it('a current track that falls back to HTML5 drops its scheduled transition; the next plays when it ends', async () => {
    setFakeDuration('a.mp3', 300);
    const q = new Queue({ tracks: ['a.mp3', 'b.mp3'], onError: () => {} });
    q.play();
    expect(internal(q)._scheduledNextIndex).toBe(1);

    advanceTime(10);
    player('a.mp3').fail();
    await flush();

    // An element has no exact end: nothing is scheduled against it
    expect(q.tracks[0].playbackType).toBe('HTML5');
    expect(q.isPlaying).toBe(true);
    expect(internal(q)._scheduledNextIndex).toBeNull();
    expect(internal(q)._tracks[1].scheduledStartContextTime).toBeNull();
    expect(q.tracks[1].isPlaying).toBe(false);

    audioOf(q, 0).simulateEnded();
    await flush();
    expect(q.currentTrackIndex).toBe(1);
    expect(q.tracks[1].isPlaying).toBe(true);
    expect(q.tracks[1].playbackType).toBe('WEBAUDIO');
  });
});
