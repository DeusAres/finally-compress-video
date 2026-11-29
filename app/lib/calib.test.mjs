// Taratura (calib.js): spezzoni dal keyframe, budget 20 MB (accorcia fino a 1 s, poi 1 spezzone), record della stima.
import assert from 'node:assert/strict';
import { pickClip, planCalib, quickEstimate, estRecord, bundleName, CALIB } from './calib.js';

const mk = (n, fps, bps, gop) => Array.from({ length: n }, (_, i) => ({ ts: i / fps, dur: 1 / fps, size: bps / 8 / fps, key: i % gop === 0 }));
// 60 s a 30 fps, keyframe ogni 30, 10 Mbps
const F = mk(1800, 30, 10e6, 30);
const c = pickClip(F, 0.3, 2);
assert.equal(c.startIdx, 540); assert.ok(c.keyStart && c.keyEnd); assert.equal(c.nFrames, 60); assert.ok(Math.abs(c.durS - 2) < 1e-9);
// keyframe radi: fine non su keyframe ma ~2 s
const R = mk(1800, 30, 10e6, 300), c2 = pickClip(R, 0.3, 2);
assert.equal(c2.startIdx, 600); assert.equal(c2.keyEnd, false); assert.equal(c2.nFrames, 60);
// budget: 10 Mbps → 2 × 2 s ≈ 2 × (2.5 + 6.7) MB < 20
let p = planCalib(F); assert.equal(p.clips.length, 2); assert.equal(p.clipS, 2); assert.ok(!p.over && p.estBytes < CALIB.budget);
assert.deepEqual(p.rates, [2e6, 4e6, 8e6, 12e6]);
// sorgente pesante (100 Mbps): si accorcia
const H = mk(3600, 60, 100e6, 60); p = planCalib(H);
assert.ok(p.clipS < 2 && p.clipS >= 1, `clipS ${p.clipS}`); assert.ok(p.estBytes <= CALIB.budget || p.over);
// molto pesante (250 Mbps): un solo spezzone da 1 s
p = planCalib(mk(3600, 60, 250e6, 60)); assert.equal(p.clips.length, 1);
// video corto: spezzoni sovrapposti → uno
p = planCalib(mk(75, 30, 5e6, 30)); assert.equal(p.clips.length, 1);
const q = quickEstimate(75e6, 60); assert.equal(q.n, 2); assert.equal(q.clipS, 2);
assert.ok(quickEstimate(100e6 / 8 * 60, 60).clipS < 2);
const e = estRecord([14, 14.5, 13.5, 14], { offset: -4 });
assert.equal(e.n, 4); assert.equal(e.ssimDb, 14); assert.ok(Math.abs(e.vmafRaw - (32.713 + 4.085 * 14)) < 1e-3); assert.ok(Math.abs(e.vmaf - (e.vmafRaw - 4)) < 1e-3);
assert.equal(estRecord([40, 40], { offset: 0 }).vmaf, 95); assert.equal(estRecord([]), null);
assert.match(bundleName('sdr', 'v0.41.0', new Date(2026, 10, 29, 9, 5, 7)), /^fcv-taratura_sdr_20261129-090507_v0\.41\.0\.zip$/);
console.log('calib ok');
