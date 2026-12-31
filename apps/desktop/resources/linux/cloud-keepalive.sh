#!/usr/bin/env bash
# Keeps Cindy running on a cloud desktop, where nobody can reach the machine to
# open it again. Runs as the desktop user in a systemd service of its own, from
# a copy outside the releases, so a release that cannot start does not stop it.
set -uo pipefail
umask 077

log() { printf 'Cindy keepalive: %s\n' "$*"; }
fail() { log "$*" >&2; exit 1; }
[[ $(uname -s) == Linux && $EUID -ne 0 ]] || fail 'Run this as the desktop user on Linux.'
mode=${1:-}
prefix=${2:-}
[[ $# -eq 2 && $prefix =~ ^/[A-Za-z0-9._/-]+$ ]] || fail 'Usage: cloud-keepalive.sh --install|--watch|--check PREFIX'
config_home=${XDG_CONFIG_HOME:-$HOME/.config}
service=cindy-keepalive.service
state="$prefix/.keepalive"
# In seconds: how old the desktop session must be, the pause before a second
# look, how long a start is watched, and the uptime that proves a release works.
session_seconds=90
confirm_seconds=10
start_seconds=15
worked_seconds=600
if [[ -n ${CINDY_KEEPALIVE_TIMINGS:-} ]]; then
  read -r session_seconds confirm_seconds start_seconds worked_seconds <<< "$CINDY_KEEPALIVE_TIMINGS"
fi

read_line() {
  local line=''
  read -r line 2>/dev/null < "$1" || true
  printf '%s' "$line"
}

write_file() {
  local temp
  temp=$(mktemp "$(dirname -- "$1")/.keepalive.XXXXXXXX") || return 1
  if cat > "$temp" && chmod 644 -- "$temp" && mv -Tf -- "$temp" "$1"; then return 0; fi
  rm -f -- "$temp"
  return 1
}

install_service() {
  local self unit unit_text first=0
  self=$(realpath -e -- "${BASH_SOURCE[0]}") || fail 'Cannot find this script.'
  cmp -s -- "$self" "$prefix/keepalive" || write_file "$prefix/keepalive" < "$self" || fail 'Cannot copy the script.'
  unit="$config_home/systemd/user/$service"
  unit_text="[Unit]
Description=Keep Cindy running on this cloud desktop
ConditionPathExists=$prefix/keepalive
[Service]
ExecStart=/bin/bash $prefix/keepalive --watch $prefix
Restart=always
RestartSec=30
[Install]
WantedBy=default.target"
  [[ -e $unit ]] || first=1
  if (( ! first )) && [[ $(< "$unit") == "$unit_text" ]]; then return 0; fi
  mkdir -p -- "$(dirname -- "$unit")" || fail 'Cannot create the systemd user directory.'
  write_file "$unit" <<< "$unit_text" || fail 'Cannot write the systemd unit.'
  # Enabled only once: a user who turned it off keeps it off.
  if (( first )); then
    if systemctl --user daemon-reload && systemctl --user enable --now "$service"; then return 0; fi
    rm -f -- "$unit"
    fail 'Cannot start the systemd unit.'
  fi
  if ! systemctl --user daemon-reload || ! systemctl --user try-restart "$service"; then
    fail 'Cannot reload the systemd unit.'
  fi
}

# Sets app_age and app_release for Cindy's main process.
find_app() {
  local link pid exe command
  while IFS= read -r link; do
    pid=${link#/proc/} pid=${pid%/exe}
    exe=$(readlink -- "$link" 2>/dev/null) || continue
    command=$(tr '\0' ' ' 2>/dev/null < "/proc/$pid/cmdline") || continue
    # Electron's helpers, and Node programs run with Cindy's own binary.
    [[ $command != *' --type='* ]] || continue
    ! grep -qz '^ELECTRON_RUN_AS_NODE=' "/proc/$pid/environ" 2>/dev/null || continue
    app_age=$(ps -o etimes= -p "$pid" 2>/dev/null) || continue
    app_age=${app_age//[[:space:]]/}
    exe=${exe#"$prefix/"}
    app_release=${exe%%/Cindy*}
    return 0
  done < <(find /proc -maxdepth 2 -path '/proc/[0-9]*/exe' \
    \( -lname "$prefix/releases/*/Cindy" -o -lname "$prefix/releases/*/Cindy (deleted)" \) 2>/dev/null)
  return 1
}

update_running() {
  local profile changed
  for profile in "${profiles[@]}"; do
    changed=$(stat -c %Y -- "$profile/updates/.updating" 2>/dev/null) || continue
    if (( $(date +%s) - changed < 60 )); then return 0; fi
  done
  [[ -e $prefix/.install.lock ]] && ! flock -n "$prefix/.install.lock" true
}

# Goes back to the previous release when the current one never worked on this
# machine and has not opened a database: an older app must not open data that a
# newer one may have migrated.
fall_back() {
  local older activated profile opened=''
  [[ $(read_line "$state/worked") != "$release" ]] || return 1
  older=$(readlink -- "$prefix/previous" 2>/dev/null) || return 1
  [[ $older =~ ^releases/[A-Za-z0-9.+-]+$ && $older != "$release" && ! -L $prefix/$older ]] || return 1
  [[ -x $prefix/$older/Cindy ]] || return 1
  activated=$(stat -c %Y -- "$prefix/current") || return 1
  for profile in "${profiles[@]}"; do
    [[ -e $profile || -L $profile ]] || continue
    opened=$(find -L "$profile" -maxdepth 1 -name 'cindy-*.db*' -newermt "@$activated" -print -quit) || return 1
    [[ -n $opened ]] || continue
    log "${release#releases/} has already opened its database; not going back"
    return 1
  done
  {
    flock -n 9 || return 1
    [[ $(readlink -- "$prefix/current") == "$release" ]] || return 1
    write_file "$state/failed" <<< "$release" || return 1
    rm -f -- "$state/current"
    ln -s -- "$older" "$state/current" && mv -Tf -- "$state/current" "$prefix/current" || return 1
    # Each new attempt to install it would otherwise leave another copy behind.
    rm -rf -- "${prefix:?}/$release"
  } 9>> "$prefix/.install.lock"
  log "${release#releases/} does not start; went back to ${older#releases/}"
  release=$older
}

# Succeeds unless Cindy itself failed, so that a problem with the machine never
# counts against the release.
start_app() {
  local session=$1 pid status waited=0
  local -a environment=()
  mapfile -d '' -t environment < "/proc/$session/environ"
  (( ${#environment[@]} )) || return 0
  rm -f -- "$state/launched"
  # A scope of its own, so that restarting this service does not end Cindy.
  # shellcheck disable=SC2016
  setsid env -i "${environment[@]}" systemd-run --user --scope --collect --quiet -p OOMPolicy=continue -- \
    /bin/sh -c ': > "$1" && exec "$2"' sh "$state/launched" "$prefix/launch" < /dev/null &
  pid=$!
  while (( waited < start_seconds )); do
    sleep 1
    waited=$((waited + 1))
    kill -0 "$pid" 2>/dev/null && continue
    wait "$pid"
    status=$?
    if [[ ! -e $state/launched ]]; then
      log "could not start Cindy in the desktop session (code $status)"
      return 0
    fi
    log "${release#releases/} exited with code $status after ${waited}s"
    return "$status"
  done
  return 1
}

check() {
  local session age known='' failures=0 retry_at=0 limit=3 now delay=0
  release=$(readlink -- "$prefix/current" 2>/dev/null) || return 0
  [[ $release =~ ^releases/[A-Za-z0-9.+-]+$ ]] || return 0
  { read -r known; read -r failures; read -r retry_at; } 2>/dev/null < "$state/starts" || true
  if [[ $known != "$release" || ! $failures =~ ^[0-9]{1,6}$ || ! $retry_at =~ ^[0-9]{1,12}$ ]]; then
    failures=0 retry_at=0
  fi
  if find_app; then
    if (( app_age >= worked_seconds )); then
      [[ $(read_line "$state/worked") == "$app_release" ]] || write_file "$state/worked" <<< "$app_release"
      [[ $(read_line "$state/failed") != "$app_release" ]] || rm -f -- "$state/failed"
      [[ ! -e $state/starts ]] || rm -f -- "$state/starts"
    fi
    return 0
  fi
  # The session starts Cindy itself, so leave a new session time to do so.
  session=$(pgrep -u "$EUID" -o -x xfce4-session) || return 0
  age=$(ps -o etimes= -p "$session") || return 0
  (( age >= session_seconds )) || return 0
  update_running && return 0
  sleep "$confirm_seconds"
  if find_app || update_running; then return 0; fi

  now=$(date +%s)
  (( now >= retry_at )) || return 0
  [[ $(read_line "$state/failed") != "$release" ]] || limit=1
  if (( failures >= limit )) && fall_back; then failures=0; fi
  if (( failures >= 3 )); then
    delay=$(( failures >= 8 ? 1800 : 60 << (failures - 3) ))
  fi
  log "Cindy is not running; starting ${release#releases/}"
  printf '%s\n%s\n%s\n' "$release" "$((failures + 1))" "$((now + delay))" | write_file "$state/starts"
  if start_app "$session"; then
    # It did not crash: for example, another Cindy answered.
    printf '%s\n%s\n%s\n' "$release" "$failures" "$((now + delay))" | write_file "$state/starts"
  fi
}

case "$(read_line "$prefix/.cindy-user-install")" in
  cindy-user-install-v1:cn) region=cn profiles=("$config_home/Cindy") ;;
  cindy-user-install-v1:global) region=global profiles=("$config_home/CindyGlobal") ;;
  *) fail 'PREFIX is not a managed Cindy installation.' ;;
esac
# Everywhere Cindy may keep its data: once a background Host has taken it over,
# the database and the window's own files are no longer in the first of these.
profiles+=(
  "$config_home/CindyHost/$region"
  "$HOME/.cindy-host-unattended/$region/profile"
  "$config_home/CindyClient/$region-"*
)
[[ ! -L $prefix && -O $prefix ]] || fail 'PREFIX is not owned by this user.'
case $mode in
  --install) install_service ;;
  --watch)
    while [[ -f $prefix/keepalive ]]; do
      /bin/bash "$prefix/keepalive" --check "$prefix"
      sleep 60
    done
    ;;
  --check)
    mkdir -p -- "$state" || fail 'Cannot write to PREFIX.'
    check
    ;;
  *) fail 'Unknown mode.' ;;
esac
