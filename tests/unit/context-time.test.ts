import { describe, it, expect, vi } from 'vitest';
import { advanceTime } from '../setup';
import { atContextTime } from '../../src/utils/contextTime';

const ctx = () => (globalThis as unknown as { _mockAudioContext: AudioContext })._mockAudioContext;

describe('atContextTime', () => {
  it('calls back once the context clock reaches the time, not before', () => {
    const cb = vi.fn();
    atContextTime(ctx(), ctx().currentTime + 2, cb);
    advanceTime(1.999);
    expect(cb).not.toHaveBeenCalled();
    advanceTime(0.001);
    expect(cb).toHaveBeenCalledTimes(1);
    advanceTime(5);
    expect(cb).toHaveBeenCalledTimes(1);
  });

  it('calls back right after for a time already past', async () => {
    const cb = vi.fn();
    atContextTime(ctx(), ctx().currentTime - 1, cb);
    expect(cb).not.toHaveBeenCalled(); // not inside the call
    await Promise.resolve();
    expect(cb).toHaveBeenCalledTimes(1);
  });

  it('a cancelled callback never runs', () => {
    const cb = vi.fn();
    const cancel = atContextTime(ctx(), ctx().currentTime + 1, cb);
    cancel();
    advanceTime(2);
    expect(cb).not.toHaveBeenCalled();
  });
});
