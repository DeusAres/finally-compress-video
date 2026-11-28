#!/usr/bin/env python3
"""PQ (HDR10, es. registrazioni dello schermo iPhone) -> SDR BT.709: varianti dello shader contro il riferimento ffmpeg.

Uso: python3 -I tools/lab/sdr_pq_lab.py SORGENTE_PQ.mp4 [NOSTRO_SDR.mov ...]   env: STEP (frame tra i campioni, 15)
Ingresso come VideoDecoder: NV12 8 bit di PQ grezzo (BT.2020 limitato). Matematica identica a app/lib/sdrpath.js (WGSL pqsdr / LUT).
Riferimenti ffmpeg: zscale (tin=smpte2084, t=linear, npl=W) -> p=bt709 -> tonemap=mobius:desat=0 -> t=bt709 (W = 100 e 203 nit).
Varianti: «pq» = EOTF ST 2084 -> BT.2020->709 -> BT.2390 EETF (max-RGB, picco 1000 -> bianco W) -> gamut morbido -> γ 2.4 (o OETF BT.709);
«pq2hlg» = BT.2100 PQ->HLG (1000 nit; ×g: bianco W portato a 203 nit) -> 3D LUT Apple (vendor/lut/apple_hlg_sdr33.bin);
«v0392» = come la v0.39.2 (PQ R'G'B' riscritto BT.709 senza conversione). NOSTRO_SDR = file SDR prodotto (stessi frame).
Colonne: ΔE2000 medio / p95 contro ciascun riferimento (decodifica BT.709 γ 2.4, mezza risoluzione), luma media (codici 8 bit).
"""
import importlib.util, os, subprocess, sys
import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
_s = importlib.util.spec_from_file_location('al', os.path.join(HERE, 'sdr_apple_lab.py')); AL = importlib.util.module_from_spec(_s); _s.loader.exec_module(AL)
TM = AL.TM
LUTP = os.path.join(HERE, '..', '..', 'vendor', 'lut', 'apple_hlg_sdr33.bin')
STEP = int(os.environ.get('STEP', '15'))
M1, M2, C1, C2, C3 = 0.1593017578125, 78.84375, 0.8359375, 18.8515625, 18.6875

def pq_eotf(e):  # segnale PQ -> nit
    x = np.clip(e, 0, 1) ** (1 / M2); return 10000 * (np.maximum(x - C1, 0) / (C2 - C3 * x)) ** (1 / M1)
def pq_oetf(n):  # nit -> segnale PQ
    y = np.clip(n / 10000, 0, 1) ** M1; return ((C1 + C2 * y) / (1 + C3 * y)) ** M2
def eetf(n, lw, lt):  # BT.2390 EETF (in PQ): nit sorgente [0, lw] -> nit display [0, lt]
    mi = pq_oetf(lw); e1 = pq_oetf(n) / mi; ml = pq_oetf(lt) / mi; ks = 1.5 * ml - 0.5
    a = np.clip((e1 - ks) / max(1 - ks, 1e-6), 0, 1); a2, a3 = a * a, a * a * a
    e2 = np.where(e1 > ks, (2 * a3 - 3 * a2 + 1) * ks + (a3 - 2 * a2 + a) * (1 - ks) + (-2 * a3 + 3 * a2) * ml, e1)
    return pq_eotf(np.minimum(e2, ml) * mi)
def t_pq(e, W=100.0, LW=1000.0, J=0.0, E='709'):  # bianco W nit = 100 % SDR; J>0: mobius (lineare fino a J), J=0: EETF BT.2390 verso W; E='1886': γ 2.4
    l = np.maximum(pq_eotf(e) @ TM.M.T, 0); sg = np.maximum(TM.mx(l), 1e-6)
    o = TM.mob(sg / W, J, LW / W) if J > 0 else eetf(sg, LW, W) / W
    v = TM.gam(l * (np.minimum(o, 1) / sg)); return np.clip(v, 0, 1) ** (1 / 2.4) if E == '1886' else TM.oetf(v)
def pq2hlg(e, g=1.0):  # BT.2100: PQ (luce del display) -> HLG 1000 nit (inversa OOTF γ 1.2, OETF HLG)
    d = np.minimum(pq_eotf(e) * g, 1000) / 1000; ys = np.maximum(d @ TM.K20, 1e-9)[..., None]
    s = d / ys ** (0.2 / 1.2); a, b, c = 0.17883277, 0.28466892, 0.55991073
    return np.where(s <= 1 / 12, np.sqrt(3 * np.maximum(s, 0)), a * np.log(np.maximum(12 * s - b, 1e-9)) + c)
def v0392(e): return np.clip(e, 0, 1)

def main():
    src, ours = sys.argv[1], sys.argv[2:]
    w, h = (int(x) for x in AL.probe(src, 'stream=width,height').split(',')[:2])
    nf = int(AL.probe(src, 'stream=nb_frames').strip(',') or 0) or 120
    L = np.fromfile(LUTP, '<u2').astype(np.float64).reshape(-1, 3) / 65535; AL.N = 33
    picks = set(range(0, nf, STEP))
    def sel(gen): return [x for i, x in enumerate(gen) if i in picks]
    S = sel(AL.frames(src, nf, True))
    R = {f'ff{W}': [AL.sdr_rgb(*f) for f in sel(frames_vf(src, f'zscale=tin=smpte2084:pin=bt2020:min=bt2020nc:rin=tv:t=linear:npl={W},format=gbrpf32le,zscale=p=bt709,tonemap=mobius:desat=0:peak={1000 / W},zscale=t=bt709:p=bt709:m=bt709:r=tv,format=yuv420p10le', w, h))] for W in (100, 203)}
    V = {'v0392 (PQ come BT.709)': v0392,
         'pq EETF→100 γ2.4 (app)': lambda e: t_pq(e, 100, E='1886'),  # = WGSL pqsdr, SDR.pqWhiteNits 100
         'pq EETF→203 γ2.4': lambda e: t_pq(e, 203, E='1886'), 'pq EETF→100 OETF709': lambda e: t_pq(e, 100),
         'pq W100 mobius.6 γ2.4': lambda e: t_pq(e, 100, J=0.6, E='1886'),
         'pq2hlg+LUT': lambda e: AL.lut_apply(L, pq2hlg(e).reshape(-1, 3)).reshape(e.shape),
         'pq2hlg×2.03+LUT': lambda e: AL.lut_apply(L, pq2hlg(e, 2.03).reshape(-1, 3)).reshape(e.shape)}
    rows = {k: [] for k in list(V) + [os.path.basename(o) for o in ours] + list(R)}
    for k, f in V.items():
        for y, u, v in S: rows[k].append(AL.q8(f(AL.hlg_rgb(np.round(y), np.round(u), np.round(v)))))  # 8 bit come VideoDecoder
    for o in ours: rows[os.path.basename(o)] = [AL.sdr_rgb(*f) for f in sel(AL.frames(o, nf, False))]
    for k in R: rows[k] = R[k]
    refl = {k: [AL.lab(x) for x in R[k]] for k in R}
    print(f'{os.path.basename(src)}: {len(S)} frame (ogni {STEP}), {w}×{h} a mezza risoluzione')
    print(f"{'variante':24}" + ''.join(f'{"ΔE " + k:>16}' for k in R) + f"{'Ymean':>8}")
    for k, xs in rows.items():
        de = {r: np.concatenate([AL.de2000(a, AL.lab(x)).ravel() for a, x in zip(refl[r], xs)]) for r in R}
        ym = np.mean([TM.ycc(np.clip(x, 0, 1))[0].mean() for x in xs])
        print(f'{k:24}' + ''.join(f'{de[r].mean():9.2f} /{np.percentile(de[r], 95):5.1f}' for r in R) + f'{ym:8.1f}')

def frames_vf(src, vf, w, h):
    p = subprocess.Popen(['ffmpeg', '-v', 'error', '-noautorotate', '-i', src, '-vf', vf, '-f', 'rawvideo', '-pix_fmt', 'yuv420p10le', '-'], stdout=subprocess.PIPE)
    fs = w * h * 3 // 2
    while True:
        b = p.stdout.read(fs * 2)
        if len(b) < fs * 2: break
        a = np.frombuffer(b, '<u2').astype(np.float32) / 4
        yield a[:w * h].reshape(h // 2, 2, w // 2, 2).mean((1, 3)), a[w * h:w * h * 5 // 4].reshape(h // 2, w // 2), a[w * h * 5 // 4:].reshape(h // 2, w // 2)
    p.wait()

if __name__ == '__main__':
    main()
