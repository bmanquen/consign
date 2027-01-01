find_exact() {
  local pin exact_dir
  pin=$(sed -n 's/^EXACT_COMMIT=//p' "$1/scripts/build-web.sh")
  exact_dir=${EXACT:-$1/../exact}
  EXACT=$(cd "$exact_dir" && pwd) || { echo "Check out Exact $pin in $exact_dir first" >&2; exit 1; }
  [ "$(git -C "$EXACT" rev-parse HEAD)" = "$pin" ] || { echo "Check out Exact $pin in $EXACT first" >&2; exit 1; }
}

stage() {
  mkdir "$1"
  cp -R app.contract app.forma app.json assets "$1/"
}
