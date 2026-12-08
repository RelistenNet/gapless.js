<img src="./artifacts/icon.svg" width="64" height="64" alt="gapless.js logo">

![gapless.js diagram](./artifacts/graph.svg)

# Gapless.js

[![CI](https://github.com/RelistenNet/gapless.js/actions/workflows/ci.yml/badge.svg)](https://github.com/RelistenNet/gapless.js/actions/workflows/ci.yml)
[![Bundle Size](https://deno.bundlejs.com/badge?q=gapless&treeshake=[{+default+}])](https://bundlejs.com/?q=gapless&treeshake=[{+default+}])

Gapless audio player for the web. Takes an array of MP3 tracks, decodes them as they download, and plays them on the Web Audio clock, so one track runs into the next without a gap (or crossfades into it).

Its one production dependency is mpg123-decoder, a WASM MP3 decoder for browsers whose WebCodecs can't decode MP3.

It has a dead simple API and is easy to get up and running.

Built for [Relisten.net](https://relisten.net), where playing back gapless live tracks is paramount.

**[Live Demo](https://gapless.saewitz.com)**

## Install

```bash
pnpm install gapless
```

## Quick Start

```javascript
import Queue from 'gapless';

const player = new Queue({
  tracks: [
    'https://example.com/track1.mp3',
    'https://example.com/track2.mp3',
    'https://example.com/track3.mp3',
  ],
  onProgress: (track) => {
    console.log(`${track.currentTime} / ${track.duration}`);
  },
  onEnded: () => {
    console.log('Queue finished');
  },
});

player.play();
```

## API

### Constructor Options (`GaplessOptions`)

```typescript
const player = new Queue({
  tracks: [], // Initial list of track URLs
  onProgress: (info) => {}, // Called at ~60fps while playing
  onEnded: () => {}, // Called when the last track ends
  onPlayNextTrack: (info) => {}, // Called when advancing to next track
  onPlayPreviousTrack: (info) => {}, // Called when going to previous track
  onStartNewTrack: (info) => {}, // Called whenever a new track becomes current
  onError: (error) => {}, // Called on audio errors
  onPlayBlocked: () => {}, // Called when autoplay is blocked by the browser
  onDebug: (msg) => {}, // Internal debug messages (development only)
  onBuffering: (buffering, info) => {}, // The current track ran out of audio (true) or resumed (false)
  playbackMethod: 'STREAMING', // 'STREAMING' | 'HTML5_ONLY'
  trackMetadata: [], // Per-track metadata (aligned by index)
  volume: 1, // Initial volume, 0.0–1.0
  preloadNumTracks: 1, // Number of tracks to preload ahead (0 to disable)
  playbackRate: 1, // Initial playback rate, 0.25–4.0 (HTML5_ONLY; STREAMING plays at 1)
  repeat: 'off', // 'off' | 'all' | 'one'
  crossfade: 0, // Default crossfade between tracks, in seconds (0 = gapless)
});
```

### Methods

| Method                               | Description                                                      |
| ------------------------------------ | ---------------------------------------------------------------- |
| `play()`                             | Start or resume playback                                         |
| `pause()`                            | Pause playback                                                   |
| `togglePlayPause()`                  | Toggle between play and pause                                    |
| `next()`                             | Advance to the next track                                        |
| `previous()`                         | Go to previous track (restarts current track if > 8s in)         |
| `gotoTrack(index, playImmediately?)` | Jump to a track by index                                         |
| `seek(time)`                         | Seek to a position in seconds                                    |
| `setVolume(volume)`                  | Set volume (0.0–1.0)                                             |
| `setPlaybackRate(rate)`              | Set playback rate (0.25–4.0), reschedules gapless transitions    |
| `addTrack(url, options?)`            | Add a track to the end of the queue                              |
| `removeTrack(index)`                 | Remove a track by index                                          |
| `setRepeat(mode)`                    | `'off'`, `'all'` (loop the list) or `'one'` (loop the track)     |
| `setCrossfade(seconds)`              | Default crossfade for entries without their own; 0 is gapless    |
| `resumeAudioContext()`               | Resume the AudioContext (for browsers that require user gesture) |
| `destroy()`                          | Clean up all resources                                           |

### Getters

| Getter              | Type                     | Description                                    |
| ------------------- | ------------------------ | ---------------------------------------------- |
| `currentTrack`      | `TrackInfo \| undefined` | Snapshot of the current track                  |
| `currentTrackIndex` | `number`                 | Index of the current track                     |
| `tracks`            | `readonly TrackInfo[]`   | Snapshot of all tracks                         |
| `isPlaying`         | `boolean`                | Whether the queue is playing                   |
| `isPaused`          | `boolean`                | Whether the queue is paused                    |
| `volume`            | `number`                 | Current volume                                 |
| `playbackRate`      | `number`                 | Current playback rate                          |
| `preloadNumTracks`  | `number`                 | Number of tracks to preload ahead (read/write) |
| `keys`              | `string[]`               | Entry keys in play order                       |
| `currentKey`        | `string \| null`         | Key of the current entry                       |
| `repeat`            | `RepeatMode`             | Current repeat mode                            |
| `crossfade`         | `number`                 | Default crossfade, in seconds                  |

### Editing the queue by key

Every entry has a stable `key`. Editing by key never interrupts the playing
entry, keeps downloaded audio for entries that stay in the queue, and only
reschedules the gapless transition when the entry after the current one
changes.

```typescript
player.setEntries(
  [
    { key: 't1', url: 'https://example.com/1.mp3', metadata: { title: 'One' } },
    { key: 't2', url: 'https://example.com/2.mp3' },
  ],
  { startKey: 't1', startTime: 0, play: false }
);

player.insert([{ key: 'n1', url: 'https://example.com/n1.mp3' }], { after: 'current' });
player.move('t2', { after: 'start' }); // after: a key, 'current', 'start' or 'end'
player.remove('n1'); // removing the playing entry advances to the next one
player.goto('t2', { play: true, startTime: 30 });
```

Keys must be unique within the queue: `setEntries`, `insert` and `addTrack`
throw on a duplicate key, before changing anything.

`setEntries` reconciles by key. If the playing entry's key is still in the new
list, it keeps playing and `startKey` is ignored; otherwise playback moves to
`startKey`, or to the first entry.

#### Shuffling and reordering mid-track

The list plays in the order given, and gapless has no shuffle mode of its own:
the app decides the order (for example, to keep a "play next" section out of
the shuffle) and passes it to `setEntries`. Reordering while a track plays is
safe at any point:

- the current entry keeps playing, untouched;
- if the entry after it changed, the old one's scheduled gapless start is
  cancelled, and the new one is preloaded and scheduled;
- entries that left the preload window (the current entry plus the next
  `preloadNumTracks`) are unloaded: downloads are aborted, so they don't
  compete with the entries about to play, and what they downloaded is
  released. An entry that comes back into the window loads again.

#### Repeat

- `'all'` loops the list. The wrap from the last entry to the first is gapless.
- `'one'` restarts the current entry when it ends and fires `onStartNewTrack`
  again. The restart is not sample-gapless. `next()` still moves on.

#### Snapshot and restore

```typescript
localStorage.queue = JSON.stringify(player.snapshot());
// { entries, currentKey, currentTime, repeat }

player.restore(JSON.parse(localStorage.queue)); // paused at the saved position
```

`snapshot()` keeps the URLs entries were created with, not redirect targets.

#### Change events

```typescript
const unsubscribe = player.onChange(({ keys, currentKey, repeat }) => {});
```

`onChange` fires when the order, the current entry or the repeat mode changes,
and not for progress, play/pause or seeks. It's called in a microtask after the
edit, once per edit, so a listener may edit the queue itself.

`addTrack`, `removeTrack` and `gotoTrack` still work by index. Entries added
with `addTrack` get a generated key, or pass `{ key }` in its options.

### `TrackInfo`

All callbacks and getters return `TrackInfo` objects — plain data snapshots with no methods:

```typescript
interface TrackInfo {
  index: number; // Position in the queue
  key: string; // Stable identity across reorders
  currentTime: number; // Playback position in seconds
  duration: number; // Total duration (NaN until loaded)
  isPlaying: boolean;
  isPaused: boolean;
  volume: number;
  trackUrl: string; // Resolved audio URL
  playbackType: 'HTML5' | 'WEBAUDIO';
  webAudioLoadingState: 'NONE' | 'LOADING' | 'LOADED' | 'ERROR';
  metadata?: TrackMetadata;
  playbackRate: number; // Current playback rate
  machineState: string; // Internal state machine state
}
```

### `AddTrackOptions`

```typescript
player.addTrack('https://example.com/track.mp3', {
  skipHEAD: true, // Skip HEAD request for URL resolution
  metadata: {
    title: 'Track Title',
    artist: 'Artist',
    album: 'Album',
    artwork: [{ src: 'https://example.com/art.jpg', sizes: '512x512', type: 'image/jpeg' }],
  },
});
```

#### Clips

Pass `start` and/or `end` (seconds into the file) to play only part of a file. Entries passed to `setEntries`/`insert` take the same fields, and `snapshot()` keeps them.

```typescript
player.addTrack('https://example.com/set.mp3', { start: 754.2, end: 1131.8 });
```

Times the queue reports and accepts (`currentTime`, `duration`, `seek`) are relative to the clip, so a clip behaves like a short track. Consecutive clips, from the same file or from different files, join gaplessly: a clip starts downloading at `start` and stops exactly at `end`. Clips of the same file share one download. On an `<audio>` element (`HTML5_ONLY`, or a file that can't be streamed) a clip is stopped by polling and can run a little past `end` (up to ~250 ms in a background tab). `setEntries` and `restore` rebuild an entry whose `url`, `start` or `end` changed, except the playing one, which keeps playing what it was.

#### Crossfades

Transitions are gapless by default. Set `crossfade` (seconds) on an entry to fade into it from the entry before, or on the queue as the default for every transition. An entry's own value wins, so `crossfade: 0` keeps one transition gapless under a queue default.

```typescript
// A playlist of jams: fade between clips from different shows.
player.setEntries([
  { key: 'jam-1', url: 'show-a.mp3', start: 754.2, end: 1131.8 },
  { key: 'jam-2', url: 'show-b.mp3', start: 2210, end: 2694.5, crossfade: 6 },
]);
```

The next entry starts `crossfade` seconds before the current one ends, and the two cross on equal-power curves, so the level stays even. The queue moves to the next entry when the current one finishes fading out. The fade is shortened to fit either entry and the time left, and becomes a gapless cut when under 0.1 s is left.

Both entries must be streaming: an entry playing on an `<audio>` element (`HTML5_ONLY`, or a file that can't be streamed) doesn't fade, and the transition into or out of it is a cut.

Pausing or seeking mid-fade stops the incoming entry; on resume it starts over with a fade over the time left. Skipping to the next entry mid-fade starts it from its beginning. `setEntries` and `restore` apply a changed `crossfade` to an entry already in the queue.

### `TrackMetadata`

Metadata is used for the [Media Session API](https://developer.mozilla.org/en-US/docs/Web/API/Media_Session_API) (lock screen controls, browser media UI) and can contain arbitrary additional fields:

```typescript
interface TrackMetadata {
  title?: string;
  artist?: string;
  album?: string;
  artwork?: MediaImage[];
  [key: string]: unknown;
}
```

## Playback Method

The `playbackMethod` option controls how audio is rendered:

| Value                   | Behavior                                                                         | Use case                                               |
| ----------------------- | -------------------------------------------------------------------------------- | ------------------------------------------------------ |
| `'STREAMING'` (default) | Decodes each MP3 as it downloads and plays it on Web Audio from the first sample | Gapless and crossfaded playback of remote MP3s         |
| `'HTML5_ONLY'`          | `<audio>` elements only, no Web Audio                                            | When Web Audio is unavailable or unwanted; not gapless |

STREAMING needs the files to be MP3, served with CORS headers and `Range` support. A file that isn't plays on an `<audio>` element instead (with an `onDebug` note), and the transitions into and out of it are cuts rather than gapless. Files with a LAME header join sample-exactly; without one, a join can be off by a few milliseconds. STREAMING plays at rate 1: `playbackRate` and `setPlaybackRate` are ignored. `onBuffering` reports when the current track runs out of audio on a slow connection, and when it resumes.

`'HYBRID'` and `'WEBAUDIO_ONLY'` (v5 alphas and earlier) are deprecated and play as `'STREAMING'`.

## Preload Count

Control how many tracks are preloaded ahead of the current track. The default, 1, is the next track: all gapless playback needs. Raise it to ride out a flaky connection.

```javascript
const player = new Queue({
  tracks: ['a.mp3', 'b.mp3', 'c.mp3', 'd.mp3'],
  preloadNumTracks: 2, // Preload 2 tracks ahead (default: 1)
});

// Can also be changed at runtime:
player.preloadNumTracks = 0; // Disable preloading
player.preloadNumTracks = 3; // Preload 3 ahead
```

## Playback Rate

Control the speed of playback (0.25x to 4x). `HTML5_ONLY` only: `STREAMING` plays at 1x.

```javascript
const player = new Queue({
  tracks: ['a.mp3', 'b.mp3'],
  playbackMethod: 'HTML5_ONLY',
  playbackRate: 1.5, // Start at 1.5x
});

player.play();
player.setPlaybackRate(2); // Change to 2x mid-playback
console.log(player.playbackRate); // 2
```

## Migration from v3

v4 is a complete rewrite. The public API has changed:

| v3                                      | v4                                                    |
| --------------------------------------- | ----------------------------------------------------- |
| `import GaplessQueue from 'gapless.js'` | `import Queue from 'gapless'` (or `import { Queue }`) |
| `player.playNext()`                     | `player.next()`                                       |
| `player.playPrevious()`                 | `player.previous()`                                   |
| `player.resetCurrentTrack()`            | `player.seek(0)`                                      |
| `player.disableWebAudio()`              | Pass `playbackMethod: 'HTML5_ONLY'` in constructor    |
| `player.nextTrack`                      | `player.tracks[player.currentTrackIndex + 1]`         |
| `track.completeState`                   | Callbacks now receive `TrackInfo` objects             |
| Callbacks receive Track instances       | Callbacks receive plain `TrackInfo` data snapshots    |

### Key differences

- **ESM only**: Published as ES module only. No CommonJS build.
- **TrackInfo**: All callbacks and getters return plain data objects (`TrackInfo`) instead of Track class instances.
- **Media Session**: Built-in support for the Media Session API via `trackMetadata`.
- **Volume**: Volume is now set via `setVolume(n)` and readable via the `volume` getter.

## License

MIT
