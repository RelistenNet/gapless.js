// ---------------------------------------------------------------------------
// StreamingPlayer — a minimal gapless queue over StreamingTrack (prototype).
//
// Every track plays on the AudioContext clock from its first sample, so a
// gapless transition is just: once the current track's last chunk is cut and
// its end frame is known, start the next track's run at that frame.
// ---------------------------------------------------------------------------

import { StreamingTrack } from './StreamingTrack';
import type { DecoderChoice, StreamingStats } from './StreamingTrack';
import type { ChunkPolicy } from './timeline';

export interface StreamingPlayerOptions {
  tracks: string[];
  /** Defaults to a new AudioContext. */
  ctx?: AudioContext;
  decoder?: DecoderChoice;
  aheadSec?: number;
  indexWholeFile?: boolean;
  chunkPolicy?: ChunkPolicy;
  onDebug?: (msg: string) => void;
  onChunkScheduled?: (startFrame: number, frames: number) => void;
  onTrackChange?: (index: number) => void;
  onEnded?: () => void;
}

export class StreamingPlayer {
  readonly ctx: AudioContext;
  private readonly urls: string[];
  private readonly master: GainNode;
  private readonly opts: StreamingPlayerOptions;
  private current: StreamingTrack | null = null;
  private next: StreamingTrack | null = null;
  private index = 0;
  private paused = false;
  /** Stats of tracks already destroyed, so totals survive transitions. */
  private finished: StreamingStats[] = [];

  constructor(opts: StreamingPlayerOptions) {
    this.opts = opts;
    this.urls = opts.tracks.slice();
    this.ctx = opts.ctx ?? new AudioContext();
    this.master = this.ctx.createGain();
    this.master.connect(this.ctx.destination);
  }

  get currentIndex(): number {
    return this.index;
  }

  get currentTrack(): StreamingTrack | null {
    return this.current;
  }

  get currentTime(): number {
    return this.current?.currentTime ?? 0;
  }

  get duration(): number {
    return this.current?.duration ?? NaN;
  }

  get isPlaying(): boolean {
    return !this.paused && !!this.current?.isPlaying;
  }

  /** Start (or resume) playback. Call from a user gesture the first time. */
  async play(index = this.index, time = 0): Promise<void> {
    if (this.ctx.state === 'suspended') void this.ctx.resume();
    if (this.current && this.paused && index === this.index) {
      this.paused = false;
      this.current.resume();
      this.prepareNext();
      return;
    }
    this.paused = false;
    this.dropNext();
    this.current?.destroy();
    this.index = index;
    this.current = this.makeTrack(index);
    await this.current.start(time);
  }

  pause(): void {
    if (this.paused || !this.current) return;
    this.paused = true;
    this.current.pause();
    // The next track was timed from the current one's end: start it over later.
    this.dropNext();
  }

  async seek(time: number): Promise<void> {
    if (!this.current) return;
    this.dropNext();
    await this.current.seek(time);
  }

  /** Stats summed over every track played so far (current and next included). */
  stats(): StreamingStats & { tracks: number } {
    const all = [...this.finished, this.current?.stats, this.next?.stats].filter(
      (s): s is StreamingStats => !!s
    );
    const sum = (f: (s: StreamingStats) => number) => all.reduce((a, s) => a + f(s), 0);
    return {
      tracks: all.length,
      decoder: this.current?.stats.decoder ?? null,
      fetch: { bytes: sum((s) => s.fetch.bytes), requests: sum((s) => s.fetch.requests) },
      chunks: sum((s) => s.chunks),
      underruns: sum((s) => s.underruns),
      heldBytes: sum((s) => s.heldBytes),
      maxHeldBytes: Math.max(0, ...all.map((s) => s.maxHeldBytes)),
      mainThreadMs: sum((s) => s.mainThreadMs),
      decoderMs: sum((s) => s.decoderMs),
      producedSec: sum((s) => s.producedSec),
      resyncSkipped: sum((s) => s.resyncSkipped),
    };
  }

  destroy(): void {
    this.dropNext();
    this.current?.destroy();
    this.current = null;
    this.master.disconnect();
  }

  private makeTrack(index: number): StreamingTrack {
    const t = new StreamingTrack({
      url: this.urls[index],
      ctx: this.ctx,
      destination: this.master,
      decoder: this.opts.decoder,
      aheadSec: this.opts.aheadSec,
      indexWholeFile: this.opts.indexWholeFile,
      chunkPolicy: this.opts.chunkPolicy,
      onDebug: this.opts.onDebug,
      onChunkScheduled: this.opts.onChunkScheduled,
    });
    t.onEndKnown = () => {
      if (t === this.current) this.prepareNext();
    };
    t.onEnded = () => {
      if (t === this.current) this.advance();
    };
    return t;
  }

  /** Once the current track's end is known, start the next one exactly there. */
  private prepareNext(): void {
    const cur = this.current;
    if (!cur || this.paused || this.next || this.index + 1 >= this.urls.length) return;
    const end = cur.endFrame;
    if (end === null) return;
    const n = this.makeTrack(this.index + 1);
    this.next = n;
    this.opts.onDebug?.(`streaming: next track ${this.index + 1} at frame ${end}`);
    void n.start(0, end).catch((e: unknown) => {
      this.opts.onDebug?.(`streaming: next track failed: ${(e as Error).message}`);
    });
  }

  private advance(): void {
    const old = this.current;
    if (old) this.finished.push({ ...old.stats, fetch: { ...old.stats.fetch } });
    old?.destroy();
    this.current = this.next;
    this.next = null;
    if (!this.current) {
      this.opts.onEnded?.();
      return;
    }
    this.index++;
    this.opts.onTrackChange?.(this.index);
    this.prepareNext();
  }

  private dropNext(): void {
    this.next?.destroy();
    this.next = null;
  }
}
