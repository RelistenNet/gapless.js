// Offline analysis of recordings uploaded by play.html.
// usage: node analyze.mjs results.jsonl [filter-substring]
import fs from 'node:fs';
const [file, filt] = process.argv.slice(2);
const dir = new URL('.', import.meta.url).pathname;
const refCache = {};
function ref(name) {
  if (!refCache[name]) {
    const b = fs.readFileSync(`${dir}media/${name}.m48.f32`);
    refCache[name] = new Float32Array(b.buffer, b.byteOffset, b.length / 4);
  }
  return refCache[name];
}
function loadRec(name) {
  const b = fs.readFileSync(`${dir}rec/${name}`);
  return new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.length));
}
/** NCC of x[p..p+W) against y[p+L..p+L+W) (step for speed). */
function ncc(x, p, y, L, W, step = 1) {
  let d = 0, ex = 0, ey = 0;
  for (let i = 0; i < W; i += step) {
    const a = x[p + i], b = y[p + L + i];
    if (b === undefined) return -2;
    d += a * b; ex += a * a; ey += b * b;
  }
  return ex > 1e-12 && ey > 1e-12 ? d / Math.sqrt(ex * ey) : 0;
}
/** Best lag in [lo, hi] for the window at p: coarse (decimated) then fine. */
function bestLag(x, p, y, lo, hi, W = 4096) {
  lo = Math.max(lo, -p);
  hi = Math.min(hi, y.length - p - W);
  if (hi < lo) return { lag: NaN, peak: -2 };
  let best = lo, bs = -3;
  const coarse = hi - lo > 400 ? 8 : 1;
  for (let L = lo; L <= hi; L += coarse) {
    const s = ncc(x, p, y, L, W, coarse > 1 ? 4 : 1);
    if (s > bs) { bs = s; best = L; }
  }
  if (coarse > 1) {
    const c = best; bs = -3;
    for (let L = Math.max(lo, c - 16); L <= Math.min(hi, c + 16); L++) {
      const s = ncc(x, p, y, L, W);
      if (s > bs) { bs = s; best = L; }
    }
  }
  return { lag: best, peak: bs };
}
/** Box-filter decimate y[a..b) by F. */
function decim(y, a, b, F) {
  const n = Math.floor((b - a) / F), o = new Float32Array(n);
  for (let i = 0; i < n; i++) { let s = 0; for (let k = 0; k < F; k++) s += y[a + i * F + k] ?? 0; o[i] = s / F; }
  return o;
}
/** Long-window alignment robust to repetitive material: decimated search, then full-rate refine. */
function robustLag(x, p, y, lo, hi, W) {
  const F = 8;
  lo = Math.max(lo, -p); hi = Math.min(hi, y.length - p - W);
  const xd = decim(x, p, p + W, F), yd = decim(y, p + lo, p + hi + W, F);
  let best = 0, bs = -3;
  for (let L = 0; L + xd.length <= yd.length; L++) {
    let d = 0, ex = 0, ey = 0;
    for (let i = 0; i < xd.length; i++) { const a = xd[i], b = yd[L + i]; d += a * b; ex += a * a; ey += b * b; }
    const s = ex && ey ? d / Math.sqrt(ex * ey) : 0;
    if (s > bs) { bs = s; best = L; }
  }
  const c = lo + best * F;
  let fb = c, fs = -3;
  for (let L = c - 2 * F; L <= c + 2 * F; L++) { const s = ncc(x, p, y, L, W); if (s > fs) { fs = s; fb = L; } }
  return { lag: fb, peak: fs };
}
function energy(x, p, W) { let e = 0; for (let i = 0; i < W; i++) e += x[p + i] ** 2; return e / W; }
const median = (a) => { const s = [...a].sort((p, q) => p - q); return s.length ? s[s.length >> 1] : NaN; };

/**
 * Track the lag through the recording (window W every `hop`), following
 * small moves and re-searching widely when the match is lost. Returns
 * [{p, lag, peak}].
 */
function track(x, y, startP, endP, lag0, hop = 2400, W = 2048) {
  const out = [];
  let lag = lag0;
  for (let p = startP; p + W < endP; p += hop) {
    if (energy(x, p, W) < 1e-8) { out.push({ p, lag: NaN, peak: 0 }); continue; }
    let r = bestLag(x, p, y, lag - 48, lag + 48, W);
    if (r.peak < 0.9) {
      const w = bestLag(x, p, y, lag - 4 * 48000, lag + 4 * 48000, W);
      if (w.peak > r.peak) r = w;
    }
    out.push({ p, ...r });
    if (r.peak > 0.9) lag = r.lag;
  }
  return out;
}
/** Lag changes between confidently matched windows: [{p, from, to}]. */
function jumps(tr) {
  const ok = tr.filter((t) => t.peak > 0.95);
  const j = [];
  for (let i = 1; i < ok.length; i++) if (ok[i].lag !== ok[i - 1].lag) j.push({ p: ok[i].p, prevP: ok[i - 1].p, from: ok[i - 1].lag, to: ok[i].lag });
  return j;
}
/** Residual rec - ref(lag) around position c: peak |e| within ±R, relative to the local signal RMS. */
function residualAt(x, y, lag, c, R = 48) {
  let m = 0;
  for (let i = c - R; i < c + R; i++) { const v = Math.abs(x[i] - y[i + lag]); if (v > m) m = v; }
  return m;
}
/** Click detector on the residual: positions where |e| exceeds k × its local RMS (± 2048) and an absolute floor. */
function clicks(x, y, segs, k = 12, floor = 0.01) {
  const found = [];
  for (const { a, b, lag } of segs) {
    const e = new Float32Array(b - a);
    for (let i = a; i < b; i++) e[i - a] = x[i] - y[i + lag];
    const H = 2048;
    let acc = 0;
    for (let i = 0; i < Math.min(e.length, 2 * H); i++) acc += e[i] * e[i];
    for (let i = 0; i < e.length; i++) {
      if (i + H < e.length) acc += e[i + H] ** 2;
      if (i - H - 1 >= 0) acc -= e[i - H - 1] ** 2;
      const rms = Math.sqrt(Math.max(acc, 0) / (2 * H));
      const v = Math.abs(e[i]);
      if (v > floor && v > k * rms) { found.push(a + i); i += 256; }
    }
  }
  return found;
}

const lines = fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((r) => r.kind === 'play' && (!filt || JSON.stringify(r).includes(filt)));
const out = [];
for (const r of lines) {
  let x;
  try { x = loadRec(r.rec); } catch { continue; }
  const sr = r.sr;
  const res = { muted: !!r.muted, browser: r.browser, test: r.test, net: r.net, ctxRate: r.ctxRate, crossfade: r.crossfade, idx: r.indexWholeFile, mode: r.mode, file: r.file, rep: r.rep, dur: Math.round(r.recLen / r.sr) };
  if (r.test === 'play' || r.test === 'gapless' || r.test === 'clips') {
    const y = ref(r.file);
    // Onset: where in the recording does the reference's first audible sample land?
    const thr = 1e-3;
    let oy = 0; while (Math.abs(y[oy]) < thr) oy++;
    let ox = 0; while (ox < x.length && Math.abs(x[ox]) < thr) ox++;
    const p0 = ox + Math.round(0.3 * sr);
    const c0 = r.test === 'clips' ? 100 * sr : 0; // content start in the reference
    const guess = (r.test === 'clips' ? c0 : oy) - ox;
    const g = robustLag(x, p0, y, guess - sr, guess + sr, sr);
    res.ttfsMs = +(((c0 - g.lag) / sr) * 1000).toFixed(1); // the content start sits at rec index c0 - lag
    res.onsetPeak = +g.peak.toFixed(3);
    const tr = track(x, y, p0, x.length - 4096, g.lag);
    const js = jumps(tr);
    res.lagJumps = js.map((j) => ({ atSec: +(j.p / sr).toFixed(2), samples: j.to - j.from }));
    res.matched = `${tr.filter((t) => t.peak > 0.95).length}/${tr.length}`;
    res.minPeak = +Math.min(...tr.filter((t) => !isNaN(t.lag)).map((t) => t.peak)).toFixed(3);
    // Segments of constant lag for residual analysis.
    const segs = [];
    let a = p0, lag = g.lag;
    for (const j of js) { segs.push({ a, b: j.prevP + 2048, lag }); a = j.p; lag = j.to; }
    segs.push({ a, b: x.length - 4096, lag });
    const lagAt = (c) => { for (const s of segs) if (c >= s.a && c < s.b) return s.lag; return NaN; };
    // Baseline residual: same measure at 300 positions away from seams.
    const base = [];
    for (let i = 0; i < 300; i++) { const c = p0 + Math.floor(((i + 0.5) / 300) * (x.length - 4096 - p0 - 200)); const l = lagAt(c); if (!isNaN(l)) base.push(residualAt(x, y, l, c)); }
    res.residBaseMedian = +median(base).toExponential(2);
    res.residBaseP99 = +[...base].sort((p, q) => p - q)[Math.floor(base.length * 0.99)].toExponential(2);
    // Chunk seams (streaming) and the crossover (current).
    const seamPos = (r.extra.chunks ?? []).map(([f]) => f - r.recFrom).filter((c) => c > p0 + 100 && c < x.length - 4200);
    const crossover = r.events.find(([, m]) => m.includes('crossoverHtml5ToWebAudio'));
    if (crossover) {
      const w = /when=([\d.]+)/.exec(crossover[1]);
      if (w) res.crossoverSec = +((+w[1] * sr - r.recFrom) / sr).toFixed(2);
    }
    if (seamPos.length) {
      const sv = seamPos.map((c) => residualAt(x, y, lagAt(c), c)).filter((v) => !isNaN(v));
      res.seams = sv.length;
      res.seamResidMedian = +median(sv).toExponential(2);
      res.seamResidMax = +Math.max(...sv).toExponential(2);
      res.seamsAboveBaseP99 = sv.filter((v) => v > res.residBaseP99).length;
      // The same, leaving out seams within 256 frames of a render-quantum anomaly (recorder gap).
      const skipAt = (r.quantumSkips ?? []).map(([a]) => a - r.recFrom);
      const clean = seamPos.filter((c) => !skipAt.some((a) => Math.abs(a - c) < 256));
      const cv = clean.map((c) => residualAt(x, y, lagAt(c), c)).filter((v) => !isNaN(v));
      res.seamResidMaxAwayFromSkips = cv.length ? +Math.max(...cv).toExponential(2) : null;
    }
    if (r.test === 'gapless' || r.test === 'clips') {
      // Lag just before vs just after the join (content 20 s for splitA→B, 110 s for the clips).
      const jr = (r.test === 'gapless' ? 20 : 110) * sr - g.lag;
      const before = bestLag(x, jr - 4096 - 200, y, g.lag - 2400, g.lag + 2400, 4096);
      const after = bestLag(x, jr + 200, y, g.lag - 2400, g.lag + 2400, 4096);
      res.joinErrSamples = after.lag - before.lag; // + = gap, - = overlap
      res.joinPeaks = [+before.peak.toFixed(3), +after.peak.toFixed(3)];
      res.joinResid = +residualAt(x, y, after.lag, jr, 240).toExponential(2);
    }
    const cl = clicks(x, y, segs);
    res.clicks = cl.length;
    res.clickSecs = cl.slice(0, 8).map((c) => +(c / sr).toFixed(3));
    if (seamPos.length) res.clicksAtSeams = cl.filter((c) => seamPos.some((s) => Math.abs(s - c) < 64)).length;
  }
  if (r.test === 'seek') {
    const y = ref(r.file);
    const T = r.seekTo;
    const sk = r.seekFrame - r.recFrom; // rec index of the seek call
    // Steady state 3 s after the seek.
    const pS = sk + 3 * sr;
    const g = robustLag(x, pS, y, Math.round(T * sr) - pS - 6 * sr, Math.round(T * sr) - pS + 6 * sr, 2 * sr);
    // First window after the seek call that matches the new mapping.
    let on = NaN;
    for (let p = sk; p < pS; p += 240) {
      if (ncc(x, p, y, g.lag, 960) > 0.9) { on = p; break; }
    }
    res.seekTo = T;
    res.landingPeak = +g.peak.toFixed(3);
    res.latencyMs = +(((on - sk) / sr) * 1000).toFixed(0);
    res.landedAtSec = +((on + g.lag) / sr).toFixed(3);
    res.landingErrMs = +(((on + g.lag) / sr - T) * 1000).toFixed(0);
    const truth = (r.reported.frame - r.recFrom + g.lag) / sr;
    res.reportedErrMs = +((r.reported.time - truth) * 1000).toFixed(0);
    res.exactClaimed = r.reported.exact;
  }
  if (r.test === 'pair') {
    // t02's tail, then betty02's head: where each sits in the recording.
    const ya = ref('t02'), yb = ref('betty02');
    const T = r.seekTo;
    const pA = Math.round(2 * sr);
    const ga = robustLag(x, pA, ya, Math.round(T * sr) - pA - 4 * sr, Math.round(T * sr) - pA + 4 * sr, 2 * sr);
    const aEnd = ya.length - ga.lag; // rec index one past t02's last sample
    const pB = aEnd + Math.round(1.0 * sr);
    const gb = robustLag(x, pB, yb, -pB - sr, -pB + sr, 2 * sr);
    const bStart = -gb.lag;
    res.joinSec = +(aEnd / sr).toFixed(3);
    res.peaks = [+ga.peak.toFixed(3), +gb.peak.toFixed(3)];
    res.gapSamples = bStart - aEnd; // + gap, - overlap
    // Check the very edges too: last 100 ms of A and first 100 ms of B.
    res.edgePeaks = [+ncc(x, aEnd - 4800, ya, ga.lag, 4800).toFixed(3), +ncc(x, bStart, yb, gb.lag, 4800).toFixed(3)];
  }
  const ex = r.extra;
  res.decodedMBHeld = +((ex.decodedBytesHeld ?? 0) / 1e6).toFixed(1);
  if (ex.maxDecodedBytesHeld) res.maxDecodedMB = +(ex.maxDecodedBytesHeld / 1e6).toFixed(1);
  if (ex.stats) {
    res.mainMsPerAudioSec = +((ex.stats.mainThreadMs + ex.stats.decoderMs) / ex.stats.producedSec).toFixed(2);
    res.underruns = ex.stats.underruns;
    res.requests = ex.stats.fetch.requests;
    res.fetchedKB = Math.round(ex.stats.fetch.bytes / 1024);
  }
  res.longTaskMs = r.longTaskMs;
  res.quantumSkips = r.quantumSkips ? r.quantumSkips.length : 'n/a';
  res.hidden = r.sawHidden;
  res.index = r.index;
  out.push(res);
  console.log(JSON.stringify(res));
}
fs.writeFileSync(`${dir}analysis-${(filt ?? 'all').replace(/\W/g, '_')}.json`, JSON.stringify(out, null, 1));
