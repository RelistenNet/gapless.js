// ---------------------------------------------------------------------------
// Streaming-decode prototype (experimental, not part of the Queue API).
// ---------------------------------------------------------------------------

export { StreamingPlayer } from './StreamingPlayer';
export type { StreamingPlayerOptions } from './StreamingPlayer';
export { StreamingTrack } from './StreamingTrack';
export type { DecoderChoice, StreamingStats, StreamingTrackOptions } from './StreamingTrack';
export { webCodecsSupportsMp3, createDecoder } from './decoders';
export type { DecoderKind, FrameDecoder, DecodedPcm, IndexedFrame } from './decoders';
export { StreamResampler } from './resampler';
export * from './mp3';
export * from './timeline';
