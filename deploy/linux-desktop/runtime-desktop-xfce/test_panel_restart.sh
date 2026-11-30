#!/bin/bash
# In a disposable Linux desktop image: bash test_panel_restart.sh top|right|auto-hide|bottom
set -euo pipefail
: "${1:?expected layout: top, right, auto-hide or bottom}"
layout=$1
home=$(mktemp -d)
export HOME="$home" XDG_RUNTIME_DIR="$home/runtime" DISPLAY=:71 GTK_A11Y=atspi LC_ALL=C
mkdir -m 700 "$XDG_RUNTIME_DIR"
export DBUS_SESSION_BUS_ADDRESS="unix:path=$XDG_RUNTIME_DIR/bus"
dbus-daemon --session --fork --address="$DBUS_SESSION_BUS_ADDRESS"
Xvfb "$DISPLAY" -noreset -screen 0 1600x1000x24 -nolisten tcp &
xvfb=$!
session=''
cleanup() {
  if [[ -n "$session" ]]; then kill -TERM "$session" 2>/dev/null || true; wait "$session" || true; fi
  kill "$xvfb" 2>/dev/null || true
}
trap cleanup EXIT
for ((tick=0; tick<100; tick++)); do xdpyinfo >/dev/null 2>&1 && break; sleep 0.1; done

# Simulate a persistent home that has already used the seeded layout. Set the user's
# saved choice before starting the session so xfconfd sees it exactly as it would on restart.
/usr/bin/python3 /usr/local/share/cindy/appearance/apply-panel.py
python3 - "$layout" <<'SETTINGS'
import os, sys
from pathlib import Path
import xml.etree.ElementTree as ET

path = Path(os.environ['HOME']) / '.config/xfce4/xfconf/xfce-perchannel-xml/xfce4-panel.xml'
tree = ET.parse(path)
panel = tree.find(".//property[@name='panel-1']")
layout = sys.argv[1]
if layout in ('top', 'right'):
    position = panel.find("property[@name='position']")
    position.set('value', 'p=6;x=0;y=0' if layout == 'top' else 'p=2;x=0;y=0')
if layout == 'right':
    ET.SubElement(panel, 'property', name='mode', type='uint', value='1')
elif layout == 'auto-hide':
    ET.SubElement(panel, 'property', name='autohide-behavior', type='uint', value='2')
elif layout not in ('top', 'bottom'):
    raise ValueError(layout)
tree.write(path)
SETTINGS
/usr/local/lib/cindy/xfce-session &
session=$!
for ((tick=0; tick<200; tick++)); do
  [[ -f "$XDG_RUNTIME_DIR/desktop-ready" ]] && break
  kill -0 "$session" || exit 1
  sleep 0.1
done
test -f "$XDG_RUNTIME_DIR/desktop-ready"
window=$(xdotool search --onlyvisible --class '^Xfce4-panel$' | head -n1)
geometry=$(xprop -id "$window" _NET_WM_STRUT_PARTIAL)
echo "$layout ready: $geometry"
case "$layout" in
  top)      grep -Eq '= 0, 0, [1-9][0-9]*, 0,' <<< "$geometry" ;;
  right)    grep -Eq '= 0, [1-9][0-9]*, 0, 0,' <<< "$geometry" ;;
  bottom)   grep -Eq '= 0, 0, 0, [1-9][0-9]*,' <<< "$geometry" ;;
  auto-hide) grep -Eq 'not found|= 0, 0, 0, 0,' <<< "$geometry" ;;
esac
