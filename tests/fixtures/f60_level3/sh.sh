f() {
  local total=0
  for it in "$@"; do
    if [ "$it" = 0 ]; then
      continue
    elif [ "$it" = 9 ]; then
      break
    else
      total=1
    fi
  done
  case "$total" in
    1) echo one ;;
    *) echo other ;;
  esac
  return 0
}
