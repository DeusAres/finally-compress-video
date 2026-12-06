// «Confronta» v2 (v0.42.0): motore a orologio unico. Due VideoDecoder (originale e compresso), frame scelti con lo stesso tempo t
// (pianificatore puro: cmpsched.js) e disegnati nello stesso canvas WebGPU: aggancio per costruzione, anche in riproduzione.
// Demux/avvio a metà file: packetChunks + strategie lead/key/prev/first di sdrpath.js; tone mapping SDR: le stesse funzioni WGSL (WGSL_TM).
// Colore: lettura del frame come sdrpath (texture esterna = R'G'B' del segnale, dati HLG/PQ grezzi su Safari), poi la funzione di
// trasferimento VERA della traccia (colorinfo.js colorPlan): HLG con OOTF 1000 nit, PQ con EOTF ST 2084, SDR con gamma 2.4; canvas
// rgba16float display-p3 con toneMapping 'extended' e bianco di riferimento 203 nit = 1.0. Schermo non HDR: tone mapping SDR dell'app
// (LUT Apple / EETF), come i file SDR. Stesso percorso per i due lati. Nessun audio.
// Risorse: device WebGPU proprio (distrutto alla chiusura), VideoFrame contati (st.live), decoder chiusi, Input Mediabunny rilasciati.
import { packetChunks, srcStartOrder, WGSL_TM, sdrTm, loadLutData, LUT, SDR } from './sdrpath.js?v=0.42.2';
import { classifyColor, colorPlan } from './colorinfo.js?v=0.42.2';
import { CMP, createFrameQueue, seekReady, pickPair, createClock, createPtsReorder, createSeeker, bell } from './cmpsched.js?v=0.42.2';

const errStr = (e) => `${e?.name || 'Error'}: ${e?.message || e}`;
// lineare → Display P3 (righe)
const TO_P3 = {
  bt2020: [[1.3435783, -0.2821797, -0.0613986], [-0.0652975, 1.0757879, -0.0104905], [0.0028218, -0.0195985, 1.0167767]],
  bt709: [[0.8224621, 0.1775380, 0], [0.0331941, 0.9668058, 0], [0.0170827, 0.0723974, 0.9105199]],
  smpte432: [[1, 0, 0], [0, 1, 0], [0, 0, 1]],
};
const KRB = { bt709: [0.2126, 0.0722], 'bt2020-ncl': [0.2627, 0.0593], bt470bg: [0.299, 0.114], smpte170m: [0.299, 0.114] };

// ---------- sorgente: demux + decoder con riordino per pts e coda in avanti ----------
async function openSource(MB, file, label) {
  const input = new MB.Input({ source: new MB.BlobSource(file), formats: MB.ALL_FORMATS });
  try {
    const track = await input.getPrimaryVideoTrack(); if (!track) throw new Error(`${label}: nessuna traccia video`);
    const config = await track.getDecoderConfig(); if (!config) throw new Error(`${label}: decoder config assente`);
    const sup = await VideoDecoder.isConfigSupported(config); if (!sup?.supported) throw new Error(`${label}: VideoDecoder non supporta ${config.codec}`);
    let cs = null; try { cs = await track.getColorSpace(); } catch {}
    const t0 = await track.getFirstTimestamp(), end = await track.computeDuration();
    let rot = 0; try { rot = (await track.rotation) || 0; } catch {}
    return { label, input, config, cs, t0Us: Math.round(t0 * 1e6), durUs: Math.max(0, Math.round((end - t0) * 1e6)), rot: ((rot % 360) + 360) % 360, w: track.displayWidth, h: track.displayHeight, sink: new MB.EncodedPacketSink(track) };
  } catch (e) { try { input.dispose?.(); } catch {} throw e; }
}

function createRunner(S, { getFloor, onReady, st, log }) {
  const B = bell(), order = srcStartOrder(S.config.codec);
  const closeF = (f) => { if (!f || f.__c) return; f.__c = true; try { f.close(); } catch {} st.live--; };
  const q = createFrameQueue((it) => closeF(it.f));
  let gen = 0, dec = null, loop = null, eof = false, err = null, startK = 0, said = false;
  const put = (f, fdUs) => q.push({ ts: f.timestamp - S.t0Us, dur: f.duration || fdUs, f }, getFloor());
  async function run(xUs, my, fdUs) {
    for (let k = startK; k < order.length; k++) {
      const stg = order[k]; let got = 0, e1 = null;
      const ro = createPtsReorder();
      const d = new VideoDecoder({
        output: (f) => { st.live++; st.decoded++; if (my !== gen) { closeF(f); return; } got++; for (const g of ro.out(f.timestamp, f)) put(g, fdUs); B.ring(); onReady(); },
        error: (e) => { e1 ||= e; B.ring(); },
      });
      dec = d; st.decoders++;
      const alive = () => my === gen && !e1 && d.state === 'configured';
      try {
        d.configure(S.config);
        for await (const ch of packetChunks(S.sink, (xUs + S.t0Us) / 1e6 + 1e-6, stg)) {
          while (alive() && (d.decodeQueueSize >= CMP.ahead || q.size >= CMP.maxQueue)) await B.wait(); // velocità controllata dalla coda
          if (!alive()) break;
          ro.fed(ch.timestamp); d.decode(ch);
        }
        if (alive()) { await d.flush(); for (const g of ro.flush()) put(g, fdUs); if (my === gen) eof = true; }
      } catch (e) { if (my === gen && d.state !== 'closed') e1 ||= e; }
      for (const f of ro.drain()) closeF(f);
      try { if (d.state !== 'closed') d.close(); } catch {}
      st.decoders--; if (dec === d) dec = null;
      if (my !== gen) return;
      if (e1 && !got && k + 1 < order.length) { log(`${S.label}: avvio «${stg.id}» non riuscito (${errStr(e1)}) → «${order[k + 1].id}»`); continue; }
      if (e1) { err = e1; log(`${S.label}: decoder ${errStr(e1)}`); }
      else { if (k !== startK || (!said && k)) { said = true; log(`${S.label}: avvio a metà file con la strategia «${stg.id}»`); } startK = k; }
      B.ring(); onReady(); return;
    }
  }
  function halt() { gen++; try { if (dec && dec.state !== 'closed') dec.close(); } catch {} B.ring(); }
  return {
    q, get eof() { return eof; }, get err() { return err; },
    /** Seek: annulla la decodifica in corso, riparte dal keyframe ≤ x; risolve quando il frame per x è in coda (o fine/errore). */
    async start(xUs, fdUs) {
      halt(); const l = loop; if (l) await l; q.clear(); eof = false; err = null;
      const my = ++gen; st.active++; st.maxActive = Math.max(st.maxActive, st.active); st.seeks++;
      try {
        loop = run(xUs, my, fdUs).catch((e) => { if (my === gen) err = e; }).finally(() => { if (loop === lp) loop = null; B.ring(); });
        const lp = loop;
        while (my === gen && !err && !seekReady(q, xUs, eof)) { if (!loop) break; await B.wait(30); }
      } finally { st.active--; }
      return my === gen;
    },
    async close() { halt(); const l = loop; q.clear(); if (l) await l; q.clear(); },
    closeF,
  };
}

// ---------- renderer: un render pass, due texture, tendina/A-B (split), zoom/pan ----------
const WGSL = (copyA, copyB) => {
  const T = (c) => (c ? 'texture_2d<f32>' : 'texture_external'), S = (c, n) => (c ? `textureSampleLevel(${n},sp,uv,0.0)` : `textureSampleBaseClampToEdge(${n},sp,uv)`);
  return `struct Side{p0:vec4f,p1:vec4f,p2:vec4f,m0:vec4f,m1:vec4f,m2:vec4f};
struct GU{cv:vec4f,zp:vec4f,fit:vec4f,s:array<Side,2>};
struct TMU{tm:f32,lw:f32,pw:f32};
@group(0)@binding(0) var<uniform> gu:GU;
@group(0)@binding(1) var sp:sampler;
@group(0)@binding(2) var lt:texture_3d<f32>;
@group(0)@binding(3) var tA:${T(copyA)};
@group(0)@binding(4) var tB:${T(copyB)};
var<private> u:TMU;
${WGSL_TM}
fn sA(uv:vec2f)->vec3f{return ${S(copyA, 'tA')}.rgb;}
fn sB(uv:vec2f)->vec3f{return ${S(copyB, 'tB')}.rgb;}
fn rotuv(uv:vec2f,r:f32)->vec2f{if(r>2.5){return vec2f(1.0-uv.y,uv.x);}if(r>1.5){return vec2f(1.0)-uv;}if(r>0.5){return vec2f(uv.y,1.0-uv.x);}return uv;}
fn s2e(x:f32)->f32{let a=abs(x);return sign(x)*select(1.055*pow(a,1.0/2.4)-0.055,12.92*a,a<=0.0031308);}
fn s2l(x:f32)->f32{let a=abs(x);return sign(x)*select(pow((a+0.055)/1.055,2.4),a/12.92,a<=0.04045);}
fn p3e(l:vec3f,s:Side)->vec3f{let p=vec3f(dot(s.m0.xyz,l),dot(s.m1.xyz,l),dot(s.m2.xyz,l));return vec3f(s2e(p.x),s2e(p.y),s2e(p.z));}
fn yuvfix(c:vec3f,s:Side)->vec3f{
 let bkr=s.p1.z;let bkb=s.p1.w;let y=dot(c,vec3f(bkr,1.0-bkr-bkb,bkb));let cb=(c.b-y)/(2.0*(1.0-bkb));let cr=(c.r-y)/(2.0*(1.0-bkr));
 var Y=y;var Cb=cb;var Cr=cr;if(s.p2.x<0.5){Y=(16.0+219.0*y)/255.0;Cb=224.0*cb/255.0;Cr=224.0*cr/255.0;}
 var y2=Y;var b2=Cb;var r2=Cr;if(s.p2.w<0.5){y2=(Y*255.0-16.0)/219.0;b2=Cb*255.0/224.0;r2=Cr*255.0/224.0;}
 let kr=s.p2.y;let kb=s.p2.z;let R=y2+2.0*(1.0-kr)*r2;let Bc=y2+2.0*(1.0-kb)*b2;return vec3f(R,(y2-kr*R-kb*Bc)/(1.0-kr-kb),Bc);}
fn shade(c0:vec3f,s:Side)->vec3f{
 var c=c0;
 if(s.p1.y>0.5){if(gu.cv.w<0.5){return c;}return p3e(vec3f(s2l(c.r),s2l(c.g),s2l(c.b)),s);}
 if(gu.zp.w>0.5){c=yuvfix(c,s);}
 if(gu.cv.w<0.5){u=TMU(s.p0.y,s.p0.z,s.p0.w);return sdr(clamp(c,vec3f(0),vec3f(1)));}
 var l:vec3f;
 if(s.p0.x>1.5){l=pqe(c)/203.0;}
 else if(s.p0.x>0.5){let e=hlgi(c);let ys=dot(e,vec3f(0.2627,0.678,0.0593));l=1000.0*pow(max(ys,1e-6),0.2)*e/203.0;}
 else{l=pow(clamp(c,vec3f(0),vec3f(1)),vec3f(2.4));}
 return p3e(l,s);}
struct VO{@builtin(position) p:vec4f};
@vertex fn vs(@builtin(vertex_index) i:u32)->VO{var o:VO;let x=f32((i<<1u)&2u);let y=f32(i&2u);o.p=vec4f(x*2.0-1.0,1.0-y*2.0,0.0,1.0);return o;}
@fragment fn fs(v:VO)->@location(0) vec4f{
 let c=gu.cv.xy*0.5;let q=(v.p.xy-c-gu.zp.yz)/gu.zp.x+c;let uv=(q-gu.fit.xy)/gu.fit.zw;let k=clamp(uv,vec2f(0.0),vec2f(1.0));
 let a=sA(rotuv(k,gu.s[0].p1.x));let b=sB(rotuv(k,gu.s[1].p1.x));
 var o=shade(b,gu.s[1]);if(v.p.x<gu.cv.z){o=shade(a,gu.s[0]);}
 if(any(uv<vec2f(0.0))||any(uv>vec2f(1.0))){o=vec3f(0.0);}
 return vec4f(o,1.0);}`;
};

/** Parametri di colore di un lato dalla colorimetria della traccia (colorPlan 'hdr' = colore della sorgente). */
function sideColor(cs, lutOk) {
  const k = classifyColor(cs).kind, c = colorPlan('hdr', cs).cs || {};
  const prim = c.primaries || (k === 'hlg' || k === 'pq' ? 'bt2020' : 'bt709');
  const matrix = c.matrix || (prim === 'bt2020' ? 'bt2020-ncl' : 'bt709');
  return { kind: k, tf: k === 'pq' ? 2 : k === 'hlg' ? 1 : 0, tm: sdrTm(k === 'hlg' || k === 'pq' ? k : null, lutOk), lw: k === 'pq' ? SDR.pqPeakNits : SDR.hlgPeakNits, pw: SDR.pqWhiteNits, m: TO_P3[prim] || TO_P3.bt709, krb: KRB[matrix] || KRB.bt709, full: !!c.fullRange, unknown: k === 'unknown' };
}

async function createRenderer(canvas, sides, { note, yuvFix = false, debug = null, offscreen = false }) {
  if (!navigator.gpu) throw new Error('WebGPU non disponibile');
  const ctx = canvas.getContext('webgpu'); if (!ctx) throw new Error('canvas WebGPU non disponibile');
  const usage = GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC;
  const wantHdr = !!globalThis.matchMedia?.('(dynamic-range: high)').matches;
  const lutData = sides.some((s) => classifyColor(s.cs).kind === 'hlg') ? await loadLutData() : null;
  let off = null, keep = null, dev, lost = false, hdr = false, fmt, lt, lutOk, col, smp, ub, pipes, ext = true, cv2 = null, rb = [], ready = false;
  // risorse legate al device: ricostruite se un importExternalTexture fallito lo invalida (Chromium; vedi sdrpath probeGpu)
  async function build() {
    const ad = await navigator.gpu.requestAdapter(); if (!ad) throw new Error('WebGPU: nessun adapter');
    keep = ad; // adapter del device in uso
    const d = await ad.requestDevice(); dev = d; lost = false; d.lost.then((i) => { if (dev === d) { lost = true; note(`device perso: ${i?.reason || ""} ${i?.message || ""}`); } });
    let nErr = 0; d.addEventListener?.('uncapturederror', (e) => { if (dev === d && nErr++ < 3) note(`errore WebGPU: ${e.error?.message || e.error}`); });
    hdr = false; fmt = 'rgba16float';
    try {
      if (wantHdr && !offscreen) {
        ctx.configure({ device: dev, format: fmt, colorSpace: 'display-p3', toneMapping: { mode: 'extended' }, alphaMode: 'opaque', usage });
        const cf = ctx.getConfiguration?.(); hdr = !cf || cf.toneMapping?.mode === 'extended';
        if (!hdr) ctx.unconfigure();
      }
    } catch { hdr = false; }
    if (!hdr) { fmt = navigator.gpu.getPreferredCanvasFormat(); if (!offscreen) ctx.configure({ device: dev, format: fmt, colorSpace: 'srgb', alphaMode: 'opaque', usage }); }
    // LUT Apple (schermo SDR con sorgente HLG), altrimenti texture 1³
    lutOk = !hdr && lutData instanceof Uint16Array; const n = lutOk ? LUT.n : 1;
    lt = dev.createTexture({ size: [n, n, n], dimension: '3d', format: 'rgba16float', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
    dev.queue.writeTexture({ texture: lt }, lutOk ? lutData : new Uint16Array([0, 0, 0, 0x3c00]), { bytesPerRow: n * 8, rowsPerImage: n }, [n, n, n]);
    col = sides.map((s) => sideColor(s.cs, lutOk));
    smp = dev.createSampler({ minFilter: 'linear', magFilter: 'linear' });
    ub = dev.createBuffer({ size: 240, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    pipes = {}; for (const b of rb || []) b.buf.destroy(); rb = []; off = null;
  }
  if (!(await navigator.gpu.requestAdapter())) throw new Error('WebGPU: nessun adapter');
  // test (?cmpoff=1): disegno in una texture propria invece che nel canvas (Chromium headless perde il device presentando un canvas WebGPU)
  const offTex = (W, H) => { if (!off || off.width !== W || off.height !== H) { off?.destroy(); off = dev.createTexture({ size: [W, H], format: fmt, usage }); } return off; };
  const pipe = (ca, cb) => pipes[`${+ca}${+cb}`] ||= (() => { const m = dev.createShaderModule({ code: WGSL(ca, cb) }); return dev.createRenderPipeline({ layout: 'auto', vertex: { module: m, entryPoint: 'vs' }, fragment: { module: m, entryPoint: 'fs', targets: [{ format: fmt }] }, primitive: { topology: 'triangle-list' } }); })();
  const entry = (f, tmp) => {
    if (ext) { try { return { copy: false, res: dev.importExternalTexture({ source: f }) }; } catch (e) { ext = false; note(`importExternalTexture non riuscito (${errStr(e)}): copia rgba (colori convertiti dal browser)`); } }
    const w = f.displayWidth, h = f.displayHeight;
    const t = dev.createTexture({ size: [w, h], format: 'rgba8unorm', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT }); tmp.push(t);
    try { dev.queue.copyExternalImageToTexture({ source: f }, { texture: t }, [w, h]); }
    catch { if (!cv2 || cv2.width !== w || cv2.height !== h) cv2 = new OffscreenCanvas(w, h); cv2.getContext('2d').drawImage(f, 0, 0, w, h); dev.queue.copyExternalImageToTexture({ source: cv2 }, { texture: t }, [w, h]); }
    return { copy: true, res: t.createView() };
  };
  const view = { split: 0, zs: 1, tx: 0, ty: 0, seq: 0 };
  const sideU = (c, S, e, f) => {
    const lab = f.colorSpace || {}, browser = e.copy || c.unknown || lab.transfer === 'hlg' || lab.transfer === 'pq';
    const bk = KRB[lab.matrix] || KRB.bt709, m = browser ? TO_P3.bt709 : c.m;
    return [c.tf, c.tm, c.lw, c.pw, S.rot / 90, browser ? 1 : 0, bk[0], bk[1], lab.fullRange ? 1 : 0, c.krb[0], c.krb[1], c.full ? 1 : 0, ...m[0], 0, ...m[1], 0, ...m[2], 0];
  };
  return {
    hdr, get lost() { return lost; }, get path() { return ext ? 'importExternalTexture' : 'copia rgba'; },
    set(v) { Object.assign(view, v); },
    /** Prova la texture esterna sul primo frame decodificato; se fallisce: copia rgba su un device nuovo. Poi si disegna. */
    async probe(f) {
      // prova su un device usa e getta: in Chromium un import fallito può far perdere il device (e i suoi successori)
      try {
        const pd = await (await navigator.gpu.requestAdapter()).requestDevice();
        try { pd.importExternalTexture({ source: f }); } catch (e) { ext = false; note(`importExternalTexture non riuscito (${errStr(e)}): copia rgba (colori convertiti dal browser)`); }
        finally { pd.destroy(); }
      } catch (e) { ext = false; note(`prova WebGPU non riuscita (${errStr(e)})`); }
      await build(); ready = true;
    },
    draw(fo, fc) {
      if (lost || !ready) return;
      const W = canvas.width, H = canvas.height, tmp = [];
      const tex = offscreen ? offTex(W, H) : ctx.getCurrentTexture(), ce = dev.createCommandEncoder();
      if (!fo || !fc) {
        const p = ce.beginRenderPass({ colorAttachments: [{ view: tex.createView(), loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 1] }] }); p.end();
        dev.queue.submit([ce.finish()]); return;
      }
      try {
        const ea = entry(fo, tmp), eb = entry(fc, tmp), pl = pipe(ea.copy, eb.copy);
        const S0 = sides[0], dw = S0.w || fo.displayWidth, dh = S0.h || fo.displayHeight, k = Math.min(W / dw, H / dh), cw = dw * k, ch = dh * k;
        dev.queue.writeBuffer(ub, 0, new Float32Array([W, H, view.split * W, hdr ? 1 : 0, view.zs, view.tx, view.ty, yuvFix ? 1 : 0, (W - cw) / 2, (H - ch) / 2, cw, ch, ...sideU(col[0], sides[0], ea, fo), ...sideU(col[1], sides[1], eb, fc)]));
        const bg = dev.createBindGroup({ layout: pl.getBindGroupLayout(0), entries: [{ binding: 0, resource: { buffer: ub } }, { binding: 1, resource: smp }, { binding: 2, resource: lt.createView({ dimension: '3d' }) }, { binding: 3, resource: ea.res }, { binding: 4, resource: eb.res }] });
        const p = ce.beginRenderPass({ colorAttachments: [{ view: tex.createView(), loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 1] }] });
        p.setPipeline(pl); p.setBindGroup(0, bg); p.draw(3); p.end();
        let rd = null;
        const bpp = fmt === 'rgba16float' ? 8 : 4, bpr = Math.ceil(W * bpp / 256) * 256;
        const slot = debug && (rb.find((b) => !b.busy && b.size >= bpr) || (rb.length < 16 ? (rb[rb.length] = { buf: dev.createBuffer({ size: bpr, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST }), size: bpr }) : null));
        if (slot) { // test: lettura di una riga (codice a barre per frame) con i pts dei due frame disegnati
          ce.copyTextureToBuffer({ texture: tex, origin: [0, Math.floor(H / 2)] }, { buffer: slot.buf, bytesPerRow: bpr }, [W, 1]);
          rd = { bpp, W, fit: [(W - cw) / 2, cw], fmt, tsO: fo.timestamp, tsC: fc.timestamp, seq: ++view.seq };
        }
        dev.queue.submit([ce.finish()]);
        if (rd) { slot.busy = true; const b = slot; b.buf.mapAsync(GPUMapMode.READ).then(() => { try { debug(new Uint8Array(b.buf.getMappedRange().slice(0)), rd); } finally { b.buf.unmap(); b.busy = false; } }, () => { b.busy = false; }); }
      } finally { if (tmp.length) dev.queue.onSubmittedWorkDone().then(() => { for (const t of tmp) t.destroy(); }, () => {}); }
    },
    destroy() { try { ctx.unconfigure(); } catch {} try { ub.destroy(); lt.destroy(); for (const b of rb) b.buf.destroy(); off?.destroy(); } catch {} try { dev.destroy(); } catch {} },
  };
}

/**
 * Apre il motore. src/out: File originale/compresso; canvas: <canvas> già nel DOM. Callback: onTime(s), onEnded(), log(testo).
 * Lancia se manca qualcosa (WebGPU, VideoDecoder per il codec, primo paio di frame): il chiamante torna al motore <video>.
 * Interfaccia: {duration, play(), pause(), seek(s), setSplit(k 0–1: quota a sinistra dell'originale), setZoom(s, tx, ty in px CSS), resize(), close()}.
 */
export async function openCompareEngine({ MB, src, out, canvas, fps = 30, onTime = () => {}, onEnded = () => {}, log = () => {}, debug = null, yuvFix = false, openTimeoutMs = 10000 }) {
  if (typeof VideoDecoder !== 'function') throw new Error('VideoDecoder non disponibile');
  const st = { live: 0, decoded: 0, decoders: 0, seeks: 0, active: 0, maxActive: 0, draws: 0, stalls: 0 };
  const stA = { ...st }, stB = { ...st };
  let A = null, B = null, R = null, closed = false;
  const inputs = [];
  try {
    const [a, b] = await Promise.allSettled([openSource(MB, src, 'originale'), openSource(MB, out, 'compresso')]);
    for (const r of [a, b]) if (r.status === 'fulfilled') inputs.push(r.value.input);
    if (a.status === 'rejected') throw a.reason; if (b.status === 'rejected') throw b.reason;
    A = a.value; B = b.value;
    R = await createRenderer(canvas, [A, B], { note: (t) => log('GPU: ' + t), yuvFix, offscreen: !!debug?.offscreen, debug: debug ? (px, rd) => debug.row?.(px, rd, cur) : null });
  } catch (e) { for (const i of inputs) { try { i.dispose?.(); } catch {} } throw e; }
  const fdUs = Math.round(1e6 / (fps > 0 ? fps : 30)), half = Math.round(fdUs / 2);
  const durUs = Math.min(A.durUs || Infinity, B.durUs || Infinity);
  let cur = { c: null, o: null }, seekX = null, playing = false, raf = 0;
  const floor = (S) => () => (seekX != null ? seekX : (S === A ? cur.o?.ts : cur.c?.ts) ?? -Infinity) + CMP.tolUs;
  const ra = createRunner(A, { getFloor: floor(A), onReady: () => {}, st: stA, log });
  const rB = createRunner(B, { getFloor: floor(B), onReady: () => {}, st: stB, log });
  const clock = createClock();
  const now = () => performance.now();
  const draw = () => { if (closed) return; stA.draws++; R.draw(cur.o?.f, cur.c?.f); };
  const commit = (r) => {
    const c = rB.q.take(r.ci), o = r.oi >= 0 ? ra.q.take(r.oi) : cur.o;
    if (cur.c && cur.c !== c) rB.closeF(cur.c.f); if (cur.o && cur.o !== o) ra.closeF(cur.o.f);
    cur = { c, o }; draw(); debug?.pair?.(c.ts, o?.ts);
    onTime(c.ts / 1e6);
  };
  const pick = (t, withCur) => pickPair(rB.q, ra.q, t, { cur: withCur ? cur : null, half, eofC: rB.eof, eofO: ra.eof });
  const seeker = createSeeker(async (x) => {
    if (closed) return;
    seekX = x;
    const ok = await Promise.all([ra.start(x, fdUs), rB.start(x, fdUs)]);
    if (closed || !ok.every(Boolean)) return;
    const r = pick(x, false);
    seekX = null;
    if (r.kind === 'show') { commit(r); clock.set(cur.c.ts); } else log(`seek a ${(x / 1e6).toFixed(3)} s: nessun paio (${r.kind}${ra.err || rB.err ? ', ' + errStr(ra.err || rB.err) : ''})`);
  });
  let seekP = Promise.resolve();
  const tick = () => {
    raf = 0; if (closed || !playing) return;
    const n = now(), t = clock.now(n), r = pick(t, true);
    if (r.kind === 'show') commit(r);
    else if (r.kind === 'stall') { stA.stalls++; const lim = cur.c ? cur.c.ts + cur.c.dur : 0; if (t > lim) clock.hold(n, lim); }
    else if (r.kind === 'end' || (rB.eof && !rB.q.size && cur.c && t >= cur.c.ts + cur.c.dur)) { pause(); onEnded(); return; }
    raf = requestAnimationFrame(tick);
  };
  function pause() { playing = false; clock.pause(now()); if (raf) cancelAnimationFrame(raf); raf = 0; }
  const engine = {
    get duration() { return Number.isFinite(durUs) ? durUs / 1e6 : 0; },
    get time() { return (cur.c?.ts ?? 0) / 1e6; },
    get hdr() { return R.hdr; }, get path() { return R.path; },
    get playing() { return playing; },
    stats: () => ({ A: { ...stA }, B: { ...stB }, shown: cur.c ? [cur.c.ts, cur.o?.ts] : null, gpuLost: R.lost, path: R.path }),
    seek(s) { if (closed) return seekP; if (playing) pause(); seekP = seeker.seek(Math.round(Math.max(0, engine.duration ? Math.min(s, engine.duration) : s) * 1e6)); return seekP; },
    async play() {
      if (closed || playing) return;
      if (seeker.busy) await seekP;
      if (closed || playing) return;
      playing = true; clock.play(now(), cur.c ? cur.c.ts : 0);
      if (!raf) raf = requestAnimationFrame(tick);
    },
    pause,
    setSplit(k) { R.set({ split: k }); draw(); },
    setZoom(zs, tx, ty) { const d = canvas.width / Math.max(1, canvas.clientWidth); R.set({ zs, tx: tx * d, ty: ty * d }); draw(); },
    resize() {
      const d = Math.min(globalThis.devicePixelRatio || 1, 3), w = Math.max(1, Math.round(canvas.clientWidth * d)), h = Math.max(1, Math.round(canvas.clientHeight * d));
      const k = Math.min(1, 4096 / Math.max(w, h)), W = Math.round(w * k), H = Math.round(h * k);
      if (canvas.width !== W || canvas.height !== H) { canvas.width = W; canvas.height = H; }
      draw();
    },
    async close() {
      if (closed) return; closed = true; pause(); seeker.cancel();
      await Promise.all([ra.close(), rB.close()]);
      if (cur.c) rB.closeF(cur.c.f); if (cur.o) ra.closeF(cur.o.f); cur = { c: null, o: null };
      R.destroy();
      for (const i of inputs) { try { i.dispose?.(); } catch {} }
      return engine.stats();
    },
  };
  // primo paio entro openTimeoutMs, altrimenti errore (il chiamante torna al motore <video>)
  engine.resize();
  let to = 0;
  try {
    await Promise.race([engine.seek(0), new Promise((_, rej) => { to = setTimeout(() => rej(new Error('primo fotogramma non arrivato')), openTimeoutMs); })]);
    if (!cur.c || !cur.o) throw new Error(`primo paio non disponibile${ra.err || rB.err ? ': ' + errStr(ra.err || rB.err) : ''}`);
    await R.probe(cur.c.f); draw();
    if (R.lost) throw new Error('device WebGPU perso');
  } catch (e) { clearTimeout(to); await engine.close(); throw e; }
  clearTimeout(to);
  log(`motore v2: WebGPU ${R.path}, ${R.hdr ? 'HDR (extended)' : 'SDR'}, originale ${classifyColor(A.cs).label} ${A.config.codec}, compresso ${classifyColor(B.cs).label} ${B.config.codec}`);
  return engine;
}
export const _wgsl = WGSL; // test: compilazione delle varianti
