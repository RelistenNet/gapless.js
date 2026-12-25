// ---------------------------------------------------------------------------
// Track — one queue entry: its identity, clip and crossfade, its Web Audio
// output (volume and fade nodes), and the engine that plays it.
//
// The engine (src/engines) does the playing:
//   - StreamingEngine (STREAMING, the default): decoded as it downloads,
//     played on the AudioContext clock, exact end times.
//   - Html5Engine (HTML5_ONLY, or a file that can't be streamed): an <audio>
//     element; the queue moves on when it ends.
// A streaming track that can't go on swaps its engine for an Html5Engine
// (_fallBack); everything else about the track stays the same.
// ---------------------------------------------------------------------------

import { getAudioContext } from './utils/audioContext';
import type { TimeRange } from './utils/ranges';
import type { PlaybackEngine } from './engines/engine';
import { StreamingEngine } from './engines/StreamingEngine';
import type { StreamingEngineOptions } from './engines/StreamingEngine';
import { Html5Engine } from './engines/Html5Engine';
import type { AudioSlot } from './engines/AudioSlot';
import { StreamingUnsupportedError } from './streaming/source';
import type {
  TrackInfo,
  TrackMetadata,
  WebAudioLoadingState,
  PlaybackType,
  PlaybackMethod,
} from './types';

export interface TrackQueueRef {
  onTrackEnded(track: Track): void;
  onTrackBufferReady(track: Track): void;
  onPreloadReady(track: Track): void;
  onProgress(track: Track, info: TrackInfo): void;
  onError(error: Error): void;
  onPlayBlocked(): void;
  onDebug(msg: string): void;
  readonly volume: number;
  /** The element HTML5_ONLY tracks take turns on. */
  readonly audioSlot?: AudioSlot;
  readonly playbackMethod: PlaybackMethod;
  readonly playbackRate: number;
  /** Key of the queue's current track (for debug messages). */
  readonly currentKey: string | null;
  /** This track's position in the queue's play order, or -1 if it isn't in it. */
  indexOf(track: Track): number;
  /**
   * Seconds of crossfade into the track after `track`, if it fades in: its
   * transition must be scheduled that much earlier than a gapless one.
   */
  crossfadeAfter?(track: Track): number;
  /** A track's end time moved (it stalled, resumed, its true end became known, or it fell back). */
  onEndTimeChanged?(track: Track): void;
  /** A track stopped to rebuffer (true) or resumed (false). */
  onBuffering?(track: Track, buffering: boolean): void;
}

/** How close to the end (wall-clock seconds) before the next transition is scheduled. */
const GAPLESS_SCHEDULE_LOOKAHEAD = 5;

/** Seconds into a track before the tracks after the next one may preload. */
const PRELOAD_DELAY = 15;

/** No animation frame for this long: they've stopped, or are too slow to go by. */
const FRAMES_STOPPED_MS = 200;

let _autoKey = 0;

/** Equal-power crossfade curves: the two gains' squares sum to 1 throughout. */
const CURVE_POINTS = 64;
export const FADE_IN_CURVE = Float32Array.from({ length: CURVE_POINTS }, (_, i) =>
  Math.sin(((i / (CURVE_POINTS - 1)) * Math.PI) / 2)
);
const FADE_OUT_CURVE = Float32Array.from({ length: CURVE_POINTS }, (_, i) =>
  Math.cos(((i / (CURVE_POINTS - 1)) * Math.PI) / 2)
);

/**
 * Check a clip range (seconds into the file). Throws on a range that can't
 * play; returns it normalized (start defaults to 0, end to null = file end).
 */
export function normalizeClip(
  start: number | undefined,
  end: number | undefined
): { start: number; end: number | null } {
  const s = start ?? 0;
  if (!Number.isFinite(s) || s < 0) {
    throw new Error(`gapless: clip start must be a finite number >= 0 (got ${start})`);
  }
  if (end === undefined || end === null) return { start: s, end: null };
  if (!Number.isFinite(end) || end <= s) {
    throw new Error(
      `gapless: clip end must be a finite number > start (got start=${s}, end=${end})`
    );
  }
  return { start: s, end };
}

export class Track {
  /** Stable identity across reorders. A track's position belongs to the queue. */
  readonly key: string;
  readonly metadata: TrackMetadata;
  /**
   * Clip range, in seconds into the file. Every time this class reports or
   * accepts is clip-relative; file time is clipStart + that.
   */
  readonly clipStart: number;
  /** End of the clip in file seconds, or null to play to the end of the file. */
  readonly clipEnd: number | null;
  readonly queueRef: TrackQueueRef;

  private readonly _url: string;
  private _crossfadeIn: number | null;
  private _engine: PlaybackEngine;
  private _fellBack = false;
  private _destroyed = false;

  /** Volume. */
  private _gain: GainNode | null = null;
  /** Between the engine and _gain; carries crossfade ramps (so volume can't cancel a fade). */
  private _fade: GainNode | null = null;

  private _raf: number | null = null;
  /** When progress was last reported while playing (performance.now()). */
  private _steppedAt = -Infinity;
  private _notifiedLookahead = false;
  private _notifiedPreload = false;

  constructor(opts: {
    trackUrl: string;
    queue: TrackQueueRef;
    key?: string;
    metadata?: TrackMetadata;
    /** Seconds into the file to start playing from. */
    start?: number;
    /** Seconds into the file to stop at. */
    end?: number;
    /** Seconds to crossfade into this track from the one before it. */
    crossfade?: number;
    /** STREAMING tuning. */
    streaming?: StreamingEngineOptions;
  }) {
    if (opts.crossfade !== undefined && !(opts.crossfade >= 0 && isFinite(opts.crossfade))) {
      throw new Error(`gapless: crossfade must be a finite number >= 0 (got ${opts.crossfade})`);
    }
    this._crossfadeIn = opts.crossfade ?? null;
    const clip = normalizeClip(opts.start, opts.end);
    this.clipStart = clip.start;
    this.clipEnd = clip.end;
    // Queue always passes a key; this fallback is for a Track built on its own.
    this.key = opts.key ?? `track-${++_autoKey}`;
    this._url = opts.trackUrl;
    this.metadata = opts.metadata ?? {};
    this.queueRef = opts.queue;
    this._engine =
      opts.queue.playbackMethod === 'HTML5_ONLY'
        ? new Html5Engine(this, opts.queue.audioSlot)
        : new StreamingEngine(this, opts.streaming ?? {});
  }

  // --------------------------------------------------------------------------
  // Playback controls (called by Queue)
  // --------------------------------------------------------------------------

  play(): void {
    this._engine.play();
    this.startProgressLoop();
  }

  pause(): void {
    this._engine.pause();
    this._stopLoop();
    queueMicrotask(() => this.queueRef.onProgress(this, this.toInfo()));
  }

  seek(time: number): void {
    if (!isFinite(time)) return;
    const dur = this.duration;
    this._notifiedLookahead = false;
    this._engine.seek(Math.max(0, isNaN(dur) ? time : Math.min(time, dur)));
    if (!this.isPlaying) queueMicrotask(() => this.queueRef.onProgress(this, this.toInfo()));
  }

  setVolume(v: number): void {
    const vol = Math.min(1, Math.max(0, v));
    if (this._gain) {
      // Drop a pending fade (fadeOutForUnload) so the new level holds.
      this._gain.gain.cancelScheduledValues(0);
      this._gain.gain.value = vol;
    }
    this._engine.setVolume(vol);
  }

  /**
   * Ramp this track's output to silence over `seconds`: the page is going
   * away. When the browser then destroys the AudioContext the output is
   * already near zero, instead of being cut mid-waveform (a click). Undone
   * by setVolume().
   */
  fadeOutForUnload(seconds: number): void {
    const gain = this._gain?.gain;
    const ctx = getAudioContext();
    if (!gain || !ctx) return;
    const now = ctx.currentTime;
    gain.cancelScheduledValues(now);
    gain.setValueAtTime(gain.value, now);
    gain.linearRampToValueAtTime(0, now + seconds);
  }

  setPlaybackRate(rate: number): void {
    this._engine.setPlaybackRate(rate);
  }

  preload(): void {
    this._engine.preload();
  }

  /**
   * Let go of downloaded and decoded data, so a track out of the preload
   * window doesn't hold memory or bandwidth. Never while it's playing or
   * scheduled to. Returns whether anything was let go.
   */
  unload(): boolean {
    return this._engine.unload();
  }

  activate(): void {
    this._engine.activate();
  }

  deactivate(): void {
    this.queueRef.onDebug(`Track.deactivate() track=${this.key} state=${this.machineState}`);
    this._notifiedLookahead = false;
    this._notifiedPreload = false;
    this._engine.deactivate();
    this._resetFade();
    this._stopLoop();
  }

  destroy(): void {
    this._stopLoop();
    this._engine.destroy();
    this._gain?.disconnect();
    this._gain = null;
    this._fade = null;
    this._destroyed = true;
  }

  // --------------------------------------------------------------------------
  // Transitions (called by Queue)
  // --------------------------------------------------------------------------

  /** Seconds to crossfade into this track, or null to use the queue's default. */
  get crossfadeIn(): number | null {
    return this._crossfadeIn;
  }

  /** Change the fade into this track (the queue reschedules a pending transition). */
  setCrossfadeIn(seconds: number | null): void {
    this._crossfadeIn = seconds;
  }

  /**
   * Start this track at `when` on the AudioContext clock: gapless, or fading
   * in over `fadeIn` seconds while the previous track fades out.
   */
  scheduleGaplessStart(when: number, fadeIn = 0): boolean {
    return this._engine.scheduleStart(when, fadeIn);
  }

  /** Undo scheduleGaplessStart, stopping the track if it began. */
  cancelGaplessStart(): void {
    this._engine.cancelScheduledStart();
    if (!this._engine.isPlaying) this._stopLoop();
  }

  /** The queue reached this track: its scheduled start is now just playing on. */
  takeOverScheduledStart(): void {
    this._engine.takeOverScheduledStart();
  }

  /** Fade this (playing) track out over `duration` seconds from `at`, for a crossfade. */
  scheduleFadeOut(at: number, duration: number): void {
    this._rampFade(FADE_OUT_CURVE, at, duration);
  }

  /** Undo scheduleFadeOut: back to full level now. */
  cancelFadeOut(): void {
    this._resetFade();
  }

  // --------------------------------------------------------------------------
  // For engines
  // --------------------------------------------------------------------------

  /**
   * Where a Web Audio engine connects: the fade node, made (with the volume
   * node) on first use. Null without an AudioContext, or once destroyed (a
   * late call must not connect new nodes to the destination).
   * @internal
   */
  _output(): AudioNode | null {
    if (this._destroyed) return null;
    const ctx = getAudioContext();
    if (!ctx) return null;
    if (!this._gain || !this._fade) {
      this._gain = ctx.createGain();
      this._gain.gain.value = this.queueRef.volume;
      this._gain.connect(ctx.destination);
      this._fade = ctx.createGain();
      this._fade.connect(this._gain);
    }
    return this._fade;
  }

  /** @internal */
  _rampFadeIn(at: number, duration: number): void {
    this._rampFade(FADE_IN_CURVE, at, duration);
  }

  /** @internal */
  _resetFade(): void {
    const gain = this._fade?.gain;
    const ctx = getAudioContext();
    if (!gain || !ctx) return;
    gain.cancelScheduledValues(0);
    gain.setValueAtTime(1, ctx.currentTime);
  }

  /** The engine played to the end. @internal */
  _engineEnded(): void {
    this._stopLoop();
    queueMicrotask(() => this.queueRef.onTrackEnded(this));
  }

  /** The browser refused to start playback (autoplay policy). @internal */
  _playBlocked(): void {
    this._stopLoop();
    this.queueRef.onPlayBlocked();
    queueMicrotask(() => this.queueRef.onProgress(this, this.toInfo()));
  }

  /**
   * Streaming can't play this file (or failed for good): play it on an
   * <audio> element from where it was. A track that was playing carries on;
   * one with a scheduled start tells the queue, which drops that start (an
   * element can't be started on the AudioContext clock) and plays it when
   * the current track ends.
   * @internal
   */
  _fallBack(e: unknown): void {
    const old = this._engine;
    if (old.kind !== 'WEBAUDIO' || this._destroyed) return;
    const err = e instanceof Error ? e : new Error(String(e));
    const pending = old.scheduledStartContextTime !== null;
    const wasPlaying = old.isPlaying && !pending;
    const wasBuffering = old.buffering;
    // A track that was to start next goes back to its start: the queue drops
    // that start, and plays it from the top when its turn comes (even if its
    // fade-in had begun).
    const at = pending ? 0 : this.currentTime;
    old.destroy();
    this._stopLoop();
    this._resetFade();
    this._engine = new Html5Engine(this);
    this._fellBack = true;
    const q = this.queueRef;
    if (wasBuffering) q.onBuffering?.(this, false);
    if (err instanceof StreamingUnsupportedError) {
      q.onDebug(`[${this.key}] can't stream (${err.message}): playing it on an <audio> element`);
    } else {
      q.onError(
        new Error(`gapless: streaming failed on track ${this.key}, falling back: ${err.message}`)
      );
    }
    if (at > 0) this._engine.seek(at);
    if (wasPlaying) this.play();
    // It was wanted (preloading, or next): buffer the element now.
    else this._engine.preload();
    // Its transition was timed from the streaming end, or it had a start
    // scheduled: the queue redoes it.
    if (wasPlaying || pending) q.onEndTimeChanged?.(this);
  }

  private _rampFade(curve: Float32Array, at: number, duration: number): void {
    const gain = this._fade?.gain;
    const ctx = getAudioContext();
    if (!gain || !ctx) return;
    gain.cancelScheduledValues(0);
    // setValueCurveAtTime throws if any other event falls strictly inside the
    // curve, so anchor both at the same time, never in the past.
    const start = Math.max(at, ctx.currentTime);
    const left = at + duration - start;
    if (left <= 0) {
      gain.setValueAtTime(curve[curve.length - 1], start);
      return;
    }
    gain.value = curve[0];
    gain.setValueCurveAtTime(curve, start, left);
  }

  // --------------------------------------------------------------------------
  // Getters
  // --------------------------------------------------------------------------

  get seekTarget(): number {
    return this._engine.seekTarget;
  }

  get currentTime(): number {
    const t = this._engine.currentTime;
    const dur = this.duration;
    return isNaN(dur) ? t : Math.min(t, dur);
  }

  /** Clip length in seconds. Known up front for a clip with an end; else NaN until known. */
  get duration(): number {
    const file = this._engine.fileDuration;
    if (this.clipEnd === null) return Math.max(0, file - this.clipStart);
    const end = isNaN(file) ? this.clipEnd : Math.min(this.clipEnd, file);
    return Math.max(0, end - this.clipStart);
  }

  get isPaused(): boolean {
    return this._engine.isPaused;
  }

  get isPlaying(): boolean {
    return this._engine.isPlaying;
  }

  get trackUrl(): string {
    return this._engine.trackUrl;
  }

  /** The URL the track was created with. */
  get sourceUrl(): string {
    return this._url;
  }

  get playbackType(): PlaybackType {
    return this._engine.kind;
  }

  get webAudioLoadingState(): WebAudioLoadingState {
    return this._engine.loadingState;
  }

  get machineState(): string {
    return this._engine.machineState;
  }

  /** Whether a start is scheduled and hasn't been cancelled or reached. */
  get hasScheduledStart(): boolean {
    return this._engine.scheduledStartContextTime !== null;
  }

  get scheduledStartContextTime(): number | null {
    return this._engine.scheduledStartContextTime;
  }

  /** AudioContext time the playing track ends, or null if not known. */
  get playbackEndContextTime(): number | null {
    return this._engine.endTime;
  }

  /** The end time can't be known now (waiting for audio): nothing should be scheduled against it. */
  get endTimePending(): boolean {
    return this._engine.endTimePending;
  }

  /** Whether this track's start and end are trimmed exactly. */
  get gaplessExact(): boolean {
    return this._engine.gaplessExact;
  }

  /** Ready to start at once: a gapless start can be scheduled. */
  get isBufferLoaded(): boolean {
    return this._engine.ready;
  }

  /** Past its start-up, so other downloads (the next track's) won't slow it. */
  get startupSettled(): boolean {
    return this._engine.startupSettled;
  }

  /** What can play without waiting for the network (see TrackInfo.buffered). */
  get buffered(): TimeRange[] {
    return this._engine.buffered;
  }

  /** True once this track has fallen back from streaming to an <audio> element. */
  get streamingFellBack(): boolean {
    return this._fellBack;
  }

  /** The <audio> element, when playing on one. */
  get audio(): HTMLAudioElement | null {
    return this._engine.audio;
  }

  /** Streaming statistics (measurement and debugging), or null. */
  get streamingStats(): Record<string, unknown> | null {
    return this._engine instanceof StreamingEngine ? this._engine.stats : null;
  }

  toInfo(): TrackInfo {
    const info: TrackInfo = {
      index: this.queueRef.indexOf(this),
      key: this.key,
      currentTime: this.currentTime,
      duration: this.duration,
      isPlaying: this.isPlaying,
      isPaused: this.isPaused,
      volume: this._gain?.gain.value ?? this._engine.audio?.volume ?? this.queueRef.volume,
      trackUrl: this.trackUrl,
      playbackType: this.playbackType,
      webAudioLoadingState: this.webAudioLoadingState,
      metadata: this.metadata,
      playbackRate: this.queueRef.playbackRate,
      machineState: this.machineState,
      buffered: this.buffered,
    };
    const streaming = this._engine.streamingInfo();
    if (streaming) info.streaming = streaming;
    else if (this._fellBack) {
      info.streaming = {
        active: false,
        buffering: false,
        positionExact: true,
        gaplessExact: true,
        decoder: null,
      };
    }
    return info;
  }

  // --------------------------------------------------------------------------
  // Progress loop (requestAnimationFrame, or the element's clock without it)
  // --------------------------------------------------------------------------

  startProgressLoop(): void {
    if (this._raf !== null || typeof requestAnimationFrame === 'undefined') return;
    const loop = () => {
      // Null only once it's over: a play() from a progress callback starts no second loop.
      this._raf = this._engine.isPlaying && this._step() ? requestAnimationFrame(loop) : null;
    };
    this._raf = requestAnimationFrame(loop);
  }

  /**
   * An <audio> element's time moved. Animation frames do the reporting while
   * the page shows; in the background (a locked phone) they stop, and this
   * is all that runs.
   * @internal
   */
  _elementProgress(): void {
    if (!this._engine.isPlaying || performance.now() - this._steppedAt < FRAMES_STOPPED_MS) return;
    if (!this._step()) this._stopLoop();
  }

  /** Report progress and ask for what's due. False if that ended the track. */
  private _step(): boolean {
    this._steppedAt = performance.now();
    this.queueRef.onProgress(this, this.toInfo());
    if (this._engine.tick()) return false;
    // Ask for the next transition this many wall-clock seconds before the
    // end, and a crossfade's length earlier still. `remaining` is in track
    // time, which passes at the playback rate.
    const remaining = this.duration - this.currentTime;
    const lead =
      (GAPLESS_SCHEDULE_LOOKAHEAD + (this.queueRef.crossfadeAfter?.(this) ?? 0)) *
      this.queueRef.playbackRate;
    if (!this._notifiedLookahead && !isNaN(remaining) && remaining <= lead) {
      this._notifiedLookahead = true;
      queueMicrotask(() => this.queueRef.onTrackBufferReady(this));
    }
    const dur = this.duration;
    const threshold = isNaN(dur) ? PRELOAD_DELAY : Math.min(dur * 0.2, PRELOAD_DELAY);
    if (!this._notifiedPreload && this.currentTime >= threshold) {
      this._notifiedPreload = true;
      queueMicrotask(() => this.queueRef.onPreloadReady(this));
    }
    return true;
  }

  private _stopLoop(): void {
    if (this._raf !== null) {
      cancelAnimationFrame(this._raf);
      this._raf = null;
    }
  }
}
