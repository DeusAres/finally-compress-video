// Writer ZIP «store» (zip.js): CRC-32 noto, archivio valido per `unzip -t` (se presente) e contenuto identico all'estrazione.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createZip, crc32 } from './zip.js';

assert.equal(crc32(new TextEncoder().encode('123456789')), 0xcbf43926);
assert.equal(crc32(new Uint8Array(0)), 0);
// a pezzi = intero
const big = new Uint8Array(300000).map((_, i) => (i * 31 + 7) & 255);
assert.equal(crc32(big.subarray(100000), crc32(big.subarray(0, 100000))), crc32(big));

const parts = []; const z = createZip({ write: (u8) => { parts.push(Buffer.from(u8)); } });
const meta = JSON.stringify({ v: 'àè', n: 1 });
await z.add('meta.json', meta); await z.add('clip1/orig.mp4', big); await z.add('vuoto.bin', new Uint8Array(0));
const total = await z.finish(), buf = Buffer.concat(parts);
assert.equal(total, buf.length);
assert.equal(buf.readUInt32LE(buf.length - 22), 0x06054b50);
assert.equal(buf.readUInt16LE(buf.length - 12), 3);
await assert.rejects(() => z.add('x', 'y'));

let hasUnzip = true; try { execFileSync('unzip', ['-v'], { stdio: 'ignore' }); } catch { hasUnzip = false; }
const d = mkdtempSync(join(tmpdir(), 'fcv-zip-'));
try {
  const f = join(d, 't.zip'); writeFileSync(f, buf);
  if (hasUnzip) {
    const out = execFileSync('unzip', ['-t', f]).toString(); assert.match(out, /No errors detected/);
    execFileSync('unzip', ['-q', '-o', f, '-d', join(d, 'x')]);
    assert.equal(readFileSync(join(d, 'x', 'meta.json'), 'utf8'), meta);
    assert.ok(Buffer.from(big).equals(readFileSync(join(d, 'x', 'clip1', 'orig.mp4'))));
  } else {
    execFileSync('python3', ['-I', '-c', 'import sys,zipfile; z=zipfile.ZipFile(sys.argv[1]); assert z.testzip() is None', f]);
  }
} finally { rmSync(d, { recursive: true, force: true }); }
console.log(`zip ok${hasUnzip ? ' (unzip -t)' : ' (python zipfile)'}`);
