// ---------------------------------------------------------------------------
// Tracks that leave the preload window are unloaded: their streaming player
// is destroyed and their source released, so an in-flight download doesn't
// compete with the new next track for bandwidth, and decoded audio doesn't
// hold memory. They load again if they come back into the window.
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
const entry = (key: string): Entry => ({ key, url: `${key}.mp3`, skipHEAD: true });

// oxlint-disable-next-line typescript/no-explicit-any
type Internal = any;

interface Held {
  /** Finish the held prepare as the fake would have (ready, then resolve). */
  release(): void;
  /** Fail the held prepare. */
  fail(e?: Error): void;
}

/**
 * Players for URLs (file names without .mp3) in `hang` hold their prepare()
 * open, as a real player does while its first frames download. Each held
 * prepare is recorded by name (newest last), to finish or fail later.
 */
function holdPrepares(hang: string[]) {
  const held = new Map<string, Held[]>();
  const make = _streamingDeps.createPlayer;
  _streamingDeps.createPlayer = (o) => {
    const p = make(o) as unknown as FakePlayer;
    const name = p.source.url.replace(/\.mp3$/, '');
    if (hang.includes(name)) {
      const prepare = p.prepare.bind(p);
      p.prepare = (at, clipEnd, opts) => {
        p.calls.push({ op: 'prepare (held)', arg: at });
        return new Promise<void>((resolve, reject) => {
          const list = held.get(name) ?? [];
          list.push({
            release: () => {
              // A destroyed player makes no more callbacks.
              if (p.destroyed) return resolve();
              void prepare(at, clipEnd, opts).then(resolve, reject);
            },
            fail: (e = new Error('download failed')) => reject(e),
          });
          held.set(name, list);
        });
      };
    }
    return p as never;
  };
  return { held: (name: string) => held.get(name)?.at(-1) };
}

const player = (key: string) => playersFor(`${key}.mp3`).at(-1);

/**
 * Playing 'a' and 20 s in, past the speculative-preload threshold, so the
 * whole window preloads; tracks in `hang` stay mid-download.
 */
async function playingWithNextDownloading(keys: string[], hang: string[], preloadNumTracks = 1) {
  const held = holdPrepares(hang);
  const onError = vi.fn();
  const q = new Queue({ preloadNumTracks, onError });
  q.setEntries(keys.map(entry), { play: false });
  q.play();
  await flush(); // 'a' streams…
  advanceTime(20); // …plays past the threshold…
  q.preloadNumTracks = preloadNumTracks; // …and the window is preloaded again.
  await flush();
  return { q, internal: q as Internal, onError, ...held };
}

describe('cancelling displaced preloads', () => {
  it('a reorder that moves the downloading next track out of the window unloads it', async () => {
    const { q, internal } = await playingWithNextDownloading(['a', 'b', 'c', 'd'], ['b']);
    expect(player('b')?.destroyed).toBe(false);
    expect(internal._tracks[1].webAudioLoadingState).toBe('LOADING');

    q.setEntries(['a', 'c', 'd', 'b'].map(entry)); // shuffle mid-track
    await flush();

    expect(player('b')?.destroyed).toBe(true);
    const b = internal._tracks[3];
    expect(b.key).toBe('b');
    expect(b.webAudioLoadingState).toBe('NONE');
    // The new next track loads and gets the gapless start.
    expect(player('c')).toBeDefined();
    expect(internal._scheduledNext?.key).toBe('c');
  });

  it('a move that keeps "next" but pushes a downloading track out of the window unloads it', async () => {
    const { q, internal } = await playingWithNextDownloading(['a', 'b', 'c', 'd'], ['c'], 2);
    expect(internal._tracks[2].webAudioLoadingState).toBe('LOADING');
    expect(player('c')?.destroyed).toBe(false);
    q.move('c', { after: 'd' }); // next is still 'b'
    await flush();
    expect(player('c')?.destroyed).toBe(true);
    expect(player('b')?.destroyed).toBe(false);
  });

  it('a cancelled track can be preloaded again when it comes back into the window', async () => {
    const { q, internal } = await playingWithNextDownloading(['a', 'b', 'c'], ['b']);
    const first = player('b')!;
    q.move('b', { after: 'c' });
    await flush();
    expect(first.destroyed).toBe(true);

    q.move('b', { after: 'a' });
    await flush();
    const second = player('b')!;
    expect(second).not.toBe(first); // a fresh player and source
    expect(second.destroyed).toBe(false);
    expect(internal._tracks[1].webAudioLoadingState).toBe('LOADING');
  });

  it('releases the loaded audio of a track moved out of the window', async () => {
    const { q, internal } = await playingWithNextDownloading(['a', 'b', 'c'], []);
    const b = internal._tracks[1];
    expect(b.isBufferLoaded).toBe(true);
    q.move('b', { after: 'c' });
    await flush();
    expect(b.isBufferLoaded).toBe(false);
    expect(b.webAudioLoadingState).toBe('NONE');
    expect(playersFor('b.mp3')[0].destroyed).toBe(true);
    expect(internal._tracks[1].key).toBe('c'); // c, now next, loads instead
    expect(internal._tracks[1].webAudioLoadingState).toBe('LOADED');

    q.move('b', { after: 'a' }); // back in the window: loads again
    await flush();
    expect(b.isBufferLoaded).toBe(true);
    expect(b.webAudioLoadingState).toBe('LOADED');
    expect(internal._scheduledNext).toBe(b);
  });

  it('drops a prepare in progress when its track leaves the window (late success ignored)', async () => {
    const { q, internal, held } = await playingWithNextDownloading(['a', 'b', 'c'], ['b']);
    const b = internal._tracks[1];
    expect(b.webAudioLoadingState).toBe('LOADING');
    const pending = held('b')!;

    q.move('b', { after: 'c' }); // out of the window mid-download
    await flush();
    expect(b.webAudioLoadingState).toBe('NONE');
    pending.release(); // it lands late
    await flush();
    expect(b.isBufferLoaded).toBe(false);
    expect(b.webAudioLoadingState).toBe('NONE');
    expect(internal._scheduledNext?.key).toBe('c');
  });

  it('a prepare that fails after its track left the window does not fall back', async () => {
    const { q, internal, held, onError } = await playingWithNextDownloading(['a', 'b', 'c'], ['b']);
    const b = internal._tracks[1];
    const pending = held('b')!;
    q.move('b', { after: 'c' });
    await flush();
    pending.fail(new Error('aborted'));
    await flush();
    expect(b.streamingFellBack).toBe(false);
    expect(b.playbackType).toBe('WEBAUDIO');
    expect(b.audio).toBeNull();
    expect(b.webAudioLoadingState).toBe('NONE');
    expect(onError).not.toHaveBeenCalled();
  });

  it('releases the track that just played once the queue moves on', async () => {
    const { q, internal } = await playingWithNextDownloading(['a', 'b', 'c'], []);
    const a = internal._tracks[0];
    expect(a.isBufferLoaded).toBe(true);
    q.pause();
    internal.onTrackEnded(a); // a → b
    await flush();
    expect(q.currentKey).toBe('b');
    expect(a.isBufferLoaded).toBe(false);
    expect(playersFor('a.mp3')[0].destroyed).toBe(true);
    expect(internal._tracks[1].isBufferLoaded).toBe(true); // b, current, keeps its audio
    expect(player('b')?.destroyed).toBe(false);
  });

  it('never unloads the current track', async () => {
    const { q, internal } = await playingWithNextDownloading(['a', 'b'], ['a']);
    expect(internal._currentTrack.webAudioLoadingState).toBe('LOADING');
    q.setEntries(['b', 'a'].map(entry));
    q.insert([entry('x')], { after: 'start' });
    await flush();
    expect(player('a')?.destroyed).toBe(false);
    expect(internal._currentTrack.key).toBe('a');
    expect(internal._currentTrack.webAudioLoadingState).toBe('LOADING');
  });

  it('a track ending while paused moves the window too', async () => {
    // The queue machine's paused TRACK_ENDED branch didn't run preloadAhead.
    const { q, internal } = await playingWithNextDownloading(['a', 'b', 'c'], ['c']);
    expect(player('c')).toBeUndefined(); // only b is in the window
    q.pause();
    internal.onTrackEnded(internal._currentTrack); // a → b, still paused
    await flush();
    expect(q.currentKey).toBe('b');
    expect(q.isPaused).toBe(true);
    expect(player('c')).toBeDefined(); // c, now next, starts downloading
    expect(internal._tracks[2].webAudioLoadingState).toBe('LOADING');
  });

  it('a next track that fell back to an element does not hold up the tracks after it', async () => {
    const { q, internal } = await playingWithNextDownloading(['a', 'b', 'c'], []);
    const b = internal._tracks[1];
    player('b')!.fail(new Error('no Range support'));
    await flush();
    expect(b.playbackType).toBe('HTML5');
    expect(internal._scheduledNext).toBeNull(); // an element can't start on the clock
    expect(player('c')).toBeUndefined();

    q.preloadNumTracks = 2;
    await flush();
    expect(player('c')?.destroyed).toBe(false);
    expect(internal._tracks[2].isBufferLoaded).toBe(true);
  });

  it('a goto far away unloads preloads that are no longer ahead', async () => {
    const { q } = await playingWithNextDownloading(['a', 'b', 'c', 'd', 'e'], ['b']);
    expect(player('b')?.destroyed).toBe(false);
    q.goto('d', { play: true });
    await flush();
    expect(player('b')?.destroyed).toBe(true);
    expect(player('a')?.destroyed).toBe(true);
  });
});

describe('replaying an unloaded track', () => {
  it('streams it again from a fresh player', async () => {
    const q = new Queue({ preloadNumTracks: 0 });
    q.setEntries([entry('a')], { play: false });
    q.play();
    await flush();
    const a = (q as Internal)._tracks[0];
    expect(a.playbackType).toBe('WEBAUDIO');
    const first = player('a')!;

    q.pause();
    a.deactivate();
    expect(a.unload()).toBe(true); // released, as when it leaves the window
    expect(first.destroyed).toBe(true);
    a.activate();

    q.play();
    await flush();
    const second = player('a')!;
    expect(second).not.toBe(first);
    expect(second.destroyed).toBe(false);
    expect(a.machineState).toBe('streaming');
    expect(a.playbackType).toBe('WEBAUDIO');
    expect(a.isPlaying).toBe(true);
    expect(a.webAudioLoadingState).toBe('LOADED');
  });

  it('does not unload a playing track', async () => {
    const q = new Queue({ preloadNumTracks: 0 });
    q.setEntries([entry('a')], { play: false });
    q.play();
    await flush();
    const a = (q as Internal)._tracks[0];
    expect(a.unload()).toBe(false);
    expect(player('a')?.destroyed).toBe(false);
  });
});

describe('a track that finished streaming', () => {
  it('lets go of its player and source once the queue moves on', async () => {
    const q = new Queue({ preloadNumTracks: 0 });
    q.setEntries([entry('a'), entry('b')], { play: false });
    q.play();
    await flush();
    const a = (q as Internal)._tracks[0];
    expect(a.playbackType).toBe('WEBAUDIO');
    expect(a.isBufferLoaded).toBe(true);

    // a ends; the queue moves on to b and unloads a, now outside the window.
    advanceTime(180);
    player('a')!.end();
    await flush();
    expect(q.currentKey).toBe('b');
    expect(a.webAudioLoadingState).toBe('NONE');
    expect(a.isBufferLoaded).toBe(false);
    expect(player('a')?.destroyed).toBe(true);
  });
});
