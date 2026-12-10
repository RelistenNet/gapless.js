// ---------------------------------------------------------------------------
// StreamingEngine — plays a Track through src/streaming: the MP3 is decoded
// while it downloads and played on the AudioContext clock from the first
// sample, so its end time is exact as soon as the frame count is known.
//
// If the file can't be streamed (not MP3, no Range support, CORS, no
// decoder) or streaming fails for good (download errors after retries), it
// asks its Track to fall back (Track._fallBack), which replaces it with an
// Html5Engine from where it was.
// ---------------------------------------------------------------------------

import type { Track } from '../Track';
import type { PlaybackEngine } from './engine';
import { getAudioContext, resumeAudioContext } from '../utils/audioContext';
import { StreamingTrack } from '../streaming/StreamingTrack';
import type { DecoderChoice, StreamingTrackOptions } from '../streaming/StreamingTrack';
import { acquireSource, releaseSource, StreamingUnsupportedError } from '../streaming/source';
import type { TrackSource } from '../streaming/source';
import type { StreamingTrackInfo, WebAudioLoadingState } from '../types';
import { toClipRanges } from '../utils/ranges';
import type { TimeRange } from '../utils/ranges';

/**
 * How long a play() waits for a suspended AudioContext to start before
 * calling it blocked (autoplay policy: resume() then never finishes).
 */
export const PLAY_BLOCKED_AFTER_MS = 2000;

export interface StreamingEngineOptions {
  decoder?: DecoderChoice;
  startSec?: number;
  rebufferSec?: number;
  cacheBytes?: number;
  /** Instrumentation (measurement harness). */
  onChunkScheduled?: (startFrame: number, frames: number) => void;
}

/**
 * What the engine is built from. Tests swap these for fakes, to drive the
 * queue's scheduling without real downloads and decoders.
 * @internal
 */
export const _streamingDeps = {
  acquireSource,
  releaseSource,
  createPlayer: (o: StreamingTrackOptions): StreamingTrack => new StreamingTrack(o),
};

export class StreamingEngine implements PlaybackEngine {
  readonly kind = 'WEBAUDIO' as const;
  readonly audio = null;

  private _player: StreamingTrack | null = null;
  private _source: TrackSource | null = null;
  /** Destroyed (or fallen back): no more work, and late callbacks are ignored. */
  private _dead = false;
  /** Should be playing (or will, once buffered or at its scheduled start). */
  private _playing = false;
  /** Clip-relative position to start from when not playing. */
  private _seek = 0;
  private _scheduledStart: number | null = null;
  /** Paused mid-run, with no seek since: play() resumes that run. */
  private _pausedHere = false;
  /** Bumped on every reposition: stale prepare() continuations are dropped. */
  private _gen = 0;
  /** The _gen of a prepare() still in progress, or null. */
  private _preparing: number | null = null;

  constructor(
    private readonly track: Track,
    private readonly opts: StreamingEngineOptions
  ) {}

  // ---- Player ----------------------------------------------------------------

  private _ensurePlayer(): StreamingTrack | null {
    if (this._dead) return null;
    if (this._player) return this._player;
    void resumeAudioContext();
    // The Track's gain/fade nodes: volume and crossfades work on them.
    const out = this.track._output();
    const ctx = getAudioContext();
    if (!out || !ctx) return null;
    const t = this.track;
    const q = t.queueRef;
    const debug = (m: string) => q.onDebug(`[${t.key}] ${m}`);
    const source = _streamingDeps.acquireSource(t.sourceUrl, this, {
      cacheBytes: this.opts.cacheBytes,
      onDebug: debug,
    });
    this._source = source;
    // A file without a Xing frame count: its duration is known once it has
    // all downloaded. Report it, even while paused.
    source.onInfoChange(this, () => {
      if (!this._dead) q.onProgress(t, t.toInfo());
    });
    this._player = _streamingDeps.createPlayer({
      source,
      ctx,
      destination: out,
      decoder: this.opts.decoder,
      startSec: this.opts.startSec,
      rebufferSec: this.opts.rebufferSec,
      onDebug: debug,
      onChunkScheduled: this.opts.onChunkScheduled,
      callbacks: {
        onEnded: () => {
          if (this._dead) return;
          this._playing = false;
          this._scheduledStart = null;
          t._engineEnded();
        },
        onStall: (s) => {
          if (!this._dead) q.onBuffering?.(t, s);
        },
        onEndChanged: () => {
          if (!this._dead) q.onEndTimeChanged?.(t);
        },
        onReady: () => {
          if (!this._dead) queueMicrotask(() => q.onTrackBufferReady(t));
        },
        onError: (e) => {
          if (!this._dead) t._fallBack(e);
        },
        onSettled: () => {
          // The queue held the next track's preload back until now.
          if (!this._dead) queueMicrotask(() => q.onPreloadReady(t));
        },
      },
    });
    return this._player;
  }

  private _dropPlayer(): void {
    this._player?.destroy();
    if (this._source) _streamingDeps.releaseSource(this._source, this);
    this._player = null;
    this._source = null;
  }

  /** Start a run at the current position (paused until play). */
  private _prepare(): Promise<void> {
    const player = this._ensurePlayer();
    if (!player) return Promise.resolve();
    const t = this.track;
    const q = t.queueRef;
    const gen = ++this._gen;
    // Until the new run is in place the old one's end time is wrong: report
    // none (the queue reschedules straight after a seek, before this
    // resolves), and tell the queue, after whatever it is doing now.
    const replacing = this._playing && player.endTime !== null;
    this._preparing = gen;
    if (replacing) queueMicrotask(() => q.onEndTimeChanged?.(t));
    const at = t.clipStart + this._seek;
    const done = () => {
      if (this._preparing === gen) this._preparing = null;
    };
    // A start past the download waits for it to get there (exact, always).
    return player.prepare(at, t.clipEnd, { playing: this._playing }).then(
      () => {
        done();
        if (gen !== this._gen || this._dead) return;
        if (!player.source.info?.xing?.encoderDelay && player.source.info) {
          q.onDebug(`[${t.key}] no LAME tag: its joins are not sample-exact`);
        }
        if (this._playing && this._scheduledStart === null) player.play(null);
      },
      (e: unknown) => {
        done();
        // Superseded (unloaded, destroyed, prepared again): its failure is
        // the cancellation, or belongs to a run nobody wants. Falling back
        // would download a track just let go, or destroy its replacement.
        if (gen !== this._gen || this._dead) return;
        t._fallBack(e);
      }
    );
  }

  // ---- Controls ----------------------------------------------------------------

  play(): void {
    this._playing = true;
    // Every play, not only when the player is made: a context suspended by
    // the browser, or created before a user gesture, stays silent otherwise.
    this._watchForBlock(resumeAudioContext());
    const player = this._ensurePlayer();
    if (!player) {
      // No AudioContext: nothing streaming can do.
      this.track._fallBack(new StreamingUnsupportedError('no AudioContext'));
      return;
    }
    this._scheduledStart = null;
    this.track._resetFade();
    // The run paused here (no seek since) plays on, whatever its position now
    // reads: a TOC-estimated landing corrected while paused moves it, and a new
    // run from the old reading would replay or skip that much. Otherwise a
    // prepared run right here plays on, or one is prepared here first.
    const resumeHere = this._pausedHere;
    this._pausedHere = false;
    const here = player.currentFileTime;
    if (
      here !== null &&
      (resumeHere || Math.abs(here - (this.track.clipStart + this._seek)) < 0.001)
    ) {
      player.play(null);
    } else {
      void this._prepare();
    }
  }

  /**
   * The browser won't let the AudioContext run (no user gesture yet): say
   * so, as an element's play() rejecting would, so the queue stops and the
   * app can ask for a tap. Judged when resume() settles with the context
   * still not running, or when it hasn't settled in PLAY_BLOCKED_AFTER_MS.
   */
  private _watchForBlock(resumed: Promise<void>): void {
    const ctx = getAudioContext();
    if (!ctx || ctx.state === 'running') return;
    let settled = false;
    const judge = () => {
      // Still wanting to play (not paused or let go meanwhile), still silent.
      if (this._dead || !this._playing || ctx.state === 'running') return;
      this.track.queueRef.onDebug(
        `[${this.track.key}] AudioContext is ${ctx.state} after play(): blocked`
      );
      this.track._playBlocked();
    };
    const done = () => {
      settled = true;
      judge();
    };
    resumed.then(done, done);
    setTimeout(() => {
      if (!settled) judge();
    }, PLAY_BLOCKED_AFTER_MS);
  }

  pause(): void {
    const wasPlaying = this._playing;
    this._playing = false;
    // Pause first, then read where: the run's paused position is fixed, while
    // the AudioContext clock can move on between two reads in one task.
    this._player?.pause();
    this._seek = this.currentTime;
    this._pausedHere =
      wasPlaying && this._preparing === null && this._player?.currentFileTime != null;
  }

  seek(clipTime: number): void {
    this._seek = clipTime;
    this._pausedHere = false;
    const player = this._player;
    if (!player || (!this._playing && player.runStartFileTime === null)) return;
    // A prepared run already waiting right here (going to a preloaded track
    // seeks it to its start): preparing it again would only throw away what
    // it has decoded.
    const here = player.currentFileTime;
    const at = this.track.clipStart + clipTime;
    if (!this._playing && here !== null && Math.abs(here - at) < 0.001) return;
    void this._prepare();
  }

  preload(): void {
    const player = this._ensurePlayer();
    if (!player) return;
    if (player.runStartFileTime === null && !this._playing) void this._prepare();
  }

  unload(): boolean {
    if (this._playing || this._scheduledStart !== null || !this._source) return false;
    this.track.queueRef.onDebug(`unload() streaming track=${this.track.key}`);
    this._gen++;
    this._dropPlayer();
    return true;
  }

  activate(): void {}

  deactivate(): void {
    this._playing = false;
    this._scheduledStart = null;
    this._seek = 0;
    this._gen++;
    // Stopping a stalled run reports the end of its buffering.
    this._player?.stop();
  }

  destroy(): void {
    this._gen++;
    this._dead = true;
    this._dropPlayer();
  }

  /** Volume is on the Track's gain node. */
  setVolume(): void {}

  /** Streaming plays at rate 1 (the queue keeps it there). */
  setPlaybackRate(): void {}

  // ---- Scheduling ----------------------------------------------------------------

  scheduleStart(when: number, fadeIn: number): boolean {
    const player = this._player;
    const ctx = getAudioContext();
    if (!player || !ctx || !player.readyNotified || this._playing) return false;
    if (Math.abs((player.runStartFileTime ?? -1) - this.track.clipStart) > 0.001) return false;
    if (fadeIn > 0) this.track._rampFadeIn(when, fadeIn);
    else this.track._resetFade();
    this._scheduledStart = when;
    this._playing = true;
    player.play(Math.round(when * ctx.sampleRate));
    this.track.queueRef.onDebug(
      `streaming start scheduled track=${this.track.key} when=${when.toFixed(3)} fadeIn=${fadeIn.toFixed(2)}`
    );
    return true;
  }

  cancelScheduledStart(): void {
    if (this._scheduledStart === null) return;
    this._scheduledStart = null;
    this._playing = false;
    this.track._resetFade();
    // Back to a prepared start (re-decoded from the cache if it had begun).
    this._seek = 0;
    const player = this._player;
    player?.pause();
    if (player && (player.currentFileTime ?? 0) - this.track.clipStart > 0.001) {
      void this._prepare();
    }
  }

  takeOverScheduledStart(): void {
    this._scheduledStart = null;
  }

  get scheduledStartContextTime(): number | null {
    return this._scheduledStart;
  }

  // ---- State -----------------------------------------------------------------------

  get seekTarget(): number {
    return this._seek;
  }

  get currentTime(): number {
    // A run being prepared (after a seek) replaces the player's current one:
    // its position is the target, not wherever the old run has got to.
    if (this._preparing !== null) return this._seek;
    const ft = this._player?.currentFileTime ?? null;
    if (ft === null) return this._seek;
    return Math.max(0, ft - this.track.clipStart);
  }

  get fileDuration(): number {
    const info = this._source?.info;
    return info?.totalSamples != null ? info.totalSamples / info.sampleRate : NaN;
  }

  get isPlaying(): boolean {
    return this._playing;
  }

  get isPaused(): boolean {
    return !this._playing;
  }

  /** The current run can start at once (or is already playing). */
  /**
   * The run has audio to start with (onReady): a prepared one buffered, or a
   * playing one started. Not a play() still waiting for its start to download
   * (a clip deep into a long file): that's LOADING, so an app can show it.
   */
  get ready(): boolean {
    return !!this._player?.readyNotified;
  }

  get loadingState(): WebAudioLoadingState {
    if (this.ready) return 'LOADED';
    const p = this._player;
    return p && (this._preparing !== null || p.runStartFileTime !== null) ? 'LOADING' : 'NONE';
  }

  get machineState(): string {
    if (this.buffering) return 'streaming:buffering';
    if (this._playing) return 'streaming';
    return this.ready ? 'streaming:ready' : 'idle';
  }

  get endTime(): number | null {
    if (!this._playing || this.buffering || this._preparing !== null) return null;
    return this._player?.endTime ?? null;
  }

  get endTimePending(): boolean {
    // Playing but not (yet) on the clock: buffering, or waiting to start.
    return (
      this._playing && (this.buffering || this._preparing !== null || this._player?.endTime == null)
    );
  }

  get gaplessExact(): boolean {
    return this._player?.gaplessExact ?? true;
  }

  get startupSettled(): boolean {
    return !!this._player?.settled;
  }

  /** Stopped to wait for the network. */
  get buffering(): boolean {
    return !!this._player?.stalled;
  }

  /**
   * What can play without waiting: the downloaded frames still in the cache
   * (evicted ones drop out; the whole file once it is all here), plus what
   * the current run has decoded ahead of the position.
   */
  get buffered(): TimeRange[] {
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
    const now = this._player?.currentFileTime ?? null;
    const decoded = this._player?.decodedToFileTime ?? null;
    if (now !== null && decoded !== null && decoded > now) ranges.push([now, decoded]);
    return toClipRanges(ranges, this.track.clipStart, this.track.duration);
  }

  get trackUrl(): string {
    return this.track.sourceUrl;
  }

  tick(): boolean {
    return false;
  }

  streamingInfo(): StreamingTrackInfo {
    return {
      active: true,
      buffering: this.buffering,
      positionExact: true,
      gaplessExact: this.gaplessExact,
      decoder: this._player?.stats.decoder ?? null,
    };
  }

  /** Streaming statistics (measurement and debugging). */
  get stats(): Record<string, unknown> | null {
    const p = this._player;
    const s = this._source;
    if (!p || !s) return null;
    return {
      ...p.stats,
      fetchBytes: s.fetch.bytes + p.seekFetch.bytes,
      requests: s.fetch.requests + p.seekFetch.requests,
      retries: s.fetch.retries + p.seekFetch.retries,
      cachedBytes: s.cachedBytes,
    };
  }
}
