#!/usr/bin/env bash
# Build an installable Splunk package:  ./package.sh [output_dir]   (default: ./dist)
# Install with: Apps > Manage Apps > Install app from file, or `splunk install app <file>`.
set -euo pipefail

APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_ID="$(basename "$APP_DIR")"
OUT_DIR="${1:-$APP_DIR/dist}"
VERSION="$(sed -n 's/^version *= *//p' "$APP_DIR/default/app.conf" | head -n1)"
mkdir -p "$OUT_DIR"
OUT_DIR="$(cd "$OUT_DIR" && pwd)"
OUT="$OUT_DIR/${APP_ID}-${VERSION}.spl"

# Tests, caches, local overrides and build output are not part of the app.
tar -C "$(dirname "$APP_DIR")" -czf "$OUT" \
    --exclude='__pycache__' --exclude='*.pyc' --exclude='*.orig' \
    --exclude="$APP_ID/tests" --exclude="$APP_ID/dist" --exclude="$APP_ID/.gitignore" \
    --exclude="$APP_ID/package.sh" --exclude="$APP_ID/local" --exclude="$APP_ID/metadata/local.meta" \
    "$APP_ID"
echo "$OUT"
