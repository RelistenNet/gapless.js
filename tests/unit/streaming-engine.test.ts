import { describe, it, expect, vi, beforeEach } from 'vitest';
import { advanceTime, MockAudioBufferSourceNode, MockConstantSourceNode } from '../setup';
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
        (globalThis as { __offsets?: number[] }).__offsets?.push(f.offset);
        const g = globalThis as { __fakeFill?: number; __fillByOffset?: boolean };
        // __fillByOffset: the frame's real index (from its byte offset; frame
        // k is at 417 * (k + 1), after the Xing frame), whatever the run calls it.
        const fill = g.__fillByOffset ? f.offset / 417 - 1 : g.__fakeFill;
        const ch = new Float32Array(1152).fill(fill ?? f.index);
        this.onOutput({ rawStart: f.index * 1152, channels: [ch, ch.slice()] });
      }
    }
    flush(): Promise<void> {
      return Promise.resolve();
    }
    reset(): Promise<void> {
      return Promise.resolve();
    }
    close = vi.fn();
  }
  return {
    createDecoder: vi.fn(async () => new FakeDecoder()),
    webCodecsSupportsMp3Cached: vi.fn(async () => false),
    prewarmDecoders: vi.fn(async () => {}),
  };
});

const { StreamingTrack } = await import('../../src/streaming/StreamingTrack');
const { TrackSource } = await import('../../src/streaming/source');
type TrackSourceT = InstanceType<typeof TrackSource>;

function frame(fill: number): Uint8Array {
  const h = Uint8Array.from([0xff, 0xfb, 0x90, 0x00]);
  const f = new Uint8Array(parseFrameHeader(h, 0)!.frameLength).fill(fill);
  f.set(h);
  return f;
}

/** `toc`: the Xing TOC's 100 entries (default: linear, right for this CBR file). */
function mp3(
  n: number,
  toc: (i: number) => number = (i) => Math.floor((i / 100) * 256)
): Uint8Array {
  const x = frame(0);
  let p = 36;
  x.set([0x58, 0x69, 0x6e, 0x67, 0, 0, 0, 0x0f], p);
  p += 8;
  const u32 = (v: number) => [(v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255];
  x.set(u32(n), p);
  x.set(u32(417 * (n + 1)), p + 4);
  x.set(
    Array.from({ length: 100 }, (_, i) => toc(i)),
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

/** atContextTime's cues, newest last. */
function cues(c: Ctx): MockConstantSourceNode[] {
  return (
    c as unknown as { createConstantSource: ReturnType<typeof vi.fn> }
  ).createConstantSource.mock.results.map((r) => r.value as MockConstantSourceNode);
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

function setup(
  _file: Uint8Array,
  o: {
    cacheBytes?: number;
    startSec?: number;
    rebufferSec?: number;
    aheadSec?: number;
    source?: TrackSourceT;
  } = {}
) {
  const c = ctx();
  const events: string[] = [];
  const src = o.source ?? new TrackSource({ url: 'x', retryDelays: [0], cacheBytes: o.cacheBytes });
  const t = new StreamingTrack({
    source: src,
    ctx: c as unknown as AudioContext,
    destination: {} as AudioNode,
    startSec: o.startSec ?? 1,
    rebufferSec: o.rebufferSec ?? 2,
    aheadSec: o.aheadSec ?? 4,
    callbacks: {
      onEnded: () => events.push('ended'),
      onStall: (s) => events.push(`stall:${s}`),
      onEndChanged: () => events.push('endChanged'),
      onReady: () => events.push('ready'),
      onError: (e) => events.push(`error:${e.message}`),
      onSettled: () => events.push('settled'),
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

  it('starts when startSec is longer than the rebuffer threshold', async () => {
    // A paused run must keep decoding until it has what a start needs, not
    // stop at the rebuffer threshold and wait for a start that never comes.
    const file = mp3(1200); // ~31 s
    serve(file);
    const { c, t, events } = setup(file, { startSec: 5, rebufferSec: 2.5 });
    await t.prepare(0, null);
    t.play(null);
    await vi.waitFor(() => expect(nodes(c).length).toBeGreaterThan(0), { timeout: 2000 });
    expect(events).not.toContain('ended');
  });

  it("a prepared reader of a shared file doesn't pin the cache for the one that plays", async () => {
    // Two clips of one file share its download. B is prepared at the start
    // and sits buffered; A starts at frame 15000, far past what the cache
    // holds. B's read position must not stop eviction (B can fetch its
    // frames again from their exact offsets if it plays later).
    const file = mp3(20000);
    serve(file);
    const source = new TrackSource({ url: 'x', retryDelays: [0], cacheBytes: 200 * 417 });
    const b = setup(file, { source });
    await b.t.prepare(0, null, { exact: true });
    await vi.waitFor(() => expect(b.events).toContain('ready'));
    const a = setup(file, { source });
    await a.t.prepare((15000 * 1152) / 44100, null, { exact: true });
    await vi.waitFor(() => expect(a.events).toContain('ready'), { timeout: 3000 });

    // B still plays seamlessly from the start: what was evicted under it is
    // fetched again from its exact offsets.
    a.t.stop();
    // B had buffered ~3 s (≈115 frames); what follows it was evicted.
    expect(source.frame(150)).toBeNull();
    const before = nodes(b.c).length;
    b.t.play(null);
    await playOut(b.c, () => nodes(b.c).length - before >= 15);
    const samples: number[] = [];
    for (const n of nodes(b.c).slice(before)) {
      const ch = (
        n.buffer as unknown as { getChannelData(i: number): Float32Array }
      ).getChannelData(0);
      for (const v of ch) samples.push(v);
    }
    expect(samples.length).toBeGreaterThan(10 * 44100);
    // The fake decoder writes each frame's index into its samples: they must
    // run 0, 1, 2, … with no frame skipped or repeated.
    for (let i = 1; i < samples.length; i++) {
      const step = samples[i] - samples[i - 1];
      if (step !== 0 && step !== 1)
        throw new Error(`jump from frame ${samples[i - 1]} to ${samples[i]} at sample ${i}`);
    }
    expect(b.events.some((e) => e.startsWith('error') || e === 'stall:true')).toBe(false);
  });

  it('starts a resampled run with real history: no transient at a clip join', async () => {
    // A 44.1 kHz file on a 48 kHz context, constant input: a run starting
    // exactly at 1 s must not feed the resampler zeros as the history before
    // its first output, or the join of two clips there dips.
    const c = ctx();
    const rate = c.sampleRate;
    c.sampleRate = 48000;
    (globalThis as { __fakeFill?: number }).__fakeFill = 1;
    try {
      const file = mp3(400);
      serve(file);
      const { t, events } = setup(file);
      await t.prepare(1, null, { exact: true });
      await vi.waitFor(() => expect(events).toContain('ready'));
      t.play(null);
      const first = nodes(c).find((n) => n.start.mock.calls.length)!;
      const out = (
        first.buffer as unknown as { getChannelData(i: number): Float32Array }
      ).getChannelData(0);
      let worst = 0;
      for (let i = 0; i < 2000; i++) worst = Math.max(worst, Math.abs(out[i] - 1));
      expect(worst).toBeLessThan(0.005);
    } finally {
      c.sampleRate = rate;
      delete (globalThis as { __fakeFill?: number }).__fakeFill;
    }
  });

  it('closes a decoder that finishes starting after the track was destroyed', async () => {
    const decoders = await import('../../src/streaming/decoders');
    let finish!: () => void;
    const gate = new Promise<void>((r) => (finish = r));
    const made: { close: ReturnType<typeof vi.fn> }[] = [];
    vi.mocked(decoders.createDecoder).mockImplementationOnce(async (...args) => {
      await gate;
      const d = await vi.mocked(decoders.createDecoder).getMockImplementation()!(...args);
      made.push(d as unknown as { close: ReturnType<typeof vi.fn> });
      return d;
    });
    const file = mp3(400);
    serve(file);
    const { t } = setup(file);
    void t.prepare(0, null);
    await new Promise((r) => setTimeout(r, 20)); // waiting on the decoder
    t.destroy();
    finish();
    await vi.waitFor(() => expect(made).toHaveLength(1));
    await vi.waitFor(() => expect(made[0].close).toHaveBeenCalled());
  });

  it('reports ready when a start was asked for before it had buffered', async () => {
    // The usual first play() (and a seek while playing): the start is
    // pending when the audio arrives, so it starts straight away; it must
    // still say it is ready (the track's LOADED state hangs on it).
    const file = mp3(1200);
    serve(file);
    const { c, t, events } = setup(file);
    await t.prepare(0, null); // returns once the run exists, before it has audio
    expect(events).not.toContain('ready');
    t.play(null);
    await vi.waitFor(() => expect(nodes(c).length).toBeGreaterThan(3));
    expect(events.filter((e) => e === 'ready')).toHaveLength(1);
  });

  it('a clip ending exactly at the file end keeps all of its audio', async () => {
    // keepTo == the playable end: the run reaches EOF, which drops the end
    // padding; it must not also have been cut at keepTo already.
    const file = mp3(400);
    serve(file);
    const playable = 400 * 1152 - 1105 - 471;
    const { c, t, events } = setup(file);
    await t.prepare(0, playable / 44100, { exact: true });
    t.play(null);
    await playOut(c, () => events.includes('ended'));
    expect(events).toContain('ended');
    const total = nodes(c)
      .filter((n) => n.start.mock.calls.length)
      .reduce((a, n) => a + (n.buffer as unknown as { length: number }).length, 0);
    expect(total).toBe(playable);
  });

  it("a start scheduled far ahead doesn't download the whole track now", async () => {
    // The queue schedules the next track's gapless start as soon as the
    // current one's end is known (minutes ahead). Until shortly before it
    // starts, it should hold only its preload, not take half the link from
    // the track that is playing.
    const file = mp3(20000);
    serve(file);
    const { c, t, src } = setup(file);
    await t.prepare(0, null, { exact: true });
    const rate = 44100;
    const startIn = 300; // s
    t.play(
      Math.round((c as unknown as { currentTime: number }).currentTime * rate) + startIn * rate
    );
    await new Promise((r) => setTimeout(r, 400));
    const held = src.index.count;
    expect(held).toBeLessThan(3000); // the preload (plus a range's overshoot), not the file
    // Within the window before its start: now it downloads the rest.
    advanceTime(startIn - 30);
    await vi.waitFor(() => expect(src.index.count).toBeGreaterThan(held + 5000), { timeout: 3000 });
  });

  it('a late wake-up past the download deadline still lifts the limit (no stall)', async () => {
    // A hidden tab's timers can run a minute late: the pump may first wake
    // when the start is already closer than its buffered-ahead target, and
    // must lift the download limit before it waits for frames, or it waits
    // for frames that the limited download will never fetch.
    const file = mp3(20000);
    serve(file);
    // An ahead target longer than what the preload downloaded (as with a
    // high-bitrate file), so the pump can't refill it from the preload.
    const { c, t, src } = setup(file, { aheadSec: 60 });
    await t.prepare(0, null, { exact: true });
    const rate = 44100;
    const startIn = 300;
    t.play(
      Math.round((c as unknown as { currentTime: number }).currentTime * rate) + startIn * rate
    );
    await new Promise((r) => setTimeout(r, 300));
    const held = src.index.count;
    advanceTime(startIn - 10); // straight to 10 s before the start: no wake on the way
    await vi.waitFor(() => expect(src.index.count).toBeGreaterThan(held + 5000), { timeout: 3000 });
  });

  /**
   * Park the pump the way an asynchronous decoder does: it reads every frame
   * the limited download has, then waits on the source for the next one,
   * where nothing but the limit lifting wakes it.
   */
  function parkPumpAtLimit(t: unknown): void {
    (t as { enoughAhead: () => boolean }).enoughAhead = () => false;
  }

  it('lifts the download limit when the AudioContext reaches it, with the pump parked', async () => {
    const file = mp3(20000);
    serve(file);
    const { c, t, src } = setup(file);
    parkPumpAtLimit(t);
    await t.prepare(0, null, { exact: true });
    const rate = 44100;
    const startIn = 300;
    const now = (c as unknown as { currentTime: number }).currentTime;
    t.play(Math.round(now * rate) + startIn * rate);
    await new Promise((r) => setTimeout(r, 300));
    const held = src.index.count;
    expect(held).toBeLessThan(3000);
    // The cue ends where the limit is to lift, on the context's clock.
    expect(cues(c).at(-1)!.stopAt).toBeCloseTo(now + startIn - 60, 6);
    advanceTime(startIn - 61);
    await new Promise((r) => setTimeout(r, 100));
    expect(src.index.count).toBeLessThan(held + 100); // not yet
    advanceTime(1);
    await vi.waitFor(() => expect(src.index.count).toBeGreaterThan(held + 5000), { timeout: 3000 });
  });

  it('a run that stalls with its download still limited lifts the limit', async () => {
    const file = mp3(20000);
    serve(file);
    const { c, t, src, events } = setup(file);
    parkPumpAtLimit(t);
    await t.prepare(0, null, { exact: true });
    const rate = 44100;
    const startIn = 300;
    t.play(
      Math.round((c as unknown as { currentTime: number }).currentTime * rate) + startIn * rate
    );
    await new Promise((r) => setTimeout(r, 300));
    const held = src.index.count;
    // The cue never ends (whatever the reason): the run plays its preload out.
    cues(c).at(-1)!.onended = null;
    advanceTime(startIn);
    await playOut(c, () => events.includes('stall:true'));
    expect(events).toContain('stall:true');
    await vi.waitFor(() => expect(src.index.count).toBeGreaterThan(held + 5000), { timeout: 3000 });
    await vi.waitFor(() => expect(events).toContain('stall:false'), { timeout: 3000 });
  });

  it('reports how far the run has decoded ahead of its position', async () => {
    const file = mp3(400);
    serve(file);
    const { t, events } = setup(file);
    await t.prepare(5, null, { exact: true });
    await vi.waitFor(() => expect(events).toContain('ready'));
    expect(t.currentFileTime).toBeCloseTo(5, 3);
    // A prepared run buffers what a start needs and a little more (≥ 3 s here).
    expect(t.decodedToFileTime! - t.currentFileTime!).toBeGreaterThanOrEqual(3);
  });

  it('reports settled once, only after the run is audible with time decoded ahead', async () => {
    const file = mp3(1200); // ~31 s
    serve(file);
    const { c, t, events } = setup(file);
    await t.prepare(0, null);
    await vi.waitFor(() => expect(events).toContain('ready'));
    expect(events).not.toContain('settled'); // buffered to start, not playing
    t.play(null);
    expect(events).not.toContain('settled'); // scheduled, not yet audible
    await playOut(c, () => events.includes('settled'));
    expect(events.filter((e) => e === 'settled')).toHaveLength(1);
  });

  it('reports settled for a short run that can never get 3 s ahead or play 10 s', async () => {
    // A short clip (or a seek near the end): once it has all its audio
    // decoded and is audible, nothing it does competes with the next
    // track's preload; without settling, that preload would wait until the
    // next track is already due (a gap).
    const file = mp3(80); // ~2 s
    serve(file);
    const { c, t, events } = setup(file);
    await t.prepare(0, null);
    t.play(null);
    await playOut(c, () => events.includes('settled') || events.includes('ended'));
    const i = events.indexOf('settled');
    expect(i).toBeGreaterThanOrEqual(0);
    const e = events.indexOf('ended');
    expect(e === -1 || i < e).toBe(true); // before it ends, not after
  });

  it('reports settled once audible even when its only chunk is its last (no chunk end yet)', async () => {
    const file = mp3(30); // ~0.75 s: one chunk
    serve(file);
    const { t, events } = setup(file);
    await t.prepare(0, null);
    await vi.waitFor(() => expect(events).toContain('ready'));
    t.play(null);
    advanceTime(0.2); // past the start lead: audible
    await new Promise((r) => setTimeout(r, 80));
    expect(events).toContain('settled');
    expect(events).not.toContain('ended');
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

  it('a run started past the download by estimate moves to the shared download once it gets there', async () => {
    // A clip deep into a long file starts from a TOC estimate, on its own Range
    // stream, which fetches only what the decoder asks for. The shared download
    // must keep going (the run's read position lets the cache evict behind it,
    // or a full cache stops it), and once it reaches the run the run reads from
    // it: it reads ahead, so playing doesn't wait on a request per range.
    const file = mp3(20000);
    serve(file);
    const fetches = (globalThis.fetch as ReturnType<typeof vi.fn>).mock;
    /** Requests made by the run's own stream (64 KB / 256 KB ranges past the landing). */
    const runRequests = () =>
      fetches.calls.filter(([, init]) => {
        const m = /bytes=(\d+)-(\d+)/.exec(
          (init as RequestInit & { headers: Record<string, string> }).headers.Range
        )!;
        const size = +m[2] - +m[1] + 1;
        return +m[1] >= 14000 * 417 && (size === 64 * 1024 || size === 256 * 1024);
      }).length;
    const { c, t, src } = setup(file, { cacheBytes: 200 * 417 });
    await t.prepare((15000 * 1152) / 44100, null);
    t.play(null);
    await vi.waitFor(() => expect(runRequests()).toBeGreaterThan(0), { timeout: 3000 });
    await vi.waitFor(() => expect(src.downloadedTo).toBeGreaterThan(15000 * 417), {
      timeout: 5000,
    });
    // Play on: the run now reads frames the shared download fetched, with no
    // requests of its own.
    await playOut(c, () => nodes(c).length >= 10);
    const after = runRequests();
    await playOut(c, () => nodes(c).length >= 40);
    expect(runRequests()).toBe(after);
    expect(src.downloadedTo).toBeGreaterThan(15100 * 417);
  });

  it('moving to the shared download after a corrected landing skips and repeats no frame', async () => {
    // A TOC that's off (as a VBR file's is): the estimate lands on the wrong
    // frame number, corrected once the download gets there. The frames the
    // decoder gets must run on, byte after byte, across the move.
    const file = mp3(20000, (i) => Math.min(255, Math.floor((i / 100) ** 1.3 * 256)));
    serve(file);
    const offsets: number[] = [];
    (globalThis as { __offsets?: number[] }).__offsets = offsets;
    const { c, t, src } = setup(file, { cacheBytes: 200 * 417 });
    await t.prepare((15000 * 1152) / 44100, null);
    t.play(null);
    await vi.waitFor(() => expect(src.downloadedTo).toBeGreaterThan(14500 * 417), {
      timeout: 5000,
    });
    await playOut(c, () => nodes(c).length >= 40);
    delete (globalThis as { __offsets?: number[] }).__offsets;
    // The TOC put it at frame 15000; it really landed well before.
    expect(offsets[0]).toBeLessThan(14500 * 417);
    expect(offsets.length).toBeGreaterThan(200);
    for (let k = 1; k < offsets.length; k++) expect(offsets[k] - offsets[k - 1]).toBe(417);
  }, 15000);

  it.each([
    ['earlier', 0.99],
    ['later', 1.01],
  ])(
    'a clip whose estimated landing is corrected after its end was decoded ends exactly (end moves %s)',
    async (_, skew) => {
      // The run decodes up to its clip end (in estimated frame numbers)
      // before the download reaches the landing. The correction then moves
      // the end: what was decoded past the real end must go, or what's missing
      // up to it must follow on, with no hole and no repeat.
      const file = mp3(20000, (i) => Math.min(255, Math.floor((i / 100) ** skew * 256)));
      // Hold the shared download (1 MB requests) past 2 MB until released;
      // the run's own stream (64 KB / 256 KB) is served.
      let release = () => {};
      const released = new Promise<void>((r) => (release = r));
      vi.stubGlobal(
        'fetch',
        vi.fn(async (_u: string, init?: RequestInit) => {
          const m = /bytes=(\d+)-(\d+)/.exec((init!.headers as Record<string, string>).Range)!;
          const a = +m[1];
          const size = +m[2] - a + 1;
          if (size === 1024 * 1024 && a >= 2 * 1024 * 1024) await released;
          if (a >= file.length) return new Response(null, { status: 416 });
          return new Response(file.slice(a, Math.min(+m[2], file.length - 1) + 1), { status: 206 });
        })
      );
      const g = globalThis as { __fillByOffset?: boolean };
      g.__fillByOffset = true;
      try {
        const { c, t, events } = setup(file, { aheadSec: 30 });
        const startSec = (15000 * 1152) / 44100;
        const endSec = startSec + 6;
        await t.prepare(startSec, endSec);
        t.play(null);
        // Decoded to the (estimated) end, landing not yet known.
        await vi.waitFor(() => expect(t.decodedToFileTime!).toBeGreaterThan(endSec - 0.05), {
          timeout: 5000,
        });
        expect(t.positionExact).toBe(false);
        release();
        await vi.waitFor(() => expect(t.positionExact).toBe(true), { timeout: 5000 });
        // The decoder finishes its input once it sees the correction (within
        // its 250 ms check); in real time that's before playback gets there.
        const run = (t as unknown as { run: { pcm: { done: boolean } } }).run;
        await vi.waitFor(() => expect(run.pcm.done).toBe(true), { timeout: 3000 });
        await playOut(c, () => events.includes('ended'));
        expect(events).toContain('ended');
        expect(events).not.toContain('stall:true');
        const out: number[] = [];
        const ns = nodes(c)
          .filter((n) => n.start.mock.calls.length)
          .sort(
            (a, b) => (a.start.mock.calls[0][0] as number) - (b.start.mock.calls[0][0] as number)
          );
        for (const n of ns) {
          let d = (
            n.buffer as unknown as { getChannelData(i: number): Float32Array }
          ).getChannelData(0);
          // What it really plays: stop() with no time drops it, stop(when) cuts it there.
          const stopCall = n.stop.mock.calls[0] as number[] | undefined;
          if (stopCall && stopCall[0] === undefined) continue;
          if (stopCall) {
            const from = n.start.mock.calls[0][0] as number;
            d = d.subarray(0, Math.round((stopCall[0] - from) * 44100));
          }
          for (const v of d) out.push(v);
        }
        // Frames run on: each sample is the same frame as the last, or the next.
        for (let i = 1; i < out.length; i++) {
          const step = out[i] - out[i - 1];
          if (step !== 0 && step !== 1)
            throw new Error(`frame ${out[i - 1]} → ${out[i]} at sample ${i}`);
        }
        // It ends on the clip's last sample: raw sample endSec * rate + the
        // start trim (LAME delay 576 + decoder delay 529).
        const endRaw = Math.round(endSec * 44100) + 1105;
        const last = out.at(-1)!;
        expect(last).toBe(Math.floor((endRaw - 1) / 1152));
        let tail = 0;
        for (let i = out.length - 1; i >= 0 && out[i] === last; i--) tail++;
        expect(tail).toBe(endRaw - last * 1152);
      } finally {
        delete g.__fillByOffset;
      }
    },
    15000
  );

  it('ends a clip whose corrected end is already behind the playhead', async () => {
    // A correction larger than what's left to play: the new end has passed.
    // The chunks past it are dropped, and the run must still report it ended
    // (nothing else will), not play on silently.
    const file = mp3(20000, (i) => Math.min(255, Math.floor((i / 100) ** 0.95 * 256)));
    let release = () => {};
    const released = new Promise<void>((r) => (release = r));
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_u: string, init?: RequestInit) => {
        const m = /bytes=(\d+)-(\d+)/.exec((init!.headers as Record<string, string>).Range)!;
        const a = +m[1];
        if (+m[2] - a + 1 === 1024 * 1024 && a >= 2 * 1024 * 1024) await released;
        if (a >= file.length) return new Response(null, { status: 416 });
        return new Response(file.slice(a, Math.min(+m[2], file.length - 1) + 1), { status: 206 });
      })
    );
    const { c, t, events } = setup(file, { aheadSec: 30 });
    const startSec = (15000 * 1152) / 44100;
    await t.prepare(startSec, startSec + 6);
    t.play(null);
    // Play 3.5 s of the 6 s clip (estimated), landing still unknown.
    await playOut(c, () => t.currentFileTime! > startSec + 3.5);
    const before = t.currentFileTime!;
    expect(t.positionExact).toBe(false);
    release();
    await vi.waitFor(() => expect(t.positionExact).toBe(true), { timeout: 5000 });
    // The correction moved the clip's end (6 s after its start, in the real
    // file) behind where it's playing.
    expect(startSec + 6 - (t.currentFileTime ?? before)).toBeLessThan(0);
    // A node stopped at a time already past ends at once in a browser.
    const now = (c as unknown as { currentTime: number }).currentTime;
    for (const n of nodes(c)) {
      const when = (n.stop.mock.calls[0] as number[] | undefined)?.[0];
      if (when !== undefined && when <= now + 1e-9 && n.onended) n.simulateEnded();
    }
    await vi.waitFor(() => expect(events).toContain('ended'), { timeout: 2000 });
    expect(events).not.toContain('stall:true');
  }, 15000);
});
