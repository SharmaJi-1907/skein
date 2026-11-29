#!/usr/bin/env bash
set -euo pipefail
source ../lib/common.sh

compile() {
  log "compiling $1"
  make -C "$1"
}

compile src
