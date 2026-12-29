#!/usr/bin/env bash
# Builds the Exact app into public/, which `expo export` ships beside the /api routes.
# Usage: API_BASE_URL=https://<site>/api scripts/build-web.sh
set -euo pipefail
: "${API_BASE_URL:?Set API_BASE_URL to the deployed API, such as https://bmanquen-inventory-management.expo.app/api}"
export API_BASE_URL

# Exact is not on npm: build its CLI from this commit of expo/exact (the one the tests last passed on).
EXACT_COMMIT=cd60ec3ef8e12cbaa86a1ee8f4b99cddbd14ac14
root=$(cd "$(dirname "$0")/.." && pwd)
EXACT=${EXACT:-$root/../exact}

if [ ! -e "$EXACT/cli/Cargo.toml" ]; then
  git clone -q https://github.com/expo/exact.git "$EXACT"
  git -C "$EXACT" checkout -q "$EXACT_COMMIT"
fi
# A checkout that was already there may be on another commit; a deploy must build from the tested one.
[ "$(git -C "$EXACT" rev-parse HEAD)" = "$EXACT_COMMIT" ] || { echo "Check out Exact $EXACT_COMMIT in $EXACT first" >&2; exit 1; }
command -v bun >/dev/null || { curl -fsSL https://bun.sh/install | bash; export PATH="$HOME/.bun/bin:$PATH"; }
command -v rustup >/dev/null || curl -sSf https://sh.rustup.rs | sh -s -- -y --default-toolchain none
export PATH="$HOME/.cargo/bin:$PATH"
command -v exact >/dev/null || (cd "$EXACT" && bun install --frozen-lockfile && cargo install --locked --path cli)

# Exact builds only under dist/ or target/ inside the app, and `expo export` owns dist/.
cd "$root"
rm -rf target/web
exact --static-web build . --out target/web
rm -rf public && cp -R target/web public
# Its documents (one per route, and routes.json, which maps paths to them) go under public/pages/, so no folder
# such as public/products/ answers a page's URL ahead of src/server/page.ts. Their assets stay at the root.
(cd target/web && find . \( -name '*.html' -o -name routes.json \) -print) | while read -r f; do
  mkdir -p "public/pages/$(dirname "$f")"
  mv "public/$f" "public/pages/$f"
done
find public -type d -empty -delete
