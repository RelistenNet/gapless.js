import { describe, it, expect, vi } from 'vitest';
import { Queue } from '../../src/Queue';
import { StreamTrack } from '../../src/StreamTrack';
import { Track } from '../../src/Track';
import type { MockAudioElement } from '../setup';

vi.mock('../../src/streaming/decoders', async (orig) => ({
  ...(await orig<typeof import('../../src/streaming/decoders')>()),
  prewarmDecoders: vi.fn(async () => {}),
}));

function tracksOf(q: Queue): StreamTrack[] {
  return (q as unknown as { _tracks: StreamTrack[] })._tracks;
}

describe("playbackMethod 'STREAMING'", () => {
  it('builds StreamTracks; other methods keep plain Tracks', () => {
    const s = new Queue({ tracks: ['a.mp3', 'b.mp3'], playbackMethod: 'STREAMING' });
    expect(tracksOf(s).every((t) => t instanceof StreamTrack)).toBe(true);
    s.addTrack('c.mp3');
    expect(tracksOf(s)[2]).toBeInstanceOf(StreamTrack);
    const h = new Queue({ tracks: ['a.mp3'] });
    expect(tracksOf(h)[0]).not.toBeInstanceOf(StreamTrack);
  });

  it('plays at rate 1: the playbackRate option and setPlaybackRate are ignored, with a debug note', () => {
    const debug: string[] = [];
    const q = new Queue({
      tracks: ['a.mp3'],
      playbackMethod: 'STREAMING',
      playbackRate: 2,
      onDebug: (m) => debug.push(m),
    });
    expect(q.playbackRate).toBe(1);
    q.setPlaybackRate(1.5);
    expect(q.playbackRate).toBe(1);
    expect(q.currentTrack?.playbackRate).toBe(1);
    expect(debug.some((m) => m.includes('setPlaybackRate(1.5) ignored'))).toBe(true);
    // Other methods are unaffected.
    const h = new Queue({ tracks: ['a.mp3'] });
    h.setPlaybackRate(1.5);
    expect(h.playbackRate).toBe(1.5);
  });

  it('falls back to HYBRID for a file it cannot stream (no Range support), without an error', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(new Uint8Array(1000), { status: 200 }))
    );
    const errors: Error[] = [];
    const debug: string[] = [];
    const q = new Queue({
      tracks: ['a.mp3'],
      playbackMethod: 'STREAMING',
      onError: (e) => errors.push(e),
      onDebug: (m) => debug.push(m),
    });
    const t = tracksOf(q)[0];
    q.play();
    await vi.waitFor(() => expect(t.streamingFellBack).toBe(true));
    expect(debug.some((m) => m.includes("can't stream"))).toBe(true);
    expect(errors).toHaveLength(0);
    // Playing the HYBRID way: the element was started.
    await vi.waitFor(() =>
      expect((t.audio as unknown as MockAudioElement).play).toHaveBeenCalled()
    );
    expect(q.currentTrack?.streaming?.active).toBe(false);
  });

  /** A StreamTrack playing on a fake engine whose prepare() the test finishes. */
  function playingOnFakeEngine() {
    const q = new Queue({ tracks: ['a.mp3', 'b.mp3'], playbackMethod: 'STREAMING' });
    const t = tracksOf(q)[0];
    let finish!: () => void;
    const engine = {
      endTime: 50 as number | null,
      currentFileTime: 10,
      runStartFileTime: 0,
      source: { info: null },
      stats: { decoder: null },
      positionExact: true,
      prepare: vi.fn(() => new Promise<void>((r) => (finish = r))),
      play: vi.fn(),
      pause: vi.fn(),
      destroy: vi.fn(),
    };
    const tt = t as unknown as { _engine: unknown; _playing: boolean; _scheduledStart: unknown };
    tt._engine = engine;
    tt._playing = true;
    tt._scheduledStart = null;
    const endChanged = vi.spyOn(q, 'onEndTimeChanged');
    return { q, t, engine, finish: () => finish(), endChanged };
  }

  it('a seek while playing makes the end time unknown at once, until the new run is in place', async () => {
    // The queue reschedules the next track straight after seeking: it must
    // not see the old run's end time while the new one is being prepared.
    const { t, engine, finish, endChanged } = playingOnFakeEngine();
    expect(t.playbackEndContextTime).toBe(50);
    t.seek(100);
    expect(engine.prepare).toHaveBeenCalled();
    expect(t.playbackEndContextTime).toBeNull();
    expect(t.endTimePending).toBe(true);
    await Promise.resolve(); // told after the queue's own seek handling
    expect(endChanged).toHaveBeenCalledWith(t);
    engine.endTime = 80; // the new run, once started
    finish();
    await vi.waitFor(() => expect(t.playbackEndContextTime).toBe(80));
  });

  it('a pause right after a seek keeps the seek target (the new run is still being prepared)', async () => {
    // seek(100) then pause() before prepare() resolves: the old run still
    // says 10 s, and sampling it would overwrite the target, so the next
    // play() would prepare the old position and undo the seek.
    const { t, engine, finish } = playingOnFakeEngine();
    t.seek(100);
    t.pause();
    expect(t.currentTime).toBe(100);
    engine.currentFileTime = 100; // the prepared run is at the target
    finish();
    await Promise.resolve();
    await Promise.resolve();
    engine.prepare.mockClear();
    t.play();
    expect(engine.prepare).not.toHaveBeenCalled(); // plays the prepared run
    expect(engine.play).toHaveBeenCalled();
  });

  it('falling back to HYBRID while playing tells the queue its end time changed', () => {
    const { t, endChanged } = playingOnFakeEngine();
    (t as unknown as { _fallBack(e: unknown): void })._fallBack(new Error('decoder died'));
    expect(t.streamingFellBack).toBe(true);
    expect(endChanged).toHaveBeenCalledWith(t);
  });

  it("an unloaded track's aborted prepare is not a failure: no fallback, no download", async () => {
    // Unloading aborts the pending Range probe, which rejects prepare(). That
    // is the cancellation working, not streaming failing: falling back here
    // would start a whole-file HYBRID download for a track just unloaded.
    const errors: Error[] = [];
    const q = new Queue({
      tracks: ['a.mp3', 'b.mp3'],
      playbackMethod: 'STREAMING',
      onError: (e) => errors.push(e),
    });
    const t = tracksOf(q)[1];
    let fail!: (e: unknown) => void;
    const engine = {
      endTime: null,
      currentFileTime: null,
      runStartFileTime: null,
      source: { info: null },
      stats: { decoder: null },
      positionExact: true,
      prepare: vi.fn(() => new Promise<void>((_r, rej) => (fail = rej))),
      play: vi.fn(),
      pause: vi.fn(),
      destroy: vi.fn(),
    };
    const tt = t as unknown as { _engine: unknown; _source: unknown; _prepare(): Promise<void> };
    tt._engine = engine;
    tt._source = { url: 'b.mp3', info: null, release: vi.fn(), destroy: vi.fn() };
    void tt._prepare();
    expect(t.unload()).toBe(true);
    fail(new DOMException('The operation was aborted.', 'AbortError'));
    await new Promise((r) => setTimeout(r, 0));
    expect(t.streamingFellBack).toBe(false);
    expect(errors).toHaveLength(0);
    expect((t.audio as unknown as MockAudioElement).preload).not.toBe('auto');
  });

  it('resumes a suspended AudioContext when playing on an engine it already has', () => {
    // A preloaded engine (made before a user gesture), or a context the
    // browser suspended: play() must still resume the clock, or nothing sounds.
    const { q, t } = playingOnFakeEngine();
    (t as unknown as { _playing: boolean })._playing = false;
    const ctx = (globalThis as any)._mockAudioContext;
    ctx.state = 'suspended';
    ctx.resume.mockClear();
    t.play();
    expect(ctx.resume).toHaveBeenCalled();
    q.destroy(); // stop the progress loop play() started
  });

  it('an incoming track that falls back before its handoff starts loading the HYBRID way', () => {
    // Its streaming start is cancelled by the queue; if nothing loads the
    // replacement now, it sits idle until the current track ends.
    const { t } = playingOnFakeEngine();
    const tt = t as unknown as {
      _playing: boolean;
      _scheduledStart: unknown;
      _fallBack(e: unknown): void;
    };
    tt._playing = true;
    tt._scheduledStart = 30; // scheduled to start at the current track's end
    const preload = vi.spyOn(Track.prototype, 'preload');
    tt._fallBack(new Error('decoder died'));
    expect(t.streamingFellBack).toBe(true);
    expect(preload).toHaveBeenCalled();
    preload.mockRestore();
  });

  it("holds the next track's preload until the current one is audible and past its start-up", async () => {
    // Its first requests would otherwise compete with the start the listener
    // is waiting for (HYBRID has the same gate while its buffer decodes).
    // Buffered enough to start (LOADED) isn't enough: it must be playing,
    // with a few seconds decoded ahead.
    const q = new Queue({ tracks: ['a.mp3', 'b.mp3'], playbackMethod: 'STREAMING' });
    const [a, b] = tracksOf(q);
    const preload = vi.spyOn(b, 'preload').mockImplementation(() => {});
    const aa = a as unknown as { _playing: boolean; _loading: string; _settled: boolean };
    aa._playing = true;
    aa._loading = 'LOADED';
    aa._settled = false;
    (q as unknown as { _preloadAhead(t: unknown): void })._preloadAhead(a);
    expect(preload).not.toHaveBeenCalled();
    // It is past its start-up: the queue is told, and preloads the next.
    aa._settled = true;
    q.onPreloadReady(a);
    expect(preload).toHaveBeenCalled();
  });

  it("turns the engine's settled signal into startupSettled and a preload notice", async () => {
    const q = new Queue({ tracks: ['a.mp3', 'b.mp3'], playbackMethod: 'STREAMING' });
    const a = tracksOf(q)[0];
    const ready = vi.spyOn(q, 'onPreloadReady');
    const engine = (
      a as unknown as { _ensureEngine(): { cb: { onSettled?(): void } } }
    )._ensureEngine();
    expect(a.startupSettled).toBe(false);
    engine.cb.onSettled?.();
    expect(a.startupSettled).toBe(true);
    await Promise.resolve();
    expect(ready).toHaveBeenCalledWith(a);
  });

  it('reports streaming state in TrackInfo', () => {
    const q = new Queue({ tracks: ['a.mp3'], playbackMethod: 'STREAMING' });
    expect(q.currentTrack?.streaming).toEqual({
      active: true,
      buffering: false,
      positionExact: true,
      gaplessExact: true,
      decoder: null,
    });
    expect(q.currentTrack?.playbackType).toBe('WEBAUDIO');
  });
});
