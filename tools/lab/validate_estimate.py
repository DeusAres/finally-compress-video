#!/usr/bin/env python3
"""Validazione della stima di qualità per segmento (app/lib/quality.js: SSIM luma ½ risoluzione -> VMAF stimato) contro il VMAF vero.

Uso:  python3 -I tools/lab/validate_estimate.py run    SPEC.json WORKDIR OUT.json
      python3 -I tools/lab/validate_estimate.py report OUT.json [--seg 4]
SPEC.json: {"clips":[{"id","src","mode","type","ladder":[Mbps...], "maxsec":12}], "vt":[{"id","ref","dist","mode","type"}]}
  mode: hlg | pq (riferimento = codici grezzi 10 bit, x265 10 bit) | sdr-hlg (LUT Apple) | sdr-pq (EETF 100 nit, LUT 3D) | sdr (nessuna conversione; 8 bit)
  vt: file prodotti dall'app (VT) vs riferimento: stessa misura, senza ricodificare. Per le modalità sdr-* il riferimento è convertito come sopra.
env: VMAF (CLI), MODELS, TMPDIR; la codifica usa tools/lab/x265_vt_profile.sh (bitrate della ladder = bitrate VT equivalente)
"run": per ogni clip converte il riferimento (ffmpeg), codifica x265 a ogni bitrate, calcola VMAF per fotogramma (libvmaf, vmaf_v0.6.1) e il dB-SSIM
  di app/lib/quality.js (luma 8 bit, box 2×, SSIM x264 8×8 su griglia 4, dB = -10·log10(1-SSIM)) sui fotogrammi pari, e salva le serie per fotogramma.
"report": per segmenti di ~SEG s (n = round(durata/SEG), min 1) confronta la stima dell'app (finestra di 1 s al centro, fotogrammi pari,
  a + b·media dB, DEFAULT_CALIBRATION) con il VMAF vero medio del segmento; tabelle per tipo; ritaratura (OLS) e variante a 2 finestre.
Gli intermedi (y4m, x265) sono cancellati a ogni clip; nessun file privato finisce nell'uscita (solo id anonimi).
"""
import importlib.util, json, os, shutil, subprocess, sys, tempfile
import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
VMAF = os.environ.get('VMAF', '/tmp/claude-0/lab/vmaf-src/libvmaf/build/tools/vmaf')
MODELS = os.environ.get('MODELS', '/tmp/claude-0/lab/vmaf-src/model')
LUTP = os.path.join(HERE, '..', '..', 'vendor', 'lut', 'apple_hlg_sdr33.bin')
# DEFAULT_CALIBRATION di app/lib/quality.js (ricopiata: aggiornare se cambia) e DEFAULTS di ratecontrol.js
CAL = dict(a=32.713, b=4.085, sd=2.48, aLow=10.961, bLow=5.8475, sdLow=3.93)
TARGET, MARGIN_SD = 88.0, 1.0
C1, C2 = (0.01 * 255) ** 2, (0.03 * 255) ** 2

def sh(cmd, **kw): return subprocess.run(cmd, check=True, **kw)
def probe(src, k): return subprocess.run(['ffprobe', '-v', 'error', '-select_streams', 'v:0', '-show_entries', k, '-of', 'csv=p=0', src], capture_output=True, text=True).stdout.strip()

# ---------------- replica di quality.js ----------------
def luma_half(y, bd):  # lumaFromPlane(plane,w,h,stride,{factor:2,bitDepth}) : 10 bit -> (y+2)>>2 clamp 255, poi box 2×
    y = y.astype(np.int32)
    if bd > 8: y = np.minimum((y + 2) >> 2, 255)
    h, w = y.shape[0] // 2, y.shape[1] // 2
    return y[:2 * h, :2 * w].reshape(h, 2, w, 2).sum((1, 3)).astype(np.float64) * 0.25
def ssim(a, b):  # ssim() di quality.js: somme su blocchi 4×4, finestre 8×8 (2×2 blocchi) su griglia 4
    h, w = a.shape; bh, bw = h >> 2, w >> 2
    def blk(x): return x[:bh * 4, :bw * 4].reshape(bh, 4, bw, 4).sum((1, 3))
    sa, sb, saa, sbb, sab = blk(a), blk(b), blk(a * a), blk(b * b), blk(a * b)
    def win(x): return x[:-1, :-1] + x[:-1, 1:] + x[1:, :-1] + x[1:, 1:]
    A, B, AA, BB, AB = win(sa), win(sb), win(saa), win(sbb), win(sab)
    N = 64.0; ma, mb = A / N, B / N
    va, vb, cov = (AA - A * ma) / (N - 1), (BB - B * mb) / (N - 1), (AB - A * mb) / (N - 1)
    cs = (2 * cov + C2) / (va + vb + C2)
    return float(np.mean(((2 * ma * mb + C1) / (ma * ma + mb * mb + C1)) * cs))
def to_db(s): return 60.0 if s >= 1 - 1e-6 else -10 * np.log10(1 - s)

def y_frames(path, step=2):
    """Piano Y di ogni `step`-esimo fotogramma (indice, y, profondità) via ffmpeg (nessuna conversione di colore)."""
    w, h = (int(x) for x in probe(path, 'stream=width,height').split(',')[:2])
    bd = 10 if '10' in probe(path, 'stream=pix_fmt') else 8
    pf, dt = ('gray10le', '<u2') if bd == 10 else ('gray', 'u1')
    p = subprocess.Popen(['ffmpeg', '-v', 'error', '-i', path, '-an', '-f', 'rawvideo', '-pix_fmt', pf, '-'], stdout=subprocess.PIPE)
    n = w * h * (2 if bd == 10 else 1); i = 0
    while True:
        b = p.stdout.read(n)
        if len(b) < n: break
        if i % step == 0: yield i, np.frombuffer(b, dt).reshape(h, w), bd
        i += 1
    p.wait()

def ssim_series(ref, dist):
    out = {}
    for (i, a, ba), (j, b, bb) in zip(y_frames(ref), y_frames(dist)):
        out[i] = to_db(ssim(luma_half(a, ba), luma_half(b, bb)))
    return out

def content_stats(ref):  # luma media (codici 8 bit) e movimento (|Δ| medio tra fotogrammi pari consecutivi, ½ ris.)
    ys, mv, prev = [], [], None
    for i, y, bd in y_frames(ref, 4):
        l = luma_half(y, bd); ys.append(l.mean())
        if prev is not None: mv.append(np.abs(l - prev).mean())
        prev = l
    return dict(meanY=float(np.mean(ys)), motion=float(np.mean(mv)) if mv else 0.0)

# ---------------- conversioni di riferimento ----------------
def write_cube(path, rgb_out, N=33):
    with open(path, 'w') as f:
        f.write(f'LUT_3D_SIZE {N}\n')
        for r in rgb_out: f.write(f'{r[0]:.6f} {r[1]:.6f} {r[2]:.6f}\n')
def lab_mod(name, file):
    s = importlib.util.spec_from_file_location(name, os.path.join(HERE, file)); m = importlib.util.module_from_spec(s); s.loader.exec_module(m); return m
def make_cube(kind, path):
    if kind == 'sdr-hlg':
        L = np.fromfile(LUTP, '<u2').astype(np.float64).reshape(-1, 3) / 65535; write_cube(path, L)
    else:  # EETF BT.2390 -> bianco 100 nit, γ 2.4 (= WGSL pqsdr dell'app)
        PQ = lab_mod('pq', 'sdr_pq_lab.py'); g = np.linspace(0, 1, 33); gb, gg, gr = np.meshgrid(g, g, g, indexing='ij')
        node = np.stack([gr, gg, gb], -1).reshape(-1, 3); write_cube(path, np.clip(PQ.t_pq(node, 100, E='1886'), 0, 1))
def make_ref(src, mode, out, tmp, maxsec):
    """Riferimento nel dominio dell'app, y4m (10 bit per hlg/pq, 8 bit per sdr*), orientamento verticale (autorotate)."""
    if mode in ('hlg', 'pq'): vf, pf = 'format=yuv420p10le', 'yuv420p10le'
    elif mode == 'sdr': vf, pf = 'format=yuv420p', 'yuv420p'
    else:
        cube = os.path.join(tmp, 'x.cube'); make_cube(mode, cube); m = 'bt2020' if mode == 'sdr-hlg' else 'bt2020'
        vf = (f'scale=in_color_matrix={m}:in_range=tv,format=gbrp16le,lut3d=file={cube}:interp=tetrahedral,'
              'scale=out_color_matrix=bt709:out_range=tv:flags=accurate_rnd,format=yuv420p'); pf = 'yuv420p'
    sh(['ffmpeg', '-v', 'error', '-y', '-i', src, '-t', str(maxsec), '-map', '0:v:0', '-an', '-vf', vf, '-pix_fmt', pf, '-chroma_sample_location', 'left', '-strict', '-1', '-f', 'yuv4mpegpipe', out])
    return pf
def vmaf_frames(ref, dist, tmp):
    o = os.path.join(tmp, 'o.json')
    sh([VMAF, '-r', ref, '-d', dist, '--threads', '4', '--quiet', '--model', f'path={MODELS}/vmaf_v0.6.1.json:name=vmaf', '--json', '-o', o])
    return [f['metrics']['vmaf'] for f in json.load(open(o))['frames']]
def to_y4m(path, pf, out, W, H):
    sh(['ffmpeg', '-v', 'error', '-y', '-i', path, '-map', '0:v:0', '-an', '-vf', f'scale={W}:{H}:flags=bicubic', '-pix_fmt', pf, '-chroma_sample_location', 'left', '-strict', '-1', '-f', 'yuv4mpegpipe', out])

# ---------------- run ----------------
def run(spec, work, outp):
    res = json.load(open(outp)) if os.path.exists(outp) else {}
    os.makedirs(work, exist_ok=True); preset = os.environ.get('PRESET', 'fast')
    for c in spec.get('clips', []):
        if c['id'] in res: continue
        tmp = tempfile.mkdtemp(dir=work)
        try:
            ref = os.path.join(tmp, 'ref.y4m'); pf = make_ref(c['src'], c['mode'], ref, tmp, c.get('maxsec', 12))
            W, H = (int(x) for x in probe(ref, 'stream=width,height').split(',')[:2]); fps = probe(ref, 'stream=r_frame_rate')
            ent = dict(type=c['type'], mode=c['mode'], fps=eval(fps), stats=content_stats(ref), runs=[])
            for mb in c['ladder']:
                enc = os.path.join(tmp, 'e.mp4'); dec = os.path.join(tmp, 'd.y4m')
                sh([os.path.join(HERE, 'x265_vt_profile.sh'), ref, enc, str(mb), pf])  # profilo x265 che imita VideoToolbox (research/23 §1)
                sh(['ffmpeg', '-v', 'error', '-y', '-i', enc, '-pix_fmt', pf, '-chroma_sample_location', 'left', '-strict', '-1', '-f', 'yuv4mpegpipe', dec])
                v = vmaf_frames(ref, dec, tmp); d = ssim_series(ref, dec)
                ent['runs'].append(dict(mbps=mb, real_mbps=os.path.getsize(enc) * 8 / (len(v) / ent['fps']) / 1e6, vmaf=v, db={str(k): x for k, x in d.items()}))
                os.remove(enc); os.remove(dec); print(c['id'], mb, round(float(np.mean(v)), 1), flush=True)
            res[c['id']] = ent
        finally: shutil.rmtree(tmp, ignore_errors=True)
        json.dump(res, open(outp, 'w'))
    for c in spec.get('vt', []):
        key = 'vt:' + c['id']
        if key in res: continue
        tmp = tempfile.mkdtemp(dir=work)
        try:
            ref = os.path.join(tmp, 'ref.y4m'); pf = make_ref(c['ref'], c['mode'], ref, tmp, c.get('maxsec', 12))
            W, H = (int(x) for x in probe(ref, 'stream=width,height').split(',')[:2]); fps = eval(probe(ref, 'stream=r_frame_rate'))
            dec = os.path.join(tmp, 'd.y4m'); to_y4m(c['dist'], pf, dec, W, H)
            v = vmaf_frames(ref, dec, tmp); d = ssim_series(ref, dec)
            res[key] = dict(type=c['type'], mode=c['mode'], fps=fps, stats=content_stats(ref), vt=True,
                            runs=[dict(mbps=c.get('mbps'), real_mbps=os.path.getsize(c['dist']) * 8 / (len(v) / fps) / 1e6, vmaf=v, db={str(k): x for k, x in d.items()})])
            print(key, round(float(np.mean(v)), 1), flush=True)
        finally: shutil.rmtree(tmp, ignore_errors=True)
        json.dump(res, open(outp, 'w'))

# ---------------- report ----------------
def segments(nfr, fps, seg):
    n = max(1, int(round(nfr / fps / seg))); b = [round(i * nfr / n) for i in range(n + 1)]
    return [(b[i], b[i + 1]) for i in range(n)]
def window(s, e, fps, frac=0.5, sec=1.0):  # finestra di `sec` s centrata a `frac` del segmento (come pickTrialWindow 'center')
    c = s + (e - s) * frac; h = sec * fps / 2; return max(s, int(round(c - h))), min(e, int(round(c + h)))
def est_db(db, s, e):
    v = [x for k, x in db.items() if s <= int(k) < e]
    return (float(np.mean(v)), float(np.quantile(v, 0.05))) if v else None
def rows(res, seg):
    out = []
    for cid, c in res.items():
        for r in c['runs']:
            n = len(r['vmaf']); fps = c['fps']; db = r['db']
            for si, (s, e) in enumerate(segments(n, fps, seg)):
                true = float(np.mean(r['vmaf'][s:e]))
                w1 = est_db(db, *window(s, e, fps))
                wa = est_db(db, *window(s, e, fps, 0.25)); wb = est_db(db, *window(s, e, fps, 0.75))
                wh1 = est_db(db, *window(s, e, fps, 0.25, 0.5)); wh2 = est_db(db, *window(s, e, fps, 0.75, 0.5))
                full = est_db(db, s, e)
                out.append(dict(id=cid, type=c['type'] + (' scuro' if c['stats']['meanY'] < 40 else ''), mode=c['mode'], vt=c.get('vt', False), mbps=r['mbps'], seg=si, dur=(e - s) / fps, true=true,
                                db1=w1[0], p5=w1[1], db2=(wa[0] + wb[0]) / 2, db2h=(wh1[0] + wh2[0]) / 2, dbfull=full[0]))
    return out
def est(db): return min(100.0, CAL['a'] + CAL['b'] * db)  # stima limitata a 100 (SSIM~1 -> dB 60 darebbe 278)
def stats(rs, key='db1'):
    if not rs: return None
    e = np.array([est(r[key]) for r in rs]); t = np.array([r['true'] for r in rs]); err = e - t
    pas = e >= TARGET; pas2 = np.array([r[key] >= (TARGET + MARGIN_SD * CAL['sd'] - CAL['a']) / CAL['b'] for r in rs])
    return dict(n=len(rs), bias=err.mean(), rmse=np.sqrt((err ** 2).mean()), fp88=100 * np.mean(pas & (t < 86)), npass=int(pas.sum()),
                fp_app=100 * np.mean(pas2 & (t < 86)), npass_app=int(pas2.sum()))
def ols(rs, key='db1'):
    x = np.array([r[key] for r in rs]); y = np.array([r['true'] for r in rs]); b, a = np.polyfit(x, y, 1)
    return a, b, float(np.sqrt(np.mean((a + b * x - y) ** 2)))
def loco(rs, key='db1', bias_only=False):  # RMSE con ritaratura fatta SENZA la clip (leave-one-clip-out)
    err = []
    for cid in {r['id'] for r in rs}:
        tr, te = [r for r in rs if r['id'] != cid], [r for r in rs if r['id'] == cid]
        if len({r['id'] for r in tr}) < 2: continue
        if bias_only: a = np.mean([r['true'] - est(r[key]) for r in tr]); b = CAL['b']; a += CAL['a']
        else: a, b, _ = ols(tr, key)
        err += [a + b * r[key] - r['true'] for r in te]
    return float(np.sqrt(np.mean(np.square(err)))) if err else float('nan')
def fmt(s): return '-' if not s else f"{s['n']:3d} {s['bias']:+6.2f} {s['rmse']:5.2f} {s['fp88']:5.1f}% ({s['npass']}) {s['fp_app']:5.1f}% ({s['npass_app']})"
def report(res, seg):
    R = rows(res, seg); sim = [r for r in R if not r['vt']]; vt = [r for r in R if r['vt']]
    print(f'# segmenti ~{seg} s, finestra 1 s al centro. colonne: n bias(stima-vero) RMSE  FP88 (stima>=88 & vero<86, n stime>=88)  FPapp (stima>=88+sd)')
    print('clip: ' + ', '.join(f"{k}[{c['type']}/{c['mode']}] Y={c['stats']['meanY']:.0f} mov={c['stats']['motion']:.2f}" for k, c in res.items()))
    for title, grp in (('x265 per tipo', sim), ('VT reale per tipo', vt)):
        print(f'## {title}')
        for t in sorted({r['type'] for r in grp}):
            print(f'{t:22s}', fmt(stats([r for r in grp if r['type'] == t])))
        print(f'{"TUTTI":22s}', fmt(stats(grp)))
    print('## ritaratura OLS vero = a + b·dB (finestra 1 s): per tipo (in-sample), RMSE dopo con LOCO')
    for t in sorted({r['type'] for r in sim}) + ['TUTTI']:
        g = sim if t == 'TUTTI' else [r for r in sim if r['type'] == t]
        if len(g) < 3: continue
        a, b, rm = ols(g); print(f'{t:22s} n={len(g):3d} a={a:7.2f} b={b:5.2f} rmse_in={rm:5.2f} rmse_loco={loco(g):5.2f} rmse_loco_solo_intercetta={loco(g, bias_only=True):5.2f}')
    print('## finestre: RMSE stima di fabbrica (1 finestra 1 s | 2 finestre 1 s | 2 finestre 0.5 s | tutto il segmento) e RMSE dopo bias per tipo')
    for t in sorted({r['type'] for r in sim}) + ['TUTTI']:
        g = sim if t == 'TUTTI' else [r for r in sim if r['type'] == t]
        v = []
        for k in ('db1', 'db2', 'db2h', 'dbfull'):
            e = np.array([est(r[k]) - r['true'] for r in g]); v.append((np.sqrt((e ** 2).mean()), e.std()))
        print(f'{t:22s} n={len(g):3d} ' + ' | '.join(f'{a:5.2f} (sd {s:4.2f})' for a, s in v))
    print('## 7440: bias stima-vero per bitrate, x265 (profilo VT) vs VT reale, segmenti ~%g s' % seg)
    for mb in (3, 5, 8, 12):
        g = [r for r in R if r['id'] == 'cam7440' and r['mbps'] == mb]; print(f'x265 {mb:2d}M', fmt(stats(g)))
    for mb in (4, 6, 8, 10, 12):
        g = [r for r in R if r['id'] == f'vt:7440_{mb}M']; print(f'VT   {mb:2d}M', fmt(stats(g)))
    print('## per clip x tipo (bias stima-vero)')
    for cid in res:
        g = [r for r in R if r['id'] == cid]; s = stats(g)
        if s: print(f'{cid:10s}', fmt(s), f"vero {min(r['true'] for r in g):.0f}-{max(r['true'] for r in g):.0f}")

if __name__ == '__main__':
    a = sys.argv
    if a[1] == 'run': run(json.load(open(a[2])), a[3], a[4])
    else:
        seg = float(a[a.index('--seg') + 1]) if '--seg' in a else 4.0; report(json.load(open(a[2])), seg)
