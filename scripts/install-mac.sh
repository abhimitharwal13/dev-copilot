#!/bin/bash
# Builds Dev Copilot from this checkout and installs it into /Applications.
# Usage: bash scripts/install-mac.sh   (or: npm run install:mac)
set -euo pipefail
cd "$(dirname "$0")/.."

# Node may live in ~/.local when there is no Homebrew.
for dir in "$HOME"/.local/node-*/bin; do
  if [ -d "$dir" ]; then PATH="$dir:$PATH"; fi
done
export PATH

if [ "$(uname -m)" = "arm64" ]; then ARCH=arm64; OUT="dist/mac-arm64"; else ARCH=x64; OUT="dist/mac"; fi
BUILT="$OUT/Dev Copilot.app"
APP="/Applications/Dev Copilot.app"

echo "==> Installing dependencies"
npm install --no-audit --no-fund

echo "==> Building"
npm run build

# Screenshot helper: captures the screen without the overlay, so the overlay doesn't blink.
# Optional: without Swift (Xcode Command Line Tools) the app falls back to fading the overlay out.
mkdir -p build/mac-helper
rm -f build/mac-helper/sck-capture
if xcrun --find swiftc >/dev/null 2>&1; then
  echo "==> Building the screenshot helper"
  xcrun swiftc -O -o build/mac-helper/sck-capture native/mac/sck-capture.swift \
    || echo "Screenshot helper did not build; the overlay will fade out during screenshots instead."
else
  echo "No swiftc found; the overlay will fade out during screenshots instead."
fi
npx electron-builder --mac dir --"$ARCH" --publish never

echo "==> Signing (ad hoc)"
codesign --force --deep -s - "$BUILT"

echo "==> Installing to /Applications"
pkill -f "Dev Copilot.app" || true
# A rebuilt app has a new signature, so the old Screen Recording grant no longer applies.
tccutil reset ScreenCapture dev.copilot.desktop || true
# Copy first, then swap, so a failed copy never leaves you without the app.
rm -rf "$APP.new"
ditto "$BUILT" "$APP.new"
xattr -cr "$APP.new"
rm -rf "$APP"
mv "$APP.new" "$APP"

echo "==> Opening Dev Copilot"
# Open by path: `open -a` can pick another copy of the app with the same bundle id.
open "$APP"
echo "Done. Press Cmd+Shift+S once and turn Screen Recording on for Dev Copilot when macOS asks."
