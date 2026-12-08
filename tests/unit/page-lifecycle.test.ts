// ---------------------------------------------------------------------------
// Closing the tab: the browser tears the AudioContext down mid-waveform,
// which clicks. On pagehide every track's output ramps to silence over a few
// milliseconds (best effort: it only helps if the browser renders a little
// longer), and a page restored from the back/forward cache gets its volume back.
// ---------------------------------------------------------------------------

import { describe, it, expect } from 'vitest';
import { Queue } from '../../src/Queue';
import type { Track } from '../../src/Track';
import { advanceTime } from '../setup';

const flush = async (n = 15) => {
  for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0));
};

async function playing(volume = 0.8) {
  const q = new Queue({ volume });
  q.setEntries([
    { key: 'a', url: 'a.mp3' },
    { key: 'b', url: 'b.mp3' },
  ]);
  q.play();
  await flush();
  const [a, b] = (q as any)._tracks as Track[];
  const ctx = (globalThis as any)._mockAudioContext;
  return {
    q,
    a,
    gain: (a as any)._gain.gain,
    nextGain: (b as any)._gain?.gain,
    now: () => ctx.currentTime as number,
  };
}

const pageEvent = (type: string, persisted = false) =>
  window.dispatchEvent(Object.assign(new Event(type), { persisted }));

describe('page lifecycle', () => {
  it('pagehide ramps each track to silence over ~25 ms from its current level', async () => {
    const { a, gain, nextGain, now } = await playing();
    expect(a.playbackType).toBe('WEBAUDIO');
    // The next track is preloaded (and scheduled): it has its own output too.
    expect(nextGain).toBeDefined();
    advanceTime(3);
    pageEvent('pagehide');
    for (const g of [gain, nextGain]) {
      expect(g.cancelScheduledValues).toHaveBeenLastCalledWith(now());
      expect(g.setValueAtTime.mock.calls.at(-1)).toEqual([0.8, now()]);
      expect(g.linearRampToValueAtTime.mock.calls.at(-1)).toEqual([
        0,
        expect.closeTo(now() + 0.025, 5),
      ]);
    }
  });

  it('pagehide leaves an HTML5_ONLY element alone (it has no Web Audio output)', async () => {
    const q = new Queue({ volume: 0.8, playbackMethod: 'HTML5_ONLY' });
    q.setEntries([{ key: 'a', url: 'a.mp3' }]);
    q.play();
    await flush();
    const [a] = (q as any)._tracks as Track[];
    expect(a.audio).not.toBeNull();
    expect((a as any)._gain).toBeNull();
    pageEvent('pagehide');
    expect(a.audio!.volume).toBe(0.8);
    expect(a.isPlaying).toBe(true);
  });

  it('a page restored from the back/forward cache gets its volume back', async () => {
    const { q, gain } = await playing(0.6);
    pageEvent('pagehide', true);
    q.setVolume(0.6); // (any later volume change also lands)
    pageEvent('pageshow', true);
    expect(gain.cancelScheduledValues).toHaveBeenCalled();
    expect(gain.value).toBe(0.6);
  });

  it('a fresh pageshow (not from the cache) changes nothing', async () => {
    const { gain } = await playing();
    const cancels = gain.cancelScheduledValues.mock.calls.length;
    pageEvent('pageshow', false);
    expect(gain.cancelScheduledValues.mock.calls.length).toBe(cancels);
  });

  it('a destroyed queue no longer listens', async () => {
    const { q, gain } = await playing();
    q.destroy();
    const ramps = gain.linearRampToValueAtTime.mock.calls.length;
    pageEvent('pagehide');
    expect(gain.linearRampToValueAtTime.mock.calls.length).toBe(ramps);
  });
});
