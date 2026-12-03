import { describe, it, expect } from 'vitest';
import {
  parseFrameHeader,
  findFrameSync,
  id3v2Size,
  parseXing,
  parseStreamStart,
  tocByteFor,
  tocFractionAt,
  FrameSplitter,
  MP3_DECODER_DELAY,
} from '../../src/streaming/mp3';

/** MPEG-1 layer III, no CRC, stereo; bitrate index → kbps: 9=128, 10=160, 11=192, 14=320. */
function header(brIdx: number, srIdx = 0, padding = 0, mono = false): Uint8Array {
  return Uint8Array.from([
    0xff,
    0xfb,
    (brIdx << 4) | (srIdx << 2) | (padding << 1),
    mono ? 0xc0 : 0x00,
  ]);
}

function frame(brIdx: number, fill = 0x55, srIdx = 0, padding = 0): Uint8Array {
  const h = header(brIdx, srIdx, padding);
  const len = parseFrameHeader(h, 0)!.frameLength;
  const f = new Uint8Array(len).fill(fill);
  f.set(h);
  return f;
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((a, p) => a + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

/** A Xing frame (stereo MPEG-1: tag after 4 + 32 bytes) with frames/bytes/TOC and a LAME tag. */
function xingFrame(
  frames: number,
  bytes: number,
  toc: number[],
  delay: number,
  padding: number
): Uint8Array {
  const f = frame(9, 0);
  let p = 4 + 32;
  f.set([0x58, 0x69, 0x6e, 0x67], p); // 'Xing'
  f.set([0, 0, 0, 0x0f], p + 4); // frames | bytes | toc | quality
  p += 8;
  const u32 = (v: number) => [(v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255];
  f.set(u32(frames), p);
  f.set(u32(bytes), p + 4);
  f.set(toc, p + 8);
  p += 8 + 100 + 4;
  f.set(
    [...'LAME3.99r'].map((c) => c.charCodeAt(0)),
    p
  );
  f[p + 21] = delay >> 4;
  f[p + 22] = ((delay & 15) << 4) | (padding >> 8);
  f[p + 23] = padding & 255;
  return f;
}

const linearToc = Array.from({ length: 100 }, (_, i) => Math.floor((i / 100) * 256));

describe('parseFrameHeader', () => {
  it('reads MPEG-1 layer III headers', () => {
    const h = parseFrameHeader(header(9), 0)!;
    expect(h).toMatchObject({ version: 1, layer: 3, bitrate: 128, sampleRate: 44100, channels: 2 });
    expect(h.samplesPerFrame).toBe(1152);
    expect(h.frameLength).toBe(417); // floor(144 * 128000 / 44100)
    expect(parseFrameHeader(header(9, 0, 1), 0)!.frameLength).toBe(418);
    expect(parseFrameHeader(header(14, 1), 0)!).toMatchObject({
      bitrate: 320,
      sampleRate: 48000,
      frameLength: 960,
    });
    expect(parseFrameHeader(header(9, 0, 0, true), 0)!.channels).toBe(1);
  });

  it('reads MPEG-2 layer III (576 samples per frame)', () => {
    // 0xF3: MPEG-2, layer III, no CRC; 64 kbps (idx 8), 22050 Hz
    const h = parseFrameHeader(Uint8Array.from([0xff, 0xf3, 0x80, 0x00]), 0)!;
    expect(h).toMatchObject({
      version: 2,
      layer: 3,
      bitrate: 64,
      sampleRate: 22050,
      samplesPerFrame: 576,
    });
    expect(h.frameLength).toBe(Math.floor((72 * 64000) / 22050));
  });

  it('rejects non-headers', () => {
    expect(parseFrameHeader(Uint8Array.from([0xff, 0x00, 0x90, 0x00]), 0)).toBeNull(); // no sync
    expect(parseFrameHeader(Uint8Array.from([0xff, 0xfb, 0xf0, 0x00]), 0)).toBeNull(); // bad bitrate
    expect(parseFrameHeader(Uint8Array.from([0xff, 0xfb, 0x0c, 0x00]), 0)).toBeNull(); // free format, bad rate
    expect(parseFrameHeader(Uint8Array.from([0xff, 0xeb, 0x90, 0x00]), 0)).toBeNull(); // reserved version
    expect(parseFrameHeader(header(9), 2)).toBeNull(); // truncated
  });
});

describe('findFrameSync', () => {
  it('skips sync-like bytes that are not followed by consistent frames', () => {
    const stream = concat(
      Uint8Array.from([1, 2, 0xff, 0xfb, 0x90, 0, 9, 9]),
      frame(9),
      frame(11),
      frame(10),
      frame(9)
    );
    expect(findFrameSync(stream, 0, 3, true)).toBe(8);
  });

  it('returns -1 when nothing confirms', () => {
    expect(findFrameSync(new Uint8Array(1000).fill(0xff), 0, 2, true)).toBe(-1);
  });
});

describe('id3v2Size', () => {
  it('reads the synchsafe size (+ header, + footer)', () => {
    const tag = Uint8Array.from([0x49, 0x44, 0x33, 4, 0, 0, 0x00, 0x07, 0x28, 0x72]);
    expect(id3v2Size(tag)).toBe(10 + 119922);
    const withFooter = tag.slice();
    withFooter[5] = 0x10;
    expect(id3v2Size(withFooter)).toBe(10 + 119922 + 10);
    expect(id3v2Size(frame(9))).toBe(0);
  });
});

describe('Xing / LAME', () => {
  it('parses frames, bytes, TOC, encoder delay and padding', () => {
    const x = xingFrame(20411, 12727439, linearToc, 576, 1856);
    const h = parseFrameHeader(x, 0)!;
    const info = parseXing(x, 0, h)!;
    expect(info).toMatchObject({
      tag: 'Xing',
      frames: 20411,
      bytes: 12727439,
      encoderDelay: 576,
      encoderPadding: 1856,
    });
    expect(info.encoder).toBe('LAME3.99r');
    expect(Array.from(info.toc!)).toEqual(linearToc);
    expect(parseXing(frame(9), 0, h)).toBeNull();
  });

  it('parseStreamStart skips ID3, finds the Xing frame and derives the gapless trims', () => {
    // Same numbers as archive.org's t02.mp3: ffprobe says 533.130159 s.
    const id3 = Uint8Array.from([
      0x49,
      0x44,
      0x33,
      3,
      0,
      0,
      0,
      0,
      2,
      0x50,
      ...Array.from({ length: 336 }, () => 0),
    ]);
    const head = concat(
      id3,
      xingFrame(20411, 12727439, linearToc, 576, 1856),
      frame(9),
      frame(10),
      frame(9)
    );
    const info = parseStreamStart(head)!;
    expect(info.firstFrameOffset).toBe(346);
    expect(info.audioOffset).toBe(346 + 417);
    expect(info.startTrim).toBe(576 + MP3_DECODER_DELAY);
    expect(info.endTrim).toBe(1856 - MP3_DECODER_DELAY);
    expect(info.totalSamples).toBe(23511040);
    expect(info.totalSamples! / info.sampleRate).toBeCloseTo(533.130159, 5);
  });

  it('parseStreamStart asks for more bytes until the first frame is complete', () => {
    const head = concat(xingFrame(10, 5000, linearToc, 576, 1000), frame(9), frame(9), frame(9));
    expect(parseStreamStart(head.subarray(0, 100))).toBeNull();
    expect(parseStreamStart(head)).not.toBeNull();
  });

  it('without a LAME tag, trims only the decoder delay', () => {
    const head = concat(frame(9), frame(9), frame(9), frame(9));
    const info = parseStreamStart(head)!;
    expect(info.xing).toBeNull();
    expect(info.audioOffset).toBe(0);
    expect(info.startTrim).toBe(MP3_DECODER_DELAY);
    expect(info.endTrim).toBe(0);
    expect(info.totalSamples).toBeNull();
  });
});

describe('TOC seek math', () => {
  const toc = Uint8Array.from([
    0,
    3,
    5,
    8,
    ...Array.from({ length: 96 }, (_, i) => 10 + Math.floor(i * 2.5)),
  ]);
  it('tocFractionAt inverts tocByteFor', () => {
    for (const f of [0, 0.004, 0.013, 0.25, 0.5, 0.731, 0.99, 1]) {
      const b = tocByteFor(toc, 1_000_000, f);
      expect(tocFractionAt(toc, 1_000_000, b)).toBeCloseTo(f, 4);
    }
  });

  it('centers truncated entries (+0.5/256) except the first', () => {
    const lin = Uint8Array.from(linearToc);
    expect(tocByteFor(lin, 25600, 0)).toBe(0);
    expect(tocByteFor(lin, 25600, 0.5, false)).toBe(128 * 100);
    expect(tocByteFor(lin, 25600, 0.5, true)).toBe(128.5 * 100);
  });
});

describe('FrameSplitter', () => {
  const frames = [frame(9, 1), frame(14, 2), frame(10, 3), frame(9, 4, 0, 1), frame(11, 5)];
  const stream = concat(...frames);

  it('cuts the same frames however the bytes arrive', () => {
    for (const step of [1, 7, 100, 417, 5000]) {
      const sp = new FrameSplitter(1000, undefined, true);
      const got = [];
      for (let o = 0; o < stream.length; o += step) {
        got.push(...sp.push(stream.subarray(o, o + step), o + step >= stream.length));
      }
      expect(got.map((f) => f.offset)).toEqual(
        frames.map((_, i) => 1000 + frames.slice(0, i).reduce((a, f) => a + f.length, 0))
      );
      expect(got.map((f) => f.data[10])).toEqual([1, 2, 3, 4, 5]);
    }
  });

  it('re-syncs after garbage (e.g. landing mid-frame after a TOC seek) and drops a trailing ID3v1 tag', () => {
    const tag = concat(Uint8Array.from([0x54, 0x41, 0x47]), new Uint8Array(125));
    const sp = new FrameSplitter(0, parseFrameHeader(frames[0], 0)!, false);
    const got = sp.push(concat(new Uint8Array(37).fill(0xff), stream, tag), true);
    expect(got.map((f) => f.data[10])).toEqual([1, 2, 3, 4, 5]);
    expect(got[0].offset).toBe(37);
    expect(sp.skipped).toBe(37 + 128);
  });
});
