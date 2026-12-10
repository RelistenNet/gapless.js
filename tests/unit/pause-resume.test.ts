// ---------------------------------------------------------------------------
// Pause, then play: the run that was paused plays on from where it stopped.
// ---------------------------------------------------------------------------

import { describe, it, expect } from 'vitest';
import { Queue } from '../../src/Queue';
import { advanceTime } from '../setup';
import { playersFor, type FakePlayer } from '../fakeStreaming';

const flush = async (n = 4) => {
  for (let i = 0; i < n; i++) await Promise.resolve();
};

const ops = (p: FakePlayer, op: string) => p.calls.filter((c) => c.op === op);

describe('pause, then play', () => {
  it('resumes the paused run even when its position moved while paused', async () => {
    // A TOC-estimated seek's landing is corrected once the download reaches
    // it, which can be while paused: the paused position then reads 0.235 s
    // on. Preparing a new run from the old reading would replay that much.
    const q = new Queue({ tracks: ['p.mp3'] });
    q.play();
    await flush();
    advanceTime(5);
    const p = playersFor('p.mp3').at(-1)!;
    q.pause();
    const preparesBefore = ops(p, 'prepare').length;
    (p as unknown as { _pausedAt: number })._pausedAt += 0.235;
    q.play();
    await flush();
    expect(ops(p, 'prepare')).toHaveLength(preparesBefore);
    expect(ops(p, 'play').length).toBeGreaterThanOrEqual(2);
    expect(q.currentTrack!.currentTime).toBeCloseTo(5.235, 3);
  });

  it('a seek while paused still goes where it was asked', async () => {
    const q = new Queue({ tracks: ['s.mp3'] });
    q.play();
    await flush();
    advanceTime(5);
    const p = playersFor('s.mp3').at(-1)!;
    q.pause();
    q.seek(42);
    q.play();
    await flush();
    expect(ops(p, 'prepare').at(-1)!.arg).toBeCloseTo(42, 3);
    expect(q.currentTrack!.currentTime).toBeCloseTo(42, 3);
  });
});
