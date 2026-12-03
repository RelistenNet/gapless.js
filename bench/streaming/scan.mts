// Offline: parse the file start, scan every frame, check Xing counts against
// the scan, and measure how far a TOC-estimated seek lands from the target.
import fs from 'node:fs';
import {
  parseStreamStart,
  FrameSplitter,
  tocByteFor,
  tocFractionAt,
  findFrameSync,
} from '../../src/streaming/mp3.ts';

for (const name of process.argv.slice(2)) {
  const b = new Uint8Array(fs.readFileSync(name));
  const CENTER = process.env.CENTER !== '0';
  const info = parseStreamStart(b.subarray(0, 262144))!;
  const sp = new FrameSplitter(info.audioOffset, info.header, true);
  const frames = sp.push(b.subarray(info.audioOffset), true);
  const offsets = frames.map((f) => f.offset);
  const sr = info.sampleRate,
    spf = info.samplesPerFrame;
  const x = info.xing!;
  console.log(name, {
    id3: info.firstFrameOffset,
    sr,
    ch: info.channels,
    xingFrames: x.frames,
    scanned: frames.length,
    xingBytes: x.bytes,
    fileAudioBytes: b.length - info.firstFrameOffset,
    delay: x.encoderDelay,
    padding: x.encoderPadding,
    encoder: x.encoder,
    startTrim: info.startTrim,
    endTrim: info.endTrim,
    totalSamples: info.totalSamples,
    durationSec: info.totalSamples! / sr,
    skipped: sp.skipped,
  });
  // TOC seek error: target t → byte → resync → landed frame (truth from scan) vs. estimate.
  const dur = info.totalSamples! / sr;
  const errs: number[] = [];
  for (let i = 0; i < 400; i++) {
    const t = ((i + 0.5) / 400) * dur;
    const rel = tocByteFor(x.toc!, x.bytes!, t / dur, CENTER);
    const s = findFrameSync(b, info.firstFrameOffset + rel, 3, true);
    const fIdx = offsets.indexOf(s);
    if (fIdx < 0) {
      console.log('resync landed off a frame boundary', t, s);
      continue;
    }
    const trueT = (fIdx * spf - info.startTrim) / sr;
    const estT = tocFractionAt(x.toc!, x.bytes!, s - info.firstFrameOffset, CENTER) * dur;
    errs.push(estT - trueT);
  }
  const abs = errs.map(Math.abs).sort((a, b) => a - b);
  console.log('seek estimate error (est - true, s): median |e|', abs[abs.length >> 1].toFixed(3), 'p90', abs[Math.floor(abs.length * 0.9)].toFixed(3), 'max', abs[abs.length - 1].toFixed(3), 'mean signed', (errs.reduce((a, b) => a + b, 0) / errs.length).toFixed(3));
}
