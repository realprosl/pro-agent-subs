#!/usr/bin/env bash
# Compila los plugins en build/ sin instalarlos, contra las fuentes de pro-agent (PRO_AGENT, ../pro-agent).
# Para usarlos no hace falta: /plugin install realprosl/pro-agent-subs chatgpt
set -euo pipefail
cd "$(dirname "$0")"
sources="$(cd "${PRO_AGENT:-../pro-agent}" && pwd)"
mkdir -p build
files=("$@"); [ ${#files[@]} -gt 0 ] || files=(plugins/*.ts)
for src in "${files[@]}"; do
  name="$(basename "$src" .ts)"
  etsc build "$src" --shared --no-progress --alias pro-agent "$sources" --binary "build/$name.so" >/dev/null
  echo "plugin: build/$name.so"
done
