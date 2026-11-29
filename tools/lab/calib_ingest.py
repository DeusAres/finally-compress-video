#!/usr/bin/env python3
"""Bundle di «Taratura» dell'app (v0.41, index.html runCalib) → VMAF vero di ogni codifica reale contro il suo originale,
confronto con la stima registrata dall'app, accumulo in tools/lab/calib_db.csv e nuova correzione per tipo di sorgente.

Uso: python3 -I tools/lab/calib_ingest.py BUNDLE.zip [BUNDLE2.zip ...] [--db FILE] [--include-test] [--dry]
  env: VMAF (CLI libvmaf, come vmaf_score.sh), MODELS (cartella dei modelli), THREADS (4)
Dominio dell'app: la stima confronta i frame che l'app dà all'encoder con quelli decodificati. Quindi il riferimento è
l'originale portato nello stesso dominio:
  HDR 10 bit, HDR8, sorgente SDR → nessuna conversione (stesso transfer/primarie dell'uscita);
  modalità SDR da HLG → 8 bit come VideoDecoder → LUT Apple 33³ dell'app (vendor/lut/apple_hlg_sdr33.bin) → BT.709;
  modalità SDR da PQ  → 8 bit → EETF BT.2390 della formula dello shader (sdr_pq_lab.t_pq, bianco 100 nit, γ 2.4) cotta in una LUT 33³.
In tutti i casi il riferimento è scalato (bicubico) alle dimensioni dell'uscita (come la luma dell'app) e tagliato agli N frame codificati.
VMAF: intero spezzone e finestra di prova (frame window.rel del meta.json: è lì che l'app ha stimato).
Il DB contiene solo numeri e il tipo di sorgente (niente nomi di file né UA). Righe H.264 (Chromium, h264Fallback) escluse
dal calcolo della correzione salvo --include-test.
"""
import csv, hashlib, importlib.util, json, os, shutil, subprocess, sys, tempfile, zipfile
from statistics import mean, pstdev

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.abspath(os.path.join(HERE, '..', '..'))
VMAF = os.environ.get('VMAF', '/tmp/claude-0/lab/vmaf-src/libvmaf/build/tools/vmaf')
MODELS = os.environ.get('MODELS', '/tmp/claude-0/lab/vmaf-src/model')
CAP = 95.0
COLS = ['bundle', 'app', 'mode', 'src_kind', 'src_codec', 'out_codec', 'test', 'out_w', 'out_h', 'fps', 'clip', 'n_frames', 'win_frames',
        'src_mbps', 'rate_mbps', 'real_mbps', 'trial_mbps', 'ssimdb', 'ssimdb_low', 'vmaf_raw', 'offset', 'vmaf_est',
        'vmaf_clip', 'vmaf_clip_p5', 'vmaf_win', 'vmaf_win_p5', 'err_win', 'conv']


def run(cmd, **kw):
    r = subprocess.run(cmd, capture_output=True, text=True, **kw)
    if r.returncode: raise RuntimeError(f"{os.path.basename(cmd[0])} fallito: {r.stderr.strip()[-400:]}")
    return r.stdout


def load_mod(name, file):
    spec = importlib.util.spec_from_file_location(name, os.path.join(HERE, file)); m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m); return m


def write_cube(path, rgb):
    """rgb: array (N,N,N,3) indicizzato [b][g][r] (r più veloce, come .cube)."""
    n = rgb.shape[0]
    with open(path, 'w') as f:
        f.write(f'LUT_3D_SIZE {n}\n')
        for v in rgb.reshape(-1, 3): f.write(f'{v[0]:.6f} {v[1]:.6f} {v[2]:.6f}\n')


def make_cube(kind, tmp, pq_peak):
    import numpy as np
    if kind == 'hlg':  # LUT dell'app: uint16 LE, r più veloce, poi g, poi b (sdr_apple_lab)
        raw = np.fromfile(os.path.join(REPO, 'vendor', 'lut', 'apple_hlg_sdr33.bin'), dtype='<u2').astype(np.float64) / 65535
        n = round((raw.size / 3) ** (1 / 3)); rgb = raw.reshape(n, n, n, 3)
        conv = 'hlg-lut-apple33'
    else:  # PQ: formula dello shader (EETF BT.2390, bianco 100 nit, picco pq_peak, γ 2.4)
        PQ = load_mod('pqlab', 'sdr_pq_lab.py'); n = 33
        g = np.linspace(0, 1, n); B, G, R = np.meshgrid(g, g, g, indexing='ij')
        rgb = PQ.t_pq(np.stack([R, G, B], -1), W=100.0, LW=float(pq_peak or 1000), J=0.0, E='1886')
        conv = f'pq-eetf{int(pq_peak or 1000)}-lut33'
    p = os.path.join(tmp, f'{kind}.cube'); write_cube(p, np.clip(rgb, 0, 1)); return p, conv


def to_y4m(src, out, w, h, n, pre=''):
    vf = (pre + ',' if pre else '') + f'scale={w}:{h}:flags=bicubic'
    run(['ffmpeg', '-v', 'error', '-y', '-i', src, '-map', '0:v:0', '-an', '-vf', vf, '-frames:v', str(n), '-strict', '-1', '-pix_fmt', 'yuv420p10le', out])


def vmaf_frames(ref, dist, tmp):
    o = os.path.join(tmp, 'v.json')
    run([VMAF, '-r', ref, '-d', dist, '--threads', os.environ.get('THREADS', '4'), '--quiet', '--model', f'path={MODELS}/vmaf_v0.6.1.json:name=vmaf', '--json', '-o', o])
    return [f['metrics']['vmaf'] for f in json.load(open(o))['frames']]


def pooled(v):
    s = sorted(v); return (mean(v), s[int(0.05 * (len(s) - 1))]) if v else (float('nan'), float('nan'))


def ingest(bundle, rows_out):
    with tempfile.TemporaryDirectory(prefix='fcv-calib-') as tmp:
        ex = os.path.join(tmp, 'x'); os.makedirs(ex)
        with zipfile.ZipFile(bundle) as z:
            bad = z.testzip()
            if bad: raise RuntimeError(f'ZIP corrotto: {bad}')
            for nm in z.namelist():  # solo nomi semplici: niente percorsi fuori dalla cartella
                if os.path.basename(nm) != nm or nm.startswith('.'): raise RuntimeError(f'nome non ammesso nel bundle: {nm!r}')
            z.extractall(ex)
        raw = open(os.path.join(ex, 'meta.json'), 'rb').read(); meta = json.loads(raw)
        if meta.get('kind') != 'fcv-calib': raise RuntimeError('meta.json non è un bundle di taratura')
        bid = hashlib.sha1(raw).hexdigest()[:12]
        mode, cp, out, src = meta['mode'], meta['colorPlan'], meta['out'], meta['source']
        kind = cp.get('kind') or 'unknown'
        rot = out.get('rotationInTrack') or 0
        W, H = (out['height'], out['width']) if rot in (90, 270) else (out['width'], out['height'])  # ffmpeg ruota l'uscita come l'originale
        pre, conv = '', 'none'
        if mode == 'sdr' and kind in ('hlg', 'pq'):
            cube, conv = make_cube(kind, tmp, src.get('pqPeak'))
            pre = (f'format=yuv420p,scale=in_color_matrix=bt2020:in_range=tv:out_range=pc,format=rgb48le,lut3d=file={cube}:interp=tetrahedral,'
                   'scale=out_color_matrix=bt709:out_range=tv,format=yuv420p')
        test = bool(out.get('h264Fallback'))
        print(f"\n== {os.path.basename(bundle)} [{bid}] app {meta['app']} · modo {mode} · sorgente {kind} {src.get('codec')} {src.get('displayW')}×{src.get('displayH')} "
              f"{src.get('fps')} fps → {out['codec']} {out['width']}×{out['height']}{' · ⚠️ H.264 di prova (Chromium)' if test else ''} · conversione {conv}")
        print(f"{'clip':6}{'Mbps':>6}{'reale':>7}{'prova':>7}{'ssimDb':>8}{'grezza':>8}{'stima':>7}{'VMAFwin':>8}{'p5':>6}{'VMAFclip':>9}{'err':>7}")
        for c in meta['clips']:
            ref = os.path.join(tmp, 'ref.y4m'); n0 = None
            for e in c['encodes']:
                n = e['nFrames']
                if n0 != n: to_y4m(os.path.join(ex, c['orig']), ref, W, H, n, pre); n0 = n
                dist = os.path.join(tmp, 'dist.y4m'); to_y4m(os.path.join(ex, e['file']), dist, W, H, n)
                v = vmaf_frames(ref, dist, tmp); a, b = c['window']['rel']
                if len(v) < n: print(f'  ⚠️ {e["file"]}: VMAF su {len(v)} frame invece di {n} (originale più corto?)')
                vc, vc5 = pooled(v); vw, vw5 = pooled(v[a:b])
                est = e['est']; err = vw - est['vmaf']
                print(f"{c['id']:6}{e['rate'] / 1e6:6.0f}{e['realBps'] / 1e6:7.2f}{est['trialBps'] / 1e6:7.2f}{est['ssimDb']:8.2f}{est['vmafRaw']:8.1f}{est['vmaf']:7.1f}{vw:8.1f}{vw5:6.1f}{vc:9.1f}{err:+7.1f}")
                rows_out.append(dict(bundle=bid, app=meta['app'], mode=mode, src_kind=kind, src_codec=src.get('codec'), out_codec=out['codec'], test=int(test),
                                     out_w=out['width'], out_h=out['height'], fps=src.get('fps'), clip=c['id'], n_frames=n, win_frames=b - a,
                                     src_mbps=round(c['srcBps'] / 1e6, 3), rate_mbps=e['rate'] / 1e6, real_mbps=round(e['realBps'] / 1e6, 3), trial_mbps=round(est['trialBps'] / 1e6, 3),
                                     ssimdb=est['ssimDb'], ssimdb_low=est['ssimDbLow'], vmaf_raw=est['vmafRaw'], offset=est['offset'], vmaf_est=est['vmaf'],
                                     vmaf_clip=round(vc, 3), vmaf_clip_p5=round(vc5, 3), vmaf_win=round(vw, 3), vmaf_win_p5=round(vw5, 3), err_win=round(err, 3), conv=conv))


def summary(rows, include_test, cal_a):
    groups = {}
    for r in rows:
        if int(r['test']) and not include_test: continue
        vt = float(r['vmaf_win'])
        if not vt < CAP: continue  # oltre il tetto la stima è saturata: non informa sull'intercetta
        groups.setdefault((r['src_kind'], r['mode']), []).append(r)
    print('\n== correzione per tipo (finestra di prova, VMAF vero < 95)' + (' · incluse le righe di prova H.264' if include_test else ''))
    if not groups: print('  nessuna riga utile'); return
    print(f"{'sorgente':10}{'modo':6}{'n':>4}{'offset ora':>11}{'nuovo':>7}{'sd':>6}{'errore medio ora':>17}{'nuova intercetta a':>20}")
    for (k, m), g in sorted(groups.items()):
        d = [float(r['vmaf_win']) - float(r['vmaf_raw']) for r in g]; cur = [float(r['offset']) for r in g]; e = [float(r['err_win']) for r in g]
        off = mean(d)
        print(f"{k:10}{m:6}{len(g):4}{mean(cur):11.1f}{off:7.1f}{pstdev(d) if len(d) > 1 else 0:6.2f}{mean(e):+17.2f}{cal_a + off:20.3f}")
    print('  (nuovo = offset da mettere in colorinfo.estOffset; intercetta = DEFAULT_CALIBRATION.a + nuovo, a pendenza invariata)')


def main():
    args = sys.argv[1:]; db = os.path.join(HERE, 'calib_db.csv'); include_test = dry = False; bundles = []
    i = 0
    while i < len(args):
        a = args[i]
        if a == '--db': db = args[i + 1]; i += 2; continue
        if a == '--include-test': include_test = True
        elif a == '--dry': dry = True
        elif a.startswith('-'): sys.exit(__doc__)
        else: bundles.append(a)
        i += 1
    if not bundles: sys.exit(__doc__)
    if not os.path.exists(VMAF): sys.exit(f'CLI libvmaf non trovata: {VMAF} (env VMAF=…)')
    if not shutil.which('ffmpeg'): sys.exit('ffmpeg non trovato')
    old = list(csv.DictReader(open(db))) if os.path.exists(db) else []
    seen = {(r['bundle'], r['clip'], r['rate_mbps']) for r in old}
    new = []; cal_a = 32.713
    for b in bundles: ingest(b, new)
    add = [r for r in new if (r['bundle'], r['clip'], str(r['rate_mbps'])) not in seen]
    if not dry and add:
        exists = os.path.exists(db)
        with open(db, 'a', newline='') as f:
            w = csv.DictWriter(f, fieldnames=COLS)
            if not exists: w.writeheader()
            w.writerows(add)
    print(f"\nDB {db}: {len(add)} righe nuove{' (non scritte: --dry)' if dry else ''}, {len(new) - len(add)} già presenti, totale {len(old) + (0 if dry else len(add))}")
    summary(old + add, include_test, cal_a)


if __name__ == '__main__':
    main()
