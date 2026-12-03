// ---------------------------------------------------------------------------
// Streaming-decode prototype (experimental, not part of the Queue API).
// ---------------------------------------------------------------------------

export { StreamingTrack } from './StreamingTrack';
export type {
  DecoderChoice,
  StreamingStats,
  StreamingTrackOptions,
  StreamingCallbacks,
} from './StreamingTrack';
export { TrackSource, FrameIndex, StreamingUnsupportedError } from './source';
export { RangeStream } from './RangeStream';
export {
  webCodecsSupportsMp3,
  createDecoder,
  prewarmDecoders,
  loadWasmDecoder,
} from './decoders';
export type { DecoderKind, FrameDecoder, DecodedPcm, IndexedFrame } from './decoders';
export { StreamResampler } from './resampler';
export * from './mp3';
export * from './timeline';
