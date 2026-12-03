// ---------------------------------------------------------------------------
// Stateful MP3 frame decoders for the streaming prototype.
//
// Both keep decoder state (bit reservoir, MDCT overlap) across calls, so
// output is continuous however the stream is cut up: N frames in, N *
// samplesPerFrame samples out, in order.
//
// - 'webcodecs': WebCodecs AudioDecoder ('mp3'). Off the main thread,
//   asynchronous output. Chrome; Safari 26+ claims support (verify).
// - 'wasm': mpg123 compiled to WebAssembly (mpg123-decoder), synchronous on
//   the calling thread. Works anywhere WebAssembly does.
// ---------------------------------------------------------------------------

import { MP3_DECODER_DELAY } from './mp3';
import type { Mp3Frame } from './mp3';

export type DecoderKind = 'webcodecs' | 'wasm';

export interface DecodedPcm {
  /**
   * Raw sample index of this PCM's first sample: counted from the first audio
   * frame's first decoded sample, the decoder's own delay (529) included, as
   * ffmpeg and mpg123 output it.
   */
  rawStart: number;
  /** Planar, one Float32Array per channel, at the file's rate. */
  channels: Float32Array[];
}

/** One frame tagged with its index among the stream's audio frames. */
export interface IndexedFrame extends Mp3Frame {
  index: number;
}

export interface FrameDecoder {
  readonly kind: DecoderKind;
  /** Queue frames for decoding. PCM arrives through `onOutput`, in order. */
  decode(frames: IndexedFrame[]): void;
  /** Resolve once everything queued so far has come out of onOutput. */
  flush(): Promise<void>;
  /** Drop decoder state (after a seek). Queued work is discarded. */
  reset(): Promise<void>;
  /** Frames queued but not yet output. */
  readonly pending: number;
  /** Main-thread milliseconds this decoder has used (decoding or copying output). */
  readonly busyMs: number;
  /**
   * Samples this decoder emits past the stream's raw end (raw N × spf): 529
   * for one that strips its priming at the start and flushes it at the end
   * (WebKit), 0 otherwise. Known after the first output.
   */
  readonly tailExtra: number;
  close(): void;
  onOutput: (pcm: DecodedPcm) => void;
  onError: (e: Error) => void;
}

// ---- WebCodecs --------------------------------------------------------------

interface AudioDataLike {
  numberOfFrames: number;
  numberOfChannels: number;
  timestamp: number;
  format: string | null;
  copyTo(dest: Float32Array, opts: { planeIndex: number; format?: string }): void;
  close(): void;
}

interface AudioDecoderLike {
  configure(c: { codec: string; sampleRate: number; numberOfChannels: number }): void;
  decode(chunk: unknown): void;
  flush(): Promise<void>;
  reset(): void;
  close(): void;
  readonly decodeQueueSize: number;
  readonly state: string;
}

interface WebCodecsGlobals {
  AudioDecoder?: {
    new (init: { output: (d: AudioDataLike) => void; error: (e: Error) => void }): AudioDecoderLike;
    isConfigSupported(c: {
      codec: string;
      sampleRate: number;
      numberOfChannels: number;
    }): Promise<{ supported?: boolean }>;
  };
  EncodedAudioChunk?: new (init: {
    type: 'key' | 'delta';
    timestamp: number;
    data: Uint8Array;
  }) => unknown;
}

const wc = (): WebCodecsGlobals => globalThis as unknown as WebCodecsGlobals;

/** Whether this browser can decode MP3 with WebCodecs at this rate/channel count. */
export async function webCodecsSupportsMp3(sampleRate: number, channels: number): Promise<boolean> {
  const g = wc();
  if (!g.AudioDecoder || !g.EncodedAudioChunk) return false;
  try {
    const r = await g.AudioDecoder.isConfigSupported({
      codec: 'mp3',
      sampleRate,
      numberOfChannels: channels,
    });
    return r.supported === true;
  } catch {
    return false;
  }
}

/**
 * WebKit's AudioDecoder (AudioToolbox) drops the decoder's 529-sample priming
 * itself: its first output after configure/reset is short (623 of 1152
 * samples) and its flush emits a 529-sample tail. Counting its output from
 * the first frame fed, output sample j is raw sample j + 529 (verified
 * against ffmpeg on archive.org LAME files in Playwright WebKit 27.2).
 * Chrome's (FFmpeg) keeps the priming: one full block per frame, mapped by
 * timestamp.
 */
const PRIMING_STRIPPED_SHIFT = MP3_DECODER_DELAY;

class WebCodecsDecoder implements FrameDecoder {
  readonly kind = 'webcodecs' as const;
  onOutput: (pcm: DecodedPcm) => void = () => {};
  onError: (e: Error) => void = () => {};
  busyMs = 0;
  private dec: AudioDecoderLike;
  /** Frame index of each chunk in flight, in order (outputs map 1:1 to inputs). */
  private inFlight: number[] = [];
  private readonly sampleRate: number;
  private readonly channels: number;
  private readonly spf: number;
  /** Null until the first output after (re)configuring tells us how this decoder behaves. */
  private cumulative: { base: number; pos: number } | null | undefined = undefined;
  /** Frame index of the first frame fed since (re)configuring. */
  private firstFed: number | null = null;

  constructor(sampleRate: number, channels: number, spf: number) {
    this.sampleRate = sampleRate;
    this.channels = channels;
    this.spf = spf;
    this.dec = this.create();
  }

  private create(): AudioDecoderLike {
    const Decoder = wc().AudioDecoder;
    if (!Decoder) throw new Error('gapless streaming: no WebCodecs AudioDecoder');
    const dec = new Decoder({
      output: (d) => this.handle(d),
      error: (e) => this.onError(e),
    });
    dec.configure({ codec: 'mp3', sampleRate: this.sampleRate, numberOfChannels: this.channels });
    return dec;
  }

  private handle(d: AudioDataLike): void {
    const t0 = performance.now();
    try {
      // Output timestamps are the input's (µs); map back to the frame index.
      const frameIndex = Math.round((d.timestamp * this.sampleRate) / 1e6 / this.spf);
      while (this.inFlight.length && this.inFlight[0] <= frameIndex) this.inFlight.shift();
      const n = d.numberOfFrames;
      if (this.cumulative === undefined) {
        // A short first block: the decoder stripped its priming (WebKit).
        this.cumulative =
          n < this.spf
            ? { base: (this.firstFed ?? frameIndex) * this.spf + PRIMING_STRIPPED_SHIFT, pos: 0 }
            : null;
      }
      let rawStart = frameIndex * this.spf;
      if (this.cumulative) {
        rawStart = this.cumulative.base + this.cumulative.pos;
        this.cumulative.pos += n;
      }
      const chans: Float32Array[] = [];
      for (let c = 0; c < d.numberOfChannels; c++) {
        const a = new Float32Array(n);
        d.copyTo(a, { planeIndex: c, format: 'f32-planar' });
        chans.push(a);
      }
      this.busyMs += performance.now() - t0;
      this.onOutput({ rawStart, channels: chans });
    } finally {
      d.close();
    }
  }

  get pending(): number {
    return this.inFlight.length;
  }

  get tailExtra(): number {
    return this.cumulative ? PRIMING_STRIPPED_SHIFT : 0;
  }

  decode(frames: IndexedFrame[]): void {
    const t0 = performance.now();
    const Chunk = wc().EncodedAudioChunk;
    if (!Chunk) throw new Error('gapless streaming: no WebCodecs EncodedAudioChunk');
    for (const f of frames) {
      this.firstFed ??= f.index;
      this.inFlight.push(f.index);
      this.dec.decode(
        new Chunk({
          type: 'key',
          timestamp: Math.round(((f.index * this.spf) / this.sampleRate) * 1e6),
          data: f.data,
        })
      );
    }
    this.busyMs += performance.now() - t0;
  }

  flush(): Promise<void> {
    return this.dec.flush().then(() => {
      this.inFlight = [];
    });
  }

  async reset(): Promise<void> {
    this.inFlight = [];
    this.cumulative = undefined;
    this.firstFed = null;
    // reset() drops queued work but keeps the configuration... except that it
    // moves the decoder to 'unconfigured'. Configure again.
    this.dec.reset();
    this.dec.configure({
      codec: 'mp3',
      sampleRate: this.sampleRate,
      numberOfChannels: this.channels,
    });
  }

  close(): void {
    try {
      this.dec.close();
    } catch {
      /* already closed */
    }
  }
}

// ---- WASM (mpg123) ----------------------------------------------------------

interface MpegResult {
  channelData: Float32Array[];
  samplesDecoded: number;
}

interface MpegDecoderLike {
  ready: Promise<void>;
  reset(): Promise<void> | void;
  free(): Promise<void> | void;
  decodeFrames(frames: Uint8Array[]): MpegResult | Promise<MpegResult>;
}

/**
 * mpg123 in WebAssembly. With a worker decoder (mpg123-decoder's
 * MPEGDecoderWebWorker, the default where Worker exists) results come back
 * asynchronously, in order; otherwise it decodes synchronously on this thread.
 */
class WasmDecoder implements FrameDecoder {
  readonly kind = 'wasm' as const;
  onOutput: (pcm: DecodedPcm) => void = () => {};
  onError: (e: Error) => void = () => {};
  private dec: MpegDecoderLike;
  private readonly channels: number;
  private readonly spf: number;
  private queue: IndexedFrame[] = [];
  private inFlight = 0;
  private ready = false;
  /** Bumped by reset(): results of older batches are dropped. */
  private generation = 0;
  /** The last batch handed to the decoder (flush waits for it). */
  private last: Promise<void> = Promise.resolve();
  /** Milliseconds this thread spent decoding (sync) or handling results (worker). */
  busyMs = 0;
  readonly tailExtra = 0;

  constructor(dec: MpegDecoderLike, channels: number, spf: number) {
    this.dec = dec;
    this.channels = channels;
    this.spf = spf;
    void dec.ready.then(() => {
      this.ready = true;
      this.drain();
    });
  }

  get pending(): number {
    return this.queue.length + this.inFlight;
  }

  decode(frames: IndexedFrame[]): void {
    this.queue.push(...frames);
    if (this.ready) this.drain();
  }

  private emit(gen: number, first: number, r: MpegResult): void {
    if (gen !== this.generation || r.samplesDecoded <= 0) return;
    const t0 = performance.now();
    // Results may be views into WASM memory, or transferred arrays: copy.
    const chans = r.channelData.slice(0, this.channels).map((c) => c.slice(0, r.samplesDecoded));
    while (chans.length < this.channels) chans.push(chans[0].slice());
    this.busyMs += performance.now() - t0;
    this.onOutput({ rawStart: first * this.spf, channels: chans });
  }

  private drain(): void {
    while (this.queue.length) {
      // Contiguous runs only: an index gap means the caller re-synced.
      let n = 1;
      while (n < this.queue.length && n < 64 && this.queue[n].index === this.queue[n - 1].index + 1)
        n++;
      const batch = this.queue.splice(0, n);
      const gen = this.generation;
      const first = batch[0].index;
      const t0 = performance.now();
      const r = this.dec.decodeFrames(batch.map((f) => f.data));
      this.busyMs += performance.now() - t0;
      if (r instanceof Promise) {
        this.inFlight += batch.length;
        const prev = this.last;
        this.last = r.then(
          async (res) => {
            await prev;
            this.inFlight -= batch.length;
            this.emit(gen, first, res);
          },
          (e: unknown) => {
            this.inFlight -= batch.length;
            if (gen === this.generation)
              this.onError(e instanceof Error ? e : new Error(String(e)));
          }
        );
      } else {
        this.emit(gen, first, r);
      }
    }
  }

  async flush(): Promise<void> {
    if (!this.ready) await this.dec.ready;
    this.drain();
    await this.last;
  }

  async reset(): Promise<void> {
    this.queue = [];
    this.generation++;
    this.inFlight = 0;
    this.last = Promise.resolve();
    await this.dec.reset();
  }

  close(): void {
    this.queue = [];
    this.generation++;
    void Promise.resolve(this.dec.free()).catch(() => {});
  }
}

type Mpg123Module = {
  MPEGDecoder: new (o: { enableGapless: boolean }) => MpegDecoderLike;
  MPEGDecoderWebWorker: new (o: { enableGapless: boolean }) => MpegDecoderLike;
};

let _mpg123: Promise<Mpg123Module> | null = null;
/**
 * Load mpg123-decoder, once. Queue calls this at construction in STREAMING
 * mode where WebCodecs can't decode MP3, so a first play doesn't wait for it.
 */
export function loadWasmDecoder(): Promise<Mpg123Module> {
  _mpg123 ??= import('mpg123-decoder') as unknown as Promise<Mpg123Module>;
  return _mpg123;
}

const _webCodecsSupport = new Map<string, Promise<boolean>>();
/** webCodecsSupportsMp3, asked once per rate and channel count. */
export function webCodecsSupportsMp3Cached(sampleRate: number, channels: number): Promise<boolean> {
  const k = `${sampleRate}/${channels}`;
  let p = _webCodecsSupport.get(k);
  if (!p) {
    p = webCodecsSupportsMp3(sampleRate, channels);
    _webCodecsSupport.set(k, p);
  }
  return p;
}

/**
 * Get decoders ready before the first play: ask WebCodecs about the common
 * MP3 formats, and load the WASM decoder if WebCodecs can't do them.
 */
export async function prewarmDecoders(): Promise<void> {
  const ok = await Promise.all([
    webCodecsSupportsMp3Cached(44100, 2),
    webCodecsSupportsMp3Cached(48000, 2),
  ]);
  if (!ok.every(Boolean)) await loadWasmDecoder();
}

/**
 * Create a decoder. 'webcodecs' must be supported (see webCodecsSupportsMp3).
 * 'wasm' decodes in a worker where possible (`worker: false` keeps it on
 * this thread).
 */
export async function createDecoder(
  kind: DecoderKind,
  sampleRate: number,
  channels: number,
  samplesPerFrame: number,
  opts: { worker?: boolean } = {}
): Promise<FrameDecoder> {
  if (kind === 'webcodecs') return new WebCodecsDecoder(sampleRate, channels, samplesPerFrame);
  const mod = await loadWasmDecoder();
  const useWorker = (opts.worker ?? true) && typeof Worker !== 'undefined';
  // Trimming (LAME delay/padding) is ours, so it also works after a seek.
  const Ctor = useWorker ? mod.MPEGDecoderWebWorker : mod.MPEGDecoder;
  const dec = new Ctor({ enableGapless: false });
  await dec.ready;
  return new WasmDecoder(dec, channels, samplesPerFrame);
}
