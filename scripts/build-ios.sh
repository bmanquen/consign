#!/usr/bin/env bash
# Builds the iPhone app as an App Store-signed .ipa for TestFlight, on a Mac with Xcode 27.1+ (a released one:
# Apple refuses uploads from a beta Xcode, so set DEVELOPER_DIR when the default is a beta).
# Usage: EXACT_APPLE_TEAM=<team ID> EXACT_APPLE_PROFILE=<App Store profile UUID> \
#        EXACT_STORE_CERT_SHA256=<distribution certificate SHA-256> EXACT_BUILD_NUMBER=<next build number> scripts/build-ios.sh
# Writes target/CoopInventory.ipa; upload it with `xcrun altool --upload-app` and an App Store Connect API key.
set -euo pipefail
: "${EXACT_APPLE_TEAM:?Set EXACT_APPLE_TEAM to the Apple team ID}"
: "${EXACT_APPLE_PROFILE:?Set EXACT_APPLE_PROFILE to the UUID of the App Store provisioning profile for app.id}"
: "${EXACT_STORE_CERT_SHA256:?Set EXACT_STORE_CERT_SHA256 to the SHA-256 of the Apple Distribution certificate}"
: "${EXACT_BUILD_NUMBER:?Set EXACT_BUILD_NUMBER above the last uploaded build}"
export API_BASE_URL=${API_BASE_URL:-https://bmanquen-inventory-management.expo.app/api}

root=$(cd "$(dirname "$0")/.." && pwd)
cd "$root"
version=${EXACT_VERSION:-$(bun -p 'require("./app.json").app.version')}
EXACT=${EXACT:-$root/../exact}
pin=$(sed -n 's/^EXACT_COMMIT=//p' scripts/build-web.sh)
[ "$(git -C "$EXACT" rev-parse HEAD)" = "$pin" ] || { echo "Check out Exact $pin in $EXACT first" >&2; exit 1; }
(cd "$EXACT" && cargo build --locked -p exact-cli --bin exact)
out=$(mktemp -d)
python3 -B "$EXACT/toolchain/mobile_worker.py" ios "$root" --icon assets/icon/icon-1024.png --privacy PrivacyInfo.xcprivacy \
  --version "$version" --build-number "$EXACT_BUILD_NUMBER" --out "$out/device-input" > "$out/worker.json"
approval=$(bun -p "require('$out/worker.json').expect")
"$EXACT/target/debug/exact" release ios --store-input "$out/device-input" --expect "$approval" --out "$out/ios-store" --json > "$out/release.json"
ipa=$(bun -p "require('$out/release.json').artifacts.map(a => a.path).find(p => p.endsWith('.ipa'))")
mkdir -p target
cp "$ipa" target/CoopInventory.ipa
echo "target/CoopInventory.ipa"
