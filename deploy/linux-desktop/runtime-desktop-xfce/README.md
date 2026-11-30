# Xfce desktop

Files that `../assemble-runtime.py` installs into the application layer.

- `cindy-linux-desktop`: PID 1 wrapper, started by `cindy-seccomp`. It requires
  unprivileged user namespaces, starts the session bus, the keyring (managed instances),
  a 1600×1000 Xvfb and `xfce-session`, then Cindy. On stop Cindy gets up to 45 s before its
  dependencies are stopped. The label `io.cindy.entrypoint-sha256` records its SHA-256.
  It exports `GTK_A11Y=atspi` (and clears `NO_AT_BRIDGE`): the session bus starts the AT-SPI
  bus from `at-spi2-core` on demand, so GTK and Chromium interfaces are readable by assistive
  and computer-use tools.
- `xfce-session`: starts xfsettingsd, xfwm4, xfdesktop and the Xfce panel in the home
  directory, with `SHELL=/bin/bash` for programs started from the desktop, and signals
  readiness once the window manager runs and the panel has a dock window at any position. The panel is
  restarted at most three times a minute; any other exit ends the session. Once ready it
  starts `main-window.py maximize-once` and `run-user-autostart.py` in the background. No
  file manager stays resident: D-Bus starts Thunar when it is used.
- `apply-panel.py`: the cloud host's panel, at the bottom, full width and locked: the
  applications menu; launchers for Cindy, Chrome, the file manager and the terminal; window
  buttons; the status tray and the clock. It runs before the panel first starts and moves
  earlier panel settings to `~/.config/cindy-desktop/panel-cloud-host-v1-before/`. The panel
  copies its launchers' desktop entries into the home, so the `cindy-dock-*` programs they
  run keep their paths. On every start it also keeps the application finder from staying in
  the background after use (`/enable-service` false), unless the user has set that option.
- `main-window.py`: `activate` shows Cindy's main window. The Cindy entry of the panel and
  the menu (`com.cindy.cloud-cindy.desktop`, `cindy-dock-cindy`) runs it, because the wrapper
  already runs Cindy. `maximize-once` maximizes the window the first time a home starts this
  desktop; Cindy keeps its own window state afterwards.
- `run-user-autostart.py`: starts the user's own autostart entries (`~/.config/autostart`,
  in the persistent home) with `gio launch`, honoring `Hidden`, `X-GNOME-Autostart-enabled`,
  `OnlyShowIn`/`NotShowIn` and `TryExec`. System entries in `/etc/xdg/autostart` are not run,
  and Cindy's own login item is skipped because this wrapper starts Cindy.
- `apply-appearance.py`, `apply-desktop.py`, `apply-panel.py`: theme, window manager and
  wallpaper settings, and the panel. Each runs once per home (markers in
  `~/.config/cindy-desktop/`) and keeps unrelated settings. `~/.local/share` is not used.
  After them the session writes the [agent Skills](../runtime-skills/README.md); a
  failure of that step does not stop the session.
- `cindy-dock-terminal` starts bash explicitly, because the account has no login shell.
- `cindy-user-tools.sh`: installed as `/etc/profile.d/cindy-user-tools.sh`. `/etc/profile`
  resets `PATH` for login shells, which agents use to run commands; this puts the home's
  `~/.local/bin` and mise's shims first again, as the image's `PATH` does elsewhere.
  `cindy-dock-chrome` uses a personal Chrome profile with its sandbox and the keyring.
- `helpers.rc`, `cindy-cloud-chrome.helper.desktop`: links opened by Cindy use the same
  Chrome unless the user's own `helpers.rc` says otherwise.
- `cindy-cloud.menu`: merged into the applications menu, so the panel's Chrome is its only
  Chrome. The package's own entry (default profile) stays installed for file and link types.
  Cindy's authorization browser is a separate Chrome it starts through `/usr/bin/chromium`.
- `seccomp.json`: the syscall allowlist. `cindy-seccomp` answers `clone3` and
  `faccessat2` with ENOSYS, so libc uses the allowed older calls. Do not replace the
  profile with Unconfined.

The desktop packages come from [the dependency base](../runtime-base/README.md).
