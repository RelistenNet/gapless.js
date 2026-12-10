import { describe, it, expect } from 'vitest';
import {
  keepSlice,
  rawAt,
  rawEnd,
  planStart,
  chunkWhen,
  nextChunkLength,
  TailHoldback,
  SEEK_PREROLL_FRAMES,
  DEFAULT_CHUNK_POLICY,
} from '../../src/streaming/timeline';
import type { StreamInfo, FrameHeader } from '../../src/streaming/mp3';
import { StreamResampler } from '../../src/streaming/resampler';

const toc = Uint8Array.from({ length: 100 }, (_, i) => Math.floor((i / 100) * 256));
const info: StreamInfo = {
  firstFrameOffset: 346,
  audioOffset: 763,
  header: { sampleRate: 44100, samplesPerFrame: 1152 } as FrameHeader,
  xing: {
    tag: 'Xing',
    frames: 20411,
    bytes: 12727439,
    toc,
    encoderDelay: 576,
    encoderPadding: 1856,
    encoder: 'LAME3.98',
  },
  sampleRate: 44100,
  channels: 2,
  samplesPerFrame: 1152,
  startTrim: 1105,
  endTrim: 1327,
  totalFrames: 20411,
  totalSamples: 23511040,
};

describe('keepSlice (gapless trimming)', () => {
  it('drops the encoder + decoder delay from the first frames', () => {
    expect(keepSlice(0, 1152, 1105, Infinity)).toEqual([1105, 1152]);
    expect(keepSlice(1152, 1152, 1105, Infinity)).toEqual([0, 1152]);
  });
  it('drops the padding from the last frame', () => {
    const end = rawEnd(info);
    expect(end).toBe(20411 * 1152 - 1327);
    // 1327 > 1152: the last frame is all padding, and 175 samples of the one before.
    expect(keepSlice(20409 * 1152, 1152, 1105, end)).toEqual([0, 1152 - (1327 - 1152)]);
    expect(keepSlice(20410 * 1152, 1152, 1105, end)).toEqual([0, 0]);
  });
  it('keeps exactly totalSamples over the whole stream', () => {
    let kept = 0;
    for (let f = 0; f < info.totalFrames!; f++) {
      const [a, b] = keepSlice(f * 1152, 1152, info.startTrim, rawEnd(info));
      kept += b - a;
    }
    expect(kept).toBe(info.totalSamples);
  });
});

describe('chunk scheduling', () => {
  it('starts every chunk on a whole context frame, back to back', () => {
    const rate = 48000;
    const t0 = 123457;
    let pos = 0;
    // Chunk lengths as the resampler produces them from 1152-sample frames at 44.1k.
    const r = new StreamResampler(44100, 48000, 1);
    const lens: number[] = [];
    for (let i = 0; i < 50; i++) lens.push(r.push([new Float32Array(1152)])[0].length);
    for (const n of lens) {
      const when = chunkWhen(t0, pos, rate);
      // What the engine computes back from `when`: must be the integer frame, not a neighbour.
      expect(Math.round(when * rate)).toBe(t0 + pos);
      expect(Math.abs(when * rate - (t0 + pos))).toBeLessThan(1e-6);
      pos += n;
    }
  });

  it('cuts a small first chunk, then full ones, and whatever is left when short of time or at EOF', () => {
    const r = 48000;
    const p = DEFAULT_CHUNK_POLICY;
    expect(nextChunkLength(1000, r, 0, 0, false)).toBe(0);
    expect(nextChunkLength(r * p.firstSec + 5, r, 0, 0, false)).toBe(r * p.firstSec);
    expect(nextChunkLength(r * 0.5, r, 1, 5, false)).toBe(0);
    expect(nextChunkLength(r * 0.5, r, 1, 0.05, false)).toBe(r * 0.5);
    expect(nextChunkLength(r * 2, r, 1, 5, false)).toBe(r * p.chunkSec);
    expect(nextChunkLength(300, r, 1, 5, true)).toBe(300);
    expect(nextChunkLength(0, r, 1, 0, true)).toBe(0);
  });
});

describe('TailHoldback', () => {
  it('releases everything but the last n samples, however the input is cut', () => {
    const all = Float32Array.from({ length: 5000 }, (_, i) => i);
    for (const step of [1, 100, 1327, 4000]) {
      const h = new TailHoldback(1327);
      const out: number[] = [];
      for (let o = 0; o < all.length; o += step) {
        const [c] = h.push([all.subarray(o, o + step)]);
        out.push(...c);
      }
      expect(out).toEqual(Array.from(all.subarray(0, 5000 - 1327)));
      expect(h.length).toBe(1327);
    }
  });
  it('finish() releases the held tail minus what the decoder added at the end', () => {
    const h = new TailHoldback(1327 + 529);
    const all = Float32Array.from({ length: 5000 }, (_, i) => i);
    const out = [...h.push([all])[0]];
    // A decoder that flushes its 529-sample priming at the end (WebKit): drop padding + 529.
    out.push(...h.finish(1327 + 529)[0]);
    expect(out).toEqual(Array.from(all.subarray(0, 5000 - 1327 - 529)));
    const h2 = new TailHoldback(1327 + 529);
    const out2 = [...h2.push([all])[0], ...h2.finish(1327)[0]];
    expect(out2).toEqual(Array.from(all.subarray(0, 5000 - 1327)));
    expect(h2.length).toBe(0);
  });

  it('passes through with n = 0', () => {
    const x = [Float32Array.of(1, 2, 3)];
    expect(new TailHoldback(0).push(x)).toBe(x);
  });
});

describe('planStart', () => {
  it('starts a few frames early (decoder pre-roll) and plays from the exact sample', () => {
    const p = planStart(info, 90);
    const target = rawAt(info, 90);
    expect(p.keepFrom).toBe(target);
    expect(p.frame).toBe(Math.floor(target / 1152) - SEEK_PREROLL_FRAMES);
    expect(planStart(info, 0)).toEqual({ frame: 0, keepFrom: info.startTrim });
  });
});
