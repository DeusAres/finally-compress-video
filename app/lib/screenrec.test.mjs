// Run: node app/lib/screenrec.test.mjs   (needs ffmpeg/ffprobe with libx265)
// v0.39.6: registrazione dello schermo iPhone (sorgente MP4 ReplayKit) → uscita MOV. Campione sintetico che ne riproduce
// la forma: 1320×2868 (non multiplo di 16: coded 1328×2880 con conformance window), VFR con un buco da ~125 ms, timescale 600,
// tkhd flags 0x1 come i file ReplayKit. Pipeline: pacchetti → Mediabunny MovOutputFormat → rewriteMoov(finishMoov quickTime).
// Controlli: traccia video «in movie/preview/poster» (tkhd flags 0xf, causa dello scorrimento impazzito su iPhone in v0.39.5),
// dimensioni tkhd = sample entry = SPS ritagliato, niente tapt inventato, tempi VFR e keyframe identici alla sorgente,
// mdhd = somma di stts, decodifica pulita.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as MB from '../../vendor/mediabunny-1.65.1.min.mjs';
import { locateMoov, parseBoxes, childBoxes, findBox, videoTrak } from './dovi.js';
import { rewriteMoov, finishMoov } from './mp4-post.js';

const run = (cmd, args) => { const r = spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 1 << 28 }); assert.equal(r.status, 0, cmd + ' ' + args.join(' ') + '\n' + r.stderr); return { out: r.stdout, err: r.stderr }; };
const probe = (f, args) => JSON.parse(run('ffprobe', ['-v', 'error', '-of', 'json', ...args, f]).out);
const u32 = (b, o) => ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
const moovOf = async (u8) => { const l = await locateMoov(async (o, n) => u8.subarray(o, o + n), u8.length); return u8.slice(l.offset, l.offset + l.size); };
const vtkhd = (m) => findBox(m, ['moov', videoTrak, 'tkhd']);
const tkFlags = (m) => { const t = vtkhd(m); return u32(m, t.start + 8) & 0xffffff; };
const tkDims = (m) => { const t = vtkhd(m), p = t.start + 8 + (m[t.start + 8] === 1 ? 88 : 76); return [u32(m, p) / 65536, u32(m, p + 4) / 65536]; };

const tmp = mkdtempSync(join(tmpdir(), 'fcv-screenrec-'));
try {
  const W = 1320, H = 2868, N = 24, src = join(tmp, 'src.mp4'), out = join(tmp, 'out.mov');
  // VFR: periodo 1/60 s, buco di 7 periodi (~133 ms) dopo il frame 8 e di 1 dopo il 15; keyframe ogni 12 frame (come ReplayKit, ~1 s)
  run('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', `testsrc2=size=${W}x${H}:rate=60`, '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100',
    '-frames:v', String(N), '-t', '0.6', '-vf', "setpts='(N+6*gte(N,9)+1*gte(N,16))/60/TB'", '-fps_mode', 'passthrough',
    '-c:v', 'libx265', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-x265-params', 'keyint=12:min-keyint=12:bframes=0:scenecut=0:log-level=error', '-tag:v', 'hvc1',
    '-video_track_timescale', '600', '-c:a', 'aac', '-shortest', src]);
  // tkhd flags 0x1 come le registrazioni dello schermo iPhone (ffmpeg scrive 0x3)
  const srcBytes = new Uint8Array(readFileSync(src)), srcMoov = await moovOf(srcBytes);
  srcMoov[vtkhd(srcMoov).start + 11] = 0x1;
  assert.equal(tkFlags(srcMoov), 0x1);

  // mux dell'app: Mediabunny MOV, moov in coda
  const input = new MB.Input({ source: new MB.BufferSource(srcBytes), formats: MB.ALL_FORMATS });
  const vt = await input.getPrimaryVideoTrack(), at = await input.getPrimaryAudioTrack();
  const target = new MB.BufferTarget();
  const output = new MB.Output({ format: new MB.MovOutputFormat({ fastStart: false, metadataFormat: 'mdta' }), target });
  const vs = new MB.EncodedVideoPacketSource('hevc'); output.addVideoTrack(vs);
  const as = new MB.EncodedAudioPacketSource('aac'); output.addAudioTrack(as);
  await output.start();
  let first = true; const vc = await vt.getDecoderConfig();
  for await (const p of new MB.EncodedPacketSink(vt).packets()) { await vs.add(p, first ? { decoderConfig: vc } : undefined); first = false; }
  first = true; const ac = await at.getDecoderConfig();
  for await (const p of new MB.EncodedPacketSink(at).packets()) { if (p.timestamp < 0) continue; await as.add(p, first ? { decoderConfig: ac } : undefined); first = false; }
  vs.close(); as.close(); await output.finalize();
  const muxed = new Uint8Array(target.buffer);
  const { prefixLength, moov } = await rewriteMoov(muxed, (m) => finishMoov(srcMoov, m, { quickTime: true, audioCopied: true }).moov);
  const outBytes = new Uint8Array(prefixLength + moov.length); outBytes.set(muxed.subarray(0, prefixLength)); outBytes.set(moov, prefixLength);
  writeFileSync(out, outBytes);

  // 1. tkhd flags: sorgente MP4 0x1 → MOV 0xf (enabled, in movie, in preview, in poster); sorgente già QuickTime → invariati
  assert.equal(tkFlags(moov), 0xf, 'video tkhd flags');
  const mov3 = srcMoov.slice(); mov3[vtkhd(mov3).start + 11] = 0x3;
  assert.equal(tkFlags(finishMoov(mov3, await moovOf(muxed), { quickTime: true }).moov), 0x3, 'flags QuickTime della sorgente copiati');
  // 2. dimensioni non multiple di 16: tkhd = sample entry = SPS con conformance window; nessun tapt (la sorgente non lo ha)
  const v = probe(out, ['-select_streams', 'v', '-show_streams']).streams[0];
  assert.deepEqual([v.width, v.height, v.coded_width, v.coded_height], [W, H, 1328, 2880], 'SPS: coded 1328×2880, ritaglio 1320×2868');
  assert.deepEqual(tkDims(moov), [W, H], 'tkhd');
  const ent = childBoxes(moov, findBox(moov, ['moov', videoTrak, 'mdia', 'minf', 'stbl', 'stsd']))[0];
  assert.deepEqual([(moov[ent.start + 32] << 8) | moov[ent.start + 33], (moov[ent.start + 34] << 8) | moov[ent.start + 35]], [W, H], 'sample entry');
  assert.equal(findBox(moov, ['moov', videoTrak, 'tapt']), null, 'tapt non inventato');
  // 3. VFR: tempi e durate dei pacchetti e keyframe identici alla sorgente; mdhd = somma delle durate stts
  const pk = (f) => probe(f, ['-select_streams', 'v', '-show_entries', 'packet=pts_time,duration_time,flags']).packets.map((p) => [+(+p.pts_time).toFixed(4), +(+p.duration_time).toFixed(4), p.flags[0]]);
  const ps = pk(src), po = pk(out);
  assert.equal(po.length, N); assert.deepEqual(po, ps, 'tempi VFR/keyframe');
  assert.ok(ps.some((p) => p[1] > 0.1), 'campione con buco VFR > 100 ms');
  assert.equal(po.filter((p) => p[2] === 'K').length, 2, 'stss: keyframe 0 e 12');
  const md = findBox(moov, ['moov', videoTrak, 'mdia', 'mdhd']), mts = u32(moov, md.start + 20), mdur = u32(moov, md.start + 24);
  const stts = findBox(moov, ['moov', videoTrak, 'mdia', 'minf', 'stbl', 'stts']); let sum = 0;
  for (let i = 0, n = u32(moov, stts.start + 12); i < n; i++) sum += u32(moov, stts.start + 16 + 8 * i) * u32(moov, stts.start + 20 + 8 * i);
  assert.equal(mdur, sum, 'mdhd = somma stts'); assert.ok(Math.abs(sum / mts - (ps.at(-1)[0] + ps.at(-1)[1])) < 1e-3, 'durata video');
  // 4. decodifica pulita
  assert.equal(run('ffmpeg', ['-v', 'error', '-i', out, '-f', 'null', '-']).err.trim(), '', 'decodifica');
  assert.equal(parseBoxes(outBytes).at(-1).type, 'moov');
  console.log(`ok screenrec: ${W}×${H} (coded ${v.coded_width}×${v.coded_height}), ${N} frame VFR, tkhd flags 0x1 → 0x${tkFlags(moov).toString(16)}`);
} finally { rmSync(tmp, { recursive: true, force: true }); }
console.log('screenrec: tutti ok');
