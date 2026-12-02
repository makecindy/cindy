#!/bin/sh
set -eu
entry="$0"
while [ -L "$entry" ]; do
  target=$(readlink "$entry")
  case "$target" in
    /*) entry="$target" ;;
    *) entry="$(dirname "$entry")/$target" ;;
  esac
done
directory=$(CDPATH= cd -P -- "$(dirname "$entry")" && pwd)
exec "$directory/cindy-host" "$@"
