// Run: node --test app/lib/scenesearch.test.mjs   (pure Node, stubbed encode/measure; no browser)
// Covers the «qualità per scena» wiring (scenesearch.js): plan aligned to export segments, ceiling, resume
// from saved records, fallback on trial errors, per-segment closed-loop controller, summary/log lines.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planSceneSegments, centerWindow, runSceneSearch, sceneSummary, sceneLine, lumaU8FromRGBA, warmPrior, timingLine, createTrialDeps, toRecord, lumaTestLine, segmentCap, segmentCaps, worthRecompress, worthAfterTrials, sourceBitrate, hevcCodecFromHvcC, DEC_STRATS, yPlaneLuma, makeYPlaneLuma, skipTracker, SCENE } from './scenesearch.js';
import { searchBitrate } from './ratecontrol.js';
import { planSegments } from './jobstore.js';
import { nextBitrate, createSegmentRate } from './brctl.js';
import { DEFAULT_CALIBRATION as CAL, frameScore } from './quality.js';

const fps = 60, N = 12 * fps; // 12 s clip, source ~20 Mbps
const frames = Array.from({ length: N }, (_, i) => ({ ts: i / fps, dur: 1 / fps, size: (i % 28 === 0 ? 250e3 : 30e3), key: i % 28 === 0 }));
const segStarts = planSegments(N, fps, 4 * fps);

// stub "content": needed real bitrate per segment (VMAF hits 88+margin there), slope 10 VMAF per doubling
const need = (k) => [5e6, 11e6, 3e6][k % 3];
const tMean = 88 + CAL.sd;
const qAt = (k, b) => tMean + 10 * Math.log2(b / need(k));
const dbFor = (q) => (q - CAL.a) / CAL.b;
function stubDeps({ failAt = new Set(), speed = 1, calls = [] } = {}) {
  let cur = 0;
  return {
    calls,
    async encodeTrial(w, rates) {
      const k = segStarts.findIndex((s, i) => w.startIdx >= s && w.startIdx < (segStarts[i + 1] ?? N)); cur = k; calls.push([k, rates]);
      if (failAt.has(k)) throw new Error('VideoDecoder: stub failure');
      // real bitrate = configured × speed (VT fed faster than real time produces less)
      return rates.map((r) => ({ bitrate: r * speed, requested: r, bytes: r * speed / 8, encoded: { k, b: r * speed } }));
    },
    async measure(w, enc) { const q = qAt(enc.k, enc.b); return Array.from({ length: 30 }, (_, i) => dbFor(q) + (i % 2 ? 0.05 : -0.05)); },
    release() {},
  };
}

test('plan: minimo per risoluzione (floor 4,8 Mbps) alza il prior; se supera il limite vince il limite', () => {
  const p1 = planSceneSegments(frames, segStarts, 8e6, { floor: 4.8e6 }); p1.forEach((p) => assert.ok(p.prior >= 4.8e6 - 1e4 || p.cap < 4.8e6));
  const p2 = planSceneSegments(frames, segStarts, 4e6, { floor: 9.5e6 }); p2.forEach((p) => assert.ok(p.prior <= 4e6));
});

test('plan: one search segment per export segment, centred 1 s window, prior capped at the user bitrate', () => {
  const plan = planSceneSegments(frames, segStarts, 8e6);
  assert.equal(plan.length, segStarts.length);
  plan.forEach((p, k) => {
    assert.equal(p.startIdx, segStarts[k]);
    const w = p.trialWindow; assert.ok(w.startIdx >= p.startIdx && w.endIdx <= p.endIdx);
    assert.equal(w.endIdx - w.startIdx, 60);
    const mid = (p.startIdx + p.endIdx) / 2, wm = (w.startIdx + w.endIdx) / 2; assert.ok(Math.abs(mid - wm) <= 1, `${mid} ${wm}`);
    assert.ok(p.prior <= 8e6 && p.prior >= 2e6);
  });
  // no sizes → prior = ceiling
  const bare = planSceneSegments(frames.map((f) => ({ dur: f.dur })), segStarts, 6e6);
  assert.ok(bare.every((p) => p.prior === 6e6));
  // tiny segment: window = whole segment
  const w = centerWindow(frames, 0, 30, 1); assert.deepEqual([w.startIdx, w.endIdx], [0, 30]);
});

test('runSceneSearch: picks ~the needed bitrate, never above the ceiling, logs the scene line', async () => {
  const plan = planSceneSegments(frames, segStarts, 12e6), saved = {}, lines = [];
  const recs = await runSceneSearch({ plan, deps: stubDeps(), ceiling: 12e6, opts: { estCap: Infinity }, save: async (k, r) => { saved[k] = r; }, log: (t) => lines.push(t) });
  recs.forEach((r, k) => {
    assert.ok(r.b <= 12e6);
    assert.ok(Math.abs(Math.log2(r.b / need(k))) < 0.08, `seg ${k}: ${r.b} vs ${need(k)}`);
    assert.equal(saved[k], r);
    assert.ok(r.est.q >= 88 + CAL.sd - 0.6, `est ${r.est.q}`);
  });
  assert.match(lines[0], /^scena 1: prove a [\d.]+\/[\d.]+ Mbps → VMAF stimato [\d.]+\/[\d.]+ → scelto [\d.]+ Mbps/);
  // ceiling below the need → clamped at the user bitrate, flagged
  const low = await runSceneSearch({ plan: planSceneSegments(frames, segStarts, 8e6), deps: stubDeps(), ceiling: 8e6 });
  assert.equal(low[1].b, 8e6); assert.equal(low[1].why, 'clamped-max');
});

test('points use the REAL trial bitrate (VT slower than configured): choice is a real-bitrate target', async () => {
  const plan = planSceneSegments(frames, segStarts, 20e6);
  const recs = await runSceneSearch({ plan, deps: stubDeps({ speed: 0.66 }), ceiling: 20e6, opts: { estCap: Infinity } });
  recs.forEach((r, k) => assert.ok(Math.abs(Math.log2(r.b / need(k))) < 0.08, `seg ${k}: ${r.b}`));
});

test('resume: saved records are reused without trials; trial errors fall back to the user bitrate', async () => {
  const plan = planSceneSegments(frames, segStarts, 10e6), calls = [];
  const saved = { 0: { b: 4.2e6, why: 'searched', pts: [], est: { q: 90, ql: 80 }, ms: 1000 } };
  const lines = [];
  const recs = await runSceneSearch({ plan, from: 0, saved, deps: stubDeps({ failAt: new Set([1]), calls }), ceiling: 10e6, log: (t) => lines.push(t) });
  assert.equal(recs[0], saved[0]);
  assert.ok(!calls.some(([k]) => k === 0), 'segment 0 must not be re-tested');
  assert.equal(recs[1].b, 10e6); assert.equal(recs[1].why, 'fallback');
  assert.ok(lines.some((l) => /scena 2: prove fallite .* ripiego a 10\.0 Mbps/.test(l)));
  assert.equal(recs[2].why, 'searched');
  // from > 0: earlier segments are not searched
  const r2 = await runSceneSearch({ plan, from: 2, deps: stubDeps(), ceiling: 10e6 });
  assert.equal(r2[0], null); assert.ok(r2[2]);
  // repeated failures switch trials off for the rest
  const r3 = await runSceneSearch({ plan, deps: stubDeps({ failAt: new Set([0, 1, 2]) }), ceiling: 10e6 });
  assert.deepEqual(r3.slice(0, 2).map((r) => r.why), ['fallback', 'fallback']);
  assert.ok(r3.slice(2).every((r) => r.why === 'off' && r.b === 10e6));
});

test('fatal errors (background interrupt) are rethrown, not absorbed', async () => {
  const plan = planSceneSegments(frames, segStarts, 10e6);
  const deps = stubDeps(); deps.encodeTrial = async () => { throw Object.assign(new Error('bg'), { name: 'BackgroundInterrupt' }); };
  await assert.rejects(runSceneSearch({ plan, deps, ceiling: 10e6, isFatal: (e) => e.name === 'BackgroundInterrupt' }), /bg/);
});

test('createSegmentRate: identical to v0.27 control at a fixed target; per-segment targets keep the learned ratio', () => {
  // fixed target
  let conf = 8e6; const rc = createSegmentRate(() => 8e6, 1);
  for (const real of [6e6, 7e6, 7.8e6]) { conf = nextBitrate(conf, real, 8e6); assert.equal(rc.update(0, real), conf); }
  // VT produces 0.66 × configured: after convergence on segment 0 (target 5), segment 1 (target 10) starts at ~10/0.66
  const t = [5e6, 10e6], rc2 = createSegmentRate((s) => t[s], 1);
  let c = rc2.configured(0); for (let w = 0; w < 6; w++) c = rc2.update(0, c * 0.66, 0);
  assert.ok(Math.abs(c * 0.66 / 5e6 - 1) < 0.03);
  const c1 = rc2.configured(1); assert.ok(Math.abs(c1 * 0.66 / 10e6 - 1) < 0.03, `${c1}`);
  // a late window of segment 0 measured while segment 1 is being fed → bitrate for segment 1
  const c2 = rc2.update(0, 5e6, 1); assert.ok(Math.abs(c2 / rc2.ratio - 10e6) < 1);
  assert.equal(createSegmentRate(() => 8e6, 9).ratio, 2.5); // resume ratio clamped
  // content-limited window (static scene: real ≪ target) does not inflate the ratio when holdBelow is set
  const rc3 = createSegmentRate((s) => [2e6, 10e6][s], 1, { holdBelow: 0.5 });
  for (let w = 0; w < 4; w++) rc3.update(0, 0.1e6, 0);
  assert.equal(rc3.ratio, 1); assert.equal(rc3.configured(1), 10e6);
  const rc4 = createSegmentRate(() => 2e6, 1); for (let w = 0; w < 4; w++) rc4.update(0, 0.1e6); assert.equal(rc4.ratio, 2.5); // v0.27 behaviour
});

test('summary and log lines', () => {
  const segs = [{ duration: 4 }, { duration: 4 }, { duration: 2 }];
  const recs = [{ b: 5e6, why: 'searched', est: { q: 90.1 }, ms: 2000, pts: [{ b: 4e6, q: 86 }, { b: 6e6, q: 92 }] }, { b: 8e6, why: 'clamped-max', est: { q: 87 }, ms: 2500, pts: [{ b: 6e6, q: 84 }, { b: 8e6, q: 87 }] }, { b: 8e6, why: 'fallback', est: null, ms: 0, pts: [] }];
  const s = sceneSummary(segs, recs, [5.1e6, 7.9e6, 8e6]);
  assert.equal(s.min, 5e6); assert.equal(s.max, 8e6); assert.equal(s.mean, (5 * 4 + 8 * 4 + 8 * 2) / 10 * 1e6);
  assert.equal(s.vmafMin, 87); assert.equal(s.trialS, 4.5); assert.equal(s.fallbacks, 1); assert.equal(s.capped, 1);
  assert.equal(s.dist, '5–6 Mbps ×1 · 8–9 Mbps ×2');
  assert.equal(sceneLine(0, recs[0], 5.1e6), 'scena 1: prove a 4.0/6.0 Mbps → VMAF stimato 86.0/92.0 → scelto 5.0 Mbps (reale 5.1 Mbps)');
  assert.match(sceneLine(2, recs[2]), /nessuna prova.*8\.0 Mbps.*bitrate dell'utente/);
  const l = lumaU8FromRGBA(new Uint8ClampedArray([0, 0, 0, 255, 255, 255, 255, 255]), 2, 1);
  assert.deepEqual([...l.data], [16, 235]);
});

// ---------------------------------------------------------------------------------------------
// v0.35: ricerca più veloce (research/12 §12)
// ---------------------------------------------------------------------------------------------
function counting(needB, { stream = false } = {}) { // mondo a un segmento: VMAF = tMean + 10·log2(b/need)
  const c = { encodes: [], measures: 0, streamReq: [] };
  const mk = (b) => { const q = tMean + 10 * Math.log2(b / needB); return Array.from({ length: 30 }, (_, i) => dbFor(q) + (i % 2 ? 0.05 : -0.05)); };
  return { c, deps: {
    async encodeTrial(w, rates, o = {}) { c.encodes.push(rates); c.streamReq.push(o.stream);
      return rates.map((r, i) => ({ bitrate: r, requested: r, bytes: r / 8, encoded: { b: r }, ...(stream && o.stream?.[i] ? { dbs: mk(r) } : {}) })); },
    async measure(w, e) { c.measures++; return mk(e.b); } } };
}
const W1 = { startIdx: 0, endIdx: 60, srcBitrate: 20e6 };

test('ceiling-first: prior at the ceiling and the ceiling already misses → clamped-max after ONE measurement', async () => {
  const { c, deps } = counting(14e6);
  const r = await searchBitrate({ trialWindow: W1, prior: 8e6 }, deps, { maxBitrate: 8e6 });
  assert.equal(r.reason, 'clamped-max'); assert.equal(r.bitrate, 8e6);
  assert.equal(c.encodes.length, 1); assert.equal(c.encodes[0][0], 8e6, 'the ceiling is the first (measured) rate');
  assert.deepEqual(c.streamReq[0], [true, false], 'only the ceiling is measured while encoding');
  assert.equal(c.measures, 1); assert.equal(r.stats.measures, 1); assert.ok(r.stats.ceilingFirst);
  assert.ok(r.est.mean < tMean);
  // the old policy measured both rates
  const old = counting(14e6); const r0 = await searchBitrate({ trialWindow: W1, prior: 8e6 }, old.deps, { maxBitrate: 8e6, fast: false });
  assert.equal(r0.reason, 'clamped-max'); assert.equal(old.c.measures, 2);
});

test('ceiling-first: the ceiling passes → the lower trial (already encoded) is measured, same answer as before', async () => {
  for (const need of [7e6, 5e6]) {
    const { c, deps } = counting(need); const old = counting(need);
    const r = await searchBitrate({ trialWindow: W1, prior: 8e6 }, deps, { maxBitrate: 8e6 });
    const r0 = await searchBitrate({ trialWindow: W1, prior: 8e6 }, old.deps, { maxBitrate: 8e6, fast: false });
    assert.equal(c.encodes.length, 1, 'no extra extraction'); assert.equal(c.measures, 2);
    assert.ok(r.est.mean >= tMean - 0.3, `${need}: est ${r.est.mean}`);
    assert.ok(Math.abs(Math.log2(r.bitrate / need)) < 0.06 || r.bitrate >= need, `${need}: ${r.bitrate}`);
    assert.ok(r.bitrate >= r0.bitrate * 0.97, 'never below the old choice by more than rounding');
  }
});

test('easy content: lowest point far above target → no 2nd round, conservative descent (≤ one halving, est ≥ target)', async () => {
  const need = 4e6, { c, deps } = counting(need);
  const r = await searchBitrate({ trialWindow: W1, prior: 8e6 }, deps, { maxBitrate: 12e6, estCap: Infinity });
  assert.equal(r.rounds, 1); assert.equal(c.encodes.length, 1); assert.ok(r.stats.easy);
  const lo = 8e6 / 1.3;
  assert.ok(r.bitrate >= lo / 2 - 1e4, `${r.bitrate}`);
  assert.ok(r.bitrate >= need, 'conservative: never below the true need');
  assert.ok(r.est.mean >= tMean - 0.05, `est ${r.est.mean}`);
  // a measured slope flatter than the standard one does not make the descent faster
  const flat = { async encodeTrial(w, rates) { return rates.map((rr) => ({ bitrate: rr, bytes: 0, encoded: { b: rr } })); },
    async measure(w, e) { const q = tMean + 6 + 4 * Math.log2(e.b / 4e6); return [dbFor(q), dbFor(q)]; } };
  const rf = await searchBitrate({ trialWindow: W1, prior: 5e6 }, flat, { maxBitrate: 12e6, estCap: Infinity });
  const p0 = 5e6 / 1.3, q0 = tMean + 6 + 4 * Math.log2(p0 / 4e6);
  assert.ok(rf.bitrate >= p0 * 2 ** (-(q0 - tMean) / 10) - 1e4, `${rf.bitrate}`);
  // much easier than one halving below the tested point → verified by a 2nd round as before
  const x = counting(2.5e6), rx = await searchBitrate({ trialWindow: W1, prior: 8e6 }, x.deps, { maxBitrate: 12e6, estCap: Infinity });
  assert.equal(rx.rounds, 2); assert.ok(Math.abs(Math.log2(rx.bitrate / 2.5e6)) < 0.06, `${rx.bitrate}`);
});

test('hard content below the ceiling still gets the 2nd round (upward extrapolation is never trusted)', async () => {
  const { c, deps } = counting(9e6);
  const r = await searchBitrate({ trialWindow: W1, prior: 4e6 }, deps, { maxBitrate: 20e6 });
  assert.equal(r.rounds, 2); assert.equal(c.encodes.length, 2);
  assert.ok(Math.abs(Math.log2(r.bitrate / 9e6)) < 0.05);
});

test('streamed measurements (dbs from encodeTrial) replace measure()', async () => {
  const { c, deps } = counting(6e6, { stream: true });
  const r = await searchBitrate({ trialWindow: W1, prior: 6e6 }, deps, { maxBitrate: 12e6 });
  assert.equal(c.measures, 0); assert.equal(r.stats.streamed, 2); assert.equal(r.stats.measures, 2);
  assert.ok(Math.abs(Math.log2(r.bitrate / 6e6)) < 0.05);
  const rec = toRecord(r, 1234, 'prev');
  assert.deepEqual(rec.n, { e: 2, m: 2, s: 2, r: 1 }); assert.equal(rec.pf, 'prev');
});

test('warm start: the next segment starts from the previous choice; IMG_3053-like clip = 1 measurement per segment', async () => {
  assert.equal(warmPrior({ b: 5e6, why: 'searched' }, 8e6), 5e6);
  assert.equal(warmPrior({ b: 8e6, why: 'clamped-max' }, 8e6), 8e6);
  assert.equal(warmPrior({ b: 8e6, why: 'fallback' }, 8e6), null);
  assert.equal(warmPrior(null, 8e6), null);
  // two segments both needing more than the 8 Mbps ceiling (IMG_3053 on device): v0.34 = 2 encoders + 2 measures each
  const fr = Array.from({ length: 480 }, (_, i) => ({ ts: i / 60, dur: 1 / 60, size: 60e3 })); // ~29 Mbps source → prior 8 (ceiling)
  const st = planSegments(480, 60, 240), plan = planSceneSegments(fr, st, 8e6);
  const { c, deps } = counting(13e6), lines = [];
  const recs = await runSceneSearch({ plan, deps, ceiling: 8e6, log: (t) => lines.push(t) });
  assert.deepEqual(recs.map((r) => r.why), ['clamped-max', 'clamped-max']);
  assert.equal(c.measures, 2); assert.equal(c.encodes.length, 2);
  assert.match(lines[0], /1 giro, 2 enc\/1 misura, limite per primo/);
  // a searched segment seeds the bracket of the next one
  const plan2 = planSceneSegments(fr, st, 20e6), w2 = counting(6e6);
  const recs2 = await runSceneSearch({ plan: plan2, deps: w2.deps, ceiling: 20e6 });
  assert.equal(recs2[1].pf, 'prev');
  const mid = Math.sqrt(w2.c.encodes[w2.c.encodes.length - 1][0] * w2.c.encodes[w2.c.encodes.length - 1][1]);
  assert.ok(Math.abs(Math.log2(mid / Math.sqrt(recs2[0].b * plan2[1].prior))) < 0.02, `${mid} vs ${recs2[0].b}`);
  assert.equal(warmPrior({ b: 4e6, why: 'searched' }, 20e6, 2e6, 9e6), 6e6);
  assert.equal(recs2[1].n.r, 1);
});

test('timingLine: compact per-job breakdown', () => {
  const T = { extract: 1200, frames: 120, players: 2, lumaSrc: 300, nSrc: 60, encWait: 50, setup: 40, decWait: 10, lumaDec: 100, nDec: 30, ssim: 30, lumaLive: 400, nLive: 60, ssimLive: 80, liveTail: 70, liveOff: '' };
  const l = timingLine(T, 2000, 2);
  assert.match(l, /^prove: tempi 2\.00 s per 2 segmenti · estrazione 1\.20 s \(120 frame, 2 player/);
  assert.match(l, /misura in diretta: luma 0\.40 s \(60\) \+ SSIM 0\.08 s, coda 0\.07 s/);
  assert.match(l, /altro 0\.20 s$/);
});

// createTrialDeps con encoder/decoder/canvas finti: la misura in diretta dà gli stessi ssimDb della misura dopo
function fakeWorld({ decFail = false, decCheck = null, desc } = {}) {
  const W0 = { srcOpen: 0 };
  const lumaOf = (id, noise) => { const d = new Float32Array(16 * 16); for (let i = 0; i < d.length; i++) d[i] = 100 + ((i * 7 + id * 13) % 50) + (noise ? ((i * 31 + id) % 5) - 2 : 0); return { data: d, width: 16, height: 16 }; };
  const mkFrame = (id, noise) => ({ id, noise, closed: false, close() { this.closed = true; } });
  const made = []; const decoders = [];
  const makeEncoder = ({ bitrate, onChunk }) => { let first = true; const q = []; return {
    encode(vf) { const c = { byteLength: Math.round(bitrate / 8 / 60), id: vf.id, noise: bitrate < 6e6 }; const meta = first ? { decoderConfig: { codec: desc ? 'hvc1.2.4.L123.B0' : 'fake', ...(desc ? { description: desc } : {}) } } : undefined; first = false; q.push(Promise.resolve().then(() => onChunk(c, meta))); },
    async drain() { await Promise.all(q); }, async flush() { await Promise.all(q); }, close() {} }; };
  const fail = () => Object.assign(new Error('Decoder failure'), { name: 'EncodingError' });
  const makeDecoder = ({ output, error }) => { if (decFail) throw new Error('decoder non disponibile'); const d = { state: 'unconfigured', q: [], configure(cfg) { d.state = 'configured'; d.cfg = cfg; },
    decode(c) { if (decCheck && !decCheck(d.cfg, W0)) { d.q.push(Promise.resolve().then(() => { if (d.state !== 'closed') { d.state = 'closed'; error(fail()); } })); return; } d.q.push(Promise.resolve().then(() => output(mkFrame(c.id, c.noise)))); }, async flush() { await Promise.all(d.q); }, close() { d.state = 'closed'; } }; decoders.push(d); return d; };
  const decodeFn = async (config, chunks, onFrame) => { if (decCheck && !decCheck(config, W0)) throw fail(); let i = 0; for (const c of chunks) { const f = mkFrame(c.id, c.noise); await onFrame(f, i++); f.close(); } return i; };
  const frameSource = async function* (a, b) { W0.srcOpen++; try { for (let i = a; i < b; i++) { const f = mkFrame(i, false); made.push(f); yield f; } } finally { W0.srcOpen--; } };
  const fr = Array.from({ length: 120 }, (_, i) => ({ ts: i / 60, dur: 1 / 60 }));
  const common = { W: 32, H: 32, frames: fr, frameSource, makeEncoder, makeDecoder, decodeFn, lumaFn: (f) => lumaOf(f.id, f.noise), framerate: 60 };
  return { common, made, decoders, W0 };
}

test('createTrialDeps: live measurement = after-the-fact measurement, frames closed, chunks freed, timing filled', async () => {
  const w = { startIdx: 30, endIdx: 90 };
  const A = fakeWorld(), live = createTrialDeps({ ...A.common });
  const outL = await live.encodeTrial(w, [4e6, 8e6], { stream: [true, false] });
  assert.ok(Array.isArray(outL[0].dbs) && outL[0].dbs.length === 30, 'streamed rate has dbs');
  assert.equal(outL[0].encoded.chunks.length, 0, 'chunks freed after a live measurement');
  assert.equal(outL[1].dbs, undefined); assert.equal(outL[1].encoded.chunks.length, 60);
  const later = await live.measure(w, outL[1].encoded);
  const B = fakeWorld(), seq = createTrialDeps({ ...B.common, live: false });
  const outS = await seq.encodeTrial(w, [4e6, 8e6], { stream: [true, false] });
  assert.equal(outS[0].dbs, undefined);
  const m0 = await seq.measure(w, outS[0].encoded), m1 = await seq.measure(w, outS[1].encoded);
  assert.deepEqual(outL[0].dbs, m0); assert.deepEqual(later, m1);
  assert.ok(m0.every((x) => x < 60) && m1.every((x) => x === 60), 'noisy low rate < identical high rate');
  assert.ok(A.made.every((f) => f.closed), 'every source frame closed');
  const T = live.timing(); assert.equal(T.frames, 60); assert.equal(T.nSrc, 30); assert.equal(T.nLive, 30); assert.equal(T.nDec, 30);
  // second round on the same window reuses the source luma cache and can stream too
  const r2 = await live.encodeTrial(w, [6e6], { stream: [true] }); assert.equal(r2[0].dbs.length, 30); assert.equal(live.timing().nSrc, 30);
});

test('createTrialDeps: a decoder that cannot be created switches the live measurement off and falls back to measure()', async () => {
  const A = fakeWorld({ decFail: true }), d = createTrialDeps({ ...A.common });
  const out = await d.encodeTrial({ startIdx: 0, endIdx: 60 }, [4e6], { stream: [true] });
  assert.equal(out[0].dbs, undefined); assert.equal(out[0].encoded.chunks.length, 60);
  assert.equal((await d.measure({ startIdx: 0, endIdx: 60 }, out[0].encoded)).length, 30);
  assert.match(d.timing().liveOff, /decoder non disponibile/);
  const res = await searchBitrate({ trialWindow: { startIdx: 0, endIdx: 60, srcBitrate: 20e6 }, prior: 8e6 }, d, { maxBitrate: 8e6 });
  assert.ok(res.stats.measures >= 1 && res.stats.streamed === 0);
});

// v0.35.2 autotestLuma: keyframe del frame nativo a 2 bitrate, ssimDb via CPU e via GPU sullo stesso decodificato
function lumaWorld({ gpuGain = 1, gpuNoise = 1, gpuOffset = 3, cpuMs = 70, gpuMs = 8, encErr = null, verify } = {}) {
  const A = fakeWorld(); let clock = 0; const calls = { cpu: 0, gpu: 0 }; const encs = [], decs = [];
  const lumaAmp = (id, amp, gain, off) => { const d = new Float32Array(16 * 16); for (let i = 0; i < d.length; i++) d[i] = off + gain * (100 + ((i * 7 + id * 13) % 50)) + amp * (((i * 31 + id) % 5) - 2); return { data: d, width: 16, height: 16 }; };
  const lumaFn = (f) => { clock += cpuMs; calls.cpu++; return lumaAmp(f.id, f.noise ? 1 : 0, 1, 0); };
  const gpuLumaFn = (f) => { clock += gpuMs; calls.gpu++; return lumaAmp(f.id, f.noise ? gpuNoise : 0, gpuGain, gpuOffset); };
  const makeEncoder = (o) => { const e = A.common.makeEncoder(o); const w = { ...e, closed: false, encode(vf, k) { if (encErr) { o.onError(encErr); return; } e.encode(vf, k); }, close() { w.closed = true; } }; encs.push(w); return w; };
  const makeDecoder = (init) => { const d = A.common.makeDecoder(init); decs.push(d); return d; };
  const deps = createTrialDeps({ ...A.common, lumaFn, gpuLumaFn, makeEncoder, makeDecoder, now: () => clock, verifyOutput: verify });
  const vf = { id: 5, noise: false, closed: false, close() { this.closed = true; } };
  return { deps, vf, calls, encs, decs };
}

test('autotestLuma: GPU coherent on ssimDb (despite different absolute luma) → GPU for every trial, codecs closed', async () => {
  const W = lumaWorld();
  const lc = await W.deps.autotestLuma(W.vf, [8e6, 8e6 / 3]);
  assert.equal(lc.path, 'gpu'); assert.equal(lc.cpu.length, 2); assert.equal(lc.gpu.length, 2);
  assert.ok(lc.delta <= 0.3, `delta ${lc.delta}`); assert.equal(lc.cpu[0], 60); assert.ok(lc.cpu[1] < 60);
  assert.equal(lc.cpuMs, 70); assert.equal(lc.gpuMs, 8);
  assert.equal(W.encs.length, 2); assert.ok(W.encs.every((e) => e.closed)); assert.ok(W.decs.every((d) => d.state === 'closed'));
  assert.equal(W.vf.closed, false, 'the caller owns the warm-up frame');
  assert.match(lumaTestLine(lc), /^prove: luma via canvas GPU — autotest SSIM CPU 60\.00\/\d+\.\d\d dB · GPU 60\.00\/\d+\.\d\d dB \(Δ max 0\.\d\d\) · CPU 70 ms · GPU 8\.0 ms$/);
  const before = { ...W.calls };
  await W.deps.encodeTrial({ startIdx: 0, endIdx: 60 }, [4e6], { stream: [true] });
  assert.equal(W.calls.cpu, before.cpu, 'trials use the GPU path only'); assert.ok(W.calls.gpu > before.gpu);
  assert.match((await W.deps.autotestLuma(W.vf, [8e6])).reason, /fisso/, 'never switches once trials started');
});

test('autotestLuma: GPU treats decoded frames differently (Δ ssimDb > 0.3) → CPU', async () => {
  const W = lumaWorld({ gpuNoise: 2 });
  const lc = await W.deps.autotestLuma(W.vf, [8e6, 8e6 / 3]);
  assert.equal(lc.path, 'cpu'); assert.ok(lc.delta > 0.3); assert.match(lc.reason, /Δ SSIM > 0\.3 dB/);
  assert.match(lumaTestLine(lc), /^prove: luma via canvas CPU — autotest SSIM .* · CPU 70 ms · GPU 8\.0 ms · Δ SSIM > 0\.3 dB$/);
  assert.ok(W.encs.every((e) => e.closed) && W.decs.every((d) => d.state === 'closed'));
});

test('autotestLuma: GPU not faster → CPU', async () => {
  const W = lumaWorld({ gpuMs: 90 });
  const lc = await W.deps.autotestLuma(W.vf, [8e6, 8e6 / 3]);
  assert.equal(lc.path, 'cpu'); assert.match(lc.reason, /non più veloce/);
});

test('autotestLuma: non-fatal encoder error → CPU with reason; downscale error stays fatal', async () => {
  const W = lumaWorld({ encErr: new Error('boom') });
  const lc = await W.deps.autotestLuma(W.vf, [8e6]);
  assert.equal(lc.path, 'cpu'); assert.match(lc.reason, /autotest non riuscito \(boom\)/); assert.ok(W.encs.every((e) => e.closed));
  assert.match(lumaTestLine(lc), /^prove: luma via canvas CPU — CPU 70 ms · GPU 8\.0 ms · autotest non riuscito/);
  const ds = Object.assign(new Error('uscita 3840×2160'), { name: 'DownscaleError' });
  const V = lumaWorld({ verify: () => { throw ds; } });
  await assert.rejects(V.deps.autotestLuma(V.vf, [8e6]), (e) => e === ds);
  assert.ok(V.encs.every((e) => e.closed)); assert.equal(V.decs.length, 0, 'no decoder after a failed verify');
  const E = lumaWorld({ encErr: ds });
  await assert.rejects(E.deps.autotestLuma(E.vf, [8e6]), (e) => e === ds);
});

test('createTrialDeps (v0.36.3): frame non verificati (skipFrame) codificati ma esclusi dalla metrica, in diretta e dopo', async () => {
  const w = { startIdx: 0, endIdx: 60 }, skip = new Set([4, 10, 11]); // indici relativi alla finestra; 4 e 10 cadono sullo stride (2)
  const A = fakeWorld(), d = createTrialDeps({ ...A.common, skipFrame: (f) => skip.has(f.id) });
  const out = await d.encodeTrial(w, [4e6, 8e6], { stream: [true, false] });
  assert.equal(out[0].dbs.length, 28, 'in diretta: 30 punti − 2 esclusi');
  assert.equal((await d.measure(w, out[1].encoded)).length, 28, 'misura dopo: stessi esclusi');
  assert.equal(d.timing().frames, 60, 'tutti i frame codificati');
});

// ---------- v0.37.4: tetto dalla sorgente, sorgente leggera, prove saltate ----------
test('v0.37.4 tetto per segmento = min(limite, 0.85 × sorgente del segmento), anche a bitrate fisso', () => {
  assert.equal(segmentCap(4.6e6, 8e6), 0.85 * 4.6e6);
  assert.equal(segmentCap(20e6, 8e6), 8e6);
  assert.equal(segmentCap(0, 8e6), 8e6, 'senza dimensioni: il limite');
  // segmenti a sorgente diversa: 4 Mbps e 30 Mbps
  const f = Array.from({ length: 12 * 30 }, (_, i) => ({ ts: i / 30, dur: 1 / 30, size: (i < 6 * 30 ? 4e6 : 30e6) / 8 / 30 }));
  const ss = planSegments(f.length, 30, 4 * 30), caps = segmentCaps(f, ss, 8e6);
  assert.ok(Math.abs(caps[0] - 3.4e6) < 1e3, `${caps[0]}`); assert.equal(caps[caps.length - 1], 8e6);
  const plan = planSceneSegments(f, ss, 8e6);
  plan.forEach((p, k) => { assert.ok(Math.abs(p.cap - caps[k]) < 1, `cap ${k}`); assert.ok(p.prior <= p.cap); });
});

test('v0.37.4 sorgente leggera (IMG_1779: 4.6 Mbps, limite 8) → non si ricomprime; 9 Mbps vs 8 → sì', () => {
  const f = Array.from({ length: 30 * 10 }, (_, i) => ({ dur: 1 / 30, size: 4.6e6 / 8 / 30 }));
  assert.ok(Math.abs(sourceBitrate(f) - 4.6e6) < 1e3);
  assert.equal(worthRecompress(sourceBitrate(f), 8e6).keep, true);
  assert.equal(worthRecompress(8.7e6, 8e6).keep, true, '≤ 1.1×');
  assert.equal(worthRecompress(9e6, 8e6).keep, false);
  assert.equal(worthRecompress(0, 8e6).keep, false, 'dimensioni ignote: si ricomprime');
});

test('v0.37.4 runSceneSearch: target mai oltre il tetto della sorgente (record cs, riga di log)', async () => {
  const f = frames.map((x) => ({ ...x, size: x.size * 0.3 })); // ~5.5 Mbps
  const plan = planSceneSegments(f, segStarts, 12e6), lines = [];
  const recs = await runSceneSearch({ plan, deps: stubDeps(), ceiling: 12e6, log: (t) => lines.push(t) });
  recs.forEach((r, k) => assert.ok(r.b <= plan[k].cap + 1, `seg ${k}: ${r.b} > ${plan[k].cap}`));
  assert.equal(recs[1].why, 'clamped-max'); assert.equal(recs[1].cs, 1);
  assert.ok(lines.some((l) => /0\.85 × bitrate della sorgente/.test(l)));
});

const hardDeps = (calls) => ({ ...stubDeps({ calls }), async measure(w, enc) { const q = 88 + CAL.sd + 10 * Math.log2(enc.b / 20e6); return Array.from({ length: 30 }, () => dbFor(q)); } });
test('v0.37.4 prove saltate: 2 segmenti di fila al limite con VMAF molto basso, sorgente simile → il resto senza prove', async () => {
  const plan = planSceneSegments(frames, segStarts, 8e6), lines = [], calls = [];
  const recs = await runSceneSearch({ plan, deps: hardDeps(calls), ceiling: 8e6, log: (t) => lines.push(t) });
  assert.deepEqual(recs.slice(0, 2).map((r) => r.why), ['clamped-max', 'clamped-max']);
  assert.ok(recs.slice(2).every((r) => r.why === 'skipped' && r.b === 8e6 && r.ms === 0));
  assert.equal(new Set(calls.map((c) => c[0])).size, 2, 'prove solo sui primi 2 segmenti');
  assert.ok(lines.some((l) => /^prove saltate da qui/.test(l)));
  assert.ok(lines.some((l) => /prove saltate: i segmenti prima/.test(l)));
  const sum = sceneSummary(plan, recs); assert.equal(sum.skipped, plan.length - 2);
});

test('v0.37.4 prove NON saltate quando il bitrate sorgente cambia molto fra i segmenti', async () => {
  const f = frames.map((x, i) => ({ ...x, size: x.size * (Math.floor(i / (4 * fps)) % 2 ? 2 : 1) })); // 18 ↔ 36 Mbps alternati
  const plan = planSceneSegments(f, segStarts, 8e6), calls = [];
  const recs = await runSceneSearch({ plan, deps: hardDeps(calls), ceiling: 8e6 });
  assert.ok(recs.every((r) => r.why !== 'skipped'));
  assert.equal(new Set(calls.map((c) => c[0])).size, plan.length);
});

test('v0.37.4 prove NON saltate quando il VMAF al limite è vicino alla soglia', async () => {
  const plan = planSceneSegments(frames, segStarts, 8e6), calls = [];
  const deps = { ...stubDeps({ calls }), async measure(w, enc) { const q = 88 + CAL.sd + 10 * Math.log2(enc.b / 9e6); return Array.from({ length: 30 }, () => dbFor(q)); } };
  const recs = await runSceneSearch({ plan, deps, ceiling: 8e6 });
  assert.ok(recs.every((r) => r.why !== 'skipped'));
});

test('v0.38.9 worthAfterTrials: con la qualità per scena si decide dopo le prove', () => {
  const segs = [{ duration: 4 }, { duration: 4 }, { duration: 5.4 }], src = 8.59e6;
  assert.equal(worthRecompress(src, 8e6).keep, true, 'il vecchio controllo (limite 8) teneva IMG_1631');
  const w = worthAfterTrials([{ b: 3e6 }, { b: 4e6 }, { b: 3.5e6 }], segs, src); // IMG_1631: prove a 3–4 Mbps → comprime
  assert.equal(w.keep, false); assert.ok(w.ratio < 0.5);
  assert.equal(worthAfterTrials(segs.map(() => ({ b: 0.85 * src })), segs, src).keep, false, 'tutte al tetto 0.85 × sorgente: risparmio ≥ 10 %');
  assert.equal(worthAfterTrials(segs.map(() => ({ b: 0.92 * src })), segs, src).keep, true, '≥ 0.9 × sorgente: tieni');
  const m = worthAfterTrials([{ b: 9e6 }, { b: 9e6 }, { b: 6e6 }], segs, 8e6); // media pesata (9·8 + 6·5.4) / 13.4
  assert.ok(Math.abs(m.mean - (9e6 * 8 + 6e6 * 5.4) / 13.4) < 1); assert.equal(m.keep, true);
  assert.equal(worthAfterTrials([{ b: 9e6 }, null, { b: 9e6 }], segs, 8e6).keep, false, 'record mancante: si comprime');
  assert.equal(worthAfterTrials(segs.map(() => ({ b: 9e6 })), segs, 0).keep, false, 'sorgente ignota: si comprime');
});

// v0.39: prove a 8 bit (SDR/HDR8). La frameSource è sdrSrc.frames(list µs, …, {width, height}) → frame già alla risoluzione di uscita;
// l'encoder delle prove riceve lo stesso codec dell'export (wrapper in index.html) e le dimensioni di uscita.
test('createTrialDeps: sorgente 8 bit simulata (frames già scalati, codec dell\'export) → prove e ricerca funzionano', async () => {
  const A = fakeWorld(), seen = [], asked = [];
  const sdrSrc = { async *frames(list, stats, signal, out) { asked.push({ n: list.length, t0: list[0].ts, ...out });
    for (const f of list) yield { id: Math.round(f.ts * 60 / 1e6), noise: false, timestamp: f.ts, codedWidth: out.width, codedHeight: out.height, close() {} }; } };
  const fr = A.common.frames, enc0 = A.common.makeEncoder;
  const frameSource = (a, b) => sdrSrc.frames(fr.slice(a, b).map((f) => ({ ts: Math.round(f.ts * 1e6), dur: Math.round(f.dur * 1e6) })), {}, null, { width: 16, height: 16 });
  const vc = { codec: 'hvc1.1.6.L123.B0', extra: undefined };
  const makeEncoder = (o) => { const p = { ...o, codec: vc.codec, extra: vc.extra }; seen.push(p); return enc0(p); };
  const d = createTrialDeps({ ...A.common, W: 16, H: 16, encW: 16, encH: 16, frameSource, makeEncoder });
  const out = await d.encodeTrial({ startIdx: 60, endIdx: 120 }, [3e6, 8e6], { stream: [true, true] });
  assert.equal(out.length, 2); assert.ok(out.every((o) => Array.isArray(o.dbs) && o.dbs.length === 30));
  assert.deepEqual(asked[0], { n: 60, t0: 1e6, width: 16, height: 16 }, 'lista in µs dal frame 60, uscita alla risoluzione dell\'encoder');
  assert.ok(seen.every((p) => p.codec === vc.codec && p.width === 16 && p.height === 16), 'codec e dimensioni dell\'export a 8 bit');
  const res = await searchBitrate({ trialWindow: { startIdx: 0, endIdx: 60, srcBitrate: 8.59e6 }, prior: 4e6 }, d, { maxBitrate: 0.85 * 8.59e6 });
  assert.ok(res.bitrate > 0 && res.bitrate <= 0.85 * 8.59e6, `bitrate ${res.bitrate}`);
});

// v0.39.1 ripieghi del decoder di prova: la prima strategia che decodifica resta per il job, il log dice quale e perché
const HVCC = new Uint8Array([1, 0x01, 0x60, 0, 0, 0, 0xB0, 0, 0, 0, 0, 0, 123, 0xF0, 0, 0xFC, 0xFD, 0xF8, 0xF8, 0, 0, 0x0F, 3]);
test('hevcCodecFromHvcC: codec string RFC 6381 from the hvcC', () => {
  assert.equal(hevcCodecFromHvcC(HVCC), 'hvc1.1.6.L123.B0');
  const m10 = HVCC.slice(); m10[1] = 0x02; m10[2] = 0x20; m10[12] = 153; assert.equal(hevcCodecFromHvcC(m10, 'hev1'), 'hev1.2.4.L153.B0');
  assert.equal(hevcCodecFromHvcC(new Uint8Array(5)), null);
  assert.deepEqual(DEC_STRATS.map((s) => s.id), ['base', 'nocs', 'codec']);
});
async function stratRun(decCheck, { desc, colorSpace = { primaries: 'bt709' } } = {}) {
  const A = fakeWorld({ decCheck, desc }), logs = [];
  const d = createTrialDeps({ ...A.common, colorSpace, log: (t) => logs.push(t), diag: () => 'VideoDecoder aperti 9' });
  const w = { startIdx: 0, endIdx: 60 };
  const r1 = await searchBitrate({ trialWindow: { ...w, srcBitrate: 20e6 }, prior: 6e6 }, d, { maxBitrate: 8e6 });
  const r2 = await searchBitrate({ trialWindow: { startIdx: 60, endIdx: 120, srcBitrate: 20e6 }, prior: 6e6 }, d, { maxBitrate: 8e6 });
  return { d, logs, r1, r2, A };
}
test('trial decoder fallback: forced colorSpace rejected → «nocs» found, memorised, live measurement kept', async () => {
  const { d, logs, r1, r2 } = await stratRun((cfg) => !cfg.colorSpace);
  assert.ok(r1.stats.measures + r1.stats.streamed >= 1 && r2.stats.streamed >= 1, 'second segment measured live with the new strategy');
  assert.deepEqual(d.decStrategy(), { id: 'nocs', live: true });
  const diag = logs.find((l) => l.startsWith('⚠️ decoder di prova: EncodingError: Decoder failure'));
  assert.match(diag, /strategia «base».*colorSpace \{"primaries":"bt709"\}.*coded 32×32.*primo chunk .* · VideoDecoder aperti 9$/);
  assert.equal(logs.filter((l) => l.startsWith('⚠️ decoder di prova')).length, 1, 'full diagnostic once per job');
  assert.ok(logs.some((l) => /strategia «nocs» .* riuscita in misura dopo → la uso per il resto del job/.test(l)));
  assert.ok(logs.some((l) => /riprovo la misura in diretta con la strategia «nocs»/.test(l)));
});
test('trial decoder fallback: codec string ≠ hvcC → «codec» (hvc1.1.6.L123.B0 from the description)', async () => {
  const { d, logs } = await stratRun((cfg) => cfg.codec === 'hvc1.1.6.L123.B0' && !cfg.colorSpace, { desc: HVCC });
  assert.equal(d.decStrategy().id, 'codec');
  assert.match(logs.find((l) => l.startsWith('⚠️')), /description 23 B \[0101600000/);
});
test('trial decoder fallback: fails only while the source decoder is open → measurement «after» for the job', async () => {
  const { d, logs, r1, r2 } = await stratRun((cfg, W0) => W0.srcOpen === 0);
  assert.deepEqual(d.decStrategy(), { id: 'base', live: false });
  assert.equal(r2.stats.streamed, 0); assert.ok(r2.stats.measures >= 1 && r1.stats.measures >= 1);
  assert.ok(logs.some((l) => /misura «dopo» .* riesce con la strategia «base» che in diretta fallisce → misura dopo per il resto del job/.test(l)), logs.join('\n'));
  assert.ok(!logs.some((l) => /strategie esaurite/.test(l)));
});
test('autotestLuma uses the same fallbacks (first decoder of the job) and the trials inherit the strategy', async () => {
  const A = fakeWorld({ decCheck: (cfg) => !cfg.colorSpace }), logs = [];
  const deps = createTrialDeps({ ...A.common, colorSpace: { transfer: 'hlg' }, gpuLumaFn: A.common.lumaFn, log: (t) => logs.push(t) });
  const lc = await deps.autotestLuma({ id: 5, noise: false, close() {} }, [8e6]);
  assert.equal(lc.cpu.length, 1, lc.reason); assert.equal(deps.decStrategy().id, 'nocs');
  assert.ok(logs.some((l) => /riuscita in autotest/.test(l)));
  const out = await deps.encodeTrial({ startIdx: 0, endIdx: 60 }, [4e6], { stream: [true] });
  assert.equal(out[0].dbs.length, 30, 'live measurement works straight away with the inherited strategy');
});

// v0.40.2 luma dal piano Y (8 bit) contro la via canvas (simulata: drawImage ½ = media 2×2 di RGB, poi lumaU8FromRGBA)
function synth(W, H, seed, distort = 0) {
  const px = new Uint8ClampedArray(W * H * 4);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = (y * W + x) * 4, t = Math.sin((x + seed) / 5) * 60 + Math.cos((y - seed) / 7) * 50 + ((x * 13 + y * 7 + seed) % 23) * 2;
    const n = distort ? (((x * 31 + y * 17 + seed) % 9) - 4) * distort : 0;
    px[i] = 120 + t + n; px[i + 1] = 110 + t * 0.8 - n; px[i + 2] = 90 + t * 0.5 + n; px[i + 3] = 255;
  }
  return px;
}
const canvasHalf = (px, W, H) => { const w = W >> 1, h = H >> 1, o = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) for (let c = 0; c < 4; c++) { const a = (yy, xx) => px[((2 * y + yy) * W + 2 * x + xx) * 4 + c]; o[(y * w + x) * 4 + c] = (a(0, 0) + a(0, 1) + a(1, 0) + a(1, 1) + 2) >> 2; }
  return lumaU8FromRGBA(o, w, h); };
const nv12 = (px, W, H, S = W + 4) => { const b = new Uint8Array(S * H * 3 / 2).fill(128); for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { const i = (y * W + x) * 4; b[y * S + x] = Math.round(16 + (0.2126 * px[i] + 0.7152 * px[i + 1] + 0.0722 * px[i + 2]) * 219 / 255); } return { b, S }; };

test('v0.40.2 yPlaneLuma: stessa griglia della canvas, ssimDb entro 0.3 dB dalla via canvas su coppie sintetiche', () => {
  const W = 96, H = 64;
  for (const [seed, dist] of [[1, 2], [5, 6], [9, 12]]) {
    const a = synth(W, H, seed), d = synth(W, H, seed, dist);
    const ca = canvasHalf(a, W, H), cd = canvasHalf(d, W, H);
    const na = nv12(a, W, H), nd = nv12(d, W, H);
    const ya = yPlaneLuma(na.b, 0, na.S, W, H, W / 2, H / 2), yd = yPlaneLuma(nd.b, 0, nd.S, W, H, W / 2, H / 2);
    assert.equal(ya.width, ca.width); assert.equal(ya.height, ca.height);
    const dc = frameScore(ca, cd).db, dy = frameScore(ya, yd).db;
    assert.ok(Math.abs(dc - dy) <= 0.3, `seed ${seed}: canvas ${dc.toFixed(2)} vs Y ${dy.toFixed(2)}`);
  }
  // full range → compresso a 16..235; limitato → clamp
  const f = yPlaneLuma(new Uint8Array([0, 0, 255, 255, 0, 0, 255, 255]), 0, 4, 4, 2, 2, 1, true); assert.deepEqual([...f.data], [16, 235]);
  const l = yPlaneLuma(new Uint8Array([0, 0, 255, 255, 0, 0, 255, 255]), 0, 4, 4, 2, 2, 1); assert.deepEqual([...l.data], [16, 235]);
});

test('v0.40.2 makeYPlaneLuma: copyTo del frame NV12 (offset/stride dal layout), formato non 8 bit → errore', async () => {
  const W = 32, H = 16, px = synth(W, H, 3), { b, S } = nv12(px, W, H), off = 8, buf = new Uint8Array(off + b.length); buf.set(b, off);
  const fr = { format: 'NV12', codedWidth: W, codedHeight: H, visibleRect: { width: W, height: H }, colorSpace: { fullRange: false },
    allocationSize: () => buf.length, async copyTo(dst) { dst.set(buf); return [{ offset: off, stride: S }, { offset: off + S * H, stride: S }]; } };
  const r = await makeYPlaneLuma(W, H)(fr);
  assert.deepEqual([...r.data], [...yPlaneLuma(b, 0, S, W, H, W / 2, H / 2).data]);
  await assert.rejects(makeYPlaneLuma(W, H)({ ...fr, format: null }), /formato nessuno/);
  await assert.rejects(makeYPlaneLuma(W, H)({ ...fr, format: 'I420P10' }), /non supportato/);
});

test('v0.40.2 autotestLuma yplane: coerente e più veloce → piano Y per le prove; incoerente → resta la via migliore; senza opzione invariato', async () => {
  const mk = (yNoise, yMs = 2) => { const A = fakeWorld(); let clock = 0; const calls = { y: 0 };
    const lumaAmp = (id, amp, off) => { const d = new Float32Array(256); for (let i = 0; i < 256; i++) d[i] = off + 100 + ((i * 7 + id * 13) % 50) + amp * (((i * 31 + id) % 5) - 2); return { data: d, width: 16, height: 16 }; };
    const deps = createTrialDeps({ ...A.common, now: () => clock, lumaFn: (f) => { clock += 21; return lumaAmp(f.id, f.noise ? 1 : 0, 0); },
      gpuLumaFn: (f) => { clock += 21; return lumaAmp(f.id, f.noise ? 1 : 0, 3); }, yLumaFn: async (f) => { clock += yMs; calls.y++; return lumaAmp(f.id, f.noise ? yNoise : 0, -2); } });
    return { deps, calls, vf: { id: 5, noise: false, close() {} } }; };
  const A = mk(1); const lc = await A.deps.autotestLuma(A.vf, [8e6, 8e6 / 3], { yplane: true });
  assert.equal(lc.path, 'yplane'); assert.ok(lc.deltaY <= 0.3); assert.equal(lc.yMs, 2);
  assert.match(lumaTestLine(lc), /^prove: luma via piano Y — autotest SSIM CPU .* · GPU .* · Y \d+\.\d\d\/\d+\.\d\d dB \(Δ max 0\.\d\d\) · CPU 21 ms · GPU 21 ms · Y 2\.0 ms$/);
  const n = A.calls.y; await A.deps.encodeTrial({ startIdx: 0, endIdx: 60 }, [4e6], { stream: [true] }); assert.ok(A.calls.y > n, 'prove via piano Y');
  const B = mk(3); const lb = await B.deps.autotestLuma(B.vf, [8e6, 8e6 / 3], { yplane: true });
  assert.equal(lb.path, 'cpu'); assert.ok(lb.deltaY > 0.3); assert.match(lb.reason, /piano Y: Δ SSIM > 0\.3 dB/);
  const C = mk(1); const lnc = await C.deps.autotestLuma(C.vf, [8e6]); assert.equal(lnc.y, undefined); assert.equal(C.calls.y, 0, 'HDR 10 bit: nessuna via Y');
});

const easyDeps = (calls) => ({ ...stubDeps({ calls }), async measure(w, enc) { const q = 88 + CAL.sd + 10 * Math.log2(enc.b / 0.15e6); return Array.from({ length: 30 }, () => dbFor(q)); } });
test('v0.40.2 prove saltate al minimo: 2 segmenti di fila al minimo con VMAF ≥ soglia + 6, sorgente simile → il resto al minimo senza prove', async () => {
  const plan = planSceneSegments(frames, segStarts, 8e6), lines = [], calls = [];
  const recs = await runSceneSearch({ plan, deps: easyDeps(calls), ceiling: 8e6, opts: { estCap: Infinity }, log: (t) => lines.push(t) });
  assert.deepEqual(recs.slice(0, 2).map((r) => r.why), ['clamped-min', 'clamped-min']);
  assert.ok(recs.slice(0, 2).every((r) => r.est.q >= SCENE.targetVmaf + SCENE.skipMinGap), JSON.stringify(recs[0].est));
  assert.ok(recs.slice(2).every((r) => r.why === 'skipped-min' && r.b === SCENE.floor && r.ms === 0));
  assert.equal(new Set(calls.map((c) => c[0])).size, 2, 'prove solo sui primi 2 segmenti');
  assert.ok(lines.some((l) => /^prove saltate da qui .* già al minimo con VMAF stimato ≥ \d+/.test(l)));
  assert.ok(lines.some((l) => /prove saltate: i segmenti prima, simili, erano già al minimo/.test(l)));
  assert.equal(sceneSummary(plan, recs).skippedMin, plan.length - 2);
});

test('v0.40.2 skipTracker: al minimo con VMAF non abbastanza alto, sorgente che cambia, o serie mista max/min → si prova', () => {
  const tq = SCENE.targetVmaf, seg = (src) => ({ srcBitrate: src });
  const minRec = (q) => ({ why: 'clamped-min', pts: [{}], est: { q } }), maxRec = { why: 'clamped-max', pts: [{}], est: { q: tq - 10 } };
  let t = skipTracker(); t.see(seg(10e6), minRec(tq + 3)); t.see(seg(10e6), minRec(tq + 3)); assert.equal(t.skip(seg(10e6)), false, 'VMAF < soglia + 6');
  t = skipTracker(); t.see(seg(10e6), minRec(tq + 8)); t.see(seg(10e6), minRec(tq + 8)); assert.equal(t.skip(seg(10e6)), 'min'); assert.equal(t.skip(seg(14e6)), false, 'sorgente ×1.4');
  t.see(seg(10e6), { why: 'skipped-min' }); assert.equal(t.skip(seg(10e6)), 'min', 'i saltati non azzerano');
  t.see(seg(10e6), { why: 'searched', pts: [{}], est: { q: tq + 1 } }); assert.equal(t.skip(seg(10e6)), false, 'segmento normale: serie azzerata');
  t = skipTracker(); t.see(seg(10e6), maxRec); t.see(seg(10e6), minRec(tq + 8)); assert.equal(t.skip(seg(10e6)), false, 'serie mista');
  t.see(seg(10e6), maxRec); t.see(seg(10e6), maxRec); assert.equal(t.skip(seg(10e6)), 'max');
});
