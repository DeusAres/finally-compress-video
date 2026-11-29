// Run: node app/lib/dates.test.mjs (needs ffmpeg/ffprobe). v0.39.7: MOV sintetico SENZA com.apple.quicktime.creationdate ->
// l'uscita (finishMoov) mantiene creation_time di mvhd/tkhd/mdhd della sorgente e scrive la chiave creationdate.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { locateMoov } from './dovi.js';
import { finishMoov, rewriteMoov } from './mp4-post.js';

const run = (a, args) => { const r = spawnSync(a, args, { encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout; };
const rd = (b) => ({ size: b.length, read: async (o, l) => b.subarray(o, o + l) });
const moovOf = async (b) => { const r = rd(b), l = await locateMoov(r.read, r.size); return (await r.read(l.offset, l.size)).slice(); };
const tmp = mkdtempSync(join(tmpdir(), 'dates-'));
try {
  const mk = (name, ct, extra = []) => { const f = join(tmp, name);
    run('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=64x64:rate=10:duration=1', '-f', 'lavfi', '-i', 'sine=d=1', '-c:v', 'libx265', '-tag:v', 'hvc1', '-c:a', 'aac', '-shortest', ...(ct ? ['-metadata', `creation_time=${ct}`] : []), ...extra, '-f', 'mov', f]); return f; };
  const src = mk('src.mov', '2026-11-29T01:49:58Z', ['-metadata:s:v', 'creation_time=2026-11-29T01:49:58Z', '-metadata:s:a', 'creation_time=2026-11-29T01:49:58Z', '-movflags', 'use_metadata_tags']);
  const out = mk('out.mov', '2030-01-01T00:00:00Z', ['-metadata:s:v', 'creation_time=2030-01-01T00:00:00Z', '-metadata:s:a', 'creation_time=2030-01-01T00:00:00Z']);
  const srcMoov = await moovOf(readFileSync(src)), ob = new Uint8Array(readFileSync(out));
  const tags = (f) => JSON.parse(run('ffprobe', ['-v', 'error', '-of', 'json', '-show_entries', 'format_tags:stream_tags', f]));
  assert.ok(!JSON.stringify(tags(src)).includes('quicktime.creationdate'));
  for (const [name, fb, expect] of [['sorgente', 0, '2026-11-29T01:49:58Z'], ['fallback', 1764380000000, '2026-11-29T01:49:58Z']]) {
    const { prefixLength, moov } = await rewriteMoov(rd(ob), (m) => finishMoov(srcMoov, m, { fallbackMs: fb }).moov);
    const f = join(tmp, name + '.mov'); const buf = new Uint8Array(prefixLength + moov.length); buf.set(ob.subarray(0, prefixLength)); buf.set(moov, prefixLength);
    (await import('node:fs')).writeFileSync(f, buf);
    const t = tags(f), all = JSON.stringify(t);
    assert.equal(t.format.tags.creation_time.replace(/\.0+Z$/, 'Z'), expect, 'mvhd');
    for (const s of t.streams) assert.equal(s.tags.creation_time.replace(/\.0+Z$/, 'Z'), expect, 'trak ' + s.index);
    assert.equal(t.format.tags['com.apple.quicktime.creationdate'], expect, 'creationdate ' + all);
    run('ffmpeg', ['-v', 'error', '-i', f, '-f', 'null', '-']);
  }
  // sorgente senza data valida (0): usa File.lastModified
  const z = mk('zero.mov', null); const zMoov = await moovOf(readFileSync(z));
  const zeroed = zMoov.slice(); const ix = zeroed.findIndex((_, i) => String.fromCharCode(...zeroed.subarray(i, i + 4)) === 'mvhd'); zeroed.fill(0, ix + 8, ix + 16);
  const r = await rewriteMoov(rd(ob), (m) => finishMoov(zeroed, m, { fallbackMs: Date.UTC(2025, 5, 1, 12, 0, 0) }).moov);
  const f2 = join(tmp, 'z.mov'); const b2 = new Uint8Array(r.prefixLength + r.moov.length); b2.set(ob.subarray(0, r.prefixLength)); b2.set(r.moov, r.prefixLength);
  (await import('node:fs')).writeFileSync(f2, b2);
  assert.equal(tags(f2).format.tags['com.apple.quicktime.creationdate'], '2025-06-01T12:00:00Z');
  console.log('dates.test OK');
} finally { rmSync(tmp, { recursive: true, force: true }); }
