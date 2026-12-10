import { describe, it, expect, vi } from 'vitest';
import { Queue } from '../../src/Queue';
import type { Track } from '../../src/Track';
import { StreamingEngine, _streamingDeps } from '../../src/engines/StreamingEngine';
import { Html5Engine } from '../../src/engines/Html5Engine';
import type { MockAudioElement } from '../setup';
import { advanceTime } from '../setup';
import { playersFor, useRealStreaming } from '../fakeStreaming';
import type { FakePlayer } from '../fakeStreaming';

vi.mock('../../src/streaming/decoders', async (orig) => ({
  ...(await orig<typeof import('../../src/streaming/decoders')>()),
  prewarmDecoders: vi.fn(async () => {}),
}));

function tracksOf(q: Queue): Track[] {
  return (q as unknown as { _tracks: Track[] })._tracks;
}

function engineOf(t: Track): unknown {
  return (t as unknown as { _engine: unknown })._engine;
}

const flush = async () => {
  for (let i = 0; i < 4; i++) await Promise.resolve();
};

/**
 * Make the fake players' prepare() wait for the test (it is synchronous by
 * default): a run being prepared, as after a seek over the network.
 * `finish()` completes the latest held prepare, `fail(e)` rejects it.
 */
function holdPrepares() {
  let pending: { ok: () => void; err: (e: unknown) => void } | null = null;
  const make = _streamingDeps.createPlayer;
  _streamingDeps.createPlayer = ((o: never) => {
    const p = make(o) as unknown as FakePlayer;
    const real = p.prepare.bind(p);
    p.prepare = (at, clipEnd, opts) => {
      p.calls.push({ op: 'prepare (held)', arg: at });
      return new Promise<void>((resolve, reject) => {
        pending = {
          ok: () => {
            void real(at, clipEnd, opts);
            resolve();
          },
          err: reject,
        };
      });
    };
    return p;
  }) as never;
  return {
    finish: () => pending!.ok(),
    fail: (e: unknown) => pending!.err(e),
  };
}

/** Hold every new fake player's start-up settling until the test calls settle(). */
function holdSettles(): void {
  const make = _streamingDeps.createPlayer;
  _streamingDeps.createPlayer = ((o: never) => {
    const p = make(o) as unknown as FakePlayer;
    p.holdSettle = true;
    return p;
  }) as never;
}

describe("playbackMethod 'STREAMING'", () => {
  it('plays tracks on a StreamingEngine; HTML5_ONLY on an <audio> element', () => {
    const s = new Queue({ tracks: ['a.mp3', 'b.mp3'], playbackMethod: 'STREAMING' });
    expect(tracksOf(s).every((t) => engineOf(t) instanceof StreamingEngine)).toBe(true);
    s.addTrack('c.mp3');
    expect(engineOf(tracksOf(s)[2])).toBeInstanceOf(StreamingEngine);
    expect(tracksOf(s)[0].audio).toBeNull();
    const h = new Queue({ tracks: ['a.mp3'], playbackMethod: 'HTML5_ONLY' });
    expect(engineOf(tracksOf(h)[0])).toBeInstanceOf(Html5Engine);
    expect(tracksOf(h)[0].audio).not.toBeNull();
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
    expect(debug.some((m) => m.includes('playbackRate 2 ignored'))).toBe(true);
    q.setPlaybackRate(1.5);
    expect(q.playbackRate).toBe(1);
    expect(q.currentTrack?.playbackRate).toBe(1);
    expect(debug.some((m) => m.includes('setPlaybackRate(1.5) ignored'))).toBe(true);
    // HTML5_ONLY is unaffected.
    const h = new Queue({ tracks: ['a.mp3'], playbackMethod: 'HTML5_ONLY' });
    h.setPlaybackRate(1.5);
    expect(h.playbackRate).toBe(1.5);
  });

  it('falls back to an <audio> element for a file it cannot stream (no Range support), without an error', async () => {
    useRealStreaming();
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
    // Playing on the element now.
    expect(t.playbackType).toBe('HTML5');
    await vi.waitFor(() =>
      expect((t.audio as unknown as MockAudioElement).play).toHaveBeenCalled()
    );
    expect(q.currentTrack?.streaming?.active).toBe(false);
    q.destroy();
  });

  /** Track a playing at 10 s on a fake player whose next prepare() the test finishes. */
  async function playingWithHeldPrepare() {
    const q = new Queue({ tracks: ['a.mp3', 'b.mp3'], playbackMethod: 'STREAMING' });
    const t = tracksOf(q)[0];
    q.play();
    // a's first run is prepared (synchronously); hold the next one.
    const p = playersFor('a.mp3')[0];
    let finish!: () => void;
    const real = p.prepare.bind(p);
    p.prepare = vi.fn(
      (at: number, clipEnd: number | null, opts?: { playing?: boolean }) =>
        new Promise<void>((resolve) => {
          finish = () => {
            void real(at, clipEnd, opts);
            resolve();
          };
        })
    );
    await flush();
    advanceTime(10);
    expect(t.currentTime).toBe(10);
    const endChanged = vi.spyOn(q, 'onEndTimeChanged');
    return { q, t, p, finish: () => finish(), endChanged };
  }

  it('a seek while playing makes the end time unknown at once, until the new run is in place', async () => {
    // The queue reschedules the next track straight after seeking: it must
    // not see the old run's end time while the new one is being prepared.
    const { q, t, p, finish, endChanged } = await playingWithHeldPrepare();
    expect(t.playbackEndContextTime).toBe(180);
    t.seek(100);
    expect(p.prepare).toHaveBeenCalled();
    expect(p.endTime).not.toBeNull(); // the old run still has one
    expect(t.playbackEndContextTime).toBeNull();
    expect(t.endTimePending).toBe(true);
    await Promise.resolve(); // told after the queue's own seek handling
    expect(endChanged).toHaveBeenCalledWith(t);
    finish(); // the new run starts at 100 s, ctx 10: ends at 10 + 80
    await vi.waitFor(() => expect(t.playbackEndContextTime).toBe(90));
    q.destroy();
  });

  it('a pause right after a seek keeps the seek target (the new run is still being prepared)', async () => {
    // seek(100) then pause() before prepare() resolves: the old run still
    // says 10 s, and sampling it would overwrite the target, so the next
    // play() would prepare the old position and undo the seek.
    const { q, t, p, finish } = await playingWithHeldPrepare();
    t.seek(100);
    t.pause();
    expect(t.currentTime).toBe(100);
    finish(); // the prepared run is at the target
    await flush();
    expect(p.currentFileTime).toBe(100);
    vi.mocked(p.prepare).mockClear();
    const plays = p.calls.filter((c) => c.op === 'play').length;
    t.play();
    expect(p.prepare).not.toHaveBeenCalled(); // plays the prepared run
    expect(p.calls.filter((c) => c.op === 'play').length).toBe(plays + 1);
    q.destroy();
  });

  it('falling back to <audio> while playing tells the queue its end time changed', async () => {
    const errors: Error[] = [];
    const q = new Queue({
      tracks: ['a.mp3', 'b.mp3'],
      playbackMethod: 'STREAMING',
      onError: (e) => errors.push(e),
    });
    const t = tracksOf(q)[0];
    q.play();
    await flush();
    advanceTime(10);
    const endChanged = vi.spyOn(q, 'onEndTimeChanged');
    playersFor('a.mp3')[0].fail(new Error('decoder died'));
    expect(t.streamingFellBack).toBe(true);
    expect(endChanged).toHaveBeenCalledWith(t);
    // Carries on from where it was, on the element.
    expect(t.playbackType).toBe('HTML5');
    expect(t.isPlaying).toBe(true);
    expect((t.audio as unknown as MockAudioElement).play).toHaveBeenCalled();
    expect(errors.some((e) => e.message.includes('decoder died'))).toBe(true);
    q.destroy();
  });

  it("an unloaded track's aborted prepare is not a failure: no fallback, no download", async () => {
    // Unloading aborts the pending Range probe, which rejects prepare(). That
    // is the cancellation working, not streaming failing: falling back here
    // would start an <audio> download for a track just unloaded.
    const errors: Error[] = [];
    const q = new Queue({
      tracks: ['a.mp3', 'b.mp3'],
      playbackMethod: 'STREAMING',
      onError: (e) => errors.push(e),
    });
    const t = tracksOf(q)[1];
    const hold = holdPrepares();
    t.preload();
    expect(playersFor('b.mp3')).toHaveLength(1);
    expect(t.unload()).toBe(true);
    hold.fail(new DOMException('The operation was aborted.', 'AbortError'));
    await new Promise((r) => setTimeout(r, 0));
    expect(t.streamingFellBack).toBe(false);
    expect(errors).toHaveLength(0);
    expect(t.audio).toBeNull();
    expect(playersFor('b.mp3')[0].destroyed).toBe(true);
  });

  it('resumes a suspended AudioContext when playing on an engine it already has', () => {
    // A preloaded engine (made before a user gesture), or a context the
    // browser suspended: play() must still resume the clock, or nothing sounds.
    const q = new Queue({ tracks: ['a.mp3'], playbackMethod: 'STREAMING' });
    const t = tracksOf(q)[0];
    t.preload();
    expect(playersFor('a.mp3')).toHaveLength(1);
    const ctx = (globalThis as any)._mockAudioContext;
    ctx.state = 'suspended';
    ctx.resume.mockClear();
    t.play();
    expect(ctx.resume).toHaveBeenCalled();
    q.destroy(); // stop the progress loop play() started
  });

  it('an incoming track that falls back before its handoff loses its scheduled start and plays on <audio> when the current track ends', async () => {
    // An <audio> element can't be started on the AudioContext clock: the
    // queue drops the scheduled start and moves on when the current one ends.
    const started: string[] = [];
    const q = new Queue({
      tracks: ['a.mp3', 'b.mp3'],
      playbackMethod: 'STREAMING',
      onStartNewTrack: (i) => started.push(i.key),
      onError: () => {},
    });
    const [a, b] = tracksOf(q);
    q.play();
    await flush();
    expect(b.hasScheduledStart).toBe(true);
    playersFor('b.mp3')[0].fail(new Error('decoder died'));
    expect(b.streamingFellBack).toBe(true);
    expect(b.hasScheduledStart).toBe(false);
    expect(b.isPlaying).toBe(false);
    const audio = b.audio as unknown as MockAudioElement;
    expect(audio.play).not.toHaveBeenCalled();
    advanceTime(180);
    playersFor('a.mp3')[0].end();
    await flush();
    expect(q.currentTrackIndex).toBe(1);
    expect(a.isPlaying).toBe(false);
    expect(b.isPlaying).toBe(true);
    expect(audio.play).toHaveBeenCalled();
    expect(started).toContain(b.key);
    q.destroy();
  });

  it("holds the next track's preload until the current one is audible and past its start-up", async () => {
    // Its first requests would otherwise compete with the start the listener
    // is waiting for. Ready to start isn't enough: it must be playing, with
    // a few seconds decoded ahead (the player's onSettled).
    holdSettles();
    const q = new Queue({ tracks: ['a.mp3', 'b.mp3'], playbackMethod: 'STREAMING' });
    const [a, b] = tracksOf(q);
    q.play();
    await flush();
    expect(a.isPlaying).toBe(true);
    expect(a.isBufferLoaded).toBe(true);
    q.onPreloadReady(a);
    expect(playersFor('b.mp3')).toHaveLength(0);
    // It is past its start-up: the queue is told, and preloads the next.
    playersFor('a.mp3')[0].settle();
    await flush();
    expect(playersFor('b.mp3')).toHaveLength(1);
    expect(b.isBufferLoaded).toBe(true);
    q.destroy();
  });

  it("turns the player's settled signal into startupSettled and a preload notice", async () => {
    holdSettles();
    const q = new Queue({ tracks: ['a.mp3', 'b.mp3'], playbackMethod: 'STREAMING' });
    const a = tracksOf(q)[0];
    const ready = vi.spyOn(q, 'onPreloadReady');
    a.preload();
    expect(a.startupSettled).toBe(false);
    playersFor('a.mp3')[0].settle();
    expect(a.startupSettled).toBe(true);
    await Promise.resolve();
    expect(ready).toHaveBeenCalledWith(a);
  });

  it('reports buffering: onBuffering, machineState, and no end time while stalled', async () => {
    const buffering: Array<[boolean, string | undefined]> = [];
    const q = new Queue({
      tracks: ['a.mp3', 'b.mp3'],
      playbackMethod: 'STREAMING',
      onBuffering: (b, info) => buffering.push([b, info.machineState]),
    });
    const t = tracksOf(q)[0];
    q.play();
    await flush();
    advanceTime(30);
    const p = playersFor('a.mp3')[0];
    p.stall();
    expect(buffering).toEqual([[true, 'streaming:buffering']]);
    expect(q.currentTrack?.streaming?.buffering).toBe(true);
    expect(t.playbackEndContextTime).toBeNull();
    expect(t.endTimePending).toBe(true);
    advanceTime(5);
    p.resume();
    expect(buffering).toEqual([
      [true, 'streaming:buffering'],
      [false, 'streaming'],
    ]);
    expect(q.currentTrack?.streaming?.buffering).toBe(false);
    // Resumed at 30 s at ctx 35: ends 150 s later.
    expect(t.playbackEndContextTime).toBe(185);
    q.destroy();
  });

  it('reports streaming state in TrackInfo', async () => {
    const q = new Queue({ tracks: ['a.mp3'], playbackMethod: 'STREAMING' });
    expect(q.currentTrack?.streaming).toEqual({
      active: true,
      buffering: false,
      positionExact: true,
      gaplessExact: true,
      decoder: null,
    });
    expect(q.currentTrack?.playbackType).toBe('WEBAUDIO');
    q.play();
    await flush();
    expect(q.currentTrack?.streaming?.decoder).toBe('webcodecs');
    q.destroy();
  });
});
