#!/usr/bin/env bash
# Builds the GPay Tracker Android APK (debug-signed, fine for personal install).
# Needs: Node, JDK 21, Android SDK (ANDROID_HOME). GitHub Actions has all three.
set -euo pipefail
cd "$(dirname "$0")/.."

BUILD_TARGET=app npx next build

# Capacitor serves index.html for every path without a file extension, so the
# tracker must BE index.html (a redirect to /expenses/ would loop forever).
for d in merge split rotate watermark compress pdf-to-jpg images-to-pdf; do rm -rf "out/$d"; done
rm -f out/pdf.worker.min.mjs
cp out/expenses/index.html out/index.html

npx cap sync android
(cd android && ./gradlew assembleDebug)
mkdir -p dist
cp android/app/build/outputs/apk/debug/app-debug.apk dist/GPay-Tracker.apk
echo "APK: dist/GPay-Tracker.apk"
