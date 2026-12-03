import { describe, it, expect, vi, beforeEach } from 'vitest';
import { advanceTime, MockAudioBufferSourceNode } from '../setup';
import { parseFrameHeader } from '../../src/streaming/mp3';
import type { FrameDecoder, DecodedPcm, IndexedFrame } from '../../src/streaming/decoders';

// A fake decoder: each frame decodes to 1152 samples all equal to its index,
// so the output shows exactly which frames played where.
vi.mock('../../src/streaming/decoders', () => {
  class FakeDecoder implements FrameDecoder {
    readonly kind = 'wasm' as const;
    onOutput: (pcm: DecodedPcm) => void = () => {};
    onError: (e: Error) => void = () => {};
    busyMs = 0;
    tailExtra = 0;
    pending = 0;
    decode(frames: IndexedFrame[]): void {
      for (const f of frames) {
        const ch = new Float32Array(1152).fill(f.index);
        this.onOutput({ rawStart: f.index * 1152, channels: [ch, ch.slice()] });
      }
    }
    flush(): Promise<void> {
      return Promise.resolve();
    }
    reset(): Promise<void> {
      return Promise.resolve();
    }
    close(): void {}
  }
  return {
    createDecoder: vi.fn(async () => new FakeDecoder()),
    webCodecsSupportsMp3Cached: vi.fn(async () => false),
    prewarmDecoders: vi.fn(async () => {}),
  };
});

const { StreamingTrack } = await import('../../src/streaming/StreamingTrack');
const { TrackSource } = await import('../../src/streaming/source');

function frame(fill: number): Uint8Array {
  const h = Uint8Array.from([0xff, 0xfb, 0x90, 0x00]);
  const f = new Uint8Array(parseFrameHeader(h, 0)!.frameLength).fill(fill);
  f.set(h);
  return f;
}

function mp3(n: number): Uint8Array {
  const x = frame(0);
  let p = 36;
  x.set([0x58, 0x69, 0x6e, 0x67, 0, 0, 0, 0x0f], p);
  p += 8;
  const u32 = (v: number) => [(v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255];
  x.set(u32(n), p);
  x.set(u32(417 * (n + 1)), p + 4);
  x.set(
    Array.from({ length: 100 }, (_, i) => Math.floor((i / 100) * 256)),
    p + 8
  );
  p += 112;
  x.set(
    [...'LAME3.99r'].map((c) => c.charCodeAt(0)),
    p
  );
  x[p + 21] = 576 >> 4;
  x[p + 22] = ((576 & 15) << 4) | (1000 >> 8);
  x[p + 23] = 1000 & 255;
  const out = new Uint8Array(417 * (n + 1));
  out.set(x);
  for (let i = 0; i < n; i++) out.set(frame(1), 417 * (i + 1));
  return out;
}

/** Serve `file` by Range; `gate` holds requests past a byte until released. */
function serve(file: Uint8Array) {
  const gate = { from: Infinity, release: () => {} };
  let held: (() => void)[] = [];
  gate.release = () => {
    gate.from = Infinity;
    const h = held;
    held = [];
    for (const f of h) f();
  };
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_u: string, init?: RequestInit) => {
      const m = /bytes=(\d+)-(\d+)/.exec((init!.headers as Record<string, string>).Range)!;
      const a = +m[1];
      if (a >= gate.from) await new Promise<void>((r) => held.push(r));
      const b = Math.min(+m[2], file.length - 1);
      if (a >= file.length) return new Response(null, { status: 416 });
      return new Response(file.slice(a, b + 1), { status: 206 });
    })
  );
  return gate;
}

type Ctx = {
  createBuffer: unknown;
  sampleRate: number;
  createBufferSource: ReturnType<typeof vi.fn>;
};
function ctx(): Ctx {
  const c = (globalThis as unknown as { _mockAudioContext: Ctx })._mockAudioContext;
  c.createBuffer = (ch: number, n: number, rate: number) => {
    const data = Array.from({ length: ch }, () => new Float32Array(n));
    return {
      numberOfChannels: ch,
      length: n,
      sampleRate: rate,
      duration: n / rate,
      getChannelData: (i: number) => data[i],
      copyToChannel: (src: Float32Array, i: number, at = 0) => data[i].set(src, at),
    };
  };
  return c;
}

function nodes(c: Ctx): MockAudioBufferSourceNode[] {
  return c.createBufferSource.mock.results.map((r) => r.value as MockAudioBufferSourceNode);
}

/** Play scheduled chunks out, one by one, letting the pipeline refill in between, until `until()`. */
const played = new WeakSet<MockAudioBufferSourceNode>();
async function playOut(c: Ctx, until: () => boolean): Promise<void> {
  for (let i = 0; i < 400 && !until(); i++) {
    await new Promise((r) => setTimeout(r, 2));
    const n = nodes(c).find((x) => x.onended && !played.has(x) && x.start.mock.calls.length);
    if (!n) continue;
    played.add(n);
    advanceTime((n.buffer as unknown as { duration: number }).duration);
    n.simulateEnded();
  }
}

function setup(_file: Uint8Array, o: { cacheBytes?: number } = {}) {
  const c = ctx();
  const events: string[] = [];
  const src = new TrackSource({ url: 'x', retryDelays: [0], cacheBytes: o.cacheBytes });
  const t = new StreamingTrack({
    source: src,
    ctx: c as unknown as AudioContext,
    destination: {} as AudioNode,
    startSec: 1,
    rebufferSec: 2,
    aheadSec: 4,
    callbacks: {
      onEnded: () => events.push('ended'),
      onStall: (s) => events.push(`stall:${s}`),
      onEndChanged: () => events.push('endChanged'),
      onReady: () => events.push('ready'),
      onError: (e) => events.push(`error:${e.message}`),
    },
  });
  return { c, t, src, events };
}

beforeEach(() => {
  vi.useRealTimers();
});

describe('StreamingTrack', () => {
  it('prepares, then plays chunks back to back on whole frames, with an exact end time', async () => {
    serve(mp3(400)); // 400 frames ≈ 10.4 s
    const { c, t, events } = setup(mp3(400));
    await t.prepare(0, null);
    await vi.waitFor(() => expect(events).toContain('ready'));
    expect(nodes(c)).toHaveLength(0); // nothing scheduled while prepared
    t.play(44100 * 2); // gapless-style start at context frame 88200
    const ns = nodes(c);
    expect(ns.length).toBeGreaterThan(0);
    let expectWhen = 2;
    for (const n of ns) {
      const when = n.start.mock.calls[0][0] as number;
      expect(when * 44100).toBeCloseTo(expectWhen * 44100, 6);
      expectWhen += (n.buffer as unknown as { length: number }).length / 44100;
    }
    // First output sample is frame 0's sample 1105 (LAME delay + decoder delay).
    const first = (
      ns[0].buffer as unknown as { getChannelData(i: number): Float32Array }
    ).getChannelData(0);
    expect(first[0]).toBe(0);
    expect(first[1152 - 1105]).toBe(1);
    // Exact end: 400 frames - 1105 - (1000 - 529) samples.
    expect(t.endTime).toBeCloseTo(2 + (400 * 1152 - 1105 - 471) / 44100, 9);
  });

  it('stalls when the audio runs out, reports it, and resumes later instead of shifting', async () => {
    const file = mp3(1200);
    const gate = serve(file);
    gate.from = 300_000; // hold the download about 18 s in
    const { c, t, events } = setup(file);
    await t.prepare(0, null);
    t.play(null);
    await vi.waitFor(() => expect(nodes(c).length).toBeGreaterThan(3));
    await playOut(c, () => events.includes('stall:true'));
    expect(events).toContain('stall:true');
    expect(t.stalled).toBe(true);
    expect(t.endTime).toBeNull();
    const before = nodes(c).length;
    gate.release();
    await vi.waitFor(() => expect(events).toContain('stall:false'));
    const resumed = nodes(c)[before];
    // It starts from now (a reported gap), not at the old timeline's slot.
    expect(resumed.start.mock.calls[0][0]).toBeGreaterThanOrEqual(
      (globalThis as unknown as { _mockAudioContext: { currentTime: number } })._mockAudioContext
        .currentTime
    );
  });

  it("gets ready at a clip start past the compressed cache's capacity", async () => {
    // The cache holds ~200 frames; the clip starts at frame 15000. The reader
    // must say where it reads from before waiting, or nothing before it can
    // be evicted and the download waits for room forever.
    const file = mp3(20000);
    serve(file);
    const { t, events } = setup(file, { cacheBytes: 200 * 417 });
    await t.prepare((15000 * 1152) / 44100, null, { exact: true });
    await vi.waitFor(() => expect(events).toContain('ready'), { timeout: 3000 });
  });

  it('ends a run started exactly at the end of the track (nothing left to play)', async () => {
    // A seek to the very end: the run decodes nothing, schedules no chunk,
    // so no chunk's end can report the track ended. It must end anyway.
    const file = mp3(400);
    serve(file);
    const { t, events } = setup(file);
    const end = (400 * 1152 - 1105 - 471) / 44100; // the track's exact duration
    await t.prepare(end, null, { exact: true });
    t.play(null);
    await vi.waitFor(() => expect(events).toContain('ended'), { timeout: 2000 });
    expect(events.filter((e) => e === 'ended')).toHaveLength(1);
  });

  it('ends a prepared empty run when it is played later', async () => {
    const file = mp3(400);
    serve(file);
    const { t, events } = setup(file);
    const end = (400 * 1152 - 1105 - 471) / 44100;
    await t.prepare(end, null, { exact: true });
    await vi.waitFor(() => expect(events).toContain('ready'));
    expect(events).not.toContain('ended');
    t.play(null);
    await vi.waitFor(() => expect(events).toContain('ended'));
  });

  it('reports a failed download as an error', async () => {
    const file = mp3(800);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_u: string, init?: RequestInit) => {
        const m = /bytes=(\d+)-(\d+)/.exec((init!.headers as Record<string, string>).Range)!;
        if (+m[1] > 0) throw new TypeError('offline');
        return new Response(file.slice(0, +m[2] + 1), { status: 206 });
      })
    );
    const { c, t, events } = setup(file);
    await t.prepare(0, null);
    t.play(null);
    await playOut(c, () => events.some((e) => e.startsWith('error:')));
    expect(events.some((e) => e.startsWith('error:'))).toBe(true);
  });
});
