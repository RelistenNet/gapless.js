// ---------------------------------------------------------------------------
// StreamingTrack — one MP3 played straight onto the AudioContext clock,
// without an <audio> element and without decoding the whole file first.
//
//   Range requests → frame splitter → stateful decoder (WebCodecs / WASM)
//     → gapless trim (LAME delay/padding) → resampler (file → context rate)
//     → AudioBuffers of ~1 s, each an AudioBufferSourceNode started at a whole
//       context frame right where the previous one ends.
//
// A "run" is one continuous stretch of playback from a start, seek or resume
// point. Its output sample n plays at context frame t0Frame + n.
// ---------------------------------------------------------------------------

import {
  FrameSplitter,
  findFrameSync,
  id3v2Size,
  parseStreamStart,
  MP3_DECODER_DELAY,
} from './mp3';
import type { StreamInfo } from './mp3';
import { RangeStream } from './RangeStream';
import type { FetchStats } from './RangeStream';
import { createDecoder, webCodecsSupportsMp3 } from './decoders';
import type { DecoderKind, FrameDecoder, DecodedPcm, IndexedFrame } from './decoders';
import { StreamResampler } from './resampler';
import {
  keepSlice,
  TailHoldback,
  planSeek,
  estimateLanding,
  chunkWhen,
  nextChunkLength,
  DEFAULT_CHUNK_POLICY,
} from './timeline';
import type { ChunkPolicy } from './timeline';

export type DecoderChoice = DecoderKind | 'auto';

export interface StreamingTrackOptions {
  url: string;
  ctx: AudioContext;
  destination: AudioNode;
  decoder?: DecoderChoice;
  /** Seconds of decoded audio to keep scheduled ahead of the playhead. */
  aheadSec?: number;
  chunkPolicy?: ChunkPolicy;
  /** Seconds between scheduling a run's first chunk and it playing. */
  leadSec?: number;
  onDebug?: (msg: string) => void;
  /**
   * Read the whole file's frame headers in the background (default true), so
   * seeks land on the exact sample instead of a Xing TOC estimate (off by up
   * to ~2 s in VBR files). Downloads the file once more; decodes none of it.
   */
  indexWholeFile?: boolean;
  /** Instrumentation: each chunk as it is scheduled (context frame, length in frames). */
  onChunkScheduled?: (startFrame: number, frames: number) => void;
}

export interface StreamingStats {
  decoder: DecoderKind | null;
  fetch: FetchStats;
  chunks: number;
  /** Times a chunk was ready after its slot had passed (audible gap). */
  underruns: number;
  /** Decoded bytes (float32) currently held in AudioBuffers + pending output. */
  heldBytes: number;
  maxHeldBytes: number;
  /** Main-thread milliseconds spent splitting, trimming, resampling, building and scheduling buffers. */
  mainThreadMs: number;
  /** Main-thread milliseconds inside the decoder (all of WASM decoding; WebCodecs: queueing and copying out). */
  decoderMs: number;
  /** Seconds of audio produced (at context rate). */
  producedSec: number;
  /** Bytes skipped re-syncing to frame headers. */
  resyncSkipped: number;
}

/** Frame byte offsets learned by parsing in order from the start: makes seeks there exact. */
class FrameIndex {
  private a = new Float64Array(4096);
  count = 0;
  /** Byte offset just past the last indexed frame (where frame `count` starts). */
  nextOffset = -1;
  /** True once the index reaches the end of the file. */
  complete = false;
  at(i: number): number {
    return this.a[i];
  }
  /** Record a frame if it is the next one (contiguous from frame 0); ignore it otherwise. */
  add(offset: number, length: number): void {
    if (offset !== this.nextOffset) return;
    if (this.count >= this.a.length) {
      const n = new Float64Array(this.a.length * 2);
      n.set(this.a);
      this.a = n;
    }
    this.a[this.count++] = offset;
    this.nextOffset = offset + length;
  }
  /** Index of the frame starting at byte `offset`, or -1. */
  find(offset: number): number {
    let lo = 0;
    let hi = this.count - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const v = this.a[mid];
      if (v === offset) return mid;
      if (v < offset) lo = mid + 1;
      else hi = mid - 1;
    }
    return -1;
  }
}

interface Chunk {
  outPos: number;
  buffer: AudioBuffer;
  node: AudioBufferSourceNode | null;
  bytes: number;
}

const HEAD_RANGE = 64 * 1024;
const RANGE_SIZES = [64 * 1024, 256 * 1024];
const MIN_DECODED_SEC = 2;
/** Bytes split and decoded per task (~0.7 s of audio at 190 kbit/s). */
const SLICE_BYTES = 16 * 1024;

/**
 * Yield to the event loop. A MessageChannel task, not setTimeout: timers are
 * throttled to once a second in background tabs, which would starve decoding.
 */
function yieldTask(): Promise<void> {
  return new Promise((resolve) => {
    const ch = new MessageChannel();
    ch.port1.onmessage = () => {
      ch.port1.close();
      resolve();
    };
    ch.port2.postMessage(null);
  });
}

class Run {
  cancelled = false;
  /** Context frame where output sample 0 plays; null until the first chunk is cut. */
  t0Frame: number | null;
  /** First raw sample played (sets the track time of output sample 0). */
  keepFrom: number;
  exact: boolean;
  outCut = 0; // output samples cut into chunks
  /** Output not yet cut into chunks: pieces of planar PCM, in order. */
  pending: Float32Array[][] = [];
  pendingLen = 0;
  chunks: Chunk[] = [];
  inputDone = false;
  ended = false;
  /** Output samples in total, once known (input done + flushed). */
  outTotal: number | null = null;
  decoder: FrameDecoder | null = null;
  resampler: StreamResampler;
  stream: RangeStream | null = null;
  abort = new AbortController();
  /** Raw sample index where the decoder's output starts (first frame fed). */
  nextFrame: number;
  /** Paused: output position to continue from. */
  pausedAt: number | null = null;
  /** Holds back the end trim (LAME padding) until the stream ends. */
  tail: TailHoldback;
  endTrim: number;
  /** Where an estimated seek landed (byte, frame index we took it for). */
  landing: { byte: number; frame: number } | null = null;
  /** Correction (file-rate samples) to reported time, once the index shows where we really landed. */
  timeShift = 0;
  /** Decoded samples received (diagnostics). */
  rawSeen = 0;
  /** Frames fed to the decoder (diagnostics). */
  framesFed = 0;
  wake: (() => void) | null = null;

  constructor(
    t0Frame: number | null,
    keepFrom: number,
    exact: boolean,
    firstFrame: number,
    resampler: StreamResampler,
    endTrim: number
  ) {
    this.t0Frame = t0Frame;
    this.keepFrom = keepFrom;
    this.exact = exact;
    this.nextFrame = firstFrame;
    this.resampler = resampler;
    // Room for a decoder that flushes its 529-sample priming at the end (WebKit).
    this.tail = new TailHoldback(endTrim + MP3_DECODER_DELAY);
    this.endTrim = endTrim;
  }
}

export class StreamingTrack {
  readonly url: string;
  info: StreamInfo | null = null;
  readonly stats: StreamingStats;
  private readonly ctx: AudioContext;
  private readonly out: GainNode;
  private readonly decoderChoice: DecoderChoice;
  private readonly aheadSec: number;
  private readonly policy: ChunkPolicy;
  private readonly leadSec: number;
  private readonly debug: (msg: string) => void;
  private readonly onChunkScheduled: ((startFrame: number, frames: number) => void) | undefined;
  private readonly index = new FrameIndex();
  private readonly indexWholeFile: boolean;
  private indexing = false;
  private indexAbort: AbortController | null = null;
  /** decoderMs of runs already stopped. */
  private decoderMsDone = 0;
  private run: Run | null = null;
  private opening: Promise<StreamInfo> | null = null;
  /** Bytes fetched with the head that belong to the first run (from audioOffset). */
  private headTail: { offset: number; bytes: Uint8Array } | null = null;
  private destroyed = false;
  private kind: DecoderKind | null = null;
  /** Called when the end of the track's audio is known (context frame), or when it plays out. */
  onEndKnown: (endFrame: number) => void = () => {};
  onEnded: () => void = () => {};

  constructor(o: StreamingTrackOptions) {
    this.url = o.url;
    this.ctx = o.ctx;
    this.out = o.ctx.createGain();
    this.out.connect(o.destination);
    this.decoderChoice = o.decoder ?? 'auto';
    this.aheadSec = o.aheadSec ?? 20;
    this.policy = o.chunkPolicy ?? DEFAULT_CHUNK_POLICY;
    this.leadSec = o.leadSec ?? 0.03;
    this.debug = o.onDebug ?? (() => {});
    this.onChunkScheduled = o.onChunkScheduled;
    this.indexWholeFile = o.indexWholeFile ?? true;
    this.stats = {
      decoder: null,
      fetch: { bytes: 0, requests: 0 },
      chunks: 0,
      underruns: 0,
      heldBytes: 0,
      maxHeldBytes: 0,
      mainThreadMs: 0,
      decoderMs: 0,
      producedSec: 0,
      resyncSkipped: 0,
    };
  }

  get rate(): number {
    return this.ctx.sampleRate;
  }

  get duration(): number {
    const i = this.info;
    return i?.totalSamples != null ? i.totalSamples / i.sampleRate : NaN;
  }

  /** Track time (s) now. */
  get currentTime(): number {
    const r = this.run;
    const i = this.info;
    if (!r || !i) return 0;
    this.correctLanding(r);
    const start = (r.keepFrom + r.timeShift - i.startTrim) / i.sampleRate;
    let played: number;
    if (r.pausedAt !== null) played = r.pausedAt;
    else if (r.t0Frame === null) played = 0;
    else played = Math.max(0, Math.round(this.ctx.currentTime * this.rate) - r.t0Frame);
    if (r.outTotal !== null) played = Math.min(played, r.outTotal);
    return start + played / this.rate;
  }

  /** Whether the current run's landing position is exact (false after a TOC-estimated seek). */
  get positionExact(): boolean {
    return this.run?.exact ?? true;
  }

  /** Context frame at which this track's audio ends, once known. */
  get endFrame(): number | null {
    const r = this.run;
    if (!r || r.outTotal === null || r.t0Frame === null || r.pausedAt !== null) return null;
    return r.t0Frame + r.outTotal;
  }

  get isPlaying(): boolean {
    return !!this.run && this.run.pausedAt === null && !this.run.ended;
  }

  /** The stream's parsed start; only called once open() has resolved. */
  private need(): StreamInfo {
    if (!this.info) throw new Error('gapless streaming: track not opened');
    return this.info;
  }

  // ---- Opening -------------------------------------------------------------

  /**
   * After an estimated seek: once the index reaches the byte we landed on, we
   * know which frame it really was. Correct the reported time (the audio is
   * unaffected: it plays out to the real end of the stream either way).
   */
  private correctLanding(r: Run): void {
    if (!r.landing || this.index.nextOffset <= r.landing.byte) return;
    const idx = this.index.find(r.landing.byte);
    if (idx >= 0) {
      r.timeShift = (idx - r.landing.frame) * this.need().samplesPerFrame;
      r.exact = true;
      this.debug(
        `streaming: landing corrected by ${(r.timeShift / this.need().sampleRate).toFixed(3)} s`
      );
    }
    r.landing = null;
  }

  /**
   * Walk the rest of the file reading only frame headers (the bytes are
   * dropped), so later seeks land exactly. Costs the download today's design
   * makes anyway, but none of the decoding or memory. Yields the link to
   * playback whenever the current run is short of audio.
   */
  private async runIndexer(): Promise<void> {
    const info = this.info;
    if (!this.indexWholeFile || this.indexing || this.index.complete || !info) return;
    this.indexing = true;
    const abort = new AbortController();
    this.indexAbort = abort;
    try {
      const stream = new RangeStream(
        this.url,
        this.index.nextOffset,
        abort.signal,
        this.stats.fetch,
        [512 * 1024]
      );
      const splitter = new FrameSplitter(stream.pos, info.header, true);
      for (;;) {
        while (!this.destroyed && this.run && !this.run.inputDone && !this.enoughAhead(this.run)) {
          await new Promise((resolve) => setTimeout(resolve, 250));
        }
        if (this.destroyed) return;
        const v = await stream.read();
        const t0 = performance.now();
        for (const f of splitter.push(v ?? new Uint8Array(0), v === null)) {
          this.index.add(f.offset, f.data.length);
        }
        this.stats.mainThreadMs += performance.now() - t0;
        if (v === null) {
          this.index.complete = true;
          this.debug(`streaming: indexed all ${this.index.count} frames`);
          return;
        }
        await yieldTask();
      }
    } catch (e) {
      if (!this.destroyed) this.debug(`streaming: indexer stopped: ${(e as Error).message}`);
    } finally {
      this.indexing = false;
    }
  }

  /** Fetch and parse the start of the file (ID3 skipped, Xing/LAME read). */
  open(): Promise<StreamInfo> {
    this.opening ??= this.readHead();
    return this.opening;
  }

  private async readHead(): Promise<StreamInfo> {
    const abort = new AbortController();
    let start = 0;
    let head = new Uint8Array(0);
    let stream = new RangeStream(this.url, 0, abort.signal, this.stats.fetch, [
      HEAD_RANGE,
      256 * 1024,
    ]);
    try {
      for (;;) {
        const v = await stream.read();
        const t0 = performance.now();
        if (v) {
          const n = new Uint8Array(head.length + v.length);
          n.set(head);
          n.set(v, head.length);
          head = n;
        }
        // A big ID3 tag (cover art): don't download it, skip to the audio.
        if (start === 0 && head.length >= 10) {
          const id3 = id3v2Size(head);
          if (id3 > HEAD_RANGE) {
            stream.cancel();
            this.debug(`streaming: skipping ${id3} bytes of ID3v2`);
            start = id3;
            head = new Uint8Array(0);
            stream = new RangeStream(this.url, id3, abort.signal, this.stats.fetch, [
              HEAD_RANGE,
              256 * 1024,
            ]);
            continue;
          }
        }
        // parseStreamStart wants offsets from byte 0; with a skipped tag, fake the prefix.
        const info = start ? this.parseAfterId3(head, start) : parseStreamStart(head);
        this.stats.mainThreadMs += performance.now() - t0;
        if (info) {
          this.info = info;
          this.index.nextOffset = info.audioOffset;
          this.headTail = {
            offset: info.audioOffset,
            bytes: head.subarray(info.audioOffset - start),
          };
          this.headStream = stream;
          this.headAbort = abort;
          this.debug(
            `streaming: ${info.sampleRate} Hz ${info.channels} ch, ` +
              `${info.totalFrames} frames, trim ${info.startTrim}/${info.endTrim}, ` +
              `${info.xing?.encoder ?? 'no LAME tag'}, audio at byte ${info.audioOffset}`
          );
          return info;
        }
        if (!v) throw new Error('gapless streaming: file ended before the first frame');
      }
    } catch (e) {
      abort.abort();
      throw e;
    }
  }

  /** The head stream, still open after the first frames: the first run continues it. */
  private headStream: RangeStream | null = null;
  private headAbort: AbortController | null = null;

  private parseAfterId3(head: Uint8Array, start: number): StreamInfo | null {
    const first = findFrameSync(head, 0, 2, head.length < 8192);
    if (first < 0) return null;
    // Re-base: parseStreamStart sees a stream without the tag.
    const info = parseStreamStart(head.subarray(first));
    if (!info) return null;
    const shift = start + first;
    return {
      ...info,
      firstFrameOffset: info.firstFrameOffset + shift,
      audioOffset: info.audioOffset + shift,
    };
  }

  private async decoderKind(info: StreamInfo): Promise<DecoderKind> {
    if (this.kind) return this.kind;
    let k: DecoderKind = 'wasm';
    if (this.decoderChoice === 'webcodecs') k = 'webcodecs';
    else if (
      this.decoderChoice === 'auto' &&
      (await webCodecsSupportsMp3(info.sampleRate, info.channels))
    )
      k = 'webcodecs';
    this.kind = k;
    this.stats.decoder = k;
    return k;
  }

  // ---- Runs ----------------------------------------------------------------

  /**
   * Start playing at track time `time`. `atFrame`: the context frame its first
   * sample plays at (gapless: the previous track's end), or null for as soon
   * as possible.
   */
  async start(time = 0, atFrame: number | null = null): Promise<void> {
    const info = await this.open();
    if (this.destroyed) return;
    this.stopRun();
    const kind = await this.decoderKind(info);
    const resampler = new StreamResampler(info.sampleRate, this.rate, info.channels);
    let run: Run;
    let stream: RangeStream;
    if (time <= 0) {
      run = new Run(atFrame, info.startTrim, true, 0, resampler, info.endTrim);
      this.run = run;
      if (this.headStream && this.headTail) {
        stream = this.headStream;
        run.abort = this.headAbort ?? run.abort;
        this.headStream = null;
      } else {
        stream = new RangeStream(
          this.url,
          info.audioOffset,
          run.abort.signal,
          this.stats.fetch,
          RANGE_SIZES
        );
      }
    } else {
      const plan = planSeek(info, time, this.index);
      if (!plan) throw new Error('gapless streaming: cannot seek (no Xing TOC)');
      run = new Run(atFrame, plan.keepFrom, plan.exact, plan.frame, resampler, info.endTrim);
      this.run = run;
      // Re-syncing an estimate may need a few bytes before the frame we land on.
      stream = new RangeStream(
        this.url,
        plan.byte,
        run.abort.signal,
        this.stats.fetch,
        RANGE_SIZES
      );
      this.dropHead();
    }
    const dec = await createDecoder(kind, info.sampleRate, info.channels, info.samplesPerFrame);
    if (run.cancelled) {
      dec.close();
      return;
    }
    run.decoder = dec;
    dec.onOutput = (pcm) => this.onPcm(run, pcm);
    dec.onError = (e) => this.debug(`streaming: decoder error ${e.message}`);
    run.stream = stream;
    void this.pump(run, stream, dec).catch((e: unknown) => {
      if (!run.cancelled) this.debug(`streaming: pump failed: ${(e as Error).message}`);
    });
  }

  private dropHead(): void {
    this.headStream?.cancel();
    this.headAbort?.abort();
    this.headStream = null;
    this.headTail = null;
  }

  private async pump(run: Run, stream: RangeStream, dec: FrameDecoder): Promise<void> {
    const info = this.need();
    const like = info.header;
    // Exact runs start on a known frame; estimated ones re-sync first.
    const head = run.exact && run.nextFrame === 0 ? this.headTail : null;
    const fromHead = !!head;
    const splitter = new FrameSplitter(head ? head.offset : stream.pos, like, run.exact);
    let first = true;
    let lastYield = performance.now();
    for (;;) {
      if (run.cancelled) return;
      // Backpressure: enough decoded ahead (and the decoder isn't backed up).
      while (!run.cancelled && this.enoughAhead(run)) {
        void this.runIndexer();
        await new Promise<void>((resolve) => {
          run.wake = resolve;
          setTimeout(resolve, 1000);
        });
        run.wake = null;
      }
      if (run.cancelled) return;
      let bytes: Uint8Array | null;
      if (first && fromHead && this.headTail) {
        bytes = this.headTail.bytes;
        this.headTail = null;
      } else bytes = await stream.read();
      first = false;
      if (run.cancelled) return;
      const final = bytes === null;
      // Small slices with yields in between: a 256 KB read is ~10 s of audio,
      // too much to decode (WASM) and resample in one task.
      const all = bytes ?? new Uint8Array(0);
      for (let off = 0; off < all.length || (final && off === 0); off += SLICE_BYTES) {
        const t0 = performance.now();
        const frames = splitter.push(
          all.subarray(off, off + SLICE_BYTES),
          final && off + SLICE_BYTES >= all.length
        );
        this.stats.resyncSkipped = splitter.skipped;
        const indexed: IndexedFrame[] = [];
        for (const f of frames) {
          if (!run.exact && run.nextFrame < 0) {
            // First frame after an estimated seek: estimate where we are.
            const est = estimateLanding(info, f.offset);
            run.nextFrame = est.frame;
            run.keepFrom = est.keepFrom;
            run.landing = { byte: f.offset, frame: est.frame };
            this.debug(`streaming: estimated landing frame ${est.frame} at byte ${f.offset}`);
          }
          const idx = run.nextFrame++;
          if (run.exact) this.index.add(f.offset, f.data.length);
          indexed.push({ ...f, index: idx });
        }
        this.stats.mainThreadMs += performance.now() - t0;
        run.framesFed += indexed.length;
        if (indexed.length) dec.decode(indexed);
        if (performance.now() - lastYield > 8) {
          await yieldTask();
          lastYield = performance.now();
          if (run.cancelled) return;
        }
        if (!all.length) break;
      }
      if (final) {
        await dec.flush();
        if (run.cancelled) return;
        this.debug(
          `streaming: decoder flushed: ${run.framesFed} frames in, ${run.rawSeen} samples out ` +
            `(${run.rawSeen - run.framesFed * info.samplesPerFrame} vs frames × spf)`
        );
        run.inputDone = true;
        const t1 = performance.now();
        // Release the held tail, minus the padding (and any decoder tail).
        const last = run.tail.finish(run.endTrim + dec.tailExtra);
        if (last[0]?.length) this.appendOut(run, run.resampler.push(last));
        this.appendOut(run, run.resampler.push(this.emptyPlanes(), true));
        this.stats.mainThreadMs += performance.now() - t1;
        run.outTotal = run.outCut + run.pendingLen;
        this.cutChunks(run);
        return;
      }
    }
  }

  private emptyPlanes(): Float32Array[] {
    return Array.from({ length: this.need().channels }, () => new Float32Array(0));
  }

  private enoughAhead(run: Run): boolean {
    if ((run.decoder?.pending ?? 0) > 200) return true;
    const decodedSec = (run.outCut + run.pendingLen) / this.rate;
    if (run.t0Frame === null || run.pausedAt !== null) return decodedSec >= MIN_DECODED_SEC;
    const ahead = (run.t0Frame + run.outCut + run.pendingLen) / this.rate - this.ctx.currentTime;
    return ahead >= this.aheadSec && decodedSec >= MIN_DECODED_SEC;
  }

  private onPcm(run: Run, pcm: DecodedPcm): void {
    if (run.cancelled) return;
    this.stats.decoderMs = this.decoderMsDone + (run.decoder?.busyMs ?? 0);
    const t0 = performance.now();
    const blockStart = pcm.rawStart;
    const len = pcm.channels[0].length;
    run.rawSeen += len;
    if (run.rawSeen === len) {
      this.debug(
        `streaming: first pcm block rawStart=${blockStart} len=${len} keepFrom=${run.keepFrom}`
      );
    }
    // Start trim here; the end trim is held back until the stream ends.
    const [a, b] = keepSlice(blockStart, len, run.keepFrom, Infinity);
    if (b > a) {
      const kept = run.tail.push(pcm.channels.map((c) => c.subarray(a, b)));
      if (kept[0].length) this.appendOut(run, run.resampler.push(kept));
    }
    this.stats.mainThreadMs += performance.now() - t0;
    this.cutChunks(run);
  }

  private appendOut(run: Run, planes: Float32Array[]): void {
    const n = planes[0]?.length ?? 0;
    if (!n) return;
    run.pending.push(planes);
    run.pendingLen += n;
    this.held(n * planes.length * 4);
  }

  /** Copy the first `n` pending samples into `buffer` and drop them from pending. */
  private takePending(run: Run, buffer: AudioBuffer, n: number): void {
    let at = 0;
    while (at < n) {
      const piece = run.pending[0];
      const len = piece[0].length;
      const take = Math.min(len, n - at);
      for (let c = 0; c < buffer.numberOfChannels; c++) {
        buffer.copyToChannel(
          piece[Math.min(c, piece.length - 1)].subarray(0, take) as Float32Array<ArrayBuffer>,
          c,
          at
        );
      }
      at += take;
      if (take === len) run.pending.shift();
      else run.pending[0] = piece.map((p) => p.subarray(take));
    }
    run.pendingLen -= n;
  }

  private held(delta: number): void {
    this.stats.heldBytes += delta;
    this.stats.maxHeldBytes = Math.max(this.stats.maxHeldBytes, this.stats.heldBytes);
  }

  private cutChunks(run: Run): void {
    for (;;) {
      if (run.cancelled || run.pausedAt !== null) return;
      const ahead =
        run.t0Frame === null ? 0 : (run.t0Frame + run.outCut) / this.rate - this.ctx.currentTime;
      const eof = run.inputDone;
      const n = nextChunkLength(
        run.pendingLen,
        this.rate,
        run.outCut > 0 ? 1 : 0,
        ahead,
        eof,
        this.policy
      );
      if (!n) return;
      const t0 = performance.now();
      const buffer = this.ctx.createBuffer(this.need().channels, n, this.rate);
      this.takePending(run, buffer, n);
      const chunk: Chunk = {
        outPos: run.outCut,
        buffer,
        node: null,
        bytes: n * buffer.numberOfChannels * 4,
      };
      run.outCut += n;
      run.chunks.push(chunk);
      this.stats.chunks++;
      this.stats.producedSec += n / this.rate;
      this.schedule(run, chunk);
      this.stats.mainThreadMs += performance.now() - t0;
      if (run.inputDone && run.pendingLen === 0 && run.outTotal !== null && run.t0Frame !== null) {
        this.onEndKnown(run.t0Frame + run.outTotal);
      }
    }
  }

  private schedule(run: Run, chunk: Chunk, offsetSamples = 0): void {
    const nowFrame = Math.ceil(this.ctx.currentTime * this.rate);
    const lead = Math.round(this.leadSec * this.rate);
    if (run.t0Frame === null) run.t0Frame = nowFrame + lead - chunk.outPos;
    const startFrame = run.t0Frame + chunk.outPos + offsetSamples;
    if (startFrame < nowFrame + Math.round(0.003 * this.rate)) {
      // Missed its slot: shift the run (an audible gap, but no overlap).
      const shift = nowFrame + lead - startFrame;
      run.t0Frame += shift;
      this.stats.underruns++;
      this.debug(`streaming: underrun, shifted ${(shift / this.rate).toFixed(3)} s`);
      // Re-time chunks already scheduled after this one? They're all earlier.
    }
    const node = this.ctx.createBufferSource();
    node.buffer = chunk.buffer;
    node.connect(this.out);
    node.onended = () => {
      if (chunk.node !== node) return;
      chunk.node = null;
      node.disconnect();
      if (run.pausedAt !== null || run.cancelled) return;
      // Played out: let go of it.
      const i = run.chunks.indexOf(chunk);
      if (i >= 0) run.chunks.splice(i, 1);
      this.held(-chunk.bytes);
      run.wake?.();
      if (
        run.inputDone &&
        run.outTotal !== null &&
        chunk.outPos + chunk.buffer.length >= run.outTotal
      ) {
        run.ended = true;
        this.onEnded();
      }
    };
    chunk.node = node;
    this.onChunkScheduled?.(
      run.t0Frame + chunk.outPos + offsetSamples,
      chunk.buffer.length - offsetSamples
    );
    node.start(
      chunkWhen(run.t0Frame, chunk.outPos + offsetSamples, this.rate),
      offsetSamples / this.rate
    );
  }

  // ---- Pause / resume / seek -------------------------------------------------

  pause(): void {
    const r = this.run;
    if (!r || r.pausedAt !== null) return;
    const now = Math.round(this.ctx.currentTime * this.rate);
    r.pausedAt = r.t0Frame === null ? 0 : Math.max(0, now - r.t0Frame);
    for (const c of r.chunks) {
      const n = c.node;
      c.node = null;
      if (n) {
        n.onended = null;
        try {
          n.stop();
        } catch {
          /* not started */
        }
        n.disconnect();
      }
    }
  }

  /** Continue a paused run; its next sample plays at `atFrame` (or as soon as possible). */
  resume(atFrame: number | null = null): void {
    const r = this.run;
    if (!r || r.pausedAt === null) return;
    const p = r.pausedAt;
    const nowFrame =
      Math.ceil(this.ctx.currentTime * this.rate) + Math.round(this.leadSec * this.rate);
    r.t0Frame = (atFrame ?? nowFrame) - p;
    r.pausedAt = null;
    // Chunks entirely before the pause point are done.
    r.chunks = r.chunks.filter((c) => {
      if (c.outPos + c.buffer.length > p) return true;
      this.held(-c.bytes);
      return false;
    });
    for (const c of r.chunks) this.schedule(r, c, Math.max(0, p - c.outPos));
    this.cutChunks(r);
    r.wake?.();
  }

  /** Jump to track time `t`, playing as soon as possible (or staying paused). */
  async seek(t: number): Promise<void> {
    const wasPaused = !!this.run && this.run.pausedAt !== null;
    await this.start(t, null);
    if (wasPaused) this.pause();
  }

  private stopRun(): void {
    const r = this.run;
    if (!r) return;
    r.cancelled = true;
    r.abort.abort();
    r.stream?.cancel();
    this.decoderMsDone += r.decoder?.busyMs ?? 0;
    r.decoder?.close();
    r.wake?.();
    for (const c of r.chunks) {
      if (c.node) {
        c.node.onended = null;
        try {
          c.node.stop();
        } catch {
          /* not started */
        }
        c.node.disconnect();
      }
      this.held(-c.bytes);
    }
    this.held(-r.pendingLen * this.need().channels * 4);
    r.chunks = [];
    this.run = null;
  }

  destroy(): void {
    this.destroyed = true;
    this.indexAbort?.abort();
    this.stopRun();
    this.dropHead();
    this.out.disconnect();
  }
}
