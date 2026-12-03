// Records the mono mix of its input continuously, posting blocks of up to
// 8192 frames tagged with the exact context frame of their first sample. If
// the context skips render quanta (currentFrame jumps), the block is cut there
// and the skip is reported, so positions stay exact.
class Rec extends AudioWorkletProcessor {
  constructor() {
    super();
    this.buf = new Float32Array(8192);
    this.n = 0;
    this.from = -1;
    this.next = -1;
  }
  flush() {
    if (!this.n) return;
    const d = this.buf.slice(0, this.n);
    this.port.postMessage({ from: this.from, data: d }, [d.buffer]);
    this.n = 0;
  }
  process(inputs) {
    const ch = inputs[0];
    if (this.next >= 0 && currentFrame !== this.next) {
      this.flush();
      const q = new Float32Array(128);
      for (let i = 0; i < 128; i++) { let s = 0; for (let c = 0; c < ch.length; c++) s += ch[c][i]; q[i] = ch.length ? s / ch.length : 0; }
      this.port.postMessage({ skip: currentFrame - this.next, at: this.next, frame: currentFrame, q });
    }
    this.next = currentFrame + 128;
    for (let i = 0; i < 128; i++) {
      if (this.n === 0) this.from = currentFrame + i;
      let s = 0;
      for (let c = 0; c < ch.length; c++) s += ch[c][i];
      this.buf[this.n++] = ch.length ? s / ch.length : 0;
      if (this.n === this.buf.length) this.flush();
    }
    return true;
  }
}
registerProcessor('rec3', Rec);
