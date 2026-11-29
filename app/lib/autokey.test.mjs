// Test Node della regola keyframe «Automatico» (v0.40.3). Uso: node app/lib/autokey.test.mjs
import assert from 'node:assert/strict';
const { autoKeyEvery, planSegments, sameVideoSettings } = await import('./jobstore.js');
const A = autoKeyEvery;
// registrazione schermo: key ogni 1 s a 60 fps, 1320×2868 (grande) → 60 fotogrammi
assert.deepEqual(A({ nKeys: 60, nFrames: 3600, fps: 60, width: 1320, height: 2868 }), { keyEvery: 60, srcS: 1, fromSource: true });
// iPhone fotocamera 4K 30 fps, key ogni 1 s → grande, 30 frame
assert.equal(A({ nKeys: 30, nFrames: 900, fps: 30, width: 3840, height: 2160 }).keyEvery, 30);
// key ogni 4 s a 30 fps in 1080p: 120 fotogrammi (max)
assert.equal(A({ nKeys: 10, nFrames: 1200, fps: 30, width: 1920, height: 1080 }).keyEvery, 120);
// stessa sorgente 4K: tetto 60
assert.equal(A({ nKeys: 10, nFrames: 1200, fps: 30, width: 3840, height: 2160 }).keyEvery, 60);
// key molto fitti (ogni 10 frame a 60 fps): minimo 0,5 s = 30
assert.equal(A({ nKeys: 360, nFrames: 3600, fps: 60, width: 1920, height: 1080 }).keyEvery, 30);
// nessun key leggibile (0 o 1): ripiego 2 s
for (const nKeys of [0, 1]) { const r = A({ nKeys, nFrames: 1800, fps: 30, width: 1920, height: 1080 }); assert.equal(r.keyEvery, 60); assert.equal(r.srcS, null); assert.equal(r.fromSource, false); }
assert.equal(A({ nKeys: 0, nFrames: 3600, fps: 60, width: 3840, height: 2160 }).keyEvery, 60); // 2 s = 120 → tetto 60
// segmenti: lunghezza multipla dell'intervallo, keyframe a ogni inizio
for (const ke of [30, 60, 120]) { const st = planSegments(3000, 60, ke); assert.ok(st[1] % ke === 0, `seg multiplo di ${ke}`); }
// ripresa: stesso valore effettivo sì, diverso no
const s = { bitrateMbps: 8, keyframeS: 1, sceneQ: true };
assert.ok(sameVideoSettings(s, { ...s, keyframeS: 1 })); assert.ok(!sameVideoSettings(s, { ...s, keyframeS: 2 }));
console.log('ok autokey');
