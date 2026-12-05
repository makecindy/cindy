# Remote desktop

## Hidden capture/data host diagnostics

`Desktop capture` is the hidden host used by desktop capture, files, direct peers,
and recording. Its presence does not by itself mean a screen is being captured.
App activation must target the registered main window, never the first entry from
`BrowserWindow.getAllWindows()`. Provider-share receipt only queues the approval
UI/notification; clicking the notification or opening an invitation activates main.

For an unexpectedly visible host, local `main-*.log` entries under
`desktop-capture:window` identify its mode, window ID/native handle and bounds.
`js-call` entries include sanitized source positions for visibility/focus calls;
`native-event` entries report Electron events and do **not** claim an originating
call stack. A per-window budget caps these records at 32 plus a limit notice.
Correlate them with `provider-share` approval receipt and notification lifecycle
records (local sequence, `show` versus `click`) to investigate no-click reports.
These diagnostics omit notification text, share links, credentials and absolute
stack paths, and do not expand the log-upload allowlist. They observe visibility
without hiding or destroying a host that may carry an active connection.

## Privacy screen (2026-11-14)

The away cover, the in-session privacy screen and the cover after a remote exit are one
**privacy screen**; product rules, settings and wording are in
[docs/product-rules/privacy-screen.md](product-rules/privacy-screen.md). Where the
older sections below differ, this section wins.

> 2026-12-05 (user decision): only a person at this computer leaving the privacy screen
> locks. Every protected remote end, including `hostIdle` expiry, covers wherever a
> privacy screen exists, whatever 「用隐私屏代替锁屏」 says; that setting only decides
> whether the display stays awake behind the cover (off: the system's own sleep and lock
> apply). `exitProtection` is always `'privacy-screen'` on such hosts. Turning the setting
> off while covered keeps the cover (`AwayGuardController` `persistent`). Problems are
> repaired before anything locks: `PrivacyScreen.extend()` covers added displays, a dead
> mask page reloads or the mask is replaced before the old one goes (`maskFailed`), an input
> guard gone without acting restarts once per `PRIVACY_REARM_INTERVAL_MS` (`rearm`), and
> macOS taps disabled by the system are re-enabled. What cannot be repaired ends through
> `options.failed`: the session ends as `privacy-failed` (protected like lost contact,
> resumable over the cover); the away guard still locks. The away helper no longer locks
> on a missed heartbeat (only a gone Main), and an unconfirmed requested lock is reported
> as `unconfirmed`. Viewers send `stop.lockScreen` on local lock/suspend or Mobile
> backgrounding only when their 「退出后保护电脑」 is on. The bullets below are updated.

- **One local switch decides how to protect.** Settings → General → When You're Away
  (`AwayFromComputerSection`) holds 「保持电脑唤醒」 and 「用隐私屏代替锁屏」 (the stored
  `awayGuard` setting). `privacyScreenEnabled()` (awayGuardService) gates the away cover
  and keeping a remote-exit cover awake; protected remote ends cover either way
  (2026-12-05; before, off meant `protectOnExit` really locked). While on,
  `keepAwakeController.setPrivacyScreen(true)` also keeps the system awake; the user's own
  keep-awake choice returns when it is turned off.
- **Always stay awake while enabled (updated 2026-12-01).** Whenever 「用隐私屏代替锁屏」 is
  on, the away guard holds the display assertion and covers after the away time even with no
  running task so the OS does not auto-lock; remote exit covers stay awake until a lock too
  (only lock-failure hold releases the display so the OS can lock). `DisplayDemand`
  (displayDemand.ts) still tracks whether an Agent task is executing (`AgentIslandService`
  local running turns, including pending-interaction turns) or an active schedule fires within
  3 minutes, used by remote desktop idle keep-alive (`keepWhileWorking`).
- **Idle viewers follow the host.** Hosts with the rule advertise `hostIdle` and
  `exitProtection` (`'privacy-screen' | 'lock'`, only where a privacy screen exists) and
  ignore `idleTimeoutMinutes`. Remote input renews the lease's absence clock; at the
  host's away time the lease ends under the persistent privacy screen (2026-12-05; before,
  a real `lockScreen`) and blocks automatic recovery, unless the privacy screen is on and
  work needs the screen
  (`keepWhileWorking`), which keeps the lease and restarts absence when work ends.
  Involuntary ends of `hostIdle` leases are always protected. Viewers hide their idle
  setting for such hosts and keep sending the old default to older hosts.
- **Same picture everywhere.** `privacyScreenHtml` is black with the illustration, white
  wordmark and status; full brightness for 10 s after load, then 30 %, drifting among eight
  positions every 90 s (fade-and-move under reduced motion). Helpers report physical
  pointer movement as the fixed word `pointer` (at most every 2 s; macOS and Windows);
  `PrivacyScreen.wake()` reloads the page to restart the bright period. Every macOS mask is
  99 % opaque. Hyprland's plugin renders the same layout natively, jumps between positions
  instead of sliding, and answers `{"op":"idle"}` with milliseconds since physical input.
- **When the lock is not confirmed** the masks stay and catch clicks (`holdInput`), the
  display is released, and the helper's `--verify-owner` asks the OS to verify the owner
  (macOS LocalAuthentication `deviceOwnerAuthentication`; Windows `UserConsentVerifier`
  anchored to the mask's window handle). Input is released first (`releaseInput`, not a
  failure) and the masks drop to the pop-up-menu level while the prompt is open (still above
  the Dock and menu bar; the floating level showed the Dock). Verified
  uncovers (`masksEnded`); cancelled or unavailable re-arms the input watcher
  (`rearmInput`) so the next touch retries the lock. Only fixed words leave the helper.
  The macOS helper links `native/remote-desktop/macos-input-Info.plist` into
  `__TEXT,__info_plist` (packaging, dev build and personal build) so the prompt reads
  "Cindy is trying to remove the privacy screen" instead of the executable name; its
  `CFBundleIdentifier` equals the existing signing identifier so the Accessibility grant is
  unchanged. Verified on macOS 27.3 with an ad-hoc dev build (2026-11-14).
- **Platforms.** `supportsAwayGuard()` covers macOS 14+, and Windows 10 build 19041+ only
  once `WINDOWS_PRIVACY_SCREEN_ENABLED` is turned on (off until verified on Windows
  hardware; until then Windows also has no lock on exit, as before #9899);
  `privacyScreenAvailable()` adds Hyprland once `supportsLinuxPrivacy()` resolves, with
  `startLinuxAwayCover()` driving the compositor cover from its idle time. Windows reads
  "follow system" from `powercfg` (`parseWindowsDisplayOffMs`); Hyprland uses 10 minutes.

## Cloud instance defaults

A managed cloud instance enables conversation control and remote desktop when it creates a new
profile; later starts keep whatever the owner chose. Ordinary desktops keep their opt-in defaults.

## Idle protection

> 2026-11-14: hosts advertising `hostIdle` replace the per-viewer minutes below with
> their own away time; see "Privacy screen" above.

Desktop and Mobile expose **Disconnect and lock when idle** in the remote desktop
Security panel. Each controller remembers its setting per computer: 1, 5 (default),
10, 15, 30 minutes, or Never. The host must advertise `idleLock`; older hosts and
platforms without native screen locking show this setting as unsupported.
This is separate from the default-on lock-on-exit and privacy-screen preferences.

The host counts elapsed time since actual remote input or manual clipboard actions.
Heartbeats, video frames, automatic clipboard sync and release-key cleanup do not
reset it. Viewing a static desktop or video without input still counts as idle.
When the deadline expires, the host revokes input, protects the local desktop and
ends the remote desktop. On macOS 14+, Windows 10 build 19041+, and supported Hyprland hosts, protection
uses the persistent privacy cover described below; unsupported hosts and failed cover setup use native locking. It rejects automatic recovery until a new explicit start.
Lock failures are logged; the viewer reports disconnection without claiming that
an unconfirmed native lock succeeded. Single-window input handoffs are excluded.

Desktop controller lock/suspend retires its viewer immediately and requests host
exit protection. With idle protection enabled, Mobile backgrounding without PiP also ends the
connection and requests exit protection; temporary inactive states (such as biometric prompts)
do not. PiP keeps the same host idle deadline. Neither path automatically reopens the
remote desktop when the controller returns. The lock request is retained for any
in-flight start reply. Background PiP failure or preparation timeout follows the
same protected exit. Automatic Mobile recovery
does not use a saved password; deliberate reconnects may still auto-unlock.
If the exit request cannot arrive, the host's existing 12-second heartbeat expiry
protects the desktop and ends the lease. A transient
media reconnect preserves the live host lease and its idle deadline until resume;
failed recovery reaches heartbeat expiry instead of renewing the idle budget.
Only this desktop lease ends: other Device Link tasks and channels remain intact.

## Privacy cover after remote exit (2026-11-11)

> 2026-11-14: the cover is used only when the host's 「用隐私屏代替锁屏」 is on; otherwise
> a protected exit really locks. The display is held only while work needs it.

On macOS 14+ and Windows 10 build 19041+, a protected remote exit puts up the
local away privacy cover. On macOS this is the same cover as **Keep working while
away**, and works even if that setting is off. Windows uses the same lifecycle
with native Windows input hooks and confirmed session locking. The cover keeps the display
awake so Agents can continue working. It survives remote lease cleanup and has no
preview timeout; an existing preview is adopted as persistent protection. Only
local deliberate input (click, key press or meaningful scroll) triggers the system
lock, while pointer drift is swallowed. Reconnecting does not remove the cover.

Explicit local exit from the in-session privacy screen and quitting Cindy still
lock immediately. If that local-exit lock is not confirmed, the host takes the same
persistent cover with the lock-failed note instead of uncovering an unlocked desktop
(user decision 2026-11-14), and drops it once the OS locks; the in-session local exit
keeps its "Disconnect?" confirmation, because the phone may still be in use. Quitting
cannot outlive the app and relies on the helper's EOF lock. Existing fail-safe locks (mask/helper failure and newly attached
displays) remain (2026-12-05: only once repair fails; see "Privacy screen" above). Failed cover startup or an unsupported platform falls back to the
existing native lock where available. No path unlocks an already locked computer. The wire fields
`lockOnExit` and `stop.lockScreen` stay compatible: old hosts still lock immediately.

Linux uses the existing compositor privacy backend (Hyprland 0.56.2 with matching
ABI). A protected exit adopts the existing mask/token without a stop/start gap,
turns it into a black persistent cover, and keeps the display awake. Remote toggles
and lease cleanup cannot remove it. Physical input requests the native session
locker; capture and Agent injection continue while covered. The compositor stops
masking and consuming input only when the system session lock owns the desktop.
On Main heartbeat loss it requests locking and retains the cover until that handoff,
rather than releasing it into an unlocked desktop. It runs the existing Omarchy
locker, or logind's lock request on other supported Hyprland setups.

This does not add a privacy backend to GNOME, KDE or X11: those environments keep
their existing native-lock fallback. No generic Wayland portal can be assumed to
provide the compositor's physical-input/capture separation. Native Windows and
Hyprland lock/unlock and crash behavior still need verification on those systems;
macOS unit tests and cross-compilation do not substitute for it.

## Keep working while away (macOS, 2026-11-06)

> 2026-11-14: now 「用隐私屏代替锁屏」 under Settings → General → When You're Away, also on
> Windows and Hyprland. It no longer keeps the display on around the clock: only while
> work needs it. The black cover is now the shared privacy-screen picture.

Settings → App behavior → **Keep working while away** (macOS 14+, default off) reuses
the privacy masks without a remote viewer. While it is on, Main holds
`prevent-display-sleep` whether or not anything is running (the way a playing video
does), so the display never idle-sleeps into the lock screen and a task sent later from
a phone still finds a usable desktop. Real display sleep is not offered: macOS stops
compositing windows for screenshots while the display is off, which would blind the
Agent. When the owner has been away for the chosen time (30 s, 1, 2 or 5 minutes), or
by default the system's own display-sleep time (`pmset` `displaysleep`, or an earlier
screen saver; 10 minutes when both are Never), every display
gets a black mask whose status line fades out after six seconds, so the screen reads as
off; Agents keep working behind it: masks ignore mouse events and the
`--away-guard` helper passes injected input. Owner absence is the HID idle time minus
`cindy_computer`'s own dispatch, so Agent clicks never count as the owner.

The helper consumes all physical input; only a deliberate press (key down, mouse
button down, a modifier going down, or a real scroll of 30+ points within a second)
turns into the system lock. Releases, pointer drift, Caps Lock and stray
scroll ticks are swallowed without locking, because idle mice, wireless receivers and
some keypads emit them on their own (`AwayInputGate`). While the cover itself keeps the
display awake, Main also arms the owner's Touch ID check (`--owner-prompt`): resting a
finger on the sensor verifies the owner and uncovers without locking, while keys and
clicks still turn into the lock. The check lives only as long as the cover holds the
display awake, and goes when the cover locks, ends, or enters the lock-failed state; it
never unlocks a locked Mac.

The check is not the standard authentication alert. In `--owner-prompt-app` the bundled
helper (`Contents/CindyOwnerPrompt.app`, its executable sealed as
`Resources/tools/remote-desktop/cindy-owner-prompt` for the caller check) owns a 32 pt
borderless panel (`sharingType = .none`) and puts an `LAAuthenticationView`
(`LocalAuthenticationEmbeddedUI`) in it, so the system keeps drawing and judging the
prompt. The panel is at full opacity but sits behind the cover, so the owner never sees
it; the control's own `isVisibleToUser` gate is answered in the helper, because a control
the cover hides would otherwise pause the sensor. Cindy only chooses size and place. A
macOS that refuses the embedded control (`notInteractive` / `systemCancel` within the
first 2.5 s) answers `fallback`, and Main retries once with the system sheet
(`--owner-prompt`), which the cover hides but cannot keep out of a capture.

The helper orders its panel front and then prints the window number (`panel <id>`); Main
feeds that id into the away-capture exclusion filter alongside the mask ids, since modern
ScreenCaptureKit ignores `sharingType` and only excludes ids the caller supplies. The id
is only known once the panel exists, so a lease that starts in that instant — or the
sheet fallback, which has no id at all — can still put the control in an early frame
until the next away-guard tick takes the prompt down. The id is dropped from the filter
the moment the panel closes, since window numbers are reused. Mounting is still suppressed while any
Computer Use session is open (`openComputerUseSessions` / `onComputerUseSessionsChange`)
and while a remote viewer holds a lease (`RemoteDesktopController.hasActiveLease`,
including the few seconds after one ends, when native input may still be landing):
those paths capture the whole display, and a bare-touch signal cannot tell the owner
from anyone else who happens to touch the sensor.

Taking the control down goes through the helper's `stop` command, including a start that
is still waiting for `ready owner-prompt`. The greeting is versioned on purpose — an
older shipped helper ignores the unknown switch, falls through to its generic input loop
and would also print a bare `ready`; Main treats anything but `ready owner-prompt` as
"this build cannot show the control", so touch-to-return is never promised by a helper
that cannot keep it.
The owner unlocks with
Touch ID or password through macOS itself, and the tap is disabled as soon as the lock
is up. Covering every Space briefly makes Electron a background app, so Main brings the
Cindy window that was focused back to the front after unlock. Away masks are
non-activating panels that skip Electron's Dock-hiding process transform (it left Cindy
a background-only app), and they are 99% opaque: a fully opaque full-screen window makes
macOS mark the windows behind as occluded and Electron apps stop painting, so an Agent
read stale screenshots even though its clicks landed. Settings → "Try it" covers the
displays three seconds after the click; touching locks as usual, and an untouched
preview uncovers after two minutes without locking (the owner was just using the Mac). It also locks on
stdin EOF, a missed heartbeat or a dead parent, so a crashed Cindy leaves a locked
screen rather than an uncovered desktop. Main locks before removing masks when the
setting is turned off, a display is added (including while the masks are still going
up), or a mask window fails, and removes them only once the lock is confirmed. If it
cannot lock, the masks stay up with a "press
Control-Command-Q" note, the display assertion is released and the masks go when macOS
locks. Agent input skips the person-at-the-Mac check only after every mask is up and
the helper is consuming physical input. Remote desktop sessions do not end the cover:
the remote viewer captures through it, and a session alone (view-only, plugin screens)
does not prove anyone protects this screen. An already-locked screen just drops the masks. A Cindy started on a locked screen reads
the lock from the console session (`ioreg`), because Electron's idle-state probe never
reports `locked` on macOS and the guard would otherwise keep the display on behind it.

Fail-safe direction: missing Accessibility for the input helper, masks that cannot
start, or an unreadable idle time release the display assertion, so macOS sleeps and
locks exactly as it would without Cindy; mask setup is not retried for 60 seconds.
After the owner unlocks, absence is measured from the unlock, so the screen is never
covered again immediately after an unlock (Codex Locked use regression). Nothing
in this path unlocks the screen, edits authorization rules or stores a password; a
screen that was already locked when the setting was turned on stays locked. Logic lives in
`apps/desktop/src/main/remote-desktop/awayGuard.ts` (unit-tested state machine) and
`awayGuardService.ts`; shared-userData passive instances do not run it.

### macOS lock method (2026-11-14)

Every macOS lock in this document (away cover, exit cover, local privacy exit, idle
and disconnect protection) goes through the input helper's `lockOwnedSession`. It
first calls loginwindow's immediate lock (`SACLockScreenImmediate` in the private
`login.framework`, resolved at run time) and waits up to 1.5 s for the console session
to report the lock; only then does it post Control-Command-Q (needs Accessibility) and
wait 3 s more. The shortcut alone depended on the frontmost app handling the Apple
menu's key equivalent: the away cover is non-activating, so a hung app, a full-screen
game or a VM / remote client that captures keys left the desktop unlocked behind a
"could not lock" cover. Success is still only the OS lock state, never the call's
return value. A failure prints `lock-failed <reason>` with a fixed word (`session`,
`caller`, `permission`, `timeout`); Main logs that word only (`screen lock not
confirmed`, `away guard helper lock not confirmed`). Main's waits allow for both
steps (`--lock-screen` 7 s, away helper `lock` 8 s).

## Desktop viewer

The desktop interaction hierarchy follows a canvas-first approach: device and
connection status at the left, grouped zoom/fit/actual-size actions, then grouped
icon-only Display & Sound, Clipboard and Security popovers. These are
separate, short task panels rather than one scrolling checklist. Local fit never
changes the host resolution; received audio and host mute have separate controls.
Unavailable safety options remain visible with an explanation. Confirmed privacy
and actionable failures remain visible outside the popovers.

Popovers release held remote input, support Escape and outside dismissal, and
return keyboard focus to their trigger. Switching panels does not restore focus
to the previous trigger. Clicking the remote canvas while a panel is open only
dismisses it; it does not send that click to the remote computer. Fullscreen keeps
the toolbar visible while a panel is open, including its portalled controls.

Desktop can open a same-account computer's remote desktop from its device card
in Remote control settings, or the task-list machine menu's Remote desktop submenu.
When the sidebar is grouped by machine, hovering or keyboard-focusing a remote
machine reveals a desktop shortcut. A read-only capability check runs when an
eligible device first appears, and is reused until presence, permission, platform
or version changes. Unavailable shortcuts remain clickable and explain how to
enable the required permission. Online devices remain listed without tasks.
Hovering never starts desktop capture or takes over another viewer, and clicking
the shortcut does not expand or collapse the machine group.
It opens a clean, independent window with native mouse/keyboard input and a small
toolbar. Reopening the same target focuses its existing window. Full screen,
display selection, sound, video settings and portable
clipboard shortcuts are available. Resolution changes appear only for a capable
host and affect its actual monitor. While the picture owns keyboard focus,
shortcuts including Cmd/Ctrl+W go to the remote computer. Ctrl+Alt+Esc releases
keyboard focus; without it, Cmd/Ctrl+W requests closing this viewer.
Native window close and the close shortcut share a confirmation
dialog only after a connection is established; cancelling keeps the connection and control lease. Confirmation belongs
to the current window generation and cannot close a later connection.
After confirmation, the local window closes immediately, retires its input and
heartbeat authority, and sends lease cleanup in the background. A missing or
failed remote reply cannot keep the window open or close a replacement window.

Desktop uses the local system cursor inside the remote picture, with standard
shape hints from the host. Pointer size is independent of remote resolution and zoom.
With the picture focused, Cmd/Ctrl+C/V are ordinary keys sent to the remote
computer, so copy and paste act on its own clipboard exactly as they would locally;
the keys themselves never move content between computers. Content crosses
computers only through two explicit features: the settings panel's copy and paste
actions, which copy selected remote content to the local clipboard or paste local
content remotely, and the optional clipboard synchronization described below,
which the shortcuts merely trigger early when it is enabled. Transfers use the existing authorized
Main bridge, are ordered and user-triggered, and report the specific failure
(view only, empty, unsupported, too large, copy/paste failed) without reconnecting;
Main logs only the action and error code. Capable hosts support text, HTML, RTF,
URLs and PNG; older hosts retain text-only behavior. Arbitrary files and cut are
not bridged. Optional clipboard synchronization reuses Mobile's version, conflict
and bounded-transfer logic while this viewer holds confirmed control. The
computer's side stays enabled for the whole control session; focus only decides
when this window reads its own clipboard: while focused, plus 1 s after it leaves
the foreground (one pass at once, and a copy chord's delayed pull landing in that
second) so a copy made on the computer is already here. This deadline only gates
the start of a pass: admitted work finishes across blur and deadline expiry,
including a delayed copy waiting behind the blur-triggered pass. There is no
separate blur cancellation generation; control/session changes still invalidate
in-flight work, and the native counter helper retires on its existing idle timeout.
Regaining focus runs a
pass at once; so does the controlled
computer's own copy/cut chord (Cmd on macOS, Ctrl elsewhere; the other modifier
is an ordinary key) about 200 ms after the key, and its paste chord holds the
queued keys (at most 1 s) until the local clipboard has been pushed (pastes made
while that push is still in flight wait on it rather than starting another, and
only the latest paste's wait, at most 1 s, opens the gate); losing focus drops a
held paste instead of sending it late; the held keys do not age against the
2 s input-freshness budget while the gate is closed. Only one sync pass runs at
a time, and a wakeup that finds one in flight shares its result rather than a
stale status. The 1.5 s poll remains only as a fallback. A locked or busy computer and a clipboard that changed mid-read retry
at a fixed 1.5 s without growing the backoff (the locked case shows its own
notice); unexplained failures back off to at most 5 s and reset on focus or a
shortcut. A multi-item local clipboard (several files) is skipped rather than
failing the pass; if the computer copied something in the same interval, that is
reported as a conflict like any simultaneous change, and copying again on either
side syncs, even when that copy repeats identical readable content. The shared
synchronizer retains conflict counters but clears both content digests for Desktop
and Mobile, including when either peer is unreadable: idle polls
preserve both clipboards, and the next copy chooses the source. A successful
transfer restores ordinary content deduplication. Contents stay in Main/native code and do not cross the viewer
Renderer bridge.

Connecting establishes both clipboard baselines silently, including empty,
unsupported or oversized existing items. Empty later snapshots do not erase
the other clipboard or compete with a real copy. A version-checked clear resets
both content digests while retaining counters: idle polls leave the other side
alone, but copying the same content again can restore the cleared side. Successful
sync restores normal deduplication; an initially empty clipboard only establishes
the baseline and does not import old content. Desktop clipboard sync notices
use the shared transient toast (4 seconds, no retry action); unchanged status
polls do not reopen it, while a newly skipped item or conflict gets a fresh notice
even when its failure type matches the previous one. A pass counts at most once,
after accepting new version tokens; stale reads and backoff do not count.
The occurrence counter stays in local
Main-to-Renderer status; it does not change the device-link protocol. Unsupported
formats and size limits have distinct copy, including when the other peer was
cleared in the same pass.
Permission denials pause background attempts, but focus and copy/paste wakeups
check again so returning after granting access resumes without a retry button.

The settings panel also supports host privacy screen, host mute, lock-on-exit and
macOS-to-macOS automatic unlock. Non-secret preferences are scoped to the local
account and target computer; only explicit overrides are stored. Host effects
are capability-gated and applied after control is confirmed. Privacy failures
remain visible ahead of mute or clipboard notices, with explicit retry. Explicit
exit does not wait for the requested lock. The host receives the lock-on-exit
policy at start and on heartbeats, then locks locally on stop, signaling loss or
lease expiry. Live-lease resume/takeover and display changes do not lock; recovery
after expiry waits for the already-triggered lock to finish.
See [native credential behavior](remote-desktop-credentials.md) for password storage.
Desktop and Mobile default privacy screen and lock-on-exit to enabled when no
saved override exists; stored explicit choices remain unchanged. Desktop now
retains explicit privacy-screen and lock-on-exit choices even when they match the
current default; choosing the default idle duration still clears that override.
Older desktop versions removed such values, so a historical manual opt-out that was not stored
cannot be distinguished from an untouched default and follows the new default.
Mobile already stores explicit `false` and preserves it. These defaults do not
enable automatic unlock, clipboard sync or host mute, or bypass host capability
checks; a privacy request is not shown as active until the host confirms it.
Video quality changes are coalesced while negotiation is pending. The toolbar
shows receive rate and clears stale network samples, while resolution discovery
shows loading/failure and offers retry and native-resolution labels.

The shared viewer session marks recovery only when a start is attempted, so an
initial capability-query timeout does not turn a retry against a legacy host into
an unsupported resume. Start and stop operations are serialized per viewer,
including cleanup of a late lease; superseded display choices are discarded before
they reach the host. An idle stop still dispatches immediately for Mobile exit
locking. This recovery stays within one viewer's lease and never closes a peer
link or the shared relay; regression tests cover another peer remaining responsive
and preserve explicit confirmation before taking over someone else's desktop.
Main retains the same owner/target cleanup barrier across Renderer replacement;
rebinding to a different owner or target does not wait on that old barrier.

The window reuses the existing resource-usage auxiliary-window controller and
factory for hidden prewarming, two-phase readiness, hide/reuse and bounded crash
recovery. Prewarming loads only the shell and never connects to or captures a
computer. It is skipped unless the session can use device-link or the saved
session mode is `cloud` (auth may still be verifying at startup), so local and
signed-out profiles keep no spare viewer; after a later sign-in the first viewer
opens cold. Closing/minimizing retires its lease, clears pixels and stops polling;
ordinary focus loss releases held input while retaining viewing. A crashed or
automatically restored viewer uses `resume`, preserving a host's explicit stop.
An account boundary destroys the viewer windows. The host's single-viewer lease
and explicit takeover rules apply equally to phone and Desktop viewers.

No new server, media protocol or native input helper is introduced. `device-link`
owns the shared viewer lease/signaling adapters; `maker-shared/remote-desktop-viewer`
owns the browser media, input queue and geometry used by both clients. Desktop
imports it as a static module without inline scripts or eval. The Mobile HTML
embeds a generated source literal because Hermes does not preserve function
source. After editing the common browser module, run:

```sh
node scripts/sync-remote-desktop-viewer.mjs
```

The source parity test prevents Mobile from shipping a stale copy. Mobile retains
its touch UI, native keyboard, PiP and optional unlock integration. Desktop does
not add password storage, virtual controls, screen rotation or PiP. Its dedicated
preload exposes only fixed viewer/window operations; Main binds requests to the
actual window, account generation, target and returned lease. Text clipboard
contents stay in Main. `stop` never calls `closeLink` or resets the shared relay,
so other tasks, file views and peers keep their existing connections.

The local real-Chromium harness uses the production Desktop viewer with a
synthetic canvas host, validates video, keyboard and same-lease media recovery,
and saves Light/Dark screenshots in a unique system temporary directory:

Only the disposable test browser disables mDNS host-address masking. The fixture
records both data-channel input and the preload-bridge fallback. Recovery uses an
explicit closed-peer event and checks decoded frames on the replacement peer;
it does not measure how quickly a real network outage is detected.

```sh
node apps/desktop/scripts/remote-desktop-viewer-smoke.mjs http://localhost:<vite-port> /path/to/chrome
```

This harness does not establish physical Desktop-to-Desktop, cross-NAT, macOS
keyboard/permission or packaged-build support. Those retain the platform and
network verification requirements below.

## Mobile viewer

The device detail page opens the real desktop of the selected computer. On the
computer, enable **Settings → Remote control → Allow remote desktop**, as well
as device control. Screen recording and accessibility permissions are granted
in the operating system. The phone takes control on connection when the host
supports input, using the existing permission and ownership checks; a host that
advertises `autoControl` grants it with the lease, with no separate request.
**Controls → View only** is a local switch: the phone stops sending input while
the computer keeps control, and the choice is preserved when reconnecting within
this page. The computer always has a **Disconnect**
button while being viewed or controlled.

The host allows one active remote-desktop viewer at a time. Starting a new
viewer checks and reserves that lease atomically; if another viewer is still
connected, the controller shows a takeover confirmation. Confirming takeover
ends the previous viewer's lease before creating the new one. The host status
banner also expires abandoned viewers after the lease heartbeat timeout, so a
phone that has already gone away does not keep the computer marked as viewed
indefinitely.

## Interaction

- The fullscreen viewport has four tools: All windows, Desktop, Keyboard, and
  Controls. Portrait places them at the bottom; landscape uses a narrow side rail.
  Controls opens an overlay without resizing the picture. Titles, connection
  details and gesture help stay in this panel. Rotation changes only the phone
  viewport, never the computer's resolution. Portrait fits the full desktop;
  landscape fills the viewport height without top/bottom bars. Any horizontal
  overflow remains accessible by panning.
- Controls groups rotation, audio, view-only and system picture in picture into
  quick actions. Display settings contain frame rate, quality, actual computer
  resolution and monitor selection. Touch and Trackpad use a segmented
  selector, with a saved Show mouse buttons option. Disconnect stays visible in
  a separate footer while settings scroll.
- Trackpad mode moves the pointer relatively. Touch mode taps at an absolute
  location. Hold then move to drag, including selections and window dragging.
- Pinch zoom preserves the point under the two fingers. Two-finger gestures pan and zoom the picture; trackpad scrolling is also available through the virtual wheel. The normalized view
  focus survives rotation and keyboard resizing.
- The keyboard offers native text composition, modifier combinations, navigation
  keys, and a full key strip. Desktop / All windows use operating system shortcuts.
- Tapping an editable, focused field on a Mac opens the phone keyboard when the host
  advertises `editableClick`. Detection follows the click's native input acknowledgement
  and returns only a boolean. Older hosts, unsupported controls and the macOS lock screen
  retain the manual keyboard button. Both the system keyboard and the drawn computer
  keyboard can be dragged down; the desktop fills the revealed area during dismissal.
  The additive protocol and self-hosted relay compatibility are recorded in
  [editable-click compatibility](dev-rules/protocol-compatibility/remote-desktop-editable-click.md).
- Switching displays creates a new lease and retains the control/view-only choice.
  Backgrounding normally releases the lease; explicit system picture in picture
  retains viewing only. Returning to the foreground automatically reconnects. Network failures and viewer process loss also recover automatically,
  with the last picture retained, a prominent connecting indicator and capped backoff on the existing heartbeat timer.
  Portrait always has an icon-only Back button (a native SwiftUI glass button on
  iOS 26+), which cancels recovery immediately. Landscape hides Back; Controls
  still offers Disconnect. Explicit host
  disconnect, revoked access and missing permissions stop automatic recovery.
  Recovery only opens the selected peer and replaces this desktop lease; it never
  restarts the shared relay or other peers' connections.

## Transport and compatibility

`device-link:remote-desktop:v1` is an additive business invoke channel inside the
existing authenticated same-account protocol. The server protocol is unchanged.
The optional `automaticReconnect` capability and `start.resume` flag let
the host reject automatic recovery after an explicit local disconnect, including
when the phone was offline. Older phones still use ordinary starts; newer phones
retain manual connection when an older host cannot enforce this recovery boundary.
Computers without this channel reject it and the phone asks for an upgrade. Screen
data and signaling are never added to the generic broadcast allowlist.

WebRTC carries a video track and an ordered input DataChannel. Capture runs in
a dedicated sandboxed renderer with a narrow preload and exact Main-side host
identity checks. The main application renderer does not receive capture frames
or the capture bridge. Main destroys the capture host when its authority ends.
The phone runs a dedicated trusted inline WebView document; the untrusted HTML
preview's restrictions are unchanged. The mobile presentation module requests scene rotation and a playback audio session
for system picture in picture. This requires a new native mobile build. Voice
recording and ordinary audio retain their foreground-only runtime policy. Direct
connections use independent Cloudflare and Google STUN endpoints; there is no
bundled TURN service. Neither public endpoint guarantees reachability in mainland
China or across every carrier.

When WebRTC is unavailable or cannot connect, the phone uses an explicitly
labeled compatibility mode: JPEG at at most 1280 pixels per dimension, at most
180 KB before base64, one frame in flight, and no more than four capture requests
per second. Images are transient and pass through the authenticated TLS relay.
This mode trades frame rate and clarity for reachability. It is suitable for
ordinary desktop work, not game streaming. Clients also support authenticated,
short-lived TURN configuration as described in
[connectivity](dev-rules/remote-desktop-connectivity.md); actual relay availability
depends on the service deployment.

### Incremental ICE and media recovery

New desktops advertise optional `trickleIce`. When both endpoints support it,
the phone sends its offer without waiting for candidate gathering, and the
desktop answers after capture is ready. Candidates discovered later travel via
the existing authenticated `device-link:remote-desktop:v1` invoke channel's
`ice` operation. No new server message kind, listening port or credential store
is introduced. Older endpoints retain the full-SDP path, with a five-second
gathering deadline.

Three identifiers have different lifetimes:

- The peer-bound lease owns viewing/control. Media recovery never obtains a new
  lease, takes over another viewer or renews authorization on its own.
- `attemptId` owns one offer/answer and its peer connection. Replacing an attempt
  invalidates asynchronous capture, answers and candidate responses from its
  predecessor. The host rechecks the lease after asynchronous work.
- A viewer-local `exchangeId` owns one candidate request/reply. A late response
  cannot acknowledge candidates from a later request. The host's `after`/`next`
  cursor reads a retained candidate buffer, so retrying a lost reply is safe.

Candidate batches contain at most 16 entries, with at most 128 candidates per
attempt and 2,048 characters per candidate. Fields and cursors are validated on
both sides. Duplicate candidates are applied once. A timed-out exchange does
not tear down healthy video; polling is bounded to 30 seconds. SDP, candidate
addresses, credentials and desktop content are not added to logs.

The iOS viewer offers with `max-bundle`, so video, audio and the input channel
gather candidates on one transport. The default balanced policy gathers a full
set per media type: a phone with Wi-Fi, cellular and several IPv6 addresses
produced 108 host candidates for one attempt, close to the 128 limit that ends
the attempt without a retry. With max-bundle the same networks yield about a
third of that. Desktop answerers already accept the offered BUNDLE group, so
older Desktops need no change; the setting is native and ships with a new app
build.

| Phase                      | Bound                                                   |
| -------------------------- | ------------------------------------------------------- |
| Desktop source enumeration | 2 seconds with native capture, 5 seconds otherwise      |
| Desktop offer command      | 18 seconds                                              |
| Remote-desktop invoke      | 30 seconds; other invoke channels are unchanged         |
| Viewer waiting for answer  | 25 seconds                                              |
| ICE checks after answer    | 15 seconds                                              |
| Temporary media disconnect | 5-second grace period                                   |
| Automatic media retries    | 1, 3 and 8 seconds; restored after 30 seconds connected |

On a transient disconnect the viewer keeps the picture, releases held input and
shows the existing reconnecting badge. Input uses the existing authorized invoke
path while the data channel is disconnected. Recovery changes only this remote
desktop's media connection; shared device-link sessions and other peers are never
reset. Exhausted retries leave the existing JPEG compatibility transport
available. Explicit stop, lease replacement and leaving the page cancel timers
and invalidate late work. Permission/capture errors that require user action do
not repeatedly start media attempts.

For mainland-China deployment, restrictive NAT and UDP-blocked networks still
need authenticated regional TURN with short-lived credentials and UDP plus
TCP/TLS fallback, tested across carriers. Clients fetch deployed TURN configuration
through the authenticated ICE endpoint; this does not itself provision relay
infrastructure. Native ICE retains available
LAN, IPv6 and overlay-network candidates; being on Tailscale does not itself
prove that the media path is direct.

Deterministic tests exercise candidate replay, stale generations, bounded retry,
lease takeover isolation and old-version signaling. The loopback smoke harness
uses real Chromium WebRTC and synthetic video, delays candidate delivery, loses
an exchange response, verifies input and recovers after closing the host peer:

```sh
node --import tsx apps/mobile/scripts/remote-desktop-network-smoke.mjs [chromium-executable]
```

This harness does not validate WKWebView, Android WebView, carrier NAT, regional
STUN availability, TURN relay performance or Windows native capture. Those need
device/network verification before claiming a measured connection-success gain.

## Input failure releases control (2026-09-11)

Control is a lease-scoped capability, not the session itself. When the host can
no longer inject input — the native helper died, it reported a failed injection,
or its write path failed — it stops the old input helper and immediately attempts
one repair on the same lease. Successful repair preserves privacy masks, host
mute and clipboard settings as well as capture, video and the last picture.
Failure falls back to the existing control-release cleanup. It does not call
`stop()` on the host. A desktop viewer may still end its own lease when it sees
the lost control; the mobile viewer can keep watching.

The host also releases control when its own input path refuses a batch before
injecting anything, so the two sides cannot disagree about who controls: a later
take-control genuinely restarts the helper instead of being skipped as "already
controlling". Repair uses the normal authorization, display and lease checks;
stop, takeover, background presentation and layout changes supersede it. A
replacement helper that fails before new input does not restart itself again;
fresh input or a new viewer control request permits another attempt. The
host-side behavior is covered in
[`controller.test.ts`](../apps/desktop/src/main/remote-desktop/__tests__/controller.test.ts).

The mobile viewer follows the host's control bit instead of rebuilding the session. A
rejected input batch, a failed control request or a heartbeat that reports
`controlling: false` all stop local input while media and lease identity stay
untouched. For control-capable hosts in a visible foreground viewer, input
rejection and return from PiP immediately request control through the host's
normal permission checks. If
control or settings are still settling, their completion continues the pending
restore without waiting for a timer. The existing 3-second heartbeat is only a
fallback after a failed or uncertain attempt; a temporary host refusal does not
change the intent to control. Actual PiP, pending presentation,
background/inactive state, route blur, offline signaling and in-flight control
or settings changes defer recovery. The local **View only** choice still blocks
input after host control returns. Hosts without input capability instead send
`presentation enabled:false` on return from PiP, restoring foreground video and
signaling policy without requesting control. A new PiP entry waits for that
reply before authorizing background viewing again. A dropped
stalled batch (WebView overflow) also asks the host to drop control: posting
`control:false` to the WebView clears its queued release without flushing it, so
only an explicit host `control enabled:false` (which stops the input helper and
injects a native release) can let go of a held key or button. Its confirmation
immediately requests fresh control, dropping the stale queue. If that host
request times out, the viewer keeps the intended control bit and the next
heartbeat retries the release (or restores local control after a lost
take-control reply) instead of ignoring a host-`true` while the phone stays
view-only. A heartbeat that still reports view-only while `startInput()` is
settling does not consume that pending take-control: only a later beat, after
the transition, may reconcile. An unconfirmed overflow release stays
authoritative until the host is view-only: taking control finishes that
release (`stopInput`) before asking to enable, so the helper restarts. Errors whose outcome is unknown — a lost reply (`INVOKE_TIMEOUT`) or
a control request that collides with one still settling — do not rebuild the
session: a batch that may have been injected must not be answered with a
release that discards its key-up, and the heartbeat still owns liveness. Errors
that do mean the lease is gone (`DESKTOP_LEASE_EXPIRED`, `DESKTOP_STOPPED`,
revocation, an unsupported channel) still follow the existing session failure
policy; an explicit stop or permission refusal never triggers automatic control
reacquisition. Recovery never replays old clicks or keys, replaces the lease or
resets shared device-link connections. Fullscreen restore, transient refusal,
overflow release ordering and late replies are covered through the real mobile
screen in
[`screen.test.tsx`](../apps/mobile/src/remote-desktop/__tests__/screen.test.tsx).

Desktop viewers require control. They request it on every connection and do not
offer a view-only action. If the host refuses control, revokes it later, rejects
an input batch, or the viewer input queue overflows, the desktop viewer stops its
lease and media, retains the last picture, and shows an error with a reconnect
action. Reconnecting requests control again before the desktop becomes usable.
An input request whose outcome is unknown (`INVOKE_TIMEOUT`) waits for the
heartbeat instead of immediately discarding the lease.

This matters most on Windows, where the SendInput helper reports a failed
injection as a helper failure whereas the macOS helper posts events without a
result path. On Windows the helper now costs control only; whether a specific
machine can inject at all (elevated foreground window, secure desktop, a session
worker outside the interactive window station) is a separate, still unverified
question, and the helper's `error` line does not yet carry a reason. On the
desktop viewer, losing that control also ends the current viewer lease.

Deterministic tests cover the controller release (lease, media and single-viewer
arbitration retained; later input refused as view-only; control can be taken
again), the host failure classification (release, unknown outcome, rebuild),
the mobile viewer's view-only recovery, and the desktop viewer's stop and
reconnect behavior after control or input failure.

## Authority and lifetime

On macOS, enabling remote desktop automatically checks screen recording in the
capturing Cindy process and both accessibility and event-posting access in the actual input helper. It opens
an in-app guide if either permission is missing or unconfirmed. The guide reuses
Computer Use's interactive permission rows and fixed System Settings targets;
it never treats CuaDriver's permissions as remote desktop permissions. The
settings page and guide recheck automatically, including when focus returns.
On an explicit grant, the guide opens the corresponding settings pane if the
native request still needs approval. A second local action can open the pane in
a separate Settings window when a sheet blocks the existing one. Finder can reveal the running copy of Cindy
when more than one is installed. On macOS 27.3 the system can ask which apps
Cindy may control. The local bundle path stays on the host. See the
[Mac permission guide](dev-rules/macos-system-permissions.md).
Closing the guide cancels any pending follow-up that would open System Settings.

The phone shows separate permission states and can request this Cindy guide on
the computer. This is a documented, narrow exception to the no-UI invoke rule:
only the remote-desktop business handler accepts `permissions/check|guide`,
after both local opt-ins and controller revocation checks. It accepts no URL,
never changes the opt-ins, and never opens OS settings or grants OS permission
from a remote request. Those actions require a button in the trusted local UI.
The added capabilities field is optional for older desktops; without it the
phone retains the text guidance and reconnect action. Permission recovery stays
within remote desktop and never restarts shared device-link connections.

Desktop authorization is a separate local default-off preference. The lease is
bound to the relay-verified source peer and a random lease ID, and renewed every
three seconds with a twelve-second expiry. Every input and completed capture is
checked against current authorization. Local stop, revocation, relay loss, peer
offline, display changes, and capture-host loss stop the lease. Stale operations
cannot resurrect a stopped lease. Input sequence numbers prevent replay.

### Controlled-desktop notice (2026-11-26)

While a viewer is connected, the controlled computer shows "Desktop is being
remotely controlled/viewed" with Disconnect only as the on-screen overlay
(`controlledOverlay.ts`), never inside Cindy's main window: the main window is
part of what the viewer receives, and the notice is for the person at the
computer (product decision 2026-11-26). The overlay is shown only where capture
keeps it, and its disconnect confirmation, out of the viewer's picture:

- macOS 14+ (explicit capture filter) and Windows 10 2004+ (content protection).
- X11, while the offer's video is the native root capture
  (`readLinuxX11LocalOnlySupport`): the helper receives the overlay's window IDs
  (`exclude:`) and rebuilds their area from the desktop background and every
  other viewable top-level window, bottom to top, so a window above the notice
  stays and the notice and its window-manager frame are gone. Reading obscured
  windows uses an automatic Composite redirect of the root's children for the
  helper's lifetime; a compositing manager's own redirect is unaffected. The
  area is the bounding box of the window's position before and after the
  capture and in the two previous frames, covering a compositor still showing
  a dragged notice at its old place. Anything unreadable stays black, never the
  notice. A helper built without `xcomposite`, a server without Composite, an
  older viewer (Chromium capture), ambiguous/unresolvable mixed monitor scaling
  (when RandR is unavailable or cannot uniquely match the monitor by physical
  size, connector name and primary flag) or a relay screenshot fallback keeps
  the overlay off; the screenshot fallback removes a visible overlay and skips
  that frame first.
- Elsewhere there is no Cindy notice: GNOME and portal desktops show the
  system's own screen-sharing/remote-control indicators; Hyprland, older macOS
  and Windows, privacy masks, plugin screens and an overlay that failed to open
  show none.

Verification: `linux-capture/x11-local-test.py <capture>` (private Xvfb; add
`--wm` to run under xfwm4's compositor). Checked on Ubuntu 24.04 in a container,
both modes pass. Electron's real overlay window on an X11 desktop, dragging it
while connected, and a phone/Mac viewer remain for manual validation.

### Local UI authority versus compromised application code

Local control switches, controller restoration and revocation require a
registered Cindy application top-level frame. Account capability alone does not
authorize these IPC calls. None of the local remote-desktop or control-grant
channels is available through the remote invoke allowlist. This source check
does not add another confirmation to ordinary settings changes.

These checks authenticate the calling surface, not the person behind each
JavaScript call. They cannot distinguish the legitimate application from
arbitrary JavaScript executing in the same main application frame. That frame
also has existing terminal, file-editing and Agent-control bridges. Capture
isolation and a native confirmation on one switch do not isolate those other
capabilities or protect same-user settings against arbitrary local execution.
The compromised-main-renderer opt-in path remains a security review concern;
the source checks must not be presented as resolving it. Addressing that threat
requires a coordinated application capability boundary, rather than treating
one extra dialog as proof of local human consent.

The native helper holds actual down/up state and releases it on EOF/stop, with a
watchdog for an unresponsive parent. Input batches and queues are bounded; a
backpressure failure stops control rather than silently dropping key-up events.
CUA Agent actions yield to actual remote input, rather than to an open control
connection. Queued native batches, held mouse buttons/keys, and a 300 ms quiet
interval after native completion exclude new Agent actions. An already-dispatched
Agent primitive finishes before remote input is delivered; further Agent text
chunks yield. Agent actions are never automatically replayed. After remote input,
the Agent must successfully observe the target window again with input idle at
both the start and end of the read and no input revision change during the read
before acting on it, including the first action of a new or cleaned-up driver
session. Actions without a window ID accept an observation of the same process;
an explicit window ID still requires that exact window. Automatic recovery reads
are text-only evidence, do not capture screenshots, and do not restore input permission. Failed or cancelled explicit
reads revoke prior permission, and older concurrent reads cannot restore it.
Empty connection
heartbeats do not claim input ownership.

Agent inputs in the same Cindy process share FIFO admission with a cancellable
five-second wait (`DESKTOP_INPUT_BUSY` on expiry). A logical text input keeps its
place across chunks; human input still preempts at a chunk boundary. The host
rechecks cancellation, session lifetime and observation freshness after waiting,
before dispatch. Input from another task invalidates prior observations, including
pending reads; captures overlapping any Agent input cannot authorize later actions.
New or recreated task sessions must observe after prior Agent input as well.
Interrupted multi-chunk text reports completed, attempted and remaining character
counts without replaying the prefix. Timeout/cancellation during native input keeps
ownership until driver teardown settles. See
[`inputOwnership.ts`](../apps/desktop/src/main/remote-desktop/inputOwnership.ts)
and the [Computer Use regression tests](../apps/desktop/src/main/mcp-integrations/__tests__/computer.test.ts).

The native macOS/Windows helper acknowledges a batch only after posting all its
events; the Windows service forwards that acknowledgement. Main retains ownership
through native shutdown when stopping held input. The guard coordinates only
remote input and CUA calls in this Cindy process: physical keyboard/mouse input,
other applications, and separate Cindy processes are outside it. Native event
posting is not proof that an application has finished handling those events.

On macOS, a drag without `delivery_mode` uses `background` when the driver
advertises that parameter. A background refusal is returned without an automatic
foreground retry. Explicit `foreground` remains available, but agents must
coordinate desktop use with the person before requesting it. Legacy drivers
without the parameter retain their native behavior. Before each foreground
primitive (including each text chunk), Cindy requires at least three seconds of
system input inactivity, or its existing active away-cover input shield. It does
not subtract Agent input from that clock: a person moving the mouse during or
just after a CUA action is indistinguishable from synthetic input. A failed or
invalid idle probe also refuses foreground delivery with `USER_INPUT_ACTIVE`;
background operations remain available. This can pause consecutive foreground
actions or stop typing after a completed prefix; it never automatically replays
that prefix. Presence detection retains its separate Agent-event heuristic.
This is a dispatch-boundary guard, not native cancellation: an action already
inside CUA may finish, and physical input during that action cannot yet stop it.
Background delivery itself
does not guarantee focus isolation: the driver may temporarily change application
or window focus. Cindy does not currently verify restoration of the original
focused window or text field, and does not force focus back after an action.

## X11 keyboard and mouse control

X11 hosts use the bundled Linux input helper's XTest backend. Video keeps
Electron's screen capture unless the viewer negotiates the local cursor overlay
(see [Linux local cursor overlay](#linux-local-cursor-overlay-x11-and-gnome-2026-11-26)). The native `--x11 --check` probe opens the
current desktop's authenticated X connection and checks XTest without injecting
input. No root service, `xhost` change or remote X listener is installed. A
Wayland session with `DISPLAY` set is still Wayland; XWayland never enables this
backend. Missing display credentials or XTest support does not advertise control.

The existing host opt-ins, peer revocation, expiring control lease, serialized
batch acknowledgements and input ownership apply unchanged. Pointer coordinates
are normalized within the selected monitor, then mapped to X root pixels. Uniform
DPI scaling and negative monitor origins are supported; mixed scaling is rejected
rather than guessed. Changed monitor geometry releases control before further
input. Keys follow the Linux Xorg evdev keycode layout. Mouse buttons and both
wheel axes are supported, with accumulated small wheel deltas.

Text first uses stable keys from the current XKB layout, comparing legacy and
Unicode keysyms by their Unicode value. Shift and the layout's actual
ISO_Level3_Shift selector cover third/fourth levels (not a Ctrl+Alt shortcut
approximation), with paired modifier release and Caps/Num Lock handling.
Ordinary exact symbols across all supported selector states take precedence over
Unicode-equivalent aliases, with keypad aliases considered last; terminal
application-keypad control sequences must not replace available punctuation.
Characters absent from that layout use
an unused, unpressed keycode with a temporary symbol mapping. This requires a
focused application advertising the ordered EWMH `_NET_WM_PING` protocol: its
reply fences each remapped key before the helper reuses or restores the mapping.
An X server roundtrip or fixed delay alone is not a client-consumption fence.
Clients without this protocol still accept text present in their layout. The
host sends a whole-text `text-check` over the existing private helper pipe and
waits for its ACK before sending per-character commands. It uses the same native
planner without posting keys or changing the mapping; unsupported text (including
an otherwise supported prefix) is refused before any character is injected.
This is not a device-link wire change. Preflight is not a transaction against
later focus/layout changes or application failure; a later failure may be partial.
Missing replies time out as an input failure, never a successful text ACK. Window
disappearance, cancellation and timeout also restore the original mapping.

Text does not overwrite the clipboard. X11 commands contain one code point per
native ACK, allowing two two-second client fences within a fresh six-second
execution budget and the parent's ten-second ACK deadline. The framing queue is
bounded at 256 KiB so a valid 4096-code-point paste fits even with per-character
JSON overhead. The existing heartbeat still bounds a stalled parent; a logical
paste can span many ACKs and last longer than six seconds without being cut off.
Application/IME handling remains separate from native event translation. EOF, SIGTERM
and the six-second heartbeat deadline release held keys and buttons. X11 capture,
lock-screen support and other optional features are not broadened by this backend.

Unsupported keyboard/mouse control has a distinct localized error on desktop
and mobile; it no longer suggests toggling permissions or fixing the network.
Wire operations and payloads are unchanged: official and self-hosted relays keep
forwarding the same opaque input requests. Older viewers can use the X11 host
without a new capability field; only the host needs the native backend update.

Explicit native integration (requires `Xvfb`, `setxkbmap`, `xkbcomp` and the built input helper):
`python3 apps/desktop/native/remote-desktop/linux-input/x11-test.py <helper>`.
It creates its own authenticated X server and tests pointer coordinates, mouse
buttons, wheel, delayed Unicode consumption, legacy current-layout text,
unsupported-text rejection, mapping restoration, malformed-batch atomicity,
and key/button release on EOF, SIGTERM and heartbeat loss. It never injects into
the user's desktop. `linux-capture/x11-test.py <capture-helper>` does the same for
cursor-free X11 capture. Host/unit tests separately cover geometry, opt-in, ownership,
and the unsupported-input message. Full Air-to-GX102 UI validation remains a
separate acceptance step after installing a build containing this change.

The same production text entry also has a display-free native regression in
`linux-input/x11-text-test.c`, run by
`node --test --test-name-pattern='X11 text' apps/desktop/native/remote-desktop/linux-input/test.mjs`.
It requires a C compiler and Xlib/XKB headers, but no X server or real waits. Its
in-memory delayed receiver covers mapping lifetime, stale/wrong ping replies,
timeouts, cancellation, destroyed clients, and preservation of layout/lock state.

## Managed X11 desktop (cloud instance)

Clipboard synchronization uses Electron's X11 CLIPBOARD and PRIMARY selections under the usual
lease, limits and version checks, on an unchanged local display only. Paste sends Shift+Insert,
because terminals treat Ctrl+V as literal input. Lock-on-exit is not offered: Xvfb has no locker.

Pointer, keys and committed text go through the authenticated X11/XTest helper
(`linux-input-guard.py`, system `libxdo.so.3`), never through CDP or the clipboard. Text is sent
in chunks of at most 32 code points. Main rechecks lease and display between chunks, and the
helper checks the active window, PID and focus before each character; a focus change stops
delivery without retrying or redirecting it. Modifiers, Caps Lock and any keycode borrowed for
Unicode are restored, and held input is released on stop. Wayland, macOS and Windows do not use
this path.

## Wayland capture lifetime

On Hyprland with the system `/usr/bin/grim` executable, Cindy uses native screencopy
for unattended viewing. Existing remote-control and remote-desktop opt-ins, peer
revocation checks and expiring leases authorize each connection. No portal picker,
restore token, system permission override or persistent image is involved. The
compositor's own capture permission still applies; a refusal produces no frame.
Hyprland outputs have stable `hyprland:<output-name>` IDs and logical geometry.
The legacy whole-desktop ID remains accepted for old viewers. The JPEG backing layer and
WebRTC video share the actual desktop aspect ratio, including 16:10 displays. Each
bounded JPEG pull is serialized, kept in memory and cancelled on disconnect.
The existing canvas/WebRTC and JPEG relay transports consume these frames.
For a selected unrotated output, a persistent Wayland screencopy child reuses its
connection and shared-memory pixel buffer. JPEG encoding uses libjpeg-turbo;
frames stay in memory, capped at a 1920-pixel long edge and 1 MB each, with serial pulls targeting the
negotiated 30/60 fps (not a guaranteed delivered rate). Capture/decode time counts
toward the frame interval instead of adding another full interval afterward.
Unsupported layouts or unavailable helpers use grim for the remainder of the
lease. Disconnect kills the child; EOF, a three-second capture/write deadline,
and a ten-second idle watchdog bound orphaned processes. No new peer protocol or
permission grant is introduced. This requires a running user desktop session; capture while locked, after logout or
before login is not promised. PipeWire audio support is described below.

Hyprland control is advertised only when the bundled input helper can find the
Wayland virtual-pointer and virtual-keyboard protocols. Taking control creates
user-session virtual devices; no root service, uinput permission change or shell
command injection is involved. Selected-output mouse coordinates are mapped into
the full logical layout, including negative origins and mixed scales. Layout
changes release input before its coordinate mapping can become stale.
The existing native-helper handshake, serialized acknowledgements,
input ownership and disconnect teardown apply. EOF releases held buttons/keys;
a six-second watchdog releases input if its parent stops responding (with a
one-second hard shutdown bound if the compositor is also stalled).
Text uses a temporary virtual keyboard and in-memory Unicode keymap, never the
clipboard or process arguments. Text is paced and sent in acknowledged chunks
of at most 256 code points so long pastes stay within the helper deadline. Physical key events use a US virtual keyboard layout. English and
Chinese text are validated; supplementary-plane symbols (including emoji) can
be truncated by Chromium’s Wayland text handling even with a correct keysym. Other Wayland
compositors keep their existing view-only portal path.

Linux native builds require `cc`, `pkg-config`, `wayland-scanner`, and development
headers for `wayland-client`, `xkbcommon`, `json-c`, `x11`, `xtst`, `libturbojpeg`, and `libpng`; packaged builds include
the helpers and require the corresponding shared libraries. In development it is
compiled into the existing userData native cache. Missing support keeps viewing
available and does not advertise control. Native parser checks (no compositor or
input injection): `node --test apps/desktop/native/remote-desktop/linux-input/test.mjs`.
Capture buffer/stride/scaling checks use synthetic pixels with ASan/UBSan:
`node --test apps/desktop/native/remote-desktop/linux-capture/test.mjs`.

On this 2560×1600 Hyprland machine, the final persistent helper averaged 36.9 ms
per frame (including scaling/JPEG), compared with 317.2 ms for per-frame grim.
A local Chromium/WebRTC loop decoded 60 frames in five seconds, retained the
16:10 aspect ratio, and used the persistent helper throughout. That loop includes
the test driver's bridge and automatic WebRTC resolution adaptation; it is not a
phone/network latency benchmark or a guarantee of 30/60 fps. Desktop types,
related unit tests and native memory/bounds checks pass. Phone-side smoothness
and packaged Linux startup still require validation.

GNOME Shell sessions use Mutter's own APIs instead of the portal once their probe
succeeds (see [Linux local cursor overlay](#linux-local-cursor-overlay-x11-and-gnome-2026-11-26)).
Other Linux Wayland environments expose
one portal-selected surface. Electron's PipeWire source is not a physical monitor
enumeration and may have an empty `display_id`; see the
[Electron Linux caveat](https://www.electronjs.org/docs/latest/api/desktop-capturer#linux)
and [source contract](https://www.electronjs.org/docs/latest/api/structures/desktop-capturer-source).
The host advertises one view-only display slot. Its initial 1280×720 geometry is a
viewport placeholder; video/JPEG dimensions describe the selected surface. The
existing viewer fallback supplies its localized display name.

That path needs Electron itself on Wayland. Electron picks Ozone Wayland only when
`XDG_SESSION_TYPE=wayland`, and `--ozone-platform` overrides that choice. Started
from a shell without that variable inside a Wayland compositor, Cindy runs on XWayland.
Capture then reads XWayland's root window, which holds no desktop pixels: viewers
see a black screen with only the pointer and no portal request is made (#9712).
Hyprland's native capture does not depend on Electron's backend. Otherwise, on the
first video offer of each run, the host logs one `remote-desktop:display-backend`
warning listing the Wayland signals it saw (`XDG_SESSION_TYPE=wayland`,
`WAYLAND_DISPLAY` set, a `wayland-N` socket in the runtime directory). That exact
scope is in the log-upload allowlist. The UI does not show this state, and the
supported compositors are unchanged.

A lease creates one isolated capture window and starts one system picker. Local
consent may take up to two minutes, independently of each bounded video RPC.
Offers first check the existing frame operation for a ready surface; while it is
empty, `DESKTOP_CAPTURE_PENDING` keeps the browser viewer's existing retry timer
active without consuming network retry attempts. Native iOS receivers use their
existing finite retry configuration with fifteen eight-second consent slots before
the normal network retry slots; this does not require changing the native binary.
Mobile allows an additional two minutes only for the `wayland-portal` display.
A video attempt timing out stops
only its peer; it does not reopen the picker.
Subsequent offers clone the same authorized stream, and the existing JPEG frame
operation snapshots that stream, without enumerating sources again. Frames while
permission is pending or the video track is muted are empty. Denial stays terminal
for that lease; polling does not ask again. There is no persistent capture token or
new unattended access grant.

Explicit stop, lease expiry, host disable/revocation, capture-process failure and
system sharing termination dispose the capture owner. Every late portal callback
rechecks both the owner generation and lease. Since Electron does not expose
cancellation for an in-flight `getSources`, picker exclusivity is scoped to the
capture generation. A retired picker neither blocks the new owner nor authorizes
it, and its completion cannot clear the replacement owner's selection state.

The existing capabilities, lease, offer, ICE and frame protocol remains intact.
Older viewers treat pending consent as a video failure and retain their original
bounded retries; the extended consent window requires the updated viewer.
On the portal fallback, Linux input/audio support is
unchanged. X11, macOS and Windows retain their capture paths. No relay reconnect,
server change, mobile native dependency or runtime fingerprint change is needed.

Regression coverage includes delayed consent, one-shot selection, video timeout
with JPEG fallback, revocation before selection, stale replies, ended/muted tracks,
clone ownership and bounded JPEG size. Real compositor/phone validation still needs
the running build: select a screen locally, check video and JPEG fallback, retry
video without another picker, then stop sharing and verify capture terminates.

## Platform and verification limits

macOS uses a signed Swift helper; Windows uses a Rust helper with Win32 SendInput.
Forge builds and packages them through the existing tools signing paths. Linux
Hyprland uses the Wayland virtual input helper described above; X11 uses its XTest backend; GNOME
Wayland uses Mutter's RemoteDesktop API. Other Linux
paths remain view-only. No helper bypasses OS security boundaries:
Windows secure desktop/UAC and elevated applications can reject input, and
macOS lock/login screens and protected surfaces are not guaranteed controllable.
System audio and explicit clipboard transfers are supported when advertised by the host. Virtual displays and remote power-on are not included. The phone keyboard sends committed text directly; the computer keyboard supplies modifiers and special keys.

The Windows input helper reports a failed call on the single output line its host
already treats as "input failed": `error send_input <status>` when Win32 rejects
an injection, and `error input_desktop <status>` when the desktop binding fails,
with the Win32 status of the failing call. The line carries no coordinates and no
typed text, and both consumers (Main's output watch and the SYSTEM service
worker's failure watch) still classify it by the same rules as before.

Unit tests cover peer/lease isolation, expiry, revocation during asynchronous
capture, start/stop races, input replay, human/Agent exclusion, portrait/landscape
geometry, keyboard resize, inline viewer parsing, two-finger gestures, and reconnect.
The related desktop, mobile, and device-link test suites pass. A disposable
Chromium receiver verified live WebRTC video, ordered input, portrait/landscape
resizing, and capture cleanup. The macOS helper was exercised against an isolated
development window with Chinese/Emoji text, Command+A, and release on exit; the
Windows helper passes a Windows-target compilation check.

These checks do not replace end-to-end validation on an actual phone. First-run
OS permission flows, real-device WebView RTC behavior, Windows input, packaged
signing, light/dark phone rendering, and different network topologies still need
device validation before release.

## Display controls (2026-09-07)

Operations provides Rotate, Sound, View only and system Picture in picture, with
Display settings in a separate panel. Video settings are optional additions to
`offer`: 30/60 fps, automatic bitrate or 2/8/20 Mbps ceilings, and desktop audio.
These are encoder/capture targets, not guaranteed measured rates or lossless
quality. Compatibility JPEG transport does not apply them; the UI reports that
fallback. Old viewers keep the original 1920-pixel/30-fps capture bounds. New
viewers only send settings when the host advertises `videoSettings`.

System audio defaults on with the viewer preference saved locally, supported on Windows and macOS 14.2+, and selected by a
single-use display capture grant tied to the current offer, lease and trusted
main renderer. No microphone is captured. macOS packaging declares
NSAudioCaptureUsageDescription; development launchers must also have the OS
permission. Hyprland hosts with `pw-record` capture the default PipeWire output
monitor as 48 kHz stereo float PCM. The trusted capture renderer schedules at most
150 ms into an AudioContext destination and adds its track to the existing WebRTC
stream; it never connects to local speakers. Main retains at most 100 ms of PCM,
checks the exact capture window and opted-in video lease on every read, and stops
the child on disconnect, capture failure, a stalled producer or absent consumer.
Native audio launch/read failures clean up only audio resources: the video answer,
connected video/control channel and lease remain valid. A later offer starts a new
audio capture; callbacks from a retired capture cannot affect its replacement.
Lock transitions stop the producer and clear the renderer audio track. A confirmed
unlock of the still-current lease restarts the producer and replaces the existing
WebRTC audio sender's track without renegotiating the video connection. A repeated
lock or ended lease invalidates pending recovery; a failed audio recovery leaves
video and control available. Locked or unknown compositor state denies audio reads.
This does not add audio to the compatibility JPEG transport.

Linux host mute uses PipeWire `softMute` on the playback branch, retaining the
monitor signal for the phone. While the generic remote-session `hostMute` lease is
active, it follows default-output changes and tracks every exact output object
(id plus serial), so newly selected outputs are muted too. On release it restores
each saved `softMute` value; an unplugged output is discarded and cannot cause
restoration to modify a reused node ID. Transient PipeWire failures use bounded
backoff retries while the snapshots remain owned by the lease. Requires `pactl`,
`pw-dump` and `pw-cli`. A null-output integration test verifies that playback mute
leaves the captured tone nonzero; Chromium/WebRTC tests verify remote decoding.

`displayModes` and `resolution` operate on the lease's display. macOS uses
CoreGraphics mode enumeration and applies only an available mode ID for the
current login session. The operation requires control and rechecks lease and
authorization after native preparation. It changes the actual computer display,
not just the encoded image. Geometry changes release capture/input; only this
remote desktop reconnects with fresh dimensions. The shared relay and other
peer links remain untouched. Hyprland enumerates the selected output's native
modes and accepts only an ID from that enumeration. Both legacy and Lua config
interfaces are supported; no configuration files are written. Windows display
mode changes remain unavailable.

Hyprland phone-fit uses a uniquely named headless display and temporarily mirrors
it to the original output. A Python standard-library helper owns the mirror and
workspace moves. EOF, missed heartbeats and termination restore the source and
its numbered and named workspaces through the same migration path. Special
workspaces and workspaces on other outputs are excluded. The legacy dispatcher
cannot represent workspace names containing whitespace and rejects those names;
the Lua interface supports them. Cleanup will
remove only its own output; restoration retries keep the in-memory snapshot alive
through temporary compositor errors. A missing source is treated as unplugged.
The helper requires a running user compositor, Python 3 and the native Hyprland
capture prerequisites (including `grim`). Capability advertisement and creation
share this check: portal capture cannot target its Hyprland-only display IDs.
It does not provide
pre-login access or a physical privacy screen. Explicit mirror/special-workspace
configurations are rejected rather than being silently replaced. Live scratch
output tests cover resize, EOF, heartbeat timeout and SIGTERM cleanup.

Linux clipboard transfer uses the existing bounded portable-format path and an
opaque content generation. Native reads and writes refuse a locked or unknown
compositor session; logind's advisory `LockedHint` does not prove it is unlocked.
Clipboard reads recheck after each subprocess result. Window lists and actions
use the same compositor probe, including after asynchronous dispatch preparation
and before returning titles. These checks also apply to Quickshell, independently
of whether its locker supports automatic password unlock.
Hyprland reads use bounded `wl-paste` calls, so an unfocused Cindy window can
read the actual system clipboard. A bundled data-control writer offers text,
HTML, RTF and PNG together, without subprocess arguments or temporary files
containing clipboard data. It owns only the explicitly copied value until
replacement or app exit; it does not observe later clipboard changes. Native
parser checks run with ASan/UBSan via
`node --test apps/desktop/native/remote-desktop/linux-clipboard/test.mjs`.
Live tests verify simultaneous text/HTML/RTF offers and native text/HTML reads.
`loginctl lock-session` implements lock-on-exit; success requires `LockedHint=yes`,
not merely successful delivery of the lock request. An installed session locker
is required. Real phone clipboard, lock and sound playback still need end-to-end
validation with the running development build.

Foreground mobile viewers release their lease immediately when signaling goes
offline or heartbeat reports `DEVICE_OFFLINE`, matching the host's teardown.
Returning online starts a fresh lease instead of retaining a dead RTC peer.
Authorized background presentations retain their existing signaling-loss policy;
heartbeat timeouts alone do not prove lease revocation. Recovery is scoped to
this viewer; it never resets a shared relay or another peer's pending requests.

Hyprland cursor overlay uses `ext-image-copy-capture-v1` on the video helper's
Wayland connection. Bounded PNG cursor images and hotspots reuse the existing
cursor protocol. Hyprland 0.56 can return a transparent compositor-owned cursor;
in that case capture includes the OS pointer in the video and clears independent
cursor metadata. This preserves the actual pointer without a duplicate overlay.
Linux physical privacy uses the version-bound compositor integration below.
Persistent capture handles all eight Wayland output
rotations/reflections, including inverted and padded buffers, after bounded
scaling. Transformed outputs embed the compositor cursor into video; they do not
advertise a separately transformed cursor image. Layout changes during a frame
discard that frame and require fresh geometry. Synthetic native tests cover all
eight transforms with both buffer row directions under ASan/UBSan.

### macOS / Linux host parity audit (2026-09-18)

The comparison is against Cindy's implemented macOS host, not generic OS features.
Linux entries below refer to the Hyprland adapter; the generic portal fallback
remains view-only. An advertised capability and passing unit tests are not evidence
of physical phone end-to-end parity.

| Capability                           | macOS implementation                                                                  | Hyprland implementation / remaining gap                                                                                                                                                       |
| ------------------------------------ | ------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Video and reconnect                  | Native capture, WebRTC, JPEG fallback                                                 | Persistent Wayland capture, same viewer/transport/reconnect lifecycle; encoder and performance differ                                                                                         |
| Sound                                | ScreenCaptureKit system output                                                        | PipeWire output monitor; no microphone                                                                                                                                                        |
| Keyboard, pointer, committed text    | Native input helper                                                                   | Wayland virtual keyboard/pointer; same bounded input protocol                                                                                                                                 |
| Cursor shape                         | Native cursor metadata                                                                | Separate cursor image/hotspot and cursor-free video on the supported Hyprland native path; unsupported layouts/backends retain the embedded pointer                                           |
| Monitor selection                    | OS display enumeration                                                                | Compositor output enumeration                                                                                                                                                                 |
| Frame rate and quality               | Shared 30/60 fps and bitrate options                                                  | Same options and adaptive WebRTC path; targets are not a measured fps guarantee                                                                                                               |
| Resolution and phone fit             | CoreGraphics modes, temporary virtual display                                         | Native modes, temporary headless output/mirror, restore-on-exit helper                                                                                                                        |
| Text, rich clipboard, image and sync | Native portable clipboard                                                             | Data-control clipboard, same limits and consent/lease checks                                                                                                                                  |
| Local speaker mute                   | System output mute and restore                                                        | PipeWire playback soft mute preserving the remote monitor signal                                                                                                                              |
| Lock on disconnect                   | Verified native lock shortcut                                                         | Omarchy shell lock IPC plus compositor `secure` acknowledgement; other desktops use logind request plus `LockedHint`; requires a running locker                                               |
| Automatic unlock                     | Native credential channel and system integration                                      | Hyprlock only; current Omarchy Quickshell remains unsupported, as documented in `remote-desktop-credentials.md`                                                                               |
| Physical privacy screen              | Excluded masks on every display, physical-input interception, local exit confirmation | Hyprland 0.56.2 native output masking after the capture copy, physical/virtual input separation, local confirmation and owner watchdog                                                        |
| Desktop navigation                   | Mission Control / system shortcuts                                                    | Capability-gated left/right workspace buttons on the captured monitor and an Omarchy menu button when installed; legacy viewers retain the window picker and temporary empty-workspace toggle |
| PiP, rotation, gestures              | Mobile viewer functionality                                                           | Same viewer functionality, subject to phone/runtime support                                                                                                                                   |

The Omarchy toolbar uses desktop-and-arrow icons and the official Omarchy mark
(https://omarchy.org/brand/omarchy-logo.svg), tinted with the toolbar foreground
in both themes. Left/right navigation includes empty workspaces on the captured
monitor (`r-1` / `r+1`); the menu button uses Omarchy's own `menu toggle`, so a
second press closes it even when the menu was opened locally.

Linux's window picker supplies selection/switching, not macOS Mission Control's
thumbnail animation. Its temporary empty-workspace restore retains the snapshot
when disconnect happens while locked and retries on unlock. This applies to
Hyprland window actions independently of the optional Omarchy menu.
Quickshell auto-unlock remains unavailable under the
existing-system-interface constraint. These differences and the unverified
physical phone scenarios must not be described as complete macOS parity.

The mobile toolbar uses `workspaceNavigation` to replace its first two actions
with left/right desktops (`r-1` / `r+1`, including empty workspaces on the selected
monitor). `omarchyMenu` adds a fifth action, invoking the fixed local
`omarchy menu toggle` entry point. Keyboard and Controls remain available.
Both native iOS and shared mobile chrome size the toolbar for its action count;
the landscape popover stays anchored to Controls. Old hosts keep their original
toolbar, and all new host actions require an active controlling lease.

### Hyprland native privacy integration

`native/remote-desktop/hyprland-privacy` builds only against Hyprland 0.56.2.
Runtime checks the compositor commit and the complete plugin ABI hash before
installing hooks; unknown versions fail closed. Build dependencies are a C++26
compiler, `pkg-config`, matching Hyprland headers and `json-c`. Forge includes the
adapter when matching headers are present. Other builds do not advertise it.
Source-mode builds use the existing per-user native-helper cache. Merely reading
capabilities does not compile/load a plugin or change compositor configuration.

The same version-bound integration repairs Hyprland 0.56.2 cursor export for
compositor-owned cursors. A cursor-only framebuffer read uses the bounded SHM
cursor image after the original permission/source-overlap decision; ordinary
screen reads and denied cursor reads retain the compositor path. The cursor
buffer's stride-returning API is handled separately from client SHM allocation
lengths. Hotspot events are sent before the matching frame is ready, including
shape changes that complete a pending frame before the next monitor commit.
This feeds the existing Mac/mobile cursor overlay protocol, without a new wire
format or mobile native module. Nested-compositor checks cover arrow/text/arrow
image and hotspot changes, cursor permission denial, and privacy plus capture.
Physical phone end-to-end remains a manual validation target.

Software cursors are deferred until after the capture/mirror copy, then drawn
on the local output before its final presentation/privacy mask. Mirrored local
outputs restore the cursor with the desktop's aspect-fit geometry. Explicit
cursor-inclusive screencopy requests still draw a cursor; cursor-free requests
no longer inherit the software cursor from the mirror texture. Hyprland 0.56.2
reports cursor positions in logical coordinates, so the capture helper applies
the selected output scale before normalizing against physical video dimensions.
This prevents host position updates from pulling the phone pointer backwards
after a touchpad gesture on fractional-scale displays.

`linux-capture/test.mjs` covers coordinate normalization and clamping under
ASan/UBSan. The opt-in `linux-capture/cursor.integration.py <plugin.so> <capture>`
starts disposable nested compositors and compares cursor-region pixels at 100%
and 160% scale, for both separated and legacy embedded cursor modes. It never
loads the test plugin into the user's compositor. Additional nested checks
verified the local cursor remains visible, including the phone-fit mirror, and
privacy still shows Cindy locally while preserving the remote desktop image.

The first authorized connection prepares the optional compositor plugin through
`hyprctl` before allocating a lease or temporary output. Hyprland reloads its
configuration when plugins are loaded/unloaded, so preparation waits for that
reload and never runs under an active capture. Privacy toggles only use an
already-prepared matching plugin. No configuration files or system lock behavior
are changed. Mask drawing runs inside the normal final-copy pass, after saving
the unmasked capture/mirror image and before copying to the physical output.
It must not draw after `CHyprOpenGLImpl::end()` has invalidated framebuffer state:
that produced all-black continuous captures on the physical DRM output despite
passing nested-compositor tests. While privacy is active, each rendered output
is fully damaged before rendering so a previous mask cannot enter the next
capture through partial redraw. Text textures explicitly declare their sRGB
color space. No extra frame is scheduled by this redraw rule;
direct scanout is inhibited while owned. All enabled physical outputs, including
mirrors used by phone-fit mode, are covered; headless capture outputs stay unmasked.
The Linux mask embeds the same Cindy illustration and light/dark wordmarks as
`privacyScreenHtml` at build time, with horizontal/vertical layouts. Artwork is
part of the native cache identity; the compositor does not read image paths or
fetch resources. Both themes were visually checked in an isolated compositor,
with continuous remote capture remaining unmasked.
The host waits for first rendered
masks before acknowledging the toggle. Physical input is consumed before normal
bindings/application delivery; injected input can operate the desktop, but is
fenced during local exit confirmation. The initiating press/repeat/release cannot
answer the confirmation. Remote input drains before that confirmation opens.

The six-second compositor watchdog restores local access if the owning app dies
or stops renewing. Lease end, revocation and normal disable stop the mask. A late
start reply retires only its own token. Plugin updates can retire an idle build
atomically; an active owner's plugin is never unloaded. Local IPC uses the
existing same-user compositor trust boundary and never carries passwords.

Validated in an isolated nested Hyprland session: remote capture retained test
content while local output displayed privacy/confirmation; physical input opened
the confirmation, virtual Enter could not answer it, and local cancel/disconnect
worked in both Light and Dark. Watchdog expiry and idle-only retirement passed.
Native input-state tests run under ASan/UBSan. The September 18 black-frame
regression was reproduced on the actual 2560×1600 eDP-2 DRM output at scale 1.6:
old code yielded zero mean and zero standard deviation throughout privacy;
the corrected final-copy path preserved nonblack continuous capture frames.
Real phone end-to-end, touchscreen and other GPU combinations remain manual
validation targets.

The additive `windowActions` capability gates `windowAction` list/activate/desktop
requests. They require the controlling lease; only currently enumerated window
IDs reach fixed dispatchers. Lua and legacy Hyprland dispatcher syntax are probed
without changing settings. Replies after revocation are discarded. Desktop
restoration waits for in-flight actions and does not undo independent local
workspace navigation. Old viewers/hosts retain their existing shortcuts; the
relay and its authorization rules are unchanged.

System PiP requires the native presentation module and host backgroundViewing
capability. New iOS binaries use AVKit readiness; browser receivers require WebKit
support for the video. Native automatic entry is armed in the foreground after the
first frame, with host authorization completed in parallel during Home entry.
Entering releases control. A capture-renderer challenge/pong heartbeat renews
only a view-only lease after host authorization while the viewer reports actual
system PiP presentation.
While background viewing is active the host caps the live video sender at the
saver tier (2 Mbps, 30 fps, frame rate kept while moving) on the same peer, and
lifts the cap as soon as the viewer returns to fullscreen or regains control; the
viewer's own quality choice is not changed. A peer negotiated during background
viewing starts at the same cap. This is host-local and needs no new capability.
Closing PiP, closing WebRTC, local disconnect, revocation and the ordinary finite
lease timeout all terminate background viewing. This does not grant indefinite
background control or extend the lifetime of unrelated device links.

Validation for these additions: static compilation only; no interaction tests,
network multi-peer tests or Light/Dark visual inspection, per the user's request.
PiP/WebRTC background playback and audio permission behavior need device testing.

## Locked-session capture (2026-09-07)

The installed UU 4.35.0 bundle imports both ScreenCaptureKit and the legacy
CoreGraphics display-stream API. Its launch agent declares LoginWindow and Aqua
session types and it has a separate root daemon. This demonstrates that capture
and session lifecycle are separate concerns; imports do not prove which backend
UU selects while locked.

Cindy now has a macOS native compatibility capture child for a logged-in user.
If Chromium capture fails, times out, ends or mutes, its bounded JPEG frames feed
a canvas video track on the existing WebRTC connection. Lock/unlock notifications
discard cached pixels and release held input. Main validates the exact renderer,
active lease and current generation before returning pixels. Stop, expiry and
revocation kill capture; EOF and a five-second native watchdog also terminate it.
No frame or typed password is saved and no public listening port is added.
The fallback targets 15 fps and at most 1280 pixels on the longest edge; existing
audio tracks may survive, but starting directly in fallback has no system audio.

The legacy public API is runtime-resolved because SDK 15+ marks it unavailable.
It may be absent or denied by macOS/TCC. A live probe on this macOS 27 machine
found the missing condition: a sleeping display accepted stream creation/start
but delivered no frames. Waking the display with IOPMAssertionDeclareUserActivity
immediately delivered the actual password/lock screen while IOConsoleLocked
remained true. The helper now performs that wake after checking capture access.
The authenticated viewer lease holds Electron's prevent-display-sleep assertion
and releases it on stop/expiry/revocation on all supported Electron platforms.
The macOS JPEG compatibility transport uses the same native path.

An explicit display-sleep → fixed-helper probe returned its first frame in
874 ms with the OS still locked, and EOF terminated the helper with exit 0.
This verifies capture on this Mac, not Windows/Linux or pre-login/FileVault
support. System authentication is unchanged; no password is stored or supplied.

A second failure was the unconditional display-metrics-changed teardown: display
wake emitted that notification and ended a valid lease. Only bounds, scale or
rotation changes on the selected monitor now end the lease; work-area changes
and changes to other monitors do not invalidate whole-display input coordinates.

End-to-end checks through two authenticated Cindy clients on this machine passed:
JPEG capture followed by WebRTC decoded 160 frames in six seconds. A separate
display-sleep → direct WebRTC connection (without a preliminary JPEG request)
decoded 74 frames in six seconds; its received-video snapshot showed the actual
system password/lock screen. Heartbeats remained successful. After disconnect,
active lease was null, no capture child remained and PreventUserIdleDisplaySleep
was zero. Desktop typecheck and native arm64/x86_64 compilation passed. These
checks cover the current Mac's locked, already logged-in session, not the phone's
cellular route or other operating systems. Display wake does not power on a
shutdown computer or provide pre-boot FileVault access.

Remaining platform adapters are explicitly separate:

- macOS pre-login: a signed LoginWindow agent and authenticated system-service
  lifecycle are still required; never run the whole Electron application as root.
  An OS-approved install/uninstall flow must precede enabling that service.
- Windows secure desktop: the SYSTEM broker and session worker are implemented
  below; runtime validation on Windows is still required. [Microsoft documents LOCAL_SYSTEM access requirements](https://learn.microsoft.com/en-us/windows/win32/api/dxgi1_2/nf-dxgi1_2-idxgioutput1-duplicateoutput).
- Linux: keep X11 and Wayland/compositor capabilities distinct. GNOME remote
  assistance closes on lock, while GDM remote login is a separate service and
  session type; it must not be presented as restoring the user's same desktop.
  [GNOME's modes](https://github.com/GNOME/gnome-remote-desktop/blob/main/README.md).

The macOS pre-login and Linux service adapters remain unimplemented. The remote business protocol and shared relay are unchanged. Recovery
affects only this desktop lease/video track, not other connected peers.

### macOS zero frames: check `replayd` before blaming Cindy

Every macOS capture path runs through the system `replayd` service. When the host
offer fails after about 4 seconds, the push-frame window reports
`DESKTOP_VIDEO_UNAVAILABLE` (empty first frame) and an `SCStream` starts
successfully but delivers 0 frames, suspect a wedged `replayd` first. On
2026-10-15 a Mac Studio (macOS 27.0.1) had one that had been running for 7 days
and was flooding the log with `SCRemoteQueue_EnqueueSampleBuffer: Cannot Enqueue
on an invalid remoteQueue` / `Client terminated the queue`; every
ScreenCaptureKit capture started and produced nothing. Check with a minimal SCK
capture or `/usr/bin/log stream --predicate 'process == "replayd"'` (`log` is a
zsh builtin, use the absolute path). `kill -9` the user-session `replayd` —
SIGTERM is ignored and launchd restarts it — after which the first frame arrives
in about 0.3 s. A healthy `replayd` also delivers frames in the locked session
with window exclusion. An earlier revision of PR #6112 added a lock-screen
fallback and an unlock-restart chain on measurements taken while `replayd` was
wedged; both were dropped before merge, and the merged PR only fixes first-frame
reliability and records the wedged `replayd` as the direct cause. Do not conclude
"the system API does not work in state X" before confirming the matching system
service is healthy.

### Windows system service

Windows builds include a native SCM service, a Main-only Node-API pipe
transport, a session-scoped SYSTEM GDI capture worker and the SendInput helper.
The settings page installs/removes the service through Windows administrator
consent. Any packaged installation is eligible, including Cindy's default
per-user one. Source-mode development runs build the same two host helpers in
the per-user userData cache for the running Electron architecture, then use the
same protected staging path; their
Electron process is accepted only for the exact PID approved by that setup's
administrator prompt.

#### Where the service executable comes from

The service must not start an executable that ordinary processes can replace,
or any process running as the user would reach SYSTEM permanently and without a
prompt. Requiring an all-users Program Files installation was one way to get
that, at the cost of an administrator prompt on every update, so setup takes the
other route: while the user is already confirming the administrator prompt, the
elevated setup child copies `cindy-windows-desktop-host.exe` and
`cindy-windows-desktop-input.exe` into
`%ProgramFiles%\Cindy Remote Desktop\<installation id>\`, creates that directory
owned by Administrators and writable only by Administrators and SYSTEM, and
registers the service against the copy. The copies are read from the
installation through a handle opened without write or delete sharing, so the
bytes that are checked are the bytes that land.

The installation id is a hash of the installation directory, so two
installations — Cindy and CindyDev, or two copies of one edition — never share a
service, a pipe or a staged executable. Every participant derives that id from
the installation directory rather than from its own path, because they run from
different places: `naming.rs` holds the single derivation, and
`naming::tests::staged_copy_and_installation_agree_on_one_service_name` pins the
two sides together.

Setup always stops the service, restages and restarts, so an upgraded Cindy does
not keep running the previous version's copy. Removal deletes the service, the
staged directory, and a service registered under the pre-staging name.

The UAC transition does not launch the helper from that user-writable
directory. It starts the absolute-path Windows PowerShell binary from
`System32` with `-NoProfile -NonInteractive -EncodedCommand`; the script checks
the Program Files parent and staging directory for administrator/SYSTEM-only
ACLs and reparse points, copies the helper there, and starts only that protected
copy. The unelevated helper holds read-only handles on both bundled helpers
until the elevated copy and setup finish, so a same-user writer cannot swap the
bytes during the transition or inject an adjacent `VCRUNTIME140.dll`.

What staging removes is the standing risk: the executable the service starts
afterwards is out of reach of ordinary processes.

Because Cindy's own uninstaller runs per user without administrator rights, it
cannot delete the staged directory or the service registration. Removing them is
the settings page's "remove service" action, which asks for administrator
consent. A leftover registration is inert — the service is demand-start and
exits with the Cindy process it was authorized for.

Both Windows helpers and the Main-only Node-API transport statically link the
MSVC C runtime through `native/remote-desktop/.cargo/config.toml`. Packaging and
source-mode builds explicitly load this configuration, and source-mode cache
invalidation includes it. Neither the uninstaller nor the protected service
bootstrap requires a machine-wide Visual C++ redistributable installation.
Check the two EXEs and the `.node` artifact's PE imports and Electron loading
when changing this build configuration.

This applies to newly built versions. An older installed version still runs
its own uninstaller during replacement; recovery for those versions is outside
this change. On a clean Windows machine without the VC++ runtime, release
validation must cover a fresh install, replacement of this fixed version, and
direct uninstall, both with and without a registered remote desktop service.

#### Authorization and validation

Authorization records a live process handle for the Cindy process explicitly
approved through the elevated setup helper. Executable path alone is insufficient:
plugin utility processes share Cindy.exe. The service starts on demand and exits when its approved Cindy process exits.
Restarting Cindy or the service requires fresh administrator approval. This is a current limitation, not unattended
post-reboot support. No authorization secrets or screenshots are persisted.

Registration is accepted only from an elevated process whose image has the same
contents as the running service's own image: the setup bootstrap runs from the
protected staging directory and the service from its protected host copy, so
their paths differ by design and identical contents is what shows they are one
build. Which
installation may then drive the service comes from `install.txt` in the
protected directory — an administrator-written value rather than a path handed
over the pipe — and it is accepted only if it hashes back to the directory's own
name, so a rewritten record cannot redirect the service elsewhere. That path is
user-writable, so the Cindy.exe check against it is a consistency check; what
actually gates the service is the approved process handle and the active console
session.

Packaged setup checks that the host and input helpers have a valid Authenticode
signature from the same signer as the running Cindy executable. Source-mode
development setup uses an explicit unsigned development trust boundary; it is
intended for a developer-controlled checkout and does not claim publisher
provenance. In both modes the broker validates file/directory ownership, writable
ACLs, reparse points, SCM identity, peer PIDs and active console session over the
staged directory and
its parents up to Program Files, and retains those handles for its lifetime.
Workers are fixed-purpose children in kill-on-close jobs
with local-only, bounded, timed pipes. Uninstall/upgrade waits for the service to
stop before removing binaries. Upgrade clears the authorization.

#### Diagnosing a failed setup

Every setup step has a fixed code — `stage-write`, `service-create`,
`authorize-connect` and so on — carrying the OS error number and nothing else:
no path, account name or other machine content. The elevated child is hidden, so
its console output never reaches the parent; it returns its step as its exit
code instead, and the parent reports it as `elevate-child/<step>`. A failure in
the generated bootstrap script itself — a check it refuses or an error it raises
— is `elevate-child/elevate-bootstrap`, so it cannot be mistaken for a rejected
argument list. Main logs the code under `remote-desktop:windows` and the
settings page shows it beside the failure, so a report says which step failed
rather than only that setup failed.
`windowsLockScreenSetup.test.ts` covers that path end to end in Main.

The service drops and recreates its listening pipe instance after every accept
timeout, and reports RUNNING just before the first instance exists.
`WaitNamedPipeW` returns immediately when no instance exists at all, so
`Pipe::client` retries within its three-second budget rather than failing on a
connection that merely landed in one of those gaps.

Desktop transitions terminate the old input helper, including pending batches
and long text input; Main then recovers only the remote desktop lease. Ctrl+Alt+Del
is routed through service-side SendSAS impersonating the approved user's session.
Windows policy decides whether software SAS is allowed; Cindy never changes it.
Capture follows the input desktop and validates the selected monitor's geometry.
The GDI compatibility stream is capped at a 1280-pixel long edge and 180 KB JPEG.

Validation so far: native release build and unit tests on Windows 11, Desktop
TypeScript checking, and the Main-side setup tests above. Still required on
Windows 10/11: signed package linking and installation, administrator
consent/cancellation, lock/unlock, UAC, policy-enabled
SAS, mixed-DPI displays, worker cleanup, upgrade/uninstall, and plugin rejection.
Windows display-mode changes and pre-login/unattended post-reboot control are not
implemented. A Linux pre-login service remains deferred. Do not present this as fully validated
Windows support or advertise high-frame-rate secure capture.

### Keyboard clipboard actions

The keyboard's leading clipboard button opens two actions in both phone and
computer keyboard modes: **Copy to phone** reads the focused desktop application's
selected text, or existing computer clipboard text when the selection is empty; **Paste from phone** writes phone clipboard text to the computer
and sends its platform paste shortcut. Transfers are explicit, text-only and
limited to 16,384 UTF-16 code units; oversized content is rejected, not truncated.

Copy uses macOS Accessibility selected text or Windows UI Automation TextPattern
selection. If an application does not expose its selection, copy fails explicitly.
A confirmed empty selection falls back to the computer clipboard, as explicitly
requested by the user. Permission failures, unsupported selection APIs, protected
fields and oversized selections do not trigger fallback. Clipboard fallback reads
check the change counter before and after reading; concurrent changes fail rather
than returning an inconsistent value. Secure/locked desktop selection
and password fields are not advertised as clipboard sources. Native selection
output stays in memory; helper/JSON errors are sanitized before returning across
the device link. Paste uses Command+V on macOS and Control+V on Windows.

The optional `clipboardText` capability and `clipboard` operation are additive on
the existing remote-desktop business channel. Old desktops show an upgrade hint;
no relay/server protocol changes are required. Both operations require the current
peer-bound controlling lease, reject concurrent transfers, and check revocation
again after asynchronous native work. The phone also discards results after its
lease changes or it leaves the foreground. These explicit text operations do not
retain clipboard history or log its contents. Opt-in synchronization is described below.

TypeScript and native compilation checks cover this implementation. Keyboard/menu
interaction, application-specific selection support, and physical-phone transfer
have not been exercised; manual verification remains with the user.

### Portable clipboard content

New peers advertise optional `clipboardContent`; legacy `clipboardText` and its
16,384-character limit remain unchanged. New iOS native builds read and write a
single pasteboard item atomically, preserving available plain text, HTML, RTF,
HTTP(S) URL and a PNG image representation. JPEG/HEIC still images are converted
to PNG without a lossy transport compression step. Electron writes all supported
representations together before Command/Control+V. Selected computer text still
takes precedence over the computer clipboard; confirmed non-text controls may
fall back to clipboard content, but protected/failed/stale selection reads do not.

Clipboard JSON is transferred sequentially in 64 Ki-character chunks, at most
32 Mi-characters total (native iOS additionally bounds UTF-8 bytes). Images are
limited to 4 million pixels on iOS before PNG encoding or incoming PNG decoding,
with an 8 MiB encoded PNG limit. Oversized images are rejected, not downsampled.
Android uses the limits described below.
Each transfer is peer/lease/control-generation
bound, lives only in memory, expires after 60 seconds, and is discarded on
control changes or disconnect. Commit consumes its transfer before pasting and
is never automatically retried. No transport/global frame limits are changed.
Mobile builds lacking the new native API retain the original text route and
request an upgrade for images.

This is **not arbitrary-format or file synchronization**. File references,
multiple iOS pasteboard items, multiple macOS pasteboard items, unsupported-only
content and animated UIKit image representations are rejected. App-private
formats accompanying a portable representation are not transmitted. HTML/RTF
references to external assets are not downloaded or inlined. Files need a
separate byte-transfer and owned-file lifetime implementation; remote paths must
never be pasted as if they were local files.

Validation: mobile/desktop TypeScript checks, iOS device compilation, macOS
helper typecheck and Windows cross-compilation check. No actual clipboard content
was read and no physical-device or Windows application paste was exercised.

### macOS and Windows local cursor overlay

Optional `cursorOverlay` on capabilities, offer and compatibility-frame requests
negotiates cursor-free capture; omitted flags retain the original protocol.
The macOS helper reads the global NSCursor image/hotspot and the public legacy
CGCursorIsVisible symbol, with normalized position within the selected display.
No cursor-hiding call is applied to the user's physical desktop.

Windows advertises the same capability only when its installed native service is
ready. Negotiated capture omits DrawIconEx from the picture and reads the cursor
image, hotspot, visibility and monitor-relative position separately. The existing
viewer moves that raster locally before the next input batch is sent; delayed
host positions do not replace it during active movement. Omitted/false flags
retain the legacy screenshot/video path, including its embedded cursor.

The Windows worker sends bounded premultiplied BGRA only through its authenticated
local broker pipe. Main validates geometry and byte length, converts the raster
to PNG using Electron, and converts physical cursor dimensions/hotspot to desktop
points using the selected monitor's DPI. Only negotiated capture gets the larger
1.75 MB local response budget; the existing remote PNG/frame limits and all input,
owner, console-session and lease checks remain unchanged. Older helpers returning
plain JPEG still work. No new dependencies, persisted pixels, IPC channels, device-link
messages or Mobile native changes are needed.

Legacy Windows AND/XOR cursors are rendered against black and white to recover
transparency. Pixels that invert the background cannot be represented exactly by
a PNG; they use a solid silhouette with a contrasting outline (including I-beams).
Other cursor colors/alpha are retained. Missing or invalid cursor data does not
stop video. Windows overlay capture supports up to 4096px, the requested video
quality and existing 30/60 fps caps; the old compatibility path stays at 1280px.
Highly detailed overlay frames lower JPEG quality/resolution to keep the 1 MB
native JPEG bound, and the capture connection keeps that reduced quality or the
1280px fallback for later frames. This is not a guarantee of the delivered frame rate.

Windows regression coverage: [cursor raster tests](../apps/desktop/native/remote-desktop/windows-host/src/cursor.rs),
[large-frame pipe transfer](../apps/desktop/native/remote-desktop/windows-host/src/pipe.rs),
[capture lifecycle](../apps/desktop/src/main/remote-desktop/__tests__/nativeCapture.test.ts),
[DPI and bounds](../apps/desktop/src/main/remote-desktop/__tests__/windowsCursorFrame.test.ts),
and [immediate viewer movement](../apps/desktop/src/renderer/features/remote-desktop/__tests__/viewerInput.test.ts).
Native cursor tests use system shapes without moving the pointer; compiling these
tests needs cargo feature windows-sys/Win32_UI_Input_KeyboardAndMouse for the
existing input-desktop test module. Actual two-device control, lock/UAC transitions,
Light/Dark viewing and sustained video performance require manual validation.

Current Electron does not advertise the cursor media constraint. The negotiated
path therefore uses native cursor-free video (up to 4096 pixels on the long edge,
selected 30/60 fps as capture caps). It retains Chromium system audio when requested.
A bounded JPEG intermediate is encoded into the existing WebRTC stream; unusually
detailed frames reduce quality/size to fit the 1 MB native-frame limit. Actual
frame rate depends on capture, decode and network costs; 30/60 is not a measured
delivery-rate guarantee.

Cursor PNG/dimensions/hotspot/visibility are validated and travel on the existing
lease-bound frame response and input-v1 data channel. Only the latest cursor is
retained; congested cursor updates are skipped. On the phone the cursor keeps
its source colors, moves immediately with touchpad input, and accepts host
position corrections only outside active touchpad movement. Late messages from
old RTC generations are discarded. Hidden cursors are not drawn. Unsupported
cursor images fall back to the existing position indicator without killing video.
Both Light and Dark use the source raster rather than tinting it.

On a portrait half-fold, the upper region shows the desktop and the lower region
holds the touchpad or keyboard controls. Landscape half-folds use the ordinary
full-width landscape viewer. The keyboard toolbar remains below the hinge rather
than moving into the video region when the system keyboard leaves little room.
The lower touchpad owns relative cursor movement for its entire contact, including
pauses, regardless of the video surface's touch/pointer preference. Host position
feedback resumes after a full 200ms grace period measured from lift (or a later
local input), even when the finger paused before lifting. New contacts preserve
edge coordinates; only viewport changes request cursor re-entry. Gesture
cancellation, control loss and leaving the pad clear that ownership. The local
React Native/WebView bridge carries contact start/end; the remote input protocol
is unchanged. Regression coverage lives in Mobile's `viewer.test.ts` and
`screen.test.tsx` under `src/remote-desktop/__tests__/`.

Desktop viewers use the local system pointer instead of drawing this raster.
An optional `shape` hint selects a bounded standard cursor keyword (text, hand,
resize, etc.); size, DPI and accessibility appearance remain owned by the local
OS and do not follow the remote screen zoom. Missing, custom or unknown shapes
fall back to the local arrow. Old viewers ignore the hint and Mobile retains the
raster path. While desktop control is unavailable, the connection overlay stays
visible instead of presenting a view-only desktop.

Checked: desktop/mobile types, native compilation, a bounded read-only native
capture returning cursor geometry/raster metadata. Real phone gestures,
application-by-application cursor transitions and sustained frame rate remain
for manual verification.

## Linux local cursor overlay: X11 and GNOME (2026-11-26)

Ordinary Linux desktops now get the macOS behavior: the remote pointer is not
part of the picture, and the viewer's own system pointer takes the remote
cursor's standard shape. Both paths reuse the existing `cursorOverlay`
negotiation, frame JSON and viewer code; no wire, relay or Mobile change.
Viewers that do not request the overlay keep the previous capture unchanged.

**X11** (Ubuntu on Xorg, the managed XFCE desktop). With a negotiating viewer,
`cindy-linux-desktop-capture` reads the selected monitor's root-window rectangle
(MIT-SHM when available, otherwise GetImage). The rectangle is the same one the
XTest input helper uses (`resolveX11InputGeometry`), so pointer and clicks share
one mapping. Uniform-scale layouts derive the rectangle directly from Electron's
bounds; mixed monitor scaling queries RandR CRTC physical bounds via the fixed
`/usr/bin/xrandr` binary and succeeds only when the target display maps uniquely
by physical pixel dimensions (`DIP * scale` within rounding tolerance), exact
connector name equality, and primary flag. Capture resolution caches the parsed
RandR result keyed by Electron's display layout signature (re-querying on cold
start or layout/session changes, while never caching transient RandR read
failures so subsequent frames can recover) so screenshot fallback polling does
not spawn `xrandr` per frame. Display-mode reads convert RandR physical sizes to Electron
DIP logical sizes so mode waiting and lease geometry share one coordinate space,
and temporary mode switches pin their pre-switch RandR output identity only for
restorable changes (permanent switches clear any saved identity). Ambiguous
mixed-scaling layouts, missing RandR output, and monitors beyond the helper's
buffer bound (8192 per side, 16777216 pixels, e.g. an 8K monitor) reject XTest
input and keep Chromium capture. GetImage never contains
the pointer. XFIXES supplies the cursor raster, hotspot, position and theme name;
names map to shape keywords in `linux-capture/cursor_shape.h` (CSS names from
GTK/Chromium and legacy cursor-font names from Qt/Xt). A fully transparent raster
reports a hidden pointer. Chromium's desktop source is still enumerated for audio
and as the fallback when the helper is unavailable. Monitor layout changes
restart the helper. The same helper keeps the controlled-desktop overlay out
of the picture (see [Controlled-desktop notice](#controlled-desktop-notice-2026-11-26)).

**GNOME Wayland** (Ubuntu's default session). When `XDG_CURRENT_DESKTOP` names
GNOME and `cindy-linux-gnome-capture --check` succeeds, Cindy uses Mutter's own
D-Bus APIs instead of the portal picker, so unattended connections do not wait
for a local dialog. Monitors come from `org.gnome.Mutter.DisplayConfig`
(`gnome:<connector>` IDs, logical sizes). Video records one monitor through
`org.gnome.Mutter.ScreenCast` into PipeWire shared memory with the metadata
cursor mode (no DMA-BUF import). GNOME has no fallback capture, so streams up
to 8192x8192 are accepted (an 8K monitor is 33 megapixels); the latest frame is kept in memory and re-sent
unchanged while Mutter reports no damage. Cursor rasters (up to Mutter's 384x384
offer; above 256x256 they are dropped) come from stream metadata. Wayland has no
cursor names: the shape is found by comparing the raster with the user's cursor
theme (`org.gnome.desktop.interface` cursor-theme/size through libXcursor).
GNOME 46 premultiplies the theme's already-premultiplied pixels once more, so
both forms match. Unknown rasters keep the viewer's arrow.

Control uses `org.gnome.Mutter.RemoteDesktop` (`cindy-linux-desktop-input
--gnome <connector>`): absolute motion on a screen-cast stream of the same
monitor (never read), evdev buttons and keycodes, 40-unit discrete wheel steps
and keysym text. Each notification is a synchronous call, so a batch is
acknowledged only after Mutter accepted it. GNOME shows its screen-sharing and
remote-control indicators while sessions run, and closes them when the screen
locks; the helpers then exit and the existing failure paths apply. Audio,
resolution changes and Hyprland's window/workspace extras are not offered on
GNOME.

Mutter types only keysyms present in the current keyboard layout, and silently
drops the rest. ASCII commits are therefore typed as keysyms, while a commit
containing any other character (Chinese, emoji) is pasted whole through the
session's clipboard (product decision 2026-11-26): the helper reads the current
owner's offered types (up to 16 types and 8 MiB, memory only, skipping X11
bookkeeping targets; at most 24 reads and 1.5 s in total, so the paste stays well
inside the 6 s input heartbeat). Reads dispatch D-Bus signals, so it works on a
private copy of the type list; a copy made meanwhile drops the partial save and
the new owner is read once more. It then offers the text, presses Shift+Insert (Ctrl+V is literal
input in terminals), waits up to 1.5 s for the focused application's read, then
offers the saved contents again (also when the helper is stopping). A copy made
during the paste replaces the saved contents and is kept. Mutter's clipboard
manager keeps the restored contents after the session ends. A clipboard that was empty keeps the pasted text, since Mutter
offers no way to clear it. Applications without a Shift+Insert paste binding
do not receive such text. GNOME 46 sends `mime-types` wrapped as `(as)`; both
forms are accepted.

**Build and packaging.** JPEG encoding is resolved at runtime (`jpeg.h`):
`libturbojpeg.so.0` when installed, otherwise gdk-pixbuf, which every GTK desktop
running Electron has; stock Ubuntu does not ship libturbojpeg. The X11 backend
needs `x11` and `xfixes` headers (`xext` optional; `xcomposite` for the
controlled-desktop overlay); the GNOME capture binary needs
`gio-2.0`, `libpipewire-0.3` and `xcursor`; the GNOME input backend needs `gio-2.0`.
Missing headers skip only that backend, and the probe then reports it
unavailable. The GNOME capture is a separate binary so a missing PipeWire
library can never stop the other capture helper from loading.

**Verification.** Opt-in native tests on a Linux machine with the helpers built:
`python3 linux-capture/x11-test.py <capture>` (private Xvfb) and
`python3 linux-capture/gnome-test.py <gnome-capture> <input>` (private headless
GNOME Shell 46 with the user's PipeWire). The GNOME test includes an
embedded-cursor control stream that must differ, proving the comparison can
see a pointer; it also pastes Chinese text into the Shell search entry while
another session owns the clipboard, and checks that clipboard after the paste
and after the helper exits. `linux-capture/test.mjs` checks shape names and both JPEG
backends under ASan/UBSan. Checked on Ubuntu 24.04 (GNOME 46): both tests pass
with gdk-pixbuf and libturbojpeg. Frame-rate cost on real desktops, a real
monitor, a running Cindy build and a phone/Mac viewer remain for manual
validation.

## Linux remote clipboard: X11 and GNOME Wayland (2026-11-27)

Ordinary Linux X11 desktops (Ubuntu Xorg, XFCE cloud desktops and managed Xvfb
containers) and GNOME Wayland sessions now advertise `clipboardText`,
`clipboardContent`, `clipboardSync` and `clipboardInline` alongside Hyprland,
using the existing device-link clipboard wire contract and Desktop size limits
(24 million pixels, 16 MiB PNG, 512,000 text characters, no file-only transfers
or clipboard logging).

- **X11** (`linuxX11Clipboard.ts`): enables for any local X11 Unix display
  socket (`DISPLAY=:N[.M]`) without `WAYLAND_DISPLAY`, `XDG_SESSION_TYPE=wayland`
  or `HYPRLAND_INSTANCE_SIGNATURE`, without requiring `--cloud-instance` or
  `/usr/bin/xdotool`. The display socket is pinned by `ino`/`dev`/`ctimeMs` and
  rechecked before and after every read and write. Local OS login sessions
  (`XDG_SESSION_ID` set) require `/usr/bin/loginctl` and verify
  `LockedHint=no` (plus `Active=yes` on seated sessions and matching UID) before
  and after every operation; `powerMonitor.getSystemIdleState(1) === 'locked'`
  also blocks access on all X11 sessions. Headless Xvfb cloud desktops without
  an OS login session keep working with socket pinning alone.
- **GNOME Wayland** (`linuxGnomeClipboard.ts` + `native/remote-desktop/linux-gnome-clipboard.py`):
  probes `org.gnome.Mutter.RemoteDesktop` and `org.gnome.ScreenSaver` via
  `--check` without creating a session or showing GNOME's sharing indicator.
  During an active control session, a lazy isolated Python GIO helper opens one
  `org.gnome.Mutter.RemoteDesktop.Session` with `EnableClipboard`, tracks
  `SelectionOwnerChanged` (including GNOME 46's `(as)` tuple form) as an O(1)
  generation counter, reads external owners via non-blocking `SelectionRead`
  pipes, serves offered formats via non-blocking `SelectionWrite` transfers, and
  gates every operation on `org.gnome.ScreenSaver.GetActive() === false`,
  Mutter's `Closed` signal, and logind lock state when `XDG_SESSION_ID` is set.
  The helper retires on sync stop, lease end, lock-screen transition, quit or
  15 s idle so GNOME's remote-control indicator is never left active.
  Mutter exposes `CLIPBOARD` only (no `PRIMARY` selection), so manual copy
  verifies the lock state and falls back to `CLIPBOARD`.
- **Shortcuts**: manual remote paste sends `Shift+Insert` on X11 and GNOME
  Wayland (matching Chrome/GTK/Qt and avoiding literal `^V` in terminals);
  automatic clipboard sync never injects keystrokes. Local in-app share-link
  copy keeps the Hyprland `wlr-data-control` workaround scoped to Hyprland so
  GNOME Wayland never starts a Mutter remote session for local copies.
  Verification on macOS covers Desktop Vitest suites and Python unit tests
  (`linux-gnome-clipboard.test.py`); live GNOME 46 and Ubuntu/XFCE desktop
  transfers remain for Linux verification.

## Clipboard and connection handoff

The keyboard clipboard menu offers Copy to phone and Paste from phone. Copy
requests the selected content first, falling back to the existing computer
clipboard. Transfers support text, HTML, RTF, URLs and PNG images through bounded,
sequential chunks, with a blocking progress overlay. Arbitrary files and private
application clipboard formats are not supported. Transfer buffers are discarded
on completion, cancellation and lease termination; uncertain paste responses are
never automatically retried. Native portable clipboard access and version tracking
require new iOS and Android native builds; older runtimes retain the text fallback.
Android supports text, HTML, HTTP(S) URLs and PNG images (not RTF), limits decoded
clipboard image reads and incoming PNGs to 4 million pixels, with 8 MiB limits on both the source
and encoded PNG. Incoming Base64 length is checked before decoding, and its PNG
header and dimensions before publication. Oversized images are rejected before unbounded encoding or
Base64 copies; images are not downsampled. Android clipboard images
use grant-scoped cache files. Every successful image, text or URL replacement
reclaims unreferenced published images, retaining at most three previous images
(24 MiB) for up to one hour as a read grace period. Current clipboard URIs are
always preserved. Preparation uses unpublished temporary files; failed or cancelled
preparation/publication removes only its own file. Cleanup is best effort when
the clipboard cannot be inspected or the filesystem rejects deletion.
Subsequent successful replacements also reclaim unpublished files left by older
processes once they are over one hour old. Filenames include the process ID and
start time, so current-process preparation survives long suspensions and module
recreation without an active-file registry.

Desktop manual copy, automatic reads and write verification share a 24 million
pixel check before native PNG encoding, covering common 4K/5K/6K screenshots.
PNG buffers over 16 MiB are rejected before
Base64/hash copies. Incoming PNGs have encoded-length, byte and dimension checks
before native decoding. The pixel limit bounds encoding work; Electron still
allocates the PNG buffer before its byte length can be checked.
Linux uses the same Desktop limits. Transport framing remains unchanged; older
Desktop and Mobile peers keep their own smaller limits and may decline an image.

### Opt-in Mobile clipboard synchronization

On supported peers, the security options can enable clipboard synchronization
while the phone is foregrounded and owns the controlling lease. Every 1.5 seconds
the phone checks local and remote version tokens, reading portable content only
when a version changes. Android uses change notifications and description timestamps
without reading the clipboard body during unchanged polls. Image provider reads,
conversion and file preparation run off the Android main thread; clipboard access
and the final foreground/version check and write run on the main thread.

Synchronization compares content digests to avoid echoing its own writes and
checks the destination version again before writing so it cannot overwrite a
newer local copy. Disabling sync, leaving the foreground, losing control or
disconnecting invalidates pending work. It does not poll in the background,
maintain history or log clipboard contents. Private formats and arbitrary files
remain unsupported; only portable representations are synchronized.

Mobile clears stale skipped/conflict notices when the current sync loop accepts
an empty or unchanged-content snapshot, or completes a transfer in either
direction. Idle polls and callbacks from paused loops do not clear these notices;
clipboard recovery never hides a privacy-screen or host-mute failure. Regression
coverage lives in `apps/mobile/src/remote-desktop/useRemoteDesktopSafety.test.tsx`.

Only one viewer lease is active. A second viewer sees a busy state and can
explicitly take over when the host advertises `connectionTakeover`. Ordinary
starts never evict an existing viewer. Takeover stops the old lease and input;
the former viewer cannot automatically reconnect with `resume` to evict the new
viewer. Older hosts retain the busy message without a takeover action.

Brief iOS inactive transitions (such as an interrupted Home gesture) retain the
connection. Actual backgrounding releases control unless system PiP is active.
Reconnection retains the last picture but disables input until a fresh lease is
ready. Touch/trackpad, mouse-button visibility and audio preferences are saved
locally. Landscape hides the network status overlay to preserve picture space.

Desktop zoom controls share one group: zoom out, fit to window, actual size (1:1),
and zoom in. Fit follows the window size; actual size maps one remote logical
screen unit to one local CSS pixel, independently of video encoding resolution
and local display density. Actual size stays fixed when the window is resized.
Clicking actual size also sizes the window to the remote desktop plus toolbar
and native frame, within the window minimum and the local display work area.
Fullscreen/maximized windows restore first; oversized desktops remain at 1:1
and can be panned inside the screen-limited window.
An overflowing picture can be panned with the middle mouse button or by hovering
within 28 local pixels of a viewport edge. Edge panning accelerates toward the
edge, supports diagonal movement, and stops at the desktop bounds, on pointer
leave or focus loss. Remote hover/drag coordinates follow the moving picture;
window maximization/fullscreen uses the native window controls.
Zoom out can go below fit, down to 10% of the smaller of fit and actual size.
Exposed margins use the same fixed-fit, three-segment ambient canvas as Mobile,
with 16px blur, 1.12 overscan and 0.72 opacity. Same-aspect desktops also retain
the backdrop when shrunk; covering the window stops its live redraw loop.
