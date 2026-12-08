// ---------------------------------------------------------------------------
// A play() the browser blocks (autoplay policy: the <audio> element's play()
// rejects with NotAllowedError) leaves nothing downloading: the element
// drops its source and stops buffering, and the queue stops. The next
// play() loads again.
//
// Only an element can be blocked this way: HTML5_ONLY, or a streaming track
// that fell back to an element. A streaming track has no element; an
// AudioContext the browser won't run is silent rather than rejected.
// ---------------------------------------------------------------------------

import { describe, it, expect, vi } from 'vitest';
import { Queue } from '../../src/Queue';
import type { Entry } from '../../src/types';
import { MockAudioElement } from '../setup';
import { playersFor } from '../fakeStreaming';

const flush = async (n = 20) => {
  for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0));
};
const entry = (key: string): Entry => ({ key, url: `${key}.mp3`, skipHEAD: true });

// oxlint-disable-next-line typescript/no-explicit-any
type Internal = any;

/** Every element's play() is refused, as under a blocking autoplay policy. */
function blockAutoplay() {
  class Blocked extends MockAudioElement {
    play = vi.fn(() => Promise.reject(new DOMException('Not allowed', 'NotAllowedError')));
  }
  vi.stubGlobal('Audio', Blocked);
}

describe('blocked play() on an element (HTML5_ONLY)', () => {
  it('stops the queue and the element buffering', async () => {
    blockAutoplay();
    const onPlayBlocked = vi.fn();
    const onError = vi.fn();
    const q = new Queue({ onPlayBlocked, onError, playbackMethod: 'HTML5_ONLY' });
    q.setEntries([entry('a'), entry('b')], { play: false });

    q.play();
    await flush();

    expect(onPlayBlocked).toHaveBeenCalledTimes(1);
    expect(onError).not.toHaveBeenCalled();

    const a = (q as Internal)._tracks[0];
    expect(a.playbackType).toBe('HTML5');
    expect(a.machineState).toBe('idle');
    expect(a.isPlaying).toBe(false);
    expect(a.webAudioLoadingState).toBe('NONE');
    expect(q.isPlaying).toBe(false);
    // The element dropped its source (aborting its fetch) and won't refetch on its own.
    expect(a.audio.removeAttribute).toHaveBeenCalledWith('src');
    expect(a.audio.load).toHaveBeenCalled();
    expect(a.audio.preload).toBe('none');
    // It gets its src back only when it is used again (assigning it now
    // would start a request in Firefox, preload="none" or not).
    expect(a.audio.src).toBe('');
    q.play();
    expect(a.audio.src).toBe('a.mp3');
  });

  it('the app sees a stopped queue inside onPlayBlocked', async () => {
    blockAutoplay();
    let playingInCallback: boolean | undefined;
    let trackStateInCallback: string | undefined;
    const q: Queue = new Queue({
      playbackMethod: 'HTML5_ONLY',
      onPlayBlocked: () => {
        playingInCallback = q.isPlaying;
        trackStateInCallback = (q as Internal)._tracks[0].machineState;
      },
    });
    q.setEntries([entry('a')], { play: false });
    q.play();
    await flush();
    expect(playingInCallback).toBe(false);
    expect(trackStateInCallback).toBe('idle');
  });

  it('a later play() starts the load again', async () => {
    blockAutoplay();
    const q = new Queue({ playbackMethod: 'HTML5_ONLY' });
    q.setEntries([entry('a')], { play: false });
    q.play();
    await flush();
    const a = (q as Internal)._tracks[0];
    expect(a.audio.src).toBe('');

    // The visitor clicked: allowed now.
    a.audio.play = vi.fn(() => {
      a.audio.paused = false;
      return Promise.resolve();
    });
    q.play();
    await flush();

    expect(a.audio.play).toHaveBeenCalled();
    expect(a.audio.src).toBe('a.mp3');
    expect(a.audio.preload).toBe('auto');
    expect(a.machineState).toBe('html5');
    expect(a.isPlaying).toBe(true);
    expect(q.isPlaying).toBe(true);
  });
});

describe('blocked play() on a streaming track that fell back to an element', () => {
  it('stops the queue and releases the element', async () => {
    blockAutoplay();
    const onPlayBlocked = vi.fn();
    const q = new Queue({ onPlayBlocked, preloadNumTracks: 0 });
    q.setEntries([entry('a'), entry('b')], { play: false });
    q.play();
    await flush();
    const a = (q as Internal)._tracks[0];
    expect(a.playbackType).toBe('WEBAUDIO');
    expect(onPlayBlocked).not.toHaveBeenCalled();

    // Streaming fails for good mid-play: the track carries on on an element,
    // whose play() the browser refuses.
    playersFor('a.mp3')[0].fail(new Error('download failed'));
    await flush();

    expect(a.playbackType).toBe('HTML5');
    expect(a.streamingFellBack).toBe(true);
    expect(onPlayBlocked).toHaveBeenCalledTimes(1);
    expect(q.isPlaying).toBe(false);
    expect(a.isPlaying).toBe(false);
    expect(a.machineState).toBe('idle');
    expect(a.audio.removeAttribute).toHaveBeenCalledWith('src');
    expect(a.audio.src).toBe('');
    expect(a.audio.preload).toBe('none');
  });
});
