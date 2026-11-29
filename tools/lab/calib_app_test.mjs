#!/usr/bin/env node
// «Taratura» (v0.41) in Chromium (Playwright, WebGPU SwiftShader): tasto in Opzioni avanzate → bundle ZIP scaricato (ripiego
// della share sheet) → unzip -t → tools/lab/calib_ingest.py (VMAF vero vs stima; DB temporaneo, non quello del repo).
// Chromium non codifica HEVC: l'app ripiega su H.264 (segnato nel meta.json come h264Fallback) → si verifica la LOGICA.
// Uso: node tools/lab/calib_app_test.mjs [--keep]   (exit 0 = bundle valido e letto dallo script per ogni scenario)
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { playwright, startServer } from './probe_kit.mjs';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const tmp = mkdtempSync(join(tmpdir(), 'fcv-calib-')), clip = join(tmp, 'clip_avc.mov'), clipPq = join(tmp, 'clip_pq.mov');
execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=30:duration=10', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-bf', '2', '-g', '30',
  '-preset', 'veryfast', '-crf', '12', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709', clip]);
execFileSync('ffmpeg', ['-v', 'error', '-y', '-i', clip, '-c', 'copy', '-bsf:v', 'h264_metadata=colour_primaries=9:transfer_characteristics=16:matrix_coefficients=9', '-color_primaries', 'bt2020', '-color_trc', 'smpte2084', '-colorspace', 'bt2020nc', clipPq]);
const server = await startServer(REPO);
const browser = await playwright().chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required', '--enable-unsafe-webgpu', '--enable-features=Vulkan', '--use-angle=swiftshader', '--use-webgpu-adapter=swiftshader'] });
const SCEN = [{ mode: 'sdr', src: clip, name: 'SDR da SDR' }, { mode: 'sdr', src: clipPq, name: 'SDR da PQ' }];
let fail = 0;
for (const [k, sc] of SCEN.entries()) {
  const page = await (await browser.newContext({ acceptDownloads: true })).newPage(), errors = [];
  page.on('pageerror', (e) => errors.push(e.message)); page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  await page.goto(server.base); await page.waitForSelector('[data-ref="go"]');
  await page.setInputFiles('[data-ref="input"]', sc.src);
  await page.waitForFunction(() => document.querySelector('[data-ref="go"]')?.disabled === false, null, { timeout: 30000 });
  await page.evaluate(({ mode }) => { const e = document.querySelector('input[name="fcv-mode"]'); e.checked = mode !== 'sdr'; e.dispatchEvent(new Event('change', { bubbles: true })); document.querySelector('.fcv-adv').open = true; }, sc);
  await page.waitForFunction(() => document.querySelector('[data-ref="calibBtn"]')?.disabled === false && /previsti/.test(document.querySelector('[data-ref="calibTxt"]').textContent), null, { timeout: 20000 });
  const pre = await page.$eval('[data-ref="calibTxt"]', (e) => e.textContent);
  const t0 = Date.now(); await page.click('[data-ref="calibBtn"]');
  await page.waitForFunction(() => document.querySelector('#app').dataset.busy === 'false' && (!document.querySelector('[data-ref="calibShare"]').hidden || document.querySelector('[data-ref="calibTxt"]').dataset.kind === 'bad'), null, { timeout: 300000 }).catch(() => {});
  const txt = await page.$eval('[data-ref="calibTxt"]', (e) => e.textContent), log = await page.evaluate(() => [...document.querySelectorAll('[data-ref="log"] div')].map((d) => d.textContent).join('\n'));
  let ok = false, zip = '', ing = '';
  if (await page.$eval('[data-ref="calibShare"]', (e) => !e.hidden)) {
    const [dl] = await Promise.all([page.waitForEvent('download'), page.click('[data-ref="calibShare"]')]);
    zip = join(tmp, `b${k}_${dl.suggestedFilename()}`); await dl.saveAs(zip);
    try {
      execFileSync('unzip', ['-tq', zip]);
      ing = execFileSync('python3', ['-I', join(REPO, 'tools/lab/calib_ingest.py'), zip, '--db', join(tmp, 'db.csv'), '--include-test'], { encoding: 'utf8' });
      ok = !errors.length && /correzione per tipo/.test(ing);
    } catch (e) { ing = String(e.stdout || '') + String(e.stderr || e.message); }
  }
  console.log(`${ok ? 'OK ' : 'KO '} ${sc.name}: ${((Date.now() - t0) / 1000).toFixed(1)} s · ${zip ? (statSync(zip).size / 1048576).toFixed(1) + ' MB' : 'nessun bundle'}\n     prima: ${pre}\n     dopo: ${txt}`);
  for (const re of [/TARATURA [^\n]*/g, /clip\d \d+ Mbps: [^\n]*/g]) for (const l of log.match(re) || []) console.log('     ' + l.slice(0, 240));
  if (ing) console.log(ing.split('\n').map((l) => '   | ' + l).join('\n'));
  if (!ok) { fail++; console.log('     errori JS:', errors, '\n' + log.split('\n').slice(-20).join('\n')); }
  await page.context().close();
}
await browser.close(); server.close?.();
if (!process.argv.includes('--keep')) rmSync(tmp, { recursive: true, force: true }); else console.log('file in', tmp);
console.log(fail ? `FALLITI ${fail}/${SCEN.length}` : 'TUTTI OK'); process.exit(fail ? 1 : 0);
