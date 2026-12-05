#!/bin/sh
# Renders the home screen icons from public/log.svg with headless Chrome: the mark on a square of its own disc
# colour, which iOS and Android round off themselves. Run from web/ after regenerating log.svg.
set -e
chrome="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
tmp=$(mktemp -d)
for spec in 180:apple-touch-icon 192:icon-192 512:icon-512; do
  n=${spec%%:*}
  printf '<!doctype html><body style="margin:0;background:#f4e8d4"><img src="file://%s/public/log.svg" style="display:block;width:%spx;height:%spx">' "$PWD" "$n" "$n" > "$tmp/icon.html"
  "$chrome" --headless=new --disable-gpu --hide-scrollbars --allow-file-access-from-files --force-device-scale-factor=1 \
    --window-size="$n,$n" --screenshot="public/${spec#*:}.png" "file://$tmp/icon.html" 2>/dev/null
done
rm -r "$tmp"
