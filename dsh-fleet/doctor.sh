#!/usr/bin/env bash
# Diagnose and repair a DSH Fleet install (Linux/macOS).
set -uo pipefail
DSH_HOME="${DSH_HOME:-$HOME/.dsh}"
PROFILE="${PROFILE:-web}"
PROFILE_DIR="$DSH_HOME/profiles/$PROFILE"
MANIFEST="$PROFILE_DIR/package.json"
TARGET="$DSH_HOME/plugins/dsh-fleet"
LINK="$PROFILE_DIR/node_modules/@local/dsh-fleet"
FLEET="$DSH_HOME/fleet.json"

ok()   { printf '\033[32mOK    %s\033[0m\n' "$1"; }
fix()  { printf '\033[36mFIXED %s\033[0m\n' "$1"; }
bad()  { printf '\033[31mFAIL  %s\033[0m\n' "$1"; }

[ -d "$PROFILE_DIR" ] || { bad "profile '$PROFILE' not found at $PROFILE_DIR"; exit 1; }
ok "profile: $PROFILE_DIR"

for f in index.js package.json cordis.patch.yml; do
  [ -f "$TARGET/$f" ] && ok "plugin file: $f" || bad "missing $TARGET/$f (re-run install.sh)"
done

# strip a UTF-8 BOM from JSON files (Windows installers used to write one)
for f in "$FLEET" "$MANIFEST"; do
  [ -f "$f" ] || continue
  first=$(head -c 3 "$f" | od -An -tx1 | tr -d ' \n')
  if [ "$first" = "efbbbf" ]; then
    tail -c +4 "$f" > "$f.tmp" && mv "$f.tmp" "$f"
    fix "removed UTF-8 BOM from $f"
  fi
done

if [ -f "$FLEET" ]; then
  node -e 'JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"))' "$FLEET" 2>/dev/null \
    && ok "fleet.json is valid JSON" || bad "fleet.json is not valid JSON"
else
  bad "missing $FLEET (re-run install.sh)"
fi

if [ -f "$MANIFEST" ]; then
  node -e 'JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"))' "$MANIFEST" 2>/dev/null \
    && ok "profile package.json is valid JSON" || bad "profile package.json is not valid JSON"
  grep -q '"@local/dsh-fleet"' "$MANIFEST" && ok "bundle is selected" || bad "bundle @local/dsh-fleet is not selected"
else
  bad "missing $MANIFEST"
fi

if [ -L "$LINK" ] || [ -d "$LINK" ]; then
  ok "profile link: $LINK"
else
  mkdir -p "$(dirname "$LINK")" && ln -s "$TARGET" "$LINK" && fix "created profile link to $TARGET"
fi

if [ -f "$FLEET" ]; then
  echo
  echo "Relay reachability:"
  node -e '
    const fs=require("fs");const j=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));
    const urls=(j.hubUrls&&j.hubUrls.length?j.hubUrls:[j.hubUrl]).filter(Boolean);
    (async()=>{for(const u of urls){try{const r=await fetch(u+"/fleet/health",{signal:AbortSignal.timeout(8000)});console.log("OK   "+u+" "+r.status+" "+(await r.text()).trim())}catch(e){console.log("FAIL "+u+" "+e.message)}}})()
  ' "$FLEET"
fi

echo
echo "After installing or repairing, restart DSH so the plugin reloads."
