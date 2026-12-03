// Group analysis-*.json rows and print medians / ranges per configuration.
import fs from 'node:fs';
const rows = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const groups = new Map();
for (const r of rows) {
  const k = [r.browser, r.test, r.net, r.ctxRate && r.ctxRate !== 48000 ? `ctx${r.ctxRate}` : '', r.crossfade ? `xfade${r.crossfade}` : '', r.dur >= 100 ? 'long' : '', r.mode, r.test === 'seek' && r.mode !== 'current' ? `idx=${r.idx}` : ''].filter(Boolean).join(' ');
  if (!groups.has(k)) groups.set(k, []);
  groups.get(k).push(r);
}
const med = (a) => { const s = a.filter((v) => typeof v === 'number' && !isNaN(v)).sort((p, q) => p - q); return s.length ? s[(s.length - 1) >> 1] : null; };
const rng = (a) => { const s = a.filter((v) => typeof v === 'number' && !isNaN(v)); return s.length ? `${Math.min(...s)}..${Math.max(...s)}` : '-'; };
for (const [k, g] of [...groups].sort()) {
  const f = (name) => g.map((r) => r[name]);
  const o = { n: g.length };
  if (g[0].ttfsMs !== undefined) o.ttfsMs = rng(f('ttfsMs'));
  if (g[0].test === 'play' || g[0].test === 'gapless' || g[0].test === 'clips') {
    o.lagJumps = g.map((r) => r.lagJumps.map((j) => `${j.samples}@${j.atSec}`).join('|') || '0').join(',');
    o.seams = g.map((r) => r.seams ?? '-').join(',');
    o.seamResidMax = rng(f('seamResidMax'));
    o.seamResidMaxAwayFromSkips = rng(f('seamResidMaxAwayFromSkips'));
    o.residBaseP99 = rng(f('residBaseP99'));
    o.clicks = g.map((r) => `${r.clicks}${r.clicksAtSeams ? `(${r.clicksAtSeams} at seams)` : ''}${r.crossoverSec !== undefined ? `[xo ${r.crossoverSec}s]` : ''}`).join(',');
    o.clickSecs = g.map((r) => r.clickSecs.join('/')).join(',');
  }
  if (g[0].test === 'gapless' || g[0].test === 'clips') o.joinErrSamples = g.map((r) => r.joinErrSamples).join(',');
  if (g[0].test === 'seek') {
    o.latencyMs = rng(f('latencyMs'));
    o.landingErrMs = g.map((r) => r.landingErrMs).join(',');
    o.reportedErrMs = g.map((r) => r.reportedErrMs).join(',');
  }
  if (g[0].test === 'pair') o.gapSamples = g.map((r) => r.gapSamples).join(',') + ` peaks ${g.map((r) => r.peaks.join('/')).join(',')}`;
  o.decodedMBHeld = rng(f('decodedMBHeld'));
  if (g[0].maxDecodedMB !== undefined) o.maxDecodedMB = rng(f('maxDecodedMB'));
  if (g[0].mainMsPerAudioSec !== undefined) o.mainMsPerAudioSec = rng(f('mainMsPerAudioSec'));
  if (g[0].underruns !== undefined) o.underruns = g.map((r) => r.underruns).join(',');
  o.longTaskMs = g.map((r) => r.longTaskMs).join(',');
  o.quantumSkips = g.map((r) => r.quantumSkips).join(',');
  console.log(k.padEnd(52), JSON.stringify(o));
}
