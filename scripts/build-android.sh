#!/usr/bin/env bash
# Usage: EXACT_KEYSTORE=<upload keystore file> EXACT_KEYSTORE_PASSWORD=… EXACT_KEY_ALIAS=… EXACT_KEY_PASSWORD=… \
#        EXACT_BUILD_NUMBER=<next versionCode> scripts/build-android.sh
# Writes target/CoopInventory.aab; upload it in Play Console or with the Play Developer API.
set -euo pipefail
# The upload keystore is kept base64-encoded in the Amp project secret EXACT_KEYSTORE_B64, beside the other three.
if [ -z "${EXACT_KEYSTORE:-}" ] && [ -n "${EXACT_KEYSTORE_B64:-}" ]; then
  export EXACT_KEYSTORE=$(mktemp)
  trap 'rm -f "$EXACT_KEYSTORE"' EXIT
  base64 -d <<<"$EXACT_KEYSTORE_B64" >"$EXACT_KEYSTORE"
fi
: "${EXACT_KEYSTORE:?Set EXACT_KEYSTORE to the upload keystore file}"
: "${EXACT_KEYSTORE_PASSWORD:?Set EXACT_KEYSTORE_PASSWORD}"
: "${EXACT_KEY_ALIAS:?Set EXACT_KEY_ALIAS}"
: "${EXACT_KEY_PASSWORD:?Set EXACT_KEY_PASSWORD}"
# Play refuses a versionCode at or below any it has taken, on any track.
: "${EXACT_BUILD_NUMBER:?Set EXACT_BUILD_NUMBER above every versionCode uploaded to Play}"
export API_BASE_URL=${API_BASE_URL:-https://bmanquen-inventory-management.expo.app/api}
keystore_dir=$(cd "$(dirname "$EXACT_KEYSTORE")" && pwd)
EXACT_KEYSTORE=$keystore_dir/$(basename "$EXACT_KEYSTORE")
export EXACT_STORE_KEYSTORE=$EXACT_KEYSTORE EXACT_STORE_ALIAS=$EXACT_KEY_ALIAS EXACT_STORE_PASSWORD=$EXACT_KEYSTORE_PASSWORD
: "${EXACT_STORE_CERT_SHA256:?Set EXACT_STORE_CERT_SHA256 to the SHA-256 of the Play upload certificate}"
export EXACT_STORE_CERT_SHA256

root=$(cd "$(dirname "$0")/.." && pwd)
pin=$(sed -n 's/^EXACT_COMMIT=//p' "$root/scripts/build-web.sh")
exact_dir=${EXACT:-$root/../exact}
EXACT=$(cd "$exact_dir" && pwd) || { echo "Check out Exact $pin in $exact_dir first" >&2; exit 1; }
if [ -n "${EXACT_BUNDLETOOL:-}" ]; then
  bundletool_dir=$(cd "$(dirname "$EXACT_BUNDLETOOL")" && pwd)
  EXACT_BUNDLETOOL=$bundletool_dir/$(basename "$EXACT_BUNDLETOOL")
  export EXACT_BUNDLETOOL
fi
cd "$root"
version=${EXACT_VERSION:-$(bun -p 'require("./app.json").app.version')}
[ "$(git -C "$EXACT" rev-parse HEAD)" = "$pin" ] || { echo "Check out Exact $pin in $EXACT first" >&2; exit 1; }
(cd "$EXACT" && cargo build --locked -p exact-cli --bin exact)
out=$(mktemp -d)
if [ -z "${EXACT_BUNDLETOOL:-}" ]; then
  export EXACT_BUNDLETOOL="$out/bundletool-all-1.18.3.jar"
  curl -fsSL -o "$EXACT_BUNDLETOOL" https://github.com/google/bundletool/releases/download/1.18.3/bundletool-all-1.18.3.jar
fi
. scripts/stage.sh
stage "$out/consign"
python3 -B "$EXACT/toolchain/mobile_worker.py" android "$out/consign" --icon "$out/consign/assets/icon/icon-1024.png" \
  --version "$version" --build-number "$EXACT_BUILD_NUMBER" --out "$out/module" > "$out/worker.json"
approval=$(bun -p "require('$out/worker.json').expect")
(cd "$out/consign" && "$EXACT/target/debug/exact" release android --store-input "$out/module" --expect "$approval" \
  --version "$version" --build-number "$EXACT_BUILD_NUMBER" --out "$out/play" --json) > "$out/release.json"
aab=$(bun -p "require('$out/release.json').artifacts.map(a => a.path).find(p => p.endsWith('.aab'))")
mkdir -p target
cp "$aab" target/CoopInventory.aab
echo "target/CoopInventory.aab"
