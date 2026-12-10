// ---------------------------------------------------------------------------
// A fake streaming player and source, installed for every test by setup.ts
// (see _streamingDeps). The real StreamingEngine runs on them, so queue
// tests drive gapless scheduling without downloads or decoders.
//
// The fake is synchronous: prepare() is ready at once (its thenable runs its
// callback straight away), so a preloaded track is ready to schedule as soon
// as preload() returns, and a played one has its end time at once. The
// position follows the mock AudioContext clock (advanceTime).
//
// Tests that need the real thing (streaming-engine, streaming-source, the
// fallback tests) call useRealStreaming().
// ---------------------------------------------------------------------------

import { _streamingDeps } from '../src/engines/StreamingEngine';
import { acquireSource, releaseSource } from '../src/streaming/source';
import { StreamingTrack } from '../src/streaming/StreamingTrack';
import type { StreamingTrackOptions, StreamingCallbacks } from '../src/streaming/StreamingTrack';
import { getAudioContext } from '../src/utils/audioContext';

const SR = 44100;

/** Default file length (seconds) for a fake source; per URL with setFakeDuration. */
let _defaultDuration = 180;
const _durations = new Map<string, number>();
/** Every fake player made, in order, by source URL. */
export const fakePlayers: FakePlayer[] = [];

export function setFakeDuration(url: string, seconds: number): void {
  _durations.set(url, seconds);
  for (const p of fakePlayers) if (p.source.url === url) p.source.setDuration(seconds);
}

/** Fake players for `url`, newest last. */
export function playersFor(url: string): FakePlayer[] {
  return fakePlayers.filter((p) => p.source.url === url);
}

export class FakeSource {
  info: {
    sampleRate: number;
    samplesPerFrame: number;
    startTrim: number;
    totalSamples: number | null;
    xing: { encoderDelay: number } | null;
  };
  index = { count: 0 };
  evictedBefore = 0;
  complete = false;
  fetch = { bytes: 0, requests: 0, retries: 0 };
  cachedBytes = 0;
  private _infoListeners = new Map<object, () => void>();

  constructor(
    readonly url: string,
    duration: number
  ) {
    this.info = {
      sampleRate: SR,
      samplesPerFrame: 1152,
      startTrim: 0,
      totalSamples: Math.round(duration * SR),
      xing: { encoderDelay: 576 },
    };
  }

  get duration(): number {
    return (this.info.totalSamples ?? NaN) / SR;
  }

  setDuration(seconds: number): void {
    this.info.totalSamples = Math.round(seconds * SR);
    for (const cb of this._infoListeners.values()) cb();
  }

  onInfoChange(reader: object, cb: () => void): void {
    this._infoListeners.set(reader, cb);
  }
}

/** Runs its callback at once: the fake's prepare() is ready synchronously. */
function syncThen(fail?: Error): PromiseLike<void> {
  return {
    // oxlint-disable-next-line unicorn/no-thenable -- a synchronous stand-in for prepare()'s promise
    then(ok?: ((v: void) => unknown) | null, err?: ((e: unknown) => unknown) | null) {
      if (fail) err?.(fail);
      else ok?.();
      return syncThen() as PromiseLike<never>;
    },
  };
}

export class FakePlayer {
  readonly source: FakeSource;
  readonly cb: StreamingCallbacks;
  readonly stats = { decoder: 'webcodecs' as string | null };
  readonly seekFetch = { bytes: 0, requests: 0, retries: 0 };
  positionExact = true;
  gaplessExact = true;
  destroyed = false;
  /** Set to make the next prepare() fail with this error. */
  failNextPrepare: Error | null = null;
  /** Set to hold the run's settling (onSettled) until settle() is called. */
  holdSettle = false;
  readonly calls: Array<{ op: string; arg?: unknown }> = [];

  runStartFileTime: number | null = null;
  private _clipEnd: number | null = null;
  private _pausedAt: number | null = null;
  /** Context time the run (re)started at, and the file time it started from. */
  private _startCtx: number | null = null;
  private _startFile = 0;
  private _stalled = false;
  /** onReady was reported for the current run. */
  readyNotified = false;
  /** onSettled was reported for the current run. */
  settled = false;

  constructor(o: StreamingTrackOptions) {
    this.source = o.source as unknown as FakeSource;
    this.cb = o.callbacks;
    fakePlayers.push(this);
  }

  private get _now(): number {
    return getAudioContext()?.currentTime ?? 0;
  }

  private get _endFile(): number {
    const d = this.source.duration;
    return this._clipEnd === null ? d : Math.min(this._clipEnd, d);
  }

  prepare(at: number, clipEnd: number | null, _opts?: { playing?: boolean }): Promise<void> {
    this.calls.push({ op: 'prepare', arg: at });
    if (this.failNextPrepare) {
      const e = this.failNextPrepare;
      this.failNextPrepare = null;
      return syncThen(e) as Promise<void>;
    }
    this.runStartFileTime = at;
    this._clipEnd = clipEnd;
    this._pausedAt = at;
    this._startCtx = null;
    this._stalled = false;
    this.settled = false;
    this.readyNotified = true;
    this.cb.onReady();
    return syncThen() as Promise<void>;
  }

  play(atFrame: number | null = null): void {
    this.calls.push({ op: 'play', arg: atFrame });
    const from = this._pausedAt ?? this.runStartFileTime ?? 0;
    this._startFile = from;
    this._startCtx = atFrame === null ? this._now : atFrame / SR;
    this._pausedAt = null;
    if (!this.holdSettle) this.settle();
  }

  pause(): void {
    this.calls.push({ op: 'pause' });
    if (this._startCtx !== null) this._pausedAt = this.currentFileTime;
    this._startCtx = null;
  }

  stop(): void {
    this.calls.push({ op: 'stop' });
    if (this._stalled) {
      this._stalled = false;
      this.cb.onStall(false);
    }
    this.readyNotified = false;
    this.settled = false;
    this._startCtx = null;
    this._pausedAt = null;
    this.runStartFileTime = null;
  }

  destroy(): void {
    this.destroyed = true;
    this._startCtx = null;
  }

  get stalled(): boolean {
    return this._stalled;
  }

  get isPlaying(): boolean {
    return this._startCtx !== null && !this._stalled;
  }

  get currentFileTime(): number | null {
    if (this._startCtx === null) return this._pausedAt;
    const t = this._startFile + Math.max(0, this._now - this._startCtx);
    return Math.min(t, this._endFile);
  }

  get decodedToFileTime(): number | null {
    return this.currentFileTime;
  }

  get endTime(): number | null {
    if (this._startCtx === null || this._stalled) return null;
    return this._startCtx + (this._endFile - this._startFile);
  }

  // ---- Test helpers ----------------------------------------------------------

  /** The last sample played. */
  end(): void {
    this._startCtx = null;
    this.cb.onEnded();
  }

  settle(): void {
    if (this.settled) return;
    this.settled = true;
    this.cb.onSettled?.();
  }

  stall(): void {
    this._pausedAt = this.currentFileTime;
    this._stalled = true;
    this.cb.onStall(true);
    this.cb.onEndChanged();
  }

  resume(): void {
    this._startFile = this._pausedAt ?? this._startFile;
    this._startCtx = this._now;
    this._stalled = false;
    this.cb.onStall(false);
    this.cb.onEndChanged();
  }

  fail(e = new Error('download failed')): void {
    this.cb.onError(e);
  }
}

export function installFakeStreaming(): void {
  fakePlayers.length = 0;
  _durations.clear();
  _defaultDuration = 180;
  _streamingDeps.acquireSource = ((url: string) =>
    new FakeSource(url, _durations.get(url) ?? _defaultDuration)) as never;
  _streamingDeps.releaseSource = () => {};
  _streamingDeps.createPlayer = ((o: StreamingTrackOptions) => new FakePlayer(o)) as never;
}

/** Use the real source and player (downloads through the mocked fetch). */
export function useRealStreaming(): void {
  _streamingDeps.acquireSource = acquireSource;
  _streamingDeps.releaseSource = releaseSource;
  _streamingDeps.createPlayer = (o) => new StreamingTrack(o);
}

/** Set the default fake file length (seconds) for sources made from now on. */
export function setDefaultFakeDuration(seconds: number): void {
  _defaultDuration = seconds;
}
