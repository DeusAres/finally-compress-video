#!/usr/bin/env bash
# Profilo x265 che imita l'encoder HEVC VideoToolbox realtime dell'iPhone (curva VMAF vs bitrate di IMG_7440 v0.13).
# Uso: x265_vt_profile.sh IN OUT MBPS [PIXFMT=yuv420p10le] [KEYSEC=4]   (PIXFMT yuv420p = Main 8 bit, yuv420p10le = Main10)
# Env: VT_EFF (efficienza di VT rispetto a x265 ultrafast, default 0.77: x265 riceve 0.77 × MBPS), PRESET (ultrafast).
# Taratura (tools/lab/validate_estimate.py, docs/research/23): senza B-frame, senza lookahead/cutree/AQ, latenza bassa, GOP con
# keyframe forzati ogni KEYSEC s, VBV ~1 s (maxrate 1.5×). Scarto sul VMAF medio vs VT reale a 4/6/8/10/12 Mbps: <= 1 punto.
set -euo pipefail
IN=$1; OUT=$2; MB=$3; PF=${4:-yuv420p10le}; KS=${5:-4}
RK=$(python3 -c "print(int($MB*1000*${VT_EFF:-0.77}))")
ffmpeg -v error -y -i "$IN" -c:v libx265 -preset "${PRESET:-ultrafast}" -b:v "${RK}k" -pix_fmt "$PF" -tag:v hvc1 \
  -force_key_frames "expr:gte(t,n_forced*$KS)" \
  -x265-params "log-level=error:ipratio=2.4:bframes=0:b-adapt=0:rc-lookahead=0:aq-mode=0:cutree=0:scenecut=0:keyint=1000:min-keyint=1:ref=1:frame-threads=1:vbv-maxrate=$((RK*3/2)):vbv-bufsize=$RK:range=limited${VT_X265_EXTRA:+:$VT_X265_EXTRA}" "$OUT"
