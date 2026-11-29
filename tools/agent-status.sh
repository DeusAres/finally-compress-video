#!/usr/bin/env bash
# Stato dei subagenti: ultima riga di ogni file /tmp/claude-0/agent-status/<slug>.log (+ età in minuti).
# Uso: tools/agent-status.sh        → riepilogo   ·   tools/agent-status.sh <slug> → storia completa
D=/tmp/claude-0/agent-status; mkdir -p "$D"
if [ -n "$1" ]; then cat "$D/$1.log" 2>/dev/null || echo "nessuno stato per $1"; exit; fi
now=$(date +%s); shopt -s nullglob; f=("$D"/*.log)
[ ${#f[@]} -eq 0 ] && { echo "nessun subagente ha scritto stato"; exit; }
for x in "${f[@]}"; do age=$(( (now - $(stat -c %Y "$x")) / 60 )); printf '%-28s %3s min fa · %s\n' "$(basename "$x" .log)" "$age" "$(tail -n1 "$x")"; done
