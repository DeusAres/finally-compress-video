// Run: node app/lib/pqmov.test.mjs   (needs ffmpeg/ffprobe with libx265)
// v0.42.3: uscita MOV «HDR PQ 10 bit + mdcv/clli copiati» da una registrazione dello schermo PQ (sorgente MP4 ReplayKit, senza mebx/apac).
// Sorgente sintetica: x265 Main10 PQ BT.2020 + AAC in MP4, con mdcv/clli nella sample entry come i file ReplayKit. Catena dell'app:
// hvcC dell'encoder (livello basso) → fixHevcLevel → patchHvcC(VUI PQ) → pacchetti senza parametri in-band → Mediabunny MovOutputFormat
// → rewriteMoov(finishMoov: metadati, mdcv/clli, stringhe, alignToQuickTime) → ftyp → addPassthroughTracks(ID/ordine della sorgente).
// Controlli: validatore strutturale (app/lib/mp4-validate.js) pulito, `ffprobe -v error` e `ffmpeg -v error` vuoti, mdcv/clli identici
// alla sorgente dopo colr, Mediabunny rilegge il file (come l'app in ingresso). Più: il validatore riconosce file rotti apposta.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as MB from '../../vendor/mediabunny-1.65.1.min.mjs';
import { locateMoov, findBox, childBoxes, parseBoxes, videoTrak } from './dovi.js';
import { rewriteMoov, finishMoov, sourceFtypPatch, videoEntryBoxes, insertVideoEntryBoxes, makeBox } from './mp4-post.js';
import { readPassthrough, addPassthroughTracks } from './passthrough.js';
import { fixHevcLevel, hevcLevel, patchHvcC, stripParameterSets } from './hevc-vui.js';
import { colorPlan } from './colorinfo.js';
import { validateMovFile, validateMoov, checkHevcSample } from './mp4-validate.js';

const run = (cmd, args) => { const r = spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 1 << 28 }); assert.equal(r.status, 0, cmd + ' ' + args.join(' ') + '\n' + r.stderr); return { out: r.stdout, err: r.stderr }; };
const has = (c) => spawnSync(c, ['-version']).status === 0;
if (!has('ffmpeg') || !has('ffprobe')) { console.log('SKIP: ffmpeg/ffprobe assenti'); process.exit(0); }
const u8src = (b) => ({ size: b.length, read: (o, l) => b.subarray(o, o + l) });
const moovOf = async (b) => { const l = await locateMoov(async (o, n) => b.subarray(o, o + n), b.length); return { off: l.offset, moov: b.slice(l.offset, l.offset + l.size) }; };
const entryKids = (m) => { const sd = findBox(m, ['moov', videoTrak, 'mdia', 'minf', 'stbl', 'stsd']); return childBoxes(m, childBoxes(m, sd)[0]).map((b) => b.type); };
const hex = (a) => a.map((b) => Buffer.from(b).toString('hex'));

const tmp = mkdtempSync(join(tmpdir(), 'fcv-pqmov-'));
try {
  // 1. sorgente sintetica PQ (dimensioni da registrazione dello schermo, scalate: 440×956, 60 fps, 1 s)
  const raw = join(tmp, 'raw.mp4'), src = join(tmp, 'src.mp4'), out = join(tmp, 'out.mov');
  run('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=s=440x956:r=60:d=1', '-f', 'lavfi', '-i', 'sine=f=440:d=1:sample_rate=44100',
    '-c:v', 'libx265', '-pix_fmt', 'yuv420p10le', '-preset', 'ultrafast', '-x265-params', 'log-level=error:keyint=30:colorprim=bt2020:transfer=smpte2084:colormatrix=bt2020nc',
    '-tag:v', 'hvc1', '-c:a', 'aac', '-b:a', '128k', '-shortest', raw]);
  // mdcv (1000 / 0.0005 nit, primarie BT.2020 G/B/R + D65) e clli (MaxCLL 100, MaxFALL 0) come nei file ReplayKit
  const mdcv = makeBox('mdcv', Uint8Array.from([0x21, 0x34, 0x9b, 0xaa, 0x19, 0x96, 0x08, 0xfc, 0x8a, 0x48, 0x39, 0x08, 0x3d, 0x13, 0x40, 0x42, 0x00, 0x98, 0x96, 0x80, 0x00, 0x00, 0x00, 0x05]));
  const clli = makeBox('clli', Uint8Array.from([0x00, 0x64, 0x00, 0x00]));
  { const rb = readFileSync(raw), { prefixLength, moov } = await rewriteMoov(rb, (m) => insertVideoEntryBoxes(m, [mdcv, clli]));
    writeFileSync(src, Buffer.concat([rb.subarray(0, prefixLength), moov])); }
  const sb = readFileSync(src), { moov: srcMoov } = await moovOf(sb);
  const srcHdr = videoEntryBoxes(srcMoov);
  assert.deepEqual(hex(srcHdr), hex([mdcv, clli]), 'sorgente: mdcv/clli');
  assert.ok((await validateMovFile(u8src(sb))).ok, 'sorgente valida');

  // 2. catena dell'app, ramo hdr + PQ
  const sIn = new MB.Input({ source: new MB.BufferSource(sb), formats: MB.ALL_FORMATS });
  const vt = await sIn.getPrimaryVideoTrack(), at = await sIn.getPrimaryAudioTrack();
  const dc = await vt.getDecoderConfig();
  const CP = colorPlan('hdr', dc.colorSpace, { scaled: true });
  assert.equal(CP.kind, 'pq'); assert.equal(CP.hdrBoxes, true);
  const desc0 = new Uint8Array(dc.description);
  const lv = fixHevcLevel(dc.codec, desc0, Math.max(hevcLevel(440, 956, 60), 123));
  const vcfg = { codec: lv.codec, codedWidth: 440, codedHeight: 956, description: patchHvcC(lv.hvcC, CP.vui), colorSpace: { ...CP.cs } };
  const target = new MB.BufferTarget();
  const output = new MB.Output({ format: new MB.MovOutputFormat({ fastStart: false, metadataFormat: 'mdta' }), target });
  const vs = new MB.EncodedVideoPacketSource('hevc'); output.addVideoTrack(vs);
  const as = new MB.EncodedAudioPacketSource('aac'); output.addAudioTrack(as);
  output.setMetadataTags({ raw: { 'com.apple.quicktime.software': 'test' }, creationTime: new Date(0) });
  await output.start();
  let first = true, nV = 0;
  for await (const p of new MB.EncodedPacketSink(vt).packets()) { await vs.add(new MB.EncodedPacket(stripParameterSets(p.data), p.type, p.timestamp, p.duration), first ? { decoderConfig: vcfg } : undefined); first = false; nV++; }
  const ac = await at.getDecoderConfig(); first = true;
  for await (const p of new MB.EncodedPacketSink(at).packets()) { if (p.timestamp < 0) continue; await as.add(p, first ? { decoderConfig: ac } : undefined); first = false; }
  vs.close(); as.close(); await output.finalize();
  const mb = new Uint8Array(target.buffer);
  let changes = [];
  const { prefixLength, moov } = await rewriteMoov(mb, (m) => { const r = finishMoov(srcMoov, m, { entryBoxes: srcHdr, quickTime: true, audioCopied: true, fallbackMs: 0,
    strings: { 'com.apple.quicktime.displayname': 'test · PQ', 'com.apple.quicktime.description': 'finally-compress-video test · HDR PQ 10 bit' } }); changes = r.changes; return r.moov; });
  const head = mb.slice(0, prefixLength), ft = sourceFtypPatch(sb.subarray(0, 64), head.subarray(0, 64));
  if (ft) head.set(ft, 0);
  const finalMoov = addPassthroughTracks(moov, readPassthrough(srcMoov), []).moov;
  const ob = Buffer.concat([head, finalMoov]); writeFileSync(out, ob);
  assert.ok(changes.some((c) => /^video:/.test(c)), 'alignToQuickTime applicato');

  // 3. struttura e decodifica
  const vr = await validateMovFile(u8src(ob));
  assert.ok(vr.ok, 'validatore: ' + vr.errors.join(' · '));
  assert.deepEqual(vr.info.top, ['ftyp', 'mdat', 'moov']);
  const pr = spawnSync('ffprobe', ['-v', 'error', '-show_streams', '-show_format', out], { encoding: 'utf8' });
  assert.equal(pr.status, 0); assert.equal(pr.stderr.trim(), '', 'ffprobe -v error: ' + pr.stderr);
  const dec = run('ffmpeg', ['-v', 'error', '-i', out, '-f', 'null', '-']);
  assert.equal(dec.err.trim(), '', 'ffmpeg -v error: ' + dec.err);
  const vs0 = JSON.parse(run('ffprobe', ['-v', 'error', '-of', 'json', '-select_streams', 'v:0', '-show_streams', out]).out).streams[0];
  assert.equal(vs0.codec_tag_string, 'hvc1'); assert.equal(vs0.profile, 'Main 10'); assert.equal(vs0.color_transfer, 'smpte2084'); assert.equal(vs0.color_primaries, 'bt2020');
  const sd = (vs0.side_data_list || []).map((d) => d.side_data_type).join(',');
  assert.match(sd, /Mastering display/i, 'side data mdcv'); assert.match(sd, /Content light/i, 'side data clli');
  const { moov: om } = await moovOf(ob);
  assert.deepEqual(hex(videoEntryBoxes(om)), hex(srcHdr), 'mdcv/clli identici alla sorgente');
  const kids = entryKids(om);
  assert.ok(kids.indexOf('colr') >= 0 && kids.indexOf('colr') < kids.indexOf('mdcv') && kids.indexOf('mdcv') < kids.indexOf('clli') && kids[0] === 'hvcC', 'ordine hvcC … colr … mdcv clli: ' + kids.join(' '));
  // 4. l'app rilegge il file come ingresso
  const rIn = new MB.Input({ source: new MB.BufferSource(ob), formats: MB.ALL_FORMATS });
  const rv = await rIn.getPrimaryVideoTrack(); const rdc = await rv.getDecoderConfig();
  assert.equal(rdc.colorSpace.transfer, 'pq'); let n = 0; for await (const _ of new MB.EncodedPacketSink(rv).packets()) n++;
  assert.equal(n, nV, 'pacchetti video riletti');
  console.log(`ok PQ MOV: ${kids.join(' ')} · ${nV} fotogrammi · ffprobe/ffmpeg puliti · validatore ✓`);

  // 5. il validatore riconosce i guasti tipici di un moov riscritto male
  const mo = om.slice(), sdB = findBox(mo, ['moov', videoTrak, 'mdia', 'minf', 'stbl', 'stsd']);
  const bad = (f) => { const c = mo.slice(); f(c); return validateMoov(c, [{ from: 0, to: 1e12 }]).errors; };
  assert.match(bad((c) => { c[sdB.start + 15] = 2; }).join(), /entry_count 2/, 'stsd entry_count');
  const md = (() => { const ent = childBoxes(mo, sdB)[0]; return childBoxes(mo, ent).find((b) => b.type === 'mdcv'); })();
  assert.match(bad((c) => { c[md.start + 3] = 36; }).join(), /mdcv|sporge/, 'mdcv di dimensione sbagliata');
  const ent = childBoxes(mo, sdB)[0];
  assert.match(bad((c) => { c[ent.start + 3] += 4; }).join(), /sporge|coda/, 'hvc1 con size non aggiornata');
  // chunk fuori dal mdat (offset non ricalcolati dopo uno spostamento)
  const mdat = (() => { let o = 0; while (o < ob.length) { const s = ob.readUInt32BE(o), t = ob.toString('latin1', o + 4, o + 8); if (t === 'mdat') return { from: o + 8, to: o + s }; o += s; } })();
  const shifted = validateMoov(om, [{ from: mdat.from + 4096, to: mdat.to + 4096 }]).errors;
  assert.ok(shifted.some((e) => /fuori da ogni mdat/.test(e)), 'chunk fuori dal mdat');
  // NAL del campione: SEI prefisso dopo la slice, lunghezza oltre il campione
  const nal = (t, n) => { const b = new Uint8Array(4 + n); b[3] = n; b[4] = t << 1; b[5] = 1; return b; };
  const cat = (...a) => Uint8Array.from(a.flatMap((x) => [...x]));
  assert.deepEqual(checkHevcSample(cat(nal(39, 6), nal(19, 10))), []);
  assert.match(checkHevcSample(cat(nal(19, 10), nal(39, 6))).join(), /tipo 39 dopo la prima slice/);
  assert.match(checkHevcSample(cat(nal(19, 10)).subarray(0, 12)).join(), /NAL a 0/);
  console.log('ok validatore: entry_count, mdcv, size del padre, chunk fuori dal mdat, NAL fuori posto riconosciuti');
} finally { if (!process.env.KEEP) rmSync(tmp, { recursive: true, force: true }); else console.log(tmp); }
console.log('pqmov: OK');
