// ---------------------------------------------------------------------------
// The boundary between decoding and playback.
//
// A PcmSource turns one file into decoded audio at the AudioContext's rate
// (src/streaming/Mp3Decoding.ts does it for MP3). The player (StreamingTrack)
// knows nothing about the format: it asks for a run of audio from a file
// time, takes samples off it as they arrive, and schedules them on the clock.
// ---------------------------------------------------------------------------

export interface PcmStats {
  /** Which decoder is in use, once known. */
  decoder: string | null;
  /** Main-thread ms spent reading, trimming and resampling. */
  mainThreadMs: number;
  /** Main-thread ms inside the decoder. */
  decoderMs: number;
}

export interface PcmRunHooks {
  /** New audio is available (or the input finished). */
  onData(): void;
  /** The run's total moved (its true position or length became known). */
  onEndChanged(): void;
  /** The run can't go on. */
  onError(e: Error): void;
  /** The player has enough decoded ahead: the decoder waits until woken. */
  hasEnough(): boolean;
  /** Called before each read: the player may widen the download. */
  beforeRead(): void;
  /** The decoder is about to wait with enough in hand. */
  onIdle(): void;
  /** Seconds of audio decoded beyond the playhead (Infinity while not playing). */
  secondsAhead(): number;
}

/** One continuous stretch of decoded audio, from a start (or seek) point. */
export interface PcmRun {
  readonly channels: number;
  /** File time (s) of output sample 0, as now known (an estimated seek is corrected later). */
  readonly startFileTime: number;
  /** File time (s) the run was placed at, before any correction. */
  readonly placedFileTime: number;
  /** startFileTime is exact. */
  readonly exact: boolean;
  /** Output samples decoded so far, taken or not. */
  readonly produced: number;
  /** Output samples decoded and not yet taken. */
  readonly available: number;
  /** All the input is decoded. */
  readonly done: boolean;
  /** Total output samples: exact once done, else from the frame count; null if unknown. */
  readonly total: number | null;
  /** As total, or an estimate when that is unknown. */
  readonly estimatedTotal: number | null;
  /**
   * The output's length when it is settled: the input is done, or it ends at
   * a clip cut whose place is known (not an estimate). Null otherwise.
   */
  readonly settledTotal: number | null;
  /** Bytes of decoded audio held and not yet taken. */
  readonly heldBytes: number;
  /** Take the next `n` available samples, one array per channel. */
  take(n: number): Float32Array[];
  /** The player made room: decode on. */
  wake(): void;
  cancel(): void;
}

export interface PcmSource {
  /** Read what the file is (format, rate, length). Before start(). */
  open(): Promise<void>;
  /**
   * Begin decoding a run at `fileTime`, stopping before `endFileTime` (a clip
   * end, or null for the file end). `exact`: wait for the download rather
   * than estimate the position. Only `preloadSec` downloads until
   * downloadAll().
   */
  start(
    fileTime: number,
    endFileTime: number | null,
    opts: { exact: boolean; preloadSec: number },
    hooks: PcmRunHooks
  ): PcmRun;
  /** Let the whole file download (a run starts with just its preload). */
  downloadAll(): void;
  /** Paused with enough in hand: don't hold back other readers of a shared download. */
  idle(): void;
  /** The file's start and end are trimmed sample-exactly. */
  readonly gaplessExact: boolean;
  readonly stats: PcmStats;
  /** Bytes, requests and retries of downloads made past the shared one (seeks). */
  readonly seekFetch: { bytes: number; requests: number; retries: number };
  destroy(): void;
}
