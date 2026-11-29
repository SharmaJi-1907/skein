log() {
  echo "[$(date +%T)] $*"
}

die() {
  log "fatal: $*"
  exit 1
}
