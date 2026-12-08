// ---------------------------------------------------------------------------
// gapless.js — public API surface
// ---------------------------------------------------------------------------

export { Queue } from './Queue';
export type {
  GaplessOptions,
  AddTrackOptions,
  Entry,
  QueueChange,
  QueueSnapshot,
  RepeatMode,
  Position,
  TrackInfo,
  TrackMetadata,
  PlaybackType,
  PlaybackMethod,
  QueueStatus,
  WebAudioLoadingState,
  StreamingTrackInfo,
} from './types';

// Default export for convenience: import Gapless from 'gapless.js'
export { Queue as default } from './Queue';
