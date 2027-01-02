# Remote desktop native helpers

## Windows input desktop access

The Windows helper explicitly attaches its input thread to `OpenInputDesktop`.
The handle requests `DESKTOP_JOURNALPLAYBACK` together with its existing
read/write/switch rights: Windows requires this access for `SendInput` on the
attached desktop, even though Cindy installs no journaling hooks. Without the
right, attachment succeeds and the helper prints `ready`, but its first input
is rejected with Win32 `ERROR_ACCESS_DENIED` (5). This affects controllers on
any OS; it is a Windows host issue, not a Mac-to-Windows wire-format difference.

The desktop ACL, process token, UIPI and secure-desktop service boundary still
apply. This does not elevate the helper or bypass UAC. An input failure releases
control while keeping the viewer lease and video; viewers observe the resulting
`controlling:false` on the existing heartbeat.

`desktop::tests::binding_and_rechecking_preserve_input_access` is an explicit
native integration check for an unlocked, interactive Windows session. It uses
zero relative movement (no clicks, typing or pointer displacement) to verify
binding, rechecking and restoration. Run the Windows crate's `cargo test` with a
task-specific `--target-dir` outside the checkout. It is separate from Node unit
tests and does not prove lock/UAC or physical cross-device behavior.

## Windows protected remote desktop startup

In a Windows test environment, set `CINDY_WINDOWS_PRIVACY_SCREEN=1` in the
environment of the host process that owns the session (desktop or standby).
Restart that process for the test. The default stays off. This switch only
gates remote desktop privacy. It leaves away protection and lock settings alone.

On Windows 10 build 19041 or later, run the input helper with
`--privacy-screen-check` from an unlocked physical console. The check creates
hidden windows, never enables input blocking and prints `privacy-capable-v3`
only if the console, display layout, window protection and hooks are available.
A successful probe alone cannot establish physical coverage.

For a protected connection the host starts `--privacy-screen`. It waits for a
fresh `covered-v2` response covering every monitor before starting remote input
and publishing the session. The native cover provides the local notice. The
desktop suppresses its separate floating notice for a protected standby session.
Two distinct physical Esc presses within three seconds disconnect the session.

Before enabling by default, check both the embedded host and standby with a
person at the PC. Place changing markers at the corners of every display and
record all physical screens and the viewer together. Include mixed DPI and
negative origins. Verify that the viewer can see and interact with the markers
while the PC shows only the cover. Check local Esc twice, remote Esc, loss of
the helper, a display change, lock, disconnect and reconnection. Check a
standby connection with the desktop closed and then reopened. A failed or
lost cover must end access without automatically starting an ordinary session.

## Windows service pipe access

The broker pipe of the lock-screen control service grants interactive clients
data, synchronization and read-attributes access. Windows `CreateFileW` checks
`FILE_READ_ATTRIBUTES` even when a client requests only data access, so omitting
it leaves the service running but rejects every connection with Win32 error 5 —
the elevated install reports a failed authorization and settings shows
"authorization was not completed". Do not substitute generic write access, which
would also grant creation of pipe server instances.

`pipe::tests::interactive_client_can_open_service_pipe_and_exchange_probe` runs
the production ACL from an interactive, non-SYSTEM account: it opens the client
end, exchanges a probe, and proves the same account still cannot create a second
server instance. Run it with the crate's `cargo test` (same task-specific
`--target-dir` as above); an ad-hoc pipe test with a caller-owned default ACL
does not cover this grant.

## macOS input helper trust boundary

The input helper authenticates its caller before inspecting any command or
requesting Accessibility permission. Node's macOS stdio socket pairs carry kernel
audit tokens; stdin, stdout and stderr must all belong to the direct Main parent
and the current user. A regular pipe, redirected channel, missing identity or
failed signature check exits with status 77 without returning clipboard content.

Packaged builds require an Apple-signed, hardened Cindy Main executable in the
same application bundle and with the helper's signing team. The application must
seal the exact helper bytes in its signed resources. This prevents transplanting
the helper into an older signed application with weaker Electron fuses. The
existing package configuration disables RunAsNode, NODE_OPTIONS and CLI inspector
arguments and enforces the sealed ASAR. Input batches and the watchdog recheck
the audit-token-bound process; loss of its identity releases held inputs and exits.
Existing Main remote-control permissions, leases and system TCC checks still apply.

Source development is a different trust boundary: generic Electron loads writable
JavaScript and exposes debugging facilities. `inputHost.ts` explicitly compiles a
development variant bound to that Electron executable's path and designated code
requirement, retaining kernel channel checks. This does **not** protect against
arbitrary code already running in that development runtime. Its cache identity is
stable across Main restarts. Neither CLI arguments nor environment variables can
enable this variant in a packaged helper; failed production authentication never
falls back to it. Ad-hoc/unsigned packaged builds fail closed and are not a
substitute for the development workflow or a properly signed distribution.

The native tests exercise real audit-token and Security APIs without posting
events, reading selections or prompting for permissions. They cover ordinary
process calls to every production command, channel redirection, forged runtime
development flags, stale audit tokens, and signed-resource helper replacement.
The resource fixture is ad-hoc signed: it verifies resource sealing, **not** the
production Apple/team acceptance path. A signed application launch and TCC flow
must still be checked during release validation.

# Desktop capture process boundary

Main creates one hidden, sandboxed capture renderer per media offer. It uses a
separate in-memory session, dedicated preload and separate build entry. Packaged
assets are served only by `cindy-desktop-capture://capture/`; the page cannot load
chat/Markdown, navigate, open windows or use arbitrary HTTP/WebSocket requests.
WebRTC remains the media transport. The main application preload exposes only
remote-desktop settings/status/stop, never source IDs or raw frame reads.

The owner lifecycle is `absent → starting → active → destroyed`. All capture IPC
requires the exact Main-created webContents, its top-level frame and document URL.
Main owns the single-use display grant and existing lease/offer generation. Stop,
revocation, replacement and offer failure clear authority before destroying the
window; late ready, source enumeration or replies cannot revive the old owner.
Unexpected capture process failure ends only its desktop lease. ICE retries keep
the existing process; there is no process restart loop or shared relay reset.
This surface deliberately does not follow reusable UI-window hide semantics:
destroying the renderer is necessary to end independently created media streams.

The app session rejects both `getDisplayMedia` and legacy desktop capture. In
Electron 41 those requests use `media` with an empty `mediaTypes` list; physical
microphone/camera requests remain allowed. The capture session admits that empty
media request only from its own exact main frame, then the display handler checks
the lease and consumes its grant. Native fallback reads are gated by the same
owner, lease and generation and remain in Main/native helpers.

Validation covers cancellation during readiness/enumeration, foreign and child
frame IPC, offer versus ICE timeout, forced destruction, and stale-owner events.
Electron 41.10.3 was also exercised with the production capture bundle/preload and
custom scheme: synthetic WebFrameMain video/audio → WebRTC answer/received track,
main-page capture rejection, fake microphone capture, and webContents destruction.
Mixed microphone/legacy-desktop requests were rejected by Chromium's bad-IPC
validation before our permission callback. These synthetic tests do not replace
real system audio, Windows lock/UAC or mobile cross-NAT release validation.

## KDE Plasma Wayland control

Only the independent remote daemon uses this backend; while it reports capture and
control ready, the desktop app routes connections to it. The capture and input helpers
each open their own `org.freedesktop.portal.RemoteDesktop` session through `portal.h`,
sharing one restore token. KDE only issues that token to an application with a desktop
entry, so the daemon installs a hidden `com.xd.cindy.remotedesktop.desktop`. The first
connection runs `--approve-portal`, which shows the KDE consent dialog, and the viewer
reconnects once it is accepted. The token is saved in the daemon's `state/kde-approval`
(0600, never logged or passed in argv). Later sessions hold a file lock while restoring
and check the portal permission store first, so a missing or revoked approval exits
instead of opening a dialog.

Each helper session uses one output, chosen by its `kscreen-doctor` position after
moving the layout to the origin as KWin does. Switching screens reopens the sessions,
and losing the captured screen makes the viewer reconnect. Stopping the session from
the tray exits with code 6 and ends remote control. US-layout ASCII is typed as keys.
Other text opens one more session on first use and goes to KWin as an EIS text event
through `libei`, loaded at runtime, so it bypasses the input method and leaves the
clipboard alone. Before Plasma 6.8 that text is ignored, and XWayland applications
drop its non-ASCII characters.

Release builds need the `gio-unix-2.0` and `libpipewire-0.3` development packages;
without them the build skips the GNOME and KDE backends with a warning.

## Persistent remote-exit covers

Windows `--away-guard` keeps physical keyboard/mouse input behind the cover while
allowing injected input until local interaction starts locking. Mouse drift and
release edges do not lock. Main EOF or missing heartbeats also requests a lock.
`--lock-screen` reports success only after the current user's session is locked;
`--lock-state` returns `locked`, `unlocked` or `unavailable`.
[LockWorkStation](https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-lockworkstation)
is asynchronous, so the helper checks the current session's
[WTS SessionFlags](https://learn.microsoft.com/en-us/windows/win32/api/wtsapi32/ns-wtsapi32-wtsinfoex_level1_w),
not merely whether the input desktop changed (which can also mean UAC).
No elevation or SYSTEM broker is needed to lock the caller's own session.
A cover cannot protect a UAC desktop: startup refuses it, and an active guard
requests locking if Windows changes away from the covered Default desktop.

Hyprland's `away` command adopts its existing privacy token. Its watchdog and
physical input request the system locker without dropping the mask. A confirmed
compositor session lock releases the input fence so authentication works normally.
Main's `stop` cannot uncover an unlocked persistent cover. `lock` requests the
same transition for application shutdown. `gate.hpp` tests and the production
watchdog-body test run without touching any real desktop; the full plugin must
still be built and exercised against its pinned Hyprland ABI on Linux.
