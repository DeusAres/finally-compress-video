// Scelta del contenitore «Auto» (v0.42.4): ftyp della sorgente → MOV / MP4.
import assert from 'node:assert/strict';
import { resolveContainer } from './mp4-post.js';
const ft = (brand) => { const b = new Uint8Array(24); b.set([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70]); b.set([...brand].map((c) => c.charCodeAt(0)), 8); return b; };
assert.equal(resolveContainer('auto', ft('qt  ')).container, 'mov');
assert.equal(resolveContainer('auto', ft('isom')).container, 'mp4');
assert.equal(resolveContainer('auto', ft('mp42')).container, 'mp4');
assert.equal(resolveContainer('auto', ft('mp41')).container, 'mp4');
assert.equal(resolveContainer('auto', new Uint8Array(0)).container, 'mov');
assert.equal(resolveContainer('auto', new Uint8Array(24)).container, 'mov');
assert.equal(resolveContainer('mp4', ft('qt  ')).container, 'mp4');
assert.equal(resolveContainer('mov', ft('mp42')).container, 'mov');
console.log('container.test ok');
