// ---------------------------------------------------------------------------
// Html5Engine — plays a Track on a plain <audio> element.
//
// For HTML5_ONLY, and for a file the streaming engine can't play (see
// Track._fallBack). The element is not routed through the AudioContext (a
// file that failed CORS would be silent there), so it has no exact end time
// and can't fade: the queue moves on when it ends, with a small gap.
// ---------------------------------------------------------------------------

import type { Track } from '../Track';
import type { PlaybackEngine } from './engine';
import type { StreamingTrackInfo, WebAudioLoadingState } from '../types';
import { fromTimeRanges, toClipRanges } from '../utils/ranges';
import type { TimeRange } from '../utils/ranges';

const HAVE_METADATA = 1;

export class Html5Engine implements PlaybackEngine {
  readonly kind = 'HTML5' as const;
  readonly audio: HTMLAudioElement;

  private _playing = false;
  /** Played since its last reset: the element's position is the track's. */
  private _started = false;
  /** Clip time to play from when not started, or while a seek waits for metadata. */
  private _target = 0;
  private _seekPending = false;
  /** Played to the end (or the clip end) since it was last started. */
  private _ended = false;
  /** A release took the element's src; _attachSrc gives it back on next use. */
  private _srcDetached = false;
  /** Buffering ahead of play (see preload). */
  private _primed = false;
  /** Aborted on reset, to drop pending loadedmetadata seeks. */
  private _seekAbort = new AbortController();

  /**
   * `prime`: preload() buffers the element ahead of play. For a track that
   * fell back from streaming (it was to be ready, and now starts cold
   * otherwise); not in HTML5_ONLY, which preloads nothing.
   */
  constructor(
    private readonly track: Track,
    volume: number,
    private readonly prime = false
  ) {
    const a = new Audio();
    a.preload = 'none';
    a.src = track.sourceUrl;
    a.volume = volume;
    a.controls = false;
    a.onerror = () => {
      const code = a.error?.code;
      if (code === 1) return; // aborted: we released it
      const msg = a.error?.message ?? 'unknown';
      track.queueRef.onError(
        new Error(`HTML5 audio error on track ${track.key} (code ${code}): ${msg}`)
      );
    };
    a.onended = () => {
      if (!this._started) return;
      this._playing = false;
      this._ended = true;
      track._engineEnded();
    };
    // The element has no exact stop time, so a clip ending before the file
    // does is ended by polling: tick() from the progress loop, plus
    // timeupdate for background tabs (where rAF doesn't run).
    if (track.clipEnd !== null) a.ontimeupdate = () => this.tick();
    this.audio = a;
  }

  play(): void {
    if (this._playing && !this.audio.paused) return;
    this._attachSrc();
    if (this.audio.preload !== 'auto') this.audio.preload = 'auto';
    this.audio.playbackRate = this.track.queueRef.playbackRate;
    const target = this.track.clipStart + this._target;
    if (!this._started || this._seekPending) {
      if (target > 0 && Math.abs(this.audio.currentTime - target) > 0.01) {
        this._seekElement(this._target, false);
      }
    }
    this._started = true;
    this._playing = true;
    this._ended = false;
    const promise = this.audio.play();
    promise?.catch((err: unknown) => {
      if (err instanceof Error && err.name === 'NotAllowedError') {
        // Blocked before a sound was made: as if play() had never been
        // called. The element stops buffering; the position is kept.
        this._playing = false;
        this._started = false;
        this._release();
        this.track._playBlocked();
      } else if (err instanceof Error && err.name === 'AbortError') {
        // Browser aborted: the element recovers on the next play().
      } else {
        this.track.queueRef.onError(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  pause(): void {
    this._target = this.currentTime;
    this._playing = false;
    this.audio.pause();
  }

  seek(clipTime: number): void {
    this._target = clipTime;
    if (this._started) this._seekElement(clipTime, true);
  }

  /**
   * Start the element buffering from where it will play (once: a second
   * load would throw away what it has buffered). Only when made to prime.
   */
  preload(): void {
    if (!this.prime || this._started || this._primed) return;
    this._primed = true;
    this._attachSrc();
    if (this.audio.preload !== 'auto') this.audio.preload = 'auto';
    if (this.track.clipStart + this._target > 0) this._seekElement(this._target, true);
    else this.audio.load();
  }

  /** Stop buffering ahead (it left the preload window). */
  unload(): boolean {
    if (!this._primed || this._started) return false;
    this._release();
    return true;
  }

  activate(): void {
    this._reset();
  }

  deactivate(): void {
    this._reset();
  }

  destroy(): void {
    this._playing = false;
    this._release(); // stop any download the element still has going
  }

  setVolume(volume: number): void {
    this.audio.volume = volume;
  }

  setPlaybackRate(rate: number): void {
    this.audio.playbackRate = rate;
  }

  scheduleStart(): boolean {
    return false;
  }

  cancelScheduledStart(): void {}

  takeOverScheduledStart(): void {}

  readonly scheduledStartContextTime = null;

  get seekTarget(): number {
    return this._target;
  }

  get currentTime(): number {
    if (!this._started || this._seekPending) return this._target;
    // Before the element has seeked to clipStart it reads below it.
    return Math.max(0, this.audio.currentTime - this.track.clipStart);
  }

  get fileDuration(): number {
    return this.audio.duration;
  }

  get isPlaying(): boolean {
    return this._playing;
  }

  /** The element's own state once started: a pause from outside (the OS, a headset) shows. */
  get isPaused(): boolean {
    return this._started ? this.audio.paused : !this._playing;
  }

  readonly ready = false;
  readonly loadingState: WebAudioLoadingState = 'NONE';

  get machineState(): string {
    return this._started && !this._ended ? 'html5' : 'idle';
  }

  readonly endTime = null;
  readonly endTimePending = false;
  readonly gaplessExact = true;
  readonly startupSettled = true;
  readonly buffering = false;

  get buffered(): TimeRange[] {
    return toClipRanges(
      fromTimeRanges(this.audio.buffered),
      this.track.clipStart,
      this.track.duration
    );
  }

  get trackUrl(): string {
    return this.track.sourceUrl;
  }

  /** End a clip once the element reaches clipEnd. */
  tick(): boolean {
    const end = this.track.clipEnd;
    if (end === null || !this._playing || this.audio.currentTime < end) return false;
    this.track.queueRef.onDebug(
      `clip end reached on HTML5 track=${this.track.key} audioTime=${this.audio.currentTime.toFixed(3)} clipEnd=${end}`
    );
    this.audio.pause();
    this._playing = false;
    this._ended = true;
    this.track._engineEnded();
    return true;
  }

  streamingInfo(): StreamingTrackInfo | undefined {
    return undefined;
  }

  // ---- Element -----------------------------------------------------------------

  private _reset(): void {
    this._playing = false;
    this._started = false;
    this._ended = false;
    this._target = 0;
    this._seekPending = false;
    this.audio.pause();
    this._seekAbort.abort();
    this._seekAbort = new AbortController();
    if (!this._srcDetached) this.audio.currentTime = this.track.clipStart;
  }

  private _seekElement(clipTime: number, load: boolean): void {
    if (!isFinite(clipTime)) return;
    this._attachSrc();
    const target = this.track.clipStart + clipTime;
    if (this.audio.preload !== 'auto') this.audio.preload = 'auto';
    if (this.audio.readyState >= HAVE_METADATA) {
      this._seekPending = false;
      this.audio.currentTime = target;
      return;
    }
    this._seekPending = true;
    this.audio.addEventListener(
      'loadedmetadata',
      () => {
        this._seekPending = false;
        this.audio.currentTime = target;
      },
      { once: true, signal: this._seekAbort.signal }
    );
    if (load) this.audio.load();
  }

  /**
   * Stop the element's download without an error event: drop its source
   * (which aborts the fetch) and put it back unloaded, so the next play()
   * starts it fresh.
   */
  private _release(): void {
    this._primed = false;
    this.audio.pause();
    this._seekPending = false;
    this._seekAbort.abort();
    this._seekAbort = new AbortController();
    this.audio.preload = 'none';
    this.audio.removeAttribute('src');
    this.audio.load();
    // Not given its src back here: Firefox starts a request when src is
    // assigned after load(), even with preload="none" (a GET per track when
    // a queue is replaced). _attachSrc gives it back when it is next used.
    this._srcDetached = true;
  }

  private _attachSrc(): void {
    if (!this._srcDetached) return;
    this._srcDetached = false;
    this.audio.src = this.track.sourceUrl;
  }
}
