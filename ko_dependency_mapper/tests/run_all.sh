#!/usr/bin/env bash
# Run every test:  tests/run_all.sh
# The browser test needs node + playwright (+ chromium); it is skipped when they are missing.
set -euo pipefail
cd "$(dirname "$0")/.."
export PYTHONDONTWRITEBYTECODE=1
python3 -B -I -W error::ResourceWarning -m unittest discover -s tests -v
if command -v node >/dev/null && NODE_PATH="${NODE_PATH:-$(npm root -g 2>/dev/null)}" node -e "require('playwright')" 2>/dev/null; then
    NODE_PATH="${NODE_PATH:-$(npm root -g)}" node tests/ui_smoke.js "${1:-}"
else
    echo "skipping browser test (node/playwright not available)"
fi
