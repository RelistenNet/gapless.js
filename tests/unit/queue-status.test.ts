// ---------------------------------------------------------------------------
// Queue status transitions: idle / playing / paused / ended, and which entry
// is current, for every way the queue moves. (These were the queue state
// machine's tests; the machine is now plain methods on Queue.)
//
// HTML5_ONLY, so nothing is scheduled; a track's end is reported straight to
// the queue (onTrackEnded). Entries are named by their URL ('a' is a.mp3).
// ---------------------------------------------------------------------------

import { describe, it, expect } from 'vitest';
import { Queue } from '../../src/Queue';
import type { Track } from '../../src/Track';
import type { RepeatMode } from '../../src/types';

function queueFrom(
  opts: {
    items?: string[];
    current?: string;
    state?: 'playing' | 'paused';
    repeat?: RepeatMode;
  } = {}
) {
  const items = opts.items ?? ['a', 'b', 'c'];
  const q = new Queue({
    tracks: items.map((n) => `${n}.mp3`),
    playbackMethod: 'HTML5_ONLY',
    repeat: opts.repeat,
  });
  const internal = q as unknown as { _current: Track | null; _tracks: Track[] };
  const nameOf = (t: Track | null | undefined) => (t ? t.sourceUrl.replace('.mp3', '') : null);
  const keyOf = (name: string) => internal._tracks.find((t) => nameOf(t) === name)!.key;
  if (opts.state) {
    if (opts.current) q.goto(keyOf(opts.current), { play: true });
    else q.play();
    if (opts.state === 'paused') q.pause();
  } else if (opts.current) {
    q.goto(keyOf(opts.current));
  }
  return {
    q,
    state: () => q.queueSnapshot.state,
    current: () => nameOf(internal._current),
    keyOf,
    /** The current track reports its end. */
    endCurrent: () => q.onTrackEnded(internal._current!),
  };
}

describe('Queue status', () => {
  describe('idle', () => {
    it('idle → playing on play()', () => {
      const m = queueFrom();
      expect(m.state()).toBe('idle');
      m.q.play();
      expect(m.state()).toBe('playing');
    });

    it('stays idle when an entry is added', () => {
      const m = queueFrom({ items: ['a', 'b'] });
      m.q.addTrack('c.mp3');
      expect(m.state()).toBe('idle');
      expect(m.current()).toBe('a');
    });

    it('idle → paused on goto without play', () => {
      const m = queueFrom();
      m.q.goto(m.keyOf('c'));
      expect(m.state()).toBe('paused');
      expect(m.current()).toBe('c');
    });

    it('idle → playing on goto with play', () => {
      const m = queueFrom();
      m.q.goto(m.keyOf('b'), { play: true });
      expect(m.state()).toBe('playing');
      expect(m.current()).toBe('b');
    });

    it('ignores seek and next while idle', () => {
      const m = queueFrom();
      m.q.seek(10);
      expect(m.q.currentTrack?.currentTime).toBe(0);
      m.q.next();
      expect(m.state()).toBe('idle');
      expect(m.current()).toBe('a');
    });
  });

  describe('playing', () => {
    it('playing → paused on pause()', () => {
      const m = queueFrom({ state: 'playing' });
      m.q.pause();
      expect(m.state()).toBe('paused');
    });

    it('playing → paused on togglePlayPause()', () => {
      const m = queueFrom({ state: 'playing' });
      m.q.togglePlayPause();
      expect(m.state()).toBe('paused');
    });

    it('advances on next() and keeps playing', () => {
      const m = queueFrom({ state: 'playing' });
      m.q.next();
      expect(m.state()).toBe('playing');
      expect(m.current()).toBe('b');
    });

    it('does not advance past the last entry on next()', () => {
      const m = queueFrom({ current: 'c', state: 'playing' });
      m.q.next();
      expect(m.current()).toBe('c');
    });

    it('goes back on previous()', () => {
      const m = queueFrom({ current: 'c', state: 'playing' });
      m.q.previous();
      expect(m.current()).toBe('b');
    });

    it('stays on the first entry on previous()', () => {
      const m = queueFrom({ state: 'playing' });
      m.q.previous();
      expect(m.current()).toBe('a');
    });

    it('playing → ended when the last entry ends', () => {
      const m = queueFrom({ current: 'c', state: 'playing' });
      m.endCurrent();
      expect(m.state()).toBe('ended');
    });

    it('advances when an entry before the last ends', () => {
      const m = queueFrom({ state: 'playing' });
      m.endCurrent();
      expect(m.state()).toBe('playing');
      expect(m.current()).toBe('b');
    });

    it('jumps on goto with play and keeps playing', () => {
      const m = queueFrom({ state: 'playing' });
      m.q.goto(m.keyOf('c'), { play: true });
      expect(m.state()).toBe('playing');
      expect(m.current()).toBe('c');
    });

    it('jumps on goto without play and pauses', () => {
      // The old entry is stopped and the new one isn't started, so the queue
      // is paused, not 'playing' with nothing playing.
      const m = queueFrom({ state: 'playing' });
      m.q.goto(m.keyOf('c'));
      expect(m.state()).toBe('paused');
      expect(m.current()).toBe('c');
    });

    it('keeps the current entry when another one is removed', () => {
      const m = queueFrom({ items: ['a', 'b', 'c', 'd'], current: 'c', state: 'playing' });
      m.q.remove(m.keyOf('b'));
      expect(m.current()).toBe('c');
      expect(m.state()).toBe('playing');
    });

    it('moves to the successor when the current entry is removed', () => {
      const m = queueFrom({ current: 'b', state: 'playing' });
      m.q.remove(m.keyOf('b'));
      expect(m.current()).toBe('c');
      expect(m.state()).toBe('playing');
    });

    it('goes idle when the last entry is removed', () => {
      const m = queueFrom({ items: ['a'], state: 'playing' });
      m.q.remove(m.keyOf('a'));
      expect(m.state()).toBe('idle');
      expect(m.current()).toBeNull();
    });
  });

  describe('paused', () => {
    it('paused → playing on play()', () => {
      const m = queueFrom({ state: 'paused' });
      m.q.play();
      expect(m.state()).toBe('playing');
    });

    it('paused → playing on togglePlayPause()', () => {
      const m = queueFrom({ state: 'paused' });
      m.q.togglePlayPause();
      expect(m.state()).toBe('playing');
    });

    it('next() while paused plays the next entry, and says so', () => {
      // It starts the next entry playing: the queue must report playing, or
      // pause() (and the OS controls) would do nothing.
      const m = queueFrom({ state: 'paused' });
      m.q.next();
      expect(m.current()).toBe('b');
      expect(m.state()).toBe('playing');
      expect(m.q.currentTrack?.isPlaying).toBe(true);
      m.q.pause();
      expect(m.state()).toBe('paused');
      expect(m.q.currentTrack?.isPlaying).toBe(false);
    });

    it('an entry ending while paused advances and stays paused', () => {
      const m = queueFrom({ state: 'paused' });
      m.endCurrent();
      expect(m.state()).toBe('paused');
      expect(m.current()).toBe('b');
    });

    it('the last entry ending while paused goes to ended', () => {
      const m = queueFrom({ current: 'c', state: 'paused' });
      m.endCurrent();
      expect(m.state()).toBe('ended');
    });

    it('after an end while paused, play() starts the advanced entry', () => {
      const m = queueFrom({ state: 'paused' });
      m.endCurrent();
      expect(m.current()).toBe('b');
      m.q.play();
      expect(m.state()).toBe('playing');
      expect(m.q.currentTrack?.isPlaying).toBe(true);
    });

    it('paused → playing on goto with play', () => {
      const m = queueFrom({ state: 'paused' });
      m.q.goto(m.keyOf('c'), { play: true });
      expect(m.state()).toBe('playing');
      expect(m.current()).toBe('c');
    });
  });

  describe('ended', () => {
    function ended() {
      const m = queueFrom({ items: ['a'], state: 'playing' });
      m.endCurrent();
      expect(m.state()).toBe('ended');
      return m;
    }

    it('restarts from the first entry on play()', () => {
      const m = ended();
      m.q.play();
      expect(m.state()).toBe('playing');
      expect(m.current()).toBe('a');
    });

    it('ended → paused on goto without play', () => {
      const m = ended();
      m.q.goto(m.keyOf('a'));
      expect(m.state()).toBe('paused');
    });

    it('an entry added after the current one leaves ended', () => {
      const m = ended();
      m.q.addTrack('b.mp3');
      expect(m.state()).toBe('paused');
      expect(m.current()).toBe('a');
    });

    it('an entry added before the current one stays ended', () => {
      const m = ended();
      m.q.insert([{ key: 'z', url: 'z.mp3' }], { after: 'start' });
      expect(m.state()).toBe('ended');
    });

    it('remove works in ended', () => {
      const m = ended();
      m.q.addTrack('b.mp3');
      m.q.remove(m.keyOf('b'));
      expect(m.current()).toBe('a');
    });
  });

  describe('list changes', () => {
    it('emptying the list goes idle from playing and from paused', () => {
      for (const state of ['playing', 'paused'] as const) {
        const m = queueFrom({ state });
        m.q.setEntries([]);
        expect(m.state()).toBe('idle');
        expect(m.current()).toBeNull();
      }
    });

    it('keeps the current entry by identity when the order changes', () => {
      const m = queueFrom({ current: 'b', state: 'playing' });
      const entries = m.q.snapshot().entries;
      m.q.setEntries([...entries].reverse()); // c, b, a
      expect(m.current()).toBe('b');
      expect(m.state()).toBe('playing');
      m.q.next();
      expect(m.current()).toBe('a'); // follows the new order
    });
  });

  describe('repeat', () => {
    it("'all' wraps when the last entry ends, and on next()", () => {
      const m = queueFrom({ current: 'c', state: 'playing', repeat: 'all' });
      m.endCurrent();
      expect(m.state()).toBe('playing');
      expect(m.current()).toBe('a');

      m.q.goto(m.keyOf('c'), { play: true });
      m.q.next();
      expect(m.current()).toBe('a');
    });

    it("'one' restarts the current entry when it ends", () => {
      const m = queueFrom({ current: 'b', state: 'playing', repeat: 'one' });
      m.endCurrent();
      expect(m.state()).toBe('playing');
      expect(m.current()).toBe('b');
    });

    it('a repeat change applies to the next end', () => {
      const m = queueFrom({ current: 'c', state: 'playing' });
      m.q.setRepeat('all');
      m.endCurrent();
      expect(m.current()).toBe('a');
    });
  });
});
