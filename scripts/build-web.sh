#!/usr/bin/env bash
# Builds the Exact app into public/, which `expo export` ships beside the /api routes.
# Usage: API_BASE_URL=https://<site>/api scripts/build-web.sh
set -euo pipefail
: "${API_BASE_URL:?Set API_BASE_URL to the deployed API, such as https://bmanquen-inventory-management.expo.app/api}"

# Exact is not on npm: build from this commit of expo/exact (the one the tests last passed on).
EXACT_COMMIT=c292e145c8cabea6bfd1a83fee50cd37c83edab0
root=$(cd "$(dirname "$0")/.." && pwd)
export EXACT=${EXACT:-$root/../exact}

if [ ! -e "$EXACT/Cargo.toml" ]; then
  git clone -q https://github.com/expo/exact.git "$EXACT"
  git -C "$EXACT" checkout -q "$EXACT_COMMIT"
fi
# A checkout that was already there may be on another commit; a deploy must build from the tested one.
[ "$(git -C "$EXACT" rev-parse HEAD)" = "$EXACT_COMMIT" ] || { echo "Check out Exact $EXACT_COMMIT in $EXACT first" >&2; exit 1; }
command -v rustup >/dev/null || curl -sSf https://sh.rustup.rs | sh -s -- -y --default-toolchain none
export PATH="$HOME/.cargo/bin:$PATH"
(cd "$EXACT" && cargo build --locked -p exact-cli --bin exact)

# Exact builds only under dist/ or target/ inside the app, and `expo export` owns dist/.
cd "$root"
rm -rf target/web
mkdir -p target
"$EXACT/target/debug/exact" --static-web build . --out target/web --json > target/web.json
rm -rf public && cp -R target/web public && mv public/index.html public/shell.html
