// Test Node del pianificatore di «Confronta» v2 (v0.42.0): scelta del frame, stallo, seek che vince l'ultimo, riordino per pts.
// Uso: node app/lib/cmpsched.test.mjs
import assert from 'node:assert/strict';
const { createFrameQueue, pickPair, createClock, createPtsReorder, createSeeker, seekReady, covers } = await import('./cmpsched.js');

const D = 33333; // 30 fps
let open = 0;
const fr = (i, dur = D) => { open++; return { ts: i * D, dur, f: { i, closed: false, close() { if (!this.closed) { this.closed = true; open--; } } } }; };
const fill = (q, idx, floor) => { for (const i of idx) q.push(fr(i), floor); };

// 1) coda: ordinamento, doppioni, compressione sotto floor
{
  open = 0; const q = createFrameQueue();
  fill(q, [3, 1, 2, 2]); assert.deepEqual(q.items.map((x) => x.f.i), [1, 2, 3]); assert.equal(open, 3);
  fill(q, [0, 5], 2.5 * D); assert.deepEqual(q.items.map((x) => x.f.i), [2, 3, 5]); assert.equal(open, 3); // 0 e 1 chiusi, 2 resta (ultimo ≤ floor)
  assert.equal(q.idxLE(4 * D), 1); const it = q.take(1); assert.equal(it.f.i, 3); assert.equal(open, 2); it.f.close();
  q.clear(); assert.equal(open, 0);
  console.log('ok 1 coda');
}
// 2) scelta del paio: stesso pts per costruzione, hold, stallo (decoder indietro), fine
{
  open = 0; const C = createFrameQueue(), O = createFrameQueue(), H = D / 2;
  fill(C, [0, 1, 2, 3]); fill(O, [0, 1]);
  let r = pickPair(C, O, 1.2 * D, { half: H }); assert.equal(r.kind, 'show'); assert.equal(C.items[r.ci].f.i, 1); assert.equal(O.items[r.oi].f.i, 1);
  const cur = { c: C.take(r.ci), o: O.take(r.oi) }; assert.equal(cur.c.ts, cur.o.ts);
  assert.equal(pickPair(C, O, 1.6 * D, { half: H, cur }).kind, 'hold');
  // t = 2.1 frame: il compresso ha il 2, l'originale no → stallo (mai fuori sincrono)
  assert.equal(pickPair(C, O, 2.1 * D, { half: H, cur }).kind, 'stall');
  fill(O, [2]); r = pickPair(C, O, 2.1 * D, { half: H, cur }); assert.equal(r.kind, 'show'); assert.equal(O.items[r.oi].f.i, 2);
  // compresso indietro: ultimo frame vecchio che non copre t e niente dopo → stallo
  const C2 = createFrameQueue(); fill(C2, [5]); assert.equal(pickPair(C2, O, 7 * D, { half: H }).kind, 'stall');
  assert.equal(pickPair(C2, O, 7 * D, { half: H, eofC: true }).kind, 'stall'); // originale senza frame per 5
  // fine: compresso finito e coda vuota
  const C3 = createFrameQueue(); assert.equal(pickPair(C3, O, 9 * D, { half: H, eofC: true, cur }).kind, 'end');
  // pts che differiscono per arrotondamento (90 kHz) entro ½ frame: stesso frame
  const C4 = createFrameQueue(), O4 = createFrameQueue(); C4.push({ ts: 100000, dur: D, f: { close() {} } }); O4.push({ ts: 100011, dur: D, f: { close() {} } });
  r = pickPair(C4, O4, 110000, { half: H }); assert.equal(r.kind, 'show'); assert.equal(r.oi, 0);
  // seek prima del primo frame: si mostra il primo
  const C5 = createFrameQueue(), O5 = createFrameQueue(); C5.push({ ts: 5000, dur: D, f: { close() {} } }); O5.push({ ts: 5000, dur: D, f: { close() {} } });
  assert.equal(pickPair(C5, O5, 0, { half: H }).kind, 'show');
  console.log('ok 2 paio, hold, stallo, fine');
}
// 3) simulazione di riproduzione: per ogni rAF i due lati hanno lo stesso pts; decoder dell'originale lento → stalli, mai fuori sincrono
{
  open = 0; const C = createFrameQueue(), O = createFrameQueue(), H = D / 2, clk = createClock();
  let nc = 0, no = 0, cur = { c: null, o: null }, now = 0, stalls = 0, shownMax = -1;
  clk.play(now, 0);
  for (let step = 0; step < 400; step++) {
    now += 1000 / 60; // rAF a 60 Hz
    while (C.size < 6 && nc < 90) C.push(fr(nc++), cur.c?.ts ?? -Infinity);
    if (step % 3 !== 0) while (O.size < 6 && no < 90) O.push(fr(no++), cur.o?.ts ?? -Infinity); // l'originale arriva a singhiozzo
    const t = clk.now(now), r = pickPair(C, O, t, { half: H, cur, eofC: nc >= 90, eofO: no >= 90 });
    if (r.kind === 'show') {
      const c = C.take(r.ci), o = r.oi >= 0 ? O.take(r.oi) : cur.o;
      if (cur.c && cur.c !== c) cur.c.f.close(); if (cur.o && cur.o !== o) cur.o.f.close();
      cur = { c, o }; assert.ok(Math.abs(c.ts - o.ts) <= H, `paio fuori sincrono a ${t}`); assert.ok(c.ts > shownMax); shownMax = c.ts;
    } else if (r.kind === 'stall') { stalls++; clk.hold(now, Math.min(t, (cur.c ? cur.c.ts + cur.c.dur : 0))); }
    else if (r.kind === 'end') break;
  }
  assert.equal(cur.c.f.i, 89); assert.ok(stalls >= 0);
  C.clear(); O.clear(); cur.c.f.close(); cur.o.f.close(); assert.equal(open, 0, 'frame non chiusi');
  console.log(`ok 3 riproduzione simulata (stalli ${stalls}, nessun frame aperto)`);
}
// 4) orologio
{
  const c = createClock(); c.play(1000, 0); assert.equal(c.now(1100), 100000); c.pause(1200); assert.equal(c.now(5000), 200000);
  c.play(0, 0); c.hold(50, 10000); assert.equal(c.now(60), 20000);
  console.log('ok 4 orologio');
}
// 5) riordino: uscita fuori ordine → consegna in ordine di pts solo quando nessun pts minore è in attesa
{
  const ro = createPtsReorder(); for (const ts of [0, 3, 1, 2]) ro.fed(ts * D); // ordine di decodifica I P B B
  assert.deepEqual(ro.out(0, 'f0'), ['f0']); assert.deepEqual(ro.out(3 * D, 'f3'), []); assert.deepEqual(ro.out(D + 11, 'f1'), ['f1']);
  assert.deepEqual(ro.out(2 * D, 'f2'), ['f2', 'f3']);
  ro.fed(9 * D); ro.fed(8 * D); assert.deepEqual(ro.out(9 * D, 'f9'), []); assert.deepEqual(ro.flush(), ['f9']);
  console.log('ok 5 riordino per pts');
}
// 6) seek: un lavoro alla volta, vince l'ultimo; seekReady
{
  const ran = [], done = []; let active = 0, maxActive = 0;
  const sk = createSeeker(async (x) => { active++; maxActive = Math.max(maxActive, active); ran.push(x); await new Promise((r) => setTimeout(r, 5)); active--; }, (x) => done.push(x));
  sk.seek(1); sk.seek(2); sk.seek(3); await new Promise((r) => setTimeout(r, 1)); sk.seek(4); sk.seek(5);
  while (sk.busy) await new Promise((r) => setTimeout(r, 2));
  assert.deepEqual(ran, [1, 5]); assert.deepEqual(done, [5]); assert.equal(maxActive, 1);
  open = 0; const q = createFrameQueue(); fill(q, [3], 4 * D);
  assert.equal(seekReady(q, 4 * D, false), false); assert.equal(seekReady(q, 3.5 * D, false), true); fill(q, [5], 4 * D); assert.equal(seekReady(q, 4 * D, false), true);
  assert.ok(covers({ ts: 0, dur: D }, D / 2)); q.clear();
  console.log('ok 6 seek: ultimo vince, uno alla volta');
}
console.log('cmpsched: tutti ok');
