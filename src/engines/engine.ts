// ---------------------------------------------------------------------------
// PlaybackEngine — what plays a Track's audio.
//
// A Track (src/Track.ts) holds one engine at a time:
//   - StreamingEngine: decodes the MP3 while it downloads and plays it on the
//     AudioContext clock from the first sample. Exact end times, so gapless
//     and crossfaded transitions are scheduled on that clock.
//   - Html5Engine: a plain <audio> element. No exact end time: the queue
//     moves on when the element ends (not gapless). Used for HTML5_ONLY, and
//     when a file can't be streamed (the Track swaps engines: see
//     Track._fallBack).
//
// Times are clip-relative (0 is the clip start) unless named otherwise.
// ---------------------------------------------------------------------------

import type { PlaybackType, StreamingTrackInfo, WebAudioLoadingState } from '../types';
import type { TimeRange } from '../utils/ranges';

export interface PlaybackEngine {
  /** 'WEBAUDIO' (exact end time, can fade) or 'HTML5' (neither). */
  readonly kind: PlaybackType;

  /** Play from the current position (or the scheduled start, once reached). */
  play(): void;
  pause(): void;
  /** Move to `clipTime` (already clamped by the Track). */
  seek(clipTime: number): void;
  /** Get ready to play from the current position without playing. */
  preload(): void;
  /** Let go of downloaded/decoded data (not while playing). Returns whether anything went. */
  unload(): boolean;
  /** The track became current. */
  activate(): void;
  /** The track stopped being current: stop, back to the clip start. */
  deactivate(): void;
  destroy(): void;
  setVolume(volume: number): void;
  setPlaybackRate(rate: number): void;

  /** Start at `when` (AudioContext time), fading in over `fadeIn` (0: gapless). */
  scheduleStart(when: number, fadeIn: number): boolean;
  /** Undo scheduleStart (back to a prepared start at the clip start). */
  cancelScheduledStart(): void;
  /** The queue reached this track: a scheduled start is now plain playing. */
  takeOverScheduledStart(): void;
  readonly scheduledStartContextTime: number | null;

  /** The position to play from when not playing. */
  readonly seekTarget: number;
  readonly currentTime: number;
  /** The whole file's duration (NaN until known). */
  readonly fileDuration: number;
  readonly isPlaying: boolean;
  readonly isPaused: boolean;
  /** Ready to start at once (a gapless start can be scheduled). */
  readonly ready: boolean;
  readonly loadingState: WebAudioLoadingState;
  readonly machineState: string;
  /** AudioContext time the playing track ends, or null if not known. */
  readonly endTime: number | null;
  /** Playing, but the end can't be known yet (waiting for audio). */
  readonly endTimePending: boolean;
  /** Start and end trimmed exactly (sample-gapless joins). */
  readonly gaplessExact: boolean;
  /** Past its start-up, so other downloads won't slow it. */
  readonly startupSettled: boolean;
  /** Waiting for the network mid-play. */
  readonly buffering: boolean;
  /** What can play without waiting, clip-relative. */
  readonly buffered: TimeRange[];
  /** The URL actually played (after redirects, where known). */
  readonly trackUrl: string;
  /** The <audio> element, for an HTML5 engine. */
  readonly audio: HTMLAudioElement | null;

  /** Called each animation frame while playing. True if it ended the track. */
  tick(): boolean;
  /** For TrackInfo.streaming. */
  streamingInfo(): StreamingTrackInfo | undefined;
}
