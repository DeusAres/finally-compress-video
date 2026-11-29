// v0.41 writer ZIP minimo, metodo «store» (nessuna compressione: i video sono già compressi), senza dipendenze.
// Ogni voce si scrive intera (dati già in memoria: CRC-32 calcolato prima dell'intestazione locale, niente data descriptor).
// Niente ZIP64: voci e archivio < 4 GB (il bundle di taratura è ~20 MB). Nomi in UTF-8 (flag 0x0800).
// sink.write(u8) riceve i byte in ordine (OPFS store, array di Blob parts, Buffer in Node).

const TABLE = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
/** CRC-32 (IEEE) di u8; crc = valore precedente per il calcolo a pezzi. */
export function crc32(u8, crc = 0) {
  let c = ~crc >>> 0;
  for (let i = 0; i < u8.length; i++) c = TABLE[(c ^ u8[i]) & 0xff] ^ (c >>> 8);
  return ~c >>> 0;
}
/** Data/ora MS-DOS (risoluzione 2 s, ora locale). */
export function dosTime(d = new Date()) {
  const y = Math.max(1980, d.getFullYear());
  return { time: (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1), date: ((y - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate() };
}
const LIMIT = 0xffffffff;

/** createZip(sink) → { add(name, data, {date}), finish() → byte totali }. data: Uint8Array | ArrayBuffer | string. */
export function createZip(sink) {
  const enc = new TextEncoder(), entries = []; let pos = 0, done = false;
  const put = async (u8) => { await sink.write(u8); pos += u8.length; };
  return {
    get size() { return pos; },
    async add(name, data, { date = new Date() } = {}) {
      if (done) throw new Error('zip: archivio già chiuso');
      const nm = enc.encode(name), body = typeof data === 'string' ? enc.encode(data) : data instanceof Uint8Array ? data : new Uint8Array(data);
      if (body.length >= LIMIT || pos + body.length + 30 + nm.length >= LIMIT) throw new Error('zip: oltre 4 GB (ZIP64 non supportato)');
      const crc = crc32(body), { time, date: dd } = dosTime(date), off = pos;
      const h = new Uint8Array(30 + nm.length), v = new DataView(h.buffer);
      v.setUint32(0, 0x04034b50, true); v.setUint16(4, 20, true); v.setUint16(6, 0x0800, true); v.setUint16(8, 0, true);
      v.setUint16(10, time, true); v.setUint16(12, dd, true); v.setUint32(14, crc, true); v.setUint32(18, body.length, true); v.setUint32(22, body.length, true);
      v.setUint16(26, nm.length, true); v.setUint16(28, 0, true); h.set(nm, 30);
      await put(h); if (body.length) await put(body);
      entries.push({ nm, crc, size: body.length, off, time, dd });
    },
    async finish() {
      if (done) return pos; done = true;
      const cdOff = pos; let cdLen = 0;
      for (const e of entries) {
        const c = new Uint8Array(46 + e.nm.length), v = new DataView(c.buffer);
        v.setUint32(0, 0x02014b50, true); v.setUint16(4, 20, true); v.setUint16(6, 20, true); v.setUint16(8, 0x0800, true); v.setUint16(10, 0, true);
        v.setUint16(12, e.time, true); v.setUint16(14, e.dd, true); v.setUint32(16, e.crc, true); v.setUint32(20, e.size, true); v.setUint32(24, e.size, true);
        v.setUint16(28, e.nm.length, true); v.setUint32(42, e.off, true); c.set(e.nm, 46); // extra/commento/disco/attributi = 0
        await put(c); cdLen += c.length;
      }
      const z = new Uint8Array(22), v = new DataView(z.buffer);
      v.setUint32(0, 0x06054b50, true); v.setUint16(8, entries.length, true); v.setUint16(10, entries.length, true); v.setUint32(12, cdLen, true); v.setUint32(16, cdOff, true);
      await put(z);
      return pos;
    },
  };
}
