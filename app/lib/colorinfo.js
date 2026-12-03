// v0.39.4: colore della sorgente → colore dell'uscita per modalità (HDR 10 bit, HDR8, SDR). Puro, test in Node (colorinfo.test.mjs).
// Prima della v0.39.4 la pipeline presupponeva HLG BT.2020: le registrazioni dello schermo iPhone (HEVC Main10 PQ/smpte2084 BT.2020,
// mdcv + clli) uscivano slavate (VUI/colr HLG su dati PQ; in SDR i valori PQ riscritti come BT.709 senza conversione).
// Nomi: quelli di WebCodecs/Mediabunny (VideoColorSpaceInit); codici: H.273 (gli stessi del colr nclx e della VUI HEVC).
export const H273 = {
  primaries: { bt709: 1, bt470bg: 5, smpte170m: 6, bt2020: 9, smpte432: 12 },
  transfer: { bt709: 1, smpte170m: 6, linear: 8, 'iec61966-2-1': 13, pq: 16, hlg: 18 },
  matrix: { rgb: 0, bt709: 1, bt470bg: 5, smpte170m: 6, 'bt2020-ncl': 9 },
};
const SDR_TRANSFERS = new Set(['bt709', 'smpte170m', 'iec61966-2-1', 'linear']);
export const CS709 = { primaries: 'bt709', transfer: 'bt709', matrix: 'bt709', fullRange: false };
export const CSHLG = { primaries: 'bt2020', transfer: 'hlg', matrix: 'bt2020-ncl', fullRange: false };

/** Transfer della sorgente: kind 'hlg' | 'pq' | 'sdr' | 'unknown'; p3 = primarie Display P3 (smpte432); label per log e nomi. */
export function classifyColor(cs) {
  const t = cs?.transfer || null, p3 = cs?.primaries === 'smpte432';
  const kind = t === 'hlg' ? 'hlg' : t === 'pq' ? 'pq' : SDR_TRANSFERS.has(t) ? 'sdr' : 'unknown';
  const prim = { bt2020: 'BT.2020', smpte432: 'Display P3', bt709: 'BT.709', bt470bg: 'BT.601', smpte170m: 'BT.601' }[cs?.primaries] || cs?.primaries || '?';
  const label = kind === 'hlg' ? `HLG ${prim}` : kind === 'pq' ? `PQ (ST 2084) ${prim}` : kind === 'sdr' ? `SDR ${p3 ? 'Display P3' : prim} (${t})` : `sconosciuto (${t || 'nessun colr/VUI'})`;
  return { kind, p3, transfer: t, label };
}

/** Codici VUI/colr (H.273) di un VideoColorSpaceInit; campi assenti = 2 (non specificato). */
export function vuiOf(cs) {
  const c = (k) => H273[k][cs?.[k]] ?? 2;
  return { primaries: c('primaries'), transfer: c('transfer'), matrix: c('matrix'), fullRange: !!cs?.fullRange };
}

/**
 * Colore dell'uscita per modalità ('hdr' | 'hdr8' | 'sdr') e sorgente (srcCs). scaled = 8 bit passati dallo shader WebGPU (che riscrive
 * Y'CbCr a range limitato con matrice BT.2020 o BT.709). Ritorna:
 *  cs   colorSpace dell'uscita (colr del muxer, decoder di prova); null = come prima, nessuna etichetta (HDR con sorgente sconosciuta);
 *  vui  codici per patchHvcC (null = SPS non toccato);
 *  tone shader SDR: 'hlg' (LUT Apple) | 'pq' (EOTF ST 2084 → EETF BT.2390 → BT.709) | null (nessuna conversione);
 *  mat2020 matrice dello shader in uscita; hdrBoxes = copiare mdcv/clli della sorgente; tag/desc per nome del file e metadati.
 * Sorgente sconosciuta: comportamento delle versioni precedenti (HDR8 etichettato HLG, SDR senza conversione in BT.709).
 */
/** v0.40.4: correzione (punti VMAF) della stima per tipo di sorgente/modalità (bias misurato, research/23): HLG→10 bit 0; HLG→SDR/HDR8 −4; SDR nativo −3; PQ −8. */
export function estOffset(kind, mode) {
  if (kind === 'pq') return -8;
  if (kind === 'sdr') return -3;
  if (kind === 'hlg') return mode === 'hdr' ? 0 : -4;
  return 0;
}

/** v0.42.1: sorgente senza colr/VUI (nessuna primaria, transfer, matrice): es. «Automatic.mp4» H.264 SDR. */
export const undeclared = (cs) => !cs || (!cs.primaries && !cs.transfer && !cs.matrix);

/** bits: bit depth dell'uscita in modalità 'hdr' con sorgente SDR (i frame <video> SDR sono a 8 bit → profilo 1, 8 bit; default 8). */
export function colorPlan(mode, srcCs, { scaled = false, bits = 8 } = {}) {
  // v0.42.1: colore non dichiarato → assunto SDR BT.709 range limitato (VUI/colr BT.709 in uscita), come fanno i lettori
  if (undeclared(srcCs)) { const p = colorPlan(mode, { ...CS709 }, { scaled, bits }); return { ...p, assumed: true, label: 'non dichiarato → assunto SDR BT.709' }; }
  const k = classifyColor(srcCs), src = srcCs || {};
  if (mode === 'sdr') {
    if (k.kind === 'hlg' || k.kind === 'pq')
      return { ...k, cs: { ...CS709 }, vui: vuiOf(CS709), tone: k.kind, mat2020: false, hdrBoxes: false, tag: '_SDR', desc: `SDR BT.709 8 bit (${k.kind === 'hlg' ? 'conversione Apple da HLG' : 'da PQ: EETF BT.2390, bianco 100 nit'})` };
    if (k.kind === 'sdr') { // già SDR: nessun tone mapping, primarie e transfer della sorgente (P3 resta P3), Y'CbCr riscritto BT.709 limitato
      const cs = { primaries: src.primaries || 'bt709', transfer: src.transfer, matrix: 'bt709', fullRange: false };
      return { ...k, cs, vui: vuiOf(cs), tone: null, mat2020: false, hdrBoxes: false, tag: k.p3 ? '_SDR_P3' : '_SDR', desc: `SDR ${k.p3 ? 'Display P3' : 'BT.709'} 8 bit (sorgente SDR, nessuna conversione)` };
    }
    return { ...k, cs: { ...CS709 }, vui: vuiOf(CS709), tone: null, mat2020: false, hdrBoxes: false, tag: '_SDR', desc: 'SDR BT.709 8 bit (colore sorgente sconosciuto, nessuna conversione)' };
  }
  if (mode === 'hdr8') {
    if (k.kind === 'unknown') return { ...k, cs: { ...CSHLG }, vui: vuiOf(CSHLG), tone: null, mat2020: true, hdrBoxes: false, tag: '_HDR8', desc: 'HDR HLG 8 bit (colore sorgente sconosciuto: etichetta HLG)' };
    const m2020 = src.matrix === 'bt2020-ncl' || (!src.matrix && src.primaries === 'bt2020');
    const cs = { primaries: src.primaries, transfer: src.transfer, matrix: scaled ? (m2020 ? 'bt2020-ncl' : 'bt709') : src.matrix || (m2020 ? 'bt2020-ncl' : 'bt709'), fullRange: scaled ? false : !!src.fullRange };
    const name = k.kind === 'hlg' ? 'HDR HLG' : k.kind === 'pq' ? 'HDR PQ' : `SDR${k.p3 ? ' Display P3' : ''}`;
    return { ...k, cs, vui: vuiOf(cs), tone: null, mat2020: m2020, hdrBoxes: k.kind === 'pq', tag: k.kind === 'hlg' ? '_HDR8' : k.kind === 'pq' ? '_HDR8_PQ' : k.p3 ? '_8bit_P3' : '_8bit', desc: `${name} 8 bit` };
  }
  // 'hdr' (10 bit, frame nativi del <video>): stessa colorimetria della sorgente, VUI compresa
  if (k.kind === 'unknown') return { ...k, cs: srcCs ? { ...srcCs } : null, vui: null, tone: null, mat2020: false, hdrBoxes: false, tag: '', desc: '' };
  const cs = { primaries: src.primaries, transfer: src.transfer, matrix: src.matrix, fullRange: !!src.fullRange };
  return { ...k, cs, vui: vuiOf(cs), tone: null, mat2020: false, hdrBoxes: k.kind === 'pq', bits: k.kind === 'sdr' ? bits : 10,
    tag: k.kind === 'hlg' ? '' : k.kind === 'pq' ? '_PQ' : `_SDR${bits === 10 ? '10' : ''}${k.p3 ? '_P3' : ''}`, desc: k.kind === 'hlg' ? 'HDR HLG 10 bit' : k.kind === 'pq' ? 'HDR PQ 10 bit' : `SDR ${k.p3 ? 'Display P3' : 'BT.709'} ${bits} bit` };
}

/** Riga di log dei metadati HDR10 del contenitore (mdcv/clli, box completi): luminanza del mastering e MaxCLL/MaxFALL. */
export function describeHdrBoxes(boxes) {
  const out = [];
  for (const b of boxes || []) {
    const t = String.fromCharCode(...b.subarray(4, 8)), dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
    if (t === 'mdcv' && b.length >= 32) out.push(`mdcv max ${(dv.getUint32(32 - 8) / 1e4).toFixed(0)} nit min ${(dv.getUint32(32 - 4) / 1e4).toFixed(4)} nit`);
    else if (t === 'clli' && b.length >= 12) out.push(`clli MaxCLL ${dv.getUint16(8)} MaxFALL ${dv.getUint16(10)}`);
  }
  return out.join(', ');
}
/** Picco della sorgente PQ per l'EETF (nit): mdcv max, poi MaxCLL, poi 1000. */
export function pqPeakNits(boxes) {
  let mdcv = 0, cll = 0;
  for (const b of boxes || []) {
    const t = String.fromCharCode(...b.subarray(4, 8)), dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
    if (t === 'mdcv' && b.length >= 32) mdcv = dv.getUint32(24) / 1e4;
    else if (t === 'clli' && b.length >= 12) cll = dv.getUint16(8);
  }
  const p = mdcv || cll || 1000;
  return Math.min(10000, Math.max(200, p));
}
