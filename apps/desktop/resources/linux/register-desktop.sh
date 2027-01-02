#!/usr/bin/env bash
# Explicit opt-in desktop integration (register / unregister), separate from the update transaction.
set -euo pipefail
umask 077

fail() { printf 'Cindy: %s\n' "$*" >&2; exit 1; }
usage() { fail 'Run as your desktop user: register-desktop.sh [--unregister] PREFIX'; }

[[ $(uname -s) == Linux && $EUID -ne 0 ]] || usage

mode=register
if [[ $# -eq 2 && $1 == --unregister ]]; then
  mode=unregister
  prefix_arg=$2
elif [[ $# -eq 1 && $1 != --* ]]; then
  prefix_arg=$1
else
  usage
fi

cleanup_files=()
cleanup() {
  if (( ${#cleanup_files[@]} )); then
    rm -f -- "${cleanup_files[@]}"
  fi
}
trap cleanup EXIT

write_cindy_mime_xml() {
  local source_xml=$1 dest_file=$2
  if [[ -f $source_xml && ! -L $source_xml && -O $source_xml ]]; then
    cp -- "$source_xml" "$dest_file"
    return 0
  fi
  cat > "$dest_file" <<'EOF'
<?xml version="1.0" encoding="UTF-8"?>
<mime-info xmlns="http://www.freedesktop.org/standards/shared-mime-info">
  <mime-type type="application/x-xd-cindy">
    <comment>Cindy Plugin Package</comment>
    <sub-class-of type="application/zip"/>
    <glob pattern="*.cindy"/>
  </mime-type>
  <mime-type type="application/x-xd-cshare">
    <comment>Cindy Session Share</comment>
    <sub-class-of type="application/zip"/>
    <glob pattern="*.cshare"/>
    <glob pattern="*.xdtshare"/>
  </mime-type>
</mime-info>
EOF
}

strip_mimeapps_entry() {
  local file=$1 desktop_id=$2
  [[ -f $file && ! -L $file && -O $file ]] || return 0
  local dir temp line key val item kept had_id changed=0
  dir=$(dirname -- "$file")
  temp=$(mktemp "$dir/.cindy-mimeapps.XXXXXXXX")
  cleanup_files+=("$temp")
  while IFS= read -r line || [[ -n $line ]]; do
    if [[ $line == *=* && $line != \[* && $line != \#* ]]; then
      key=${line%%=*}
      val=${line#*=}
      kept=''
      had_id=0
      local -a items=()
      IFS=';' read -r -a items <<< "$val"
      for item in "${items[@]}"; do
        [[ -n $item ]] || continue
        if [[ $item == "$desktop_id" ]]; then
          had_id=1
        else
          kept+="${item};"
        fi
      done
      if (( had_id )); then
        changed=1
        if [[ -n $kept ]]; then
          printf '%s=%s\n' "$key" "$kept" >> "$temp"
        fi
      else
        printf '%s\n' "$line" >> "$temp"
      fi
    else
      printf '%s\n' "$line" >> "$temp"
    fi
  done < "$file"
  if (( changed )); then
    mv -T -- "$temp" "$file"
  fi
}

user_home=$(realpath -e -- "$HOME")
data_dir=$(realpath -m -- "${XDG_DATA_HOME:-$HOME/.local/share}")
[[ $data_dir == "$user_home/"* && $data_dir != *[$'\n\r\t']* ]] || fail 'XDG_DATA_HOME must be inside HOME.'
config_dir=$(realpath -m -- "${XDG_CONFIG_HOME:-$HOME/.config}")
[[ $config_dir == "$user_home/"* && $config_dir != *[$'\n\r\t']* ]] || fail 'XDG_CONFIG_HOME must be inside HOME.'

if [[ $mode == unregister ]]; then
  for tool in realpath sha256sum mktemp mv rm dirname; do
    command -v "$tool" >/dev/null || fail "Missing dependency: $tool"
  done
  prefix=$(realpath -m -- "$prefix_arg")
  # Unregistering only derives file names from the PREFIX hash and never writes
  # an Exec line, so any PREFIX that install-user.sh accepts is valid here.
  [[ $prefix == "$user_home/"* && $prefix != "$user_home" && $prefix != *[$'\n\r']* ]] || fail 'PREFIX must be inside HOME without line breaks.'
  id=$(printf '%s' "$prefix" | sha256sum)
  app_id="com.xd.cindy.user.h${id:0:16}"
  desktop_id="$app_id.desktop"
  apps_dir="$data_dir/applications"
  dest="$apps_dir/$desktop_id"
  mime_dir="$data_dir/mime"
  mime_dest="$mime_dir/packages/$app_id.xml"
  autostart_dest="$config_dir/autostart/$desktop_id"

  if [[ -e $dest || -L $dest ]]; then
    [[ -f $dest && ! -L $dest && -O $dest ]] || fail 'Desktop entry is not user-owned.'
    rm -f -- "$dest"
  fi
  if [[ -e $mime_dest || -L $mime_dest ]]; then
    [[ -f $mime_dest && ! -L $mime_dest && -O $mime_dest ]] || fail 'MIME package file is not user-owned.'
    rm -f -- "$mime_dest"
  fi
  if [[ -f $autostart_dest && ! -L $autostart_dest && -O $autostart_dest ]]; then
    if grep -qx 'X-Cindy-Login-Item=true' -- "$autostart_dest" 2>/dev/null; then
      rm -f -- "$autostart_dest"
    fi
  fi
  strip_mimeapps_entry "$config_dir/mimeapps.list" "$desktop_id"
  strip_mimeapps_entry "$apps_dir/mimeapps.list" "$desktop_id"
  if [[ -d $apps_dir ]] && command -v update-desktop-database >/dev/null; then
    update-desktop-database "$apps_dir"
  fi
  if [[ -d $mime_dir ]] && command -v update-mime-database >/dev/null; then
    update-mime-database "$mime_dir"
  fi
  printf 'Removed desktop integration and file associations: %s\n' "$desktop_id"
  exit 0
fi

for tool in realpath sha256sum desktop-file-validate update-desktop-database xdg-mime flock; do
  command -v "$tool" >/dev/null || fail "Missing dependency: $tool"
done
# Without the MIME database the .cindy / .cshare globs are never seen by file
# managers, so fail before changing anything instead of reporting success.
command -v update-mime-database >/dev/null || fail 'Missing dependency: update-mime-database (install shared-mime-info).'
prefix=$(realpath -e -- "$prefix_arg")
[[ $prefix == "$user_home/"* && $prefix != *[$'\n\r\t=%']* ]] || fail 'PREFIX must be inside HOME with no control characters, = or %.'
marker="$prefix/.cindy-user-install"
[[ -d $prefix && -O $prefix && -f $marker && ! -L $marker && -O $marker && -x $prefix/launch ]] || fail 'Not a managed installation.'
marker_value=$(< "$marker")
case "$marker_value" in
  cindy-user-install-v1:global)
    scheme_mimes=(x-scheme-handler/cindy x-scheme-handler/xdt-maker)
    ;;
  cindy-user-install-v1:cn)
    scheme_mimes=(x-scheme-handler/cindy x-scheme-handler/cindycn x-scheme-handler/xdt-maker)
    ;;
  *) fail 'Not a release installation.' ;;
esac
exec 9> "$prefix/.install.lock"
flock -n 9 || fail 'Another installation is in progress.'

apps_dir="$data_dir/applications"
mime_dir="$data_dir/mime"
mime_packages_dir="$mime_dir/packages"
mkdir -p -- "$apps_dir" "$mime_packages_dir"

id=$(printf '%s' "$prefix" | sha256sum)
app_id="com.xd.cindy.user.h${id:0:16}"
desktop_id="$app_id.desktop"
dest="$apps_dir/$desktop_id"
mime_dest="$mime_packages_dir/$app_id.xml"
[[ ! -e $dest && ! -L $dest || -f $dest && ! -L $dest && -O $dest ]] || fail 'Desktop entry is not user-owned.'
[[ ! -e $mime_dest && ! -L $mime_dest || -f $mime_dest && ! -L $mime_dest && -O $mime_dest ]] || fail 'MIME package file is not user-owned.'

temp=$(mktemp --suffix=.desktop "$apps_dir/.cindy-desktop.XXXXXXXX")
cleanup_files+=("$temp")
# Desktop Entry escaping has two layers, unlike shell quoting. Keep %U
# outside the quoted executable. Reject literal % in PREFIX above.
# xdg-open (xdg-utils 1.2.1) takes the first word of Exec verbatim, quotes
# included, and looks it up with `command -v`, so a quoted path is never found
# and every cindy:// link is dropped. Quote only when the path holds a
# character the Desktop Entry spec reserves in Exec arguments.
exec_path=$prefix/launch
reserved=$' \t\n"\'\\><~|&;$*?#()`'
if [[ $exec_path == *["$reserved"]* ]]; then
  exec_path=${exec_path//\\/\\\\\\\\}
  exec_path=${exec_path//\"/\\\\\"}
  exec_path=${exec_path//\$/\\\\$}
  exec_path=${exec_path//\`/\\\\\`}
  exec_path=\"$exec_path\"
fi
icon=$prefix/current/resources/icon.png
icon=${icon//\\/\\\\}
mime_line=$(printf '%s;' "${scheme_mimes[@]}" application/x-xd-cindy application/x-xd-cshare)
printf '%s\n' '[Desktop Entry]' 'Type=Application' 'Name=Cindy (User)' \
  "Exec=$exec_path %U" "Icon=$icon" 'Terminal=false' \
  'Categories=Development;' "StartupWMClass=$app_id" \
  "MimeType=$mime_line" > "$temp"
desktop-file-validate "$temp"
mv -T -- "$temp" "$dest"

mime_temp=$(mktemp --suffix=.xml "$mime_packages_dir/.cindy-mime.XXXXXXXX")
cleanup_files+=("$mime_temp")
write_cindy_mime_xml "$prefix/current/resources/linux/cindy-mime.xml" "$mime_temp"
mv -T -- "$mime_temp" "$mime_dest"

update-mime-database "$mime_dir"
update-desktop-database "$apps_dir"
xdg-mime default "$desktop_id" "${scheme_mimes[@]}" application/x-xd-cindy application/x-xd-cshare
printf 'Menu entry, login links and file associations registered: %s (%s)\n' "$dest" "$mime_dest"
printf 'CLI: use %s/launch (add a cindy symlink to your PATH if desired).\n' "$prefix"
