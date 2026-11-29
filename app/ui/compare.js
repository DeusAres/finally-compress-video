// «Confronta» (v0.40.5): popup a tutto schermo originale ↔ compresso per una voce della coda.
// Due <video> NATIVI (nessun canvas: l'HDR resta HDR): originale = File sorgente, compresso = File del risultato (OPFS).
// Modi: «A/B» (tenendo premuto si vede l'originale) e «Tendina» (divisore trascinabile, originale a sinistra).
// Zoom 1×–4× sincronizzato (due dita / doppio tocco / rotella) con lo stesso transform sui due video.
// Risorse: alla chiusura pause + removeAttribute('src') + load(), revoke degli URL, elementi e listener rimossi (AbortController).
// Con sorgente > 1.5 × 1080p in riproduzione gira UN solo video (l'altro è in pausa, allineato con un seek a ogni cambio).
import { sprite } from './sprite.js?v=0.40.5';

const HEAVY_PX = 1.5 * 1920 * 1080;
const PLAY = ['cc....', 'ccc...', 'cccc..', 'ccccc.', 'cccccc', 'ccccc.', 'cccc..', 'ccc...', 'cc....'];
const PAUSE = ['ccc.ccc', 'ccc.ccc', 'ccc.ccc', 'ccc.ccc', 'ccc.ccc', 'ccc.ccc', 'ccc.ccc', 'ccc.ccc'];
const X = ['cc...cc', '.cc.cc.', '..ccc..', '...c...', '..ccc..', '.cc.cc.', 'cc...cc'];

const CSS = `
.fcv-conf { position: fixed; inset: 0; z-index: 2000; display: flex; flex-direction: column; background: var(--px-ink, #111); color: var(--text, #fff); font: 400 var(--fs-md, 20px)/1.2 var(--font-body, sans-serif); overscroll-behavior: contain; -webkit-user-select: none; user-select: none; -webkit-touch-callout: none; }
.fcv-conf-stage { position: relative; flex: 1 1 0; min-height: 0; overflow: hidden; touch-action: none; background: #000; cursor: grab; }
.fcv-conf-layer, .fcv-conf-zoom { position: absolute; inset: 0; }
.fcv-conf-zoom { transform-origin: 50% 50%; will-change: transform; }
.fcv-conf-v { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: contain; background: #000; pointer-events: none; }
.fcv-conf-lab { position: absolute; top: max(8px, env(safe-area-inset-top)); z-index: 3; padding: 4px 10px; font: 700 var(--fs-md, 20px)/1.1 var(--font-body, sans-serif); background: var(--surface, #fffaf0); color: var(--text, #111); box-shadow: var(--px-ring, 0 0 0 2px #000); pointer-events: none; }
.fcv-conf-lab[data-k="o"] { left: max(8px, env(safe-area-inset-left)); }
.fcv-conf-lab[data-k="c"] { right: calc(max(8px, env(safe-area-inset-right)) + 56px); background: var(--accent, #38f); color: var(--accent-text, #fff); }
.fcv-conf-lab[hidden] { display: none; }
.fcv-conf-div { position: absolute; top: 0; bottom: 0; z-index: 2; width: 44px; margin-left: -22px; touch-action: none; cursor: ew-resize; }
.fcv-conf-div[hidden] { display: none; }
.fcv-conf-div::before { content: ""; position: absolute; left: 50%; top: 0; bottom: 0; width: 4px; margin-left: -2px; background: var(--px-white, #fff); box-shadow: 0 0 0 2px var(--px-ink, #000); }
.fcv-conf-div::after { content: "◀ ▶"; position: absolute; left: 50%; top: 50%; transform: translate(-50%, -50%); padding: 10px 4px; font-size: 14px; letter-spacing: -1px; white-space: nowrap; background: var(--px-white, #fff); color: var(--px-ink, #000); box-shadow: 0 0 0 2px var(--px-ink, #000); }
.fcv-conf-x { position: absolute; z-index: 5; top: max(8px, env(safe-area-inset-top)); right: max(8px, env(safe-area-inset-right)); width: 48px; height: 48px; min-width: 48px; padding: 0; margin: 0; }
.fcv-conf-msg { position: absolute; z-index: 4; left: 50%; top: 50%; transform: translate(-50%, -50%); max-width: 80%; padding: 8px 12px; text-align: center; background: var(--surface, #fffaf0); color: var(--text, #111); box-shadow: var(--px-ring, 0 0 0 2px #000); pointer-events: none; }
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

/** Apre il popup. opts: {src: File, out: File, name?, width?, height?, onClose?}. Ritorna {close(), el}. */
export function openCompare({ src, out, name = '', width = 0, height = 0, onClose } = {}) {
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

  let mode = 'ab', hold = false, wipe = 0.5, playing = false, heavy = (width * height) > HEAVY_PX, closed = false;
  let dur = 0, raf = 0, seeking = false, want = null, msgT = 0, zs = 1, tx = 0, ty = 0;
  const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());
  const showOrig = () => mode === 'ab' && hold;
  const vis = () => (showOrig() ? vO : vC), other = () => (showOrig() ? vC : vO);
  const msg = (t, ms = 2500) => { clearTimeout(msgT); R.msg.textContent = t; R.msg.hidden = !t; if (t && ms) msgT = setTimeout(() => { R.msg.hidden = true; }, ms); };

  const updDur = () => {
    const a = vC.duration, b = vO.duration; const ds = [a, b].filter((x) => Number.isFinite(x) && x > 0);
    dur = ds.length ? Math.min(...ds) : 0;
    if (!width && vO.videoWidth) { width = vO.videoWidth; height = vO.videoHeight; heavy = width * height > HEAVY_PX; }
  };
  const uiTime = (t) => { R.time.textContent = `${fmt(t)} / ${fmt(dur)}`; if (dur && document.activeElement !== R.seek) R.seek.value = String(Math.round(clamp(t / dur, 0, 1) * 1000)); };
  const setPlayIcon = () => { R.play.innerHTML = sprite(playing ? PAUSE : PLAY, { scale: 3 }); R.play.setAttribute('aria-label', playing ? 'Pausa' : 'Riproduci'); };

  const apply = () => {
    const w = mode === 'wipe';
    R.lo.style.opacity = w || showOrig() ? '1' : '0';
    R.lo.style.clipPath = w ? `inset(0 ${(1 - wipe) * 100}% 0 0)` : 'none';
    R.div.hidden = !w; R.div.style.left = `${wipe * 100}%`; R.div.setAttribute('aria-valuenow', String(Math.round(wipe * 100)));
    R.labO.hidden = w ? false : !showOrig(); R.labC.hidden = w ? false : showOrig();
    R.mAB.setAttribute('aria-pressed', String(!w)); R.mWipe.setAttribute('aria-pressed', String(w));
    vO.muted = !showOrig(); vC.muted = showOrig();
  };

  const syncTime = (to) => { try { to.currentTime = (to === vC ? vO : vC).currentTime; } catch {} };
  const whenSeeked = (v, ms = 1500) => new Promise((res) => { if (!v.seeking) { res(); return; } let d = false; const f = () => { if (d) return; d = true; v.removeEventListener('seeked', f); res(); }; v.addEventListener('seeked', f); setTimeout(f, ms); });

  async function seekBoth(t) { // fermo immagine: seek di ENTRAMBI; coalescenza (solo l'ultimo target)
    want = t; if (seeking) return; seeking = true;
    try { while (want != null) { const x = want; want = null; try { vC.currentTime = x; vO.currentTime = x; } catch {} await Promise.all([whenSeeked(vC), whenSeeked(vO)]); if (closed) return; } }
    finally { seeking = false; }
  }
  const pauseAll = () => { playing = false; vC.pause(); vO.pause(); cancelAnimationFrame(raf); raf = 0; setPlayIcon(); };
  const loop = () => {
    raf = 0; if (closed || !playing) return;
    const m = heavy ? vis() : vC, o = heavy ? null : vO;
    if (o && Math.abs(o.currentTime - m.currentTime) > 0.2) { try { o.currentTime = m.currentTime; } catch {} }
    uiTime(m.currentTime);
    if (m.ended || (dur && m.currentTime >= dur - 0.02)) { pauseAll(); uiTime(Math.min(m.currentTime, dur)); return; }
    raf = requestAnimationFrame(loop);
  };
  async function play() {
    if (closed) return; updDur();
    if (heavy && mode === 'wipe') { mode = 'ab'; hold = false; apply(); msg('Sorgente 4K: in riproduzione un video solo (A/B)'); }
    const t = (vis().currentTime >= dur - 0.05 && dur) ? 0 : vis().currentTime;
    if (t !== vis().currentTime || Math.abs(vC.currentTime - vO.currentTime) > 0.05) { try { vC.currentTime = t; vO.currentTime = t; } catch {} await Promise.all([whenSeeked(vC), whenSeeked(vO)]); }
    if (closed) return;
    playing = true; setPlayIcon();
    try {
      if (heavy) { other().pause(); await vis().play(); } else await Promise.all([vC.play(), vO.play()]);
    } catch (e) { pauseAll(); msg('Riproduzione non riuscita: ' + (e?.message || e)); return; }
    if (!raf) raf = requestAnimationFrame(loop);
  }
  async function swapVisible() { // 4K in riproduzione: il video che si vede cambia → l'altro lo segue con un seek
    if (!heavy || !playing) return;
    const v = vis(), o = other(); o.pause(); try { v.currentTime = o.currentTime; } catch {}
    await whenSeeked(v); if (!closed && playing) { try { await v.play(); } catch {} }
  }
  const setHold = (on) => { if (hold === on) return; hold = on; apply(); swapVisible(); if (!playing && !heavy) { /* fermo: entrambi già allineati */ } };

  R.play.addEventListener('click', () => { if (playing) pauseAll(); else play(); }, sig);
  R.seek.addEventListener('input', () => { updDur(); if (!dur) return; if (playing) pauseAll(); const t = (+R.seek.value / 1000) * dur; uiTime(t); seekBoth(t); }, sig);
  const setMode = (m) => { if (mode === m) return; mode = m; hold = false; if (heavy && playing && m === 'wipe') { pauseAll(); msg('Tendina: fermo immagine (sorgente 4K)'); } apply(); };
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
  const ptrs = new Map(); let g = null, pinch = null, lastTap = null;
  R.stage.addEventListener('pointerdown', (e) => {
    if (e.target === R.div || R.div.contains(e.target)) return;
    try { R.stage.setPointerCapture(e.pointerId); } catch {}
    ptrs.set(e.pointerId, rel(e));
    if (ptrs.size === 1) { g = { x: e.clientX, y: e.clientY, moved: false, tx, ty, p: rel(e) }; setHold(true); }
    else if (ptrs.size === 2) { setHold(false); const [a, b] = [...ptrs.values()]; pinch = { d: Math.hypot(a.x - b.x, a.y - b.y) || 1, s: zs, m: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }, tx, ty }; g && (g.moved = true); }
    e.preventDefault();
  }, sig);
  R.stage.addEventListener('pointermove', (e) => {
    if (!ptrs.has(e.pointerId)) return; ptrs.set(e.pointerId, rel(e));
    if (ptrs.size >= 2 && pinch) {
      const [a, b] = [...ptrs.values()], d = Math.hypot(a.x - b.x, a.y - b.y) || 1, m = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
      const s = clamp(pinch.s * d / pinch.d, 1, 4), k = s / pinch.s;
      setT(s, m.x - (pinch.m.x - pinch.tx) * k, m.y - (pinch.m.y - pinch.ty) * k);
    } else if (g) {
      if (!g.moved && Math.hypot(e.clientX - g.x, e.clientY - g.y) > 10) { g.moved = true; setHold(false); g.x = e.clientX; g.y = e.clientY; g.tx = tx; g.ty = ty; }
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
      setHold(false);
      if (g && !g.moved && e.type === 'pointerup') { // doppio tocco: 1× ↔ 2×
        const t = now(), p = rel(e);
        if (lastTap && t - lastTap.t < 320 && Math.hypot(p.x - lastTap.p.x, p.y - lastTap.p.y) < 30) { zs > 1.01 ? setT(1, 0, 0) : zoomAt(p, 2); lastTap = null; } else lastTap = { t, p };
      }
      g = null;
    }
  };
  R.stage.addEventListener('pointerup', up, sig); R.stage.addEventListener('pointercancel', up, sig);
  R.stage.addEventListener('contextmenu', (e) => e.preventDefault(), sig);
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
    cancelAnimationFrame(raf); clearTimeout(msgT); ac.abort();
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

  for (const v of [vC, vO]) {
    v.addEventListener('loadedmetadata', () => { updDur(); uiTime(vC.currentTime); }, sig);
    v.addEventListener('error', () => msg(`Video non leggibile (${v === vC ? 'compresso' : 'originale'})`, 0), sig);
  }
  vC.addEventListener('ended', () => { if (playing) { pauseAll(); uiTime(dur); } }, sig);
  apply(); setPlayIcon(); setT(1, 0, 0); uiTime(0); R.x.focus({ preventScroll: true });
  // il compresso mostra il primo fotogramma; per l'originale basta il caricamento (preload) → fermo immagine pronto per entrambi
  return { close, el: root };
}
