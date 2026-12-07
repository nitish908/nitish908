#!/bin/sh
# Builds dist/unused_search_finder-<version>.spl (a tar.gz Splunk can install via "Install app from file").
set -e
cd "$(dirname "$0")/.."
VER=$(sed -n 's/^version = //p' unused_search_finder/default/app.conf | head -1)
mkdir -p dist
find unused_search_finder -name '__pycache__' -prune -exec rm -rf {} + 2>/dev/null || true
OUT="dist/unused_search_finder-$VER.spl"
tar --owner=0 --group=0 -czf "$OUT" unused_search_finder
echo "$OUT"
