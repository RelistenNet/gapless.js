// ---------------------------------------------------------------------------
// Queue — public API class: the play order, the current track, transitions
// ---------------------------------------------------------------------------

import { getAudioContext, resumeAudioContext as _resumeAudioContext } from './utils/audioContext';
import {
  setupMediaSession,
  updateMediaSessionMetadata,
  updateMediaSessionPlaybackState,
  updateMediaSessionPositionState,
} from './utils/mediaSession';
import { AudioSlot } from './engines/AudioSlot';
import { Track, normalizeClip } from './Track';
import { prewarmDecoders } from './streaming/decoders';
import type { TrackQueueRef } from './Track';
import { throttle } from './utils/throttle';
import type {
  GaplessOptions,
  AddTrackOptions,
  Entry,
  Position,
  QueueChange,
  QueueSnapshot,
  RepeatMode,
  TrackInfo,
  TrackMetadata,
  PlaybackMethod,
  PlaybackType,
  QueueStatus,
} from './types';

/** How fast the output fades when the page is going away (see _onPageHide). */
const UNLOAD_FADE_SEC = 0.025;
/** A crossfade shorter than this is played as a gapless cut instead. */
const MIN_CROSSFADE_SEC = 0.1;
/** How far a fade in progress tolerates its end time moving before it is redone. */
const FADE_DRIFT_SEC = 0.25;
/** How far ahead of now a crossfade can start, so both ramps are in the future. */
const CROSSFADE_LEAD_SEC = 0.05;

/** Whether a track still plays what `e` describes (same file, same clip). */
function sameSource(t: Track, e: Entry): boolean {
  return t.sourceUrl === e.url && t.clipStart === (e.start ?? 0) && t.clipEnd === (e.end ?? null);
}

function assertCrossfade(seconds: number | undefined): void {
  if (seconds !== undefined && !(seconds >= 0 && isFinite(seconds))) {
    throw new Error(`gapless: crossfade must be a finite number >= 0 (got ${seconds})`);
  }
}

/**
 * Lazy singleton Blob URL for the media session anchor's sound: 10 seconds of
 * a constant DC offset at -66 dBFS.
 * Chrome requires a media element with >= 5 s intrinsic duration to treat it
 * as a "controllable" media session. Firefox gives media keys only to media
 * that's audible: a sample louder than -72 dBFS (its AudibilityMonitor). Pure
 * silence never is, so the offset sits just above that; speakers and DACs
 * don't reproduce DC, so nothing is heard. 8 kHz mono 16-bit: ~160 KB.
 * @internal Exported for tests.
 */
export const ANCHOR_LEVEL = 16 / 32768; // -66 dBFS
let _silentWavUrl: string | null = null;
export function silentWav(): ArrayBuffer {
  const sampleRate = 8000;
  const numSamples = sampleRate * 10;
  const dataBytes = numSamples * 2;
  const fileSize = 44 + dataBytes;
  const buffer = new ArrayBuffer(fileSize);
  const view = new DataView(buffer);

  const writeStr = (off: number, s: string) => {
    for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i));
  };
  writeStr(0, 'RIFF');
  view.setUint32(4, fileSize - 8, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true); // fmt chunk size
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true); // byte rate
  view.setUint16(32, 2, true); // block align
  view.setUint16(34, 16, true); // 16 bits per sample
  writeStr(36, 'data');
  view.setUint32(40, dataBytes, true);
  const level = Math.round(ANCHOR_LEVEL * 32768);
  for (let i = 0; i < numSamples; i++) view.setInt16(44 + i * 2, level, true);
  return buffer;
}

function getSilentWavUrl(): string {
  _silentWavUrl ??= URL.createObjectURL(new Blob([silentWav()], { type: 'audio/wav' }));
  return _silentWavUrl;
}

export class Queue implements TrackQueueRef {
  private _tracks: Track[] = [];
  /**
   * idle: nothing started (or the list emptied). playing / paused: a current
   * track, playing or not. ended: the last track finished.
   */
  private _status: QueueStatus = 'idle';
  /** The current track (by reference: its position belongs to _tracks). */
  private _current: Track | null = null;
  /** A transition is running: events it raises wait their turn (see _transition). */
  private _inTransition = false;
  /** destroy() was called: nothing moves any more (media keys included). */
  private _destroyed = false;
  private readonly _pendingTransitions: Array<() => void> = [];
  private _wasPlaying = false;

  private readonly _onProgress?: (info: TrackInfo) => void;
  private readonly _onEnded?: () => void;
  private readonly _onPlayNextTrack?: (info: TrackInfo) => void;
  private readonly _onPlayPreviousTrack?: (info: TrackInfo) => void;
  private readonly _onStartNewTrack?: (info: TrackInfo) => void;
  private readonly _onError?: (error: Error) => void;
  private readonly _onPlayBlocked?: () => void;
  private readonly _onDebug?: (msg: string) => void;
  private readonly _onBuffering?: (buffering: boolean, info: TrackInfo) => void;
  private readonly _streamingOptions: NonNullable<GaplessOptions['streaming']>;

  readonly playbackMethod: PlaybackMethod;
  /** The one element HTML5_ONLY plays on (see AudioSlot). */
  readonly audioSlot = new AudioSlot();

  private _volume: number;
  private _repeat: RepeatMode;
  private _crossfade: number;
  private readonly _changeListeners = new Set<(change: QueueChange) => void>();
  /** Bumped on every structural edit; with currentKey and repeat, decides when onChange fires. */
  private _orderVersion = 0;
  /** Counter for generated keys; see _newKey. */
  private _keySeq = 0;
  private _changePending = false;
  private _lastChange: { version: number; currentKey: string | null; repeat: RepeatMode } | null =
    null;
  private _preloadNumTracks: number;
  private _playbackRate: number;

  /** Silent looping element that keeps the browser's MediaSession anchor alive. */
  private _mediaSessionAnchor: HTMLAudioElement | null = null;

  /**
   * The track with a pre-scheduled gapless start, or null. Held by reference,
   * not index, so reordering the queue can't make it point at another track.
   */
  private _scheduledNext: Track | null = null;
  /**
   * What the scheduled transition was timed against: the current track's end
   * time and backend, and the fade asked for. A reschedule that would come
   * out the same keeps it (see _rescheduleGapless).
   */
  private _scheduledFor: {
    endTime: number;
    start: number;
    type: PlaybackType;
    want: number;
  } | null = null;

  /** The scheduled track, if it reported its end before it became current. */
  private _scheduledEndedEarly: Track | null = null;
  /**
   * Closing the tab destroys the AudioContext mid-waveform, which clicks. A
   * page can't delay its unload, so this is best effort: ramp every track to
   * silence over a few milliseconds, which helps whenever the browser renders
   * a little longer while it tears the page down.
   */
  private _onPageHide = (): void => {
    for (const t of this._tracks) t.fadeOutForUnload(UNLOAD_FADE_SEC);
  };

  /** pagehide also fires for the back/forward cache: a restored page gets its volume back. */
  private _onPageShow = (e: Event): void => {
    if (!(e as PageTransitionEvent).persisted) return;
    for (const t of this._tracks) t.setVolume(this._volume);
  };

  /** @internal Index of the scheduled track (debugging and tests). */
  get _scheduledNextIndex(): number | null {
    return this._scheduledNext ? this._tracks.indexOf(this._scheduledNext) : null;
  }
  set _scheduledNextIndex(index: number | null) {
    this._scheduledNext = index === null ? null : (this._tracks[index] ?? null);
  }

  private _throttledUpdatePositionState = throttle(
    (duration: number, currentTime: number, playbackRate: number) =>
      updateMediaSessionPositionState(duration, currentTime, playbackRate),
    1000
  );

  constructor(options: GaplessOptions = {}) {
    const {
      tracks = [],
      onProgress,
      onEnded,
      onPlayNextTrack,
      onPlayPreviousTrack,
      onStartNewTrack,
      onError,
      onPlayBlocked,
      onDebug,
      onBuffering,
      streaming,
      playbackMethod: requestedMethod = 'STREAMING',
      trackMetadata = [],
      volume: initialVolume = 1,
      preloadNumTracks = 1,
      playbackRate: initialPlaybackRate = 1,
      repeat = 'off',
      crossfade = 0,
    } = options;
    this._repeat = repeat;
    assertCrossfade(crossfade);
    this._crossfade = crossfade;

    this._volume = Math.min(1, Math.max(0, initialVolume));
    this._preloadNumTracks = Math.max(0, preloadNumTracks);
    this._playbackRate = Math.min(4, Math.max(0.25, initialPlaybackRate));
    // Anything but HTML5_ONLY streams (an old 'HYBRID' from plain JS included).
    const playbackMethod: PlaybackMethod =
      requestedMethod === 'HTML5_ONLY' ? 'HTML5_ONLY' : 'STREAMING';
    this.playbackMethod = playbackMethod;
    this._onBuffering = onBuffering;
    this._streamingOptions = streaming ?? {};
    if (playbackMethod === 'STREAMING') {
      // Streaming plays at rate 1 only.
      if (this._playbackRate !== 1) {
        onDebug?.(`STREAMING plays at rate 1: playbackRate ${this._playbackRate} ignored`);
      }
      this._playbackRate = 1;
      // Decoders ready before the first play (the WASM one is a download).
      void prewarmDecoders().catch(() => {});
    }
    this._onProgress = onProgress;
    this._onEnded = onEnded;
    this._onPlayNextTrack = onPlayNextTrack;
    this._onPlayPreviousTrack = onPlayPreviousTrack;
    this._onStartNewTrack = onStartNewTrack;
    this._onError = onError;
    this._onPlayBlocked = onPlayBlocked;
    this._onDebug = onDebug;

    if (typeof window !== 'undefined') {
      window.addEventListener('pagehide', this._onPageHide);
      window.addEventListener('pageshow', this._onPageShow);
    }

    this._tracks = tracks.map((url, i) =>
      this._newTrack({
        trackUrl: url,
        queue: this,
        key: `gapless-${++this._keySeq}`,
        metadata: trackMetadata[i],
      })
    );

    this._current = this._tracks[0] ?? null;
    this._afterTransition();
    setupMediaSession(this._mediaSessionHandlers);
  }

  private readonly _mediaSessionHandlers = {
    onPlay: () => this.play(),
    onPause: () => {
      if (this._status === 'playing') this.pause();
    },
    onNext: () => this.next(),
    onPrevious: () => this.previous(),
    onSeek: (t: number) => this.seek(t),
  };

  /** Point the OS media controls and metadata at this queue. */
  private _claimMediaSession(): void {
    setupMediaSession(this._mediaSessionHandlers);
    const cur = this._currentTrack;
    if (cur) updateMediaSessionMetadata(cur.metadata);
  }

  // --------------------------------------------------------------------------
  // Public API
  // --------------------------------------------------------------------------

  play(): void {
    if (!this._currentTrack) return;
    this._transition(() => this._play());
  }

  pause(): void {
    this._transition(() => this._pause());
  }

  togglePlayPause(): void {
    if (this._status === 'playing') {
      this.pause();
    } else {
      this.play();
    }
  }

  next(): void {
    const cur = this._currentTrack;
    if (!cur || this._nextOf(cur) === null) return;

    this._transition(() => this._skip('next'));
  }

  previous(): void {
    const ct = this._currentTrack;
    if (ct && ct.currentTime > 8) {
      this.seek(0);
      return;
    }

    this._transition(() => this._skip('previous'));
  }

  gotoTrack(index: number, playImmediately = false, startTime?: number): void {
    const track = this._tracks[index];
    if (!track) return;
    this.onDebug(
      `gotoTrack(${index} = ${track.key}, playImmediately=${playImmediately}, startTime=${startTime}) queueState=${this._status} current=${this.currentKey}`
    );
    this._transition(() => this._goto(track, playImmediately, startTime));
  }

  seek(time: number): void {
    this._transition(() => this._seek(time));
  }

  setVolume(volume: number): void {
    const clamped = Math.min(1, Math.max(0, volume));
    this._volume = clamped;
    for (const track of this._tracks) track.setVolume(clamped);
  }

  setPlaybackRate(rate: number): void {
    if (this.playbackMethod === 'STREAMING') {
      // Streaming plays at rate 1 only: the rate stays 1.
      if (rate !== 1) this.onDebug(`STREAMING plays at rate 1: setPlaybackRate(${rate}) ignored`);
      return;
    }
    // HTML5_ONLY: nothing is scheduled, so the current element is all that changes.
    const clamped = Math.min(4, Math.max(0.25, rate));
    this._playbackRate = clamped;
    this._currentTrack?.setPlaybackRate(clamped);
  }

  addTrack(url: string, options: AddTrackOptions = {}): void {
    if (options.key !== undefined) this._assertUniqueKeys([options.key], true);
    normalizeClip(options.start, options.end);
    assertCrossfade(options.crossfade);
    const metadata = options.metadata ?? ({} as TrackMetadata);
    const track = this._newTrack({
      trackUrl: url,
      queue: this,
      key: options.key ?? this._newKey(),
      metadata,
      start: options.start,
      end: options.end,
      crossfade: options.crossfade,
    });
    this._tracks.push(track);
    this._orderVersion++;
    this._transition(() => this._listChanged(this._currentTrack ?? track));
    // Appending can change what plays next: on the last track it becomes the
    // new entry, and under repeat 'all' that replaces a scheduled wrap to 0.
    this._rescheduleIfNextChanged();
  }

  removeTrack(index: number): void {
    if (index < 0 || index >= this._tracks.length) return;
    const removed = this._tracks[index];
    // Cancel its transition first: that also undoes the outgoing fade.
    if (this._scheduledNext === removed) this._cancelScheduledGapless();
    removed.destroy();
    this._tracks.splice(index, 1);
    this._orderVersion++;
    // If it was current, the track that took its place plays next (or, if it
    // was last, the one before it).
    const successor = this._tracks[index] ?? this._tracks[index - 1] ?? null;
    this._transition(() => this._removed(removed, successor));
  }

  // --------------------------------------------------------------------------
  // Key-based API
  // --------------------------------------------------------------------------

  /**
   * Replace the list, reconciling by key. Tracks whose key survives keep their
   * decoded buffers and in-flight preloads. If the current track's key
   * survives it keeps playing, untouched; otherwise playback moves to
   * `startKey` (or the first entry).
   *
   * A surviving key takes its entry's new `crossfade`. One whose source
   * changed (`url`, `start` or `end`) is rebuilt, except the playing entry,
   * which keeps playing what it was.
   */
  setEntries(
    entries: readonly Entry[],
    opts: { startKey?: string; startTime?: number; play?: boolean } = {}
  ): void {
    this._assertUniqueKeys(
      entries.map((e) => e.key),
      false
    );
    this._assertValidClips(entries);
    const byKey = new Map(this._tracks.map((t) => [t.key, t]));
    const cur = this._currentTrack;
    let fadeChanged = false;
    const next = entries.map((e) => {
      const old = byKey.get(e.key);
      if (!old || (old !== cur && !sameSource(old, e))) return this._createTrack(e);
      const fade = e.crossfade ?? null;
      if (fade !== old.crossfadeIn) {
        old.setCrossfadeIn(fade);
        fadeChanged = true;
      }
      return old;
    });
    const kept = new Set(next);

    if (cur && kept.has(cur)) {
      for (const t of this._tracks) if (!kept.has(t)) this._dropTrack(t);
      this._applyOrder(next);
      // A fade into the next entry changed: redo (or now try) its transition.
      if (fadeChanged && this.isPlaying) this._rescheduleGapless(cur);
      return;
    }

    // The current track is gone (or there wasn't one): rebuild around the new
    // start. Deactivate before dropping so the old track stops cleanly.
    this._cancelScheduledGapless();
    cur?.deactivate();
    for (const t of this._tracks) if (!kept.has(t)) this._dropTrack(t);
    this._tracks = next;
    this._orderVersion++;
    const start =
      (opts.startKey ? next.find((t) => t.key === opts.startKey) : undefined) ?? next[0] ?? null;
    const play = opts.play ?? this.isPlaying;
    this._transition(() => this._listChanged(start));
    if (!start) return;
    this._transition(() => this._goto(start, play, opts.startTime));
  }

  /** Insert entries after a key, after the current entry, or at either end. */
  insert(entries: readonly Entry[], position: Position = { after: 'end' }): void {
    this._assertUniqueKeys(
      entries.map((e) => e.key),
      true
    );
    this._assertValidClips(entries);
    const at = this._insertionIndex(position);
    if (at === -1) return;
    const next = [...this._tracks];
    next.splice(at, 0, ...entries.map((e) => this._createTrack(e)));
    this._applyOrder(next);
  }

  /** Move an entry. Moving the current entry never interrupts it. */
  move(key: string, position: Position): void {
    const from = this._indexOfKey(key);
    if (from === -1 || position.after === key) return;
    const next = [...this._tracks];
    const [track] = next.splice(from, 1);
    const anchor = this._insertionIndexIn(next, position);
    if (anchor === -1) return;
    next.splice(anchor, 0, track);
    this._applyOrder(next);
  }

  /** Remove an entry by key. Removing the current entry advances. */
  remove(key: string): void {
    const i = this._indexOfKey(key);
    if (i !== -1) this.removeTrack(i);
  }

  /** Jump to an entry by key. */
  goto(key: string, opts: { play?: boolean; startTime?: number } = {}): void {
    const i = this._indexOfKey(key);
    if (i !== -1) this.gotoTrack(i, opts.play ?? false, opts.startTime);
  }

  /**
   * 'all' loops the whole list (gaplessly, across the wrap). 'one' restarts
   * the current entry when it ends; that restart is not sample-gapless.
   */
  setRepeat(mode: RepeatMode): void {
    if (mode === this._repeat) return;
    this._repeat = mode;
    this._rescheduleIfNextChanged();
    this._emitChange();
  }

  get repeat(): RepeatMode {
    return this._repeat;
  }

  /**
   * Default crossfade (seconds) between tracks, for entries that don't set
   * their own `crossfade`. 0 (the default) keeps transitions gapless.
   */
  setCrossfade(seconds: number): void {
    assertCrossfade(seconds);
    if (seconds === this._crossfade) return;
    this._crossfade = seconds;
    // A transition already scheduled was timed for the old length.
    const cur = this._currentTrack;
    if (!cur) return;
    if (this._scheduledNext && this._scheduledNext.crossfadeIn === null) {
      this._cancelScheduledGapless();
    }
    // With nothing scheduled (before or now) try: the lookahead may have
    // passed already, and a fade can start a transition a cut couldn't.
    if (this.isPlaying && !this._scheduledNext) this._tryScheduleGapless(cur);
  }

  get crossfade(): number {
    return this._crossfade;
  }

  /** A plain-data copy of the queue, for persisting and `restore()`. */
  snapshot(): QueueSnapshot {
    const cur = this._currentTrack;
    return {
      entries: this._tracks.map((t) => ({
        key: t.key,
        url: t.sourceUrl,
        metadata: t.metadata,
        ...(t.clipStart > 0 ? { start: t.clipStart } : {}),
        ...(t.clipEnd !== null ? { end: t.clipEnd } : {}),
        ...(t.crossfadeIn !== null ? { crossfade: t.crossfadeIn } : {}),
      })),
      currentKey: cur?.key ?? null,
      currentTime: cur ? cur.currentTime : 0,
      repeat: this._repeat,
    };
  }

  /**
   * Rebuild the queue from a snapshot and move to its position. Meant for a
   * fresh or stopped queue (e.g. after a reload): unlike setEntries, it always
   * seeks to the snapshot's time, even if its current entry is already current.
   */
  restore(snapshot: QueueSnapshot, opts: { play?: boolean } = {}): void {
    this.setRepeat(snapshot.repeat);
    const play = opts.play ?? false;
    const current = this._currentTrack;
    const keptCurrent = !!current && snapshot.entries.some((e) => e.key === current.key);
    this.setEntries(snapshot.entries, {
      startKey: snapshot.currentKey ?? undefined,
      startTime: snapshot.currentTime || undefined,
      play,
    });
    // setEntries keeps a surviving current track where it is, ignoring
    // startKey and startTime; restore always moves to the saved position.
    if (keptCurrent && snapshot.currentKey) {
      this.goto(snapshot.currentKey, { play, startTime: snapshot.currentTime });
    }
  }

  /**
   * Listen for changes to the order, the current entry or the repeat mode.
   * Not called for progress, play/pause or seeks. Called in a microtask after
   * the edit, once per edit, with the final state. Returns an unsubscribe function.
   */
  onChange(listener: (change: QueueChange) => void): () => void {
    // Nothing is tracked while nobody listens, so the first listener sets the
    // baseline: it hears about changes from now on, not about the past.
    if (this._changeListeners.size === 0) {
      this._lastChange = {
        version: this._orderVersion,
        currentKey: this.currentKey,
        repeat: this._repeat,
      };
    }
    this._changeListeners.add(listener);
    return () => this._changeListeners.delete(listener);
  }

  get keys(): string[] {
    return this._tracks.map((t) => t.key);
  }

  get currentKey(): string | null {
    return this._currentTrack?.key ?? null;
  }

  resumeAudioContext(): Promise<void> {
    return _resumeAudioContext();
  }

  destroy(): void {
    if (typeof window !== 'undefined') {
      window.removeEventListener('pagehide', this._onPageHide);
      window.removeEventListener('pageshow', this._onPageShow);
    }
    this._stopMediaSessionAnchor();
    this._mediaSessionAnchor = null;
    this._destroyed = true;
    this._cancelScheduledGapless();
    for (const track of this._tracks) track.destroy();
    this._tracks = [];
    this._current = null;
    this._status = 'idle';
    this._pendingTransitions.length = 0;
    this._changeListeners.clear();
  }

  // --------------------------------------------------------------------------
  // Getters
  // --------------------------------------------------------------------------

  get currentTrack(): TrackInfo | undefined {
    return this._currentTrack?.toInfo();
  }

  /** Position of the current track in play order (0 when the queue is empty). */
  get currentTrackIndex(): number {
    const cur = this._currentTrack;
    return cur ? Math.max(0, this._tracks.indexOf(cur)) : 0;
  }

  get tracks(): readonly TrackInfo[] {
    return this._tracks.map((t) => t.toInfo());
  }

  get isPlaying(): boolean {
    return this._status === 'playing';
  }

  get isPaused(): boolean {
    return this._status === 'paused';
  }

  get volume(): number {
    return this._volume;
  }

  get preloadNumTracks(): number {
    return this._preloadNumTracks;
  }

  set preloadNumTracks(value: number) {
    this._preloadNumTracks = Math.max(0, value);
    if (this.isPlaying) {
      this._preloadAhead(this._currentTrack);
    } else {
      this._unloadOutsideWindow(this._currentTrack);
    }
  }

  get playbackRate(): number {
    return this._playbackRate;
  }

  /** idle, playing, paused or ended (see QueueStatus). */
  get status(): QueueStatus {
    return this._status;
  }

  // --------------------------------------------------------------------------
  // TrackQueueRef — called by Track instances
  // --------------------------------------------------------------------------

  onTrackEnded(track: Track): void {
    this.onDebug(
      `onTrackEnded track=${track.key} queueState=${this._status} current=${this.currentKey}`
    );
    if (track !== this._current) {
      // An incoming track can end before its handoff; remember it for then.
      if (track === this._scheduledNext) this._scheduledEndedEarly = track;
      return;
    }

    this._transition(() => this._trackEnded());
  }

  onTrackBufferReady(track: Track): void {
    if (!this._owns(track)) return;
    this._transition(() => this._trackLoaded(track));
  }

  onProgress(track: Track, info: TrackInfo): void {
    if (track !== this._currentTrack) return;
    if (!isNaN(info.duration)) {
      this._throttledUpdatePositionState(info.duration, info.currentTime, this._playbackRate);
    }
    this._onProgress?.(info);
  }

  onError(error: Error): void {
    this._onError?.(error);
  }

  onPlayBlocked(): void {
    this._transition(() => this._pause());
    this._onPlayBlocked?.();
  }

  onPreloadReady(track: Track): void {
    if (track !== this._currentTrack) return;
    this._preloadAhead(track);
  }

  indexOf(track: Track): number {
    return this._tracks.indexOf(track);
  }

  /** A track's end time moved (stall, resume, true end known, fallback). Redo its transition. */
  onEndTimeChanged(track: Track): void {
    if (track === this._currentTrack && this.isPlaying) {
      this.onDebug(`end time of ${track.key} changed: rescheduling its transition`);
      this._rescheduleGapless(track);
    } else if (
      track === this._scheduledNext &&
      (track.playbackType !== 'WEBAUDIO' || !track.hasScheduledStart)
    ) {
      // The incoming track can't keep its start (it fell back): schedule
      // again. Any other change to its end (its length becoming known)
      // leaves its start, which may already be audible, alone.
      this._cancelScheduledGapless();
      if (this.isPlaying) this._tryScheduleGapless(this._currentTrack);
    }
  }

  onBuffering(track: Track, buffering: boolean): void {
    if (track !== this._currentTrack) return;
    this.onDebug(`${track.key} ${buffering ? 'buffering' : 'resumed'}`);
    this._onBuffering?.(buffering, track.toInfo());
  }

  crossfadeAfter(track: Track): number {
    const next = this._scheduleTargetOf(track);
    return next ? (next.crossfadeIn ?? this._crossfade) : 0;
  }

  onDebug(msg: string): void {
    this._onDebug?.(msg);
  }

  // --------------------------------------------------------------------------
  // Transitions
  //
  // Each changes the status and the current track and runs the side effects
  // that go with it, in order. The status is set last, as the effects see
  // the queue as it was until the transition completes. Ignored where it
  // doesn't apply (a seek while idle, a pause while not playing).
  // --------------------------------------------------------------------------

  /**
   * Run a transition, then the effects of the status it left (see
   * _afterTransition). One raised while another runs (a callback from a
   * track it started) waits until that one is done.
   */
  private _transition(run: () => void): void {
    if (this._destroyed) return;
    if (this._inTransition) {
      this._pendingTransitions.push(run);
      return;
    }
    this._inTransition = true;
    try {
      run();
      this._afterTransition();
      for (
        let next = this._pendingTransitions.shift();
        next;
        next = this._pendingTransitions.shift()
      ) {
        next();
        this._afterTransition();
      }
    } finally {
      this._inTransition = false;
      this._pendingTransitions.length = 0;
    }
  }

  /** Effects of the status: onChange, and the OS media controls. */
  private _afterTransition(): void {
    this._emitChange();
    const playing = this._status === 'playing';
    // Media Session handlers are page-global. With several queues on one
    // page, the one that starts playing takes over the OS controls.
    if (playing && !this._wasPlaying) this._claimMediaSession();
    this._wasPlaying = playing;
    updateMediaSessionPlaybackState(playing);
    if (playing) this._startMediaSessionAnchor();
    else this._stopMediaSessionAnchor();
  }

  private _play(): void {
    if (this._status === 'playing') return;
    // From the end of the list: start over.
    if (this._status === 'ended') this._current = this._tracks[0] ?? null;
    const cur = this._current;
    cur?.play();
    this._updateMetadata();
    this._preloadAhead(cur);
    this._tryScheduleGapless(cur);
    this._status = 'playing';
  }

  private _pause(): void {
    if (this._status !== 'playing') return;
    this._cancelScheduledGapless();
    this._current?.pause();
    this._status = 'paused';
  }

  /** next() / previous(): move and play, from playing or paused. */
  private _skip(dir: 'next' | 'previous'): void {
    if (this._status !== 'playing' && this._status !== 'paused') return;
    const old = this._current;
    if (!old) return;
    old.deactivate();
    this._cancelScheduledGapless();
    const to =
      (dir === 'next' ? this._nextOf(old) : this._tracks[this._tracks.indexOf(old) - 1]) ?? old;
    this._current = to;
    to.activate();
    to.play();
    this._onStartNewTrack?.(to.toInfo());
    if (dir === 'next') this._onPlayNextTrack?.(to.toInfo());
    else this._onPlayPreviousTrack?.(to.toInfo());
    this._updateMetadata();
    this._preloadAhead(to);
    this._status = 'playing';
  }

  private _goto(track: Track, play: boolean, startTime?: number): void {
    this._current?.deactivate();
    this._cancelScheduledGapless();
    this._current = track;
    if (play) {
      track.activate();
      track.seek(startTime ?? 0);
      track.play();
      this._onStartNewTrack?.(track.toInfo());
      this._updateMetadata();
    } else {
      track.seek(startTime ?? 0);
    }
    this._preloadAhead(track);
    // Going to a track without playing it stops the old one: paused on the new one.
    this._status = play ? 'playing' : 'paused';
  }

  private _seek(time: number): void {
    const cur = this._current;
    if (this._status === 'playing') {
      cur?.seek(time);
      // A seek restarts the current track's run, which resets its fade-out:
      // always redo the transition.
      this._rescheduleGapless(cur, true);
    } else if (this._status === 'paused') {
      cur?.seek(time);
    }
  }

  /** `removed` has left _tracks; `successor` takes its place if it was current. */
  private _removed(removed: Track, successor: Track | null): void {
    const wasCurrent = removed === this._current;
    const empty = this._tracks.length === 0;
    const s = this._status;
    if ((s === 'playing' || s === 'paused') && (empty || wasCurrent)) {
      this._cancelScheduledGapless();
    }
    if (wasCurrent) this._current = successor;
    if (s !== 'playing' && s !== 'paused') return;
    if (empty) {
      this._status = 'idle';
      return;
    }
    const cur = this._current;
    if (s === 'playing' && wasCurrent && cur) {
      cur.activate();
      cur.play();
      this._onStartNewTrack?.(cur.toInfo());
      this._updateMetadata();
    } else if (s === 'playing') {
      this._rescheduleGapless(cur);
    }
    this._preloadAhead(cur);
  }

  private _trackEnded(): void {
    const s = this._status;
    const ended = this._current;
    if ((s !== 'playing' && s !== 'paused') || !ended) return;
    const repeats = this._repeat === 'one' || (this._repeat === 'all' && this._tracks.length === 1);
    const next = this._nextOf(ended);
    ended.deactivate();
    if (repeats) {
      // Repeat one: restart the track that just ended (not sample-gapless).
      if (s === 'playing') {
        this._cancelScheduledGapless();
        ended.activate();
        ended.seek(0);
        ended.play();
        this._onStartNewTrack?.(ended.toInfo());
        this._updateMetadata();
        this._preloadAhead(ended);
      } else {
        ended.seek(0);
        this._onStartNewTrack?.(ended.toInfo());
      }
      return;
    }
    if (!next) {
      this._onEnded?.();
      this._status = 'ended';
      return;
    }
    this._current = next;
    if (s === 'playing') this._continueInto(next);
    this._onStartNewTrack?.(next.toInfo());
    if (s === 'playing') this._onPlayNextTrack?.(next.toInfo());
    this._updateMetadata();
    this._preloadAhead(next);
  }

  /** The current track ended while playing: `next` plays on, gaplessly if it was scheduled. */
  private _continueInto(next: Track): void {
    if (this._scheduledNext !== next) {
      next.play();
      return;
    }
    this._scheduledNext = null;
    this._scheduledFor = null;
    // Its scheduled start is now just the track playing on.
    next.takeOverScheduledStart();
    // It already finished (its end notice came first, while it wasn't
    // current yet): end it now rather than sit silent.
    if (this._scheduledEndedEarly === next) {
      this._scheduledEndedEarly = null;
      queueMicrotask(() => this.onTrackEnded(next));
      return;
    }
    // Ask for its own next transition now: a track that started early may
    // have spent its lookahead notice while it was still incoming.
    queueMicrotask(() => {
      if (this._currentTrack === next && this.isPlaying) this._tryScheduleGapless(next);
    });
    this.onDebug(`gapless handoff to ${next.key} (${next.machineState})`);
    next.startProgressLoop();
  }

  /** A track became ready to start (or its lookahead was reached). */
  private _trackLoaded(track: Track): void {
    const s = this._status;
    if (s === 'ended') return;
    if (s === 'playing') {
      // The current track's own notice: its end may have become exact.
      if (track === this._current) this._rescheduleGapless(track);
      else this._tryScheduleGapless(this._current);
    }
    this._preloadAhead(this._current);
  }

  /** Entries were added, removed or reordered; `current` is current now. */
  private _listChanged(current: Track | null): void {
    this._current = current;
    if (this._tracks.length === 0) this._status = 'idle';
    // Something follows the current entry again: no longer at the end.
    else if (this._status === 'ended' && current && this._nextOf(current)) {
      this._status = 'paused';
    }
  }

  private _updateMetadata(): void {
    if (this._current) updateMediaSessionMetadata(this._current.metadata);
  }

  // --------------------------------------------------------------------------
  // Private helpers
  // --------------------------------------------------------------------------

  /**
   * Rearrange the play order without changing which track is current. Every
   * key-based edit that keeps the current track goes through here.
   */
  private _applyOrder(next: Track[]): void {
    const cur = this._currentTrack ?? null;
    const prevNext = cur ? this._nextOf(cur) : null;
    this._tracks = next;
    this._orderVersion++;
    if (cur && !next.includes(cur)) throw new Error('_applyOrder: current track was dropped');
    const current = cur ?? next[0] ?? null;

    const newNext = current ? this._nextOf(current) : null;
    const nextChanged = newNext !== prevNext;
    if (nextChanged) this._cancelScheduledGapless();

    this._transition(() => this._listChanged(current));
    this.onDebug(
      `_applyOrder: ${next.length} tracks, current=${current?.key ?? null} nextChanged=${nextChanged}`
    );

    if (nextChanged && this.isPlaying) {
      this._preloadAhead(current);
      this._tryScheduleGapless(current);
    } else {
      // "Next" is unchanged, but a move can still push a loading or loaded
      // track out of the window.
      this._unloadOutsideWindow(current);
    }
  }

  /**
   * The track that plays after `track`: the next one, wrapping to the first
   * under repeat 'all', or null at the end. Repeat 'one' is ignored here —
   * skipping still moves on, and preloading still looks ahead. The one answer
   * to "what plays next", for the machine, preloading and scheduling.
   */
  private _nextOf(track: Track): Track | null {
    const i = this._tracks.indexOf(track);
    if (i === -1) return null;
    if (i + 1 < this._tracks.length) return this._tracks[i + 1];
    if (this._repeat === 'all' && this._tracks.length > 1) return this._tracks[0];
    return null;
  }

  /** The track whose gapless start can be scheduled after `track`, or null. */
  private _scheduleTargetOf(track: Track): Track | null {
    // Repeat 'one' restarts the same Track, which can't be scheduled against
    // itself; the restart is handled by the machine instead.
    if (this._repeat === 'one') return null;
    return this._nextOf(track);
  }

  /** After a change to what follows the current track: drop a stale schedule, look ahead again. */
  private _rescheduleIfNextChanged(): void {
    const cur = this._currentTrack;
    const target = cur ? this._scheduleTargetOf(cur) : null;
    if (this._scheduledNext && this._scheduledNext !== target) this._cancelScheduledGapless();
    if (this.isPlaying) {
      this._preloadAhead(cur);
      this._tryScheduleGapless(cur);
    } else {
      this._unloadOutsideWindow(cur);
    }
  }

  /**
   * Change events are batched into a microtask: an edit that takes several
   * machine transitions reports once, with its final state, and listeners can
   * edit the queue without re-entering a transition in progress.
   */
  private _emitChange(): void {
    if (this._changeListeners.size === 0 || this._changePending) return;
    this._changePending = true;
    queueMicrotask(() => {
      this._changePending = false;
      this._flushChange();
    });
  }

  private _flushChange(): void {
    if (this._changeListeners.size === 0) return;
    const currentKey = this.currentKey;
    const last = this._lastChange;
    if (
      last &&
      last.version === this._orderVersion &&
      last.currentKey === currentKey &&
      last.repeat === this._repeat
    )
      return;
    this._lastChange = { version: this._orderVersion, currentKey, repeat: this._repeat };
    const change: QueueChange = { keys: this.keys, currentKey, repeat: this._repeat };
    for (const listener of this._changeListeners) listener(change);
  }

  private _newTrack(opts: ConstructorParameters<typeof Track>[0]): Track {
    return new Track({ ...opts, streaming: this._streamingOptions });
  }

  private _createTrack(e: Entry): Track {
    return this._newTrack({
      trackUrl: e.url,
      queue: this,
      key: e.key,
      metadata: e.metadata ?? {},
      start: e.start,
      end: e.end,
      crossfade: e.crossfade,
    });
  }

  private _dropTrack(t: Track): void {
    if (this._scheduledNext === t) this._cancelScheduledGapless();
    t.destroy();
  }

  /** True if the track is still in this queue (callbacks from dropped tracks are ignored). */
  private _owns(track: Track): boolean {
    return this._tracks.includes(track);
  }

  /**
   * A key that isn't in the queue. Keys restored from a snapshot may look like
   * generated ones (the counter starts over on reload), so skip any in use.
   */
  private _newKey(): string {
    const used = new Set(this._tracks.map((t) => t.key));
    let key: string;
    do key = `gapless-${++this._keySeq}`;
    while (used.has(key));
    return key;
  }

  /**
   * Throws on a key repeated in `keys`, or (with `againstQueue`) already in
   * the queue. Checked before any change, so a rejected edit leaves the queue
   * as it was.
   */
  /** Throws on a bad clip range before any track is created, so a failed edit changes nothing. */
  private _assertValidClips(entries: readonly Entry[]): void {
    for (const e of entries) {
      normalizeClip(e.start, e.end);
      assertCrossfade(e.crossfade);
    }
  }

  private _assertUniqueKeys(keys: readonly string[], againstQueue: boolean): void {
    const seen = new Set(againstQueue ? this._tracks.map((t) => t.key) : []);
    for (const key of keys) {
      if (seen.has(key)) throw new Error(`gapless: duplicate key "${key}"`);
      seen.add(key);
    }
  }

  private _indexOfKey(key: string): number {
    return this._tracks.findIndex((t) => t.key === key);
  }

  private _insertionIndex(position: Position): number {
    return this._insertionIndexIn(this._tracks, position);
  }

  private _insertionIndexIn(list: readonly Track[], { after }: Position): number {
    if (after === 'start') return 0;
    if (after === 'end') return list.length;
    const anchor = after === 'current' ? this._currentTrack : list.find((t) => t.key === after);
    if (!anchor) return after === 'current' && list.length === 0 ? 0 : -1;
    const i = list.indexOf(anchor);
    return i === -1 ? -1 : i + 1;
  }

  private get _currentTrack(): Track | undefined {
    return this._current ?? undefined;
  }

  /** The current track and the next preloadNumTracks in play order. */
  private _preloadWindow(from: Track): Track[] {
    const window = [from];
    for (
      let step = 1, t = this._nextOf(from);
      step <= this._preloadNumTracks && t !== null && t !== from;
      step++, t = this._nextOf(t)
    ) {
      window.push(t);
    }
    return window;
  }

  /**
   * Unload tracks that are no longer in the preload window (the current track
   * plus the next preloadNumTracks in play order): abort their downloads, so
   * they don't compete with the tracks about to play, and release their
   * decoded audio, which is large. They load again if they come back.
   */
  private _unloadOutsideWindow(from: Track | null | undefined): void {
    const window = new Set(from ? this._preloadWindow(from) : []);
    // While a crossfade is scheduled, the incoming track's window counts too
    // (see _tryScheduleGapless): it starts early, so it is all but current.
    // Not for a gapless start, scheduled as soon as both are decoded, often
    // minutes ahead: that would keep one more decoded track all along.
    if (from && this._scheduledNext && (this._scheduledFor?.want ?? 0) > 0) {
      for (const t of this._preloadWindow(this._scheduledNext)) window.add(t);
    }
    for (const t of this._tracks) if (!window.has(t)) t.unload();
  }

  private _preloadAhead(from: Track | null | undefined): void {
    this._unloadOutsideWindow(from);
    if (!from) return;
    const cur = from;

    // Held until the current track is audible with a few seconds decoded
    // ahead (startupSettled; it calls onPreloadReady then, which re-runs
    // this). Before that, the next track's first requests would compete with
    // the start the listener is waiting for. This lives here (not in the
    // queue machine) because preloadAhead runs from many transitions, and
    // the gate's data source is the track, not the machine.
    // On an HTML5_ONLY element that goes for a paused one too: whole files
    // download ahead, so not before the listener has started any.
    if (!cur.startupSettled && (cur.isPlaying || this.playbackMethod === 'HTML5_ONLY')) {
      this.onDebug(`_preloadAhead(${cur.key}): deferring all — current track still starting`);
      return;
    }

    // Speculative-load throttle: the immediate next track is always allowed
    // (it must be ready for gapless scheduling), but tracks beyond that are
    // deferred until the current track has played past min(duration*0.2, 15s)
    // — the point at which we have evidence the user is committing to
    // listening, not skipping.
    const curBelowThreshold =
      cur.isPlaying &&
      cur.currentTime < (isNaN(cur.duration) ? 15 : Math.min(cur.duration * 0.2, 15));

    this.onDebug(
      `_preloadAhead(${cur.key}) ahead=${this._preloadNumTracks} trackCount=${this._tracks.length} belowThreshold=${curBelowThreshold}`
    );
    // Walk forward in play order (wrapping under repeat 'all'), never past
    // the current track. One download at a time.
    const ahead = this._preloadWindow(cur).slice(1);
    for (let step = 1; step <= ahead.length; step++) {
      const t = ahead[step - 1];
      if (step > 1 && curBelowThreshold) {
        this.onDebug(
          `_preloadAhead: deferring track ${t.key} (current at ${cur.currentTime.toFixed(1)}s, below threshold)`
        );
        return;
      }
      // On an <audio> element: it can't be made ready to start on the
      // clock, so it doesn't hold up the tracks after it. A fallen-back one
      // starts buffering (once); in HTML5_ONLY its file downloads.
      if (t.playbackType === 'HTML5') {
        t.preload();
        continue;
      }
      if (!t.isBufferLoaded) {
        this.onDebug(`_preloadAhead: starting preload for track ${t.key}`);
        t.preload();
        return;
      }
      this.onDebug(`_preloadAhead: track ${t.key} already loaded`);
    }
  }

  private _cancelScheduledGapless(): void {
    const track = this._scheduledNext;
    if (track === null) return;
    track.cancelGaplessStart();
    this.onDebug(`_cancelScheduledGapless: cancelled track ${track.key}`);
    // A crossfade's fade-out on the current track goes with it.
    this._currentTrack?.cancelFadeOut();
    this._scheduledNext = null;
    this._scheduledFor = null;
    this._scheduledEndedEarly = null;
  }

  /**
   * Cancel and redo the scheduled transition, unless redoing it would give the
   * same one: same next track, same end time, same backend, same fade. A
   * redundant reschedule isn't harmless mid-crossfade: the incoming track
   * is already playing, and cancelling restarts it from its beginning.
   */
  private _rescheduleGapless(current: Track | null | undefined, force = false): void {
    const next = this._scheduledNext;
    const was = this._scheduledFor;
    if (!force && current && next && was && next === this._scheduleTargetOf(current)) {
      const endTime = this._computeTrackEndTime(current);
      const sameFade = (next.crossfadeIn ?? this._crossfade) === was.want;
      const unchanged =
        endTime !== null &&
        Math.abs(endTime - was.endTime) < 0.002 &&
        current.playbackType === was.type;
      // A fade under way survives the end time firming up (the true end
      // becoming known): restarting the incoming track would be far worse
      // than a fade a little off. A seek moves the end time much further and
      // still reschedules.
      const ctx = getAudioContext();
      const fading = !!ctx && was.want > 0 && was.start <= ctx.currentTime;
      const close = endTime !== null && Math.abs(endTime - was.endTime) < FADE_DRIFT_SEC;
      if (sameFade && (unchanged || (fading && close))) {
        this.onDebug(`_rescheduleGapless: ${next.key} unchanged, keeping its schedule`);
        return;
      }
    }
    this._cancelScheduledGapless();
    this._tryScheduleGapless(current);
  }

  /**
   * Schedule the next track to start (gapless, or fading in) at the current
   * one's end, on the AudioContext clock. Only when the current track's end
   * is exact and the next track is ready to start at once; otherwise the
   * queue moves on when the current track ends (an <audio> element's end is
   * only an estimate, and starting against one is how overlaps happen).
   * Called again whenever either side changes (ready, seek, end moved).
   */
  private _tryScheduleGapless(current: Track | null | undefined): void {
    const ctx = getAudioContext();
    if (!ctx || this.playbackMethod === 'HTML5_ONLY' || !current) return;

    const next = this._scheduleTargetOf(current);
    if (!next || this._scheduledNext === next || !current.isPlaying) return;
    if (!next.isBufferLoaded) return;

    const endTime = this._computeTrackEndTime(current);
    if (endTime === null || endTime < ctx.currentTime + 0.01) return;

    const want = next.crossfadeIn ?? this._crossfade;
    const { start, fade } = this._crossfadeWindow(current, next, endTime, ctx.currentTime);
    if (!next.scheduleGaplessStart(start, fade)) {
      this.onDebug(
        `_tryScheduleGapless: track ${next.key} rejected a start (state=${next.machineState})`
      );
      return;
    }
    if (fade === 0 && (!current.gaplessExact || !next.gaplessExact)) {
      this.onDebug(
        `join ${current.key} → ${next.key} is not gapless: a file without a LAME tag can't be trimmed exactly`
      );
    }
    if (fade > 0) current.scheduleFadeOut(start, fade);
    this.onDebug(
      `_tryScheduleGapless: scheduled track ${next.key} at ${start.toFixed(3)} endTime=${endTime.toFixed(3)} (in ${(start - ctx.currentTime).toFixed(1)}s) crossfade=${fade.toFixed(2)}s`
    );
    this._scheduledNext = next;
    this._scheduledFor = { endTime, start, type: current.playbackType, want };
  }

  /**
   * When `next` starts and how long it fades in, for a transition ending at
   * `endTime`: `fade` seconds early, cut to fit both tracks (where their
   * length is known) and the time left, and dropped (a gapless start at
   * endTime) when too little is left. Only a track on the AudioContext can
   * fade out.
   */
  private _crossfadeWindow(
    current: Track,
    next: Track,
    endTime: number,
    now: number
  ): { start: number; fade: number } {
    const gapless = { start: endTime, fade: 0 };
    const want = next.crossfadeIn ?? this._crossfade;
    if (want <= 0 || current.playbackType !== 'WEBAUDIO') return gapless;
    const rate = this._playbackRate;
    // At most half of the incoming entry overlaps, so it still plays after
    // the handoff (one that ended first would leave the queue nothing to play).
    const lengths = [current.duration, next.duration / 2].filter((d) => isFinite(d));
    const fit = Math.min(want, ...lengths.map((d) => d / rate));
    const start = Math.max(endTime - fit, now + CROSSFADE_LEAD_SEC);
    const fade = endTime - start;
    return fade >= MIN_CROSSFADE_SEC ? { start, fade } : gapless;
  }

  /** The AudioContext time `track` ends, if it is exact and still ahead. */
  private _computeTrackEndTime(track: Track): number | null {
    const ctx = getAudioContext();
    // Waiting for audio: no end to schedule against yet.
    if (!ctx || track.endTimePending) return null;
    const end = track.playbackEndContextTime;
    return end !== null && end > ctx.currentTime ? end : null;
  }

  private _startMediaSessionAnchor(): void {
    if (typeof Audio === 'undefined') return;
    if (!this._mediaSessionAnchor) {
      this._mediaSessionAnchor = new Audio(getSilentWavUrl());
      this._mediaSessionAnchor.loop = true;
      // Volume stays at default (1) — Chrome/Safari may ignore a zero-volume
      // element for media focus. The WAV content is already silence.
    }
    if (this._mediaSessionAnchor.paused) {
      this._mediaSessionAnchor.play().catch(() => {});
    }
  }

  private _stopMediaSessionAnchor(): void {
    if (this._mediaSessionAnchor && !this._mediaSessionAnchor.paused) {
      this._mediaSessionAnchor.pause();
    }
  }
}
