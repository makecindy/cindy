#!/usr/bin/env bash
# User-owned Cindy installation. Also embedded in the in-app updater: no Debian
# maintainer scripts, privilege escalation, or ASAR rewriting.
set -euo pipefail
umask 077

fail() { printf 'Cindy: %s\n' "$*" >&2; exit 1; }
[[ $(uname -s) == Linux ]] || fail 'This installer requires Linux.'
[[ $EUID -ne 0 ]] || fail 'Run as your desktop user, not root or sudo.'
mode=${1:-}
if [[ $mode == --uninstall ]]; then
  [[ $# -ge 1 && $# -le 2 ]] || fail 'Usage: install-user.sh --uninstall [PREFIX]'
  for tool in realpath flock rm rmdir dirname mktemp mv grep; do
    command -v "$tool" >/dev/null || fail "Missing dependency: $tool (see docs/linux.md)."
  done
  prefix=${2:-"$HOME/.local/opt/cindy"}
  [[ $prefix == /* && $prefix != *$'\n'* && $prefix != *$'\r'* ]] || fail 'PREFIX must be an absolute path without line breaks.'
  [[ ! -L $prefix ]] || fail 'PREFIX must be a managed directory, not a symlink.'
  prefix=$(realpath -m -- "$prefix")
  user_home=$(realpath -e -- "$HOME")
  [[ $prefix == "$user_home/"* && $prefix != "$user_home" ]] || fail 'PREFIX must be inside your home directory.'
  marker="$prefix/.cindy-user-install"
  [[ -d $prefix && -O $prefix && -f $marker && ! -L $marker && -O $marker ]] || fail 'PREFIX is not a managed Cindy installation.'
  case "$(< "$marker")" in
    cindy-user-install-v1:global|cindy-user-install-v1:cn|cindy-user-install-v1:pending) ;;
    *) fail 'Invalid managed installation marker.' ;;
  esac
  exec 9> "$prefix/.install.lock"
  flock -n 9 || fail 'Another installation is in progress.'
  # Unregister desktop entry, shared-mime-info XML and defaults before deleting
  # the prefix. This cleanup is optional: any managed PREFIX that --install
  # accepted must stay uninstallable, so a missing, outdated or failing helper
  # (e.g. XDG directories outside HOME) only produces a warning. Prefer the
  # helper shipped beside this uninstaller; an installed helper from an older
  # release may predate --unregister.
  register_helper=''
  script_helper="$(dirname -- "$0")/register-desktop.sh"
  installed_helper="$prefix/current/resources/linux/register-desktop.sh"
  if [[ -f $script_helper && ! -L $script_helper ]] && grep -q -- '--unregister' "$script_helper"; then
    register_helper=$script_helper
  elif [[ -f $installed_helper && ! -L $installed_helper && -O $installed_helper ]] && grep -q -- '--unregister' "$installed_helper"; then
    register_helper=$installed_helper
  fi
  if [[ -z $register_helper ]] || ! bash "$register_helper" --unregister "$prefix"; then
    printf 'Cindy: desktop integration was not removed; remove any "Cindy (User)" menu entry and file associations manually.\n' >&2
  fi
  # Move the prefix aside while still holding the install lock, so a concurrent
  # --install/--apply can never write into a directory that is being deleted.
  trash=$(mktemp -d "$(dirname -- "$prefix")/.cindy-uninstall.XXXXXXXX")
  mv -T -- "$prefix" "$trash/prefix" || { rmdir -- "$trash"; fail 'Could not remove PREFIX.'; }
  exec 9>&-
  rm -rf -- "$trash"
  printf 'Uninstalled Cindy from %s (user data and keyring preserved).\n' "$prefix"
  exit 0
fi
for tool in bsdtar sha256sum stat dd mktemp realpath flock find readlink mv ln; do
  command -v "$tool" >/dev/null || fail "Missing dependency: $tool (see docs/linux.md)."
done
case "$mode" in
  --install)
    [[ $# -ge 3 && $# -le 4 ]] || fail 'Usage: install-user.sh --install PACKAGE.deb SHA256 [PREFIX]'
    archive=$2 digest=${3,,} prefix=${4:-"$HOME/.local/opt/cindy"}
    size=$(stat -c %s -- "$archive")
    expected_version='' expected_region=''
    ;;
  --apply)
    [[ $# -eq 8 ]] || fail 'Invalid update transaction arguments.'
    archive=$2 digest=${3,,} size=$4 prefix=$5 expected_version=$6 expected_region=$7 expected_current=$8
    ;;
  *) fail 'Usage: install-user.sh --install PACKAGE.deb SHA256 [PREFIX] | --uninstall [PREFIX]' ;;
esac
[[ $digest =~ ^[a-f0-9]{64}$ ]] || fail 'A SHA-256 from the trusted release is required.'
[[ $size =~ ^[1-9][0-9]{0,10}$ ]] || fail 'Invalid package size.'
[[ -f $archive && ! -L $archive ]] || fail 'Package must be a regular file, not a symlink.'
archive=$(realpath -e -- "$archive")
[[ $prefix == /* && $prefix != *$'\n'* && $prefix != *$'\r'* ]] || fail 'PREFIX must be an absolute path without line breaks.'
prefix=$(realpath -m -- "$prefix")
user_home=$(realpath -e -- "$HOME")
[[ $prefix == "$user_home/"* && $prefix != "$user_home" ]] || fail 'PREFIX must be inside your home directory.'
marker="$prefix/.cindy-user-install"
if [[ -e $prefix ]]; then
  [[ -d $prefix && -f $marker && ! -L $marker ]] || fail 'Existing PREFIX is not a managed Cindy install; choose an empty new path.'
else
  [[ $mode == --install ]] || fail 'Managed installation disappeared.'
  mkdir -p -- "$prefix"
  printf 'cindy-user-install-v1:pending\n' > "$marker"
fi
[[ -O $prefix && -O $marker ]] || fail 'Installation is not owned by this user.'
exec 9> "$prefix/.install.lock"
flock -n 9 || fail 'Another installation is in progress.'
mkdir -p -- "$prefix/releases"
[[ ! -L $prefix/releases && -O $prefix/releases ]] || fail 'Invalid releases directory.'
stage=$(mktemp -d "$prefix/releases/.stage.XXXXXXXX")
new_release=''
cleanup() {
  # Only remove this transaction's unactivated directory. In particular a
  # signal just after activation must never delete the now-current release.
  if (( ${activation_in_progress:-0} )); then
    rollback_activation || true
  fi
  if [[ -n $new_release && $(readlink -- "$prefix/current" 2>/dev/null || true) != "$new_release" ]]; then
    rm -rf -- "$prefix/$new_release"
  fi
  if [[ -n ${stage:-} && -d $stage ]]; then rm -rf -- "$stage"; fi
}
trap cleanup EXIT

write_launcher() {
  [[ $mode == --install ]] || return 0
  # Stage the launcher beside the other transaction files so an interrupted
  # write cannot leave a truncated executable behind. Replacing it is safe:
  # the managed prefix owns this stable entry point.
  local quoted=${prefix//\'/\'\\\'\'}
  printf '#!/bin/sh\nexec '\''%s/current/Cindy'\'' "$@"\n' "$quoted" > "$stage/launch"
  chmod 755 "$stage/launch"
  mv -Tf -- "$stage/launch" "$prefix/launch"
}

# Copy once, bounded and O_NOFOLLOW. Hash and extract the same private snapshot.
cap=$((size / 1048576 + 2))
dd if="$archive" of="$stage/package.deb" iflag=nofollow,nonblock bs=1048576 count="$cap" status=none
[[ $(stat -c %s -- "$stage/package.deb") == "$size" ]] || fail 'Package size mismatch.'
actual=$(sha256sum -- "$stage/package.deb")
[[ ${actual:0:64} == "$digest" ]] || fail 'Package SHA-256 mismatch.'
bsdtar -tf "$stage/package.deb" > "$stage/members"
data_member=''
while IFS= read -r member; do
  case "$member" in
    data.tar|data.tar.gz|data.tar.xz|data.tar.zst)
      [[ -z $data_member ]] || fail 'Duplicate package payload.'
      data_member=$member ;;
  esac
done < "$stage/members"
[[ -n $data_member ]] || fail 'Missing package payload.'
bsdtar -xOf "$stage/package.deb" "$data_member" > "$stage/data.tar"
mkdir "$stage/payload"
# libarchive's secure defaults reject traversal and symlink escapes. Never use
# -P / --absolute-paths or preserve archive ownership / setuid permissions.
bsdtar -xf "$stage/data.tar" -C "$stage/payload" --no-same-owner --no-same-permissions ./usr/lib/cindy
payload="$stage/payload/usr/lib/cindy"
[[ -d $payload && ! -L $payload ]] || fail 'Missing Cindy payload.'
info="$payload/resources/linux-build-info"
[[ -f $info && ! -L $info ]] || fail 'This package predates user-install support; use a newer release.'
mapfile -t fields < "$info"
[[ ${#fields[@]} -eq 5 && ${fields[0]} == cindy-linux-v1 ]] || fail 'Invalid build identity.'
version=${fields[1]} arch=${fields[2]} region=${fields[3]} executable=${fields[4]}
[[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+([+-][A-Za-z0-9.-]+)?$ ]] || fail 'Invalid build version.'
[[ $region == global || $region == cn ]] || fail 'Only release builds can be installed.'
[[ $executable == Cindy ]] || fail 'Unexpected executable identity.'
case "$(uname -m):$arch" in x86_64:x64|aarch64:arm64) ;; *) fail 'Package architecture does not match this machine.' ;; esac
[[ -z $expected_version || $version == "$expected_version" ]] || fail 'Downloaded version does not match the update manifest.'
[[ -z $expected_region || $region == "$expected_region" ]] || fail 'Downloaded build belongs to a different region.'
identity=$(< "$marker")
[[ $identity == cindy-user-install-v1:pending || $identity == "cindy-user-install-v1:$region" ]] || fail 'Do not mix release regions in one installation.'
[[ -x $payload/$executable && ! -L $payload/$executable && -f $payload/resources/app.asar ]] || fail 'Incomplete application.'
while IFS= read -r -d '' entry; do
  if [[ -L $entry ]]; then
    target=$(realpath -m -- "$entry")
    [[ $target == "$payload/"* ]] || fail 'Package symlink escapes the application.'
  elif [[ ! -f $entry && ! -d $entry ]]; then
    fail 'Package contains a special file.'
  fi
done < <(find "$payload" -print0)

current=''
if [[ -e $prefix/current || -L $prefix/current ]]; then
  [[ -L $prefix/current ]] || fail 'current is not a managed symlink.'
  current=$(readlink -- "$prefix/current")
  [[ $current =~ ^releases/[A-Za-z0-9.+-]+$ && -d $prefix/$current ]] || fail 'Invalid current release.'
fi
if [[ $mode == --apply ]]; then
  [[ $identity == "cindy-user-install-v1:$region" && -n $current ]] || fail 'Update requires an installed release.'
  [[ $current == "$expected_current" ]] || fail 'Installation changed while the update was pending.'
fi
release="releases/$version-$digest"
if [[ $current == "$release" || ( $current == "$release-"* && ${current#"$release-"} =~ ^[A-Za-z0-9]{8}$ ) ]]; then
  write_launcher
  exit 0
fi
if [[ -e $prefix/$release || -L $prefix/$release ]]; then
  # A hard interruption can leave a release before current is switched. It
  # might also be a retained release still used by a running process: never
  # overwrite, remove, or trust it. Install the freshly verified payload using
  # this transaction's existing unique stage suffix instead.
  release="$release-${stage##*.stage.}"
  [[ ! -e $prefix/$release && ! -L $prefix/$release ]] || fail 'Release destination is occupied; retry installation.'
fi
# Never install setuid/setgid helpers from a system package into user storage.
find "$payload" -type f -exec chmod u-s,g-s -- {} +
new_release=$release
mv -T -- "$payload" "$prefix/$release"
printf 'cindy-user-install-v1:%s\n' "$region" > "$stage/marker"
mv -T -- "$stage/marker" "$marker"
ln -s -- "$release" "$stage/current"
had_previous=0
previous_target=''
if [[ -e $prefix/previous || -L $prefix/previous ]]; then
  [[ -L $prefix/previous ]] || fail 'previous is not a managed symlink.'
  had_previous=1
  previous_target=$(readlink -- "$prefix/previous")
fi
if [[ -n $current ]]; then
  ln -s -- "$current" "$stage/previous"
  ln -s -- "$current" "$stage/restore-current"
  if (( had_previous )); then
    ln -s -- "$previous_target" "$stage/restore-previous"
  fi
fi

current_activated=0
previous_activated=0
rollback_activation() {
  local rollback_failed=0
  if (( previous_activated )); then
    if (( had_previous )); then
      if ! mv -Tf -- "$stage/restore-previous" "$prefix/previous"; then
        [[ $(readlink -- "$prefix/previous" 2>/dev/null || true) == "$previous_target" ]] || rollback_failed=1
      fi
    else
      rm -f -- "$prefix/previous" || rollback_failed=1
    fi
  fi
  if (( current_activated )); then
    if [[ -n $current ]]; then
      if ! mv -Tf -- "$stage/restore-current" "$prefix/current"; then
        [[ $(readlink -- "$prefix/current" 2>/dev/null || true) == "$current" ]] || rollback_failed=1
      fi
    else
      rm -f -- "$prefix/current" || rollback_failed=1
    fi
  fi
  return "$rollback_failed"
}
activation_in_progress=1

# Commit the pointers in a recoverable order. A failed current rename leaves
# the old previous pointer untouched; a later previous failure rolls current
# back to its staged old target before the transaction exits.
current_activated=1
if mv -Tf -- "$stage/current" "$prefix/current"; then
  :
else
  status=$?
  if rollback_activation; then activation_in_progress=0; fi
  exit "$status"
fi
if [[ -n $current ]]; then
  previous_activated=1
  if mv -Tf -- "$stage/previous" "$prefix/previous"; then
    :
  else
    status=$?
    if rollback_activation; then activation_in_progress=0; fi
    exit "$status"
  fi
fi
activation_in_progress=0
if [[ $mode == --install ]]; then
  write_launcher
  printf 'Installed Cindy %s. Start with: %s/launch\n' "$version" "$prefix"
  printf 'To add a menu entry and login links, run: bash %q %q\n' "$prefix/current/resources/linux/register-desktop.sh" "$prefix"
fi
