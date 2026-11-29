// Run: node --test app/lib/trialpipe.test.mjs — scheduler «prove in parallelo» (v0.40): ordine prova/codifica, attese,
// ripiego su prova fallita, ripresa dal manifest, errore fatale, limite di encoder di prova, decisione pipeline.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTrialPipe, pipeDecision, pipeLine } from './trialpipe.js';
import { runSceneSearch, planSceneSegments, createTrialDeps } from './scenesearch.js';
import { planSegments } from './jobstore.js';
import { DEFAULT_CALIBRATION as CAL } from './quality.js';

const fps = 30, N = 20 * fps;
const frames = Array.from({ length: N }, (_, i) => ({ ts: i / fps, dur: 1 / fps, size: 40e3 }));
const segStarts = planSegments(N, fps, 4 * fps), nSeg = segStarts.length;
const tick = () => new Promise((r) => setTimeout(r, 1));
const segOf = (w) => segStarts.findIndex((s, i) => w.startIdx >= s && w.startIdx < (segStarts[i + 1] ?? N));
const dbFor = (q) => (q - CAL.a) / CAL.b;

function stubDeps(ev, { failAt = new Set(), fatalAt = -1 } = {}) {
  return {
    async encodeTrial(w, rates) {
      const k = segOf(w); ev.push(`T${k}`); await tick(); await tick();
      if (k === fatalAt) throw Object.assign(new Error('annullato'), { name: 'Cancelled' });
      if (failAt.has(k)) throw new Error('VideoDecoder: stub');
      return rates.map((r) => ({ bitrate: r, requested: r, bytes: r / 8, encoded: { b: r } }));
    },
    async measure(w, enc) { const q = 88 + CAL.sd + 10 * Math.log2(enc.b / 4e6); return Array.from({ length: 20 }, (_, i) => dbFor(q) + (i % 2 ? 0.05 : -0.05)); },
    release() {},
  };
}

// codifica simulata come index.html: ready(from) → started(from) → per ogni segmento s > from: ready(s), started(s); E<s> = codifica di s
async function runPipe({ from = 0, saved = {}, deps, ev, encTicks = 3 }) {
  const plan = planSceneSegments(frames, segStarts, 8e6), man = { ...saved };
  const pipe = createTrialPipe({ from, has: (k) => man[k] || null });
  const trialsP = runSceneSearch({ plan, from, saved: man, deps, ceiling: 8e6, gate: (k) => pipe.gate(k), isFatal: (e) => e?.name === 'Cancelled',
    save: async (k, rec) => { man[k] = rec; pipe.put(k, rec); } }).then(() => pipe.done(), (e) => { pipe.fail(e); throw e; });
  trialsP.catch(() => {});
  const used = [];
  try {
    for (let s = from; s < nSeg; s++) {
      const rec = await pipe.ready(s); pipe.started(s); used.push(rec.b); ev.push(`E${s}`);
      for (let t = 0; t < encTicks; t++) { if (pipe.error) throw pipe.error; await tick(); }
    }
  } finally { pipe.end(); pipe.fail(Object.assign(new Error('stop'), { name: 'PipeStop' })); await trialsP.catch(() => {}); }
  return { used, man, pipe };
}

test('ordine: prova 0, poi codifica k ‖ prova k+1; la codifica k+1 parte solo dopo la prova k+1', async () => {
  assert.ok(nSeg >= 4, `segmenti ${nSeg}`);
  const ev = []; const { used, man, pipe } = await runPipe({ deps: stubDeps(ev), ev });
  assert.equal(ev[0], 'T0'); assert.equal(ev[1], 'E0');
  for (let k = 0; k < nSeg; k++) {
    const tk = ev.indexOf(`T${k}`), ek = ev.indexOf(`E${k}`);
    assert.ok(tk >= 0 && ek > tk, `prova ${k} prima della codifica ${k}: ${ev}`);
    if (k > 0) assert.ok(tk > ev.indexOf(`E${k - 1}`), `prova ${k} solo dopo l'inizio della codifica ${k - 1}: ${ev}`);
    if (k + 1 < nSeg) assert.ok(ev.indexOf(`T${k + 1}`) < ev.indexOf(`E${k + 1}`));
  }
  assert.equal(used.length, nSeg); assert.ok(used.every((b, k) => b === man[k].b && b <= 8e6));
  assert.equal(pipe.stats.trials, nSeg); assert.match(pipeLine(pipe.stats), /prove in parallelo: \d+ prove/);
});

test('attese: codifica più veloce delle prove → l\'encoder aspetta (contato); più lenta → prove nascoste', async () => {
  let ev = []; let r = await runPipe({ deps: stubDeps(ev), ev, encTicks: 0 });
  assert.ok(r.pipe.stats.waits >= 1, 'encoder in attesa delle prove');
  ev = []; r = await runPipe({ deps: stubDeps(ev), ev, encTicks: 12 });
  assert.equal(r.pipe.stats.waits, 0, 'prove finite prima che serva il record');
});

test('ripiego: prova fallita → tetto per quel segmento, la codifica continua', async () => {
  const ev = []; const { used, man } = await runPipe({ deps: stubDeps(ev, { failAt: new Set([2]) }), ev });
  assert.equal(man[2].why, 'fallback'); assert.equal(used[2], man[2].b); assert.equal(used.length, nSeg);
});

test('ripresa: record nel manifest → nessuna prova per quei segmenti, si parte da from', async () => {
  const ev = [], saved = { 1: { b: 3e6, why: 'searched', pts: [], est: null, ms: 5 }, 2: { b: 4e6, why: 'searched', pts: [], est: null, ms: 5 } };
  const { used } = await runPipe({ from: 1, saved, deps: stubDeps(ev), ev });
  assert.ok(!ev.includes('T0') && !ev.includes('T1') && !ev.includes('T2'), String(ev));
  assert.deepEqual(used.slice(0, 2), [3e6, 4e6]); assert.equal(ev[0], 'E1');
  assert.ok(ev.indexOf('T3') > ev.indexOf('E2'), `prova 3 dopo l'inizio della codifica 2: ${ev}`);
});

test('errore fatale delle prove: arriva alla codifica, nessuna prova dopo', async () => {
  const ev = [];
  await assert.rejects(runPipe({ deps: stubDeps(ev, { fatalAt: 2 }), ev, encTicks: 1 }), /annullato/);
  assert.ok(!ev.includes('T3') && !ev.includes('E2'), String(ev));
});

test('stop della codifica: i cancelli si chiudono, la prova in corso finisce e non ne partono altre', async () => {
  const pipe = createTrialPipe({ from: 0 });
  await pipe.gate(0); const g = pipe.gate(2); pipe.started(0);
  pipe.fail(Object.assign(new Error('stop'), { name: 'PipeStop' }));
  await assert.rejects(g, /stop/); await assert.rejects(pipe.gate(1), /stop/); await assert.rejects(pipe.ready(1), /stop/);
});

test('maxEnc: accanto all\'encoder finale i bitrate di prova vanno in sequenza (1 encoder alla volta)', async () => {
  let live = 0, peak = 0;
  const makeEncoder = ({ onChunk }) => { live++; peak = Math.max(peak, live); let n = 0;
    return { encode: () => { onChunk({ byteLength: 1000 }, n++ ? {} : { decoderConfig: { codec: 'x' } }); }, drain: async () => {}, flush: async () => {}, close: () => { live--; } }; };
  const frameSource = async function* (a, b) { for (let i = a; i < b; i++) yield { close() {} }; };
  const mk = (maxEnc) => createTrialDeps({ W: 64, H: 64, frames, frameSource, makeEncoder, lumaFn: () => new Uint8Array(1), live: false, maxEnc, framerate: 30 });
  const w = { startIdx: 0, endIdx: 30 };
  let r = await mk(() => 1).encodeTrial(w, [2e6, 4e6]); assert.equal(peak, 1); assert.deepEqual(r.map((x) => x.requested), [2e6, 4e6]);
  peak = 0; r = await mk(() => Infinity).encodeTrial(w, [2e6, 4e6]); assert.equal(peak, 2); assert.equal(r.length, 2);
});

test('pipeDecision: solo 8 bit, con prove da fare, e solo se «già leggero» è escluso dai tetti', () => {
  const plan = planSceneSegments(frames, segStarts, 8e6), src = 40e3 * 8 * fps;
  assert.equal(pipeDecision({ enabled: false, sceneQ: true, sdr: true, todo: 3 }).on, false);
  assert.equal(pipeDecision({ enabled: true, sceneQ: false, sdr: true, todo: 3 }).on, false);
  const h = pipeDecision({ enabled: true, sceneQ: true, sdr: false, todo: 3 }); assert.equal(h.on, false); assert.match(h.why, /HDR 10 bit/);
  assert.equal(pipeDecision({ enabled: true, sceneQ: true, sdr: true, todo: 0 }).on, false);
  assert.equal(pipeDecision({ enabled: true, sceneQ: true, sdr: true, todo: 3, keepCheck: true, plan, srcBps: src }).on, true, 'tetti 0.85 × sorgente: si comprime di sicuro');
  const loose = plan.map((p) => ({ ...p, cap: src })); // senza tetto dalla sorgente (dimensioni ignote): «già leggero» possibile → percorso normale
  const d = pipeDecision({ enabled: true, sceneQ: true, sdr: true, todo: 3, keepCheck: true, plan: loose, srcBps: src }); assert.equal(d.on, false); assert.match(d.why, /già leggero/);
});
