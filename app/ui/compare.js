// «Confronta» (v0.40.5): popup a tutto schermo originale ↔ compresso per una voce della coda.
// Due <video> NATIVI (nessun canvas: l'HDR resta HDR): originale = File sorgente, compresso = File del risultato (OPFS).
// Modi: «A/B» (un tocco alterna originale ↔ compresso) e «Tendina» (divisore trascinabile, originale a sinistra).
// Zoom 1×–4× sincronizzato (due dita / rotella) con lo stesso transform sui due video.
// Risorse: alla chiusura pause + removeAttribute('src') + load(), revoke degli URL, elementi e listener rimossi (AbortController).
// Con sorgente > 1.5 × 1080p in riproduzione gira UN solo video (il compresso); alla pausa/A/B entrambi si riallineano.
// v0.41.1 sincronismo: fermo immagine = seek di entrambi + 'seeked' + rVFC (mediaTime) prima di mostrare; offset iniziale compensato;
// A/B in riproduzione = pausa + allineamento + originale, rilascio = compresso + ripresa; tendina 1080p = aggancio continuo (> 1 frame → seek).
// v0.42.0: motore v2 a orologio unico (app/lib/cmpengine.js: due VideoDecoder, un canvas WebGPU, aggancio per costruzione) con la
// stessa interfaccia (DOM, stili, gesti); se manca WebGPU/VideoDecoder o il primo paio non arriva → motore <video> qui sotto, invariato.
// ?cmp=video forza il motore <video>; ?cmpdebug=1 espone window.__cmp (test); ?cmpyuv=label prova la matrice/range veri (diagnosi colore).
import { sprite } from './sprite.js?v=0.42.4';
import { openCompareEngine } from './../lib/cmpengine.js?v=0.42.4';

const HEAVY_PX = 1.5 * 1920 * 1080;
const PLAY = ['cc....', 'ccc...', 'cccc..', 'ccccc.', 'cccccc', 'ccccc.', 'cccc..', 'ccc...', 'cc....'];
const PAUSE = ['ccc.ccc', 'ccc.ccc', 'ccc.ccc', 'ccc.ccc', 'ccc.ccc', 'ccc.ccc', 'ccc.ccc', 'ccc.ccc'];
const X = ['cc...cc', '.cc.cc.', '..ccc..', '...c...', '..ccc..', '.cc.cc.', 'cc...cc'];

const CSS = `
.fcv-conf { position: fixed; inset: 0; z-index: 2000; display: flex; flex-direction: column; background: var(--px-ink, #111); color: var(--text, #fff); font: 400 var(--fs-md, 20px)/1.2 var(--font-body, sans-serif); overscroll-behavior: contain; -webkit-user-select: none; user-select: none; -webkit-touch-callout: none; }
.fcv-conf-stage { position: relative; flex: 1 1 0; min-height: 0; overflow: hidden; touch-action: none; -webkit-touch-callout: none; -webkit-user-select: none; user-select: none; -webkit-tap-highlight-color: transparent; background: #000; cursor: grab; }
.fcv-conf-layer, .fcv-conf-zoom { position: absolute; inset: 0; }
.fcv-conf-zoom { transform-origin: 50% 50%; will-change: transform; }
.fcv-conf-cv { position: absolute; inset: 0; display: block; width: 100%; height: 100%; background: #000; pointer-events: none; }
.fcv-conf-v { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: contain; background: #000; pointer-events: none; -webkit-touch-callout: none; -webkit-user-select: none; user-select: none; }
.fcv-conf-lab { position: absolute; top: max(8px, env(safe-area-inset-top)); z-index: 3; padding: 4px 10px; font: 700 var(--fs-md, 20px)/1.1 var(--font-body, sans-serif); background: var(--surface, #fffaf0); color: var(--text, #111); box-shadow: var(--px-ring, 0 0 0 2px #000); pointer-events: none; }
.fcv-conf-lab[data-k="o"] { left: max(8px, env(safe-area-inset-left)); }
.fcv-conf-lab[data-k="c"] { right: calc(max(8px, env(safe-area-inset-right)) + 56px); background: var(--accent, #38f); color: var(--accent-text, #fff); }
.fcv-conf-lab[hidden] { display: none; }
.fcv-conf[data-mode="ab"] .fcv-conf-lab { padding: 8px 16px; font-size: calc(var(--fs-md, 20px) * 1.6); }
.fcv-conf-div { position: absolute; top: 0; bottom: 0; z-index: 2; width: 44px; margin-left: -22px; touch-action: none; cursor: ew-resize; }
.fcv-conf-div[hidden] { display: none; }
.fcv-conf-div::before { content: ""; position: absolute; left: 50%; top: 0; bottom: 0; width: 4px; margin-left: -2px; background: var(--px-white, #fff); box-shadow: 0 0 0 2px var(--px-ink, #000); }
.fcv-conf-div::after { content: "◀ ▶"; position: absolute; left: 50%; top: 50%; transform: translate(-50%, -50%); padding: 10px 4px; font-size: 14px; letter-spacing: -1px; white-space: nowrap; background: var(--px-white, #fff); color: var(--px-ink, #000); box-shadow: 0 0 0 2px var(--px-ink, #000); }
.fcv-conf-x { position: absolute; z-index: 5; top: max(8px, env(safe-area-inset-top)); right: max(8px, env(safe-area-inset-right)); width: 48px; height: 48px; min-width: 48px; padding: 0; margin: 0; }
.fcv-conf-msg { position: absolute; z-index: 4; left: 50%; bottom: 12px; transform: translateX(-50%); max-width: 80%; padding: 4px 10px; font-size: var(--fs-sm, 15px); text-align: center; background: var(--surface, #fffaf0); color: var(--text, #111); box-shadow: var(--px-ring, 0 0 0 2px #000); pointer-events: none; }
.fcv-conf-msg[hidden] { display: none; }
.fcv-conf-bar { flex: none; display: flex; flex-wrap: wrap; align-items: center; gap: 8px; padding: 8px max(12px, env(safe-area-inset-right)) max(8px, env(safe-area-inset-bottom)) max(12px, env(safe-area-inset-left)); background: var(--surface, #fffaf0); color: var(--text, #111); box-shadow: var(--px-ring, 0 0 0 2px #000); }
.fcv-conf-bar .px-btn { margin: 0; padding: 6px 12px; flex: none; }
.fcv-conf-play { min-width: 56px; }
.fcv-conf-seek { order: -1; flex: 1 1 100%; display: flex; align-items: center; gap: 8px; min-width: 0; }
.fcv-conf-time { flex: none; font-variant-numeric: tabular-nums; min-width: 7ch; text-align: right; }
.fcv-conf-modes { display: flex; gap: 8px; margin-left: auto; }
.fcv-conf-modes .px-btn[aria-pressed="true"] { --b-bg: var(--accent, #38f); --b-fg: var(--accent-text, #fff); }
.fcv-conf-zl { flex: none; min-width: 3.2ch; }
.fcv-conf input[type=range] { flex: 1 1 0; min-width: 0; height: 44px; margin: 0; background: transparent; -webkit-appearance: none; appearance: none; touch-action: none; }
.fcv-conf input[type=range]::-webkit-slider-runnable-track { height: 12px; background: var(--surface-2, #ddd); box-shadow: 0 0 0 2px var(--px-ink, #000); }
.fcv-conf input[type=range]::-moz-range-track { height: 12px; background: var(--surface-2, #ddd); box-shadow: 0 0 0 2px var(--px-ink, #000); }
.fcv-conf input[type=range]::-webkit-slider-thumb { -webkit-appearance: none; width: 20px; height: 32px; margin-top: -10px; border: 0; border-radius: 0; background: var(--accent, #38f); box-shadow: 0 0 0 2px var(--px-ink, #000); }
.fcv-conf input[type=range]::-moz-range-thumb { width: 20px; height: 32px; border: 0; border-radius: 0; background: var(--accent, #38f); box-shadow: 0 0 0 2px var(--px-ink, #000); }
.fcv-conf input[type=range]:focus-visible { outline: 4px dashed var(--accent, #38f); outline-offset: 2px; }
@media (orientation: landscape) and (max-height: 520px) {
  .fcv-conf-seek { order: 0; flex: 1 1 0; }
  .fcv-conf-bar { flex-wrap: nowrap; }
  .fcv-conf-modes { margin-left: 0; }
}
`;

const fmt = (t) => { t = Math.max(0, t || 0); const m = Math.floor(t / 60), s = Math.floor(t % 60); return `${m}:${String(s).padStart(2, '0')}`; };
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

/** Motore <video> (v0.41.4, invariato): ripiego del motore v2. opts: {src: File, out: File, name?, width?, height?, fps?, onClose?}. Ritorna {close(), el}. */
function openCompareVideo({ src, out, name = '', width = 0, height = 0, fps: fps0 = 0, onClose } = {}) {
  const ac = new AbortController(), sig = { signal: ac.signal };
  const urls = [URL.createObjectURL(src), URL.createObjectURL(out)];
  const opener = document.activeElement;
  const style = document.createElement('style'); style.textContent = CSS; document.head.appendChild(style);

  const root = document.createElement('div');
  root.className = 'fcv-conf'; root.setAttribute('role', 'dialog'); root.setAttribute('aria-modal', 'true'); root.setAttribute('aria-label', `Confronta${name ? ': ' + name : ''}`);
  root.innerHTML = `
    <div class="fcv-conf-stage" data-r="stage">
      <div class="fcv-conf-layer" data-r="lc"><div class="fcv-conf-zoom" data-r="zc"></div></div>
      <div class="fcv-conf-layer" data-r="lo"><div class="fcv-conf-zoom" data-r="zo"></div></div>
      <div class="fcv-conf-div" data-r="div" hidden role="slider" aria-label="Divisore tendina" aria-valuemin="0" aria-valuemax="100" tabindex="0"></div>
      <span class="fcv-conf-lab" data-k="o" data-r="labO">Originale</span><span class="fcv-conf-lab" data-k="c" data-r="labC">Compresso</span>
      <div class="fcv-conf-msg" data-r="msg" hidden role="status"></div>
    </div>
    <button type="button" class="px-btn fcv-conf-x" data-r="x" aria-label="Chiudi confronto" title="Chiudi (Esc)">${sprite(X, { scale: 3 })}</button>
    <div class="fcv-conf-bar">
      <button type="button" class="px-btn px-btn--primary fcv-conf-play" data-r="play" aria-label="Riproduci">${sprite(PLAY, { scale: 3 })}</button>
      <div class="fcv-conf-seek"><input type="range" data-r="seek" min="0" max="1000" step="1" value="0" aria-label="Posizione nel video"><span class="fcv-conf-time px-digits" data-r="time">0:00</span><span class="fcv-conf-zl px-digits" data-r="zl" aria-live="off"></span></div>
      <div class="fcv-conf-modes" role="group" aria-label="Modo di confronto">
        <button type="button" class="px-btn" data-r="mAB" data-mode="ab" aria-pressed="true">A/B</button>
        <button type="button" class="px-btn" data-r="mWipe" data-mode="wipe" aria-pressed="false">Tendina</button>
      </div>
    </div>`;
  const R = {}; root.querySelectorAll('[data-r]').forEach((e) => { R[e.dataset.r] = e; });

  const mk = (url, cls, muted) => {
    const v = document.createElement('video');
    v.className = 'fcv-conf-v ' + cls; v.playsInline = true; v.setAttribute('playsinline', ''); v.setAttribute('webkit-playsinline', '');
    v.muted = muted; v.preload = 'auto'; v.disablePictureInPicture = true; v.controls = false; v.src = url; return v;
  };
  const vC = mk(urls[1], 'c', false), vO = mk(urls[0], 'o', true);
  R.zc.appendChild(vC); R.zo.appendChild(vO);
  document.body.appendChild(root);

  // inert sullo sfondo + blocco dello scroll
  const app = document.getElementById('app'); const hadInert = app?.inert;
  if (app) app.inert = true;
  const htmlOv = document.documentElement.style.overflow; document.documentElement.style.overflow = 'hidden';

  let mode = 'ab', hold = false /* A/B: true = si vede l'originale */, wipe = 0.5, playing = false, heavy = (width * height) > HEAVY_PX, closed = false;
  let dur = 0, raf = 0, msgT = 0, zs = 1, tx = 0, ty = 0;
  // Sincronismo (v0.41.1). Il fermo immagine è il riferimento: seek di ENTRAMBI + 'seeked' + rVFC (mediaTime) prima di mostrare.
  // off = tempo originale − tempo compresso per lo stesso fotogramma (primo pts/edit list diversi), misurato sul primo frame.
  let force = false, forceT = 0, touches = 0;
  let ready = false, readyRes = null; const readyP = new Promise((r) => { readyRes = r; });
  let fps = fps0 > 0 ? fps0 : 30, off = 0, aligned = false, want = null, work = null, gen = 0, resume = false, mC = 0, mO = 0;
  const fd = () => 1 / fps;
  const pend = new Set(); // seek in attesa (chiusi subito alla chiusura del popup)
  const shown = new Map(); // ultimo mediaTime presentato (rVFC) per video: è ciò che è a schermo se un seek non cambia fotogramma
  const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());
  const showOrig = () => mode === 'ab' && hold;
  const msg = (t, ms = 2500) => { clearTimeout(msgT); R.msg.textContent = t; R.msg.hidden = !t; if (t && ms) msgT = setTimeout(() => { R.msg.hidden = true; }, ms); };

  const updDur = () => {
    const a = vC.duration, b = vO.duration - off; const ds = [a, b].filter((x) => Number.isFinite(x) && x > 0);
    dur = ds.length ? Math.min(...ds) : 0;
    if (!width && vO.videoWidth) { width = vO.videoWidth; height = vO.videoHeight; heavy = width * height > HEAVY_PX; }
  };
  const uiTime = (t) => { R.time.textContent = `${fmt(t)} / ${fmt(dur)}`; if (dur && document.activeElement !== R.seek) R.seek.value = String(Math.round(clamp(t / dur, 0, 1) * 1000)); };
  const setPlayIcon = () => { R.play.innerHTML = sprite(playing ? PAUSE : PLAY, { scale: 3 }); R.play.setAttribute('aria-label', playing ? 'Pausa' : 'Riproduci'); };
  const mark = () => { const d = root.dataset; d.sync = aligned ? 'ok' : 'busy'; d.mc = mC.toFixed(4); d.mo = mO.toFixed(4); d.off = off.toFixed(4); d.fps = fps.toFixed(3); };

  const apply = () => {
    const w = mode === 'wipe';
    // l'originale si vede solo quando è allineato al compresso (in riproduzione 1080p in tendina: aggancio continuo)
    const oOk = aligned || force || (playing && w && !heavy);
    // v0.41.3: A/B = la stessa tendina (un solo strato con clip-path) con larghezza 0 % / 100 %: nessun ramo diverso
    const k = !oOk ? 0 : w ? wipe : showOrig() ? 1 : 0;
    R.lo.style.opacity = '1'; R.lo.style.clipPath = `inset(0 ${(1 - k) * 100}% 0 0)`; root.dataset.mode = mode; root.dataset.k = String(k);
    R.div.hidden = !w; R.div.style.left = `${wipe * 100}%`; R.div.setAttribute('aria-valuenow', String(Math.round(wipe * 100)));
    const so = showOrig() && k > 0;
    R.labO.hidden = w ? false : !so; R.labC.hidden = w ? false : so;
    R.mAB.setAttribute('aria-pressed', String(!w)); R.mWipe.setAttribute('aria-pressed', String(w));
    vO.muted = !so; vC.muted = so;
  };

  // Seek di un video a t: rVFC richiesto PRIMA del seek (Safari iOS), poi 'seeked' → mediaTime del fotogramma presentato.
  // Se rVFC non arriva (stesso frame già a schermo, o API assente) ripiega su currentTime.
  const seekFrame = (v, t) => new Promise((res) => {
    let mt = NaN, sk = false, done = false, h = 0, t1 = 0, t2 = 0;
    const fin = () => {
      if (done) return; done = true; pend.delete(fin); clearTimeout(t1); clearTimeout(t2); v.removeEventListener('seeked', onS);
      if (h && !Number.isFinite(mt)) { try { v.cancelVideoFrameCallback(h); } catch {} }
      res(Number.isFinite(mt) ? mt : (shown.has(v) ? shown.get(v) : v.currentTime)); // nessun frame nuovo → resta quello mostrato
    };
    // un frame vicino al target (≤ 1.5 frame prima) è quello del seek; uno lontano è un residuo della riproduzione → si aspetta il prossimo
    const near = (x) => x <= tt + 1e-3 && x > tt - fd() * 1.5;
    const req = () => { h = v.requestVideoFrameCallback((_, m) => { h = 0; mt = m.mediaTime; shown.set(v, mt); if (!near(mt)) { mt = NaN; if (!done) req(); return; } if (sk) fin(); }); };
    const onS = () => { sk = true; if (Number.isFinite(mt)) fin(); else t2 = setTimeout(fin, 400); };
    const tt = Math.max(0, t); pend.add(fin);
    if (typeof v.requestVideoFrameCallback === 'function') req();
    v.addEventListener('seeked', onS); t1 = setTimeout(fin, 2500);
    try { v.currentTime = tt; } catch { fin(); }
  });
  const snap = (t) => (Math.floor(Math.max(0, t) * fps + 1e-6) + 0.5) / fps; // centro del fotogramma: niente ambiguità sui bordi

  async function alignTo(t, my, rep = 0) { // seek di entrambi allo stesso fotogramma; correzione fine se differiscono > ½ frame
    const x = snap(Math.min(t, Math.max(0, dur - fd() / 2) || t)) + rep * fd() * 0.2;
    [mC, mO] = await Promise.all([seekFrame(vC, x), seekFrame(vO, x + off)]);
    for (let i = 0; i < 3 && my === gen && want == null && !closed; i++) {
      const d = mC - (mO - off); if (Math.abs(d) <= fd() / 2) return true;
      if (i < 2) mO = await seekFrame(vO, mC + off + fd() * 0.25); // l'originale va sul fotogramma del compresso
      else mC = await seekFrame(vC, mO - off + fd() * 0.25);       // ultimo tentativo: il compresso va sull'originale
    }
    return Math.abs(mC - (mO - off)) <= fd() / 2;
  }
  // Coalescenza: durante lo scorrimento conta solo l'ultimo target; ritorna la promessa del lavoro in corso.
  function requestAlign(t) {
    want = t; aligned = false; mark(); apply();
    if (!ready) return readyP.then(() => work); // prima della misura dell'offset: parte dopo, con l'ultimo target
    if (!work) work = (async () => {
      try {
        let rep = 0;
        while (want != null && !closed) {
          const x = want; want = null; const my = ++gen; const ok = await alignTo(x, my, rep);
          if (closed) return;
          // watchdog: il frame mostrato è lontano (> 0.5 s) dal punto chiesto → seek di entrambi ripetuto (valore diverso: seek vero)
          if (want == null && my === gen && Math.abs(mC - snap(Math.min(x, Math.max(0, dur - fd() / 2) || x))) > 0.5 && rep < 2) { rep++; want = x; root.dataset.wd = String(+(root.dataset.wd || 0) + 1); continue; }
          rep = 0;
          if (want == null && my === gen) { aligned = true; root.dataset.exact = String(ok); uiTime(mC); mark(); apply(); }
        }
      } finally { work = null; if (scrubWant != null && !closed) scrubPump(); }
    })();
    return work;
  }
  const curT = () => (Number.isFinite(lastFrame.c) && playing ? lastFrame.c : vC.currentTime);

  // ---- riproduzione ----
  // lastFrame.c/o: ultimo mediaTime presentato; wc/wo: mediaTime − ora di presentazione (costante se i due vanno insieme)
  const lastFrame = { c: NaN, o: NaN, wc: NaN, wo: NaN, ema: null, n: 0, lastSeek: 0, lead: 0.15, hC: 0, hO: 0 };
  const stopFrameCbs = () => { for (const [v, k] of [[vC, 'hC'], [vO, 'hO']]) { if (lastFrame[k]) { try { v.cancelVideoFrameCallback(lastFrame[k]); } catch {} lastFrame[k] = 0; } } };
  const onFrame = (v, k, key) => {
    if (typeof v.requestVideoFrameCallback !== 'function') return;
    lastFrame[k] = v.requestVideoFrameCallback((t, m) => {
      lastFrame[k] = 0; if (closed || !playing) return;
      const prev = lastFrame[key]; lastFrame[key] = m.mediaTime; shown.set(v, m.mediaTime);
      lastFrame['w' + key] = (key === 'o' ? m.mediaTime - off : m.mediaTime) - (m.expectedDisplayTime || t) / 1000;
      if (key === 'c' && Number.isFinite(prev)) { const dt = m.mediaTime - prev; if (dt > 0.004 && dt < 0.1 && dt < fd() - 0.0005) { fps = 1 / dt; mark(); } } // stima fps (passo minimo)
      if (key === 'c' && !heavy) drift();
      onFrame(v, k, key);
    });
  };
  // 1080p: entrambi in riproduzione. Deriva media (EMA) dell'originale rispetto al compresso:
  // > 1 frame → seek sull'originale (anticipato della latenza misurata del seek); ¼–1 frame → playbackRate leggermente diverso.
  function drift() {
    const L = lastFrame; if (!Number.isFinite(L.wc) || !Number.isFinite(L.wo) || vO.seeking || now() - L.lastSeek < 250) return;
    const d = L.wo - L.wc; L.ema = L.ema == null ? d : L.ema * 0.8 + d * 0.2; if (++L.n < 6) return;
    const f = fd(), e = L.ema;
    if (Math.abs(e) > f) {
      L.ema = null; L.n = 0; L.wo = NaN; L.lastSeek = now(); vO.playbackRate = 1; const t0 = now();
      vO.addEventListener('seeked', () => { if (!closed) L.lead = clamp((now() - t0) / 1000 + f, 0.02, 0.6); }, { once: true, signal: ac.signal });
      try { vO.currentTime = vC.currentTime + off + L.lead; } catch {}
    } else vO.playbackRate = Math.abs(e) > f / 4 ? clamp(1 - e * 2, 0.9, 1.1) : 1;
  }
  const pauseAll = () => { playing = false; vC.pause(); vO.pause(); vO.playbackRate = 1; stopFrameCbs(); cancelAnimationFrame(raf); raf = 0; setPlayIcon(); };
  // pausa: il fotogramma del compresso diventa il fermo immagine di riferimento, entrambi allineati lì
  const pauseAlign = () => { const t = curT(); pauseAll(); return requestAlign(t); };
  const loop = () => {
    raf = 0; if (closed || !playing) return;
    uiTime(vC.currentTime);
    if (vC.ended || (dur && vC.currentTime >= dur - 0.02)) { pauseAlign(); return; }
    raf = requestAnimationFrame(loop);
  };
  async function play() {
    if (closed) return; updDur();
    if (heavy && mode === 'wipe') { mode = 'ab'; hold = false; apply(); msg('Sorgente 4K: in riproduzione un video solo (A/B)'); }
    const t0 = vC.currentTime, t = (dur && t0 >= dur - 0.05) ? 0 : t0;
    if (work && t === t0) await work; else if (!aligned || t !== t0) await requestAlign(t);
    if (closed || playing) return;
    if (hold && mode === 'ab') { hold = false; clearTimeout(forceT); force = false; apply(); } // si riproduce il compresso
    playing = true; resume = false; lastFrame.c = lastFrame.o = lastFrame.wc = lastFrame.wo = NaN; lastFrame.ema = null; lastFrame.n = 0; setPlayIcon();
    try {
      onFrame(vC, 'hC', 'c');
      if (heavy) { vO.pause(); await vC.play(); } // 4K: gira solo il compresso, l'originale si riallinea alla pausa
      else { onFrame(vO, 'hO', 'o'); await Promise.all([vC.play(), vO.play()]); }
    } catch (e) { pauseAll(); msg('Riproduzione non riuscita: ' + (e?.message || e)); return; }
    aligned = false; mark(); apply();
    if (!raf) raf = requestAnimationFrame(loop);
  }
  // A/B (tocco = alterna): in pausa lo scambio è solo il clip (entrambi già allineati); in riproduzione → pausa, allineamento,
  // originale; al ritorno al compresso si riprende.
  const setHold = (on) => {
    if (hold === on) return; hold = on;
    clearTimeout(forceT); force = false;
    if (on && mode === 'ab') forceT = setTimeout(() => { if (hold && !closed) { force = true; apply(); } }, 300); // rVFC che non arriva: si mostra comunque
    if (on && mode === 'ab' && playing) { resume = true; pauseAlign(); }
    apply();
    if (!on && resume) { resume = false; play(); }
  };
  R.play.addEventListener('click', () => { resume = false; if (playing) pauseAlign(); else play(); }, sig);
  // Scorrimento: durante il trascinamento UN solo seek alla volta, solo sul video in primo piano (fastSeek se c'è),
  // conta solo l'ultima posizione. Il lucchetto si libera a 'seeked' o dopo 300 ms (Safari iOS: 'seeked' può non arrivare).
  // Fine del trascinamento: debounce 250 ms sull'ultimo 'input' o change/pointerup/touchend/pointercancel → lucchetto azzerato,
  // seek preciso e allineamento di entrambi (sempre, anche se gli eventi di rilascio si perdono).
  let scrubBusy = false, scrubWant = null, scrubT = 0, scrubTok = 0, endT = 0;
  const fg = () => (showOrig() ? vO : vC);
  const scrubPump = () => {
    if (closed || scrubWant == null || scrubBusy || work) return; // durante un allineamento: lo riprende la fine del trascinamento
    const v = fg(), x = scrubWant + (v === vO ? off : 0), tok = ++scrubTok; scrubWant = null; scrubBusy = true;
    let tm = 0; const done = () => { v.removeEventListener('seeked', done); clearTimeout(tm); if (tok !== scrubTok) return; scrubBusy = false; if (!closed) scrubPump(); };
    v.addEventListener('seeked', done, sig); tm = setTimeout(done, 300);
    try { if (typeof v.fastSeek === 'function') v.fastSeek(x); else v.currentTime = x; } catch { done(); }
  };
  const scrubEnd = () => {
    clearTimeout(endT); endT = 0; if (closed || scrubWant == null && !scrubBusy && aligned) return;
    scrubTok++; scrubBusy = false; scrubWant = null; requestAlign(scrubT); // lucchetto sempre azzerato
  };
  const scrubEndSoon = (ms) => { clearTimeout(endT); endT = setTimeout(scrubEnd, ms); };
  R.seek.addEventListener('input', () => {
    updDur(); if (!dur) return; if (playing) pauseAll(); resume = false;
    const t = (+R.seek.value / 1000) * dur; uiTime(t); scrubT = t;
    if (!ready) { requestAlign(t); return; }
    aligned = false; mark(); apply(); scrubWant = t; scrubPump(); scrubEndSoon(250);
  }, sig);
  for (const ev of ['change', 'pointerup', 'pointercancel', 'touchend', 'touchcancel', 'keyup']) R.seek.addEventListener(ev, () => scrubEndSoon(30), sig);
  const HINT = 'Tocca il video: Originale ↔ Compresso';
  const setMode = (m) => { if (mode === m) return; mode = m; hold = false; if (m === 'ab') msg(HINT, 2000); if (heavy && playing && m === 'wipe') { pauseAlign(); msg('Tendina: fermo immagine (sorgente 4K)'); } apply(); };
  R.mAB.addEventListener('click', () => setMode('ab'), sig);
  R.mWipe.addEventListener('click', () => setMode('wipe'), sig);

  // ---- zoom / pan (stesso transform sui due strati) ----
  const setT = (s, x, y) => {
    const W = R.stage.clientWidth, H = R.stage.clientHeight; zs = clamp(s, 1, 4);
    const mx = (zs - 1) * W / 2, my = (zs - 1) * H / 2; tx = clamp(x, -mx, mx); ty = clamp(y, -my, my); if (zs === 1) { tx = 0; ty = 0; }
    const tr = zs === 1 ? '' : `translate(${tx}px, ${ty}px) scale(${zs})`; R.zc.style.transform = tr; R.zo.style.transform = tr;
    R.zl.textContent = zs > 1.01 ? `×${zs.toFixed(1)}` : '';
  };
  const rel = (e) => { const r = R.stage.getBoundingClientRect(); return { x: e.clientX - r.left - r.width / 2, y: e.clientY - r.top - r.height / 2 }; };
  const zoomAt = (p, s2) => { const s = clamp(s2, 1, 4), k = s / zs; setT(s, p.x - (p.x - tx) * k, p.y - (p.y - ty) * k); };
  const ptrs = new Map(); let g = null, pinch = null, lastTog = 0, tch = null;
  const tap = () => { const t = now(); if (t - lastTog < 400 || mode !== 'ab') return; lastTog = t; setHold(!hold); }; // pointerup e touchend: uno solo vale
  R.stage.addEventListener('pointerdown', (e) => {
    if (e.target === R.div || R.div.contains(e.target)) return;
    try { R.stage.setPointerCapture(e.pointerId); } catch {}
    ptrs.set(e.pointerId, rel(e));
    if (ptrs.size === 1) { g = { x: e.clientX, y: e.clientY, moved: false, tx, ty, p: rel(e), t: now() }; }
    else if (ptrs.size === 2) { const [a, b] = [...ptrs.values()]; pinch = { d: Math.hypot(a.x - b.x, a.y - b.y) || 1, s: zs, m: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }, tx, ty }; g && (g.moved = true); }
    e.preventDefault();
  }, sig);
  R.stage.addEventListener('pointermove', (e) => {
    if (!ptrs.has(e.pointerId)) return; ptrs.set(e.pointerId, rel(e));
    if (ptrs.size >= 2 && pinch) {
      const [a, b] = [...ptrs.values()], d = Math.hypot(a.x - b.x, a.y - b.y) || 1, m = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
      const s = clamp(pinch.s * d / pinch.d, 1, 4), k = s / pinch.s;
      setT(s, m.x - (pinch.m.x - pinch.tx) * k, m.y - (pinch.m.y - pinch.ty) * k);
    } else if (g) {
      if (!g.moved && Math.hypot(e.clientX - g.x, e.clientY - g.y) > 10) { g.moved = true; g.x = e.clientX; g.y = e.clientY; g.tx = tx; g.ty = ty; }
      if (g.moved && zs > 1) setT(zs, g.tx + (e.clientX - g.x), g.ty + (e.clientY - g.y));
    }
  }, sig);
  const up = (e) => {
    if (!ptrs.has(e.pointerId)) return;
    const wasSingle = ptrs.size === 1; ptrs.delete(e.pointerId);
    try { R.stage.releasePointerCapture(e.pointerId); } catch {}
    if (ptrs.size < 2) pinch = null;
    if (ptrs.size === 1 && g) { const [p] = [...ptrs.values()]; const r = R.stage.getBoundingClientRect(); g = { x: p.x + r.left + r.width / 2, y: p.y + r.top + r.height / 2, moved: true, tx, ty }; }
    if (wasSingle) {
      if (g && !g.moved && e.type === 'pointerup' && now() - g.t < 600) tap(); // tocco: Originale ↔ Compresso
      g = null;
    }
  };
  R.stage.addEventListener('pointerup', up, sig); R.stage.addEventListener('pointercancel', up, sig);
  R.stage.addEventListener('contextmenu', (e) => e.preventDefault(), sig);
  // touchstart non passivo con preventDefault: niente menu/lente/selezione della pressione lunga (i pointer event restano)
  R.stage.addEventListener('touchstart', (e) => {
    touches = e.touches.length; const t0 = e.touches[0];
    tch = touches === 1 && t0 ? { x: t0.clientX, y: t0.clientY, t: now(), ok: true } : (tch && (tch.ok = false), tch);
    if (e.target !== R.div && !R.div.contains(e.target)) e.preventDefault();
  }, { passive: false, signal: ac.signal });
  R.stage.addEventListener('touchmove', (e) => { const t0 = e.touches[0]; if (tch && t0 && Math.hypot(t0.clientX - tch.x, t0.clientY - tch.y) > 10) tch.ok = false; }, sig);
  const tEnd = (e) => { // ripiego del tocco se i pointer event non arrivano (Safari iOS)
    touches = e.touches.length;
    if (e.type === 'touchend' && !touches && tch?.ok && now() - tch.t < 600 && !(e.target === R.div || R.div.contains(e.target))) tap();
    if (!touches) { tch = null; if (!ptrs.size) { g = null; pinch = null; } }
  };
  R.stage.addEventListener('touchend', tEnd, sig); R.stage.addEventListener('touchcancel', tEnd, sig);
  R.stage.addEventListener('selectstart', (e) => e.preventDefault(), sig);
  R.stage.addEventListener('wheel', (e) => { e.preventDefault(); zoomAt(rel(e), zs * (e.deltaY < 0 ? 1.15 : 1 / 1.15)); }, { passive: false, signal: ac.signal });

  // ---- divisore tendina ----
  const movDiv = (e) => { const r = R.stage.getBoundingClientRect(); wipe = clamp((e.clientX - r.left) / r.width, 0, 1); apply(); };
  R.div.addEventListener('pointerdown', (e) => { try { R.div.setPointerCapture(e.pointerId); } catch {} R.div.dataset.drag = '1'; movDiv(e); e.preventDefault(); e.stopPropagation(); }, sig);
  R.div.addEventListener('pointermove', (e) => { if (R.div.dataset.drag) movDiv(e); }, sig);
  const dEnd = (e) => { delete R.div.dataset.drag; try { R.div.releasePointerCapture(e.pointerId); } catch {} };
  R.div.addEventListener('pointerup', dEnd, sig); R.div.addEventListener('pointercancel', dEnd, sig);
  R.div.addEventListener('keydown', (e) => { if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') { wipe = clamp(wipe + (e.key === 'ArrowLeft' ? -0.05 : 0.05), 0, 1); apply(); e.preventDefault(); } }, sig);

  // ---- chiusura ----
  function close() {
    if (closed) return; closed = true;
    gen++; want = null; scrubWant = null; scrubTok++; clearTimeout(endT); clearTimeout(forceT); stopFrameCbs(); cancelAnimationFrame(raf); clearTimeout(msgT); ac.abort();
    [...pend].forEach((f) => f());
    for (const v of [vC, vO]) { try { v.pause(); } catch {} v.removeAttribute('src'); try { v.load(); } catch {} v.remove(); }
    urls.forEach((u) => { try { URL.revokeObjectURL(u); } catch {} });
    root.remove(); style.remove();
    if (app) app.inert = !!hadInert; document.documentElement.style.overflow = htmlOv;
    try { opener?.focus?.({ preventScroll: true }); } catch {}
    try { onClose?.(); } catch {}
  }
  R.x.addEventListener('click', close, sig);
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); }
    else if (e.key === ' ' && document.activeElement?.tagName !== 'BUTTON') { e.preventDefault(); R.play.click(); }
  }, { capture: true, signal: ac.signal });

  // primo allineamento: misura dell'offset sul primo fotogramma di entrambi (stesso contenuto, pts iniziali forse diversi)
  // Safari iOS non precarica i dati (loadeddata può non arrivare mai senza seek/play): si parte da loadedmetadata
  let nMeta = 0, started = false;
  const start = () => { if (started || closed) return; started = true; first(); };
  const first = async () => {
    aligned = false; mark();
    const x = 0.5 / fps; const [c0, o0] = await Promise.all([seekFrame(vC, x), seekFrame(vO, x)]);
    if (closed) return;
    const d = o0 - c0; off = Math.abs(d) > fd() / 2 && Math.abs(d) < 1 ? d : 0; updDur();
    ready = true; requestAlign(want ?? 0); readyRes();
  };
  for (const v of [vC, vO]) {
    v.addEventListener('loadedmetadata', () => { if (++nMeta === 2) start(); }, { once: true, signal: ac.signal });
    v.addEventListener('loadedmetadata', () => { updDur(); uiTime(vC.currentTime); }, sig);
    v.addEventListener('error', () => msg(`Video non leggibile (${v === vC ? 'compresso' : 'originale'})`, 0), sig);
  }
  vC.addEventListener('ended', () => { if (playing) pauseAlign(); }, sig);
  apply(); setPlayIcon(); setT(1, 0, 0); uiTime(0); R.x.focus({ preventScroll: true }); msg(HINT, 2000);
  // il compresso mostra il primo fotogramma; per l'originale basta il caricamento (preload) → fermo immagine pronto per entrambi
  return { close, el: root };
}

/**
 * Apre il popup. opts: {src: File, out: File, MB (modulo Mediabunny), name?, width?, height?, fps?, onClose?, onInfo?(testo)}.
 * Motore v2 (WebGPU + VideoDecoder, orologio unico) se disponibile, altrimenti il motore <video> v0.41.4. Ritorna {close(), el}.
 */
export function openCompare(opts = {}) {
  const qs = new URLSearchParams(globalThis.location?.search || ''), info = (t) => { try { opts.onInfo?.(t); } catch {} };
  const why = qs.get('cmp') === 'video' ? 'forzato da ?cmp=video' : !opts.MB ? 'demuxer assente' : !globalThis.navigator?.gpu ? 'WebGPU assente' : typeof VideoDecoder !== 'function' ? 'VideoDecoder assente' : '';
  if (why) { info(`motore <video> (${why})`); return openCompareVideo(opts); }
  let cur = null, closed = false;
  cur = openCompareGpu({ ...opts, debug: qs.get('cmpdebug') === '1', yuvFix: qs.get('cmpyuv') === 'label', onInfo: info, onFail: (e) => {
    info(`motore v2 non disponibile (${e?.name || 'Error'}: ${e?.message || e}) → motore <video>`);
    if (!closed) cur = openCompareVideo(opts);
  } });
  return { close: () => { closed = true; cur?.close(); }, get el() { return cur?.el; } };
}

// ---------- motore v2: un canvas WebGPU, un orologio (stesso DOM/gesti del motore <video>) ----------
function openCompareGpu({ src, out, MB, name = '', fps = 0, onClose, onInfo = () => {}, onFail = () => {}, debug = false, yuvFix = false } = {}) {
  const ac = new AbortController(), sig = { signal: ac.signal };
  const opener = document.activeElement;
  const style = document.createElement('style'); style.textContent = CSS; document.head.appendChild(style);
  const root = document.createElement('div');
  root.className = 'fcv-conf'; root.setAttribute('role', 'dialog'); root.setAttribute('aria-modal', 'true'); root.setAttribute('aria-label', `Confronta${name ? ': ' + name : ''}`);
  root.dataset.engine = 'gpu'; root.dataset.sync = 'busy';
  root.innerHTML = `
    <div class="fcv-conf-stage" data-r="stage">
      <canvas class="fcv-conf-cv" data-r="cv"></canvas>
      <div class="fcv-conf-div" data-r="div" hidden role="slider" aria-label="Divisore tendina" aria-valuemin="0" aria-valuemax="100" tabindex="0"></div>
      <span class="fcv-conf-lab" data-k="o" data-r="labO">Originale</span><span class="fcv-conf-lab" data-k="c" data-r="labC">Compresso</span>
      <div class="fcv-conf-msg" data-r="msg" hidden role="status"></div>
    </div>
    <button type="button" class="px-btn fcv-conf-x" data-r="x" aria-label="Chiudi confronto" title="Chiudi (Esc)">${sprite(X, { scale: 3 })}</button>
    <div class="fcv-conf-bar">
      <button type="button" class="px-btn px-btn--primary fcv-conf-play" data-r="play" aria-label="Riproduci">${sprite(PLAY, { scale: 3 })}</button>
      <div class="fcv-conf-seek"><input type="range" data-r="seek" min="0" max="1000" step="1" value="0" aria-label="Posizione nel video"><span class="fcv-conf-time px-digits" data-r="time">0:00</span><span class="fcv-conf-zl px-digits" data-r="zl" aria-live="off"></span></div>
      <div class="fcv-conf-modes" role="group" aria-label="Modo di confronto">
        <button type="button" class="px-btn" data-r="mAB" data-mode="ab" aria-pressed="true">A/B</button>
        <button type="button" class="px-btn" data-r="mWipe" data-mode="wipe" aria-pressed="false">Tendina</button>
      </div>
    </div>`;
  const R = {}; root.querySelectorAll('[data-r]').forEach((e) => { R[e.dataset.r] = e; });
  document.body.appendChild(root);
  const app = document.getElementById('app'); const hadInert = app?.inert;
  if (app) app.inert = true;
  const htmlOv = document.documentElement.style.overflow; document.documentElement.style.overflow = 'hidden';

  let ended = false, mode = 'ab', hold = false, wipe = 0.5, closed = false, eng = null, dur = 0, msgT = 0, zs = 1, tx = 0, ty = 0, lastT = 0;
  const now = () => performance.now();
  const showOrig = () => mode === 'ab' && hold;
  const msg = (t, ms = 2500) => { clearTimeout(msgT); R.msg.textContent = t; R.msg.hidden = !t; if (t && ms) msgT = setTimeout(() => { R.msg.hidden = true; }, ms); };
  const uiTime = (t) => { lastT = t; R.time.textContent = `${fmt(t)} / ${fmt(dur)}`; if (dur && document.activeElement !== R.seek) R.seek.value = String(Math.round(clamp(t / dur, 0, 1) * 1000)); };
  const playing = () => !!eng?.playing;
  const setPlayIcon = () => { R.play.innerHTML = sprite(playing() ? PAUSE : PLAY, { scale: 3 }); R.play.setAttribute('aria-label', playing() ? 'Pausa' : 'Riproduci'); };
  // A/B = tendina con larghezza 0 % / 100 % (come v0.41.3): un solo uniform split nello shader
  const apply = () => {
    const w = mode === 'wipe', k = w ? wipe : showOrig() ? 1 : 0;
    eng?.setSplit(k); root.dataset.mode = mode; root.dataset.k = String(k);
    R.div.hidden = !w; R.div.style.left = `${wipe * 100}%`; R.div.setAttribute('aria-valuenow', String(Math.round(wipe * 100)));
    const so = showOrig();
    R.labO.hidden = w ? false : !so; R.labC.hidden = w ? false : so;
    R.mAB.setAttribute('aria-pressed', String(!w)); R.mWipe.setAttribute('aria-pressed', String(w));
  };
  const play = async () => { if (!eng || closed) return; if (ended) { ended = false; await eng.seek(0); } await eng.play(); setPlayIcon(); };
  const pause = () => { eng?.pause(); setPlayIcon(); };
  const setHold = (on) => { if (hold === on) return; hold = on; apply(); }; // aggancio per costruzione: in riproduzione basta cambiare lato
  R.play.addEventListener('click', () => { if (playing()) pause(); else play(); }, sig);
  // Scorrimento: ogni posizione va al motore; un seek per sorgente alla volta, vince l'ultima (cmpsched createSeeker).
  R.seek.addEventListener('input', () => {
    if (!eng || !dur) return; if (playing()) pause();
    const t = (+R.seek.value / 1000) * dur; uiTime(t); ended = false; root.dataset.sync = 'busy';
    eng.seek(t).then(() => { if (!closed && !eng.playing) root.dataset.sync = 'ok'; });
  }, sig);
  const HINT = 'Tocca il video: Originale ↔ Compresso · senza audio';
  const setMode = (m) => { if (mode === m) return; mode = m; hold = false; if (m === 'ab') msg(HINT, 2000); apply(); };
  R.mAB.addEventListener('click', () => setMode('ab'), sig);
  R.mWipe.addEventListener('click', () => setMode('wipe'), sig);

  // ---- zoom / pan (nello shader: stesso transform per i due lati) ----
  const setT = (s, x, y) => {
    const W = R.stage.clientWidth, H = R.stage.clientHeight; zs = clamp(s, 1, 4);
    const mx = (zs - 1) * W / 2, my = (zs - 1) * H / 2; tx = clamp(x, -mx, mx); ty = clamp(y, -my, my); if (zs === 1) { tx = 0; ty = 0; }
    eng?.setZoom(zs, tx, ty);
    R.zl.textContent = zs > 1.01 ? `×${zs.toFixed(1)}` : '';
  };
  const rel = (e) => { const r = R.stage.getBoundingClientRect(); return { x: e.clientX - r.left - r.width / 2, y: e.clientY - r.top - r.height / 2 }; };
  const zoomAt = (p, s2) => { const s = clamp(s2, 1, 4), k = s / zs; setT(s, p.x - (p.x - tx) * k, p.y - (p.y - ty) * k); };
  const ptrs = new Map(); let g = null, pinch = null, lastTog = 0, tch = null;
  const tap = () => { const t = now(); if (t - lastTog < 400 || mode !== 'ab') return; lastTog = t; setHold(!hold); };
  R.stage.addEventListener('pointerdown', (e) => {
    if (e.target === R.div || R.div.contains(e.target)) return;
    try { R.stage.setPointerCapture(e.pointerId); } catch {}
    ptrs.set(e.pointerId, rel(e));
    if (ptrs.size === 1) { g = { x: e.clientX, y: e.clientY, moved: false, tx, ty, p: rel(e), t: now() }; }
    else if (ptrs.size === 2) { const [a, b] = [...ptrs.values()]; pinch = { d: Math.hypot(a.x - b.x, a.y - b.y) || 1, s: zs, m: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }, tx, ty }; g && (g.moved = true); }
    e.preventDefault();
  }, sig);
  R.stage.addEventListener('pointermove', (e) => {
    if (!ptrs.has(e.pointerId)) return; ptrs.set(e.pointerId, rel(e));
    if (ptrs.size >= 2 && pinch) {
      const [a, b] = [...ptrs.values()], d = Math.hypot(a.x - b.x, a.y - b.y) || 1, m = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
      const s = clamp(pinch.s * d / pinch.d, 1, 4), k = s / pinch.s;
      setT(s, m.x - (pinch.m.x - pinch.tx) * k, m.y - (pinch.m.y - pinch.ty) * k);
    } else if (g) {
      if (!g.moved && Math.hypot(e.clientX - g.x, e.clientY - g.y) > 10) { g.moved = true; g.x = e.clientX; g.y = e.clientY; g.tx = tx; g.ty = ty; }
      if (g.moved && zs > 1) setT(zs, g.tx + (e.clientX - g.x), g.ty + (e.clientY - g.y));
    }
  }, sig);
  const up = (e) => {
    if (!ptrs.has(e.pointerId)) return;
    const wasSingle = ptrs.size === 1; ptrs.delete(e.pointerId);
    try { R.stage.releasePointerCapture(e.pointerId); } catch {}
    if (ptrs.size < 2) pinch = null;
    if (ptrs.size === 1 && g) { const [p] = [...ptrs.values()]; const r = R.stage.getBoundingClientRect(); g = { x: p.x + r.left + r.width / 2, y: p.y + r.top + r.height / 2, moved: true, tx, ty }; }
    if (wasSingle) {
      if (g && !g.moved && e.type === 'pointerup' && now() - g.t < 600) tap();
      g = null;
    }
  };
  R.stage.addEventListener('pointerup', up, sig); R.stage.addEventListener('pointercancel', up, sig);
  R.stage.addEventListener('contextmenu', (e) => e.preventDefault(), sig);
  R.stage.addEventListener('touchstart', (e) => {
    const n = e.touches.length, t0 = e.touches[0];
    tch = n === 1 && t0 ? { x: t0.clientX, y: t0.clientY, t: now(), ok: true } : (tch && (tch.ok = false), tch);
    if (e.target !== R.div && !R.div.contains(e.target)) e.preventDefault();
  }, { passive: false, signal: ac.signal });
  R.stage.addEventListener('touchmove', (e) => { const t0 = e.touches[0]; if (tch && t0 && Math.hypot(t0.clientX - tch.x, t0.clientY - tch.y) > 10) tch.ok = false; }, sig);
  const tEnd = (e) => {
    const n = e.touches.length;
    if (e.type === 'touchend' && !n && tch?.ok && now() - tch.t < 600 && !(e.target === R.div || R.div.contains(e.target))) tap();
    if (!n) { tch = null; if (!ptrs.size) { g = null; pinch = null; } }
  };
  R.stage.addEventListener('touchend', tEnd, sig); R.stage.addEventListener('touchcancel', tEnd, sig);
  R.stage.addEventListener('selectstart', (e) => e.preventDefault(), sig);
  R.stage.addEventListener('wheel', (e) => { e.preventDefault(); zoomAt(rel(e), zs * (e.deltaY < 0 ? 1.15 : 1 / 1.15)); }, { passive: false, signal: ac.signal });

  // ---- divisore tendina ----
  const movDiv = (e) => { const r = R.stage.getBoundingClientRect(); wipe = clamp((e.clientX - r.left) / r.width, 0, 1); apply(); };
  R.div.addEventListener('pointerdown', (e) => { try { R.div.setPointerCapture(e.pointerId); } catch {} R.div.dataset.drag = '1'; movDiv(e); e.preventDefault(); e.stopPropagation(); }, sig);
  R.div.addEventListener('pointermove', (e) => { if (R.div.dataset.drag) movDiv(e); }, sig);
  const dEnd = (e) => { delete R.div.dataset.drag; try { R.div.releasePointerCapture(e.pointerId); } catch {} };
  R.div.addEventListener('pointerup', dEnd, sig); R.div.addEventListener('pointercancel', dEnd, sig);
  R.div.addEventListener('keydown', (e) => { if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') { wipe = clamp(wipe + (e.key === 'ArrowLeft' ? -0.05 : 0.05), 0, 1); apply(); e.preventDefault(); } }, sig);

  // ---- chiusura ----
  const ro = new ResizeObserver(() => { if (!closed) eng?.resize(); });
  const teardown = () => {
    ac.abort(); ro.disconnect(); clearTimeout(msgT);
    root.remove(); style.remove();
    if (app) app.inert = !!hadInert; document.documentElement.style.overflow = htmlOv;
  };
  function close() {
    if (closed) return; closed = true;
    const e = eng; eng = null;
    teardown();
    const done = e ? e.close() : Promise.resolve(null);
    done.then((s) => { if (debug && s) globalThis.__cmp = { ...(globalThis.__cmp || {}), closed: s }; }, () => {});
    try { opener?.focus?.({ preventScroll: true }); } catch {}
    try { onClose?.(); } catch {}
  }
  R.x.addEventListener('click', close, sig);
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); }
    else if (e.key === ' ' && document.activeElement?.tagName !== 'BUTTON') { e.preventDefault(); R.play.click(); }
  }, { capture: true, signal: ac.signal });

  apply(); setPlayIcon(); uiTime(0); R.x.focus({ preventScroll: true }); msg(HINT, 2000);
  // test (?cmpdebug=1): per ogni paio disegnato i pts dei due lati; per ogni riga letta dal canvas il codice a barre dei due lati
  const dbg = debug ? (globalThis.__cmp = { pairs: [], rows: [], engine: null }) : null;
  const dbgHooks = dbg ? { offscreen: new URLSearchParams(location.search).get('cmpoff') === '1', pair: (c, o) => { dbg.pairs.push([c, o, playing() ? 1 : 0]); if (dbg.pairs.length > 5000) dbg.pairs.splice(0, 1000); }, row: (px, rd) => { dbg.rows.push({ px, ...rd, t: performance.now() }); if (dbg.rows.length > 300) dbg.rows.splice(0, 100); } } : null;
  openCompareEngine({ MB, src, out, canvas: R.cv, fps, debug: dbgHooks, yuvFix, log: (t) => onInfo(t),
    onTime: (t) => { if (!closed) uiTime(t); }, onEnded: () => { if (!closed) { ended = true; setPlayIcon(); } } })
    .then((e) => {
      if (closed) { e.close(); return; }
      eng = e; dur = e.duration; if (dbg) dbg.engine = e;
      ro.observe(R.stage); e.resize(); apply(); setT(zs, tx, ty); uiTime(e.time); root.dataset.sync = 'ok';
    }, (err) => {
      if (closed) return; closed = true; teardown(); // il ripiego apre il suo popup; onClose resta a lui
      onFail(err);
    });
  return { close, el: root };
}
