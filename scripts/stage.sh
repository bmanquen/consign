stage() {
  mkdir "$1"
  cp -R app.contract app.forma app.json assets "$1/"
}
