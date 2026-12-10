// ---------------------------------------------------------------------------
// webAudioLoadingState says whether a track has audio to play, not whether
// it's been asked to play.
// ---------------------------------------------------------------------------

import { describe, it, expect } from 'vitest';
import { Queue } from '../../src/Queue';
import { playersFor } from '../fakeStreaming';

const flush = async (n = 4) => {
  for (let i = 0; i < n; i++) await Promise.resolve();
};

describe('webAudioLoadingState', () => {
  it('is LOADING while a play waits for its start to download, LOADED once it has audio', async () => {
    const q = new Queue({ tracks: ['w.mp3'] });
    q.play();
    await flush();
    const p = playersFor('w.mp3').at(-1)!;
    // As a real run is between play() and its start being downloaded (the
    // fake is ready at once).
    p.readyNotified = false;
    expect(q.currentTrack!.isPlaying).toBe(true);
    expect(q.currentTrack!.webAudioLoadingState).toBe('LOADING');
    p.readyNotified = true;
    expect(q.currentTrack!.webAudioLoadingState).toBe('LOADED');
  });
});
