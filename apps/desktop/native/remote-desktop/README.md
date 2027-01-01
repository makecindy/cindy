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

## KDE Plasma Wayland

KDE is controlled through the desktop portal's RemoteDesktop session, not through
compositor protocols or uinput. The user approves it once in the system dialog;
the returned restore token is kept in `userData/remote-desktop/kde-portal.json`
(mode 0600) and reaches the helper over stdin, never argv. A remote viewer can
never open that dialog: without a valid token the helper exits before asking.

`cindy-linux-desktop-input --portal <app id>` owns the only session, because a
token must not be spent twice at once. It delivers input for every monitor and
reports the PipeWire streams that `cindy-linux-gnome-capture … portal:<node>:<serial>`
reads. Main sends a heartbeat every 2 seconds and the helper exits after 6
seconds without one. Exit codes: 2 unavailable, 4 refused, 5 not approved or
revoked, 6 ended by the user from the system tray. Only a definite answer from the
permission store counts as revoked; if the store cannot be read the token is kept.
A pending restore is always awaited, because the portal spends the token first and
returns it with its answer. One refused input batch ends control, not the session,
which also carries the picture. A key or button release that cannot be
confirmed does end the session, so nothing stays held down.

Capture follows the PipeWire serial, since a node id is reused once its stream
ends, and never reconnects to another source when a monitor goes away. Monitors are
matched to streams by position; mirrored ones also need a matching shape.
The pointer arrives as stream metadata: `video` draws it into the picture, and the
theme's arrow stands in until KWin sends an image, which it does only on change.

Text is pasted with Shift+Insert, since input methods swallow injected keysyms.
The selection carries `x-kde-passwordManagerHint=secret` so clipboard history
skips it, and the previous clipboard and primary selection (up to 8 MiB and 16
types each) return after 800 ms. If their owner does not answer, the paste is
refused instead of losing them; content above the limit does not block typing
and is not restored. Content the user copies in the meantime is kept and never
pasted; a clipboard manager's copy of the same text is taken back. One entry
always finishes inside the heartbeat. Text nobody pasted is reported as
failed. The helper offers the restored content only while the session lives;
once it exits, Plasma's own clipboard puts back the newest entry of its history.

This needs `ext_data_control_manager_v1` (Plasma 6.4 or later) and the portal
host registry. Without them KDE stays view-only through the generic portal path.
System audio, clipboard sync and display modes are not offered on KDE.
