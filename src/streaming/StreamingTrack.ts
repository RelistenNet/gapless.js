// ---------------------------------------------------------------------------
// StreamingTrack — plays one file straight onto the AudioContext clock, with
// no <audio> element and without decoding the whole file first.
//
// The audio comes from a PcmSource (Mp3Decoding: download, decode, gapless
// trim, resample; see pcm.ts). This class knows nothing of the format: it
// cuts the decoded audio into AudioBuffers of ~1 s, each an
// AudioBufferSourceNode started at a whole context frame right where the
// previous one ends.
//
// A "run" is one continuous stretch of playback from a start, seek or resume
// point; its output sample n plays at context frame t0Frame + n. A run starts
// paused ("prepared") and plays once enough audio is decoded. If the audio
// runs out (network slower than playback), the run stalls: it stops at the
// end of what it had, reports it, and resumes once rebufferSec is decoded
// again. Nothing is ever started late against the old timeline.
// ---------------------------------------------------------------------------

import { chunkWhen, nextChunkLength, DEFAULT_CHUNK_POLICY } from './timeline';
import type { ChunkPolicy } from './timeline';
import type { TrackSource } from './source';
import { Mp3Decoding } from './Mp3Decoding';
import type { DecoderChoice } from './Mp3Decoding';
import type { DecoderKind } from './decoders';
import type { PcmRun, PcmSource } from './pcm';
import { atContextTime } from '../utils/contextTime';
import type { CancelContextTime } from '../utils/contextTime';

export type { DecoderChoice } from './Mp3Decoding';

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

class Run {
  cancelled = false;
  /** The decoded audio. Set straight after construction (its hooks need the run). */
  pcm!: PcmRun;
  /**
   * Context time from which the whole file may download (a start scheduled
   * further ahead holds only its preload until then); null once it may.
   */
  fullDownloadAt: number | null = null;
  /** Cancels the callback at fullDownloadAt (see play()). */
  fullDownloadCue: CancelContextTime | null = null;
  /** Context frame where output sample 0 plays; null until it is first started. */
  t0Frame: number | null = null;
  /** Output samples cut into chunks so far. */
  outCut = 0;
  chunks: Chunk[] = [];
  ended = false;
  /** Paused/prepared/stalled: the output position to continue from. */
  pausedAt: number | null = 0;
  stalled = false;
  /** Start as soon as ready: at this context frame (or null: as soon as possible). */
  startAt: number | null | undefined = undefined;
  readyNotified = false;
  settledNotified = false;
}

export class StreamingTrack {
  readonly source: TrackSource;
  private readonly pcm: PcmSource;
  private readonly ctx: AudioContext;
  private readonly out: AudioNode;
  private readonly cb: StreamingCallbacks;
  private readonly aheadSec: number;
  private readonly rebufferSec: number;
  private readonly startSec: number;
  private readonly holdSec: number;
  private readonly policy: ChunkPolicy;
  private readonly leadSec: number;
  private readonly debug: (msg: string) => void;
  private readonly onChunkScheduled: ((startFrame: number, frames: number) => void) | undefined;
  private run: Run | null = null;
  private destroyed = false;
  private readonly playStats = {
    chunks: 0,
    stalls: 0,
    chunkBytes: 0,
    maxHeldBytes: 0,
    mainThreadMs: 0,
    producedSec: 0,
  };

  constructor(o: StreamingTrackOptions) {
    this.source = o.source;
    this.ctx = o.ctx;
    this.out = o.destination;
    this.cb = o.callbacks;
    this.aheadSec = o.aheadSec ?? 20;
    this.rebufferSec = o.rebufferSec ?? 2.5;
    this.startSec = o.startSec ?? 1;
    // What a paused run buffers before it can (re)start: enough for either.
    this.holdSec = Math.max(this.startSec, this.rebufferSec);
    this.policy = o.chunkPolicy ?? DEFAULT_CHUNK_POLICY;
    this.leadSec = o.leadSec ?? 0.03;
    this.debug = o.onDebug ?? (() => {});
    this.onChunkScheduled = o.onChunkScheduled;
    this.pcm = new Mp3Decoding(
      o.source,
      o.ctx.sampleRate,
      o.decoder ?? 'auto',
      o.wasmWorker ?? true,
      this.debug
    );
  }

  private get rate(): number {
    return this.ctx.sampleRate;
  }

  get stats(): StreamingStats {
    const p = this.playStats;
    return {
      decoder: this.pcm.stats.decoder as DecoderKind | null,
      chunks: p.chunks,
      stalls: p.stalls,
      heldBytes: this.heldBytes,
      maxHeldBytes: p.maxHeldBytes,
      mainThreadMs: p.mainThreadMs + this.pcm.stats.mainThreadMs,
      decoderMs: this.pcm.stats.decoderMs,
      producedSec: p.producedSec,
    };
  }

  /** Fetch stats of runs' own Range streams (seeks past the download). */
  get seekFetch(): { bytes: number; requests: number; retries: number } {
    return this.pcm.seekFetch;
  }

  private get heldBytes(): number {
    return this.playStats.chunkBytes + (this.run?.pcm.heldBytes ?? 0);
  }

  /** Track the high-water mark of decoded audio held. */
  private noteHeld(): void {
    this.playStats.maxHeldBytes = Math.max(this.playStats.maxHeldBytes, this.heldBytes);
  }

  // ---- State -----------------------------------------------------------------

  /** File time (s) now, or null with no run. */
  get currentFileTime(): number | null {
    const r = this.run;
    if (!r) return null;
    const start = r.pcm.startFileTime;
    let played: number;
    if (r.pausedAt !== null) played = r.pausedAt;
    else if (r.t0Frame === null) played = 0;
    else played = Math.max(0, Math.round(this.ctx.currentTime * this.rate) - r.t0Frame);
    const total = r.pcm.total;
    if (total !== null) played = Math.min(played, total);
    return start + played / this.rate;
  }

  /** File time up to which the current run has decoded audio, or null without a run. */
  get decodedToFileTime(): number | null {
    const r = this.run;
    if (!r) return null;
    return r.pcm.startFileTime + r.pcm.produced / this.rate;
  }

  /** Whether the reported position is exact (false after a TOC-estimated seek, until corrected). */
  get positionExact(): boolean {
    return this.run?.pcm.exact ?? true;
  }

  /** The file's start and end are trimmed sample-exactly. */
  get gaplessExact(): boolean {
    return this.pcm.gaplessExact;
  }

  /** A run exists and is (or will be, once buffered) playing. */
  get isPlaying(): boolean {
    const r = this.run;
    return !!r && !r.ended && (r.pausedAt === null || r.startAt !== undefined || r.stalled);
  }

  get stalled(): boolean {
    return !!this.run?.stalled;
  }

  /** The run said it could start (onReady). */
  get readyNotified(): boolean {
    return !!this.run?.readyNotified;
  }

  /** The run is past its start-up (onSettled). */
  get settled(): boolean {
    return !!this.run?.settledNotified;
  }

  /** Has a prepared or paused run with enough decoded to start at once. */
  get ready(): boolean {
    const r = this.run;
    return !!r && r.pausedAt !== null && this.isBuffered(r);
  }

  /** The run starts (or continues) at this file time; null without one. */
  get runStartFileTime(): number | null {
    return this.run?.pcm.placedFileTime ?? null;
  }

  /**
   * Context time at which the audio ends, while playing: exact once the frame
   * count gives it (or the input is done), else an estimate.
   */
  get endTime(): number | null {
    const r = this.run;
    if (!r || r.t0Frame === null || r.pausedAt !== null || r.ended) return null;
    const total = r.pcm.estimatedTotal;
    if (total === null) return null;
    return (r.t0Frame + total) / this.rate;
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
    // The old run goes at once: until the new one is in place, nothing
    // should read the old one's position or readiness.
    this.stopRun();
    await this.pcm.open();
    if (this.destroyed) return;
    this.stopRun(); // another prepare() may have started one meanwhile
    const run = new Run();
    this.run = run;
    run.pcm = this.pcm.start(
      fileTime,
      endFileTime,
      { exact: !!opts.exact, preloadSec: this.holdSec },
      {
        onData: () => this.onData(run),
        onEndChanged: () => {
          if (run.cancelled) return;
          this.cutBackTo(run);
          this.cb.onEndChanged();
        },
        onError: (e) => this.fail(run, e),
        hasEnough: () => this.enoughAhead(run),
        beforeRead: () => this.liftDownloadLimitIfDue(run),
        onIdle: () => {
          if (run.pausedAt !== null) this.pcm.idle();
        },
        secondsAhead: () => this.secondsAhead(run),
      }
    );
  }

  /**
   * Play: continue the run. Its next sample plays at context frame `atFrame`,
   * or as soon as possible; if it isn't buffered yet, once it is.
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
      // On the context's clock, not a timer (see atContextTime): a timer
      // that fired a few ms early by it would leave the limit in place. The
      // decoder checks too, but it can be parked waiting on the download,
      // which, limited, never wakes it.
      r.fullDownloadCue = atContextTime(this.ctx, r.fullDownloadAt, () => {
        r.fullDownloadCue = null;
        this.liftDownloadLimit(r);
      });
    } else {
      r.fullDownloadAt = null;
      this.pcm.downloadAll();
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
    this.pcm.downloadAll();
  }

  private clearDownloadCue(r: Run): void {
    r.fullDownloadCue?.();
    r.fullDownloadCue = null;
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
    if (r.pcm.done) return true;
    const from = r.pausedAt ?? 0;
    // A first start needs startSec; after running out, more (rebufferSec), so
    // a link barely keeping up doesn't stall again straight away.
    const need = r.stalled ? this.rebufferSec : this.startSec;
    return (r.pcm.produced - from) / this.rate >= need;
  }

  private resume(r: Run, atFrame: number | null): void {
    const p = r.pausedAt ?? 0;
    const nowFrame =
      Math.ceil(this.ctx.currentTime * this.rate) + Math.round(this.leadSec * this.rate);
    r.t0Frame = (atFrame ?? nowFrame) - p;
    r.pausedAt = null;
    r.chunks = r.chunks.filter((c) => {
      if (c.outPos + c.buffer.length > p) return true;
      this.playStats.chunkBytes -= c.bytes;
      return false;
    });
    for (const c of r.chunks) this.schedule(r, c, Math.max(0, p - c.outPos));
    this.cutChunks(r);
    r.pcm.wake();
    // Chunk ends check it too, but a short run's first chunk may be its last.
    const audibleIn = Math.max(0, (r.t0Frame + p) / this.rate - this.ctx.currentTime);
    setTimeout(() => this.maybeSettled(r), audibleIn * 1000 + 20);
    // Nothing left to play (a start at the very end): no chunk will end to
    // say the track did, so say it now (after this call, not inside it).
    // Settled, not only once the input is done: a clip end a correction
    // moved is known before the decoder gets round to finishing.
    const total = r.pcm.settledTotal;
    if (total !== null && p >= total && !r.ended) {
      r.ended = true;
      queueMicrotask(() => {
        if (!r.cancelled && this.run === r && !this.destroyed) this.cb.onEnded();
      });
    }
  }

  /**
   * The run's end moved earlier than audio already cut into chunks (a clip
   * end, once a TOC-estimated landing is corrected): drop the chunks past it
   * and shorten the one across it, scheduled or not.
   */
  private cutBackTo(r: Run): void {
    // Only a settled end: a whole file's is a frame-count estimate until the
    // input is done (it can run a few samples longer).
    const total = r.pcm.settledTotal;
    if (total === null || r.outCut <= total) return;
    r.chunks = r.chunks.filter((c) => {
      const len = c.buffer.length;
      if (c.outPos + len <= total) return true;
      const node = c.node;
      if (c.outPos >= total) {
        c.node = null;
        if (node) {
          node.onended = null;
          try {
            node.stop();
          } catch {
            /* not started */
          }
          node.disconnect();
        }
        this.playStats.chunkBytes -= c.bytes;
        return false;
      }
      // Across the end: keep its first part. A scheduled node stops at the
      // end, sample-exact; the shorter buffer is what a resume schedules.
      const keep = total - c.outPos;
      const short = this.ctx.createBuffer(c.buffer.numberOfChannels, keep, this.rate);
      for (let ch = 0; ch < c.buffer.numberOfChannels; ch++) {
        short.copyToChannel(c.buffer.getChannelData(ch).subarray(0, keep), ch);
      }
      if (node && r.t0Frame !== null) node.stop(chunkWhen(r.t0Frame, total, this.rate));
      c.buffer = short;
      const bytes = keep * short.numberOfChannels * 4;
      this.playStats.chunkBytes += bytes - c.bytes;
      c.bytes = bytes;
      return true;
    });
    r.outCut = total;
    // Playing with nothing left: the new end is already behind the playhead,
    // and no chunk will end to say so (the one across it, if any, stops at it
    // and reports then). Paused, resume() finds there's nothing to play.
    if (!r.chunks.length && r.pausedAt === null && r.t0Frame !== null && !r.ended) {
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
    r.pcm.cancel();
    this.stopNodes(r);
    for (const c of r.chunks) this.playStats.chunkBytes -= c.bytes;
    r.chunks = [];
    if (r.stalled) this.cb.onStall(false);
    this.run = null;
  }

  private fail(run: Run, e: Error): void {
    if (run.cancelled || this.destroyed) return;
    this.debug(`streaming: run failed: ${e.message}`);
    this.cb.onError(e);
  }

  // ---- Feeding -------------------------------------------------------------------

  /** New decoded audio (or the end of it): cut it, and start or report ready. */
  private onData(run: Run): void {
    if (run.cancelled) return;
    this.noteHeld();
    this.cutChunks(run);
    if (run.pausedAt === null) return;
    const wasReady = this.isBuffered(run);
    if (run.startAt !== undefined || run.stalled) this.maybeStart(run);
    else if (wasReady && !run.readyNotified) {
      run.readyNotified = true;
      this.cb.onReady();
    }
  }

  /** The decoder has decoded enough ahead and should wait. */
  private enoughAhead(run: Run): boolean {
    const decodedSec = (run.pcm.produced - (run.pausedAt ?? 0)) / this.rate;
    if (run.t0Frame === null || run.pausedAt !== null) {
      // Prepared, paused or stalled: buffer what a start needs, a little more.
      return decodedSec >= this.holdSec + 1;
    }
    const ahead = (run.t0Frame + run.pcm.produced) / this.rate - this.ctx.currentTime;
    return ahead >= this.aheadSec;
  }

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
      run.pcm.done ||
      this.secondsAhead(run) >= this.startSec + SETTLED_MARGIN_SEC ||
      played >= SETTLED_PLAYED_SEC;
    if (!settled) return;
    run.settledNotified = true;
    this.cb.onSettled?.();
  }

  /** Seconds of audio decoded beyond the playhead (Infinity while not playing). */
  private secondsAhead(run: Run): number {
    if (run.t0Frame === null || run.pausedAt !== null) return Infinity;
    return (run.t0Frame + run.pcm.produced) / this.rate - this.ctx.currentTime;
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
        run.pcm.available,
        this.rate,
        run.outCut > 0 ? 1 : 0,
        ahead,
        run.pcm.done,
        this.policy
      );
      if (!n) return;
      const t0 = performance.now();
      const planes = run.pcm.take(n);
      const buffer = this.ctx.createBuffer(planes.length, n, this.rate);
      for (let c = 0; c < planes.length; c++) {
        buffer.copyToChannel(planes[c] as Float32Array<ArrayBuffer>, c);
      }
      const chunk: Chunk = {
        outPos: run.outCut,
        buffer,
        node: null,
        bytes: n * buffer.numberOfChannels * 4,
      };
      run.outCut += n;
      run.chunks.push(chunk);
      this.playStats.chunkBytes += chunk.bytes;
      this.playStats.chunks++;
      this.playStats.producedSec += n / this.rate;
      if (run.pausedAt === null) this.schedule(run, chunk);
      this.playStats.mainThreadMs += performance.now() - t0;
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
    this.playStats.chunkBytes -= chunk.bytes;
    run.pcm.wake();
    this.maybeSettled(run);
    const end = chunk.outPos + chunk.buffer.length;
    const total = run.pcm.settledTotal;
    if (total !== null && end >= total) {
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
    this.playStats.stalls++;
    this.debug(`streaming: stalled at ${(at / this.rate).toFixed(2)} s into the run, rebuffering`);
    this.cb.onStall(true);
    this.cb.onEndChanged();
    run.pcm.wake();
  }

  destroy(): void {
    this.destroyed = true;
    this.stopRun();
    this.pcm.destroy();
  }
}
