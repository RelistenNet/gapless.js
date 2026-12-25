// ---------------------------------------------------------------------------
// Html5Engine — plays a Track on a plain <audio> element.
//
// For HTML5_ONLY, where the queue's tracks share one element (AudioSlot), and
// for a file the streaming engine can't play (see Track._fallBack), on an
// element of its own. The element is not routed through the AudioContext (a
// file that failed CORS would be silent there), so it has no exact end time
// and can't fade: the queue moves on when it ends, with a small gap.
// ---------------------------------------------------------------------------

import type { Track } from '../Track';
import { AudioSlot } from './AudioSlot';
import type { AudioSlotOwner } from './AudioSlot';
import type { PlaybackEngine } from './engine';
import { FilePreload } from './FilePreload';
import type { StreamingTrackInfo, WebAudioLoadingState } from '../types';
import { fromTimeRanges, toClipRanges } from '../utils/ranges';
import type { TimeRange } from '../utils/ranges';

const HAVE_METADATA = 1;

/** Seconds a track plays before the next one downloads, so they don't compete at its start. */
const SETTLE_SECONDS = 5;

export class Html5Engine implements PlaybackEngine, AudioSlotOwner {
  readonly kind = 'HTML5' as const;

  private _playing = false;
  /** Played since its last reset: the element's position is the track's. */
  private _started = false;
  /** Clip time to play from when not started, or while a seek waits for metadata. */
  private _target = 0;
  private _seekPending = false;
  /** Played to the end (or the clip end) since it was last started. */
  private _ended = false;
  /** The file's duration, kept when the element goes to another track. */
  private _fileDuration = NaN;
  /** Counts play() calls, so a promise from an earlier one is ignored. */
  private _plays = 0;
  /** The file downloaded ahead (shared element only). */
  private _file: FilePreload | null = null;
  /** Played SETTLE_SECONDS from _settleFrom, since it was last reset. */
  private _settled = false;
  private _settleFrom = 0;
  /** Buffering ahead of play (see preload). */
  private _primed = false;
  /** Aborted on reset, to drop pending loadedmetadata seeks. */
  private _seekAbort = new AbortController();

  private readonly _slot: AudioSlot;

  /**
   * With `shared`, the queue's one element, taken when this track plays;
   * preload() downloads the file for it. Without (a track that fell back from
   * streaming), an element of its own, which preload() buffers.
   */
  constructor(
    private readonly track: Track,
    private readonly shared: AudioSlot | null = null
  ) {
    this._slot = shared ?? new AudioSlot();
  }

  /** The element it plays on: the queue's, whichever track has it, or its own. */
  get audio(): HTMLAudioElement {
    return this._slot.element;
  }

  private get _owns(): boolean {
    return this._slot.isOwnedBy(this);
  }

  // ---- Element events ----------------------------------------------------------

  onElementEnded(): void {
    if (!this._started) return;
    this._playing = false;
    this._ended = true;
    this.track._engineEnded();
  }

  onElementError(error: MediaError): void {
    if (error.code === 1) return; // aborted: we released it
    if (this._file?.url) {
      // The downloaded copy won't play: the original, from the same place.
      const at = this.currentTime;
      const playing = this._playing;
      this.track.queueRef.onDebug(`[${this.track.key}] preloaded copy failed (code ${error.code})`);
      this._release();
      this._playing = false;
      this._started = false;
      this._target = at;
      if (playing) this.play();
      return;
    }
    this.track.queueRef.onError(
      new Error(
        `HTML5 audio error on track ${this.track.key} (code ${error.code}): ${error.message || 'unknown'}`
      )
    );
  }

  /**
   * The element's own clock, a few times a second. It runs in the background,
   * where animation frames stop: progress and a clip's end go by it there.
   */
  onElementTime(): void {
    if (!this.tick()) this.track._elementProgress();
  }

  onElementLost(): void {
    this._target = this.currentTime;
    this._fileDuration = this.audio.duration;
    this._playing = false;
    this._started = false;
    this._dropPendingSeek();
  }

  // ---- PlaybackEngine ------------------------------------------------------------

  play(): void {
    if (this._playing && !this.audio.paused) return;
    const fresh = this._attachSrc();
    if (this.audio.preload !== 'auto') this.audio.preload = 'auto';
    this.audio.playbackRate = this.track.queueRef.playbackRate;
    const target = this.track.clipStart + this._target;
    if (!this._settled) this._settleFrom = this._target;
    if (!this._started || this._seekPending) {
      // A new source starts at 0 by itself.
      if (fresh ? target > 0 : Math.abs(this.audio.currentTime - target) > 0.01) {
        this._seekElement(this._target, false);
      }
    }
    this._started = true;
    this._playing = true;
    this._ended = false;
    const attempt = ++this._plays;
    const promise = this.audio.play();
    promise?.catch((err: unknown) => {
      if (attempt !== this._plays || !this._owns) return; // superseded
      if (err instanceof Error && err.name === 'NotAllowedError') {
        // Blocked before a sound was made: as if play() had never been
        // called. The element stops buffering; the position is kept.
        this._target = this.currentTime;
        this._playing = false;
        this._started = false;
        this._release();
        this.track._playBlocked();
      } else if (err instanceof Error && err.name === 'AbortError') {
        // Browser aborted: the element recovers on the next play().
      } else if (err instanceof Error && err.name === 'NotSupportedError' && this._file?.url) {
        // The downloaded copy won't play: its error event brings in the original.
      } else {
        this.track.queueRef.onError(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  pause(): void {
    this._target = this.currentTime;
    this._playing = false;
    if (this._owns) this.audio.pause();
  }

  seek(clipTime: number): void {
    this._target = clipTime;
    if (!this._settled) this._settleFrom = clipTime;
    if (this._started) this._seekElement(clipTime, true);
  }

  /**
   * Get the track ready ahead of play. On the shared element, which another
   * track is using, that's downloading the file. An element of its own starts
   * buffering from where it will play (once: a second load would throw away
   * what it has buffered).
   */
  preload(): void {
    if (this._started) return;
    if (this.shared) {
      this._file ??= new FilePreload(this.track.sourceUrl, (msg) =>
        this.track.queueRef.onDebug(`[${this.track.key}] ${msg}`)
      );
      return;
    }
    if (this._primed) return;
    this._primed = true;
    this._attachSrc();
    if (this.audio.preload !== 'auto') this.audio.preload = 'auto';
    if (this.track.clipStart + this._target > 0) this._seekElement(this._target, true);
    else this.audio.load();
  }

  /** Let go of what was loaded ahead (it left the preload window). */
  unload(): boolean {
    if (this._started || !(this._primed || this._file)) return false;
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
    if (this._owns || !this.shared) this.audio.volume = volume;
  }

  setPlaybackRate(rate: number): void {
    if (this._owns) this.audio.playbackRate = rate;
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
    return this._owns ? this.audio.duration : this._fileDuration;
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
  readonly buffering = false;

  /** On the shared element, the next file waits until this one has played a little. */
  get startupSettled(): boolean {
    return !this.shared || this._settled;
  }

  get buffered(): TimeRange[] {
    if (!this._owns) return [];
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
    if (this.shared && !this._settled && this._playing && !this._seekPending) {
      if (this.currentTime - this._settleFrom >= SETTLE_SECONDS) {
        this._settled = true;
        queueMicrotask(() => this.track.queueRef.onPreloadReady(this.track));
      }
    }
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
    this._settled = false;
    this._dropPendingSeek();
    if (!this._owns) return;
    // Not once ended: the next track takes the element over in this same turn.
    if (!this.audio.ended) this.audio.pause();
    // The shared element is about to be given another source: a seek now would
    // start a request. play() seeks if this track plays on it again.
    if (!this.shared) this.audio.currentTime = this.track.clipStart;
  }

  private _dropPendingSeek(): void {
    this._seekPending = false;
    this._seekAbort.abort();
    this._seekAbort = new AbortController();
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
   * Stop what is loading or loaded, without an error event. The element (if
   * this track has it) loses its source and isn't given it back here:
   * Firefox starts a request when src is assigned after load(), even with
   * preload="none" (a GET per track when a queue is replaced). _attachSrc
   * gives it back when it is next used.
   */
  private _release(): void {
    this._primed = false;
    this._dropPendingSeek();
    if (this._owns) this._fileDuration = this.audio.duration;
    this._slot.clear(this);
    this._file?.dispose();
    this._file = null;
  }

  /** Take the element, with this track's source. Returns whether it was newly given it. */
  private _attachSrc(): boolean {
    if (!this._slot.claim(this)) return false;
    // A download still going would compete with the element's own.
    if (this._file && !this._file.url) {
      this._file.dispose();
      this._file = null;
    }
    this.audio.src = this._file?.url ?? this.track.sourceUrl;
    this.audio.volume = this.track.queueRef.volume;
    return true;
  }
}
