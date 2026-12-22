#!/usr/bin/env bash
# Compila y prueba. Necesita etsc, python3, curl y un pro-agent ya compilado (PRO_AGENT, ../pro-agent).
set -euo pipefail
cd "$(dirname "$0")"
./build.sh
python3 -I tests/test.py
