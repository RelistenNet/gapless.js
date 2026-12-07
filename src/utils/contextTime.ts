// ---------------------------------------------------------------------------
// Callbacks at an AudioContext time.
//
// Something due at a context time (a start, a pause, a download deadline)
// must not be timed with setTimeout: the wall clock and the context's clock
// drift apart, so a timer set for `when - currentTime` fires a few ms early
// or late by the context's clock, and one that checks the context clock when
// it fires can find it not yet due and do nothing. Instead a silent source
// node is started and stopped at `when`: its end comes from the context's
// own clock, and its event still arrives in a background tab, where timers
// are throttled to once a minute.
// ---------------------------------------------------------------------------

/** Cancels a pending callback; a no-op once it has run. */
export type CancelContextTime = () => void;

/**
 * Call `cb` once `ctx`'s clock reaches `when` (at once, near enough, if it
 * already has). Nothing runs while the context is suspended: anything timed
 * against its clock waits with it.
 */
export function atContextTime(
  ctx: BaseAudioContext,
  when: number,
  cb: () => void
): CancelContextTime {
  const cue = ctx.createConstantSource();
  cue.offset.value = 0;
  // Connected: a browser may not run a node with no path to the output.
  // Silence adds nothing.
  cue.connect(ctx.destination);
  let pending = true;
  const done = () => {
    if (!pending) return;
    pending = false;
    cue.onended = null;
    cue.disconnect();
  };
  cue.onended = () => {
    if (!pending) return;
    done();
    cb();
  };
  const at = Math.max(0, when);
  cue.start(at);
  cue.stop(at);
  return () => {
    if (!pending) return;
    // Its stop is already set: dropping the handler is the cancel.
    done();
  };
}
