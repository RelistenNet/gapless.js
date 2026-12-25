// ---------------------------------------------------------------------------
// Timing tests
//
// A streaming track's position follows the AudioContext clock (rate 1):
//   Playing:  where it started + (ctx.currentTime - when it started)
//   Paused:   the position it paused at (frozen)
// An HTML5_ONLY track's position is its element's.
//
// The real StreamingEngine runs on the fake player (tests/fakeStreaming.ts),
// with the controllable mock clock from setup.ts.
// ---------------------------------------------------------------------------

import { describe, it, expect, vi } from 'vitest';
import { advanceTime, MockAudioElement } from '../setup';
import { playersFor, setFakeDuration } from '../fakeStreaming';
import { Track } from '../../src/Track';
import type { TrackQueueRef } from '../../src/Track';

// Minimal queue stub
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

const html5Queue = (overrides: Partial<TrackQueueRef> = {}) =>
  makeQueue({ playbackMethod: 'HTML5_ONLY', ...overrides });

describe('Track currentTime', () => {
  it('returns 0 before play()', () => {
    const t = new Track({ trackUrl: 'test.mp3', queue: makeQueue() });
    expect(t.currentTime).toBe(0);
  });

  it('on HTML5_ONLY, returns the element currentTime once playing', () => {
    const t = new Track({ trackUrl: 'test.mp3', queue: html5Queue() });
    t.play();
    const audioEl = t.audio as unknown as MockAudioElement;
    audioEl.currentTime = 15;
    expect(t.currentTime).toBe(15);
  });

  it('returns frozen time when paused', () => {
    setFakeDuration('test.mp3', 300);
    const t = new Track({ trackUrl: 'test.mp3', queue: makeQueue() });

    advanceTime(30);
    t.play();

    advanceTime(10);
    expect(t.currentTime).toBeCloseTo(10, 5);

    // Pause — time should freeze
    t.pause();
    const frozenTime = t.currentTime;
    expect(frozenTime).toBeCloseTo(10, 5);
    advanceTime(60); // 60 more seconds pass in the AudioContext
    expect(t.currentTime).toBeCloseTo(frozenTime, 5);
  });

  it('resumes from correct position after pause/play', () => {
    setFakeDuration('test.mp3', 300);
    const t = new Track({ trackUrl: 'test.mp3', queue: makeQueue() });

    t.play();
    advanceTime(45);
    expect(t.currentTime).toBeCloseTo(45, 5);

    t.pause();
    expect(t.currentTime).toBeCloseTo(45, 5);
    advanceTime(20);

    // Resume — must continue from 45, not reset to 0
    t.play();
    expect(t.currentTime).toBeCloseTo(45, 5);
    advanceTime(10);
    expect(t.currentTime).toBeCloseTo(55, 5);
    // And its end time is from the resume (at 65): 255 s left.
    expect(t.playbackEndContextTime).toBeCloseTo(65 + 255, 5);
  });

  it('resets correctly after seek', () => {
    setFakeDuration('test.mp3', 300);
    const t = new Track({ trackUrl: 'test.mp3', queue: makeQueue() });

    t.play();
    advanceTime(30);

    t.seek(120);
    expect(t.currentTime).toBeCloseTo(120, 5);

    advanceTime(10);
    expect(t.currentTime).toBeCloseTo(130, 5);
  });

  it('clamps seek to duration', () => {
    const t = new Track({ trackUrl: 'test.mp3', queue: makeQueue() });
    t.play();
    t.seek(999);
    expect(t.currentTime).toBeCloseTo(180, 5);
  });

  it('clamps seek to 0', () => {
    const t = new Track({ trackUrl: 'test.mp3', queue: makeQueue() });
    t.play();
    advanceTime(30);
    t.seek(-10);
    expect(t.currentTime).toBeCloseTo(0, 5);
  });

  it('streaming plays at rate 1: setPlaybackRate does not change its clock', () => {
    setFakeDuration('test.mp3', 300);
    const t = new Track({ trackUrl: 'test.mp3', queue: makeQueue() });
    t.play();
    advanceTime(10);
    expect(t.currentTime).toBeCloseTo(10, 5);
    t.setPlaybackRate(2);
    advanceTime(5);
    expect(t.currentTime).toBeCloseTo(15, 5);
    expect(t.playbackEndContextTime).toBeCloseTo(300, 5);
  });

  it('on HTML5_ONLY, plays the element at the queue rate and follows setPlaybackRate', () => {
    const t = new Track({ trackUrl: 'test.mp3', queue: html5Queue({ playbackRate: 1.5 }) });
    const el = t.audio as unknown as MockAudioElement;
    t.play();
    expect(el.playbackRate).toBe(1.5);
    t.setPlaybackRate(2);
    expect(el.playbackRate).toBe(2);
  });
});

describe('Track duration', () => {
  it('returns NaN before metadata loads', () => {
    const t = new Track({ trackUrl: 'test.mp3', queue: makeQueue() });
    expect(isNaN(t.duration)).toBe(true);
  });

  it('returns the file duration once the track is prepared', () => {
    setFakeDuration('test.mp3', 245.5);
    const t = new Track({ trackUrl: 'test.mp3', queue: makeQueue() });
    t.preload();
    expect(t.duration).toBeCloseTo(245.5, 5);
  });

  it('on HTML5_ONLY, is the element duration (the clock currentTime reads)', () => {
    const t = new Track({ trackUrl: 'test.mp3', queue: html5Queue() });
    expect(isNaN(t.duration)).toBe(true);
    t.play();
    const audio = t.audio as unknown as MockAudioElement;
    audio.simulateLoadedMetadata(300.5);
    expect(t.duration).toBeCloseTo(300.5, 5);
  });
});

describe('Track scheduleGaplessStart', () => {
  // Bug (older design): a scheduled start left the track reading its
  // position from somewhere other than the AudioContext clock, and not
  // marked playing, so progress was never reported.

  function prepared(queue = makeQueue()): Track {
    setFakeDuration('test.mp3', 300);
    const t = new Track({ trackUrl: 'test.mp3', queue });
    t.preload();
    expect(t.isBufferLoaded).toBe(true);
    return t;
  }

  it('is rejected before the track is prepared', () => {
    const t = new Track({ trackUrl: 'test.mp3', queue: makeQueue() });
    expect(t.scheduleGaplessStart(10)).toBe(false);
    expect(t.isPlaying).toBe(false);
  });

  it('puts the track on Web Audio, streaming', () => {
    const t = prepared();
    advanceTime(10);
    expect(t.scheduleGaplessStart(10)).toBe(true);
    expect(t.playbackType).toBe('WEBAUDIO');
    expect(t.machineState).toBe('streaming');
  });

  it('starts the player at that AudioContext time', () => {
    const t = prepared();
    t.scheduleGaplessStart(12.5);
    const [p] = playersFor('test.mp3');
    expect(p.calls.filter((c) => c.op === 'play').at(-1)?.arg).toBe(12.5 * 44100);
    expect(t.scheduledStartContextTime).toBe(12.5);
    expect(t.playbackEndContextTime).toBeCloseTo(12.5 + 300, 5);
  });

  it('currentTime follows the AudioContext clock after scheduleGaplessStart', () => {
    const t = prepared();
    advanceTime(10);
    t.scheduleGaplessStart(10);
    advanceTime(5);
    expect(t.currentTime).toBeCloseTo(5, 5);
  });

  it('currentTime stays 0 until a future scheduled start is reached', () => {
    const t = prepared();
    t.scheduleGaplessStart(10);
    advanceTime(4);
    expect(t.currentTime).toBe(0);
    advanceTime(9); // 3 s past the start
    expect(t.currentTime).toBeCloseTo(3, 5);
  });

  it('isPlaying is true after scheduleGaplessStart, from a prepared (not playing) track', () => {
    const t = prepared();
    expect(t.machineState).toBe('streaming:ready');
    expect(t.isPlaying).toBe(false);
    advanceTime(5);
    t.scheduleGaplessStart(5);
    expect(t.isPlaying).toBe(true);
    expect(t.playbackType).toBe('WEBAUDIO');
  });

  it('startProgressLoop() triggers onProgress callback', async () => {
    const onProgress = vi.fn();
    const t = prepared(makeQueue({ onProgress }));

    advanceTime(5);
    t.scheduleGaplessStart(5);
    // startProgressLoop is what Queue calls after a gapless transition
    t.startProgressLoop();

    // RAF is mocked to run via setTimeout(cb, 0)
    await new Promise((r) => setTimeout(r, 0));

    expect(onProgress).toHaveBeenCalled();
    const info = onProgress.mock.calls[0][1];
    expect(info.playbackType).toBe('WEBAUDIO');
    expect(info.isPlaying).toBe(true);
  });
});

describe('Track isPaused', () => {
  it('on HTML5_ONLY, follows play and pause', () => {
    const t = new Track({ trackUrl: 'test.mp3', queue: html5Queue() });
    const audio = t.audio as unknown as MockAudioElement;
    expect(t.isPaused).toBe(true);
    t.play();
    expect(t.isPaused).toBe(false);
    expect(audio.play).toHaveBeenCalled();
    t.pause();
    expect(t.isPaused).toBe(true);
    expect(audio.pause).toHaveBeenCalled();
  });

  it('is true after pause()', () => {
    const t = new Track({ trackUrl: 'test.mp3', queue: makeQueue() });
    t.play();
    t.pause();
    expect(t.isPaused).toBe(true);
  });

  it('is false after play()', () => {
    const t = new Track({ trackUrl: 'test.mp3', queue: makeQueue() });
    t.play();
    expect(t.isPaused).toBe(false);
  });
});
