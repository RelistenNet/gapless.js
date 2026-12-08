// ---------------------------------------------------------------------------
// Vitest global test setup — Web Audio API mocks
//
// Vitest runs in happy-dom which provides a browser-like environment but
// does NOT implement Web Audio API. We provide a minimal, controllable mock
// that lets us test all state machine transitions and timing calculations
// in pure Node.js without a real browser.
// ---------------------------------------------------------------------------

import { vi, type Mock, beforeEach } from 'vitest';
import { _resetAudioContext, _setAudioContext } from '../src/utils/audioContext';

// ---------------------------------------------------------------------------
// Controllable AudioContext clock
// ---------------------------------------------------------------------------
let _contextTime = 0;

/**
 * Constant sources with a stop time (atContextTime's cues): they end when the
 * clock passes it, as on a real context. Buffer sources end only when a test
 * says so (simulateEnded).
 */
let _cues: MockConstantSourceNode[] = [];

/** Advance the mock AudioContext clock by `seconds`, ending the cues it passes. */
export function advanceTime(seconds: number): void {
  _contextTime += seconds;
  const due = _cues.filter((c) => c.stopAt! <= _contextTime);
  _cues = _cues.filter((c) => c.stopAt! > _contextTime);
  for (const c of due) c.onended?.();
}

/** Reset the mock clock to zero. */
export function resetTime(): void {
  _contextTime = 0;
  _cues = [];
}

// ---------------------------------------------------------------------------
// Mock AudioBufferSourceNode
// ---------------------------------------------------------------------------
export class MockAudioBufferSourceNode {
  buffer: AudioBuffer | null = null;
  onended: (() => void) | null = null;
  playbackRate = { value: 1 };
  private _started = false;
  private _stopped = false;

  connect: Mock = vi.fn();
  disconnect: Mock = vi.fn();

  start = vi.fn((_when?: number, _offset?: number) => {
    if (this._started) throw new Error('InvalidStateError: already started');
    this._started = true;
  });

  stop = vi.fn(() => {
    if (this._stopped) throw new Error('InvalidStateError: already stopped');
    this._stopped = true;
  });

  /** Test helper: simulate the node reaching its natural end. */
  simulateEnded(): void {
    this.onended?.();
  }
}

// ---------------------------------------------------------------------------
// Mock ConstantSourceNode: ends when the clock passes its stop time
// ---------------------------------------------------------------------------
export class MockConstantSourceNode {
  offset = { value: 1 };
  onended: (() => void) | null = null;
  stopAt: number | null = null;
  connect: Mock = vi.fn();
  disconnect: Mock = vi.fn();
  start: Mock = vi.fn();
  stop = vi.fn((when = _contextTime) => {
    if (this.stopAt !== null) throw new Error('InvalidStateError: already stopped');
    this.stopAt = when;
    // Already due: ends right after, as a real one would (not inside stop()).
    if (when <= _contextTime) queueMicrotask(() => this.onended?.());
    else _cues.push(this);
  });
}

// ---------------------------------------------------------------------------
// Mock GainNode
// ---------------------------------------------------------------------------
export class MockGainNode {
  gain: {
    value: number;
    setValueAtTime: Mock;
    linearRampToValueAtTime: Mock;
    cancelScheduledValues: Mock;
    setValueCurveAtTime: Mock;
  } = {
    value: 1,
    setValueAtTime: vi.fn(),
    linearRampToValueAtTime: vi.fn(),
    cancelScheduledValues: vi.fn(),
    setValueCurveAtTime: vi.fn(),
  };
  connect: Mock = vi.fn();
  disconnect: Mock = vi.fn();
}

/**
 * Mock AnalyserNode: getFloatTimeDomainData copies the newest fftSize samples
 * of `samples` (set by a test), zero-padded on the left; silence by default.
 */
export class MockAnalyserNode {
  fftSize = 2048;
  samples: Float32Array = new Float32Array(0);
  connect: Mock = vi.fn();
  disconnect: Mock = vi.fn();
  getFloatTimeDomainData = vi.fn((out: Float32Array) => {
    out.fill(0);
    const src = this.samples.subarray(Math.max(0, this.samples.length - out.length));
    out.set(src, out.length - src.length);
  });
}

export class MockMediaElementAudioSourceNode {
  connect: Mock = vi.fn();
  disconnect: Mock = vi.fn();
  constructor(public mediaElement: unknown) {}
}

// ---------------------------------------------------------------------------
// Mock AudioBuffer
// ---------------------------------------------------------------------------
export class MockAudioBuffer {
  /** Optional per-channel sample data; without it every sample is 0.5. */
  channels: Float32Array[] | null = null;

  constructor(
    public duration: number,
    public numberOfChannels = 2,
    public sampleRate = 44100
  ) {}

  /** A buffer holding `data` (mono) at `sampleRate`. */
  static from(data: Float32Array, sampleRate = 44100): MockAudioBuffer {
    const b = new MockAudioBuffer(data.length / sampleRate, 1, sampleRate);
    b.channels = [data];
    return b;
  }

  get length(): number {
    return this.channels ? this.channels[0].length : Math.round(this.duration * this.sampleRate);
  }

  getChannelData = vi.fn((channel: number) => {
    if (this.channels) return this.channels[channel];
    return new Float32Array(this.length).fill(0.5);
  });
}

// ---------------------------------------------------------------------------
// Mock AudioContext
// ---------------------------------------------------------------------------
export class MockAudioContext {
  get currentTime(): number {
    return _contextTime;
  }
  state: AudioContextState = 'running';
  baseLatency = 0;
  sampleRate = 44100;

  destination = {};
  createBufferSource = vi.fn(() => new MockAudioBufferSourceNode());
  createConstantSource = vi.fn(() => new MockConstantSourceNode());
  createGain = vi.fn(() => new MockGainNode());
  createMediaElementSource = vi.fn((el: unknown) => new MockMediaElementAudioSourceNode(el));
  createAnalyser = vi.fn(() => new MockAnalyserNode());
  resume = vi.fn(() => Promise.resolve());
  suspend = vi.fn(() => Promise.resolve());
  close = vi.fn(() => Promise.resolve());

  decodeAudioData = vi.fn(
    (_buf: ArrayBuffer, success?: (b: AudioBuffer) => void): Promise<AudioBuffer> => {
      const mockBuffer = new MockAudioBuffer(180) as unknown as AudioBuffer;
      success?.(mockBuffer);
      return Promise.resolve(mockBuffer);
    }
  );
}

// ---------------------------------------------------------------------------
// Mock HTMLAudioElement
// ---------------------------------------------------------------------------
export class MockAudioElement {
  src = '';
  preload = 'none';
  volume = 1;
  controls = false;
  currentTime = 0;
  duration = NaN;
  paused = true;
  seeking = false;
  playbackRate = 1;
  readyState = 0;
  loop = false;
  muted = false;

  ended = false;

  // Event handlers
  onerror: ((e: unknown) => void) | null = null;
  onended: (() => void) | null = null;
  private _listeners: Record<
    string,
    Array<{ cb: EventListenerOrEventListenerObject; once: boolean }>
  > = {};

  play = vi.fn(() => {
    this.paused = false;
    return Promise.resolve();
  });

  pause = vi.fn(() => {
    this.paused = true;
  });

  load: Mock = vi.fn();

  removeAttribute = vi.fn((name: string) => {
    if (name === 'src') this.src = '';
  });

  addEventListener = vi.fn(
    (type: string, cb: EventListenerOrEventListenerObject, opts?: AddEventListenerOptions) => {
      if (!this._listeners[type]) this._listeners[type] = [];
      this._listeners[type].push({ cb, once: !!opts?.once });
    }
  );

  removeEventListener = vi.fn((type: string, cb: EventListenerOrEventListenerObject) => {
    const arr = this._listeners[type];
    if (arr) this._listeners[type] = arr.filter((l) => l.cb !== cb);
  });

  private _dispatchListeners(type: string): void {
    const arr = this._listeners[type];
    if (!arr) return;
    for (const l of [...arr]) {
      if (typeof l.cb === 'function') l.cb(new Event(type));
      else l.cb.handleEvent(new Event(type));
      if (l.once) this._listeners[type] = this._listeners[type].filter((x) => x !== l);
    }
  }

  /** Test helper: simulate the track ending. */
  simulateEnded(): void {
    this.paused = true;
    this.ended = true;
    this.onended?.();
  }

  /** Test helper: simulate the track loading metadata (sets duration). */
  simulateLoadedMetadata(duration: number): void {
    this.duration = duration;
    this.readyState = 1; // HAVE_METADATA
    this._dispatchListeners('loadedmetadata');
  }
}

// ---------------------------------------------------------------------------
// Mock fetch
// ---------------------------------------------------------------------------
export function mockFetchSuccess(arrayBuffer = new ArrayBuffer(1024)): Mock {
  const spy = vi.fn().mockResolvedValue({
    ok: true,
    url: '',
    redirected: false,
    arrayBuffer: () => Promise.resolve(arrayBuffer),
  });
  vi.stubGlobal('fetch', spy);
  return spy;
}

export function mockFetchRedirect(finalUrl: string, arrayBuffer = new ArrayBuffer(1024)): void {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockImplementation((_url: string, opts?: RequestInit) => {
      if (opts?.method === 'HEAD') {
        return Promise.resolve({ ok: true, url: finalUrl, redirected: true });
      }
      return Promise.resolve({
        ok: true,
        url: finalUrl,
        redirected: false,
        arrayBuffer: () => Promise.resolve(arrayBuffer),
      });
    })
  );
}

export function mockFetchFailure(): void {
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('Network error')));
}

// ---------------------------------------------------------------------------
// Install globals before each test
// ---------------------------------------------------------------------------
beforeEach(async () => {
  resetTime();
  // Imported here, not at the top: it loads the streaming modules, which a
  // test's vi.mock (of the decoders, say) must get to first.
  const { installFakeStreaming } = await import('./fakeStreaming');
  installFakeStreaming();

  // Build a fresh mock AudioContext for this test and inject it directly into
  // the lazy singleton cache. This avoids the `new Ctor()` constructor path
  // entirely (vi.fn().mockImplementation(() => instance) is not newable).
  const mockCtx = new MockAudioContext();
  _setAudioContext(mockCtx as unknown as AudioContext);

  // Expose the mock context so tests can inspect it directly
  (globalThis as unknown as { _mockAudioContext: MockAudioContext })._mockAudioContext = mockCtx;

  vi.stubGlobal('Audio', MockAudioElement);

  // Default: fetch succeeds
  mockFetchSuccess();

  // requestAnimationFrame shim (happy-dom may not have it)
  if (typeof requestAnimationFrame === 'undefined') {
    vi.stubGlobal(
      'requestAnimationFrame',
      vi.fn((cb: FrameRequestCallback) => {
        setTimeout(() => cb(0), 0);
        return 0;
      })
    );
    vi.stubGlobal('cancelAnimationFrame', vi.fn());
  }
});
