#!/usr/bin/env bash
set -euo pipefail

loxi_root="$(cd "$(dirname "$0")/.." && pwd)"
loxi_host_ip="${LOXI_AI_HOST:-}"

if [[ -z "$loxi_host_ip" ]] && command -v tailscale >/dev/null 2>&1; then
  loxi_host_ip="$(tailscale ip -4 2>/dev/null | head -n 1 || true)"
fi
if [[ -z "$loxi_host_ip" && -x /Applications/Tailscale.app/Contents/MacOS/Tailscale ]]; then
  loxi_host_ip="$(/Applications/Tailscale.app/Contents/MacOS/Tailscale ip -4 2>/dev/null | head -n 1 || true)"
fi
if [[ -z "$loxi_host_ip" ]]; then
  loxi_host_ip="$(/sbin/ifconfig | /usr/bin/awk '$1 == "inet" && $2 ~ /^100\./ { print $2; exit }')"
fi
if [[ -z "$loxi_host_ip" ]]; then
  echo 'No encontré una IP de Tailscale activa. Abrí Tailscale y volvé a ejecutar este comando.' >&2
  exit 1
fi

if curl -fsS --max-time 2 "http://${loxi_host_ip}:${LOXI_AI_PORT:-8090}/health" >/dev/null 2>&1; then
  echo "Loxi AI ya está iniciado: http://${loxi_host_ip}:${LOXI_AI_PORT:-8090}"
  exit 0
fi

export LOXI_AI_HOST="$loxi_host_ip"
export LOXI_AI_LISTEN="$loxi_host_ip"
cd "$loxi_root"
echo "Iniciando Loxi AI en http://${loxi_host_ip}:${LOXI_AI_PORT:-8090}"
exec bash scripts/ai-local.sh --ollama
