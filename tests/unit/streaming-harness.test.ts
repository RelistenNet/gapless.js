import { describe, it, expect } from 'vitest';
import { Queue } from '../../src/Queue';
import { advanceTime } from '../setup';
import { playersFor } from '../fakeStreaming';

describe('fake streaming harness', () => {
  it('schedules the next track at the exact end and hands off', async () => {
    const started: string[] = [];
    const q = new Queue({
      tracks: ['a.mp3', 'b.mp3'],
      onStartNewTrack: (i) => started.push(i.key),
    });
    q.play();
    await Promise.resolve();
    await Promise.resolve();
    const a = playersFor('a.mp3')[0];
    const b = playersFor('b.mp3')[0];
    expect(a.endTime).toBe(180);
    expect(b).toBeDefined();
    expect(q.currentTrack?.machineState).toBe('streaming');
    expect(b.calls.find((c) => c.op === 'play')?.arg).toBe(180 * 44100);
    advanceTime(180);
    a.end();
    await Promise.resolve();
    await Promise.resolve();
    expect(q.currentTrackIndex).toBe(1);
    expect(q.isPlaying).toBe(true);
    expect(q.currentTrack?.currentTime).toBe(0);
    advanceTime(10);
    expect(q.currentTrack?.currentTime).toBe(10);
  });
});
