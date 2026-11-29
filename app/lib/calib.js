// v0.41 «Taratura (per lo sviluppatore)»: un bundle ZIP con l'originale di pochi spezzoni (pacchetti della sorgente copiati, senza
// ricodifica) e gli stessi spezzoni codificati dall'encoder VERO del telefono a più bitrate, più la stima che l'app avrebbe dato
// su quella finestra (ssimDb → VMAF, offset per tipo). In laboratorio tools/lab/calib_ingest.py calcola il VMAF vero e ritara.
// Parte pura (Node: app/lib/calib.test.mjs): scelta degli spezzoni entro il budget di dimensione, record della stima, nomi.
import { pool, estimateVmaf, DEFAULT_CALIBRATION, VMAF_CAP } from './quality.js?v=0.41.3';

export const CALIB = Object.freeze({
  rates: [2e6, 4e6, 8e6, 12e6], // bitrate delle codifiche reali (bit/s)
  at: [0.3, 0.7],               // posizione degli spezzoni (frazione della durata), partendo da un keyframe
  clipS: 2, minS: 1, stepS: 0.5, // durata preferita, minima e passo di accorciamento
  budget: 20 * 1048576,          // il bundle si manda in chat: ≤ ~20 MB
  overhead: 1.06,                // sforamento tipico del controllo a circuito chiuso + contenitore
});
const MB = 1048576;

/** Spezzone che parte dal keyframe ≥ at·durata (o dall'ultimo prima) e dura ~clipS (fine su un keyframe se entro 1.5×). */
export function pickClip(frames, at, clipS) {
  const NF = frames.length; if (!NF) return null;
  const T0 = frames[0].ts, dur = frames[NF - 1].ts + frames[NF - 1].dur - T0, want = T0 + at * dur;
  let s = -1;
  for (let i = 0; i < NF; i++) if (frames[i].key && frames[i].ts >= want - 1e-6) { s = i; break; }
  if (s < 0) for (let i = NF - 1; i >= 0; i--) if (frames[i].key && frames[i].ts <= want) { s = i; break; }
  if (s < 0) s = 0;
  const t0 = frames[s].ts, half = (frames[s].dur || 0) / 2;
  let e = -1, keyEnd = false;
  for (let i = s + 1; i < NF; i++) {
    if (frames[i].ts > t0 + clipS * 1.5) break;
    if (frames[i].key && frames[i].ts >= t0 + clipS - half) { e = i; keyEnd = true; break; }
  }
  if (e < 0) { e = s + 1; while (e < NF && frames[e].ts < t0 + clipS - half) e++; }
  let durS = 0, srcBytes = 0; for (let i = s; i < e; i++) { durS += frames[i].dur; srcBytes += frames[i].size || 0; }
  return { startIdx: s, endIdx: e, nFrames: e - s, t0, durS, srcBytes, srcBps: durS > 0 ? srcBytes * 8 / durS : 0, keyStart: !!frames[s].key, keyEnd: keyEnd || e >= NF };
}
/** Byte previsti di uno spezzone nel bundle: originale + codifiche (+ intestazioni). */
export const clipBytes = (c, rates = CALIB.rates, k = CALIB.overhead) => c.srcBytes + rates.reduce((a, r) => a + r, 0) * c.durS / 8 * k + 40000 * (1 + rates.length);
/**
 * Piano del bundle entro budget: 2 spezzoni da 2 s; se si sfora si accorciano (passo 0.5 s, minimo 1 s), poi uno solo.
 * Ritorna { clips, clipS, estBytes, over (sfora anche al minimo), rates, at }.
 */
export function planCalib(frames, o = {}) {
  const c = { ...CALIB, ...o }, tries = [];
  for (let s = c.clipS; s >= c.minS - 1e-9; s -= c.stepS) tries.push({ at: c.at, s });
  for (let s = c.clipS; s >= c.minS - 1e-9; s -= c.stepS) tries.push({ at: [c.at[0]], s });
  let best = null;
  for (const t of tries) {
    const clips = t.at.map((a) => pickClip(frames, a, t.s)).filter(Boolean);
    // due spezzoni sovrapposti (video corto): uno solo
    const uniq = clips.filter((x, i) => !clips.slice(0, i).some((y) => x.startIdx < y.endIdx && y.startIdx < x.endIdx));
    const estBytes = Math.round(uniq.reduce((a, x) => a + clipBytes(x, c.rates, c.overhead), 0) + 8192);
    best = { clips: uniq, clipS: +t.s.toFixed(2), estBytes, over: estBytes > c.budget, rates: [...c.rates], at: t.at, budget: c.budget };
    if (!best.over) return best;
  }
  return best;
}
/** Stima a priori dal solo peso del file (UI, prima dell'analisi dei pacchetti): bitrate medio del file. */
export function quickEstimate(fileBytes, durS, o = {}) {
  const c = { ...CALIB, ...o }, bps = durS > 0 ? fileBytes * 8 / durS : 0, rs = c.rates.reduce((a, r) => a + r, 0);
  for (const n of [2, 1]) for (let s = c.clipS; s >= c.minS - 1e-9; s -= c.stepS) {
    const est = n * (bps * s / 8 + rs * s / 8 * c.overhead + 40000 * (1 + c.rates.length)) + 8192;
    if (est <= c.budget || (n === 1 && s <= c.minS + 1e-9)) return { n, clipS: +s.toFixed(2), estBytes: Math.round(est), over: est > c.budget };
  }
  return null;
}
export const fmtCalibMB = (b) => `${(b / MB).toFixed(1)} MB`;
/** Record della stima dell'app su una prova (ssimDb per frame): grezza (a + b·ssimDb), con offset per tipo e tetto. */
export function estRecord(dbs, { offset = 0, cal = DEFAULT_CALIBRATION, cap = VMAF_CAP } = {}) {
  if (!dbs?.length) return null;
  const p = pool(dbs), raw = estimateVmaf(p, cal, { offset: 0, cap: Infinity }), est = estimateVmaf(p, cal, { offset, cap });
  const r = (x) => Math.round(x * 1000) / 1000;
  return { n: p.n, ssimDb: r(p.mean), ssimDbLow: r(p.low), vmafRaw: r(raw.mean), vmafRawLow: r(raw.low), offset, cap, vmaf: r(est.mean), vmafLow: r(est.low) };
}
/** Nome del bundle senza il nome del file dell'utente (si manda in chat): data, modalità, versione. */
export function bundleName(mode, ver, d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `fcv-taratura_${mode}_${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}_${ver}.zip`;
}
