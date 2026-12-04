// ---------------------------------------------------------------------------
// Time ranges, as TrackInfo.buffered reports them: [start, end] pairs in
// seconds, clip-relative (like currentTime), sorted and merged — the same
// model as HTMLMediaElement.buffered.
// ---------------------------------------------------------------------------

export type TimeRange = [start: number, end: number];

/** Gaps shorter than this (s) are merged: a frame's worth, not a real hole. */
const MERGE_GAP_SEC = 0.05;

/**
 * File-time ranges → clip-relative ranges: shifted by `clipStart`, clipped to
 * [0, duration] (duration NaN: no upper bound), empty ones dropped, sorted,
 * and overlapping or nearly touching ones merged.
 */
export function toClipRanges(
  fileRanges: Iterable<TimeRange>,
  clipStart: number,
  duration: number
): TimeRange[] {
  const max = Number.isFinite(duration) ? duration : Infinity;
  const out: TimeRange[] = [];
  for (const [a, b] of fileRanges) {
    const start = Math.max(0, a - clipStart);
    const end = Math.min(max, b - clipStart);
    if (Number.isFinite(start) && end > start) out.push([start, end]);
  }
  out.sort((x, y) => x[0] - y[0]);
  const merged: TimeRange[] = [];
  for (const r of out) {
    const last = merged[merged.length - 1];
    if (last && r[0] <= last[1] + MERGE_GAP_SEC) last[1] = Math.max(last[1], r[1]);
    else merged.push([r[0], r[1]]);
  }
  return merged;
}

/** An element's TimeRanges (file time) as plain pairs. */
export function fromTimeRanges(tr: TimeRanges | null | undefined): TimeRange[] {
  if (!tr) return [];
  const out: TimeRange[] = [];
  for (let i = 0; i < tr.length; i++) out.push([tr.start(i), tr.end(i)]);
  return out;
}
