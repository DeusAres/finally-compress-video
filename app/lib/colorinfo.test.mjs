// Test Node v0.39.4: transfer della sorgente → colore dell'uscita (HDR/HDR8/SDR), VUI per pq/hlg/sdr, scelta dello shader SDR,
// mdcv/clli copiati nel sample entry. Uso: node app/lib/colorinfo.test.mjs
import assert from 'node:assert/strict';
import { classifyColor, vuiOf, colorPlan, describeHdrBoxes, pqPeakNits } from './colorinfo.js';
import { patchHvcC, parseSps } from './hevc-vui.js';
import { sdrTm, sdrUniform, SDR, _wgsl } from './sdrpath.js';
import { makeBox, videoEntryBoxes, insertVideoEntryBoxes, finishMoov } from './mp4-post.js';
import { parseBoxes, childBoxes, findBox, videoTrak } from './dovi.js';

const PQ = { primaries: 'bt2020', transfer: 'pq', matrix: 'bt2020-ncl', fullRange: false }; // registrazione dello schermo iPhone
const HLG = { primaries: 'bt2020', transfer: 'hlg', matrix: 'bt2020-ncl', fullRange: false };
const P3 = { primaries: 'smpte432', transfer: 'iec61966-2-1', matrix: 'bt709', fullRange: false };
const S709 = { primaries: 'bt709', transfer: 'bt709', matrix: 'bt709', fullRange: false };

// 1) classificazione del transfer
{
  assert.equal(classifyColor(PQ).kind, 'pq'); assert.match(classifyColor(PQ).label, /^PQ \(ST 2084\) BT\.2020/);
  assert.equal(classifyColor(HLG).kind, 'hlg');
  const p3 = classifyColor(P3); assert.equal(p3.kind, 'sdr'); assert.ok(p3.p3); assert.match(p3.label, /Display P3/);
  assert.equal(classifyColor(S709).kind, 'sdr'); assert.equal(classifyColor({ transfer: 'smpte170m' }).kind, 'sdr');
  assert.equal(classifyColor(null).kind, 'unknown'); assert.equal(classifyColor({ primaries: 'bt2020' }).kind, 'unknown');
  console.log('ok 1 classificazione');
}
// 2) VUI (codici H.273) e piano per modalità: PQ resta PQ, HLG resta HLG, SDR passa
{
  assert.deepEqual(vuiOf(PQ), { primaries: 9, transfer: 16, matrix: 9, fullRange: false });
  assert.deepEqual(vuiOf(HLG), { primaries: 9, transfer: 18, matrix: 9, fullRange: false });
  assert.deepEqual(vuiOf(P3), { primaries: 12, transfer: 13, matrix: 1, fullRange: false });
  assert.deepEqual(vuiOf({ transfer: 'pq' }), { primaries: 2, transfer: 16, matrix: 2, fullRange: false });
  // HDR 10 bit
  let p = colorPlan('hdr', PQ); assert.deepEqual(p.vui, { primaries: 9, transfer: 16, matrix: 9, fullRange: false }); assert.equal(p.cs.transfer, 'pq'); assert.ok(p.hdrBoxes); assert.equal(p.tag, '_PQ'); assert.equal(p.desc, 'HDR PQ 10 bit');
  p = colorPlan('hdr', HLG); assert.equal(p.vui.transfer, 18); assert.equal(p.tag, ''); assert.ok(!p.hdrBoxes);
  // v0.42.1: senza colr/VUI → assunto SDR BT.709 range limitato, VUI/colr BT.709 in uscita; frame <video> SDR a 8 bit → «SDR», non «SDR10»
  p = colorPlan('hdr', null); assert.deepEqual(p.vui, { primaries: 1, transfer: 1, matrix: 1, fullRange: false }); assert.equal(p.cs.transfer, 'bt709'); assert.ok(p.assumed);
  assert.equal(p.label, 'non dichiarato → assunto SDR BT.709'); assert.equal(p.tag, '_SDR'); assert.equal(p.desc, 'SDR BT.709 8 bit'); assert.equal(p.bits, 8);
  p = colorPlan('hdr', {}); assert.equal(p.kind, 'sdr'); assert.ok(p.assumed);
  p = colorPlan('hdr', S709, { bits: 10 }); assert.equal(p.tag, '_SDR10'); assert.equal(p.desc, 'SDR BT.709 10 bit'); assert.ok(!p.assumed);
  p = colorPlan('hdr', P3); assert.equal(p.tag, '_SDR_P3'); assert.equal(p.desc, 'SDR Display P3 8 bit');
  p = colorPlan('hdr', { primaries: 'bt2020' }); assert.equal(p.vui, null); assert.equal(p.cs.primaries, 'bt2020'); // dichiarato in parte ma non riconosciuto: come prima
  // HDR8
  p = colorPlan('hdr8', PQ); assert.equal(p.vui.transfer, 16); assert.equal(p.cs.transfer, 'pq'); assert.ok(p.mat2020); assert.equal(p.tone, null); assert.ok(p.hdrBoxes); assert.equal(p.tag, '_HDR8_PQ');
  p = colorPlan('hdr8', HLG); assert.deepEqual(p.vui, { primaries: 9, transfer: 18, matrix: 9, fullRange: false }); assert.equal(p.tag, '_HDR8');
  p = colorPlan('hdr8', { primaries: 'bt2020' }); assert.equal(p.cs.transfer, 'hlg'); assert.equal(p.tag, '_HDR8'); // sconosciuto: etichetta HLG come prima
  p = colorPlan('hdr8', null); assert.equal(p.cs.transfer, 'bt709'); assert.equal(p.tag, '_8bit'); assert.ok(p.assumed); // non dichiarato: SDR BT.709
  p = colorPlan('hdr8', { ...S709, matrix: 'smpte170m', fullRange: true }, { scaled: true }); assert.equal(p.cs.matrix, 'bt709'); assert.equal(p.cs.fullRange, false); assert.ok(!p.mat2020);
  p = colorPlan('hdr8', { ...S709, matrix: 'smpte170m', fullRange: true }, { scaled: false }); assert.equal(p.cs.matrix, 'smpte170m'); assert.equal(p.cs.fullRange, true);
  // SDR
  p = colorPlan('sdr', PQ); assert.equal(p.tone, 'pq'); assert.deepEqual(p.vui, { primaries: 1, transfer: 1, matrix: 1, fullRange: false }); assert.ok(!p.hdrBoxes); assert.equal(p.tag, '_SDR');
  p = colorPlan('sdr', HLG); assert.equal(p.tone, 'hlg'); assert.equal(p.cs.transfer, 'bt709');
  p = colorPlan('sdr', P3); assert.equal(p.tone, null); assert.deepEqual(p.vui, { primaries: 12, transfer: 13, matrix: 1, fullRange: false }); assert.equal(p.tag, '_SDR_P3');
  p = colorPlan('sdr', S709); assert.equal(p.tone, null); assert.deepEqual(p.vui, { primaries: 1, transfer: 1, matrix: 1, fullRange: false });
  console.log('ok 2 piano colore per modalità');
}
// 3) VUI scritta davvero nell'SPS (hvcC di Safari senza VUI): PQ 9/16/9, HLG 9/18/9, SDR 1/1/1
{
  const H = Uint8Array.from(Buffer.from('010220000000b0000000000078f000fcfdfafa00000f04a00001001840010c01ffff022000000300b00000030000030078170240a100010023420101022000000300b00000030000030078a00220801e072ed8817924591572e5cba2a2000100074401c0764c14c9a70001000d4e019408002fe9a03d13404280', 'hex'));
  const spsOf = (h) => { let off = 23; for (let a = 0; a < h[22]; a++) { const t = h[off] & 63, n = (h[off + 1] << 8) | h[off + 2]; off += 3; for (let i = 0; i < n; i++) { const l = (h[off] << 8) | h[off + 1]; if (t === 33) return h.subarray(off + 2, off + 2 + l); off += 2 + l; } } };
  for (const [cs, want] of [[PQ, [9, 16, 9]], [HLG, [9, 18, 9]], [S709, [1, 1, 1]]]) {
    const v = parseSps(spsOf(patchHvcC(H, colorPlan(cs === S709 ? "sdr" : "hdr", cs).vui))).vuiFields;
    assert.deepEqual([v.primaries, v.transfer, v.matrix], want, JSON.stringify(cs));
  }
  console.log('ok 3 VUI nell\'SPS (pq/hlg/sdr)');
}
// 4) scelta dello shader SDR e uniform; matematica PQ (specchio JS del WGSL pqsdr) contro tools/lab/sdr_pq_lab.py
{
  assert.equal(sdrTm('pq'), 4); assert.equal(sdrTm('hlg'), 3); assert.equal(sdrTm('hlg', false), 2); assert.equal(sdrTm(null), 0);
  for (const tm of [colorPlan('sdr', PQ), colorPlan('sdr', HLG), colorPlan('sdr', P3), colorPlan('hdr8', PQ)].map((p) => sdrTm(p.tone))) assert.ok([4, 3, 0, 0].includes(tm));
  const u = sdrUniform({ sw: 1320, sh: 2868, dw: 1320, dh: 2868, tm: 4, taps: 0, stride: 1320, mat2020: false, pqPeak: 1000 });
  assert.equal(u.length, 12); assert.equal(u[4], 4); assert.equal(u[5], 1000); assert.equal(u[9], SDR.pqWhiteNits); assert.equal(SDR.pqWhiteNits, 100);
  assert.equal(sdrUniform({ sw: 1, sh: 1, dw: 1, dh: 1, tm: 3, taps: 0, stride: 4, mat2020: false })[5], SDR.hlgPeakNits);
  const W = _wgsl.WGSL; assert.ok(W.includes('pw:f32') && W.includes('fn pqsdr(') && W.includes('u.tm>3.5') && W.includes('fn eetf(') && W.includes('fn gam('));
  assert.ok(W.indexOf('u.tm>3.5') < W.indexOf('u.tm>2.5'), 'PQ prima della LUT');
  const m1 = 0.1593017578125, m2 = 78.84375, c1 = 0.8359375, c2 = 18.8515625, c3 = 18.6875, lw = 1000, pw = 100;
  const pq = (n) => { const y = Math.max(n / 1e4, 0) ** m1; return ((c1 + c2 * y) / (1 + c3 * y)) ** m2; };
  const pqi = (e) => { const x = Math.min(Math.max(e, 0), 1) ** (1 / m2); return 1e4 * (Math.max(x - c1, 0) / (c2 - c3 * x)) ** (1 / m1); };
  const eetf = (n) => { const mi = pq(lw), e1 = pq(n) / mi, ml = pq(pw) / mi, ks = 1.5 * ml - 0.5; let e2 = e1; if (e1 > ks) { const a = Math.min((e1 - ks) / (1 - ks), 1), a2 = a * a, a3 = a2 * a; e2 = (2 * a3 - 3 * a2 + 1) * ks + (a3 - 2 * a2 + a) * (1 - ks) + (-2 * a3 + 3 * a2) * ml; } return pqi(Math.min(e2, ml) * mi); };
  const grey = (n) => { const o = Math.min(eetf(n) / pw, 1); return o ** (1 / 2.4); }; // grigio: gamut invariato
  for (const [n, want] of [[1, 0.14679], [20, 0.51142], [58, 0.75657], [100, 0.85911], [203, 0.94923], [1000, 1]]) assert.ok(Math.abs(grey(pqi(pq(n))) - want) < 2e-4, `${n} nit → ${grey(n)} (lab ${want})`);
  console.log('ok 4 shader: tm PQ/HLG/passaggio, uniform, EETF come il laboratorio');
}
// 5) mdcv/clli: lettura dal sample entry della sorgente, picco, inserimento dopo colr nell'uscita (finishMoov)
{
  const u16 = (...v) => Uint8Array.from(v.flatMap((x) => [x >> 8, x & 255])), u32 = (x) => Uint8Array.of(x >>> 24, (x >>> 16) & 255, (x >>> 8) & 255, x & 255);
  const mdcv = makeBox('mdcv', u16(34000, 16000, 13250, 34500, 7500, 3000, 15635, 16450), u32(10000000), u32(5)), clli = makeBox('clli', u16(800, 0));
  const entry = (...kids) => makeBox('hvc1', new Uint8Array(78), makeBox('hvcC', new Uint8Array(23)), ...kids);
  const moov = (...kids) => makeBox('moov', makeBox('trak', makeBox('mdia', makeBox('hdlr', new Uint8Array(8), Uint8Array.from(Buffer.from('vide')), new Uint8Array(13)),
    makeBox('minf', makeBox('stbl', makeBox('stsd', u32(0), u32(1), entry(...kids)))))));
  const src = moov(makeBox('colr', Uint8Array.from(Buffer.from('nclx')), u16(9, 16, 9), Uint8Array.of(0)), mdcv, clli);
  const got = videoEntryBoxes(src); assert.equal(got.length, 2); assert.deepEqual([...got[0]], [...mdcv]); assert.deepEqual([...got[1]], [...clli]);
  assert.equal(describeHdrBoxes(got), 'mdcv max 1000 nit min 0.0005 nit, clli MaxCLL 800 MaxFALL 0');
  assert.equal(pqPeakNits(got), 1000); assert.equal(pqPeakNits([clli]), 800); assert.equal(pqPeakNits([]), 1000);
  const out = moov(makeBox('colr', Uint8Array.from(Buffer.from('nclx')), u16(9, 16, 9), Uint8Array.of(0)), makeBox('btrt', new Uint8Array(12)));
  const kids = (m) => { const st = findBox(m, ['moov', videoTrak, 'mdia', 'minf', 'stbl', 'stsd']); return childBoxes(m, parseBoxes(m, st.start + st.hdr + 8, st.end)[0]).map((b) => b.type); };
  assert.deepEqual(kids(insertVideoEntryBoxes(out, got)), ['hvcC', 'colr', 'mdcv', 'clli', 'btrt']);
  assert.deepEqual(kids(insertVideoEntryBoxes(insertVideoEntryBoxes(out, got), got)), ['hvcC', 'colr', 'mdcv', 'clli', 'btrt'], 'nessun doppione');
  assert.deepEqual(kids(finishMoov(null, out, { entryBoxes: got }).moov), ['hvcC', 'colr', 'mdcv', 'clli', 'btrt']);
  assert.deepEqual(kids(finishMoov(null, out, { entryBoxes: [] }).moov), ['hvcC', 'colr', 'btrt'], 'SDR: niente mdcv/clli');
  assert.equal(videoEntryBoxes(out).length, 0);
  console.log('ok 5 mdcv/clli');
}
console.log('colorinfo: tutti ok');
