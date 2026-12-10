// ---------------------------------------------------------------------------
// Sequential byte stream over HTTP Range requests, pulled by the consumer.
// Not calling read() is the backpressure: at most one request is in flight,
// and an open-ended one (size Infinity) is held back by the connection
// itself (the browser stops taking data it isn't asked for).
// Network errors (and 408/429/5xx) are retried with backoff, resuming at the
// byte where the stream stopped; after the last retry read() throws.
// ---------------------------------------------------------------------------

export interface FetchStats {
  bytes: number;
  requests: number;
  retries: number;
}

/** Waits before each retry (ms); one entry per retry. */
export const DEFAULT_RETRY_DELAYS = [300, 1000, 3000];

function retryable(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

function isAbort(e: unknown): boolean {
  return e instanceof Error && e.name === 'AbortError';
}

export class RangeStream {
  /** Next byte the consumer will get. */
  pos: number;
  /** Whether the server honours Range (null until the first response). */
  rangeSupported: boolean | null = null;
  private readonly url: string;
  private readonly signal: AbortSignal;
  private readonly sizes: number[];
  private readonly stats: FetchStats;
  private readonly retryDelays: number[];
  private reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  /** Range requests made by this stream. */
  private n = 0;
  private got = 0;
  /** Server ignored Range and is sending the whole file: skip up to pos. */
  private skip = 0;
  private whole = false;
  private eof = false;
  /** The file's size from Content-Range, or null if the server didn't say. */
  private total: number | null = null;
  /** Failures in a row (reset by any successful read). */
  private failures = 0;

  /**
   * `sizes`: bytes per range request; the last entry repeats. Infinity: one
   * open-ended request for the rest of the file (`bytes=N-`), so a slow
   * origin's time to first byte (archive.org: ~1.3 s) is paid once, not per
   * range.
   */
  constructor(
    url: string,
    start: number,
    signal: AbortSignal,
    stats: FetchStats,
    sizes: number[],
    retryDelays: number[] = DEFAULT_RETRY_DELAYS
  ) {
    this.url = url;
    this.pos = start;
    this.signal = signal;
    this.stats = stats;
    this.sizes = sizes;
    this.retryDelays = retryDelays;
  }

  async read(): Promise<Uint8Array | null> {
    for (;;) {
      if (this.eof) return null;
      let value: Uint8Array | undefined;
      let done: boolean;
      try {
        if (!this.reader) await this.open();
        if (!this.reader) return null;
        ({ done, value } = await this.reader.read());
      } catch (e) {
        if (isAbort(e) || this.signal.aborted) throw e;
        await this.backoff(e);
        continue;
      }
      if (done || !value) {
        this.reader = null;
        if (this.whole) {
          this.eof = true;
          return null;
        }
        // A short range is the end of the file only if the file says so: a
        // server may cap its responses. With Content-Range's total, go by
        // that; without, ask again from here (the end is a 416 or nothing).
        if (this.total !== null ? this.pos >= this.total : this.got === 0) {
          this.eof = true;
          return null;
        }
        continue;
      }
      this.failures = 0;
      this.stats.bytes += value.length;
      let v = value;
      if (this.skip > 0) {
        const s = Math.min(this.skip, v.length);
        this.skip -= s;
        v = v.subarray(s);
        if (!v.length) continue;
      }
      this.got += v.length;
      this.pos += v.length;
      return v;
    }
  }

  /** Wait before retrying (resuming from pos), or throw once retries are spent. */
  private async backoff(e: unknown): Promise<void> {
    void this.reader?.cancel().catch(() => {});
    this.reader = null;
    const delay = this.retryDelays[this.failures];
    this.failures++;
    if (delay === undefined) throw e instanceof Error ? e : new Error(String(e));
    this.stats.retries++;
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(resolve, delay);
      this.signal.addEventListener(
        'abort',
        () => {
          clearTimeout(t);
          reject(new DOMException('aborted', 'AbortError'));
        },
        { once: true }
      );
    });
  }

  private async open(): Promise<void> {
    const size = this.sizes[Math.min(this.n++, this.sizes.length - 1)];
    this.stats.requests++;
    const res = await fetch(this.url, {
      headers: {
        Range: isFinite(size) ? `bytes=${this.pos}-${this.pos + size - 1}` : `bytes=${this.pos}-`,
      },
      signal: this.signal,
    });
    if (res.status === 416) {
      this.eof = true;
      return;
    }
    if (retryable(res.status)) throw new Error(`gapless streaming: HTTP ${res.status}`);
    if (!res.ok || !res.body) {
      // Not worth retrying (404, 403...): fail now.
      this.failures = this.retryDelays.length;
      throw new Error(`gapless streaming: HTTP ${res.status}`);
    }
    this.rangeSupported = res.status === 206;
    if (res.status === 206) {
      const m = /\/(\d+)\s*$/.exec(res.headers.get('Content-Range') ?? '');
      if (m) this.total = +m[1];
    }
    if (res.status === 200) {
      // No Range support: the body is the whole file from byte 0.
      this.whole = true;
      this.skip = this.pos;
    }
    this.got = 0;
    this.reader = res.body.getReader();
  }

  cancel(): void {
    this.eof = true;
    void this.reader?.cancel().catch(() => {});
    this.reader = null;
  }
}
