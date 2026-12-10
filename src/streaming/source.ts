// ---------------------------------------------------------------------------
// TrackSource — one sequential download per track, feeding both the frame
// index and the decoder.
//
// The file is fetched once, in order, from its first byte (big ID3 tags are
// skipped with a Range request). Every frame is indexed as it arrives (byte
// offset), and its bytes are kept in a capped cache, so playback reads frames
// from memory and a seek into the downloaded part is exact and needs no
// network. Frames evicted from the cache (only in files bigger than the cap)
// are fetched again by exact offset. A start past the download waits for it
// to get there: every position is exact.
// ---------------------------------------------------------------------------

import { FrameSplitter, findFrameSync, id3v2Size, parseStreamStart } from './mp3';
import type { StreamInfo } from './mp3';
import { RangeStream } from './RangeStream';
import type { FetchStats } from './RangeStream';

/** Why streaming can't play this file; the track falls back to an <audio> element. */
export class StreamingUnsupportedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StreamingUnsupportedError';
  }
}

/**
 * Whether to skip the rest of an ID3 tag with a new Range request rather than
 * read through it. A new request costs about one time-to-first-byte (large
 * on a CDN cache miss); reading on costs the rest of the tag at the bandwidth
 * seen since the first chunk (large on a slow link). Undecided (false) until
 * there is a bandwidth to go by.
 */
export function shouldSkipTag(
  tagBytesLeft: number,
  bytesSinceFirstChunk: number,
  msSinceFirstChunk: number,
  ttfbMs: number
): boolean {
  if (bytesSinceFirstChunk <= 0 || msSinceFirstChunk <= 0) return false;
  const bytesPerMs = bytesSinceFirstChunk / msSinceFirstChunk;
  return tagBytesLeft / bytesPerMs > ttfbMs;
}

/**
 * The first read: big enough that a typical ID3 tag, the frame header and
 * LAME info, and the first seconds of audio come in one response (one round
 * trip to first audio, not two). A bigger tag (cover art) is still skipped
 * with a Range request as soon as its size is known.
 */
const HEAD_RANGE = 256 * 1024;
/**
 * After the head, the rest in one open-ended request: a cache miss at the
 * audio proxy forwards each request to archive.org, ~1.3 s to first byte
 * every time, so 1 MB ranges capped the download near 0.6 MB/s on any link.
 * Not reading holds it back (the cache cap, a preload's limit). Opened only
 * when the download goes past the head: a preloading track stays at its
 * small first request, with no connection held open.
 */
const DOWNLOAD_RANGE = Infinity;
/** Default compressed-byte cache: ~23 min at 190 kbit/s. */
export const DEFAULT_CACHE_BYTES = 32 * 1024 * 1024;

/** Byte offsets of every frame from the first, as far as the download has got. */
export class FrameIndex {
  private off = new Float64Array(4096);
  private len = new Uint32Array(4096);
  count = 0;
  /** Byte offset just past the last indexed frame (where frame `count` starts). */
  nextOffset = -1;
  at(i: number): number {
    return this.off[i];
  }
  length(i: number): number {
    return this.len[i];
  }
  /**
   * Record a frame if it is the next one, or the next after bytes that
   * aren't frames (junk, a tag between frames: the splitter resyncs past
   * them). One overlapping what is already indexed is ignored.
   */
  add(offset: number, length: number): boolean {
    if (this.nextOffset < 0 || offset < this.nextOffset) return false;
    if (this.count >= this.off.length) {
      const o = new Float64Array(this.off.length * 2);
      o.set(this.off);
      this.off = o;
      const l = new Uint32Array(this.len.length * 2);
      l.set(this.len);
      this.len = l;
    }
    this.off[this.count] = offset;
    this.len[this.count] = length;
    this.count++;
    this.nextOffset = offset + length;
    return true;
  }
  /** Index of the frame starting at byte `offset`, or -1. */
  find(offset: number): number {
    let lo = 0;
    let hi = this.count - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const v = this.off[mid];
      if (v === offset) return mid;
      if (v < offset) lo = mid + 1;
      else hi = mid - 1;
    }
    return -1;
  }
}

export interface TrackSourceOptions {
  url: string;
  onDebug?: (msg: string) => void;
  /** Most compressed bytes kept in memory. */
  cacheBytes?: number;
  retryDelays?: number[];
}

export class TrackSource {
  readonly url: string;
  info: StreamInfo | null = null;
  readonly index = new FrameIndex();
  /** The download reached the end of the file. */
  complete = false;
  /** The download failed for good (after retries). */
  error: Error | null = null;
  readonly fetch: FetchStats = { bytes: 0, requests: 0, retries: 0 };
  /** Compressed bytes held. */
  cachedBytes = 0;
  /** Frames before this have been evicted from the cache (still indexed). */
  evictedBefore = 0;
  /**
   * Per reader (tracks can share a source: clips of one file): how far each
   * lets the download go, and where each is reading. The download goes as far
   * as the furthest allows; eviction keeps what the earliest reader needs.
   */
  private limits = new Map<object, number>();
  private reads = new Map<object, number>();
  private infoWatchers = new Map<object, () => void>();
  private get limitFrame(): number {
    return this.limits.size ? Math.max(...this.limits.values()) : Infinity;
  }
  private get readFrame(): number {
    return this.reads.size ? Math.min(...this.reads.values()) : 0;
  }
  private readonly cap: number;
  private readonly debug: (msg: string) => void;
  private readonly retryDelays: number[] | undefined;
  private data: (Uint8Array | null)[] = [];
  private readonly abort = new AbortController();
  private opening: Promise<StreamInfo> | null = null;
  private stream: RangeStream | null = null;
  private splitter: FrameSplitter | null = null;
  private head: Uint8Array | null = null;
  private downloading = false;
  private waiters: (() => void)[] = [];
  private destroyed = false;

  constructor(o: TrackSourceOptions) {
    this.url = o.url;
    this.cap = o.cacheBytes ?? DEFAULT_CACHE_BYTES;
    this.debug = o.onDebug ?? (() => {});
    this.retryDelays = o.retryDelays;
  }

  /** Fetch and parse the start of the file. Throws StreamingUnsupportedError if streaming can't play it. */
  /**
   * `toEnd`: about to play, so read the whole file in one request from the
   * start (one time to first byte, not two). Otherwise (a preload) the first
   * request is just the head, so a track that may never play holds nothing
   * open; the rest comes in one request once it's let past that. The first
   * caller decides for a shared source.
   */
  open({ toEnd = false }: { toEnd?: boolean } = {}): Promise<StreamInfo> {
    this.opening ??= this.readHead(toEnd);
    return this.opening;
  }

  /** `toEnd`: one open-ended request from `start`, no head first (see open). */
  private newStream(start: number, toEnd = false): RangeStream {
    return new RangeStream(
      this.url,
      start,
      this.abort.signal,
      this.fetch,
      toEnd ? [DOWNLOAD_RANGE] : [HEAD_RANGE, DOWNLOAD_RANGE],
      this.retryDelays
    );
  }

  private async readHead(toEnd: boolean): Promise<StreamInfo> {
    let start = 0;
    let head: Uint8Array = new Uint8Array(0);
    let stream = this.newStream(0, toEnd);
    // The first response's timing, to decide whether to read through an ID3
    // tag or skip it with a new request (see shouldSkipTag).
    const t0 = performance.now();
    let firstAt: number | null = null;
    let ttfb = 0;
    let bytesAfterFirst = 0;
    for (;;) {
      let v: Uint8Array | null;
      try {
        v = await stream.read();
      } catch (e) {
        // A network or CORS failure on the probe: let the <audio> element try (it
        // plays without CORS).
        throw new StreamingUnsupportedError(`range probe failed: ${(e as Error).message}`);
      }
      if (stream.rangeSupported === false) {
        stream.cancel();
        throw new StreamingUnsupportedError('server ignores Range requests');
      }
      if (v) {
        const n = new Uint8Array(head.length + v.length);
        n.set(head);
        n.set(v, head.length);
        head = n;
        const now = performance.now();
        if (firstAt === null) {
          firstAt = now;
          ttfb = now - t0;
        } else bytesAfterFirst += v.length;
      }
      // An ID3 tag: read through it, or skip to the audio with a new request,
      // whichever gets there sooner (a tag bigger than a head-sized read,
      // always skip: that request ends before the audio).
      if (start === 0 && head.length >= 10) {
        const id3 = id3v2Size(head);
        if (
          (!toEnd && id3 > HEAD_RANGE) ||
          (id3 > head.length &&
            firstAt !== null &&
            shouldSkipTag(id3 - head.length, bytesAfterFirst, performance.now() - firstAt, ttfb))
        ) {
          stream.cancel();
          this.debug(`streaming: skipping ${id3} bytes of ID3v2`);
          start = id3;
          head = new Uint8Array(0);
          stream = this.newStream(id3, toEnd);
          continue;
        }
      }
      let info: StreamInfo | null;
      try {
        info = start ? this.parseAfterId3(head, start) : parseStreamStart(head);
      } catch (e) {
        stream.cancel();
        throw new StreamingUnsupportedError((e as Error).message);
      }
      if (info) {
        if (info.header.layer !== 3) {
          stream.cancel();
          throw new StreamingUnsupportedError(`MPEG layer ${info.header.layer}, not MP3`);
        }
        this.info = info;
        this.index.nextOffset = info.audioOffset;
        // The rest of this response is the start of the audio: keep reading it.
        this.head = head.subarray(info.audioOffset - start);
        this.stream = stream;
        this.splitter = new FrameSplitter(info.audioOffset, info.header, true);
        this.debug(
          `streaming: ${info.sampleRate} Hz ${info.channels} ch, ${info.totalFrames} frames, ` +
            `trim ${info.startTrim}/${info.endTrim}, ${info.xing?.encoder ?? 'no LAME tag'}`
        );
        return info;
      }
      if (!v) throw new StreamingUnsupportedError('file ended before the first MP3 frame');
      // Past any ID3 tag (read through, cover art can be big): that much with
      // no frame isn't an MP3.
      const tag = start === 0 && head.length >= 10 ? id3v2Size(head) : 0;
      if (head.length - tag > 512 * 1024) {
        throw new StreamingUnsupportedError('no MP3 frame found');
      }
    }
  }

  private parseAfterId3(head: Uint8Array, start: number): StreamInfo | null {
    const first = findFrameSync(head, 0, 2, head.length < 8192);
    if (first < 0) {
      if (head.length > 256 * 1024) throw new Error('no MP3 frame after the ID3 tag');
      return null;
    }
    const info = parseStreamStart(head.subarray(first));
    if (!info) return null;
    const shift = start + first;
    return {
      ...info,
      firstFrameOffset: info.firstFrameOffset + shift,
      audioOffset: info.audioOffset + shift,
    };
  }

  /**
   * Let the download go up to `frame` for `reader` (Infinity: the whole file;
   * a preloading track needs only its start), and start it if needed.
   */
  allowUpTo(frame: number, reader: object = this): void {
    this.limits.set(reader, frame);
    this.wakeDownload();
    if (!this.downloading && !this.complete && !this.error && this.info) void this.download();
  }

  /** `reader` has got to `frame`: older frames may be evicted when the cache is full. */
  setReadFrame(frame: number, reader: object = this): void {
    this.reads.set(reader, frame);
    this.wakeDownload();
  }

  /**
   * `reader` isn't reading for now (paused with what it needs buffered): it
   * no longer holds eviction back. Frames it needs later that were evicted
   * meanwhile it fetches from their exact offsets. It reads again with
   * setReadFrame.
   */
  idle(reader: object): void {
    if (this.reads.delete(reader)) this.wakeDownload();
  }

  /**
   * Call `cb` when this source learns something about the file it didn't
   * know (its length, for a file without a Xing frame count).
   */
  onInfoChange(reader: object, cb: () => void): void {
    this.infoWatchers.set(reader, cb);
  }

  /** A file without a Xing frame count: its totals, once all of it is indexed. */
  private learnTotals(): void {
    const info = this.info;
    if (!info || info.totalFrames !== null) return;
    info.totalFrames = this.index.count;
    info.totalSamples = Math.max(
      0,
      this.index.count * info.samplesPerFrame - info.startTrim - info.endTrim
    );
    this.debug(
      `streaming: ${info.totalFrames} frames: ${(info.totalSamples / info.sampleRate).toFixed(2)} s`
    );
    const watchers = [...this.infoWatchers.values()];
    queueMicrotask(() => {
      for (const cb of watchers) cb();
    });
  }

  /** `reader` is done with this source. */
  release(reader: object): void {
    this.limits.delete(reader);
    this.reads.delete(reader);
    this.infoWatchers.delete(reader);
    this.wakeDownload();
  }

  private downloadWake: (() => void) | null = null;
  private wakeDownload(): void {
    const w = this.downloadWake;
    this.downloadWake = null;
    w?.();
  }

  private async download(): Promise<void> {
    if (!this.info || !this.stream || !this.splitter) return;
    this.downloading = true;
    const stream = this.stream;
    const splitter = this.splitter;
    try {
      for (;;) {
        if (this.destroyed) return;
        // Hold off while past the allowed frame, or while the cache is full of
        // frames playback hasn't read yet.
        // (Frames playback is about to read are always fetched.)
        while (
          !this.destroyed &&
          (this.index.count > this.limitFrame ||
            (!this.makeRoom() && this.index.count > this.readFrame + 64))
        ) {
          await new Promise<void>((resolve) => {
            this.downloadWake = resolve;
          });
        }
        if (this.destroyed) return;
        let v: Uint8Array | null;
        if (this.head) {
          v = this.head;
          this.head = null;
        } else {
          v = await stream.read();
        }
        const frames = splitter.push(v ?? new Uint8Array(0), v === null);
        for (const f of frames) {
          const gap = f.offset - this.index.nextOffset;
          if (gap > 0)
            this.debug(
              `streaming: skipped ${gap} bytes that aren't frames at ${this.index.nextOffset}`
            );
          if (this.index.add(f.offset, f.data.length)) {
            this.data.push(f.data);
            this.cachedBytes += f.data.length;
          }
        }
        if (frames.length || v === null) this.notify();
        if (v === null) {
          this.complete = true;
          this.debug(`streaming: downloaded all ${this.index.count} frames`);
          this.learnTotals();
          this.notify();
          return;
        }
      }
    } catch (e) {
      if (this.destroyed) return;
      this.error = e instanceof Error ? e : new Error(String(e));
      this.debug(`streaming: download failed: ${this.error.message}`);
      this.notify();
    } finally {
      this.downloading = false;
    }
  }

  /** Evict read frames until the cache is under its cap; false if it can't be. */
  private makeRoom(): boolean {
    if (this.cachedBytes < this.cap) return true;
    // Keep a few seconds behind the read point (a short seek back is free).
    const keepFrom = Math.max(0, this.readFrame - 200);
    while (this.cachedBytes >= this.cap && this.evictedBefore < keepFrom) {
      const d = this.data[this.evictedBefore];
      if (d) this.cachedBytes -= d.length;
      this.data[this.evictedBefore] = null;
      this.evictedBefore++;
    }
    return this.cachedBytes < this.cap;
  }

  private notify(): void {
    const w = this.waiters;
    this.waiters = [];
    for (const f of w) f();
  }

  /** Bytes of frame `i`, if downloaded and still cached. */
  frame(i: number): Uint8Array | null {
    return i < this.index.count ? (this.data[i] ?? null) : null;
  }

  /** Resolve once frame `i` is indexed, the download is complete, or it failed. */
  waitFor(i: number): Promise<void> {
    if (i < this.index.count || this.complete || this.error) return Promise.resolve();
    return new Promise((resolve) => this.waiters.push(resolve));
  }

  /** Bytes downloaded so far (file offset of the end of the indexed frames). */
  get downloadedTo(): number {
    return this.index.nextOffset;
  }

  destroy(): void {
    this.destroyed = true;
    this.abort.abort();
    this.stream?.cancel();
    this.data = [];
    this.cachedBytes = 0;
    this.wakeDownload();
    this.notify();
  }
}

// ---- Sharing ----------------------------------------------------------------

const _shared = new Map<string, { source: TrackSource; refs: Set<object> }>();

/**
 * The source for `url`, shared by every holder (clips of one recording play
 * from one download and one cache). Release it with releaseSource.
 */
export function acquireSource(
  url: string,
  holder: object,
  opts: Omit<TrackSourceOptions, 'url'>
): TrackSource {
  let e = _shared.get(url);
  if (!e || e.source.error) {
    e = { source: new TrackSource({ ...opts, url }), refs: new Set() };
    _shared.set(url, e);
  }
  e.refs.add(holder);
  return e.source;
}

/** Let go of a shared source; the last holder out destroys it. */
export function releaseSource(source: TrackSource, holder: object): void {
  source.release(holder);
  const e = _shared.get(source.url);
  if (!e || e.source !== source) {
    // Not (or no longer) registered: this holder owned it alone.
    source.destroy();
    return;
  }
  e.refs.delete(holder);
  if (e.refs.size === 0) {
    _shared.delete(source.url);
    source.destroy();
  }
}
