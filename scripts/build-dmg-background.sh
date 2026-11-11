#!/bin/bash
# Renders desktop/dmg/background.html into the installer window background (1x + 2x in one TIFF).
# Needs Google Chrome; output is committed so release builds don't need it.
set -euo pipefail
cd "$(dirname "$0")/../desktop/dmg"
chrome="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
tmp=$(mktemp -d)
for s in 1 2; do
  "$chrome" --headless=new --disable-gpu --hide-scrollbars --force-device-scale-factor=$s \
    --window-size=660,400 --screenshot="$tmp/bg$s.png" "file://$PWD/background.html" >/dev/null 2>&1
done
tiffutil -cathidpicheck "$tmp/bg1.png" "$tmp/bg2.png" -out background.tiff >/dev/null
rm -rf "$tmp"
echo "wrote desktop/dmg/background.tiff"
