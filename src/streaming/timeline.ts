// ---------------------------------------------------------------------------
// Pure timeline math for the streaming prototype: which decoded samples to
// keep (gapless trimming), where a seek lands, when each chunk plays, and when
// to cut the next chunk. No Web Audio here, so it is unit-testable.
// ---------------------------------------------------------------------------

import { tocByteFor, tocFractionAt } from './mp3';
import type { StreamInfo } from './mp3';

/**
 * The part of a decoded block worth keeping. The block starts at raw sample
 * `blockStart` (frameIndex * samplesPerFrame: raw = counted from the first
 * audio frame, decoder delay included) and is `len` long. Keep raw samples
 * in [keepFrom, keepTo). Returns [from, to) indices into the block.
 */
export function keepSlice(
  blockStart: number,
  len: number,
  keepFrom: number,
  keepTo: number
): [number, number] {
  const from = Math.min(len, Math.max(0, keepFrom - blockStart));
  const to = Math.max(from, Math.min(len, keepTo - blockStart));
  return [from, to];
}

/** Raw sample index one past the last playable sample (end trim applied), or Infinity. */
export function rawEnd(info: StreamInfo): number {
  return info.totalFrames === null
    ? Infinity
    : info.totalFrames * info.samplesPerFrame - info.endTrim;
}

/** Raw sample index of track time `t` (seconds). */
export function rawAt(info: StreamInfo, t: number): number {
  return Math.round(t * info.sampleRate) + info.startTrim;
}

/**
 * Frames decoded and thrown away before the first one we play after a cold
 * start (seek): the bit reservoir can reach ~511 bytes back (2-3 frames at low
 * bitrates) and the first frame lacks its MDCT overlap.
 */
export const SEEK_PREROLL_FRAMES = 3;

export interface SeekPlan {
  /** Byte to start fetching at (a frame boundary if exact, an estimate otherwise). */
  byte: number;
  /** Frame index the fetch starts at (estimated when !exact). */
  frame: number;
  /** First raw sample to play. */
  keepFrom: number;
  /** True if the landing position is known exactly (frame index known). */
  exact: boolean;
}

/**
 * Where to start fetching/decoding for a seek to `t`. With the frame's byte
 * offset known (`frameOffsets`, from frames already parsed in order from the
 * start), the seek is sample-exact. Otherwise the Xing TOC gives a byte
 * estimate; the caller resyncs on a frame header there and calls
 * estimateLanding with the byte it really landed on.
 */
export function planSeek(
  info: StreamInfo,
  t: number,
  frameOffsets: { count: number; at(i: number): number }
): SeekPlan | null {
  const spf = info.samplesPerFrame;
  const target = rawAt(info, Math.max(0, t));
  const frame = Math.floor(target / spf);
  const start = Math.max(0, frame - SEEK_PREROLL_FRAMES);
  if (frame < frameOffsets.count) {
    return { byte: frameOffsets.at(start), frame: start, keepFrom: target, exact: true };
  }
  const x = info.xing;
  if (!x?.toc || !x.bytes || info.totalSamples === null) return null;
  const dur = info.totalSamples / info.sampleRate;
  const rel = tocByteFor(x.toc, x.bytes, Math.min(1, t / dur));
  // frame -1: unknown until the caller lands on a frame (see estimateLanding).
  return { byte: info.firstFrameOffset + rel, frame: -1, keepFrom: target, exact: false };
}

/**
 * After an estimated seek resynced on the frame at `byte`: the frame index we
 * take it to be, and the first raw sample to play (after the preroll).
 */
/**
 * Average bytes per audio frame of a LAME CBR file (an 'Info' header with
 * frame and byte counts), or null for anything else. Every frame of a CBR
 * stream is that size to within its padding byte, so byte ↔ frame is exact
 * arithmetic there, where a VBR file needs the TOC's estimate.
 */
export function cbrFrameBytes(info: StreamInfo): number | null {
  const x = info.xing;
  if (x?.tag !== 'Info' || !x.frames || !x.bytes) return null;
  return (info.firstFrameOffset + x.bytes - info.audioOffset) / x.frames;
}

/**
 * Byte offset of frame `frame` in a CBR stream, rounded down a little: a
 * fetch from here finds that frame's header (not the next one's) first.
 */
function cbrByteOf(info: StreamInfo, perFrame: number, frame: number): number {
  return Math.max(info.audioOffset, info.audioOffset + Math.round(frame * perFrame) - 2);
}

export function estimateLanding(
  info: StreamInfo,
  byte: number
): { frame: number; keepFrom: number } {
  const perFrame = cbrFrameBytes(info);
  if (perFrame !== null) {
    // CBR: the frame at this byte, exactly.
    const frame = Math.max(0, Math.round((byte - info.audioOffset) / perFrame));
    return { frame, keepFrom: (frame + SEEK_PREROLL_FRAMES) * info.samplesPerFrame };
  }
  const x = info.xing;
  if (!x?.toc || !x.bytes || info.totalSamples === null) {
    throw new Error('gapless streaming: estimateLanding needs a Xing TOC');
  }
  const dur = info.totalSamples / info.sampleRate;
  const t = tocFractionAt(x.toc, x.bytes, byte - info.firstFrameOffset) * dur;
  const frame = Math.max(0, Math.round(rawAt(info, t) / info.samplesPerFrame));
  return { frame, keepFrom: (frame + SEEK_PREROLL_FRAMES) * info.samplesPerFrame };
}

/**
 * Context time (s) at which output sample `outPos` of a run anchored at
 * context frame `t0Frame` plays. Both integers: every chunk starts on a whole
 * frame, so back-to-back chunks neither overlap nor leave a gap.
 */
export function chunkWhen(t0Frame: number, outPos: number, ctxRate: number): number {
  return (t0Frame + outPos) / ctxRate;
}

export interface ChunkPolicy {
  /** Size of the first chunk of a run (s): small, to start sooner. */
  firstSec: number;
  /** Size of later chunks (s). */
  chunkSec: number;
  /** Cut whatever is pending once less than this much (s) is scheduled ahead. */
  urgentSec: number;
}

export const DEFAULT_CHUNK_POLICY: ChunkPolicy = { firstSec: 0.2, chunkSec: 1, urgentSec: 0.1 };

/**
 * How many pending output samples to cut into the next chunk now (0 = wait).
 */
export function nextChunkLength(
  pending: number,
  rate: number,
  chunksSoFar: number,
  scheduledAheadSec: number,
  eof: boolean,
  policy: ChunkPolicy = DEFAULT_CHUNK_POLICY
): number {
  if (pending <= 0) return 0;
  const want = Math.round((chunksSoFar === 0 ? policy.firstSec : policy.chunkSec) * rate);
  if (pending >= want) return want;
  if (eof) return pending;
  if (chunksSoFar > 0 && scheduledAheadSec < policy.urgentSec) return pending;
  return 0;
}

/**
 * Holds back the last `n` samples of a planar stream until it ends, then
 * drops them: the end trim (LAME padding) applied at end of stream, so it is
 * right even when the frame index is only an estimate (after a TOC seek).
 */
export class TailHoldback {
  private readonly n: number;
  private held: Float32Array[][] = [];
  private heldLen = 0;

  constructor(n: number) {
    this.n = n;
  }

  /** Add samples; returns those now known not to be in the last `n`. */
  push(planes: Float32Array[]): Float32Array[] {
    const len = planes[0]?.length ?? 0;
    if (this.n === 0) return planes;
    if (len) {
      this.held.push(planes);
      this.heldLen += len;
    }
    let release = this.heldLen - this.n;
    if (release <= 0) return planes.map(() => new Float32Array(0));
    const ch = this.held[0].length;
    const out = Array.from({ length: ch }, () => new Float32Array(release));
    let at = 0;
    while (release > 0) {
      const piece = this.held[0];
      const pl = piece[0].length;
      const take = Math.min(pl, release);
      for (let c = 0; c < ch; c++) out[c].set(piece[c].subarray(0, take), at);
      at += take;
      release -= take;
      this.heldLen -= take;
      if (take === pl) this.held.shift();
      else this.held[0] = piece.map((p) => p.subarray(take));
    }
    return out;
  }

  /**
   * End of stream: everything still held except its last `drop` samples
   * (n by default; more or less if the decoder's tail turned out longer).
   */
  finish(drop = this.n): Float32Array[] {
    const keep = Math.max(0, this.heldLen - drop);
    const ch = this.held[0]?.length ?? 0;
    const out = Array.from({ length: ch }, () => new Float32Array(keep));
    let at = 0;
    for (const piece of this.held) {
      if (at >= keep) break;
      const take = Math.min(piece[0].length, keep - at);
      for (let c = 0; c < ch; c++) out[c].set(piece[c].subarray(0, take), at);
      at += take;
    }
    this.held = [];
    this.heldLen = 0;
    return out;
  }

  /** Samples currently held. */
  get length(): number {
    return this.heldLen;
  }
}

/** How far past the download (bytes) a seek still waits for it rather than jumping ahead. */
export const SEEK_WAIT_BYTES = 512 * 1024;

export type StartPlan =
  | { mode: 'cache'; frame: number; keepFrom: number }
  | { mode: 'estimate'; byte: number; keepFrom: number };

/**
 * Where a run starting at file time `t` reads from. Within the download (or
 * just past it) frames come from the source's cache by index: exact. Further
 * ahead, the Xing TOC estimates a byte to fetch from, and the position is an
 * estimate until the download catches up.
 */
export function planStart(
  info: StreamInfo,
  t: number,
  download: { count: number; downloadedTo: number; complete: boolean }
): StartPlan {
  const target = rawAt(info, Math.max(0, t));
  if (t <= 0) return { mode: 'cache', frame: 0, keepFrom: info.startTrim };
  const frame = Math.floor(target / info.samplesPerFrame);
  const cache: StartPlan = {
    mode: 'cache',
    frame: Math.max(0, frame - SEEK_PREROLL_FRAMES),
    keepFrom: target,
  };
  if (frame < download.count || download.complete) return cache;
  const x = info.xing;
  if (!x?.toc || !x.bytes || info.totalSamples === null) return cache;
  const perFrame = cbrFrameBytes(info);
  const dur = info.totalSamples / info.sampleRate;
  // CBR: the byte of the first pre-roll frame, exactly. VBR: the TOC's estimate.
  const byte =
    perFrame !== null
      ? cbrByteOf(info, perFrame, cache.frame)
      : info.firstFrameOffset + tocByteFor(x.toc, x.bytes, Math.min(1, t / dur));
  if (byte < download.downloadedTo + SEEK_WAIT_BYTES) return cache;
  return { mode: 'estimate', byte, keepFrom: target };
}

/**
 * Output samples (at `outRate`) a run keeping raw samples [keepFrom, keepTo)
 * will produce, given the stream's own end; null if the frame count is
 * unknown.
 */
export function expectedOutput(
  info: StreamInfo,
  keepFrom: number,
  keepTo: number,
  outRate: number
): number | null {
  const end = Math.min(keepTo, rawEnd(info));
  if (!isFinite(end)) return null;
  const n = Math.max(0, end - keepFrom);
  return Math.ceil((n * outRate) / info.sampleRate);
}
