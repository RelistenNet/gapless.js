// ---------------------------------------------------------------------------
// HTML5_ONLY plays a whole queue on one <audio> element, downloads the next
// file ahead for it, and keeps reporting in the background. Written against
// what iOS Safari does: it refuses play() on an element no tap has started,
// and stops animation frames with the screen locked.
// ---------------------------------------------------------------------------

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Queue } from '../../src/Queue';
import type { GaplessOptions, TrackInfo } from '../../src/types';
import { MockAudioElement } from '../setup';

/** Whether a tap is being handled now. */
let tapping = false;
let elements: PhoneAudio[] = [];

/** An element that plays by itself only once a tap has started it, and loads as a real one does. */
class PhoneAudio extends MockAudioElement {
  allowed = false;
  error: { code: number; message: string } | null = null;
  ontimeupdate: (() => void) | null = null;
  sources: string[] = [];
  constructor() {
    super();
    elements.push(this);
    let src = '';
    Object.defineProperty(this, 'src', {
      get: () => src,
      set: (v: string) => {
        src = v;
        if (!v) return;
        this.sources.push(v);
        this.currentTime = 0;
        this.readyState = 0;
        this.duration = NaN;
        this.ended = false;
        this.error = null;
      },
    });
  }
  play = vi.fn(() => {
    if (tapping) this.allowed = true;
    if (!this.allowed) return Promise.reject(new DOMException('no gesture', 'NotAllowedError'));
    this.paused = false;
    return Promise.resolve();
  });
  /** The element's clock moves, with no animation frame. */
  runTo(time: number) {
    this.currentTime = time;
    this.ontimeupdate?.();
  }
}

const flush = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};
const tap = (run: () => void) => {
  tapping = true;
  run();
  tapping = false;
};

/** Files answer when `finish` is called, or fail. */
let downloads: Record<
  string,
  { finish(length?: number | null, chunks?: Uint8Array[]): void; fail(): void; signal: AbortSignal }
> = {};
let now = 0;

beforeEach(() => {
  elements = [];
  downloads = {};
  now = 0;
  vi.stubGlobal('Audio', PhoneAudio);
  // The screen is locked: frames are asked for and never come.
  vi.stubGlobal('requestAnimationFrame', () => 1);
  vi.stubGlobal('cancelAnimationFrame', () => {});
  vi.spyOn(performance, 'now').mockImplementation(() => (now += 250));
  vi.stubGlobal(
    'fetch',
    vi.fn(
      (url: string, { signal }: RequestInit) =>
        new Promise((resolve, reject) => {
          downloads[url] = {
            signal: signal!,
            finish: (length = 10, chunks = [new Uint8Array(10)]) =>
              resolve({
                ok: true,
                headers: new Headers(length === null ? {} : { 'content-length': String(length) }),
                body: {
                  getReader: () => {
                    const left = [...chunks];
                    return {
                      read: () => Promise.resolve({ done: left.length === 0, value: left.shift() }),
                    };
                  },
                },
              }),
            fail: () => reject(new TypeError('Load failed')),
          };
        })
    )
  );
  let blobs = 0;
  vi.spyOn(URL, 'createObjectURL').mockImplementation(() => `blob:${++blobs}`);
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

const queue = (opts: GaplessOptions = {}) => {
  const q = new Queue({ playbackMethod: 'HTML5_ONLY', ...opts });
  q.setEntries(
    ['a', 'b', 'c'].map((key) => ({ key, url: `${key}.mp3` })),
    { play: false }
  );
  return q;
};
/** The element with music on it (the queue also keeps a silent one for the OS controls). */
const player = () => {
  const playing = elements.filter((e) => !e.loop);
  expect(playing).toHaveLength(1);
  return playing[0];
};

describe('one element', () => {
  it('goes on to the next track with no tap, on the element the tap started', async () => {
    const onPlayBlocked = vi.fn();
    const q = queue({ onPlayBlocked, preloadNumTracks: 0 });
    tap(() => q.play());
    for (const next of ['b', 'c']) {
      player().simulateEnded();
      await flush();
      expect(q.currentKey).toBe(next);
      expect(q.isPlaying).toBe(true);
      expect(player().paused).toBe(false);
    }
    expect(player().sources).toEqual(['a.mp3', 'b.mp3', 'c.mp3']);
    expect(onPlayBlocked).not.toHaveBeenCalled();
  });

  it('is still the one after the queue is replaced', async () => {
    const q = queue({ preloadNumTracks: 0 });
    tap(() => q.play());
    q.setEntries([{ key: 'x', url: 'x.mp3' }], { play: true });
    await flush();
    expect(q.isPlaying).toBe(true);
    expect(player().src).toBe('x.mp3');
  });

  it("ignores an end and an error left over from the last track's source", async () => {
    const onError = vi.fn();
    const q = queue({ preloadNumTracks: 0, onError });
    tap(() => q.play());
    q.next();
    player().onended?.();
    player().onerror?.(new Event('error'));
    await flush();
    expect(q.currentKey).toBe('b');
    expect(onError).not.toHaveBeenCalled();
  });

  it('starts the same track over from its start', async () => {
    const q = queue({ preloadNumTracks: 0, repeat: 'one' });
    tap(() => q.play());
    player().simulateLoadedMetadata(100);
    player().currentTime = 100;
    player().simulateEnded();
    await flush();
    expect(q.currentKey).toBe('a');
    expect(player().currentTime).toBe(0);
    expect(player().paused).toBe(false);
  });

  it("destroying a track that doesn't have it leaves it playing", () => {
    const q = queue({ preloadNumTracks: 0 });
    tap(() => q.play());
    q.remove('b');
    expect(player().paused).toBe(false);
    expect(player().src).toBe('a.mp3');
  });
});

describe('preloading', () => {
  it('downloads the next file once this one has played a little, and plays that copy', async () => {
    const q = queue();
    tap(() => q.play());
    player().runTo(2);
    await flush();
    expect(Object.keys(downloads)).toEqual([]);
    player().runTo(6);
    await flush();
    expect(Object.keys(downloads)).toEqual(['b.mp3']);
    downloads['b.mp3'].finish();
    await flush();
    player().simulateEnded();
    await flush();
    expect(player().sources).toEqual(['a.mp3', 'blob:1']);
    expect(q.tracks[1].trackUrl).toBe('b.mp3');
  });

  it('plays from the network when the file is not all here, and stops the download', async () => {
    const q = queue();
    tap(() => q.play());
    player().runTo(6);
    await flush();
    player().simulateEnded();
    await flush();
    expect(downloads['b.mp3'].signal.aborted).toBe(true);
    expect(player().src).toBe('b.mp3');
    expect(q.isPlaying).toBe(true);
  });

  it.each([
    ['fails', () => downloads['b.mp3'].fail()],
    ['is too large to hold', () => downloads['b.mp3'].finish(200 * 1024 * 1024)],
    [
      'turns out too large, with no length given',
      () => {
        // Only its size is read: no need to allocate it.
        const chunk = { byteLength: 60 * 1024 * 1024 } as Uint8Array;
        downloads['b.mp3'].finish(null, [chunk, chunk, chunk]);
      },
    ],
  ])('a download that %s is no error: the element plays the file', async (_, settle) => {
    const onError = vi.fn();
    const q = queue({ onError });
    tap(() => q.play());
    player().runTo(6);
    await flush();
    settle();
    await flush();
    player().simulateEnded();
    await flush();
    expect(player().src).toBe('b.mp3');
    expect(q.isPlaying).toBe(true);
    expect(onError).not.toHaveBeenCalled();
  });

  it('a copy that will not play gives way to the original, from the same place', async () => {
    const onError = vi.fn();
    const q = queue({ onError });
    tap(() => q.play());
    player().runTo(6);
    await flush();
    downloads['b.mp3'].finish();
    await flush();
    // The refusal can come before the error event.
    player().play.mockImplementationOnce(() =>
      Promise.reject(new DOMException('no source', 'NotSupportedError'))
    );
    player().simulateEnded();
    await flush();
    player().currentTime = 12;
    player().error = { code: 4, message: '' };
    player().onerror?.(new Event('error'));
    expect(player().src).toBe('b.mp3');
    player().simulateLoadedMetadata(100);
    expect(player().currentTime).toBe(12);
    expect(q.isPlaying).toBe(true);
    expect(onError).not.toHaveBeenCalled();
  });

  it('lets a copy go once its track is behind', async () => {
    const q = queue();
    tap(() => q.play());
    player().runTo(6);
    await flush();
    downloads['b.mp3'].finish();
    await flush();
    q.next();
    expect(URL.revokeObjectURL).not.toHaveBeenCalled();
    q.next();
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:1');
  });

  it('downloads nothing with preloading off', async () => {
    const q = queue({ preloadNumTracks: 0 });
    tap(() => q.play());
    player().runTo(30);
    await flush();
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('with no animation frames (a locked phone)', () => {
  it('reports progress by the element’s clock, on later tracks too', async () => {
    const seen: Array<[string, number]> = [];
    const onProgress = (t: TrackInfo) => t.isPlaying && seen.push([t.key, t.currentTime]);
    const q = queue({ preloadNumTracks: 0, onProgress });
    tap(() => q.play());
    player().runTo(1);
    player().runTo(1.25);
    player().simulateEnded();
    await flush();
    player().runTo(3);
    expect(seen).toEqual([
      ['a', 1],
      ['a', 1.25],
      ['b', 3],
    ]);
  });

  it('ends a clip', async () => {
    const q = new Queue({ playbackMethod: 'HTML5_ONLY', preloadNumTracks: 0 });
    q.setEntries([
      { key: 'a', url: 'a.mp3', end: 10 },
      { key: 'b', url: 'b.mp3' },
    ]);
    tap(() => q.play());
    player().runTo(10.1);
    await flush();
    expect(q.currentKey).toBe('b');
    expect(player().paused).toBe(false);
  });
});
