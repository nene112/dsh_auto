#!/usr/bin/env bash
# Install the DSH Fleet kit into a DSH profile and point it at the fixed relay.
# Re-running is safe. Linux and macOS.
set -euo pipefail

PROFILE="${PROFILE:-web}"
HUB_URL="${FLEET_HUB_URL:-https://39-107-32-117.sslip.io}"
TOKEN="${FLEET_TOKEN:-}"
NAME="${FLEET_NAME:-}"
DSH_BIN="${DSH_BIN:-}"

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DSH_HOME="${DSH_HOME:-$HOME/.dsh}"
PROFILE_DIR="$DSH_HOME/profiles/$PROFILE"
TARGET="$DSH_HOME/plugins/dsh-fleet"
FLEET_FILE="$DSH_HOME/fleet.json"
if [ -z "$TOKEN" ] && [ -f "$FLEET_FILE" ]; then
  TOKEN="$(sed -n 's/.*"token"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$FLEET_FILE" | head -1)"
fi
HUB_URL="${HUB_URL%/}"

step() { printf '\033[36m==> %s\033[0m\n' "$1"; }
ok()   { printf '\033[32mOK  %s\033[0m\n' "$1"; }
warn() { printf '\033[33mWARN %s\033[0m\n' "$1"; }

if [ ! -d "$PROFILE_DIR" ]; then
  echo "DSH profile '$PROFILE' not found at $PROFILE_DIR. Start DSH once on this machine, or set PROFILE." >&2
  exit 1
fi

step "Copying the plugin to $TARGET"
mkdir -p "$TARGET"
for item in index.js client.js provision.js package.json cordis.patch.yml README.md LICENSE icon.svg install.ps1 doctor.ps1 install.sh doctor.sh fleet-hub.mjs; do
  [ -f "$HERE/$item" ] && cp -f "$HERE/$item" "$TARGET/"
done
[ -d "$HERE/locale" ] && cp -Rf "$HERE/locale" "$TARGET/"
ok "plugin files in $TARGET"

step "Writing $FLEET_FILE"
if [ -f "$FLEET_FILE" ] && [ -z "$NAME" ]; then
  NAME="$(node -e 'try{const j=require(process.argv[1]);if(typeof j.name==="string")process.stdout.write(j.name)}catch{}' "$FLEET_FILE" 2>/dev/null || true)"
fi
cat > "$FLEET_FILE" <<JSON
{
  "hubUrl": "$HUB_URL",
  "hubUrls": ["$HUB_URL", "http://100.105.75.71:8787"],
  "token": "$TOKEN",
  "name": "$NAME",
  "serve": false
}
JSON
ok "settings written (name: ${NAME:-automatic hostname-port})"

find_bin() {
  if [ -n "$DSH_BIN" ] && [ -f "$DSH_BIN" ]; then printf '%s' "$DSH_BIN"; return 0; fi
  local candidates=(
    "$HERE/../node_modules/@deepseek-ai/dsh/lib/bin.js"
    "$PWD/node_modules/@deepseek-ai/dsh/lib/bin.js"
    "$(npm root -g 2>/dev/null | tail -n 1)/@deepseek-ai/dsh/lib/bin.js"
  )
  for candidate in "${candidates[@]}"; do
    [ -f "$candidate" ] && { printf '%s' "$candidate"; return 0; }
  done
  return 1
}

BIN="$(find_bin || true)"
if [ -n "$BIN" ]; then
  step "Installing the package into profile '$PROFILE'"
  node "$BIN" plugin --profile "$PROFILE" add "$TARGET" || warn "plugin add failed; check the output above"
  ok "package installed"
elif command -v dsh >/dev/null 2>&1; then
  step "Installing the package into profile '$PROFILE' via dsh"
  dsh plugin --profile "$PROFILE" add "$TARGET" || warn "plugin add failed"
else
  echo "Cannot find the DSH launcher. Re-run with DSH_BIN=/path/to/node_modules/@deepseek-ai/dsh/lib/bin.js" >&2
  exit 1
fi

MANIFEST="$PROFILE_DIR/package.json"
if [ -f "$MANIFEST" ]; then
  node - "$MANIFEST" <<'NODE' || warn "could not update $MANIFEST automatically"
const fs = require('fs')
const file = process.argv[2]
const manifest = JSON.parse(fs.readFileSync(file, 'utf8'))
manifest.dsh ??= {}
manifest.dsh.profile ??= {}
const bundles = Array.isArray(manifest.dsh.profile.bundles) ? manifest.dsh.profile.bundles : []
if (!bundles.includes('@local/dsh-fleet')) {
  bundles.push('@local/dsh-fleet')
  manifest.dsh.profile.bundles = bundles
  fs.writeFileSync(file, JSON.stringify(manifest, null, 2) + '\n')
  console.log('bundle selected')
} else {
  console.log('bundle already selected')
}
NODE
fi

step "Checking the relay"
if command -v curl >/dev/null 2>&1; then
  if curl -fsS --max-time 10 "$HUB_URL/fleet/health" >/dev/null 2>&1; then
    ok "relay reachable: $HUB_URL"
  else
    warn "relay not reachable from this machine yet: $HUB_URL"
    warn "Run fleet-hub.mjs on the relay host and expose it publicly (Tailscale Funnel or a TLS proxy)."
  fi
fi

echo
echo "Restart DSH on this machine, then ask the agent: '列出集群里的 DSH'."
