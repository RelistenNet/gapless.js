// ---------------------------------------------------------------------------
// Mp3Decoding — one MP3 file as decoded audio at the AudioContext's rate
// (a PcmSource; see pcm.ts).
//
//   TrackSource (one sequential download: frame index + compressed cache)
//     → stateful decoder (WebCodecs / mpg123 WASM in a worker)
//     → gapless trim (LAME delay/padding) → resampler (file → context rate)
//     → PCM, taken by the player as it schedules it.
//
// A run reads frames from the shared download ('cache'), or, for a seek past
// it, from its own Range stream ('stream'), landing on a TOC estimate that is
// corrected once the download reaches that byte.
// ---------------------------------------------------------------------------

import { FrameSplitter, MP3_DECODER_DELAY } from './mp3';
import type { StreamInfo } from './mp3';
import { RangeStream } from './RangeStream';
import type { FetchStats } from './RangeStream';
import { createDecoder, webCodecsSupportsMp3Cached } from './decoders';
import type { DecoderKind, FrameDecoder, DecodedPcm, IndexedFrame } from './decoders';
import { RESAMPLER_HALF, StreamResampler } from './resampler';
import { keepSlice, TailHoldback, estimateLanding, planStart, rawAt, rawEnd } from './timeline';
import type { TrackSource } from './source';
import type { PcmRun, PcmRunHooks, PcmSource, PcmStats } from './pcm';

export type DecoderChoice = DecoderKind | 'auto';

const RANGE_SIZES = [64 * 1024, 256 * 1024];
/** Frames handed to the decoder per batch, between yields. */
const BATCH_FRAMES = 48;
/** Frames queued in the decoder beyond which the pump waits. */
const MAX_DECODER_PENDING = 200;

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

class Mp3Run implements PcmRun {
  cancelled = false;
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
  /** Output not yet taken: pieces of planar PCM, in order. */
  pending: Float32Array[][] = [];
  pendingLen = 0;
  /** Output samples taken by the player. */
  taken = 0;
  inputDone = false;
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
  tail: TailHoldback;
  endTrim: number;
  landing: { byte: number; frame: number } | null = null;
  /** Correction (file-rate samples) to reported time, once the index shows where we really landed. */
  timeShift = 0;
  wakeFn: (() => void) | null = null;

  constructor(
    private readonly owner: Mp3Decoding,
    readonly hooks: PcmRunHooks,
    readonly channels: number,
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

  get startFileTime(): number {
    this.owner.correctLanding(this);
    const i = this.owner.info;
    return (this.keepFrom + this.timeShift - i.startTrim) / i.sampleRate;
  }

  get placedFileTime(): number {
    const i = this.owner.info;
    return (this.keepFrom - i.startTrim) / i.sampleRate;
  }

  get produced(): number {
    return this.taken + this.pendingLen;
  }

  get available(): number {
    // Up to the clip end: past it is held while the landing is an estimate
    // (the end may move either way once it's corrected), and trimmed then.
    if (this.outLimit === null) return this.pendingLen;
    return Math.max(0, Math.min(this.pendingLen, this.outLimit - this.taken));
  }

  /** Drop output past `total` samples that hasn't been taken (what has, has played). */
  trimTo(total: number): void {
    let excess = Math.min(this.produced - total, this.pendingLen);
    while (excess > 0) {
      const piece = this.pending[this.pending.length - 1];
      const len = piece[0].length;
      if (len <= excess) {
        this.pending.pop();
        this.pendingLen -= len;
        excess -= len;
      } else {
        this.pending[this.pending.length - 1] = piece.map((p) => p.subarray(0, len - excess));
        this.pendingLen -= excess;
        excess = 0;
      }
    }
  }

  get done(): boolean {
    return this.inputDone;
  }

  get total(): number | null {
    return this.outTotal ?? this.expectedOut;
  }

  get settledTotal(): number | null {
    if (this.outTotal !== null) return this.outTotal;
    return this.outLimit !== null && !this.landing ? this.outLimit : null;
  }

  get estimatedTotal(): number | null {
    return this.outTotal ?? this.expectedOut ?? this.owner.expected(this);
  }

  get heldBytes(): number {
    return this.pendingLen * this.channels * 4;
  }

  take(n: number): Float32Array[] {
    const out = Array.from({ length: this.channels }, () => new Float32Array(n));
    let at = 0;
    while (at < n) {
      const piece = this.pending[0];
      const len = piece[0].length;
      const take = Math.min(len, n - at);
      for (let c = 0; c < this.channels; c++) {
        out[c].set(piece[Math.min(c, piece.length - 1)].subarray(0, take), at);
      }
      at += take;
      if (take === len) this.pending.shift();
      else this.pending[0] = piece.map((p) => p.subarray(take));
    }
    this.pendingLen -= n;
    this.taken += n;
    return out;
  }

  wake(): void {
    this.wakeFn?.();
  }

  cancel(): void {
    this.cancelled = true;
    this.abort.abort();
    this.stream?.cancel();
    this.wakeFn?.();
    this.pending = [];
    this.pendingLen = 0;
  }
}

/**
 * The source's frame number for a run's next frame: the run numbers frames
 * from its estimated landing, off by the correction found once the download
 * reaches it (timeShift, whole frames).
 */
function sourceFrame(run: Mp3Run, samplesPerFrame: number): number {
  return run.nextFrame + run.timeShift / samplesPerFrame;
}

export class Mp3Decoding implements PcmSource {
  readonly stats: PcmStats = { decoder: null, mainThreadMs: 0, decoderMs: 0 };
  /** Fetch stats of runs' own Range streams (seeks past the download). */
  readonly seekFetch: FetchStats = { bytes: 0, requests: 0, retries: 0 };
  private decoder: FrameDecoder | null = null;
  private decoderPromise: Promise<FrameDecoder> | null = null;
  private decoderMsDone = 0;
  private destroyed = false;

  constructor(
    readonly source: TrackSource,
    /** Output (AudioContext) sample rate. */
    private readonly rate: number,
    private readonly decoderChoice: DecoderChoice = 'auto',
    private readonly wasmWorker = true,
    private readonly debug: (msg: string) => void = () => {}
  ) {}

  /** @internal */
  get info(): StreamInfo {
    const i = this.source.info;
    if (!i) throw new Error('gapless streaming: source not opened');
    return i;
  }

  get gaplessExact(): boolean {
    return this.source.info?.xing?.encoderDelay != null;
  }

  async open(): Promise<void> {
    await this.source.open();
  }

  start(
    fileTime: number,
    endFileTime: number | null,
    opts: { exact: boolean; preloadSec: number },
    hooks: PcmRunHooks
  ): PcmRun {
    const info = this.info;
    // exact: wait for the download rather than estimate from the TOC (a
    // preloading track: it has time, and its join must be exact).
    const plan = planStart(info, fileTime, {
      count: this.source.index.count,
      downloadedTo: this.source.downloadedTo,
      complete: this.source.complete || opts.exact,
    });
    const keepTo = endFileTime === null ? Infinity : rawAt(info, endFileTime);
    const resampler = new StreamResampler(info.sampleRate, this.rate, info.channels);
    const cache = plan.mode === 'cache';
    const run = new Mp3Run(
      this,
      hooks,
      info.channels,
      plan.keepFrom,
      keepTo,
      cache,
      cache ? plan.frame : -1,
      cache ? 'cache' : 'stream',
      resampler,
      info.endTrim
    );
    if (plan.mode === 'estimate') run.streamFrom = plan.byte;
    this.align(run);
    run.expectedOut = run.exact ? this.expected(run) : null;
    // Only the start downloads for now (a preloading track); play lifts it.
    const need = Math.ceil(((opts.preloadSec + 3) * info.sampleRate) / info.samplesPerFrame);
    this.source.allowUpTo(cache ? plan.frame + need : this.source.index.count, this);
    void this.pump(run).catch((e: unknown) => this.fail(run, e));
    return run;
  }

  downloadAll(): void {
    this.source.allowUpTo(Infinity, this);
  }

  idle(): void {
    this.source.idle(this);
  }

  destroy(): void {
    this.destroyed = true;
    this.source.release(this);
    if (this.decoder) this.decoderMsDone += this.decoder.busyMs;
    this.decoder?.close();
    this.decoder = null;
  }

  // ---- Grid --------------------------------------------------------------------

  /** Resampling ratio L/M (output/input), reduced. */
  private ratio(): { L: number; M: number } {
    const a = this.info.sampleRate;
    const b = this.rate;
    let x = a;
    let y = b;
    while (y) [x, y] = [y, x % y];
    return { L: b / x, M: a / x };
  }

  /** Set the run's resampler grid (see Mp3Run.feedFrom) from keepFrom/keepTo. */
  private align(r: Mp3Run): void {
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

  /** Output samples the run will produce, from the frame count (null if unknown). @internal */
  expected(r: Mp3Run): number | null {
    const info = this.source.info;
    if (!info) return null;
    if (r.outLimit !== null) return r.outLimit;
    const end = rawEnd(info) - r.timeShift;
    if (!isFinite(end)) return null;
    const { L, M } = this.ratio();
    return Math.max(0, Math.ceil(((end - r.feedFrom) * L) / M) - r.dropOut);
  }

  /**
   * After an estimated seek: once the index reaches the byte we landed on, we
   * know which frame it really was. Correct the reported time (the audio is
   * unaffected) and the end with it.
   * @internal
   */
  correctLanding(r: Mp3Run): void {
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
    // Moved earlier: what was decoded past the new end goes. (Moved later:
    // nothing past the old end was cut, so decoding just carries on.)
    if (r.outLimit !== null) r.trimTo(r.outLimit);
    this.debug(`streaming: landing corrected by ${(r.timeShift / info.sampleRate).toFixed(3)} s`);
    queueMicrotask(() => {
      if (!r.cancelled) r.hooks.onEndChanged();
    });
  }

  // ---- Decoding ----------------------------------------------------------------

  private fail(run: Mp3Run, e: unknown): void {
    if (run.cancelled || this.destroyed) return;
    run.hooks.onError(e instanceof Error ? e : new Error(String(e)));
  }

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

  private enoughAhead(run: Mp3Run, dec: FrameDecoder): boolean {
    return dec.pending > MAX_DECODER_PENDING || run.hooks.hasEnough();
  }

  private async pump(run: Mp3Run): Promise<void> {
    const info = this.info;
    const dec = await this.getDecoder();
    if (run.cancelled) return;
    dec.onOutput = (pcm) => this.onPcm(run, pcm);
    dec.onError = (e) => this.fail(run, e);
    const spf = info.samplesPerFrame;
    const debug = this.debug;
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
      run.hooks.beforeRead();
      while (!run.cancelled && this.enoughAhead(run, dec)) {
        run.hooks.beforeRead();
        // Paused with enough buffered: stop holding the shared cache back
        // for a reader that plays (another clip of this file).
        run.hooks.onIdle();
        await new Promise<void>((resolve) => {
          run.wakeFn = resolve;
          setTimeout(resolve, 1000);
        });
        run.wakeFn = null;
      }
      if (run.cancelled) return;
      if (run.landing) this.correctLanding(run);
      const lastFrame = lastFrameOf();
      eof = false;
      const frames: IndexedFrame[] = [];
      // A run that streamed from an estimated landing goes back to the shared
      // download once that reaches it: the download reads ahead, the run's own
      // stream only fetches what the decoder asks for, a range at a time.
      if (
        run.mode === 'stream' &&
        !run.landing &&
        this.source.frame(sourceFrame(run, spf)) !== null
      ) {
        run.stream?.cancel();
        run.stream = null;
        splitter = null;
        run.mode = 'cache';
      }
      if (run.mode === 'cache') {
        const i = run.nextFrame;
        // The source's frame number for the run's frame i (they differ by the
        // landing correction after an estimated seek).
        const at = sourceFrame(run, spf);
        if (i > lastFrame) {
          eof = true;
        } else {
          // Say where this reads from before waiting: the source evicts only
          // frames behind its readers, so a start past a full cache (a clip
          // deep into a long file) would otherwise wait for room forever.
          this.source.setReadFrame(at, this);
          await this.source.waitFor(at);
          if (run.cancelled) return;
          const idx = this.source.index;
          if (at >= idx.count) {
            if (this.source.error) throw this.source.error;
            if (this.source.complete) eof = true;
          } else {
            const n = Math.min(idx.count - at, BATCH_FRAMES, lastFrame + 1 - i);
            for (let k = 0; k < n; k++) {
              const data = this.source.frame(at + k);
              if (!data) {
                // Evicted from the cache: fetch from its exact offset ourselves.
                run.mode = 'stream';
                run.streamFrom = idx.at(at + k);
                break;
              }
              frames.push({ offset: idx.at(at + k), data, index: i + k });
            }
            run.nextFrame += frames.length;
            this.source.setReadFrame(sourceFrame(run, spf), this);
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
            // From the time asked for, not the first whole frame after the
            // pre-roll (in the estimated numbering; exact for CBR).
            run.keepFrom = Math.max(run.keepFrom, est.keepFrom);
            this.align(run);
            run.landing = { byte: f.offset, frame: est.frame };
            debug(`streaming: estimated landing frame ${est.frame} at byte ${f.offset}`);
          }
          if (run.nextFrame > lastFrame) break;
          frames.push({ ...f, index: run.nextFrame++ });
        }
        this.stats.mainThreadMs += performance.now() - t0;
        // Where this reads (estimated until the landing is corrected): the
        // shared download's cache evicts behind it and reads ahead of it.
        // Unreported, it counts as frame 0, and a full cache stops the download.
        if (run.nextFrame >= 0) this.source.setReadFrame(sourceFrame(run, spf), this);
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
        while (
          run.landing &&
          !run.cancelled &&
          run.hooks.secondsAhead() > 2 &&
          !this.source.error
        ) {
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

  private finishInput(run: Mp3Run, dec: FrameDecoder, clipInside: boolean): void {
    const t0 = performance.now();
    run.inputDone = true;
    // At a clip end keepSlice already cut; at the file end drop the padding
    // (and whatever the decoder adds past the end).
    const last = run.tail.finish(clipInside ? 0 : run.endTrim + dec.tailExtra);
    if (last[0]?.length) this.emitOut(run, run.resampler.push(last));
    this.emitOut(run, run.resampler.push(this.emptyPlanes(), true));
    // Ended with the landing never corrected (the download failed): the clip
    // ends where the estimate put it.
    if (run.outLimit !== null) run.trimTo(run.outLimit);
    this.stats.mainThreadMs += performance.now() - t0;
    // A clip ends at its end even if the player took more before the landing
    // was corrected (it cuts that back itself: StreamingTrack.cutBackTo).
    run.outTotal = run.outLimit !== null ? Math.min(run.produced, run.outLimit) : run.produced;
    if (run.expectedOut !== null && run.expectedOut !== run.outTotal) {
      this.debug(`streaming: ${run.outTotal - run.expectedOut} samples more than expected`);
    }
    if (run.expectedOut !== run.outTotal) run.hooks.onEndChanged();
    run.hooks.onData();
  }

  private emptyPlanes(): Float32Array[] {
    return Array.from({ length: this.info.channels }, () => new Float32Array(0));
  }

  private onPcm(run: Mp3Run, pcm: DecodedPcm): void {
    if (run.cancelled) return;
    this.stats.decoderMs = this.decoderMsDone + (this.decoder?.busyMs ?? 0);
    const t0 = performance.now();
    const len = pcm.channels[0].length;
    // Feed from the grid-aligned feedFrom, and a little past a clip end so
    // the resampler's last outputs see real input (emitOut cuts at the end).
    // Only a clip ending inside the file: one that reaches its end is
    // trimmed once, by finishInput, from the real end (cutting here too
    // would take the end padding off twice, and real audio with it).
    // While the landing is an estimate the end may move later: keep feeding
    // past it, so carrying on from there has no hole (cut once it's known).
    const clipInside = run.keepTo + run.timeShift < rawEnd(this.info);
    const [a, b] = keepSlice(
      pcm.rawStart,
      len,
      run.feedFrom,
      clipInside && !run.landing ? run.keepTo + 64 : Infinity
    );
    if (b > a) {
      const kept = run.tail.push(pcm.channels.map((c) => c.subarray(a, b)));
      if (kept[0].length) this.emitOut(run, run.resampler.push(kept));
    }
    this.stats.mainThreadMs += performance.now() - t0;
    run.hooks.onData();
  }

  /** Resampler output → pending, minus the dropOut lead-in and past outLimit. */
  private emitOut(run: Mp3Run, planes: Float32Array[]): void {
    const n = planes[0]?.length ?? 0;
    const pos = run.resOut;
    run.resOut += n;
    const a = Math.min(n, Math.max(0, run.dropOut - pos));
    // Uncut while the landing is an estimate (see onPcm): available() holds
    // back what's past the end, and the correction (or finishInput) trims it.
    const b =
      run.outLimit === null || run.landing
        ? n
        : Math.max(a, Math.min(n, run.dropOut + run.outLimit - pos));
    if (b <= a) return;
    const kept = a === 0 && b === n ? planes : planes.map((p) => p.subarray(a, b));
    run.pending.push(kept);
    run.pendingLen += b - a;
  }
}
