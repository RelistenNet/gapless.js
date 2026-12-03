import { describe, it, expect, vi } from 'vitest';
import { Queue } from '../../src/Queue';
import { StreamTrack } from '../../src/StreamTrack';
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
