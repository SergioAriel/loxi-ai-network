#!/usr/bin/env bash
set -euo pipefail
loxi_root="$(cd "$(dirname "$0")/.." && pwd)"
loxi_node="${LOXI_NODE_BIN:-}"
if [[ -z "$loxi_node" ]]; then
  for candidate in /usr/local/bin/node /opt/homebrew/opt/node@22/bin/node "$(command -v node 2>/dev/null || true)"; do
    if [[ -n "$candidate" && -x "$candidate" ]] && "$candidate" --version >/dev/null 2>&1; then
      loxi_node="$candidate"
      break
    fi
  done
fi
if [[ -z "$loxi_node" ]]; then
  echo 'Node.js 20 o superior no está disponible. Definí LOXI_NODE_BIN con un ejecutable válido.' >&2
  exit 1
fi
if [[ ! -x "$loxi_root/protocol/target/debug/loxi-orchestrator" ]]; then
  cargo build --manifest-path "$loxi_root/protocol/Cargo.toml" -p loxi-orchestrator
fi
if ! (cd "$loxi_root/sdk/ai" && "$loxi_node" --input-type=module -e "await import('ws'); await import('@langchain/langgraph')") >/dev/null 2>&1; then
  echo 'Install dependencies with npm install at the repository root before starting.' >&2
  exit 1
fi
if [[ -f "$loxi_root/sdk/ai-ui/package.json" ]] && (cd "$loxi_root/sdk/ai-ui" && "$loxi_node" --input-type=module -e "await import('next')") >/dev/null 2>&1; then
  if [[ ! -f "$loxi_root/sdk/ai-ui/dist/index.html" ]] || find "$loxi_root/sdk/ai-ui/app" -type f -newer "$loxi_root/sdk/ai-ui/dist/index.html" -print -quit | grep -q .; then
    echo 'Construyendo la interfaz de Loxi AI…'
    (cd "$loxi_root/sdk/ai-ui" && PATH="$(dirname "$loxi_node"):$PATH" npm run build)
  fi
elif [[ -f "$loxi_root/sdk/ai-ui/package.json" ]]; then
  echo 'Faltan dependencias de sdk/ai-ui; ejecutá npm install en la raíz.' >&2
fi
exec "$loxi_node" "$loxi_root/sdk/ai/src/local.mjs" "$@"
