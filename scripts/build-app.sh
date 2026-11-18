#!/usr/bin/env bash
# Builds the GPay Tracker Android APK (debug-signed, fine for personal install).
# Needs: Node, JDK 21, Android SDK (ANDROID_HOME). GitHub Actions has all three.
set -euo pipefail
cd "$(dirname "$0")/.."

BUILD_TARGET=app npx next build

# The app should open straight into the tracker, not the PDF toolkit home.
for d in merge split rotate watermark compress pdf-to-jpg images-to-pdf; do rm -rf "out/$d"; done
rm -f out/pdf.worker.min.mjs
cat > out/index.html <<'HTML'
<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<script>location.replace("/expenses/")</script>
HTML

npx cap sync android
(cd android && ./gradlew assembleDebug)
mkdir -p dist
cp android/app/build/outputs/apk/debug/app-debug.apk dist/GPay-Tracker.apk
echo "APK: dist/GPay-Tracker.apk"
