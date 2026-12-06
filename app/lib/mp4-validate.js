// v0.42.3: validatore strutturale di un MP4/MOV finito (solo intestazioni dei box + moov, mdat mai letto).
// Controlla: box di primo livello che coprono esattamente il file; nel moov ogni contenitore = somma esatta dei figli
// (nessuna sovrapposizione / sporgenza); stsd entry_count = voci presenti; sample entry video/audio e hvcC coerenti;
// mdcv/clli/colr di dimensione corretta; per ogni traccia stts/stsz/stsc/stco|co64 coerenti e ogni chunk DENTRO un mdat.
// Uso: await validateMovFile({ size, read(off, len) → Uint8Array }) → { ok, errors: [stringhe], info }.
// Puro ES2020, nessuna dipendenza: browser (OPFS) e Node.

const u16 = (b, o) => (b[o] << 8) | b[o + 1];
const u32 = (b, o) => ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
const u64 = (b, o) => u32(b, o) * 4294967296 + u32(b, o + 4);
const fcc = (b, o) => String.fromCharCode(b[o], b[o + 1], b[o + 2], b[o + 3]);

const CONTAINERS = new Set(['moov', 'trak', 'mdia', 'minf', 'stbl', 'dinf', 'edts', 'udta', 'tref', 'mvex', 'tapt', 'gmhd', 'wave', 'ilst']);
const VIDEO_ENTRIES = new Set(['hvc1', 'hev1', 'dvh1', 'dvhe', 'avc1', 'avc3']);
const FIXED_SIZE = { mdcv: 32, clli: 12, fiel: 10, pasp: 16 };

/** Fratelli in b[start,end): devono coprire esattamente l'intervallo. Errori in `err` con il percorso. */
function siblings(b, start, end, path, err) {
  const out = []; let p = start;
  while (p < end) {
    if (end - p < 8) {
      // QuickTime: 4 byte a zero di terminazione sono ammessi in fondo a una sample entry/udta
      if (!(end - p === 4 && u32(b, p) === 0)) err.push(`${path}: ${end - p} byte di coda non interpretabili a ${p}`);
      break;
    }
    let size = u32(b, p), hdr = 8; const type = fcc(b, p + 4);
    if (size === 1) { size = u64(b, p + 8); hdr = 16; } else if (size === 0) size = end - p;
    if (size < hdr) { err.push(`${path}/${type}: size ${size} < intestazione`); break; }
    if (p + size > end) { err.push(`${path}/${type}: size ${size} sporge di ${p + size - end} byte dal padre`); break; }
    out.push({ type, start: p, end: p + size, hdr });
    p += size;
  }
  return out;
}

function checkHvcC(b, box, path, err) {
  const s = box.start + box.hdr, e = box.end;
  if (e - s < 23 || b[s] !== 1) { err.push(`${path}: hvcC non valido (configurationVersion/lunghezza)`); return null; }
  let o = s + 23; const n = b[s + 22];
  for (let a = 0; a < n; a++) {
    if (o + 3 > e) { err.push(`${path}: array ${a} oltre la fine`); return null; }
    const cnt = u16(b, o + 1); o += 3;
    for (let k = 0; k < cnt; k++) {
      if (o + 2 > e) { err.push(`${path}: NAL ${a}/${k} oltre la fine`); return null; }
      o += 2 + u16(b, o);
      if (o > e) { err.push(`${path}: NAL ${a}/${k} sporge dall'hvcC`); return null; }
    }
  }
  if (o !== e) err.push(`${path}: ${e - o} byte in più dopo gli array NAL`);
  return { profile: b[s + 1] & 31, level: b[s + 12], bitDepth: (b[s + 17] & 7) + 8, lenSize: (b[s + 21] & 3) + 1 };
}

function walk(b, box, path, err, ctx) {
  const p = `${path}/${box.type}`;
  if (FIXED_SIZE[box.type] && box.end - box.start !== FIXED_SIZE[box.type]) err.push(`${p}: size ${box.end - box.start}, attesa ${FIXED_SIZE[box.type]}`);
  if (box.type === 'colr') {
    const t = fcc(b, box.start + 8), n = box.end - box.start;
    if ((t === 'nclc' && n !== 18) || (t === 'nclx' && n !== 19)) err.push(`${p}: ${t} di ${n} byte`);
  }
  if (box.type === 'hvcC') { const h = checkHvcC(b, box, p, err); if (h && ctx.trak) ctx.trak.hvcC = h; return; }
  if (box.type === 'meta') { // QuickTime (figli subito) o ISO full box (4 byte version/flags)
    const qt = fcc(b, box.start + box.hdr + 4) === 'hdlr';
    for (const k of siblings(b, box.start + box.hdr + (qt ? 0 : 4), box.end, p, err)) walk(b, k, p, err, ctx);
    return;
  }
  if (box.type === 'stsd') {
    const s = box.start + box.hdr, count = u32(b, s + 4), ents = siblings(b, s + 8, box.end, p, err);
    if (ents.length !== count) err.push(`${p}: entry_count ${count} ma ${ents.length} voci`);
    if (ctx.trak) ctx.trak.entry = ents[0]?.type || null;
    for (const e of ents) {
      const ep = `${p}/${e.type}`, base = e.start + e.hdr;
      if (VIDEO_ENTRIES.has(e.type)) {
        if (e.end - base < 78) { err.push(`${ep}: VisualSampleEntry troppo corta`); continue; }
        const kids = siblings(b, base + 78, e.end, ep, err), ty = kids.map((k) => k.type), ci = ty.indexOf('colr');
        if (ci >= 0 && ['mdcv', 'clli'].some((t) => ty.includes(t) && ty.indexOf(t) < ci)) err.push(`${ep}: colr dopo mdcv/clli (${ty.join(' ')})`);
        for (const t of ['hvcC', 'colr', 'mdcv', 'clli']) if (ty.filter((x) => x === t).length > 1) err.push(`${ep}: ${t} ripetuto`);
        for (const k of kids) walk(b, k, ep, err, ctx);
      } else if (['mp4a', 'apac', 'ac-3', 'ec-3', 'alac', 'Opus'].includes(e.type) && ctx.handler === 'soun') {
        const ver = u16(b, base + 8), off = 28 + (ver === 1 ? 16 : ver === 2 ? 36 : 0);
        if (e.end - base < off) { err.push(`${ep}: SoundDescription v${ver} troppo corta`); continue; }
        for (const k of siblings(b, base + off, e.end, ep, err)) walk(b, k, ep, err, ctx);
      }
    }
    return;
  }
  if (box.type === 'hdlr' && path.endsWith('/mdia')) ctx.handler = fcc(b, box.start + box.hdr + 8);
  if (['stts', 'stsz', 'stz2', 'stsc', 'stco', 'co64', 'stss', 'ctts'].includes(box.type) && ctx.trak) ctx.trak[box.type] = box;
  if (!CONTAINERS.has(box.type)) return;
  for (const k of siblings(b, box.start + box.hdr, box.end, p, err)) walk(b, k, p, err, ctx);
}

/** Tabelle dei campioni della traccia: conteggi coerenti e ogni chunk dentro un mdat (offset assoluti nel file). */
function checkTables(b, t, mdats, name, err) {
  const need = ['stts', 'stsc', 'stsd'].filter((x) => x !== 'stsd' && !t[x]);
  if (!t.stsz && !t.stz2) need.push('stsz'); if (!t.stco && !t.co64) need.push('stco');
  if (need.length) { err.push(`${name}: tabelle mancanti ${need.join(', ')}`); return; }
  const fullOk = (box, min, per, cntOff = 4) => { const s = box.start + box.hdr; if (box.end - s < min) return -1; const n = u32(b, s + cntOff); return box.end - s - min - n * per === 0 ? n : (err.push(`${name}: ${box.type} con ${n} voci non entra in ${box.end - box.start} byte`), -1); };
  const nStts = fullOk(t.stts, 8, 8); let samples = 0;
  if (nStts >= 0) for (let i = 0; i < nStts; i++) samples += u32(b, t.stts.start + t.stts.hdr + 8 + 8 * i);
  let sizes = null, nSz;
  if (t.stsz) {
    const s = t.stsz.start + t.stsz.hdr, one = u32(b, s + 4); nSz = u32(b, s + 8);
    if (one === 0) { if (t.stsz.end - s - 12 !== nSz * 4) { err.push(`${name}: stsz con ${nSz} voci non entra in ${t.stsz.end - t.stsz.start} byte`); return; } sizes = (i) => u32(b, s + 12 + 4 * i); }
    else { if (t.stsz.end - s !== 12) err.push(`${name}: stsz a dimensione fissa con ${t.stsz.end - s - 12} byte in più`); sizes = () => one; }
  } else { err.push(`${name}: stz2 non controllato`); return; }
  if (nStts >= 0 && nSz !== samples) err.push(`${name}: stsz ${nSz} campioni, stts ${samples}`);
  if (t.ctts) { const nC = fullOk(t.ctts, 8, 8); let c = 0; if (nC >= 0) { for (let i = 0; i < nC; i++) c += u32(b, t.ctts.start + t.ctts.hdr + 8 + 8 * i); if (c !== nSz) err.push(`${name}: ctts ${c} campioni, stsz ${nSz}`); } }
  if (t.stss) { const nS = fullOk(t.stss, 8, 4); for (let i = 0; i < nS; i++) { const v = u32(b, t.stss.start + t.stss.hdr + 8 + 4 * i); if (v < 1 || v > nSz) { err.push(`${name}: stss campione ${v} fuori da 1…${nSz}`); break; } } }
  const nSc = fullOk(t.stsc, 8, 12); if (nSc < 0) return;
  const co = t.co64 || t.stco, w = t.co64 ? 8 : 4, nCo = fullOk(co, 8, w); if (nCo < 0) return;
  const off = (i) => (w === 8 ? u64(b, co.start + co.hdr + 8 + 8 * i) : u32(b, co.start + co.hdr + 8 + 4 * i));
  const sc = (i) => { const s = t.stsc.start + t.stsc.hdr + 8 + 12 * i; return [u32(b, s), u32(b, s + 4)]; };
  if (nSc && sc(0)[0] !== 1) err.push(`${name}: stsc non parte dal chunk 1`);
  let sample = 0, bad = 0;
  for (let i = 0; i < nSc; i++) {
    const [first, per] = sc(i), last = i + 1 < nSc ? sc(i + 1)[0] - 1 : nCo;
    if (last < first - 1 || first < 1 || first > nCo + 1) { err.push(`${name}: stsc voce ${i + 1} (chunk ${first}) fuori da 1…${nCo}`); return; }
    for (let c = first; c <= last; c++) {
      let bytes = 0; for (let k = 0; k < per && sample + k < nSz; k++) bytes += sizes(sample + k);
      if (sample + per > nSz) { err.push(`${name}: stsc descrive più campioni (${sample + per}) di stsz (${nSz})`); return; }
      sample += per;
      const o = off(c - 1);
      if (!mdats.some((m) => o >= m.from && o + bytes <= m.to) && bad++ < 3) err.push(`${name}: chunk ${c} [${o}, +${bytes}] fuori da ogni mdat`);
    }
  }
  if (sample !== nSz) err.push(`${name}: stsc copre ${sample} campioni, stsz ${nSz}`);
  if (nCo && nSz) t.first = { off: off(0), size: sizes(0) };
  if (bad > 3) err.push(`${name}: in tutto ${bad} chunk fuori da ogni mdat`);
}

/** Valida i box di un moov già letto (Uint8Array del solo moov) rispetto agli intervalli dati dei mdat. */
export function validateMoov(moov, mdats = [], fileSize = Infinity) {
  const err = [], info = { tracks: [] };
  const root = siblings(moov, 0, moov.length, '', err);
  if (root.length !== 1 || root[0].type !== 'moov' || root[0].end !== moov.length) { err.push('moov: non è un unico box moov'); return { ok: false, errors: err, info }; }
  const m = root[0];
  for (const k of siblings(moov, m.hdr, m.end, '/moov', err)) {
    if (k.type !== 'trak') { walk(moov, k, '/moov', err, {}); continue; }
    const t = { n: info.tracks.length + 1 }, ctx = { trak: t, handler: null };
    for (const c of siblings(moov, k.start + k.hdr, k.end, `/moov/trak[${t.n}]`, err)) walk(moov, c, `/moov/trak[${t.n}]`, err, ctx);
    t.handler = ctx.handler; info.tracks.push(t);
    checkTables(moov, t, mdats.length ? mdats : [{ from: 0, to: fileSize }], `trak ${t.n} (${t.entry || t.handler || '?'})`, err);
  }
  return { ok: err.length === 0, errors: err, info };
}

/**
 * NAL del primo campione video (length-prefixed): lunghezze che coprono esattamente il campione, forbidden_zero_bit 0,
 * almeno una slice, nessun SEI prefisso (39) / parametri (32-34) / AUD (35) DOPO la prima slice (H.265 7.4.2.4.4).
 */
export function checkHevcSample(s, lenSize = 4) {
  const err = []; let o = 0, vcl = false;
  while (o < s.length) {
    if (o + lenSize > s.length) { err.push(`${s.length - o} byte di coda`); break; }
    let n = 0; for (let i = 0; i < lenSize; i++) n = n * 256 + s[o + i];
    o += lenSize;
    if (n < 2 || o + n > s.length) { err.push(`NAL a ${o - lenSize} di ${n} byte (campione ${s.length})`); break; }
    const t = (s[o] >> 1) & 63;
    if (s[o] & 128) err.push(`NAL tipo ${t}: forbidden_zero_bit`);
    if (t < 32) vcl = true;
    else if (vcl && ((t >= 32 && t <= 35) || t === 39)) err.push(`NAL tipo ${t} dopo la prima slice`);
    o += n;
  }
  if (!vcl && !err.length) err.push('nessuna slice');
  return err;
}

/** Valida un file intero: { size, read(off, len) → Promise<Uint8Array> | Uint8Array }. Legge solo intestazioni e moov. */
export async function validateMovFile(src) {
  const err = [], top = []; let off = 0;
  while (off < src.size) {
    if (src.size - off < 8) { err.push(`file: ${src.size - off} byte di coda dopo l'ultimo box`); break; }
    const h = await src.read(off, 16);
    let sz = u32(h, 0), hdr = 8; const type = fcc(h, 4);
    if (sz === 1) { sz = u64(h, 8); hdr = 16; } else if (sz === 0) sz = src.size - off;
    if (sz < hdr) { err.push(`file: box ${type} a ${off} con size ${sz}`); break; }
    if (off + sz > src.size) { err.push(`file: box ${type} a ${off} sporge di ${off + sz - src.size} byte oltre la fine`); break; }
    top.push({ type, start: off, end: off + sz, hdr }); off += sz;
  }
  const moovs = top.filter((t) => t.type === 'moov');
  if (moovs.length !== 1) err.push(`file: ${moovs.length} box moov`);
  if (top[0]?.type !== 'ftyp') err.push('file: il primo box non è ftyp');
  const info = { top: top.map((t) => t.type) };
  if (moovs.length === 1) {
    const mv = moovs[0], moov = await src.read(mv.start, mv.end - mv.start);
    const mdats = top.filter((t) => t.type === 'mdat').map((t) => ({ from: t.start + t.hdr, to: t.end }));
    const r = validateMoov(moov, mdats, src.size);
    err.push(...r.errors); info.tracks = r.info.tracks;
    const v = r.info.tracks.find((t) => t.hvcC && t.first);
    if (v && v.first.size <= 32 << 20) for (const e of checkHevcSample(await src.read(v.first.off, v.first.size), v.hvcC.lenSize)) err.push(`trak ${v.n} (${v.entry}) primo campione: ${e}`);
  }
  return { ok: err.length === 0, errors: err, info };
}
