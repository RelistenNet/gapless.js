// ---------------------------------------------------------------------------
// StreamTrack — a Track that plays through the streaming path (playbackMethod
// 'STREAMING'): src/streaming decodes the MP3 while it downloads and plays it
// on the AudioContext clock from the first sample.
//
// It presents the same surface to the Queue as Track (always 'WEBAUDIO',
// with an exact end time as soon as the frame count is known), so the
// Queue's gapless and crossfade scheduling work unchanged. Volume and fades
// use Track's own gain nodes.
//
// If the file can't be streamed (not MP3, no Range support, CORS, no
// decoder) or streaming fails for good (download errors after retries), the
// track falls back to Track's HYBRID machinery from where it was.
// ---------------------------------------------------------------------------

import { Track, FADE_IN_CURVE } from './Track';
import type { TrackQueueRef } from './Track';
import { getAudioContext, resumeAudioContext } from './utils/audioContext';
import { StreamingTrack } from './streaming/StreamingTrack';
import type { DecoderChoice } from './streaming/StreamingTrack';
import { acquireSource, releaseSource, StreamingUnsupportedError } from './streaming/source';
import type { TrackSource } from './streaming/source';
import type { PlaybackType, TrackInfo, WebAudioLoadingState } from './types';
import { toClipRanges } from './utils/ranges';
import type { TimeRange } from './utils/ranges';

/** How many seconds before the end the queue is asked to schedule the next transition. */
const LOOKAHEAD_SEC = 5;
/** Seconds into a track before the tracks after the next one may preload. */
const PRELOAD_DELAY = 15;

export interface StreamTrackOptions {
  decoder?: DecoderChoice;
  startSec?: number;
  rebufferSec?: number;
  cacheBytes?: number;
  /** Instrumentation (measurement harness). */
  onChunkScheduled?: (startFrame: number, frames: number) => void;
}

export class StreamTrack extends Track {
  private _engine: StreamingTrack | null = null;
  private _source: TrackSource | null = null;
  private _fallback = false;
  private readonly _streamOpts: StreamTrackOptions;
  private readonly _q: TrackQueueRef;
  /** Should be playing (or will, once buffered or at its scheduled start). */
  private _playing = false;
  /** Clip-relative position to start from when not playing. */
  private _seek = 0;
  private _scheduledStart: number | null = null;
  private _ready = false;
  private _loading: WebAudioLoadingState = 'NONE';
  private _buffering = false;
  /** A gapless start was pending when the track fell back: play it when the queue gets here. */
  private _playOnTakeOver = false;
  private _raf: number | null = null;
  private _notifiedLookahead = false;
  private _notifiedPreload = false;
  /** Bumped on every reposition: stale prepare() continuations are dropped. */
  private _gen = 0;
  /** The current run is past its start-up (see StreamingCallbacks.onSettled). */
  private _settled = false;
  /** The _gen of a prepare() still in progress, or null. */
  private _preparing: number | null = null;

  constructor(opts: ConstructorParameters<typeof Track>[0] & { streaming?: StreamTrackOptions }) {
    super(opts);
    this._q = opts.queue;
    this._streamOpts = opts.streaming ?? {};
  }

  /** True once this track has fallen back to HYBRID. */
  get streamingFellBack(): boolean {
    return this._fallback;
  }

  // ---- Engine ----------------------------------------------------------------

  private _ensureEngine(): StreamingTrack | null {
    if (this._fallback) return null;
    if (this._engine) return this._engine;
    resumeAudioContext();
    // Track's gain/fade nodes (made by its ctx getter): volume and crossfades
    // work as they do for Track.
    const ctx = this.ctx;
    if (!ctx) return null;
    const out = this._sourceOutput;
    this._source = acquireSource(this.sourceUrl, this, {
      cacheBytes: this._streamOpts.cacheBytes,
      onDebug: (m) => this._q.onDebug(`[${this.key}] ${m}`),
    });
    // A file without a Xing frame count: its duration is known once it has
    // all downloaded. Report it, even while paused.
    this._source.onInfoChange(this, () => {
      if (!this._fallback) this._q.onProgress(this, this.toInfo());
    });
    this._engine = new StreamingTrack({
      source: this._source,
      ctx,
      destination: out,
      decoder: this._streamOpts.decoder,
      startSec: this._streamOpts.startSec,
      rebufferSec: this._streamOpts.rebufferSec,
      onDebug: (m) => this._q.onDebug(`[${this.key}] ${m}`),
      onChunkScheduled: this._streamOpts.onChunkScheduled,
      callbacks: {
        onEnded: () => this._onEngineEnded(),
        onStall: (s) => {
          this._buffering = s;
          this._q.onBuffering?.(this, s);
        },
        onEndChanged: () => this._q.onEndTimeChanged?.(this),
        onReady: () => this._markReady(),
        onError: (e) => this._fallBack(e),
        onSettled: () => {
          if (this._fallback || this._settled) return;
          this._settled = true;
          // The queue held the next track's preload back until now.
          queueMicrotask(() => this._q.onPreloadReady(this));
        },
      },
    });
    return this._engine;
  }

  private _dropSource(): void {
    if (this._source) releaseSource(this._source, this);
  }

  /** Start a run at the current position (paused until play). */
  private _prepare(): Promise<void> {
    const engine = this._ensureEngine();
    if (!engine) return Promise.resolve();
    const gen = ++this._gen;
    this._ready = false;
    this._settled = false;
    this._loading = 'LOADING';
    // Until the new run is in place the old one's end time is wrong: report
    // none (the queue reschedules straight after a seek, before this
    // resolves), and tell the queue, after whatever it is doing now.
    const replacing = this._playing && engine.endTime !== null;
    this._preparing = gen;
    if (replacing) queueMicrotask(() => this._q.onEndTimeChanged?.(this));
    const at = this.clipStart + this._seek;
    const done = () => {
      if (this._preparing === gen) this._preparing = null;
    };
    // Not about to play (preloading): wait for the download rather than
    // estimate a clip start from the TOC, so the join into it is exact.
    return engine.prepare(at, this.clipEnd, { exact: !this._playing }).then(
      () => {
        done();
        if (gen !== this._gen || this._fallback) return;
        if (!engine.source.info?.xing?.encoderDelay && engine.source.info) {
          this._q.onDebug(`[${this.key}] no LAME tag: its joins are not sample-exact`);
        }
        if (this._playing && this._scheduledStart === null) engine.play(null);
      },
      (e: unknown) => {
        done();
        // Superseded (unloaded, destroyed, prepared again): its failure is
        // the cancellation, or belongs to a run nobody wants. Falling back
        // would download a track just let go, or destroy its replacement.
        if (gen !== this._gen || this._fallback) return;
        this._fallBack(e);
      }
    );
  }

  private _markReady(): void {
    if (this._fallback) return;
    if (!this._ready) {
      this._ready = true;
      this._loading = 'LOADED';
      queueMicrotask(() => this._q.onTrackBufferReady(this));
    }
  }

  private _onEngineEnded(): void {
    this._playing = false;
    this._scheduledStart = null;
    this._stopLoop();
    queueMicrotask(() => this._q.onTrackEnded(this));
  }

  /** Give up on streaming this track: play it the HYBRID way from where it was. */
  private _fallBack(e: unknown): void {
    if (this._fallback) return;
    const err = e instanceof Error ? e : new Error(String(e));
    const wasPlaying = this._playing && this._scheduledStart === null;
    const pending = this._scheduledStart !== null;
    const at = this.currentTime;
    this._fallback = true;
    this._engine?.destroy();
    this._dropSource();
    this._engine = null;
    this._source = null;
    this._stopLoop();
    this._ready = false;
    this._loading = 'NONE';
    if (this._buffering) {
      this._buffering = false;
      this._q.onBuffering?.(this, false);
    }
    this._playing = false;
    this._scheduledStart = null;
    if (err instanceof StreamingUnsupportedError) {
      this._q.onDebug(`[${this.key}] can't stream (${err.message}): playing it HYBRID`);
    } else {
      this._q.onError(
        new Error(`gapless: streaming failed on track ${this.key}, falling back: ${err.message}`)
      );
    }
    if (wasPlaying) {
      if (at > 0) super.seek(at);
      super.play();
      // Its transition was timed from the streaming end: redo it for HYBRID.
      this._q.onEndTimeChanged?.(this);
    } else if (pending) {
      this._playOnTakeOver = true;
      // The queue cancels the streaming start (clearing _playOnTakeOver) and
      // can't schedule this one until it has loaded: start loading it now,
      // not when the current track ends.
      if (at > 0) super.seek(at);
      super.preload();
      this._q.onEndTimeChanged?.(this);
    } else {
      if (at > 0) super.seek(at);
      super.preload();
    }
  }

  // ---- Playback controls -------------------------------------------------------

  override play(): void {
    if (this._fallback) return super.play();
    this._playing = true;
    // Every play, not only when the engine is made: a context suspended by
    // the browser, or created before a user gesture, stays silent otherwise.
    void resumeAudioContext();
    const engine = this._ensureEngine();
    if (!engine) {
      // No AudioContext: nothing streaming can do. Fall back.
      this._fallBack(new StreamingUnsupportedError('no AudioContext'));
      return;
    }
    this._scheduledStart = null;
    this._resetFade();
    // A prepared (or paused) run right here plays on; otherwise prepare one here first.
    const here = engine.currentFileTime;
    if (here !== null && Math.abs(here - (this.clipStart + this._seek)) < 0.001) engine.play(null);
    else void this._prepare();
    this.startProgressLoop();
  }

  override pause(): void {
    if (this._fallback) return super.pause();
    this._seek = this.currentTime;
    this._playing = false;
    this._engine?.pause();
    this._stopLoop();
    queueMicrotask(() => this._q.onProgress(this, this.toInfo()));
  }

  override seek(time: number): void {
    if (this._fallback) return super.seek(time);
    if (!isFinite(time)) return;
    const dur = this.duration;
    this._seek = Math.max(0, isNaN(dur) ? time : Math.min(time, dur));
    this._notifiedLookahead = false;
    if (this._engine && (this._playing || this._engine.runStartFileTime !== null)) {
      void this._prepare();
    }
  }

  override setPlaybackRate(rate: number): void {
    // Streaming plays at rate 1 (the queue keeps it there); a fallen-back track follows the queue.
    if (this._fallback) super.setPlaybackRate(rate);
  }

  override preload(): void {
    if (this._fallback) return super.preload();
    const engine = this._ensureEngine();
    if (!engine) return;
    if (engine.runStartFileTime === null && !this._playing) void this._prepare();
  }

  override unload(): boolean {
    if (this._fallback) return super.unload();
    if (this._playing || this._scheduledStart !== null || !this._source) return false;
    this._q.onDebug(`unload() streaming track=${this.key}`);
    this._gen++;
    this._engine?.destroy();
    this._dropSource();
    this._engine = null;
    this._source = null;
    this._ready = false;
    this._loading = 'NONE';
    return true;
  }

  override activate(): void {
    if (this._fallback) super.activate();
  }

  override deactivate(): void {
    if (this._fallback) return super.deactivate();
    this._q.onDebug(`StreamTrack.deactivate() track=${this.key}`);
    this._playing = false;
    this._scheduledStart = null;
    this._seek = 0;
    this._notifiedLookahead = false;
    this._notifiedPreload = false;
    this._gen++;
    this._engine?.stop();
    this._ready = false;
    if (this._loading === 'LOADED') this._loading = 'LOADING';
    this._resetFade();
    this._stopLoop();
    if (this._buffering) {
      this._buffering = false;
      this._q.onBuffering?.(this, false);
    }
  }

  override destroy(): void {
    this._gen++;
    this._stopLoop();
    this._engine?.destroy();
    this._dropSource();
    this._engine = null;
    this._source = null;
    super.destroy();
  }

  // ---- Scheduling (called by Queue) ----------------------------------------------

  override scheduleGaplessStart(when: number, fadeIn = 0): boolean {
    if (this._fallback) return super.scheduleGaplessStart(when, fadeIn);
    const engine = this._engine;
    const ctx = getAudioContext();
    if (!engine || !ctx || !this._ready || this._playing) return false;
    if (Math.abs((engine.runStartFileTime ?? -1) - this.clipStart) > 0.001) return false;
    if (fadeIn > 0) this._rampFade(FADE_IN_CURVE, when, fadeIn);
    else this._resetFade();
    this._scheduledStart = when;
    this._playing = true;
    engine.play(Math.round(when * ctx.sampleRate));
    this._q.onDebug(
      `StreamTrack scheduled track=${this.key} when=${when.toFixed(3)} fadeIn=${fadeIn.toFixed(2)}`
    );
    return true;
  }

  override cancelGaplessStart(): void {
    if (this._fallback) {
      this._playOnTakeOver = false;
      return super.cancelGaplessStart();
    }
    if (this._scheduledStart === null) return;
    this._scheduledStart = null;
    this._playing = false;
    this._resetFade();
    this._stopLoop();
    // Back to a prepared start (re-decoded from the cache if it had begun).
    this._seek = 0;
    const engine = this._engine;
    engine?.pause();
    if (engine && (engine.currentFileTime ?? 0) - this.clipStart > 0.001) void this._prepare();
  }

  override get hasScheduledStart(): boolean {
    if (this._fallback) return super.hasScheduledStart || this._playOnTakeOver;
    return this._scheduledStart !== null;
  }

  override takeOverScheduledStart(): void {
    if (this._fallback) {
      if (this._playOnTakeOver) {
        this._playOnTakeOver = false;
        super.play();
        return;
      }
      return super.takeOverScheduledStart();
    }
    this._scheduledStart = null;
  }

  override scheduleHtml5Start(when: number, fadeIn: number): boolean {
    if (this._fallback) return super.scheduleHtml5Start(when, fadeIn);
    return false;
  }

  override primeHtml5(): void {
    if (this._fallback) super.primeHtml5();
  }

  override get canFadeHtml5(): boolean {
    return this._fallback ? super.canFadeHtml5 : false;
  }

  // ---- Getters ---------------------------------------------------------------------

  override get seekTarget(): number {
    return this._fallback ? super.seekTarget : this._seek;
  }

  override get currentTime(): number {
    if (this._fallback) return super.currentTime;
    // A run being prepared (after a seek) replaces the engine's current one:
    // its position is the target, not wherever the old run has got to.
    if (this._preparing !== null) return this._seek;
    const ft = this._engine?.currentFileTime ?? null;
    if (ft === null) return this._seek;
    const t = Math.max(0, ft - this.clipStart);
    const dur = this.duration;
    return isNaN(dur) ? t : Math.min(t, dur);
  }

  /**
   * What can play without waiting: the downloaded frames still in the cache
   * (evicted ones drop out; the whole file once it is all here), plus what
   * the current run has decoded ahead of the position. A seek past the
   * download streams from there by itself, leaving a hole before it.
   */
  override get startupSettled(): boolean {
    return this._fallback || this._settled;
  }

  override get buffered(): TimeRange[] {
    if (this._fallback) return super.buffered;
    const src = this._source;
    const info = src?.info;
    if (!src || !info) return [];
    const frameTime = (frame: number) =>
      (frame * info.samplesPerFrame - info.startTrim) / info.sampleRate;
    const ranges: TimeRange[] = [];
    if (src.index.count > src.evictedBefore) {
      const end = src.complete ? Infinity : frameTime(src.index.count);
      ranges.push([frameTime(src.evictedBefore), end]);
    }
    const now = this._engine?.currentFileTime ?? null;
    const decoded = this._engine?.decodedToFileTime ?? null;
    if (now !== null && decoded !== null && decoded > now) ranges.push([now, decoded]);
    return toClipRanges(ranges, this.clipStart, this.duration);
  }

  override get duration(): number {
    if (this._fallback) return super.duration;
    const info = this._source?.info;
    const file = info?.totalSamples != null ? info.totalSamples / info.sampleRate : NaN;
    if (this.clipEnd === null) return Math.max(0, file - this.clipStart);
    const end = isNaN(file) ? this.clipEnd : Math.min(this.clipEnd, file);
    return Math.max(0, end - this.clipStart);
  }

  override get isPaused(): boolean {
    return this._fallback ? super.isPaused : !this._playing;
  }

  override get isPlaying(): boolean {
    return this._fallback ? super.isPlaying : this._playing;
  }

  override get playbackType(): PlaybackType {
    return this._fallback ? super.playbackType : 'WEBAUDIO';
  }

  override get webAudioLoadingState(): WebAudioLoadingState {
    return this._fallback ? super.webAudioLoadingState : this._loading;
  }

  override get hasSourceNode(): boolean {
    return this._fallback ? super.hasSourceNode : !!this._engine?.isPlaying;
  }

  override get machineState(): string {
    if (this._fallback) return super.machineState;
    if (this._buffering) return 'streaming:buffering';
    if (this._playing) return 'streaming';
    return this._ready ? 'streaming:ready' : 'idle';
  }

  override get scheduledStartContextTime(): number | null {
    return this._fallback ? super.scheduledStartContextTime : this._scheduledStart;
  }

  override get playbackEndContextTime(): number | null {
    if (this._fallback) return super.playbackEndContextTime;
    if (!this._playing || this._buffering || this._preparing !== null) return null;
    return this._engine?.endTime ?? null;
  }

  override get endTimePending(): boolean {
    if (this._fallback) return false;
    // Playing but not (yet) on the clock: buffering, or waiting to start.
    return (
      this._playing &&
      (this._buffering || this._preparing !== null || this._engine?.endTime == null)
    );
  }

  override get gaplessExact(): boolean {
    if (this._fallback) return true;
    return this._engine?.gaplessExact ?? true;
  }

  override get isBufferLoaded(): boolean {
    if (this._fallback) return super.isBufferLoaded;
    return this._ready || (this._playing && !!this._engine?.isPlaying);
  }

  override toInfo(): TrackInfo {
    const info = super.toInfo();
    info.streaming = {
      active: !this._fallback,
      buffering: this._buffering,
      positionExact: this._engine?.positionExact ?? true,
      gaplessExact: this.gaplessExact,
      decoder: this._engine?.stats.decoder ?? null,
    };
    return info;
  }

  /** Streaming statistics (measurement and debugging). */
  get streamingStats(): Record<string, unknown> | null {
    const e = this._engine;
    const s = this._source;
    if (!e || !s) return null;
    return {
      ...e.stats,
      fetchBytes: s.fetch.bytes + e.seekFetch.bytes,
      requests: s.fetch.requests + e.seekFetch.requests,
      retries: s.fetch.retries + e.seekFetch.retries,
      cachedBytes: s.cachedBytes,
    };
  }

  // ---- Progress loop -------------------------------------------------------------

  override startProgressLoop(): void {
    if (this._fallback) return super.startProgressLoop();
    if (this._raf !== null || typeof requestAnimationFrame === 'undefined') return;
    const loop = () => {
      if (!this._playing || this._fallback) {
        this._raf = null;
        return;
      }
      this._q.onProgress(this, this.toInfo());
      const remaining = this.duration - this.currentTime;
      const lead = LOOKAHEAD_SEC + (this._q.crossfadeAfter?.(this) ?? 0);
      if (!this._notifiedLookahead && !isNaN(remaining) && remaining <= lead) {
        this._notifiedLookahead = true;
        queueMicrotask(() => this._q.onTrackBufferReady(this));
      }
      const dur = this.duration;
      const threshold = isNaN(dur) ? PRELOAD_DELAY : Math.min(dur * 0.2, PRELOAD_DELAY);
      if (!this._notifiedPreload && this.currentTime >= threshold) {
        this._notifiedPreload = true;
        queueMicrotask(() => this._q.onPreloadReady(this));
      }
      this._raf = requestAnimationFrame(loop);
    };
    this._raf = requestAnimationFrame(loop);
  }

  private _stopLoop(): void {
    if (this._raf !== null) {
      cancelAnimationFrame(this._raf);
      this._raf = null;
    }
  }
}
