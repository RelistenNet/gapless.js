import { describe, it, expect, vi } from 'vitest';
import { RangeStream } from '../../src/streaming/RangeStream';
import { TrackSource, StreamingUnsupportedError, shouldSkipTag } from '../../src/streaming/source';
import { parseFrameHeader } from '../../src/streaming/mp3';
import { planStart, expectedOutput, SEEK_PREROLL_FRAMES } from '../../src/streaming/timeline';
import type { StreamInfo } from '../../src/streaming/mp3';

// ---- A synthetic MP3: Xing/LAME frame + N audio frames ----------------------

function frame(fill: number): Uint8Array {
  const h = Uint8Array.from([0xff, 0xfb, 0x90, 0x00]); // MPEG-1 L3 128k 44.1k
  const f = new Uint8Array(parseFrameHeader(h, 0)!.frameLength).fill(fill);
  f.set(h);
  return f;
}

function xing(frames: number, bytes: number): Uint8Array {
  const f = frame(0);
  let p = 4 + 32;
  f.set([0x58, 0x69, 0x6e, 0x67, 0, 0, 0, 0x0f], p);
  p += 8;
  const u32 = (v: number) => [(v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255];
  f.set(u32(frames), p);
  f.set(u32(bytes), p + 4);
  f.set(
    Array.from({ length: 100 }, (_, i) => Math.floor((i / 100) * 256)),
    p + 8
  );
  p += 112;
  f.set(
    [...'LAME3.99r'].map((c) => c.charCodeAt(0)),
    p
  );
  f[p + 21] = 576 >> 4;
  f[p + 22] = ((576 & 15) << 4) | (1000 >> 8);
  f[p + 23] = 1000 & 255;
  return f;
}

function mp3(
  nFrames: number,
  id3 = 0,
  opts: { noXing?: boolean; garbageAfter?: { frame: number; bytes: number } } = {}
): Uint8Array {
  const frames: Uint8Array[] = Array.from({ length: nFrames }, (_, i) => frame(1 + (i % 250)));
  if (opts.garbageAfter) {
    // Bytes that aren't a frame, between two frames (junk, an embedded tag).
    frames.splice(opts.garbageAfter.frame, 0, new Uint8Array(opts.garbageAfter.bytes).fill(0x55));
  }
  const x = opts.noXing ? new Uint8Array(0) : xing(nFrames, 417 * (nFrames + 1));
  const tag = new Uint8Array(id3);
  if (id3) {
    const size = id3 - 10;
    tag.set([
      0x49,
      0x44,
      0x33,
      3,
      0,
      0,
      (size >> 21) & 127,
      (size >> 14) & 127,
      (size >> 7) & 127,
      size & 127,
    ]);
  }
  const all = [tag, x, ...frames];
  const out = new Uint8Array(all.reduce((a, b) => a + b.length, 0));
  let o = 0;
  for (const b of all) {
    out.set(b, o);
    o += b.length;
  }
  return out;
}

/** fetch serving `file` with Range support (or without, `ranges: false`), with optional failures. */
function serve(
  file: Uint8Array,
  opts: {
    ranges?: boolean;
    failFirst?: number;
    status?: number;
    /** Most bytes the server sends per range response, whatever was asked. */
    cap?: number;
    /** Send Content-Range (with the total, or '*' for unknown). */
    contentRange?: 'total' | 'unknown';
  } = {}
) {
  let fails = opts.failFirst ?? 0;
  const calls: string[] = [];
  const f = vi.fn(async (_url: string, init?: RequestInit) => {
    const range = (init?.headers as Record<string, string> | undefined)?.Range ?? '';
    calls.push(range);
    if (fails > 0) {
      fails--;
      throw new TypeError('network error');
    }
    if (opts.status) return new Response(null, { status: opts.status });
    const m = /bytes=(\d+)-(\d*)/.exec(range);
    if (!m || opts.ranges === false) return new Response(file.slice(), { status: 200 });
    const a = +m[1];
    let b = m[2] ? Math.min(+m[2], file.length - 1) : file.length - 1;
    if (opts.cap) b = Math.min(b, a + opts.cap - 1);
    if (a >= file.length) return new Response(null, { status: 416 });
    const headers: Record<string, string> = {};
    if (opts.contentRange) {
      headers['Content-Range'] =
        `bytes ${a}-${b}/${opts.contentRange === 'total' ? file.length : '*'}`;
    }
    return new Response(file.slice(a, b + 1), { status: 206, headers });
  });
  vi.stubGlobal('fetch', f);
  return { fetch: f, calls };
}

async function readAll(s: RangeStream): Promise<number> {
  let n = 0;
  for (;;) {
    const v = await s.read();
    if (!v) return n;
    n += v.length;
  }
}

describe('RangeStream', () => {
  const stats = () => ({ bytes: 0, requests: 0, retries: 0 });

  it('reads a file in ranges and stops at a short one', async () => {
    const file = mp3(50);
    serve(file);
    const s = new RangeStream('x', 100, new AbortController().signal, stats(), [1000, 4096]);
    expect(await readAll(s)).toBe(file.length - 100);
    expect(s.rangeSupported).toBe(true);
  });

  it('reads on past a server that caps its range responses', async () => {
    // Fewer bytes than asked for is not the end of the file: a server may
    // cap responses. Content-Range says how big the file is.
    const file = new Uint8Array(1_000_000).map((_, i) => i & 255);
    const { calls } = serve(file, { cap: 65536, contentRange: 'total' });
    const s = new RangeStream('x', 0, new AbortController().signal, stats(), [65536, 262144]);
    expect(await readAll(s)).toBe(1_000_000);
    expect(calls.length).toBeGreaterThan(2);
  });

  it('reads on past capped responses without a total, until the server says it ended', async () => {
    const file = new Uint8Array(300_000);
    serve(file, { cap: 65536, contentRange: 'unknown' });
    const s = new RangeStream('x', 0, new AbortController().signal, stats(), [262144]);
    expect(await readAll(s)).toBe(300_000);
  });

  it('retries a failed request with backoff and resumes where it was', async () => {
    const file = mp3(20);
    const { calls } = serve(file, { failFirst: 2 });
    const st = stats();
    const s = new RangeStream('x', 0, new AbortController().signal, st, [4096], [0, 0, 0]);
    expect(await readAll(s)).toBe(file.length);
    expect(st.retries).toBe(2);
    expect(calls[0]).toBe('bytes=0-4095');
    expect(calls[2]).toBe('bytes=0-4095');
  });

  it('gives up after the last retry', async () => {
    serve(mp3(5), { failFirst: 10 });
    const s = new RangeStream('x', 0, new AbortController().signal, stats(), [4096], [0, 0]);
    await expect(s.read()).rejects.toThrow('network error');
  });

  it('does not retry a 404', async () => {
    const { fetch } = serve(mp3(5), { status: 404 });
    const s = new RangeStream('x', 0, new AbortController().signal, stats(), [4096], [0, 0]);
    await expect(s.read()).rejects.toThrow('404');
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('notices a server that ignores Range', async () => {
    const file = mp3(5);
    serve(file, { ranges: false });
    const s = new RangeStream('x', 0, new AbortController().signal, stats(), [100]);
    await s.read();
    expect(s.rangeSupported).toBe(false);
  });
});

describe('TrackSource', () => {
  it('parses the start, then downloads and indexes every frame once', async () => {
    const file = mp3(300);
    const { calls } = serve(file);
    const src = new TrackSource({ url: 'x' });
    const info = await src.open();
    expect(info.totalFrames).toBe(300);
    src.allowUpTo(Infinity);
    await src.waitFor(299);
    expect(src.index.count).toBe(300);
    expect(src.index.at(0)).toBe(417); // after the Xing frame
    expect(src.frame(7)![10]).toBe(8);
    await vi.waitFor(() => expect(src.complete).toBe(true));
    // One sequential download: each byte asked for once.
    const starts = calls.map((c) => +/bytes=(\d+)/.exec(c)![1]);
    expect(new Set(starts).size).toBe(starts.length);
  });

  it('skips a big ID3 tag (cover art) with a Range request instead of downloading it', async () => {
    const file = mp3(50, 600_000);
    const { calls } = serve(file);
    const src = new TrackSource({ url: 'x' });
    const info = await src.open();
    expect(info.audioOffset).toBe(600_000 + 417);
    expect(calls[1]).toMatch(/^bytes=600000-/);
  });

  it('reads a typical ID3 tag, the header and the first audio in one request', async () => {
    // A 115 KB tag (as on archive.org files): one round trip to first audio,
    // not a head read and then a skip.
    const file = mp3(2000, 115_226);
    const { calls } = serve(file);
    const src = new TrackSource({ url: 'x' });
    const info = await src.open();
    expect(info.audioOffset).toBe(115_226 + 417);
    expect(calls).toEqual(['bytes=0-262143']);
  });

  it('decides to skip a tag only when a new request is quicker than reading on', () => {
    // 100 KB of tag left; a new request costs ~100 ms (time to first byte).
    expect(shouldSkipTag(100_000, 16_384, 66, 100)).toBe(true); // 250 KB/s: 400 ms to read on
    expect(shouldSkipTag(100_000, 262_144, 50, 100)).toBe(false); // 5 MB/s: 19 ms
    expect(shouldSkipTag(100_000, 16_384, 66, 800)).toBe(false); // cache miss: a request costs more
    expect(shouldSkipTag(100_000, 0, 0, 100)).toBe(false); // no bandwidth yet: undecided
  });

  /** Serve with a delay before the body and paced 16 KB chunks. */
  function servePaced(file: Uint8Array, ttfbMs: number, chunkMs: number) {
    const calls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        const range = (init!.headers as Record<string, string>).Range;
        calls.push(range);
        const m = /bytes=(\d+)-(\d*)/.exec(range)!;
        const a = +m[1];
        const b = m[2] ? Math.min(+m[2], file.length - 1) : file.length - 1;
        await new Promise((r) => setTimeout(r, ttfbMs));
        const body = file.slice(a, b + 1);
        let o = 0;
        const stream = new ReadableStream<Uint8Array>({
          async pull(ctl) {
            if (o >= body.length) return ctl.close();
            if (o > 0) await new Promise((r) => setTimeout(r, chunkMs));
            ctl.enqueue(body.slice(o, o + 16_384));
            o += 16_384;
          },
        });
        return new Response(stream, {
          status: 206,
          headers: { 'Content-Range': `bytes ${a}-${b}/${file.length}` },
        });
      })
    );
    return calls;
  }

  it('skips a 115 KB tag on a slow link with a quick first byte', async () => {
    const calls = servePaced(mp3(2000, 115_226), 5, 30); // ~550 KB/s, 5 ms to first byte
    const src = new TrackSource({ url: 'x' });
    const info = await src.open();
    expect(info.audioOffset).toBe(115_226 + 417);
    expect(calls[0]).toBe('bytes=0-262143');
    expect(calls[1]).toMatch(/^bytes=115226-/);
  });

  it('reads through a 115 KB tag when a new request would cost more (slow first byte)', async () => {
    const calls = servePaced(mp3(2000, 115_226), 150, 1); // fast link, 150 ms to first byte
    const src = new TrackSource({ url: 'x' });
    const info = await src.open();
    expect(info.audioOffset).toBe(115_226 + 417);
    expect(calls).toEqual(['bytes=0-262143']);
  });

  it('opened to play, reads the whole file in one request', async () => {
    const { calls } = serve(mp3(2000), { contentRange: 'total' });
    const src = new TrackSource({ url: 'x' });
    await src.open({ toEnd: true });
    src.allowUpTo(Infinity);
    await vi.waitFor(() => expect(src.complete).toBe(true));
    expect(src.index.count).toBe(2000);
    expect(calls).toEqual(['bytes=0-']);
  });

  it('opened to play, reads through cover art in the same request when it has it', async () => {
    // A 280 KB tag (phish.in files carry cover art): already arriving in the
    // open request, so no second request (and its time to first byte).
    const { calls } = serve(mp3(200, 280_000));
    const src = new TrackSource({ url: 'x' });
    const info = await src.open({ toEnd: true });
    expect(info.audioOffset).toBe(280_000 + 417);
    expect(calls).toEqual(['bytes=0-']);
  });

  it('opened to play, reads through a tag bigger than the head limit when that is quicker', async () => {
    // 1 MB of cover art, streamed in 64 KB pieces as fast as they're read:
    // reading on beats a new request, and the tag's bytes don't count toward
    // the "no frame in the first 512 KB" limit.
    const file = mp3(200, 1024 * 1024);
    const calls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        const range = (init!.headers as Record<string, string>).Range;
        calls.push(range);
        const a = +/bytes=(\d+)-/.exec(range)![1];
        // A first byte that takes a while: a new request costs that again.
        await new Promise((r) => setTimeout(r, 100));
        let o = a;
        const body = new ReadableStream<Uint8Array>({
          pull(ctl) {
            if (o >= file.length) return ctl.close();
            ctl.enqueue(file.slice(o, o + 64 * 1024));
            o += 64 * 1024;
          },
        });
        return new Response(body, {
          status: 206,
          headers: { 'Content-Range': `bytes ${a}-${file.length - 1}/${file.length}` },
        });
      })
    );
    const src = new TrackSource({ url: 'x' });
    const info = await src.open({ toEnd: true });
    expect(info.audioOffset).toBe(1024 * 1024 + 417);
    expect(calls).toEqual(['bytes=0-']); // read through, not skipped
  });

  it('downloads only what a preloading track needs until allowed further', async () => {
    const { calls } = serve(mp3(2000), { contentRange: 'total' });
    const src = new TrackSource({ url: 'x' });
    await src.open();
    src.allowUpTo(100);
    await src.waitFor(100);
    await new Promise((r) => setTimeout(r, 20));
    expect(src.index.count).toBeLessThan(700); // stopped near 100 (a range's worth past it at most)
    src.allowUpTo(Infinity);
    await vi.waitFor(() => expect(src.complete).toBe(true));
    expect(src.index.count).toBe(2000);
    // Its head, then (once let past it) the rest in one request.
    expect(calls).toEqual(['bytes=0-262143', 'bytes=262144-']);
  });

  it('evicts frames playback has passed when the cache is full', async () => {
    serve(mp3(2000));
    const src = new TrackSource({ url: 'x', cacheBytes: 200 * 417 });
    await src.open();
    src.allowUpTo(Infinity);
    for (let f = 0; f < 2000; f += 50) {
      await src.waitFor(f);
      src.setReadFrame(f);
    }
    await vi.waitFor(() => expect(src.complete).toBe(true));
    expect(src.cachedBytes).toBeLessThanOrEqual(200 * 417 + 300 * 417);
    expect(src.frame(10)).toBeNull(); // evicted, but still indexed
    expect(src.index.at(10)).toBe(417 + 10 * 417);
  });

  it('reaches a frame far past a full cache once the reader says it reads from there', async () => {
    // A clip starting past the cache's capacity: until the reader moves its
    // read position up, nothing before it can be evicted, and the download
    // waits for room forever.
    serve(mp3(20000)); // ~8 MB: many range reads
    const src = new TrackSource({ url: 'x', cacheBytes: 200 * 417 });
    await src.open();
    src.allowUpTo(Infinity);
    const reader = {};
    src.setReadFrame(0, reader);
    await new Promise((r) => setTimeout(r, 50));
    const stalledAt = src.index.count;
    await new Promise((r) => setTimeout(r, 50));
    expect(src.index.count).toBe(stalledAt); // no progress: the cache is full
    expect(stalledAt).toBeLessThan(15000);
    src.setReadFrame(15000, reader);
    await vi.waitFor(() => expect(src.index.count).toBeGreaterThan(15000));
    expect(src.frame(15000)).not.toBeNull();
  });

  it('learns the duration of a file without a Xing frame count once it has it all', async () => {
    serve(mp3(400, 0, { noXing: true }));
    const src = new TrackSource({ url: 'x' });
    const info = await src.open();
    expect(info.totalFrames).toBeNull();
    expect(info.totalSamples).toBeNull();
    const told = vi.fn();
    src.onInfoChange({}, told);
    src.allowUpTo(Infinity);
    await vi.waitFor(() => expect(src.complete).toBe(true));
    expect(info.totalFrames).toBe(400);
    expect(info.totalSamples).toBe(400 * 1152 - info.startTrim - info.endTrim);
    await vi.waitFor(() => expect(told).toHaveBeenCalledTimes(1));
  });

  it('indexes past junk between frames instead of stopping there', async () => {
    // 10 bytes that aren't a frame after frame 100: the splitter resyncs,
    // and the index must take the frames after the gap, not end the file.
    serve(mp3(400, 0, { garbageAfter: { frame: 100, bytes: 10 } }));
    const src = new TrackSource({ url: 'x' });
    await src.open();
    src.allowUpTo(Infinity);
    await vi.waitFor(() => expect(src.complete).toBe(true));
    expect(src.index.count).toBe(400);
    expect(src.index.at(100)).toBe(src.index.at(99) + 417 + 10);
    expect(src.index.at(101)).toBe(src.index.at(100) + 417);
  });

  it('refuses what it cannot stream', async () => {
    serve(mp3(50), { ranges: false });
    await expect(new TrackSource({ url: 'x' }).open()).rejects.toBeInstanceOf(
      StreamingUnsupportedError
    );
    serve(new Uint8Array(600 * 1024).fill(7));
    await expect(new TrackSource({ url: 'x' }).open()).rejects.toBeInstanceOf(
      StreamingUnsupportedError
    );
    serve(mp3(5), { failFirst: 99 });
    await expect(new TrackSource({ url: 'x', retryDelays: [0] }).open()).rejects.toBeInstanceOf(
      StreamingUnsupportedError
    );
  });
});

describe('planStart / expectedOutput', () => {
  const info = {
    firstFrameOffset: 0,
    audioOffset: 417,
    sampleRate: 44100,
    channels: 2,
    samplesPerFrame: 1152,
    startTrim: 1105,
    endTrim: 1327,
    totalFrames: 20411,
    totalSamples: 23511040,
    xing: {
      tag: 'Xing',
      frames: 20411,
      bytes: 12727439,
      toc: Uint8Array.from({ length: 100 }, (_, i) => Math.floor((i / 100) * 256)),
      encoderDelay: 576,
      encoderPadding: 1856,
      encoder: 'LAME',
    },
  } as unknown as StreamInfo;

  it('plans from the in-order download, wherever the start is', () => {
    expect(planStart(info, 10).frame).toBe(
      Math.floor((441000 + 1105) / 1152) - SEEK_PREROLL_FRAMES
    );
    expect(planStart(info, 0)).toEqual({ frame: 0, keepFrom: 1105 });
  });

  it('expects ceil(samples × rate ratio) output samples, clipped', () => {
    expect(expectedOutput(info, 1105, Infinity, 44100)).toBe(23511040);
    expect(expectedOutput(info, 1105, Infinity, 48000)).toBe(Math.ceil((23511040 * 48000) / 44100));
    expect(expectedOutput(info, 1105, 1105 + 44100, 48000)).toBe(48000);
    expect(
      expectedOutput({ ...info, totalFrames: null } as StreamInfo, 1105, Infinity, 48000)
    ).toBeNull();
  });
});
