// ---------------------------------------------------------------------------
// Key-based play order: insert / move / setEntries without interrupting the
// current track, and keeping the gapless schedule consistent.
// ---------------------------------------------------------------------------

import { describe, it, expect, vi } from 'vitest';
import { Queue } from '../../src/Queue';
import type { Entry } from '../../src/types';
import { _streamingDeps } from '../../src/engines/StreamingEngine';
import { advanceTime } from '../setup';
import { playersFor } from '../fakeStreaming';
import type { FakePlayer } from '../fakeStreaming';

const flush = async (n = 20) => {
  for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0));
};

const entry = (key: string): Entry => ({ key, url: `${key}.mp3` });

// oxlint-disable-next-line typescript/no-explicit-any
type Internal = any;

/**
 * The player for `url` holds its prepare() open (as while its first frames
 * download) until the returned release() is called.
 */
function holdPrepare(url: string) {
  let release: () => void = () => {
    throw new Error(`no prepare held for ${url}`);
  };
  const make = _streamingDeps.createPlayer;
  _streamingDeps.createPlayer = (o) => {
    const p = make(o) as unknown as FakePlayer;
    if (p.source.url === url) {
      const prepare = p.prepare.bind(p);
      p.prepare = (at, clipEnd, opts) =>
        new Promise<void>((resolve, reject) => {
          release = () => void prepare(at, clipEnd, opts).then(resolve, reject);
        });
    }
    return p as never;
  };
  return { release: () => release() };
}

/** Playing track 'a', 20 s in, with 'b' ready and its gapless start scheduled. */
async function playingWithScheduledNext(keys = ['a', 'b', 'c']) {
  const q = new Queue();
  q.setEntries(keys.map(entry), { play: false });
  q.play();
  advanceTime(20);
  await flush();
  const internal = q as Internal;
  expect(internal._scheduledNext?.key).toBe('b');
  return { q, internal };
}

function spyCurrent(internal: Internal) {
  const cur = internal._currentTrack;
  return {
    cur,
    play: vi.spyOn(cur, 'play'),
    pause: vi.spyOn(cur, 'pause'),
    deactivate: vi.spyOn(cur, 'deactivate'),
    seek: vi.spyOn(cur, 'seek'),
  };
}

function expectUntouched(spies: ReturnType<typeof spyCurrent>) {
  expect(spies.play).not.toHaveBeenCalled();
  expect(spies.pause).not.toHaveBeenCalled();
  expect(spies.deactivate).not.toHaveBeenCalled();
  expect(spies.seek).not.toHaveBeenCalled();
  expect(spies.cur.isPlaying).toBe(true);
}

describe('setEntries', () => {
  it('starts at startKey', () => {
    const q = new Queue();
    q.setEntries(['a', 'b', 'c'].map(entry), { startKey: 'b' });
    expect(q.currentKey).toBe('b');
    expect(q.keys).toEqual(['a', 'b', 'c']);
  });

  it('keeps the playing track when its key survives, and ignores startKey', async () => {
    const { q, internal } = await playingWithScheduledNext();
    const spies = spyCurrent(internal);
    q.setEntries(['x', 'a', 'b', 'y'].map(entry), { startKey: 'x' });
    expect(q.currentKey).toBe('a');
    expect(q.currentTrackIndex).toBe(1);
    expectUntouched(spies);
  });

  it('reuses Track instances (and their loaded audio) for surviving keys', async () => {
    const { q, internal } = await playingWithScheduledNext();
    const b = internal._tracks[1];
    expect(b.isBufferLoaded).toBe(true);
    expect(playersFor('b.mp3')).toHaveLength(1);

    q.setEntries(['a', 'b', 'c', 'd'].map(entry));
    expect(internal._tracks[1]).toBe(b);
    expect(b.isBufferLoaded).toBe(true);
    // Not loaded again: still its one player, still scheduled.
    expect(playersFor('b.mp3')).toHaveLength(1);
    expect(playersFor('b.mp3')[0].destroyed).toBe(false);
    expect(internal._scheduledNext).toBe(b);
  });

  it('moves to startKey when the playing key is dropped', async () => {
    const { q, internal } = await playingWithScheduledNext();
    const old = internal._currentTrack;
    q.setEntries(['x', 'y'].map(entry), { startKey: 'y' });
    expect(q.currentKey).toBe('y');
    expect(q.isPlaying).toBe(true);
    expect(old.isPlaying).toBe(false);
    // Dropped: its player is destroyed, so it makes no more sound.
    expect(playersFor('a.mp3')[0].destroyed).toBe(true);
    expect(playersFor('a.mp3')[0].isPlaying).toBe(false);
  });

  it('empties the queue', async () => {
    const { q } = await playingWithScheduledNext();
    q.setEntries([]);
    expect(q.keys).toEqual([]);
    expect(q.queueSnapshot.context.trackCount).toBe(0);
    expect(q.queueSnapshot.state).toBe('idle');
    expect(q.isPlaying).toBe(false);
  });
});

describe('insert', () => {
  it('after current keeps the current track playing', async () => {
    const { q, internal } = await playingWithScheduledNext();
    const spies = spyCurrent(internal);
    q.insert([entry('n1'), entry('n2')], { after: 'current' });
    expect(q.keys).toEqual(['a', 'n1', 'n2', 'b', 'c']);
    expect(q.currentKey).toBe('a');
    expectUntouched(spies);
  });

  it('after current cancels the scheduled start of the old next track', async () => {
    const { q, internal } = await playingWithScheduledNext();
    const n1 = holdPrepare('n1.mp3');
    const b = internal._tracks[1];
    const cancel = vi.spyOn(b, 'cancelGaplessStart');
    q.insert([entry('n1')], { after: 'current' });
    expect(cancel).toHaveBeenCalled();
    expect(b.hasScheduledStart).toBe(false);
    // n1 isn't ready yet, so nothing is scheduled until it is…
    await flush();
    expect(internal._scheduledNext).toBeNull();
    // …and once it is, n1 (not b) gets the gapless start.
    n1.release();
    await flush();
    expect(internal._scheduledNext?.key).toBe('n1');
    expect(internal._scheduledNext.hasScheduledStart).toBe(true);
  });

  it('at the end leaves the gapless schedule alone', async () => {
    const { q, internal } = await playingWithScheduledNext();
    const b = internal._tracks[1];
    const cancel = vi.spyOn(b, 'cancelGaplessStart');
    q.insert([entry('z')], { after: 'end' });
    expect(cancel).not.toHaveBeenCalled();
    expect(internal._scheduledNext).toBe(b);
  });

  it('before current shifts the current index, not the current track', async () => {
    const { q, internal } = await playingWithScheduledNext();
    const spies = spyCurrent(internal);
    q.insert([entry('h1'), entry('h2')], { after: 'start' });
    expect(q.currentTrackIndex).toBe(2);
    expect(q.currentKey).toBe('a');
    expect(internal._scheduledNext?.key).toBe('b');
    expectUntouched(spies);
  });

  it('into an empty queue makes the first entry current', () => {
    const q = new Queue();
    q.insert([entry('a'), entry('b')], { after: 'current' });
    expect(q.keys).toEqual(['a', 'b']);
    expect(q.currentKey).toBe('a');
  });

  it('after an unknown key is a no-op', () => {
    const q = new Queue();
    q.setEntries([entry('a')]);
    q.insert([entry('b')], { after: 'nope' });
    expect(q.keys).toEqual(['a']);
  });
});

describe('move', () => {
  it('moving the current track keeps it playing', async () => {
    const { q, internal } = await playingWithScheduledNext();
    const spies = spyCurrent(internal);
    q.move('a', { after: 'c' });
    expect(q.keys).toEqual(['b', 'c', 'a']);
    expect(q.currentKey).toBe('a');
    expect(q.currentTrackIndex).toBe(2);
    expectUntouched(spies);
    // Nothing follows 'a' now.
    expect(internal._scheduledNext).toBeNull();
  });

  it('moving a later track into the next slot reschedules gapless onto it', async () => {
    const { q, internal } = await playingWithScheduledNext(['a', 'b', 'c']);
    q.move('c', { after: 'a' });
    expect(q.keys).toEqual(['a', 'c', 'b']);
    await flush();
    expect(internal._scheduledNext?.key).toBe('c');
  });
});

describe('advancing after an edit', () => {
  it('the track that ends hands off to the new next track', async () => {
    const { q, internal } = await playingWithScheduledNext();
    q.insert([entry('n1')], { after: 'current' });
    await flush();
    q.onTrackEnded(internal._currentTrack);
    expect(q.currentKey).toBe('n1');
    expect(internal._currentTrack.isPlaying).toBe(true);
  });

  it('callbacks from a dropped track are ignored', async () => {
    const { q, internal } = await playingWithScheduledNext();
    const b = internal._tracks[1];
    q.remove('b');
    const transition = vi.spyOn(q as unknown as { _transition: () => void }, '_transition');
    // The dropped track's stale index (1) now belongs to 'c'.
    q.onTrackBufferReady(b);
    q.onPreloadReady(b);
    expect(transition).not.toHaveBeenCalled();
  });

  it('remove(key) on the current track advances', async () => {
    const { q } = await playingWithScheduledNext();
    q.remove('a');
    expect(q.currentKey).toBe('b');
    expect(q.isPlaying).toBe(true);
  });
});

describe('large queues', () => {
  it('builds and reorders 400 entries quickly', () => {
    const keys = Array.from({ length: 400 }, (_, i) => `t${i}`);
    const q = new Queue();

    let t0 = performance.now();
    q.setEntries(keys.map(entry), { startKey: 't200' });
    const build = performance.now() - t0;

    // A full shuffle-style reorder keeping the current track.
    const shuffled = [...keys].sort(() => Math.random() - 0.5);
    t0 = performance.now();
    q.setEntries(shuffled.map(entry));
    const reorder = performance.now() - t0;

    t0 = performance.now();
    for (let i = 0; i < 50; i++) q.insert([entry(`n${i}`)], { after: 'current' });
    const inserts = (performance.now() - t0) / 50;

    // oxlint-disable-next-line no-console
    console.info(
      `400 entries: build ${build.toFixed(1)}ms, reorder ${reorder.toFixed(1)}ms, insert ${inserts.toFixed(2)}ms each`
    );
    expect(q.currentKey).toBe('t200');
    expect(q.keys).toHaveLength(450);
    q.destroy();
  });
});
