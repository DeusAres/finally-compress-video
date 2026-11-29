#!/usr/bin/env node
// Export completo dell'APP in modalità SDR / HDR8 (v0.38, app/lib/sdrpath.js) in Chromium (Playwright, WebGPU SwiftShader).
// Chromium non codifica HEVC: l'app ripiega su H.264 (riga «⚠️ … solo per prova» nel log) → si verifica la LOGICA (decoder,
// riordino, compute shader, scalatura, segmenti, mux), non il file HEVC. Campione: clip H.264 sintetica 1280×720 con B-frame.
// Uso: node tools/lab/sdr_app_test.mjs   (exit 0 = tutti gli scenari senza errori JS, stage «done», nome file atteso)
import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { playwright, startServer } from './probe_kit.mjs';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const tmp = mkdtempSync(join(tmpdir(), 'fcv-sdr-')), clip = join(tmp, 'clip_avc.mov'), clipPq = join(tmp, 'clip_pq.mov');
execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=30:duration=7', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=7',
  '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-bf', '2', '-g', '30', '-preset', 'veryfast', '-crf', '2', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709', '-c:a', 'aac', '-shortest', clip]);
// v0.39.4: stessa clip etichettata PQ BT.2020 (colr nclx 9/16/9) come le registrazioni dello schermo iPhone → shader PQ (u.tm 4) e VUI della sorgente
execFileSync('ffmpeg', ['-v', 'error', '-y', '-i', clip, '-c', 'copy', '-bsf:v', 'h264_metadata=colour_primaries=9:transfer_characteristics=16:matrix_coefficients=9', '-color_primaries', 'bt2020', '-color_trc', 'smpte2084', '-colorspace', 'bt2020nc', clipPq]);
const server = await startServer(REPO);
const browser = await playwright().chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required', '--enable-unsafe-webgpu', '--enable-features=Vulkan', '--use-angle=swiftshader', '--use-webgpu-adapter=swiftshader'] });
// v0.39.4: HDR8 di una sorgente SDR → «_8bit» (colore della sorgente); sorgente PQ → SDR con lo shader PQ, HDR8 etichettato PQ
const SCEN = [{ mode: 'sdr', res: 'orig', tag: '_SDR_' }, { mode: 'sdr', res: 480, tag: '_SDR_480p_' }, { mode: 'hdr8', res: 'orig', tag: '_8bit_' }, { mode: 'hdr8', res: 540, tag: '_8bit_540p_' },
  { mode: 'sdr', res: 480, tag: '_SDR_480p_', src: clipPq, logRe: /PQ → EOTF ST 2084/ }, { mode: 'hdr8', res: 540, tag: '_HDR8_PQ_540p_', src: clipPq, logRe: /colore sorgente: PQ/ },
  // v0.40 «prove in parallelo» (settings.trialPipe): prova k+1 accanto alla codifica k, seconda istanza del decoder sorgente
  { mode: 'sdr', res: 'orig', tag: '_SDR_', pipe: true, logRe: /prove in parallelo: attive[\s\S]*prove in parallelo: \d+ prove/ }, { mode: 'hdr8', res: 540, tag: '_8bit_540p_', pipe: true, logRe: /prove in parallelo: attive[\s\S]*prove in parallelo: \d+ prove/ }];
// SCEN_ONLY=pipe → solo gli scenari con la pipeline
if (process.env.SCEN_ONLY === 'pipe') SCEN.splice(0, SCEN.length, ...SCEN.filter((x) => x.pipe));
let fail = 0;
for (const sc of SCEN) {
  const page = await (await browser.newContext()).newPage(), errors = [];
  page.on('pageerror', (e) => errors.push(e.message)); page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  await page.goto(server.base); await page.waitForSelector('[data-ref="go"]');
  await page.setInputFiles('[data-ref="input"]', sc.src || clip);
  await page.waitForFunction(() => document.querySelector('[data-ref="go"]')?.disabled === false, null, { timeout: 30000 }); // v0.39: fDur non c'è più
  await page.evaluate(({ mode, res, pipe }) => {
    const set = (sel, v) => { const e = document.querySelector(sel); if (!e) return false; e.checked = v; e.dispatchEvent(new Event('change', { bubbles: true })); return true; };
    set('input[name="fcv-mode"]', mode !== 'sdr'); if (mode === 'hdr8') set('input[name="fcv-bits"]', false);
    set('input[name="fcv-trialpipe"]', !!pipe);
  }, sc);
  if (sc.res !== 'orig') { // v0.39: la risoluzione è un cursore (fcv-resrail): si sceglie con le frecce, i radio sono solo lo stato
    await page.waitForTimeout(200); await page.focus('.fcv-resrail');
    for (let i = 0; i < 9 && (await page.evaluate(() => document.querySelector('input[name="fcv-res"]:checked')?.value)) !== String(sc.res); i++) await page.keyboard.press('ArrowRight');
  }
  await page.waitForTimeout(300); await page.click('[data-ref="go"]');
  const t0 = Date.now();
  await page.waitForFunction(() => ['done', 'error'].includes(document.querySelector('#app').dataset.stage) && document.querySelector('#app').dataset.busy === 'false', null, { timeout: 300000 }).catch(() => {});
  const stage = await page.$eval('#app', (r) => r.dataset.stage), log = await page.evaluate(() => [...document.querySelectorAll('[data-ref="log"] div')].map((d) => d.textContent).join('\n'));
  const file = (log.match(/file: (\S+)/) || [])[1] || '', pick = (re) => (re.global ? (log.match(re) || []).map((l) => l.slice(0, 260)).join('\n     ') : (log.match(re) || [])[0] || '');
  const ok = stage === 'done' && !errors.length && file.includes(sc.tag) && (!sc.logRe || sc.logRe.test(log));
  console.log(`${ok ? 'OK ' : 'KO '} ${sc.mode}${sc.src ? ' PQ' : ''}${sc.pipe ? ' pipeline' : ''} res ${sc.res}: stage ${stage}, ${((Date.now() - t0) / 1000).toFixed(1)} s, ${file}`);
  for (const re of [/(SDR|HDR8): \d+ frame all'encoder[^\n]*/, /riduzione (SDR|HDR8): [^\n]*/, /encoder (SDR|HDR8): [^\n]*/, /segmento \d+: reale[^\n]*/, /prove per scena completate[^\n]*/, /prove: bitrate medio[^\n]*/, /già leggero[^\n]*/, /luma[^\n]*autotest[^\n]*|autotest[^\n]*/, /COMPRESSIONE[^\n]*/, /prove in parallelo[^\n]*/g, /colore sorgente[^\n]*/, /SDR: PQ[^\n]*/]) { const l = pick(re); if (l) console.log('     ' + (re.global ? l : l.slice(0, 220))); }
  if (!ok) { fail++; console.log('     errori JS:', errors, '\n' + log.split('\n').slice(-25).join('\n')); }
  await page.context().close();
}
await browser.close(); server.close?.();
console.log(fail ? `FALLITI ${fail}/${SCEN.length}` : 'TUTTI OK'); process.exit(fail ? 1 : 0);
