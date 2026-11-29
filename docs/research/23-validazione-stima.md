# 23 — Validazione della stima di qualità per segmento (SSIM luma ½ ris. → VMAF)

Script: `tools/lab/validate_estimate.py` (replica `quality.js`: Y 8 bit, box 2×, SSIM x264 8×8, dB, `a+b·dB` con DEFAULT_CALIBRATION; finestra 1 s al centro; fotogrammi pari), profilo codifica `tools/lab/x265_vt_profile.sh`. VMAF = libvmaf v0.6.1, medio sul segmento intero.

## 1. Profilo x265 che imita VideoToolbox
Taratura su IMG_7440 (output VT v0.13 a 4/6/8/10/12 Mbps: VMAF 76.6/84.1/88.8/92.0/94.4; 3 keyframe, solo P).
Profilo: ultrafast, `bframes=0 b-adapt=0 rc-lookahead=0 aq-mode=0 cutree=0 scenecut=0 ref=1`, keyframe forzati ogni 4 s, VBV maxrate 1.5× / buffer 1 s, `ipratio=2.4`, **bitrate x265 = 0.77 × bitrate VT** (VT è meno efficiente di x265 ultrafast: a pari bitrate x265 dava +4/+2.6 VMAF a 4/12 Mbps; ctu=16, rd=1, me=dia, ecc. non hanno riprodotto la curva).
Scarto VMAF medio x265−VT: −0.7 / +0.2 / +0.6 / +0.7 / +0.5 (target ±1 ok). Artefatti: correlazione per fotogramma 0.73–0.76; keyframe x265 più scadenti (8 Mbps: 84.7 vs 93.0 VT), p5 x265 più alto di 3–5 punti (VT ha cali più profondi, sd 8.7 vs 7.3). **Limite**: sulla stessa 7440 la stima dell'app ha bias −5.4 con x265 e +0.5 con il VT vero, quindi il proxy sposta la relazione dB→VMAF di ~6 punti: i bias x265 sotto sono indicativi (±6), l'ordine dei tipi è più affidabile del valore assoluto.

## 2. Dati (limite onesto)
Le clip disponibili sono corte (1–3.5 s, solo 7440 8.7 s e una da 13 s): 15 sorgenti/modalità, 84 segmenti da ~4 s (140 da ~2 s), 4 bitrate ciascuna (VT-equivalenti 3–12 Mbps, ×0.6 per 30 fps; ×0.3 per 720p). Tipi: fotocamera HDR HLG (5 clip: movimento forte, medio, quasi fermo, una scena quasi nera), stesse in SDR via LUT Apple, registrazione schermo PQ (1 clip) raw e SDR via EETF, SDR nativo (2 clip, 8 bit).
Una clip quasi nera (Y≈1): SSIM≈1 (60 dB) → stima 100 contro VMAF vero 95–96 piatto a qualsiasi bitrate. Le stime sono limitate a 100.

## 3. Errore a 4 s (stima − VMAF vero), x265 profilo VT
| tipo | n | bias | RMSE | FP88 (stima≥88, vero<86) | FP app (stima≥90.5) |
|---|---|---|---|---|---|
| cam HLG | 32 | +2.4 | 7.3 | 12.5% (21 pass) | 3.1% (18) |
| cam HLG, scura | 4 | +4.1 | 4.1 | 0% | 0% |
| cam SDR (LUT) | 28 | +3.8 | 7.3 | 14.3% (18) | 10.7% (17) |
| cam SDR scura | 4 | +5.2 | 5.2 | 0% | 0% |
| schermo PQ | 4 | +9.0 | 10.3 | 25% (4) | 25% (4) |
| schermo SDR (EETF) | 4 | +11.2 | 13.4 | 25% (4) | 25% (4) |
| SDR nativo | 8 | +3.1 | 5.6 | 12.5% (6) | 0% (4) |
| **tutti** | 84 | +3.9 | 7.5 | 13.1% | 7.1% (55) |
Spread tra clip: bias per clip da −5.4 (7440, la clip di taratura) a +12.3 (HLG ad alto movimento); senza la 7440 le fotocamere HLG hanno bias mediano +4.8 (p90 +10.4), SDR-LUT +5.8 (p90 +11.0), schermo +8.3. Con 2 s: simile (RMSE 7.4).
**Output VT reali** (stessa misura, 7440 v0.13, 10 segmenti): bias −0.8/−0.1/+0.8/+1.3/+1.2 (4/6/8/10/12 M), RMSE 2.6–3.5, FP 0%. SDR 29-nov v0.39.5: stima 100 vs 95.5 (+4.5, 1 segmento). Schermo v0.39.5: VMAF 72 vs mia conversione EETF, ma riferimento diverso da quello dell'app (tone map): non valido come misura di compressione.

## 4. Ritaratura: raccomandazioni
- Il guasto non è la finestra: è l'offset per clip (sd tra clip ≈ 7 VMAF) contro sd residuo di calibrazione 2.5. Il margine +1 sd (≈ +2.5) copre solo la clip di taratura.
- Intercetta (ssimDb→VMAF, abbassare la stima = `a` più basso): HLG −5 (fino a −10 per movimento forte), SDR da LUT −6, SDR nativo −3, schermo PQ/SDR −9 (n=1 clip, da confermare). Pendenza: i fit OLS per tipo danno b 2–3.6 (VT su 7440 a 4 s: 2.97) contro 4.085; con campioni così scarsi non ritararla, sposta solo l'intercetta.
- Margine: con `a` corretto l'sd resta 5–6; per FP<5% serve stima ≥ ~93 (cam HLG: 1/19 FP; SDR LUT 1/17) ≈ +5 VMAF ≈ +40% bitrate: decisione di prodotto. In alternativa alzare `marginSd` da 1 a ~2 sulla calibrazione corretta.
- Scene quasi nere: limitare la stima a ≤ 95 (SSIM satura) e non usare il dB per decidere; il VMAF è piatto, basta il bitrate minimo.
- Schermo: calibrazione dedicata (a≈40.7, b≈2.2 PQ; a≈20, b≈3.4 SDR in-sample, RMSE 0.8–1.8) ma su una sola clip: raccogliere 2–3 registrazioni schermo prima di adottarla.
- Leave-one-clip-out: la sola intercetta per tipo (RMSE 8–10) non batte la stima di fabbrica (7.3) → la correzione per tipo non generalizza finché mancano clip; per ora offset globale prudente.
- **Due finestre per segmento: non vale il costo.** Su segmenti da 4 s delle clip lunghe: RMSE 5.4 (1 finestra) vs 6.5 (2×1 s) vs 6.9 (2×0.5 s) vs 6.0 (segmento intero); a 2 s: 6.8 / 6.0 / 5.8 / 6.1 (n=80, differenza entro il rumore). Anche la finestra ideale (tutto il segmento) non riduce l'errore: dipende dalla mappa metrica→VMAF, non dal campionamento.
- Prima di applicare: rimisurare con almeno 3 clip da 8–12 s per tipo e, se possibile, output VT reali di una seconda sorgente (il proxy x265 sposta di ~6 punti).
