#!/bin/sh
DIR="$(cd "$(dirname "$0")" && pwd)"
. "$DIR/lib/helpers.sh"
source "$PLUGIN"

hidden_helper
dup_helper
$CMD --flag
"$@"
eval "hidden_helper"
${RUNNER:-bash} ./missing.sh
./not-here.sh
/usr/local/bin/tool
handler=on_exit
trap "$handler" EXIT
trap 'rm -f x' INT
ls -la
