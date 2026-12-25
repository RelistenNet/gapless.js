// ---------------------------------------------------------------------------
// AudioSlot — an <audio> element, and the engine that has it now.
//
// In HTML5_ONLY every track of a queue plays on one element, taking it over
// in turn. Browsers allow playback per element: iOS Safari lets the element
// the listener's tap started go on playing whatever it's given, but refuses a
// new one that starts by itself, above all with the screen locked. An
// element per track stopped the music at the first track change there.
//
// A track that fell back from streaming has a slot of its own.
// ---------------------------------------------------------------------------

/** What an engine does with the events of the element it has. */
export interface AudioSlotOwner {
  onElementEnded(): void;
  onElementError(error: MediaError): void;
  onElementTime(): void;
  /** Another engine is taking the element: its position and source go with it. */
  onElementLost(): void;
}

export class AudioSlot {
  private _element: HTMLAudioElement | null = null;
  private _owner: AudioSlotOwner | null = null;

  /** Made on first use: a queue can be built where there is no Audio (a server). */
  get element(): HTMLAudioElement {
    if (this._element) return this._element;
    const a = new Audio();
    a.preload = 'none';
    a.controls = false;
    a.onended = () => {
      // Queued before the source was swapped: not the new owner's end.
      if (a.ended) this._owner?.onElementEnded();
    };
    a.onerror = () => {
      if (a.error) this._owner?.onElementError(a.error);
    };
    a.ontimeupdate = () => this._owner?.onElementTime();
    this._element = a;
    return a;
  }

  isOwnedBy(owner: AudioSlotOwner): boolean {
    return this._owner === owner;
  }

  /** Take the element. Returns whether it was someone else's (or no one's) until now. */
  claim(owner: AudioSlotOwner): boolean {
    if (this._owner === owner) return false;
    this._owner?.onElementLost();
    this._owner = owner;
    return true;
  }

  /** Stop the element and any download it has going, without an error event. */
  clear(owner: AudioSlotOwner): void {
    if (this._owner !== owner) return;
    this._owner = null;
    const a = this.element;
    a.pause();
    a.preload = 'none';
    a.removeAttribute('src');
    a.load();
  }
}
