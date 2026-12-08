// ---------------------------------------------------------------------------
// Releasing an <audio> element (destroy, a blocked play) must not
// hand it its src straight back: Firefox starts a request when src is
// assigned after load(), even with preload="none". Replacing a queue
// (switching shows) fired one GET per old track. The src comes back only
// when the element is next used.
// ---------------------------------------------------------------------------

import { describe, it, expect } from 'vitest';
import { Queue } from '../../src/Queue';
import { Track } from '../../src/Track';
import type { MockAudioElement } from '../setup';
import { playersFor } from '../fakeStreaming';

type Internal = { _tracks: Track[] };

/** Count src assignments on an element from now on. */
function countSrcSets(el: MockAudioElement): { sets: string[] } {
  const log = { sets: [] as string[] };
  let value = el.src;
  Object.defineProperty(el, 'src', {
    configurable: true,
    get: () => value,
    set: (v: string) => {
      value = v;
      log.sets.push(v);
    },
  });
  // removeAttribute('src') clears it without counting as an assignment.
  el.removeAttribute = ((name: string) => {
    if (name === 'src') value = '';
  }) as MockAudioElement['removeAttribute'];
  return log;
}

describe('releasing an element does not start a request', () => {
  it('replacing the queue assigns no src to the old tracks', () => {
    const q = new Queue({ preloadNumTracks: 0, playbackMethod: 'HTML5_ONLY' });
    q.setEntries(
      Array.from({ length: 5 }, (_, i) => ({ key: `a${i}`, url: `a${i}.mp3` })),
      { play: false }
    );
    const old = (q as unknown as Internal)._tracks;
    const counts = old.map((t) => countSrcSets(t.audio as unknown as MockAudioElement));
    q.setEntries(
      Array.from({ length: 5 }, (_, i) => ({ key: `b${i}`, url: `b${i}.mp3` })),
      { play: false }
    );
    expect(counts.map((c) => c.sets)).toEqual(old.map(() => []));
    expect(old.map((t) => t.audio!.src)).toEqual(old.map(() => ''));
  });

  it('destroying a track releases its element without giving it its src back', () => {
    const q = new Queue({ tracks: ['a.mp3'], playbackMethod: 'HTML5_ONLY' });
    const t = (q as unknown as Internal)._tracks[0];
    const el = t.audio as unknown as MockAudioElement;
    const c = countSrcSets(el);
    t.destroy();
    expect(c.sets).toEqual([]);
    expect(el.src).toBe('');
  });

  it('a streaming track has no element to release', () => {
    const q = new Queue({ tracks: ['a.mp3'] });
    const t = (q as unknown as Internal)._tracks[0];
    expect(t.playbackType).toBe('WEBAUDIO');
    expect(t.audio).toBeNull();
  });

  it('a track that fell back to an element releases it when the queue is replaced', async () => {
    const q = new Queue({ preloadNumTracks: 0 });
    q.setEntries([{ key: 'a', url: 'a.mp3' }]);
    q.play();
    await Promise.resolve();
    const t = (q as unknown as Internal)._tracks[0];
    playersFor('a.mp3')[0].fail(new Error('download failed'));
    expect(t.playbackType).toBe('HTML5');
    const el = t.audio as unknown as MockAudioElement;
    expect(el.src).toBe('a.mp3');
    const c = countSrcSets(el);
    q.setEntries([{ key: 'b', url: 'b.mp3' }], { play: false });
    expect(c.sets).toEqual([]);
    expect(el.src).toBe('');
    expect(el.paused).toBe(true);
    expect(el.load).toHaveBeenCalled();
  });
});
