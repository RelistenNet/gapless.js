// ---------------------------------------------------------------------------
// Sequential byte stream over HTTP Range requests, pulled by the consumer.
// Not calling read() is the backpressure: at most one range is in flight.
// ---------------------------------------------------------------------------

export interface FetchStats {
  bytes: number;
  requests: number;
}

export class RangeStream {
  /** Next byte the consumer will get. */
  pos: number;
  private readonly url: string;
  private readonly signal: AbortSignal;
  private readonly sizes: number[];
  private readonly stats: FetchStats;
  private reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  /** Range requests made by this stream. */
  private n = 0;
  /** Bytes asked for in the current range. */
  private asked = 0;
  private got = 0;
  /** Server ignored Range and is sending the whole file: skip up to pos. */
  private skip = 0;
  private whole = false;
  private eof = false;

  /**
   * `sizes`: bytes per range request; the last entry repeats. A small first
   * range gets the first frames sooner on a slow link.
   */
  constructor(url: string, start: number, signal: AbortSignal, stats: FetchStats, sizes: number[]) {
    this.url = url;
    this.pos = start;
    this.signal = signal;
    this.stats = stats;
    this.sizes = sizes;
  }

  async read(): Promise<Uint8Array | null> {
    for (;;) {
      if (this.eof) return null;
      if (!this.reader) await this.open();
      if (!this.reader) return null;
      const { done, value } = await this.reader.read();
      if (done) {
        this.reader = null;
        // A short range means the file ended inside it.
        if (this.whole || this.got < this.asked) {
          this.eof = true;
          return null;
        }
        continue;
      }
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

  private async open(): Promise<void> {
    const size = this.sizes[Math.min(this.n++, this.sizes.length - 1)];
    this.stats.requests++;
    const res = await fetch(this.url, {
      headers: { Range: `bytes=${this.pos}-${this.pos + size - 1}` },
      signal: this.signal,
    });
    if (res.status === 416) {
      this.eof = true;
      return;
    }
    if (!res.ok || !res.body) throw new Error(`gapless streaming: HTTP ${res.status}`);
    if (res.status === 200) {
      // No Range support: the body is the whole file from byte 0.
      this.whole = true;
      this.skip = this.pos;
    }
    this.asked = size;
    this.got = 0;
    this.reader = res.body.getReader();
  }

  cancel(): void {
    this.eof = true;
    void this.reader?.cancel().catch(() => {});
    this.reader = null;
  }
}
