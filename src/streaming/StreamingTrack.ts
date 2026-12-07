// ---------------------------------------------------------------------------
// StreamingTrack — plays one MP3 straight onto the AudioContext clock, with
// no <audio> element and without decoding the whole file first.
//
//   TrackSource (one sequential download: frame index + compressed cache)
//     → stateful decoder (WebCodecs / mpg123 WASM in a worker)
//     → gapless trim (LAME delay/padding) → resampler (file → context rate)
//     → AudioBuffers of ~1 s, each an AudioBufferSourceNode started at a whole
//       context frame right where the previous one ends.
//
// A "run" is one continuous stretch of playback from a start, seek or resume
// point; its output sample n plays at context frame t0Frame + n. A run starts
// paused ("prepared") and plays once rebufferSec of audio is decoded. If the
// audio runs out (network slower than playback), the run stalls: it stops at
// the end of what it had, reports it, and resumes once rebufferSec is
// decoded again. Nothing is ever started late against the old timeline.
// ---------------------------------------------------------------------------

import { FrameSplitter } from './mp3';
import type { StreamInfo } from './mp3';
import { RangeStream } from './RangeStream';
import type { FetchStats } from './RangeStream';
import { createDecoder, webCodecsSupportsMp3Cached } from './decoders';
import type { DecoderKind, FrameDecoder, DecodedPcm, IndexedFrame } from './decoders';
import { RESAMPLER_HALF, StreamResampler } from './resampler';
import {
  keepSlice,
  TailHoldback,
  estimateLanding,
  chunkWhen,
  nextChunkLength,
  planStart,
  rawAt,
  rawEnd,
  DEFAULT_CHUNK_POLICY,
} from './timeline';
import type { ChunkPolicy } from './timeline';
import { MP3_DECODER_DELAY } from './mp3';
import type { TrackSource } from './source';

export type DecoderChoice = DecoderKind | 'auto';

export interface StreamingCallbacks {
  /** The last sample played. */
  onEnded(): void;
  /** Playback stopped because audio ran out (true), or resumed (false). */
  onStall(stalled: boolean): void;
  /** endFrame moved (a stall, a correction, the true end becoming known). */
  onEndChanged(): void;
  /** A prepared run has enough decoded to start at once. */
  onReady(): void;
  /** Playback can't go on (download failed after retries, decoder died). */
  onError(e: Error): void;
  /**
   * The run is audible and past its start-up: it has startSec + SETTLED_MARGIN_SEC
   * decoded ahead, or has played SETTLED_PLAYED_SEC. Once per run. Until then,
   * other downloads (the next track) would compete with the start.
   */
  onSettled?(): void;
}

export interface StreamingTrackOptions {
  source: TrackSource;
  ctx: AudioContext;
  destination: AudioNode;
  callbacks: StreamingCallbacks;
  decoder?: DecoderChoice;
  /** WASM decoding in a worker (default true). */
  wasmWorker?: boolean;
  /** Seconds of decoded audio to keep scheduled ahead of the playhead. */
  aheadSec?: number;
  /** Seconds decoded before a run first starts (default 1). */
  startSec?: number;
  /** Seconds decoded before playback resumes after running out (default 2.5). */
  rebufferSec?: number;
  chunkPolicy?: ChunkPolicy;
  /** Seconds between scheduling a run's first chunk and it playing. */
  leadSec?: number;
  onDebug?: (msg: string) => void;
  /** Instrumentation: each chunk as it is scheduled (context frame, length in frames). */
  onChunkScheduled?: (startFrame: number, frames: number) => void;
}

export interface StreamingStats {
  decoder: DecoderKind | null;
  chunks: number;
  /** Times the audio ran out and playback waited (each one an audible gap). */
  stalls: number;
  /** Decoded bytes (float32) currently held in AudioBuffers + pending output. */
  heldBytes: number;
  maxHeldBytes: number;
  /** Main-thread ms spent trimming, resampling, building and scheduling buffers. */
  mainThreadMs: number;
  /** Main-thread ms inside the decoder (sync WASM decoding; queueing and copying otherwise). */
  decoderMs: number;
  /** Seconds of audio produced (at context rate). */
  producedSec: number;
}

interface Chunk {
  outPos: number;
  buffer: AudioBuffer;
  node: AudioBufferSourceNode | null;
  bytes: number;
}

const RANGE_SIZES = [64 * 1024, 256 * 1024];
/**
 * A start scheduled further ahead than this (s) downloads only its preload
 * until this long before it. Generous: a hidden tab checks about once a
 * minute.
 */
const FULL_DOWNLOAD_BEFORE_SEC = 60;
/** Decoded ahead beyond startSec (s) for a run to count as past its start-up. */
const SETTLED_MARGIN_SEC = 2;
/** ...or played this long (s), on a link too slow to build that much. */
const SETTLED_PLAYED_SEC = 10;
/** Frames handed to the decoder per batch, between yields. */
const BATCH_FRAMES = 48;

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
  /**
   * Context time from which the whole file may download (a start scheduled
   * further ahead holds only its preload until then); null once it may.
   */
  fullDownloadAt: number | null = null;
  /** A silent node on the AudioContext that ends at fullDownloadAt (see play()). */
  fullDownloadCue: AudioBufferSourceNode | null = null;
  /** Context frame where output sample 0 plays; null until it is first started. */
  t0Frame: number | null = null;
  /** First raw sample played. */
  keepFrom: number;
  /** One past the last raw sample played (a clip end), or Infinity. */
  keepTo: number;
  /** The run's position is exact (frame indices known). */
  exact: boolean;
  /** Reads frames from the source's cache ('cache') or its own Range stream ('stream'). */
  mode: 'cache' | 'stream';
  stream: RangeStream | null = null;
  streamFrom = 0;
  abort = new AbortController();
  /** Next frame index to decode (-1: unknown until an estimated seek lands). */
  nextFrame: number;
  outCut = 0;
  /** Output not yet cut into chunks: pieces of planar PCM, in order. */
  pending: Float32Array[][] = [];
  pendingLen = 0;
  chunks: Chunk[] = [];
  inputDone = false;
  ended = false;
  /** Output samples in total, once known (input done + flushed). */
  outTotal: number | null = null;
  /** Output samples expected, from the frame count (exact runs). */
  expectedOut: number | null = null;
  /**
   * Resampler grid: input is fed from feedFrom (≤ keepFrom, chosen so the
   * output lands on the same context-rate grid as a play from the file's
   * start), the first dropOut outputs are dropped, and at most outLimit are
   * kept (a clip end). Clips of one file then join on whole samples.
   */
  feedFrom = 0;
  dropOut = 0;
  outLimit: number | null = null;
  /** Resampler outputs seen so far (before dropOut/outLimit). */
  resOut = 0;
  resampler: StreamResampler;
  /** Paused/prepared/stalled: the output position to continue from. */
  pausedAt: number | null = 0;
  stalled = false;
  /** Start as soon as ready: at this context frame (or null: as soon as possible). */
  startAt: number | null | undefined = undefined;
  tail: TailHoldback;
  endTrim: number;
  landing: { byte: number; frame: number } | null = null;
  /** Correction (file-rate samples) to reported time, once the index shows where we really landed. */
  timeShift = 0;
  wake: (() => void) | null = null;
  rawSeen = 0;
  readyNotified = false;
  settledNotified = false;

  constructor(
    keepFrom: number,
    keepTo: number,
    exact: boolean,
    firstFrame: number,
    mode: 'cache' | 'stream',
    resampler: StreamResampler,
    endTrim: number
  ) {
    this.keepFrom = keepFrom;
    this.keepTo = keepTo;
    this.exact = exact;
    this.nextFrame = firstFrame;
    this.mode = mode;
    this.resampler = resampler;
    this.endTrim = endTrim;
    // Room for a decoder that flushes its 529-sample priming at the end (WebKit).
    this.tail = new TailHoldback(endTrim + MP3_DECODER_DELAY);
  }
}

export class StreamingTrack {
  readonly source: TrackSource;
  readonly stats: StreamingStats;
  private readonly ctx: AudioContext;
  private readonly out: AudioNode;
  private readonly cb: StreamingCallbacks;
  private readonly decoderChoice: DecoderChoice;
  private readonly wasmWorker: boolean;
  private readonly aheadSec: number;
  private readonly rebufferSec: number;
  private readonly startSec: number;
  private readonly holdSec: number;
  private readonly policy: ChunkPolicy;
  private readonly leadSec: number;
  private readonly debug: (msg: string) => void;
  private readonly onChunkScheduled: ((startFrame: number, frames: number) => void) | undefined;
  private run: Run | null = null;
  private decoder: FrameDecoder | null = null;
  private decoderPromise: Promise<FrameDecoder> | null = null;
  private decoderMsDone = 0;
  private destroyed = false;
  /** Fetch stats of runs' own Range streams (seeks past the download). */
  readonly seekFetch: FetchStats = { bytes: 0, requests: 0, retries: 0 };

  constructor(o: StreamingTrackOptions) {
    this.source = o.source;
    this.ctx = o.ctx;
    this.out = o.destination;
    this.cb = o.callbacks;
    this.decoderChoice = o.decoder ?? 'auto';
    this.wasmWorker = o.wasmWorker ?? true;
    this.aheadSec = o.aheadSec ?? 20;
    this.rebufferSec = o.rebufferSec ?? 2.5;
    this.startSec = o.startSec ?? 1;
    // What a paused run buffers before it can (re)start: enough for either.
    this.holdSec = Math.max(this.startSec, this.rebufferSec);
    this.policy = o.chunkPolicy ?? DEFAULT_CHUNK_POLICY;
    this.leadSec = o.leadSec ?? 0.03;
    this.debug = o.onDebug ?? (() => {});
    this.onChunkScheduled = o.onChunkScheduled;
    this.stats = {
      decoder: null,
      chunks: 0,
      stalls: 0,
      heldBytes: 0,
      maxHeldBytes: 0,
      mainThreadMs: 0,
      decoderMs: 0,
      producedSec: 0,
    };
  }

  private get rate(): number {
    return this.ctx.sampleRate;
  }

  private get info(): StreamInfo {
    const i = this.source.info;
    if (!i) throw new Error('gapless streaming: source not opened');
    return i;
  }

  // ---- State -----------------------------------------------------------------

  /** File time (s) now, or null with no run. */
  get currentFileTime(): number | null {
    const r = this.run;
    const i = this.source.info;
    if (!r || !i) return null;
    this.correctLanding(r);
    const start = (r.keepFrom + r.timeShift - i.startTrim) / i.sampleRate;
    let played: number;
    if (r.pausedAt !== null) played = r.pausedAt;
    else if (r.t0Frame === null) played = 0;
    else played = Math.max(0, Math.round(this.ctx.currentTime * this.rate) - r.t0Frame);
    const total = r.outTotal ?? r.expectedOut;
    if (total !== null) played = Math.min(played, total);
    return start + played / this.rate;
  }

  /** File time up to which the current run has decoded audio, or null without a run. */
  get decodedToFileTime(): number | null {
    const r = this.run;
    const i = this.source.info;
    if (!r || !i) return null;
    const start = (r.keepFrom + r.timeShift - i.startTrim) / i.sampleRate;
    return start + (r.outCut + r.pendingLen) / this.rate;
  }

  /** Whether the reported position is exact (false after a TOC-estimated seek, until corrected). */
  get positionExact(): boolean {
    return this.run?.exact ?? true;
  }

  /** The file has a LAME tag: start and end are trimmed sample-exactly. */
  get gaplessExact(): boolean {
    return this.source.info?.xing?.encoderDelay != null;
  }

  /** A run exists and is (or will be, once buffered) playing. */
  get isPlaying(): boolean {
    const r = this.run;
    return !!r && !r.ended && (r.pausedAt === null || r.startAt !== undefined || r.stalled);
  }

  get stalled(): boolean {
    return !!this.run?.stalled;
  }

  /** Has a prepared or paused run with enough decoded to start at once. */
  get ready(): boolean {
    const r = this.run;
    return !!r && r.pausedAt !== null && this.isBuffered(r);
  }

  /** The run starts (or continues) at this file time; null without one. */
  get runStartFileTime(): number | null {
    const r = this.run;
    const i = this.source.info;
    if (!r || !i) return null;
    return (r.keepFrom - i.startTrim) / i.sampleRate;
  }

  /**
   * Context time at which the audio ends, while playing: exact once the frame
   * count gives it (or the input is done), else an estimate.
   */
  get endTime(): number | null {
    const r = this.run;
    if (!r || r.t0Frame === null || r.pausedAt !== null || r.ended) return null;
    const total = r.outTotal ?? r.expectedOut ?? this.expected(r);
    if (total === null) return null;
    return (r.t0Frame + total) / this.rate;
  }

  /** Resampling ratio L/M (output/input), reduced. */
  private ratio(): { L: number; M: number } {
    const a = this.info.sampleRate;
    const b = this.rate;
    let x = a;
    let y = b;
    while (y) [x, y] = [y, x % y];
    return { L: b / x, M: a / x };
  }

  /** Set the run's resampler grid (see Run.feedFrom) from keepFrom/keepTo. */
  private align(r: Run): void {
    const info = this.info;
    const { L, M } = this.ratio();
    const s = info.startTrim;
    // Feed from a grid point (whole multiples of M input samples from the
    // file's first kept sample, so outputs land where a play from the start
    // puts them) at least the resampler's half-kernel before keepFrom: the
    // first kept output then has real history, as it had when the previous
    // clip played up to here, instead of the resampler's zero pre-roll.
    // (At the file's start there is no earlier audio: s itself.)
    const history = L === M ? 0 : RESAMPLER_HALF;
    r.feedFrom = s + Math.max(0, Math.floor((r.keepFrom - history - s) / M)) * M;
    r.dropOut = Math.ceil(((r.keepFrom - r.feedFrom) * L) / M);
    const clip = isFinite(r.keepTo) && r.keepTo + r.timeShift < rawEnd(info);
    r.outLimit = clip ? Math.ceil(((r.keepTo - r.feedFrom) * L) / M) - r.dropOut : null;
  }

  /** Output samples the run will produce, from the frame count (null if unknown). */
  private expected(r: Run): number | null {
    const info = this.source.info;
    if (!info) return null;
    if (r.outLimit !== null) return r.outLimit;
    const end = rawEnd(info) - r.timeShift;
    if (!isFinite(end)) return null;
    const { L, M } = this.ratio();
    return Math.max(0, Math.ceil(((end - r.feedFrom) * L) / M) - r.dropOut);
  }

  // ---- Runs --------------------------------------------------------------------

  /**
   * Start a run at `fileTime`, stopping before `endFileTime` (a clip end, or
   * null for the file end), paused until play(). Begins downloading and
   * decoding; onReady fires once it could start at once.
   */
  async prepare(
    fileTime: number,
    endFileTime: number | null,
    opts: { exact?: boolean } = {}
  ): Promise<void> {
    const info = await this.source.open();
    if (this.destroyed) return;
    this.stopRun();
    // exact: wait for the download rather than estimate from the TOC (a
    // preloading track: it has time, and its join must be exact).
    const plan = planStart(info, fileTime, {
      count: this.source.index.count,
      downloadedTo: this.source.downloadedTo,
      complete: this.source.complete || !!opts.exact,
    });
    const keepTo = endFileTime === null ? Infinity : rawAt(info, endFileTime);
    const resampler = new StreamResampler(info.sampleRate, this.rate, info.channels);
    const run =
      plan.mode === 'cache'
        ? new Run(plan.keepFrom, keepTo, true, plan.frame, 'cache', resampler, info.endTrim)
        : new Run(plan.keepFrom, keepTo, false, -1, 'stream', resampler, info.endTrim);
    if (plan.mode === 'estimate') run.streamFrom = plan.byte;
    this.align(run);
    run.expectedOut = run.exact ? this.expected(run) : null;
    this.run = run;
    // A track that is only preloading downloads just its start for now.
    const spf = info.samplesPerFrame;
    const need = Math.ceil(((this.holdSec + 3) * info.sampleRate) / spf);
    this.source.allowUpTo(
      plan.mode === 'cache' ? plan.frame + need : this.source.index.count,
      this
    );
    void this.pump(run).catch((e: unknown) => this.fail(run, e));
  }

  /**
   * Play: continue the run (preparing one at `fileTime` first if there is
   * none). Its next sample plays at context frame `atFrame`, or as soon as
   * possible; if it isn't buffered yet, once it is.
   */
  play(atFrame: number | null = null): void {
    const r = this.run;
    if (!r) return;
    // A start scheduled minutes ahead (the queue schedules the next track as
    // soon as the current one's end is known) keeps to its preload until
    // shortly before it: downloading it all now would take half the link
    // from the track that is playing.
    const startsIn = atFrame === null ? 0 : atFrame / this.rate - this.ctx.currentTime;
    this.clearDownloadCue(r);
    if (startsIn > FULL_DOWNLOAD_BEFORE_SEC) {
      r.fullDownloadAt = this.ctx.currentTime + startsIn - FULL_DOWNLOAD_BEFORE_SEC;
      // The AudioContext says when that time comes: a silent sample played
      // then, whose end lifts the limit. Not a timer: the wall clock drifts
      // from the context's, and a timer that fires a few ms early by the
      // context's clock would leave the limit in place. The pump checks too,
      // but it can be parked waiting on the source, which, limited, never
      // wakes it.
      const cue = this.ctx.createBufferSource();
      cue.buffer = this.ctx.createBuffer(1, 1, this.rate);
      cue.connect(this.out);
      cue.onended = () => {
        if (r.fullDownloadCue !== cue) return;
        r.fullDownloadCue = null;
        cue.disconnect();
        this.liftDownloadLimit(r);
      };
      r.fullDownloadCue = cue;
      cue.start(r.fullDownloadAt);
    } else {
      r.fullDownloadAt = null;
      this.source.allowUpTo(Infinity, this);
    }
    if (r.pausedAt === null) return;
    r.startAt = atFrame;
    this.maybeStart(r);
  }

  /** A scheduled start is near (see play()): let the whole file download now. */
  private liftDownloadLimitIfDue(r: Run): void {
    if (r.fullDownloadAt === null || this.ctx.currentTime < r.fullDownloadAt) return;
    this.liftDownloadLimit(r);
  }

  /** Let the whole file download now (a no-op once it may). */
  private liftDownloadLimit(r: Run): void {
    if (r.cancelled || r.fullDownloadAt === null) return;
    this.clearDownloadCue(r);
    r.fullDownloadAt = null;
    this.debug(`streaming: start is near: downloading the rest`);
    this.source.allowUpTo(Infinity, this);
  }

  private clearDownloadCue(r: Run): void {
    const cue = r.fullDownloadCue;
    if (!cue) return;
    r.fullDownloadCue = null;
    cue.onended = null;
    try {
      cue.stop();
    } catch {
      /* not started */
    }
    cue.disconnect();
  }

  /** Play from the start of a prepared run when it is ready, or now if it already is. */
  private maybeStart(r: Run): void {
    if (r.cancelled || r.pausedAt === null || r.startAt === undefined) return;
    if (!this.isBuffered(r)) return;
    let at = r.startAt;
    const soonest =
      Math.ceil(this.ctx.currentTime * this.rate) + Math.round(this.leadSec * this.rate);
    if (at !== null && at < soonest) {
      this.debug(`streaming: start ${((soonest - at) / this.rate).toFixed(3)} s late`);
      at = null;
    }
    r.startAt = undefined;
    const wasStalled = r.stalled;
    r.stalled = false;
    this.resume(r, at);
    if (wasStalled) this.cb.onStall(false);
    if (at === null || wasStalled) this.cb.onEndChanged();
    // A start asked for before the run had buffered (the usual first play,
    // a seek while playing) starts here, not from the prepared state that
    // reports readiness: report it now, or the track never says LOADED.
    if (!r.readyNotified) {
      r.readyNotified = true;
      this.cb.onReady();
    }
  }

  pause(): void {
    const r = this.run;
    if (!r) return;
    r.startAt = undefined;
    if (r.stalled) {
      r.stalled = false;
      this.cb.onStall(false);
    }
    if (r.pausedAt !== null) return;
    const now = Math.round(this.ctx.currentTime * this.rate);
    r.pausedAt = r.t0Frame === null ? 0 : Math.max(0, now - r.t0Frame);
    this.stopNodes(r);
  }

  /** Stop the run (unscheduling everything) and let it go. */
  stop(): void {
    this.stopRun();
  }

  private isBuffered(r: Run): boolean {
    if (r.inputDone) return true;
    const from = r.pausedAt ?? 0;
    // A first start needs startSec; after running out, more (rebufferSec), so
    // a link barely keeping up doesn't stall again straight away.
    const need = r.stalled ? this.rebufferSec : this.startSec;
    return (r.outCut + r.pendingLen - from) / this.rate >= need;
  }

  private resume(r: Run, atFrame: number | null): void {
    const p = r.pausedAt ?? 0;
    const nowFrame =
      Math.ceil(this.ctx.currentTime * this.rate) + Math.round(this.leadSec * this.rate);
    r.t0Frame = (atFrame ?? nowFrame) - p;
    r.pausedAt = null;
    r.chunks = r.chunks.filter((c) => {
      if (c.outPos + c.buffer.length > p) return true;
      this.held(-c.bytes);
      return false;
    });
    for (const c of r.chunks) this.schedule(r, c, Math.max(0, p - c.outPos));
    this.cutChunks(r);
    r.wake?.();
    // Chunk ends check it too, but a short run's first chunk may be its last.
    const audibleIn = Math.max(0, (r.t0Frame + p) / this.rate - this.ctx.currentTime);
    setTimeout(() => this.maybeSettled(r), audibleIn * 1000 + 20);
    // Nothing left to play (a start at the very end): no chunk will end to
    // say the track did, so say it now (after this call, not inside it).
    if (r.inputDone && r.outTotal !== null && p >= r.outTotal && !r.ended) {
      r.ended = true;
      queueMicrotask(() => {
        if (!r.cancelled && this.run === r && !this.destroyed) this.cb.onEnded();
      });
    }
  }

  private stopNodes(r: Run): void {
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

  private stopRun(): void {
    const r = this.run;
    if (!r) return;
    r.cancelled = true;
    this.clearDownloadCue(r);
    r.abort.abort();
    r.stream?.cancel();
    r.wake?.();
    this.stopNodes(r);
    for (const c of r.chunks) this.held(-c.bytes);
    this.held(-r.pendingLen * (this.source.info?.channels ?? 2) * 4);
    r.chunks = [];
    r.pending = [];
    r.pendingLen = 0;
    if (r.stalled) this.cb.onStall(false);
    this.run = null;
  }

  private fail(run: Run, e: unknown): void {
    if (run.cancelled || this.destroyed) return;
    const err = e instanceof Error ? e : new Error(String(e));
    this.debug(`streaming: run failed: ${err.message}`);
    this.cb.onError(err);
  }

  // ---- Decoding pipeline -----------------------------------------------------

  private async getDecoder(): Promise<FrameDecoder> {
    if (this.decoder) {
      await this.decoder.reset();
      return this.decoder;
    }
    this.decoderPromise ??= (async () => {
      const info = this.info;
      let kind: DecoderKind = 'wasm';
      if (this.decoderChoice === 'webcodecs') kind = 'webcodecs';
      else if (
        this.decoderChoice === 'auto' &&
        (await webCodecsSupportsMp3Cached(info.sampleRate, info.channels))
      )
        kind = 'webcodecs';
      this.stats.decoder = kind;
      const d = await createDecoder(kind, info.sampleRate, info.channels, info.samplesPerFrame, {
        worker: this.wasmWorker,
      });
      // Destroyed (unloaded, skipped) while it was starting: nothing else will
      // close it, and its worker and WASM memory would stay alive.
      if (this.destroyed) {
        d.close();
        return d;
      }
      this.decoder = d;
      return d;
    })();
    return this.decoderPromise;
  }

  private async pump(run: Run): Promise<void> {
    const info = this.info;
    const dec = await this.getDecoder();
    if (run.cancelled) return;
    dec.onOutput = (pcm) => this.onPcm(run, pcm);
    dec.onError = (e) => this.fail(run, e);
    const spf = info.samplesPerFrame;
    // A clip that ends inside the file: decode just past its end, then stop.
    // (keepTo can move: correctLanding re-aims it.)
    const clipInside = () => run.keepTo + run.timeShift < rawEnd(info);
    const lastFrameOf = () => (clipInside() ? Math.ceil(run.keepTo / spf) + 1 : Infinity);
    let splitter: FrameSplitter | null = null;
    let lastYield = performance.now();
    let eof = false;
    for (;;) {
      if (run.cancelled) return;
      // First, before anything can wait on the source: a wake-up that comes
      // late (a hidden tab) may skip the wait below altogether.
      this.liftDownloadLimitIfDue(run);
      while (!run.cancelled && this.enoughAhead(run, dec)) {
        this.liftDownloadLimitIfDue(run);
        // Paused with enough buffered: stop holding the shared cache back
        // for a reader that plays (another clip of this file).
        if (run.pausedAt !== null) this.source.idle(this);
        await new Promise<void>((resolve) => {
          run.wake = resolve;
          setTimeout(resolve, 1000);
        });
        run.wake = null;
      }
      if (run.cancelled) return;
      if (run.landing) this.correctLanding(run);
      const lastFrame = lastFrameOf();
      eof = false;
      const frames: IndexedFrame[] = [];
      if (run.mode === 'cache') {
        const i = run.nextFrame;
        if (i > lastFrame) {
          eof = true;
        } else {
          // Say where this reads from before waiting: the source evicts only
          // frames behind its readers, so a start past a full cache (a clip
          // deep into a long file) would otherwise wait for room forever.
          this.source.setReadFrame(i, this);
          await this.source.waitFor(i);
          if (run.cancelled) return;
          const idx = this.source.index;
          if (i >= idx.count) {
            if (this.source.error) throw this.source.error;
            if (this.source.complete) eof = true;
          } else {
            const end = Math.min(idx.count, i + BATCH_FRAMES, lastFrame + 1);
            for (let k = i; k < end; k++) {
              const data = this.source.frame(k);
              if (!data) {
                // Evicted from the cache: fetch from its exact offset ourselves.
                run.mode = 'stream';
                run.streamFrom = idx.at(k);
                break;
              }
              frames.push({ offset: idx.at(k), data, index: k });
            }
            run.nextFrame += frames.length;
            this.source.setReadFrame(run.nextFrame, this);
          }
        }
      } else {
        if (!run.stream) {
          run.stream = new RangeStream(
            this.source.url,
            run.streamFrom,
            run.abort.signal,
            this.seekFetch,
            RANGE_SIZES
          );
          splitter = new FrameSplitter(run.streamFrom, info.header, run.exact);
        }
        const bytes = await run.stream.read();
        if (run.cancelled) return;
        const t0 = performance.now();
        const split: FrameSplitter =
          splitter ?? new FrameSplitter(run.streamFrom, info.header, run.exact);
        splitter = split;
        for (const f of split.push(bytes ?? new Uint8Array(0), bytes === null)) {
          if (!run.exact && run.nextFrame < 0) {
            const est = estimateLanding(info, f.offset);
            run.nextFrame = est.frame;
            run.keepFrom = est.keepFrom;
            this.align(run);
            run.landing = { byte: f.offset, frame: est.frame };
            this.debug(`streaming: estimated landing frame ${est.frame} at byte ${f.offset}`);
          }
          if (run.nextFrame > lastFrame) break;
          frames.push({ ...f, index: run.nextFrame++ });
        }
        this.stats.mainThreadMs += performance.now() - t0;
        if (bytes === null || run.nextFrame > lastFrame) eof = true;
      }
      if (frames.length) dec.decode(frames);
      if (performance.now() - lastYield > 8) {
        await yieldTask();
        lastYield = performance.now();
        if (run.cancelled) return;
      }
      if (eof && run.landing && clipInside()) {
        // A clip end reached in estimated frame numbers: before ending, wait
        // (while there is audio in hand) for the download to show where we
        // really are; the end may move and need more frames.
        while (run.landing && !run.cancelled && this.secondsAhead(run) > 2 && !this.source.error) {
          await new Promise((r) => setTimeout(r, 250));
          this.correctLanding(run);
        }
        if (run.cancelled) return;
        if (!run.landing && run.nextFrame <= lastFrameOf()) continue;
      }
      if (eof) {
        await dec.flush();
        if (run.cancelled) return;
        this.finishInput(run, dec, clipInside());
        return;
      }
    }
  }

  private finishInput(run: Run, dec: FrameDecoder, clipInside: boolean): void {
    const t0 = performance.now();
    run.inputDone = true;
    // At a clip end keepSlice already cut; at the file end drop the padding
    // (and whatever the decoder adds past the end).
    const last = run.tail.finish(clipInside ? 0 : run.endTrim + dec.tailExtra);
    if (last[0]?.length) this.emitOut(run, run.resampler.push(last));
    this.emitOut(run, run.resampler.push(this.emptyPlanes(), true));
    this.stats.mainThreadMs += performance.now() - t0;
    run.outTotal = run.outCut + run.pendingLen;
    if (run.expectedOut !== null && run.expectedOut !== run.outTotal) {
      this.debug(`streaming: ${run.outTotal - run.expectedOut} samples more than expected`);
    }
    if (run.expectedOut !== run.outTotal) this.cb.onEndChanged();
    this.cutChunks(run);
    if (run.pausedAt !== null) {
      if (run.startAt !== undefined || run.stalled) this.maybeStart(run);
      else if (!run.readyNotified) {
        run.readyNotified = true;
        this.cb.onReady();
      }
    }
  }

  private emptyPlanes(): Float32Array[] {
    return Array.from({ length: this.info.channels }, () => new Float32Array(0));
  }

  private enoughAhead(run: Run, dec: FrameDecoder): boolean {
    if (dec.pending > 200) return true;
    const decodedSec = (run.outCut + run.pendingLen - (run.pausedAt ?? 0)) / this.rate;
    if (run.t0Frame === null || run.pausedAt !== null) {
      // Prepared, paused or stalled: buffer what a start needs, a little more.
      return decodedSec >= this.holdSec + 1;
    }
    const ahead = (run.t0Frame + run.outCut + run.pendingLen) / this.rate - this.ctx.currentTime;
    return ahead >= this.aheadSec;
  }

  /** Seconds of audio decoded beyond the playhead (Infinity while not started). */
  /** See StreamingCallbacks.onSettled. Checked as chunks end (which background tabs still get). */
  private maybeSettled(run: Run): void {
    if (run.settledNotified || run.cancelled || run.t0Frame === null || run.pausedAt !== null) {
      return;
    }
    const played = this.ctx.currentTime - run.t0Frame / this.rate;
    if (played < 0) return; // scheduled, not audible yet
    // A run with all its audio decoded (a short clip, a seek near the end)
    // can't get that far ahead or play that long, and needs nothing more.
    const settled =
      run.inputDone ||
      this.secondsAhead(run) >= this.startSec + SETTLED_MARGIN_SEC ||
      played >= SETTLED_PLAYED_SEC;
    if (!settled) return;
    run.settledNotified = true;
    this.cb.onSettled?.();
  }

  private secondsAhead(run: Run): number {
    if (run.t0Frame === null || run.pausedAt !== null) return Infinity;
    return (run.t0Frame + run.outCut + run.pendingLen) / this.rate - this.ctx.currentTime;
  }

  private onPcm(run: Run, pcm: DecodedPcm): void {
    if (run.cancelled) return;
    this.stats.decoderMs = this.decoderMsDone + (this.decoder?.busyMs ?? 0);
    const t0 = performance.now();
    const len = pcm.channels[0].length;
    run.rawSeen += len;
    // Feed from the grid-aligned feedFrom, and a little past a clip end so
    // the resampler's last outputs see real input (emitOut cuts at the end).
    // Only a clip ending inside the file: one that reaches its end is
    // trimmed once, by finishInput, from the real end (cutting here too
    // would take the end padding off twice, and real audio with it).
    const clipInside = run.keepTo + run.timeShift < rawEnd(this.info);
    const [a, b] = keepSlice(
      pcm.rawStart,
      len,
      run.feedFrom,
      clipInside ? run.keepTo + 64 : Infinity
    );
    if (b > a) {
      const kept = run.tail.push(pcm.channels.map((c) => c.subarray(a, b)));
      if (kept[0].length) this.emitOut(run, run.resampler.push(kept));
    }
    this.stats.mainThreadMs += performance.now() - t0;
    this.cutChunks(run);
    if (run.pausedAt !== null) {
      const wasReady = this.isBuffered(run);
      if (run.startAt !== undefined || run.stalled) this.maybeStart(run);
      else if (wasReady && !run.readyNotified) {
        run.readyNotified = true;
        this.cb.onReady();
      }
    }
  }

  /** Resampler output → pending, minus the dropOut lead-in and past outLimit. */
  private emitOut(run: Run, planes: Float32Array[]): void {
    const n = planes[0]?.length ?? 0;
    const pos = run.resOut;
    run.resOut += n;
    const a = Math.min(n, Math.max(0, run.dropOut - pos));
    const b =
      run.outLimit === null ? n : Math.max(a, Math.min(n, run.dropOut + run.outLimit - pos));
    if (b > a)
      this.appendOut(run, a === 0 && b === n ? planes : planes.map((p) => p.subarray(a, b)));
  }

  private appendOut(run: Run, planes: Float32Array[]): void {
    const n = planes[0]?.length ?? 0;
    if (!n) return;
    run.pending.push(planes);
    run.pendingLen += n;
    this.held(n * planes.length * 4);
  }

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
      // Prepared or paused runs cut too (into unscheduled chunks), so resuming is instant.
      if (run.cancelled) return;
      const ahead =
        run.t0Frame === null || run.pausedAt !== null
          ? Infinity
          : (run.t0Frame + run.outCut) / this.rate - this.ctx.currentTime;
      const n = nextChunkLength(
        run.pendingLen,
        this.rate,
        run.outCut > 0 ? 1 : 0,
        ahead,
        run.inputDone,
        this.policy
      );
      if (!n) return;
      const t0 = performance.now();
      const buffer = this.ctx.createBuffer(this.info.channels, n, this.rate);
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
      if (run.pausedAt === null) this.schedule(run, chunk);
      this.stats.mainThreadMs += performance.now() - t0;
      if (run.cancelled || run.pausedAt !== null) continue;
    }
  }

  private schedule(run: Run, chunk: Chunk, offsetSamples = 0): void {
    if (run.t0Frame === null) return;
    const nowFrame = Math.ceil(this.ctx.currentTime * this.rate);
    const startFrame = run.t0Frame + chunk.outPos + offsetSamples;
    if (startFrame < nowFrame + Math.round(0.003 * this.rate)) {
      // Too late to join on: the audio ran out. Stall here (an honest gap,
      // reported) rather than shifting the timeline under the queue.
      this.stall(run, chunk.outPos + offsetSamples);
      return;
    }
    const node = this.ctx.createBufferSource();
    node.buffer = chunk.buffer;
    node.connect(this.out);
    node.onended = () => this.chunkEnded(run, chunk, node);
    chunk.node = node;
    this.onChunkScheduled?.(startFrame, chunk.buffer.length - offsetSamples);
    node.start(
      chunkWhen(run.t0Frame, chunk.outPos + offsetSamples, this.rate),
      offsetSamples / this.rate
    );
  }

  private chunkEnded(run: Run, chunk: Chunk, node: AudioBufferSourceNode): void {
    if (chunk.node !== node) return;
    chunk.node = null;
    node.disconnect();
    if (run.pausedAt !== null || run.cancelled) return;
    const i = run.chunks.indexOf(chunk);
    if (i >= 0) run.chunks.splice(i, 1);
    this.held(-chunk.bytes);
    run.wake?.();
    this.maybeSettled(run);
    const end = chunk.outPos + chunk.buffer.length;
    if (run.inputDone && run.outTotal !== null && end >= run.outTotal) {
      run.ended = true;
      this.cb.onEnded();
      return;
    }
    // Nothing scheduled after this one: the audio has run out.
    if (end >= run.outCut) this.stall(run, end);
  }

  private stall(run: Run, at: number): void {
    if (run.stalled || run.pausedAt !== null) return;
    run.stalled = true;
    run.pausedAt = at;
    run.startAt = null;
    this.stopNodes(run);
    // Out of audio: it needs the rest now, whatever its download limit said.
    this.liftDownloadLimit(run);
    this.stats.stalls++;
    this.debug(`streaming: stalled at ${(at / this.rate).toFixed(2)} s into the run, rebuffering`);
    this.cb.onStall(true);
    this.cb.onEndChanged();
    run.wake?.();
  }

  /**
   * After an estimated seek: once the index reaches the byte we landed on, we
   * know which frame it really was. Correct the reported time (the audio is
   * unaffected) and the end time with it.
   */
  private correctLanding(r: Run): void {
    if (!r.landing || this.source.index.nextOffset <= r.landing.byte) return;
    const idx = this.source.index.find(r.landing.byte);
    const landing = r.landing;
    r.landing = null;
    if (idx < 0) return;
    const info = this.info;
    r.timeShift = (idx - landing.frame) * info.samplesPerFrame;
    r.exact = true;
    // A clip end was taken in the estimated frame numbering: move it to where
    // that time really is, so the clip (and the join after it) ends exactly.
    if (isFinite(r.keepTo) && !r.inputDone) r.keepTo -= r.timeShift;
    this.align(r);
    r.expectedOut = this.expected(r);
    this.debug(`streaming: landing corrected by ${(r.timeShift / info.sampleRate).toFixed(3)} s`);
    queueMicrotask(() => this.cb.onEndChanged());
  }

  destroy(): void {
    this.destroyed = true;
    this.stopRun();
    this.source.release(this);
    if (this.decoder) this.decoderMsDone += this.decoder.busyMs;
    this.decoder?.close();
    this.decoder = null;
  }
}
