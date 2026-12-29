#!/usr/bin/env bash
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
exact=${EXACT:-$root/../exact}/target/debug/exact
export API_BASE_URL=${API_BASE_URL:-http://127.0.0.1:8787}
cd "$root"
"$exact" test app.test.contract tests/hostless
"$exact" test --target ios --target android app.test.contract tests/native
"$exact" test web app.test.contract tests/web
