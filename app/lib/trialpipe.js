// v0.40 «Prove in parallelo» (sperimentale, settings.trialPipe): le prove della qualità per scena del segmento k+1 girano MENTRE
// si codifica il segmento k (index.html §3b). Ordine: prova del primo segmento da fare → per k: codifica k ‖ prova k+1; la codifica
// di k+1 aspetta il record della prova k+1. Le prove restano quelle di runSceneSearch (stessi ripieghi, salti, record nel manifest):
// questo modulo fornisce solo il «cancello» (gate) che runSceneSearch attende prima di ogni segmento e l'attesa (ready) dell'encoder.
// Parte pura: test in app/lib/trialpipe.test.mjs.
import { worthAfterTrials } from './scenesearch.js?v=0.42.1';

// Ipotesi (da misurare sul device, riga «prove in parallelo: …» del log): con la pipeline il tempo totale ≈ 1.3 × la sola codifica
// invece di 1.6 (SCENE.timeFactor). SDR IMG_1631 13 s: prove 1.7 s + codifica 1.6 s; con 1 solo encoder di prova accanto alla finale
// le prove di un segmento rallentano, ma resta in serie solo la prima (~1/n delle prove) più le attese dell'encoder.
// v0.40.2 misurato su iPhone: nessun guadagno (motore video unico) → timeFactor come le prove in serie (SCENE.timeFactor).
export const PIPE = Object.freeze({ timeFactor: 1.6, maxTrialEnc: 1 });

/**
 * Pipeline sì/no per questo job. Spenta: in HDR 10 bit (la sorgente sono i player <video> seek+rVFC condivisi con la codifica:
 * dividerli rallenta la codifica, già limitata dall'estrazione, e il guadagno sulle prove è piccolo), senza prove da fare, e
 * quando «già leggero» (worthAfterTrials, solo job da zero senza riduzione) NON si può escludere prima delle prove: la media dei
 * bitrate scelti è ≤ media dei tetti per segmento, quindi se già i tetti danno «si comprime» la decisione dopo le prove è certa
 * (stessa del percorso normale, a costo zero); altrimenti percorso normale (tutte le prove prima).
 */
export function pipeDecision({ enabled, sceneQ, sdr, todo, keepCheck = false, plan = [], saved = {}, srcBps = 0 }) {
  if (!enabled || !sceneQ) return { on: false, why: '' };
  if (!sdr) return { on: false, why: 'HDR 10 bit: i player <video> servono alla codifica (dividerli la rallenta), prove prima della codifica come sempre' };
  if (!(todo > 0)) return { on: false, why: 'nessuna prova da fare' };
  if (keepCheck) {
    const up = worthAfterTrials(plan.map((p) => saved[p.k] || { b: p.cap }), plan, srcBps);
    if (up.keep) return { on: false, why: `«già leggero» possibile (tetti in media ${up.ratio.toFixed(2)} × sorgente): servono tutte le prove prima` };
  }
  return { on: true, why: '' };
}

/**
 * Scheduler. from = primo segmento da codificare; has(k) → record già nel manifest (ripresa) o null.
 * - gate(k): runSceneSearch lo attende prima della prova k: si apre quando l'encoder ha iniziato k−1 (la prima prova subito).
 * - put(k, rec): record salvato → sblocca ready(k).
 * - ready(k): l'encoder lo attende all'inizio del segmento k (immediato se il record c'è già).
 * - started(s): l'encoder entra nel segmento s → apre gate(s+1). encoding = true dal primo started.
 * - fail(e): errore delle prove (o stop della codifica): rifiuta attese e cancelli. done(): prove finite.
 */
export function createTrialPipe({ from = 0, has = () => null, now = () => Date.now() } = {}) {
  let encAt = from - 1, err = null, encOn = false, finished = false;
  const gates = [], slots = new Map();
  const S = { trials: 0, firstMs: 0, parMs: 0, waitMs: 0, waits: 0, encT0: 0, encMs: 0 };
  const slot = (k) => {
    let s = slots.get(k);
    if (!s) { s = {}; s.p = new Promise((res, rej) => { s.res = res; s.rej = rej; }); s.p.catch(() => {}); slots.set(k, s); }
    return s;
  };
  const open = () => { for (let i = gates.length - 1; i >= 0; i--) if (gates[i].k - 1 <= encAt) { gates[i].res(); gates.splice(i, 1); } };
  return {
    stats: S,
    get encoding() { return encOn; },
    get error() { return err; },
    gate(k) {
      if (err) return Promise.reject(err);
      if (k - 1 <= encAt) return Promise.resolve();
      return new Promise((res, rej) => gates.push({ k, res, rej }));
    },
    put(k, rec) { S.trials++; if (encOn) S.parMs += rec?.ms || 0; else S.firstMs += rec?.ms || 0; slot(k).res(rec); },
    async ready(k) {
      const h = has(k); if (h) return h;
      if (err) throw err;
      if (finished) throw new Error(`prove in parallelo: record del segmento ${k + 1} assente`);
      const t = now(), r = await slot(k).p, d = now() - t;
      if (encOn && d > 1) { S.waitMs += d; S.waits++; }
      return r;
    },
    started(s) { if (!encOn) { encOn = true; S.encT0 = now(); } if (s > encAt) encAt = s; open(); },
    fail(e) {
      if (err || finished) return; err = e;
      for (const g of gates.splice(0)) g.rej(e);
      for (const s of slots.values()) s.rej(e);
    },
    done() { finished = true; for (const [k, s] of slots) { const h = has(k); if (h) s.res(h); else s.rej(new Error(`prove in parallelo: record del segmento ${k + 1} assente`)); } },
    end() { if (encOn && !S.encMs) S.encMs = now() - S.encT0; },
  };
}

/** Riga di log dei tempi: prove nascoste nella codifica vs in attesa (prima prova in serie + attese dell'encoder). */
export function pipeLine(S) {
  const s = (ms) => (ms / 1000).toFixed(1), hidden = Math.max(0, S.parMs - S.waitMs);
  return `prove in parallelo: ${S.trials} prove · prima prova in serie ${s(S.firstMs)} s · durante la codifica ${s(S.parMs)} s, di cui nascoste ~${s(hidden)} s`
    + ` e attese dell'encoder ${s(S.waitMs)} s (${S.waits} ${S.waits === 1 ? 'segmento' : 'segmenti'}) · codifica ${s(S.encMs)} s`
    + ` · in serie (percorso normale) sarebbero ${s(S.firstMs + S.parMs)} s di prove prima della codifica`;
}
