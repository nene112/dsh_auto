#!/bin/bash
# Upgrade the DSH fleet plugin in place (files only; restart DSH afterwards).
set -u
URL="https://39-107-32-117.sslip.io/fleet-dl/dsh-fleet-1.6.0-2.zip"
TMP=$(mktemp -d)
cd "$TMP" || exit 1
echo "downloading..."
curl -fsSL "$URL" -o fleet.zip || { echo "DOWNLOAD_FAILED"; exit 1; }
echo "size: $(wc -c < fleet.zip)"
rm -rf kit
mkdir kit
if command -v unzip >/dev/null 2>&1; then
  unzip -q -o fleet.zip -d kit || true
else
  python3 -m zipfile -e fleet.zip kit || true
fi
if [ ! -f kit/index.js ] || [ ! -f kit/package.json ]; then
  echo "EXTRACT_FAILED"
  ls -R kit | head -20
  exit 1
fi
DIR=""
for candidate in "$HOME/.dsh/plugins/dsh-fleet" "$HOME/.dsh/profiles"/*/node_modules/@local/dsh-fleet; do
  if [ -e "$candidate" ]; then
    DIR=$(readlink -f "$candidate")
    break
  fi
done
if [ -z "$DIR" ] || [ ! -f "$DIR/package.json" ]; then
  echo "PLUGIN_DIR_NOT_FOUND"
  exit 1
fi
if [ -d "$DIR" ]; then
  cp -a "$DIR" "$DIR.bak-$(date +%s)" || true
fi
cp -a kit/. "$DIR"/
echo "UPDATED $DIR"
grep '"version"' "$DIR/package.json" | head -1
ls -l "$DIR/index.js" "$DIR/client.js" | awk '{print $5, $9}'
