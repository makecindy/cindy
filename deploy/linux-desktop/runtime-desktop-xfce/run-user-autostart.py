"""Start the desktop user's own XDG autostart entries, once per desktop session.

The session starts its components directly instead of through xfce4-session, which would
otherwise run autostart entries. Only the user's directory ($XDG_CONFIG_HOME/autostart, by
default ~/.config/autostart, which lives in the persistent home) is read: the image's system
entries are either started by the session itself (keyring, accessibility bus) or not wanted
(screensaver). Cindy is started by cindy-linux-desktop, so its own login item is skipped.

Rules follow the Desktop Application Autostart Specification: Hidden=true, a disabled
X-GNOME-Autostart-enabled, OnlyShowIn/NotShowIn for XFCE and a missing TryExec skip an entry.
`gio launch` starts an entry the way the desktop does (field codes, Path, Terminal). A failure
only skips that entry; the script never fails the session.
"""
import configparser
import os
import shutil
import subprocess
import sys
from pathlib import Path

DESKTOP = 'XFCE'
# gio only spawns the entry and returns; a stuck launch must not hold the session.
LAUNCH_TIMEOUT_SECONDS = 10
MAX_ENTRIES = 64


def autostart_directory(env=os.environ):
    config = env.get('XDG_CONFIG_HOME') or ''
    base = Path(config) if os.path.isabs(config) else Path(env.get('HOME') or Path.home()) / '.config'
    return base / 'autostart'


def read_entry(path):
    parser = configparser.RawConfigParser(interpolation=None, strict=False, delimiters=('=',),
                                          comment_prefixes=('#',), inline_comment_prefixes=None)
    parser.optionxform = str
    try:
        parser.read_string(path.read_text(encoding='utf-8'), source=str(path))
    except (OSError, UnicodeDecodeError, configparser.Error):
        return None
    if not parser.has_section('Desktop Entry'):
        return None
    return {key: value.strip() for key, value in parser.items('Desktop Entry')}


def is_true(value):
    return (value or '').strip().lower() == 'true'


def desktops(value):
    return [item.strip() for item in (value or '').split(';') if item.strip()]


def executable(command, env=os.environ):
    if os.path.isabs(command):
        return os.path.isfile(command) and os.access(command, os.X_OK)
    return shutil.which(command, path=env.get('PATH')) is not None


def skip_reason(entry, env=os.environ):
    """Why an entry is not started, or None to start it."""
    if entry is None:
        return 'unreadable'
    if entry.get('Type', 'Application') != 'Application':
        return 'not an application'
    if is_true(entry.get('Hidden')):
        return 'hidden'
    if (entry.get('X-GNOME-Autostart-enabled') or '').strip().lower() == 'false':
        return 'disabled'
    only = desktops(entry.get('OnlyShowIn'))
    if only and DESKTOP not in only:
        return 'other desktop'
    if DESKTOP in desktops(entry.get('NotShowIn')):
        return 'excluded from this desktop'
    if is_true(entry.get('X-Cindy-Login-Item')):
        return 'Cindy is started by the session'
    if not entry.get('Exec'):
        return 'no Exec'
    try_exec = entry.get('TryExec')
    if try_exec and not executable(try_exec, env):
        return 'TryExec not found'
    return None


def launch(path):
    subprocess.run(['gio', 'launch', str(path)], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                   stderr=subprocess.DEVNULL, timeout=LAUNCH_TIMEOUT_SECONDS, check=True,
                   start_new_session=True)


def run(env=os.environ, start=launch, log=sys.stderr):
    directory = autostart_directory(env)
    try:
        paths = sorted(path for path in directory.glob('*.desktop') if path.is_file())
    except OSError:
        return 0
    started = 0
    for path in paths[:MAX_ENTRIES]:
        reason = skip_reason(read_entry(path), env)
        if reason:
            print(f'autostart: skipped {path.name}: {reason}', file=log)
            continue
        try:
            start(path)
            started += 1
        except (OSError, subprocess.SubprocessError) as error:
            print(f'autostart: {path.name} did not start: {type(error).__name__}', file=log)
    if len(paths) > MAX_ENTRIES:
        print(f'autostart: only the first {MAX_ENTRIES} entries were considered', file=log)
    return started


if __name__ == '__main__':
    run()
