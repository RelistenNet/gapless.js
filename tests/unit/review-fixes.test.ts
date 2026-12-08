// ---------------------------------------------------------------------------
// Regressions found reviewing the STREAMING-default refactor: a destroyed
// queue staying inert, autoplay blocked on the streaming path, a fallen-back
// track's element buffering (and letting go), and an incoming track's start
// surviving end-time notices that aren't a fallback.
// ---------------------------------------------------------------------------

import { describe, it, expect, vi } from 'vitest';
import { Queue } from '../../src/Queue';
import type { Track } from '../../src/Track';
import { _streamingDeps } from '../../src/engines/StreamingEngine';
import { StreamingUnsupportedError } from '../../src/streaming/source';
import { advanceTime, type MockAudioElement, type MockAudioContext } from '../setup';
import { playersFor, type FakePlayer } from '../fakeStreaming';

const entry = (key: string) => ({ key, url: `${key}.mp3` });

async function flush(n = 4): Promise<void> {
  for (let i = 0; i < n; i++) await Promise.resolve();
}

function internals(q: Queue) {
  return q as unknown as {
    _tracks: Track[];
    _scheduledNext: Track | null;
    _mediaSessionHandlers: { onPlay(): void; onSeek(t: number): void };
  };
}

function mockCtx(): MockAudioContext {
  return (globalThis as unknown as { _mockAudioContext: MockAudioContext })._mockAudioContext;
}

/** Run `fn` on each fake player for `url` as it is made, before its first prepare. */
function onPlayerFor(url: string, fn: (p: FakePlayer) => void): void {
  const make = _streamingDeps.createPlayer;
  _streamingDeps.createPlayer = (o) => {
    const p = make(o) as unknown as FakePlayer;
    if (p.source.url === url) fn(p);
    return p as never;
  };
}

describe('a destroyed queue stays still', () => {
  it('ignores play(), seek() and media keys after destroy()', () => {
    const q = new Queue({ playbackMethod: 'HTML5_ONLY' });
    q.setEntries(['a', 'b'].map(entry));
    const a = internals(q)._tracks[0];
    const audio = a.audio as unknown as MockAudioElement;
    q.destroy();
    q.play();
    internals(q)._mediaSessionHandlers.onPlay();
    internals(q)._mediaSessionHandlers.onSeek(10);
    expect(q.isPlaying).toBe(false);
    expect(q.currentKey).toBeNull();
    expect(audio.play).not.toHaveBeenCalled();
  });

  it('a streaming queue destroyed mid-play stops its tracks and stays stopped', async () => {
    const q = new Queue();
    q.setEntries(['a', 'b'].map(entry));
    q.play();
    await flush();
    q.destroy();
    internals(q)._mediaSessionHandlers.onPlay();
    expect(q.isPlaying).toBe(false);
    expect(playersFor('a.mp3').every((p) => p.destroyed)).toBe(true);
  });
});

describe('autoplay blocked on the streaming path', () => {
  it('a resume() that fails pauses the queue and calls onPlayBlocked', async () => {
    const ctx = mockCtx();
    ctx.state = 'suspended';
    ctx.resume = vi.fn(() => Promise.reject(new Error('not allowed')));
    const onPlayBlocked = vi.fn();
    const q = new Queue({ onPlayBlocked });
    q.setEntries(['a', 'b'].map(entry));
    q.play();
    await flush(8);
    expect(onPlayBlocked).toHaveBeenCalledTimes(1);
    expect(q.isPlaying).toBe(false);
    expect(q.isPaused).toBe(true);
  });

  it('a resume() that settles with the context still suspended is blocked too', async () => {
    const ctx = mockCtx();
    ctx.state = 'suspended';
    ctx.resume = vi.fn(() => Promise.resolve());
    const onPlayBlocked = vi.fn();
    const q = new Queue({ onPlayBlocked });
    q.setEntries(['a'].map(entry));
    q.play();
    await flush(8);
    expect(onPlayBlocked).toHaveBeenCalledTimes(1);
  });

  it('a resume() that never settles is called blocked after a while', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    try {
      const ctx = mockCtx();
      ctx.state = 'suspended';
      ctx.resume = vi.fn(() => new Promise<void>(() => {}));
      const onPlayBlocked = vi.fn();
      const q = new Queue({ onPlayBlocked });
      q.setEntries(['a'].map(entry));
      q.play();
      await flush();
      expect(onPlayBlocked).not.toHaveBeenCalled();
      vi.advanceTimersByTime(2000);
      await flush();
      expect(onPlayBlocked).toHaveBeenCalledTimes(1);
      expect(q.isPlaying).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a context that starts running is not blocked', async () => {
    const ctx = mockCtx();
    ctx.state = 'suspended';
    ctx.resume = vi.fn(() => {
      ctx.state = 'running';
      return Promise.resolve();
    });
    const onPlayBlocked = vi.fn();
    const q = new Queue({ onPlayBlocked });
    q.setEntries(['a'].map(entry));
    q.play();
    await flush(8);
    expect(onPlayBlocked).not.toHaveBeenCalled();
    expect(q.isPlaying).toBe(true);
  });
});

describe('a track that falls back while it preloads', () => {
  function withFallbackNext() {
    onPlayerFor('b.mp3', (p) => {
      p.failNextPrepare = new StreamingUnsupportedError('not MP3');
    });
    const q = new Queue();
    q.setEntries(['a', 'b', 'c'].map(entry));
    q.play();
    return q;
  }

  it('buffers its element at once, so it does not start cold', async () => {
    const q = withFallbackNext();
    await flush();
    const b = internals(q)._tracks[1];
    expect(b.streamingFellBack).toBe(true);
    const audio = b.audio as unknown as MockAudioElement;
    expect(audio.preload).toBe('auto');
    expect(audio.load).toHaveBeenCalledTimes(1);
    // Preload passes don't reload it (that would throw its buffer away).
    q.preloadNumTracks = 1;
    expect(audio.load).toHaveBeenCalledTimes(1);
  });

  it('stops buffering when it leaves the preload window, and starts again when it comes back', async () => {
    const q = withFallbackNext();
    await flush();
    const b = internals(q)._tracks[1];
    const audio = b.audio as unknown as MockAudioElement;
    q.move('b', { after: 'end' }); // a, c, b: b is two ahead, outside the window
    expect(audio.removeAttribute).toHaveBeenCalledWith('src');
    expect(audio.src).toBe('');
    q.move('b', { after: 'a' });
    expect(audio.src).toBe('b.mp3');
    expect(audio.preload).toBe('auto');
  });

  it('plays from its start when the current track ends', async () => {
    const q = withFallbackNext();
    await flush();
    const b = internals(q)._tracks[1];
    advanceTime(180);
    playersFor('a.mp3')[0].end();
    await flush();
    expect(q.currentKey).toBe('b');
    const audio = b.audio as unknown as MockAudioElement;
    expect(audio.play).toHaveBeenCalled();
    expect(b.currentTime).toBe(0);
  });
});

describe('the incoming track of a crossfade', () => {
  async function fading() {
    const q = new Queue({ crossfade: 4 });
    q.setEntries(['a', 'b', 'c'].map(entry));
    q.play();
    await flush();
    expect(internals(q)._scheduledNext?.key).toBe('b');
    advanceTime(177); // a ends at 180: the fade began at 176
    return q;
  }

  it('keeps its start when its own end time changes for another reason', async () => {
    const q = await fading();
    const b = internals(q)._tracks[1];
    const player = playersFor('b.mp3').at(-1)!;
    const before = player.calls.length;
    q.onEndTimeChanged(b); // e.g. its length became known mid-fade
    expect(internals(q)._scheduledNext).toBe(b);
    expect(b.hasScheduledStart).toBe(true);
    expect(player.calls.slice(before).map((c) => c.op)).not.toContain('pause');
  });

  it('that falls back mid-fade later plays from its start, not from where the fade had got to', async () => {
    const q = await fading();
    const b = internals(q)._tracks[1];
    playersFor('b.mp3').at(-1)!.fail(new Error('download failed'));
    await flush();
    expect(b.streamingFellBack).toBe(true);
    expect(internals(q)._scheduledNext).toBeNull();
    expect(b.currentTime).toBe(0);
    advanceTime(3);
    playersFor('a.mp3')[0].end();
    await flush();
    expect(q.currentKey).toBe('b');
    expect(b.currentTime).toBe(0);
  });
});
