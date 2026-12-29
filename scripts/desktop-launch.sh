#!/usr/bin/env bash
# Entry point for the Windows desktop shortcut: runs dropdroid and keeps the
# window open if it stops with an error, so the message can be read.
HERE="$(cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")" && pwd)"
printf '\033]0;dropdroid\007'
"$HERE/../dropdroid" "$@"
status=$?
if [ "$status" -ne 0 ]; then
  echo
  read -n1 -rsp "Press any key to close this window…"
fi
exit "$status"
