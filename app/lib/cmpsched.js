// «Confronta» v2 (v0.42.0): logica pura del motore a orologio unico (test in Node: app/lib/cmpsched.test.mjs).
// Tempi in µs, già normalizzati per sorgente (pts − primo pts). Un «item» è {ts, dur, f}: f = VideoFrame (o finto nei test) con close().
// Idea: un solo orologio t; per ogni rAF il compresso dà il frame che copre t, l'originale quello con lo stesso pts (± ½ frame).
// Se una delle due sorgenti non ha ancora il suo frame si resta sul paio mostrato e l'orologio aspetta: in stallo, mai fuori sincrono.

export const CMP = { maxQueue: 6, tolUs: 500, ahead: 8 };

const closeItem = (it) => { try { it?.f?.close(); } catch {} };

/**
 * Coda ordinata per pts dei frame decodificati in avanti. push(item, floor): i frame con ts ≤ floor (già superati dall'orologio o prima
 * del punto di seek) si comprimono in uno solo, il più recente: la coda non si riempie di frame inutili. Doppioni (stesso ts) chiusi.
 */
export function createFrameQueue(onClose = closeItem) {
  const a = [];
  const q = {
    items: a,
    get size() { return a.length; },
    clear() { for (const it of a.splice(0)) onClose(it); },
    push(it, floor = -Infinity) {
      if (a.some((x) => Math.abs(x.ts - it.ts) <= CMP.tolUs)) { onClose(it); return false; }
      let i = a.length; while (i > 0 && a[i - 1].ts > it.ts) i--;
      a.splice(i, 0, it);
      // compressione sotto floor: resta solo l'ultimo con ts ≤ floor
      let last = -1; for (let k = 0; k < a.length && a[k].ts <= floor; k++) last = k;
      if (last > 0) for (const x of a.splice(0, last)) onClose(x);
      return true;
    },
    /** Indice dell'ultimo item con ts ≤ t, o -1. */
    idxLE(t) { let r = -1; for (let k = 0; k < a.length && a[k].ts <= t; k++) r = k; return r; },
    /** Toglie e ritorna l'item i; chiude quelli prima di lui. */
    take(i) { const old = a.splice(0, i); for (const x of old) onClose(x); return a.shift(); },
  };
  return q;
}

/** Il frame (item) copre t? ts ≤ t < ts + dur (con tolleranza). */
export const covers = (it, t, tol = CMP.tolUs) => !!it && it.ts <= t + tol && t < it.ts + Math.max(1, it.dur) - tol;

/**
 * Seek terminato per una sorgente? Ha l'ultimo frame ≤ x e si sa che è quello giusto (copre x, oppure ne esiste uno dopo, oppure fine file).
 * Senza frame ≤ x ma con fine file o con un frame dopo x (x prima del primo frame): pronto anche così (pickPair decide).
 */
export function seekReady(q, x, eof, tol = CMP.tolUs) {
  const i = q.idxLE(x + tol);
  if (i < 0) return eof || q.size > 0;
  return covers(q.items[i], x, tol) || i + 1 < q.size || eof;
}

/**
 * Scelta del paio da mostrare al tempo t. C = coda del compresso (riferimento), O = coda dell'originale; cur = paio a schermo {c, o}.
 * half = mezzo frame (µs). Ritorna:
 *  {kind:'show', ci, oi}  nuovo paio (indici nelle code; oi = -1: l'originale resta quello a schermo, stesso pts)
 *  {kind:'hold'}          il paio a schermo copre ancora t
 *  {kind:'stall'}         manca un frame (decoder indietro): si resta fermi, l'orologio aspetta
 *  {kind:'end'}           fine del compresso
 */
export function pickPair(C, O, t, { cur = null, half = 8333, eofC = false, eofO = false, tol = CMP.tolUs } = {}) {
  let ci = C.idxLE(t + tol);
  if (ci >= 0 && cur?.c && C.items[ci].ts <= cur.c.ts + tol) ci = -1; // mai indietro: il candidato è quello a schermo
  if (ci < 0 && !cur?.c && C.size && C.items[0].ts > t) ci = 0;     // t prima del primo frame (dopo un seek): il primo
  if (ci < 0) {
    if (!cur?.c) return eofC && !C.size ? { kind: 'end' } : { kind: 'stall' };
    const newer = C.items.some((x) => x.ts > cur.c.ts + tol);
    if (covers(cur.c, t, tol) || newer) return { kind: 'hold' }; // il frame a schermo è ancora quello giusto
    return eofC && !C.size ? { kind: 'end' } : { kind: 'stall' };
  }
  const c = C.items[ci];
  const okC = covers(c, t, tol) || ci + 1 < C.size || eofC || c.ts > t;
  if (!okC) return { kind: 'stall' };
  // originale: ultimo frame con pts ≤ c.ts + ½ frame, non più vecchio di c.ts − ½ frame (salvo frame successivo o fine file)
  const oi = O.idxLE(c.ts + half);
  if (oi < 0) {
    if (cur?.o && Math.abs(cur.o.ts - c.ts) <= half) return { kind: 'show', ci, oi: -1 };
    return eofO && !O.size && cur?.o ? { kind: 'show', ci, oi: -1 } : { kind: 'stall' };
  }
  const o = O.items[oi];
  if (o.ts < c.ts - half && !(oi + 1 < O.size) && !eofO) return { kind: 'stall' };
  return { kind: 'show', ci, oi };
}

/** Orologio unico: t = t0 + (now − start) × rate quando gira; hold(now, t) lo riporta a t (stallo: aspetta il decoder). */
export function createClock() {
  let t0 = 0, start = 0, run = false, rate = 1;
  return {
    get running() { return run; },
    now(now) { return run ? t0 + (now - start) * 1000 * rate : t0; }, // now in ms (performance.now), t in µs
    play(now, t) { t0 = t; start = now; run = true; },
    pause(now) { t0 = this.now(now); run = false; },
    hold(now, t) { t0 = t; start = now; },
    set(t) { t0 = t; },
  };
}

/**
 * Riordino per pts in uscita dal decoder (Safari: uscita FUORI ORDINE). fed(ts) per ogni chunk dato al decoder; out(ts, f) per ogni
 * frame uscito: ritorna i frame che si possono consegnare in ordine (nessun chunk dato con pts minore è ancora in attesa). flush(): tutti.
 */
export function createPtsReorder(tol = CMP.tolUs) {
  const pend = []; const held = []; // pend: pts dati e non ancora usciti (ordinati); held: frame usciti in attesa ([ts, f] ordinati)
  const ins = (arr, v, key = (x) => x) => { let i = arr.length; while (i > 0 && key(arr[i - 1]) > key(v)) i--; arr.splice(i, 0, v); };
  const release = () => { const r = []; while (held.length && (!pend.length || held[0][0] <= pend[0] + tol)) r.push(held.shift()[1]); return r; };
  return {
    get pending() { return pend.length; }, get held() { return held.length; },
    fed(ts) { ins(pend, ts); },
    out(ts, f) {
      let k = -1, d = Infinity; for (let i = 0; i < pend.length; i++) { const e = Math.abs(pend[i] - ts); if (e < d) { d = e; k = i; } }
      if (k >= 0 && d <= tol) pend.splice(k, 1);
      ins(held, [ts, f], (x) => x[0]);
      return release();
    },
    flush() { pend.length = 0; return release(); },
    drain() { pend.length = 0; return held.splice(0).map((x) => x[1]); },
  };
}

/**
 * Seek con «vince l'ultimo»: run(x) → Promise (un solo lavoro alla volta). Le richieste durante un lavoro si comprimono nell'ultima;
 * done(x) solo per l'ultima posizione completata senza richieste più recenti.
 */
export function createSeeker(run, done = () => {}) {
  let want = null, busy = null;
  const pump = async () => {
    try {
      while (want != null) { const x = want; want = null; await run(x); if (want == null) done(x); }
    } finally { busy = null; }
  };
  return {
    get busy() { return !!busy; },
    seek(x) { want = x; if (!busy) busy = pump(); return busy; },
    cancel() { want = null; },
  };
}

/** Campanello: sveglia chi aspetta; ms = ripiego a tempo. */
export function bell() { let ws = []; return { ring() { const w = ws; ws = []; for (const f of w) f(); }, wait(ms = 8) { return new Promise((r) => { ws.push(r); setTimeout(r, ms); }); } }; }
