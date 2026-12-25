// ---------------------------------------------------------------------------
// FilePreload — a whole file downloaded ahead, as a blob: URL.
//
// How HTML5_ONLY preloads. A second <audio> element could buffer the next
// track, but the queue plays on one (see AudioSlot), and an element can't
// take over what another has buffered. Given a blob: URL, the one element
// starts the next track with no request to wait for.
// ---------------------------------------------------------------------------

/** Files larger than this aren't held in memory: they play from the network. */
const MAX_BYTES = 100 * 1024 * 1024;

export class FilePreload {
  /** The file's blob: URL once it is all here, until dispose(). */
  url: string | null = null;
  private readonly _abort = new AbortController();

  constructor(source: string, onDebug: (msg: string) => void) {
    this._load(source).then(
      () => onDebug(this.url ? 'preloaded' : 'not preloaded'),
      // No CORS, offline, aborted: the element plays it from the network.
      (e: unknown) => onDebug(`not preloaded: ${String(e)}`)
    );
  }

  private async _load(source: string): Promise<void> {
    const { signal } = this._abort;
    const res = await fetch(source, { signal, priority: 'low' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    if (Number(res.headers.get('content-length')) > MAX_BYTES) {
      this._abort.abort();
      throw new Error('too large to hold');
    }
    const blob = await res.blob();
    if (!signal.aborted) this.url = URL.createObjectURL(blob);
  }

  /** Stop the download, or let go of the file. */
  dispose(): void {
    this._abort.abort();
    if (this.url) URL.revokeObjectURL(this.url);
    this.url = null;
  }
}
