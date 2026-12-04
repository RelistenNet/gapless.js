// ---------------------------------------------------------------------------
// Public types for gapless.js
// ---------------------------------------------------------------------------

export type PlaybackType = 'HTML5' | 'WEBAUDIO';

/**
 * Controls how audio is rendered.
 * - `'HYBRID'` (default): Starts with HTML5 audio, then switches to Web Audio after decode. Best for remote files.
 * - `'HTML5_ONLY'`: Uses HTML5 audio exclusively. Gapless playback is not available.
 * - `'WEBAUDIO_ONLY'`: Uses Web Audio API exclusively. Audio must fully buffer before playing — only use for very small or local files.
 * - `'STREAMING'` (experimental, MP3 only): decodes as it downloads and plays on Web Audio
 *   from the first sample, no <audio> element and no full decode. Plays at rate 1 only.
 *   A file it can't stream (not MP3, no Range support, no CORS, no decoder) plays HYBRID.
 */
export type PlaybackMethod = 'HYBRID' | 'HTML5_ONLY' | 'WEBAUDIO_ONLY' | 'STREAMING';

export type WebAudioLoadingState = 'NONE' | 'LOADING' | 'LOADED' | 'ERROR';

/** Metadata attached to a track (arbitrary user data). */
export interface TrackMetadata {
  title?: string;
  artist?: string;
  album?: string;
  artwork?: MediaImage[];
  [key: string]: unknown;
}

/** Options accepted by the Queue constructor. */
export interface GaplessOptions {
  /** Initial list of track URLs. */
  tracks?: string[];
  /** Called at ~60fps while playing. */
  onProgress?: (info: TrackInfo) => void;
  /** Called when the last track in the queue ends. */
  onEnded?: () => void;
  /** Called when the queue advances to the next track. */
  onPlayNextTrack?: (info: TrackInfo) => void;
  /** Called when the queue goes back to the previous track. */
  onPlayPreviousTrack?: (info: TrackInfo) => void;
  /** Called whenever a new track becomes the current track. */
  onStartNewTrack?: (info: TrackInfo) => void;
  /** Called on HTML5 audio errors. */
  onError?: (error: Error) => void;
  /** Called with internal debug messages. Only use for development. */
  onDebug?: (msg: string) => void;
  /** Called when autoplay is blocked by the browser. */
  onPlayBlocked?: () => void;
  /**
   * Controls how audio is rendered.
   * - `'HYBRID'` (default): Starts with HTML5 audio, switches to Web Audio after decode. Best for remote files.
   * - `'HTML5_ONLY'`: HTML5 audio only. Gapless playback is not available.
   * - `'WEBAUDIO_ONLY'`: Web Audio API only. Audio must fully buffer before playing.
   * - `'STREAMING'` (experimental, MP3 only): decode while downloading, Web Audio from the
   *   first sample. Playback rate stays 1 (setPlaybackRate is ignored). Files it can't
   *   stream fall back to HYBRID.
   */
  playbackMethod?: PlaybackMethod;
  /**
   * STREAMING: the current track ran out of audio and is waiting for the
   * network (true), or resumed (false).
   */
  onBuffering?: (buffering: boolean, info: TrackInfo) => void;
  /** STREAMING tuning (experimental). */
  streaming?: {
    /** 'auto' (WebCodecs where it decodes MP3, else WASM), 'webcodecs' or 'wasm'. */
    decoder?: 'auto' | 'webcodecs' | 'wasm';
    /** Seconds decoded before a track starts playing. Default 1. */
    startSec?: number;
    /** Seconds decoded before playback resumes after running out. Default 2.5. */
    rebufferSec?: number;
    /** Compressed bytes kept per track. Default 32 MB. */
    cacheBytes?: number;
    /** Instrumentation: every chunk scheduled (context frame, frames). */
    onChunkScheduled?: (startFrame: number, frames: number) => void;
  };
  /** Per-track metadata (aligned to the tracks array by index). */
  trackMetadata?: TrackMetadata[];
  /** Initial volume, 0.0–1.0. Defaults to 1. */
  volume?: number;
  /**
   * Number of tracks to preload ahead of the current track.
   * Defaults to 1, the next track, which is all gapless playback needs; each
   * preloaded track holds its decoded audio (about 23 MB a minute). Set to 0
   * to disable preloading.
   */
  preloadNumTracks?: number;
  /**
   * Initial playback rate, 0.25–4.0. Defaults to 1.
   */
  playbackRate?: number;
  /** Initial repeat mode. Defaults to 'off'. */
  repeat?: RepeatMode;
  /**
   * Default crossfade between tracks, in seconds. Defaults to 0 (gapless).
   * An entry's own `crossfade` overrides it for the transition into it.
   */
  crossfade?: number;
}

/** Options for dynamically adding a track. */
export interface AddTrackOptions {
  /**
   * Skip the HEAD request used to resolve redirects.
   * Set true when the URL is already a direct, final URL.
   */
  skipHEAD?: boolean;
  metadata?: TrackMetadata;
  /** Stable identity for key-based edits. Generated when omitted. */
  key?: string;
  /** Seconds into the file to start playing from. Defaults to 0. */
  start?: number;
  /**
   * Seconds into the file to stop at. Defaults to the end of the file.
   * Times the queue reports (currentTime, duration, seek) are relative to the
   * clip: 0 is `start`. The whole file is still downloaded and decoded.
   */
  end?: number;
  /**
   * Seconds to crossfade into this entry from the one before it, overriding
   * the queue's default. 0 keeps the transition gapless.
   */
  crossfade?: number;
}

/** What happens at the end of a track: stop at the end, loop the list, or loop the track. */
export type RepeatMode = 'off' | 'all' | 'one';

/** A plain-data copy of the queue: enough to rebuild it with `restore()`. */
export interface QueueSnapshot {
  entries: Entry[];
  currentKey: string | null;
  /** Seconds into the current entry (relative to its clip start). */
  currentTime: number;
  repeat: RepeatMode;
}

/** Passed to `onChange` listeners after the order, current entry or repeat mode changes. */
export interface QueueChange {
  keys: string[];
  currentKey: string | null;
  repeat: RepeatMode;
}

/** A queue entry for the key-based API. */
export interface Entry {
  key: string;
  url: string;
  metadata?: TrackMetadata;
  skipHEAD?: boolean;
  /** Seconds into the file to start playing from. Defaults to 0. */
  start?: number;
  /**
   * Seconds into the file to stop at. Defaults to the end of the file.
   * Times the queue reports (currentTime, duration, seek) are relative to the
   * clip: 0 is `start`. The whole file is still downloaded and decoded.
   */
  end?: number;
  /**
   * Seconds to crossfade into this entry from the one before it, overriding
   * the queue's default. 0 keeps the transition gapless.
   */
  crossfade?: number;
}

/** Where to place inserted or moved entries. */
export type Position = { after: string | 'current' | 'start' | 'end' };

/**
 * A plain-data snapshot of a track's current state.
 * Returned by Queue getters and passed to callbacks.
 * No methods — pure data.
 */
export interface TrackInfo {
  /** Zero-based position of this track in the queue. */
  index: number;
  /** Stable identity across reorders. */
  key: string;
  /** Current playback position in seconds. */
  currentTime: number;
  /** Total duration in seconds (NaN until loaded). */
  duration: number;
  /** True if currently playing. */
  isPlaying: boolean;
  /** True if explicitly paused. */
  isPaused: boolean;
  /** Current volume, 0.0–1.0. */
  volume: number;
  /** The resolved URL of the audio file. */
  trackUrl: string;
  /** Which backend is currently producing sound. */
  playbackType: PlaybackType;
  /** Whether the Web Audio buffer has been decoded. */
  webAudioLoadingState: WebAudioLoadingState;
  /** Arbitrary metadata supplied when the track was added. */
  metadata?: TrackMetadata;
  /** Current playback rate. */
  playbackRate: number;
  /** Current xstate machine state for this track (e.g. 'idle', 'html5', 'webaudio'). */
  machineState: string;
  /**
   * What can play without waiting for the network: [start, end] ranges in
   * seconds, relative to the clip like currentTime, sorted and merged (the
   * HTMLMediaElement.buffered model). For a scrubber's "buffered" bar.
   * - STREAMING: the downloaded part still in the cache (evicted spans drop
   *   out), plus what is decoded ahead of the position; a seek past the
   *   download leaves a hole before it.
   * - HYBRID / HTML5_ONLY on the element: the element's buffered ranges.
   * - Once decoded into Web Audio: the whole clip.
   */
  buffered: Array<[start: number, end: number]>;
  /** STREAMING mode only: the streaming path's state for this track. */
  streaming?: StreamingTrackInfo;
}

/** State of a track on the STREAMING path. */
export interface StreamingTrackInfo {
  /** False once the track fell back to HYBRID. */
  active: boolean;
  /** Waiting for the network (the audio ran out). */
  buffering: boolean;
  /** currentTime is exact (false right after a seek past the download, until it catches up). */
  positionExact: boolean;
  /** The file has a LAME tag, so its joins are sample-exact (false: a small gap or overlap). */
  gaplessExact: boolean;
  /** 'webcodecs' or 'wasm', once known. */
  decoder: string | null;
}
