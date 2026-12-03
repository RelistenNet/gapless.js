// ---------------------------------------------------------------------------
// MP3 bitstream parsing for the streaming prototype: ID3v2 skipping, frame
// headers, the Xing/Info VBR header with its seek TOC, and the LAME tag's
// encoder delay and padding. Pure functions over byte arrays.
// ---------------------------------------------------------------------------

/**
 * Samples every MP3 decoder outputs before the first encoded sample (the
 * synthesis filterbank's delay). LAME's encoder delay doesn't include it;
 * gapless trimming must add it: skip encoderDelay + 529 at the start and
 * stop encoderPadding - 529 before the end.
 */
export const MP3_DECODER_DELAY = 529;

export interface FrameHeader {
  /** 1, 2 or 2.5 */
  version: 1 | 2 | 2.5;
  layer: 1 | 2 | 3;
  hasCrc: boolean;
  /** kbit/s */
  bitrate: number;
  sampleRate: number;
  padding: boolean;
  /** 3 = mono */
  channelMode: number;
  channels: 1 | 2;
  /** Bytes, header included. */
  frameLength: number;
  samplesPerFrame: number;
}

const BITRATES: Record<string, number[]> = {
  // [version-group][layer] → index 0..15 (0 = free, 15 = bad)
  '1-1': [0, 32, 64, 96, 128, 160, 192, 224, 256, 288, 320, 352, 384, 416, 448, -1],
  '1-2': [0, 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384, -1],
  '1-3': [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, -1],
  '2-1': [0, 32, 48, 56, 64, 80, 96, 112, 128, 144, 160, 176, 192, 224, 256, -1],
  '2-2': [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, -1],
  '2-3': [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, -1],
};
const SAMPLE_RATES: Record<number, number[]> = {
  1: [44100, 48000, 32000],
  2: [22050, 24000, 16000],
  2.5: [11025, 12000, 8000],
};

/**
 * Parse the 4-byte frame header at `off`. Returns null if it isn't one (bad
 * sync, reserved fields, free-format bitrate, which we don't support).
 */
export function parseFrameHeader(b: Uint8Array, off: number): FrameHeader | null {
  if (off + 4 > b.length) return null;
  if (b[off] !== 0xff || (b[off + 1] & 0xe0) !== 0xe0) return null;
  const vBits = (b[off + 1] >> 3) & 3;
  const lBits = (b[off + 1] >> 1) & 3;
  if (vBits === 1 || lBits === 0) return null;
  const version = vBits === 3 ? 1 : vBits === 2 ? 2 : 2.5;
  const layer = (4 - lBits) as 1 | 2 | 3;
  const hasCrc = (b[off + 1] & 1) === 0;
  const brIdx = b[off + 2] >> 4;
  const srIdx = (b[off + 2] >> 2) & 3;
  if (brIdx === 0 || brIdx === 15 || srIdx === 3) return null;
  const bitrate = BITRATES[`${version === 1 ? 1 : 2}-${layer}`][brIdx];
  const sampleRate = SAMPLE_RATES[version][srIdx];
  const padding = ((b[off + 2] >> 1) & 1) === 1;
  const channelMode = b[off + 3] >> 6;
  const samplesPerFrame = layer === 1 ? 384 : layer === 2 || version === 1 ? 1152 : 576;
  let frameLength: number;
  if (layer === 1)
    frameLength = (Math.floor((12 * bitrate * 1000) / sampleRate) + (padding ? 1 : 0)) * 4;
  else
    frameLength =
      Math.floor(((samplesPerFrame / 8) * bitrate * 1000) / sampleRate) + (padding ? 1 : 0);
  return {
    version,
    layer,
    hasCrc,
    bitrate,
    sampleRate,
    padding,
    channelMode,
    channels: channelMode === 3 ? 1 : 2,
    frameLength,
    samplesPerFrame,
  };
}

/** True if `a` and `b` belong to the same stream (fields that never change between frames). */
function sameStream(a: FrameHeader, b: FrameHeader): boolean {
  return a.version === b.version && a.layer === b.layer && a.sampleRate === b.sampleRate;
}

/**
 * Find the first offset ≥ `from` where a frame header starts and is followed
 * by `confirm` more consistent headers (guards against 0xFFE sync patterns
 * inside audio data). Headers whose confirmation runs past the end of `b`
 * are accepted as long as every header that is in range checks out, unless
 * `strict` is set. Returns -1 if none is found.
 */
export function findFrameSync(
  b: Uint8Array,
  from = 0,
  confirm = 3,
  strict = false,
  like?: FrameHeader
): number {
  for (let i = Math.max(0, from); i + 4 <= b.length; i++) {
    if (b[i] !== 0xff) continue;
    const h = parseFrameHeader(b, i);
    if (!h || (like && !sameStream(h, like))) continue;
    let ok = true;
    let p = i + h.frameLength;
    for (let k = 0; k < confirm; k++) {
      if (p + 4 > b.length) {
        if (strict) ok = false;
        break;
      }
      const n = parseFrameHeader(b, p);
      if (!n || !sameStream(n, h)) {
        ok = false;
        break;
      }
      p += n.frameLength;
    }
    if (ok) return i;
  }
  return -1;
}

/**
 * Size in bytes of the ID3v2 tag at the start of the file (header, footer and
 * all), or 0 if there is none. Needs the first 10 bytes.
 */
export function id3v2Size(b: Uint8Array): number {
  if (b.length < 10 || b[0] !== 0x49 || b[1] !== 0x44 || b[2] !== 0x33) return 0;
  const size = ((b[6] & 0x7f) << 21) | ((b[7] & 0x7f) << 14) | ((b[8] & 0x7f) << 7) | (b[9] & 0x7f);
  const footer = (b[5] & 0x10) !== 0;
  return 10 + size + (footer ? 10 : 0);
}

export interface XingInfo {
  /** 'Xing' (VBR) or 'Info' (CBR, written by LAME). */
  tag: 'Xing' | 'Info';
  /** Audio frames in the stream, not counting this header frame. */
  frames: number | null;
  /** Bytes in the stream, this header frame included. */
  bytes: number | null;
  /** 100-entry seek table: toc[i] / 256 is the fraction of `bytes` at i % of the duration. */
  toc: Uint8Array | null;
  /** From the LAME tag, or null if there is none. */
  encoderDelay: number | null;
  encoderPadding: number | null;
  /** Encoder string from the LAME tag, e.g. "LAME3.99r". */
  encoder: string | null;
}

/** Bytes of side information after the header (and CRC) of a layer III frame. */
export function sideInfoSize(h: FrameHeader): number {
  if (h.version === 1) return h.channels === 1 ? 17 : 32;
  return h.channels === 1 ? 9 : 17;
}

/**
 * Parse a Xing/Info header (and the LAME tag after it) from the frame at
 * `off`. Returns null if this frame doesn't carry one. That frame holds no
 * audio: don't feed it to a decoder.
 */
export function parseXing(b: Uint8Array, off: number, h: FrameHeader): XingInfo | null {
  if (h.layer !== 3) return null;
  let p = off + 4 + (h.hasCrc ? 2 : 0) + sideInfoSize(h);
  const tag = String.fromCharCode(b[p], b[p + 1], b[p + 2], b[p + 3]);
  if (tag !== 'Xing' && tag !== 'Info') return null;
  const u32 = (q: number) => ((b[q] << 24) | (b[q + 1] << 16) | (b[q + 2] << 8) | b[q + 3]) >>> 0;
  const flags = u32(p + 4);
  p += 8;
  let frames: number | null = null;
  let bytes: number | null = null;
  let toc: Uint8Array | null = null;
  if (flags & 1) {
    frames = u32(p);
    p += 4;
  }
  if (flags & 2) {
    bytes = u32(p);
    p += 4;
  }
  if (flags & 4) {
    toc = b.slice(p, p + 100);
    p += 100;
  }
  if (flags & 8) p += 4;
  let encoderDelay: number | null = null;
  let encoderPadding: number | null = null;
  let encoder: string | null = null;
  // LAME tag: 9-byte encoder string, then delay/padding (12 bits each) 21 bytes in.
  if (p + 24 <= off + h.frameLength && p + 24 <= b.length) {
    const enc = String.fromCharCode(...b.subarray(p, p + 9));
    if (/^(LAME|Lavc|Lavf|L3.99|GOGO)/.test(enc)) {
      encoder = enc.replace(/[^\x20-\x7e]/g, '').trim();
      encoderDelay = (b[p + 21] << 4) | (b[p + 22] >> 4);
      encoderPadding = ((b[p + 22] & 0x0f) << 8) | b[p + 23];
    }
  }
  return { tag, frames, bytes, toc, encoderDelay, encoderPadding, encoder };
}

/**
 * TOC entry `i` in 1/256ths of the stream. LAME truncates each entry, so the
 * byte it stands for lies in [toc[i], toc[i] + 1): taking the middle removes
 * the bias that truncation adds to every seek. Entry 0 is exact.
 */
function tocEntry(toc: Uint8Array, i: number, centered: boolean): number {
  if (i >= 100) return 256;
  if (i === 0 || !centered) return toc[i];
  return toc[i] + 0.5;
}

/**
 * Byte offset (relative to the start of the Xing frame) where the TOC puts
 * `fraction` (0–1) of the duration. Linear interpolation between entries,
 * the way decoders do it. `centered` corrects for LAME's truncation.
 */
export function tocByteFor(
  toc: Uint8Array,
  totalBytes: number,
  fraction: number,
  centered = true
): number {
  const pct = Math.min(Math.max(fraction, 0), 1) * 100;
  const a = Math.min(Math.floor(pct), 99);
  const fa = tocEntry(toc, a, centered);
  const fb = tocEntry(toc, a + 1, centered);
  return Math.round(((fa + (fb - fa) * (pct - a)) / 256) * totalBytes);
}

/** Inverse of tocByteFor: the duration fraction the TOC places at byte `byte`. */
export function tocFractionAt(
  toc: Uint8Array,
  totalBytes: number,
  byte: number,
  centered = true
): number {
  const x = (Math.min(Math.max(byte, 0), totalBytes) / totalBytes) * 256;
  for (let a = 0; a < 100; a++) {
    const fa = tocEntry(toc, a, centered);
    const fb = tocEntry(toc, a + 1, centered);
    if (x <= fb || a === 99) {
      const t = fb > fa ? (x - fa) / (fb - fa) : 0;
      return (a + Math.min(Math.max(t, 0), 1)) / 100;
    }
  }
  return 1;
}

/** What a stream's first bytes tell us. */
export interface StreamInfo {
  /** Byte offset of the first frame (the Xing frame, if any). */
  firstFrameOffset: number;
  /** Byte offset of the first audio frame. */
  audioOffset: number;
  header: FrameHeader;
  xing: XingInfo | null;
  sampleRate: number;
  channels: number;
  samplesPerFrame: number;
  /** Decoded samples to drop at the start: encoder delay + decoder delay. */
  startTrim: number;
  /** Decoded samples to drop at the end (padding - decoder delay), or 0 if unknown. */
  endTrim: number;
  /** Audio frames, or null if unknown (no Xing frame count). */
  totalFrames: number | null;
  /** Playable samples after trimming, or null if unknown. */
  totalSamples: number | null;
}

/**
 * Parse the start of a file: skip ID3v2, find the first frame, read the
 * Xing/LAME header. Returns null if `head` doesn't reach the first frame yet
 * (fetch more), throws if it's not MP3.
 */
export function parseStreamStart(head: Uint8Array): StreamInfo | null {
  const id3 = id3v2Size(head);
  if (id3 + 4 > head.length) return null;
  const first = findFrameSync(head, id3, 2, head.length < id3 + 8192);
  if (first < 0) {
    if (head.length < id3 + 65536) return null;
    throw new Error('gapless streaming: no MP3 frame found');
  }
  const header = parseFrameHeader(head, first);
  if (!header || first + header.frameLength > head.length) return null;
  const xing = parseXing(head, first, header);
  const audioOffset = xing ? first + header.frameLength : first;
  const spf = header.samplesPerFrame;
  const delay = xing?.encoderDelay ?? null;
  const padding = xing?.encoderPadding ?? null;
  const startTrim = (delay ?? 0) + MP3_DECODER_DELAY;
  const endTrim = padding === null ? 0 : Math.max(0, padding - MP3_DECODER_DELAY);
  const totalFrames = xing?.frames ?? null;
  const totalSamples = totalFrames === null ? null : totalFrames * spf - startTrim - endTrim;
  return {
    firstFrameOffset: first,
    audioOffset,
    header,
    xing,
    sampleRate: header.sampleRate,
    channels: header.channels,
    samplesPerFrame: spf,
    startTrim,
    endTrim,
    totalFrames,
    totalSamples,
  };
}

/** One frame cut out of the byte stream. */
export interface Mp3Frame {
  /** Absolute byte offset in the file. */
  offset: number;
  data: Uint8Array;
}

/**
 * Incremental frame splitter: push bytes as they arrive, get whole frames
 * back. Re-syncs (with confirmation) after garbage, and drops trailing tags.
 */
export class FrameSplitter {
  private buf: Uint8Array = new Uint8Array(0);
  /** File offset of buf[0]. */
  private base: number;
  private synced = false;
  private like: FrameHeader | undefined;
  /** Bytes skipped while (re)syncing, for diagnostics. */
  skipped = 0;

  constructor(startOffset: number, like?: FrameHeader, alreadySynced = false) {
    this.base = startOffset;
    this.like = like;
    this.synced = alreadySynced;
  }

  push(chunk: Uint8Array, final = false): Mp3Frame[] {
    if (this.buf.length) {
      const n = new Uint8Array(this.buf.length + chunk.length);
      n.set(this.buf);
      n.set(chunk, this.buf.length);
      this.buf = n;
    } else this.buf = chunk;
    const out: Mp3Frame[] = [];
    let p = 0;
    while (p + 4 <= this.buf.length) {
      if (!this.synced) {
        const s = findFrameSync(this.buf, p, 3, !final, this.like);
        if (s < 0) {
          // Keep a tail that might hold the start of a header + confirmations.
          const keep = final ? this.buf.length : Math.max(p, this.buf.length - 8192);
          this.skipped += keep - p;
          p = keep;
          break;
        }
        this.skipped += s - p;
        p = s;
        this.synced = true;
      }
      const h = parseFrameHeader(this.buf, p);
      if (!h || (this.like && !sameStream(h, this.like))) {
        this.synced = false;
        continue;
      }
      this.like ??= h;
      if (p + h.frameLength > this.buf.length) {
        if (final) p = this.buf.length; // truncated last frame: drop it
        break;
      }
      out.push({ offset: this.base + p, data: this.buf.subarray(p, p + h.frameLength) });
      p += h.frameLength;
    }
    this.base += p;
    // Copy the remainder so the frames we returned don't pin a big buffer... and vice versa.
    this.buf = this.buf.slice(p);
    return out;
  }
}
