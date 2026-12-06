# Optional remote desktop automatic unlock

## Behavior

Ordinary connections use existing account authorization. An unlocked Mac opens
without a login password or Face ID, including the first connection from a phone.
Mobile places **Security** at the bottom of the remote desktop control panel,
after display settings. Automatic unlock defaults off. Face ID only protects a
saved password; turning automatic unlock off deletes the local saved password.

Automatic unlock supports iOS and Android controlling macOS or supported Linux lock
screens (see the Linux integration and acceptance limits below), and macOS Desktop
controlling macOS. Android needs an app build whose native module reports
`localUnlockIdentity` (see [Android: local descriptors](#android-local-descriptors));
older Android builds and Windows viewers hide the unsupported automatic-unlock and
biometric settings, while the independent lock-on-exit setting remains available when
the host advertises support. This does not add a new server, identity registry,
database migration, or server deployment requirement. The existing relay still
authenticates the account and carries messages. Native iOS/macOS/Android credential
code performs no identity-directory HTTP requests or polling.

## Automatic first setup and trust

Only an explicit user action to enable automatic unlock admits a first key. The
existing authenticated same-account connection delivers the Mac public descriptor;
the native signed handshake proves possession of its private key. The native phone
form asks for the Mac login password directly, with no code comparison, QR scan or
Mac confirmation dialog. Successful native password verification stores the secret
and exact Mac public key together. Later connections require the stored key before
any saved-secret read. A changed key fails closed; no silent replacement is allowed.

This follows the existing Cindy device-sync trust pattern in
`apps/desktop/src/main/device-sync-keys/keyStore.ts` (used by plugin device sync): first keys arrive
only over the authenticated account route, with persistent key continuity afterward.
It deliberately trusts the account service and relay at first setup. It does not
claim protection against a malicious relay substituting the very first key, or
against a compromised endpoint. Encryption alone does not establish first identity.

Research reference: [OpenSSH's accept-new policy](https://man.openbsd.org/ssh_config#StrictHostKeyChecking)
likewise distinguishes accepting new host keys automatically from refusing changed
keys. This is a policy precedent, not a claim that the two protocols are identical.

Existing saved pins are preserved. Disabling and re-enabling automatic unlock does not
replace a changed key for an existing target. A replacement computer must be
registered with a new device identity. Older experimental secrets without a pin
are not automatically used. Mac admission continues to require existing account
and device authorization, the Mac password, and the native attempt limiter.

## Password protection

The signed NativeChannel handshake binds realm, account, both device IDs, fresh
session entropy and ephemeral keys. Encrypted packets retain replay/expiry checks.
Private keys and passwords do not enter JavaScript or relay storage. iOS stores
secrets device-only, with optional current-biometric-enrollment protection. Settings
and pins are scoped to account, region, controller installation and target device;
secrets additionally bind the Mac key fingerprint and OS user record.

The Desktop controller reuses the native credential transaction in its own signed
helper instance. AppKit owns password entry; only encrypted packets cross the
dedicated viewer bridge. Its login Keychain items restrict access to the helper.
Optional biometric protection wraps the saved password with a Secure Enclave
key requiring the current biometric enrollment for key agreement. The Keychain
then contains ciphertext and the hardware-wrapped key representation, never a
biometric-protected password that can be retrieved using only a UI Boolean.
This avoids requiring Data Protection Keychain entitlements on the standalone
helper. Unsupported biometric hardware leaves the setting unavailable.

An explicit exit cancels in-flight native authentication before requesting
lock-on-exit. Ordinary media retries, display changes and window hiding never
request a lock. A lock failure remains visible instead of silently closing.

Biometric protection changes preserve the pin and replace the secret atomically.
Offline deletion needs no network. Unavailable biometrics do not silently weaken
existing protected items. When an invalidated secret no longer exists, setup can
use the current password-only default. Cancellation and target/account changes
invalidate the pending operation. Media retries do not repeatedly prompt Face ID.

The Mac helper authenticates its parent before processing commands. Its login
Keychain identity is nonextractable and restricted to the helper executable. A
locked/unavailable key is not replaced. Password verification and actual lock-screen
interaction run natively; password correctness alone is not proof of OS unlock.

## Validation boundary

Local tests cover descriptor account/region/target isolation, pin replacement
rejection, an encrypted exchange without a directory, replay rejection, and actual
Mac Keychain reload/sign/export-refusal. A host integration test prepares a local
identity without an account token or identity service. JS tests cover native
pairing transport, ordinary desktop bypass, offline deletion, UI placement and
focus cancellation.

First setup on physical devices, Face ID/Touch ID success and cancellation, real
locked-Mac unlock, and signed production-helper operation while locked remain
acceptance work. Desktop Light/Dark renderer previews use synthetic connections;
they do not validate Electron, native password UI or a real remote connection.
Source tests, isolated native storage tests and signed builds do not establish
those end-to-end facts.

The abandoned companion-server experiment is not required and has not been deployed.

## Development helper signing

Local Mac previews require `CINDY_REMOTE_CREDENTIALS_SIGNING_IDENTITY` to contain
the exact 40-digit certificate fingerprint from `security find-identity -v -p
codesigning`. Use an Apple Development or Developer ID certificate; ad-hoc signing
is rejected. This developer-only environment setting does not change packaged
signing or add a user setting. Keep the same certificate across local rebuilds.
The helper is signed with a stable identifier and verified before entering the
build cache; cached executables are verified before use.

On supported Macs, the stable Personal runtime builds the credential helper and
its SwiftPM resource bundle when preparing the signed app. Its receipt selects
the bundled helper, whose certificate and identifier are checked before launch.
Source checkouts and older Personal runtimes use a source-hashed signed binary
cache and share SwiftPM build products under a per-profile build lock.

An identity created by an older ad-hoc helper may require one macOS Keychain
approval after switching to the signed build. Preserve that key and all saved pins;
do not reset the Keychain or broaden its ACL. The 50-second setup RPC allowance
starts after local helper startup. The host polls native status while an
authenticated peer is active and stops after the last one closes or expires.
Background polls pause during interactive setup. Incoming exchanges still
validate native session expiry and the console account.

The desktop viewer reads local settings when host capabilities arrive. A failed
unlock leaves the last confirmed settings visible. Windows can reuse one idle
helper, and concurrent operations use separate native sessions. Closing a window
during authentication revokes its operation.

Current iOS native builds advertise local descriptor support. Earlier native
builds still receive the access token during configuration. A new protected
operation can wait briefly for a system authentication sheet to yield focus.
Entering the background cancels credential use. Opening the Face ID sheet
keeps the current viewer and security settings on screen.

## Setup diagnostics

Mobile records fixed setup stages, completion/failure, elapsed time and allowlisted
error codes through its existing opt-in local debug journal. Action arguments,
native replies, passwords, tokens, descriptors and device/account identifiers are
never passed to that journal. These events are not added to upload summaries.

Host status queries before the first encrypted ready packet must return no
authorization without closing the pending channel. Previously that normal query
called `requireConfirmed`, then closed the channel on failure; the first packet
therefore failed as expired immediately after a successful offer exchange.
The regression test probes status before ready, completes the handshake, and
confirms commands still require password authentication. Truly expired or closed
channels remain rejected.

Mac lock-screen preparation uses a bounded IOPM user-activity assertion to wake
the display. A collapsed own-account presentation may receive one non-secret,
Return wake event after verifying its own-account label and absence of a field.
The kernel PID/UID/start timestamp replaces unavailable NSWorkspace launch dates.
The secure field is validated before writing, independently of the submit button,
which can appear only after text insertion. Modern flat window layouts are accepted.
Submission still requires the same signed process, console account, window and
secure field, plus an enabled same-parent submit button; the button is revalidated
immediately before one AXPress. Recovery dialogs, user-selection and unknown password fields fail closed.

Multiple displays may expose empty `login` windows alongside the interactive
surface. The Mac helper inspects all windows within the existing shared time/node
budget and selects exactly one recognized password-field or own-account
presentation surface. Empty login windows are allowed; unknown siblings and
multiple actionable surfaces fail closed. Revalidation follows the original
window and secure field even if the window list is reordered. See
`MacScreenUnlock.swift` and `MacUnlockProfileTests.swift` for selection and regressions.
Abort cleanup revalidates only the original window's subtree, retaining the
console account, signed process and exact secure-field identity checks. A sibling
becoming actionable or unreadable still prevents submission, but cannot by itself
prevent clearing the password already written to the original field. Cleanup never
falls back to a replacement window. `MacUnlockWindowCollectorTests.swift` covers
these sibling transitions alongside traversal budgets and object mapping.
On a two-display Mac, the old preparation probe failed with
`CREDENTIAL_UNLOCK_UNAVAILABLE` while the updated probe returned `fieldReady: true`
on the same locked session. This checks field preparation only, not password
submission or successful system unlock.

Mobile fingerprints exclude the explicit macOS-only source files and desktop
entry-point directories listed in `apps/mobile/fingerprint.config.cjs`. Shared
Swift, mobile forms, resources and the podspec remain fingerprint inputs, including
new files unless explicitly excluded. Regression tests verify both directions.
Adopting this narrower boundary changes existing fingerprints once and must be
coordinated with a planned native mobile release; it does not make legacy runtime
hashes interchangeable. Subsequent changes confined to the excluded Mac sources
do not require another mobile runtime. Existing phones can use the updated Mac
helper over the unchanged protocol without installing a new phone build.

The `cindy-remote-unlock-inspect --prepare` diagnostic exercises wake and field
preparation without accepting any password or submitting login. On the test Mac,
this probe reaches `fieldReady: true`; a separately cleared, never-submitted test
value confirms the submit button appears after insertion. Actual password submission
and successful system unlock remain distinct physical acceptance checks.

### Mac submission diagnostics

Debug builds of the Mac helper emit fixed local stages through unified logging:
`subsystem = app.cindy.remote-desktop`, `category = auto-unlock`. Stages cover
password write, submit-button wait, final revalidation, the single AXPress result,
unlock observation/timeout, and best-effort cleanup. Each record contains only the
stage, a fixed result (`start`, `success`, `cannotComplete`, `failed`, `cancelled`),
and elapsed milliseconds. Passwords, password length/digests, AX values, account or
device identifiers, PIDs, and raw OS/AX error text are never logged. Release builds
compile these records out. They are not added to upload summaries.

The verified write/press targets use a 2-second AX messaging timeout; traversal
keeps its 0.1-second read budget. macOS loginwindow secure-field writes can exceed
100ms, and the short action timeout produced intermittent `cannotComplete` writes.
Cleanup after a successful unlock may report `failed` because the secure field is
gone; that does not change the unlock result.

The production submission coordinator is shared with fake-AX unit tests. Those
tests use a fake monotonic clock and cover delayed/missing submit buttons, final
revalidation failure or cancellation, `.cannotComplete` followed by observed unlock,
post-press timeout/cancellation, and the invariant that each attempt presses at
most once. Identity, window, secure-field, and same-parent button checks are not
relaxed by these diagnostics.

The native bridge reports a rejected authentication with a fixed `CREDENTIAL_*`
failure by throwing that code; Mobile preserves the exception and maps it to the
existing user-facing error. A rejected result without a native failure remains a
password rejection. Automatic unlock failures are shown as a dismissible non-modal
`ErrorNotice` on the remote picture; the Security page keeps the same notice without
duplicating the banner while it is open.

### Saved-password reconnect diagnosis

A deliberate reconnect or a foreground return after releasing the viewer in the
background resets the optional automatic-unlock attempt. Media recovery and iOS
`inactive` overlays retain suppression, so a cancelled Face ID request is not
repeated by network retries. This changes only the local phone attempt flag, not
any Device Link transport or other controller.

Returning to the app, or to the remote desktop screen after it released the lease,
still reconnects with `resume` so the host can refuse it (for example after an idle
lock). On macOS that return may nevertheless use the saved password: unlocking waits
for the first frame, which only follows the host accepting the start. Previously the
resume flag alone suppressed unlocking, so a Mac that locked while the phone was away
stayed locked after the return. Linux prepares unlocking before the start request
and therefore keeps suppressing it for every resume. The return marker is cleared as
soon as a lease starts, so later network recovery remains automatic and does not unlock.

Phone-native failures distinguish inactive application, concurrent authentication,
missing saved password, changed saved binding, and fixed Keychain read failure
categories. Local diagnostics whitelist these codes; passwords, binding values,
and OS error descriptions are never logged. Existing saved passwords and pins are
preserved. On-device confirmation of saved-password retrieval remains required.

### Face ID bound to automatic unlock

Face ID is hidden while automatic unlock is off. New setups first verify and
save the Mac password without biometrics. Only after native confirmation succeeds,
the phone reveals the Face ID option and requests biometric permission and
verification by default. Failure or cancellation retains automatic unlock with
Face ID off; users can enable it later. No permission is requested after a failed
password attempt. Media reconnects do not rerun this setup sequence.

Face ID enabling uses the native policy evaluation before rewriting the saved
item with Keychain `biometryCurrentSet`. Existing protected records are preserved;
UI changes only reflect confirmed native settings. Previously authorized iOS apps
show verification rather than another permission dialog.

After successful native biometric evaluation or protected password retrieval, the
phone may complete while iOS is foreground-inactive (for example during its
biometric overlay). New operations still require active state. Completion checks
reject background or changed owner/session; waiting for active is not required.
This preserves Keychain authentication without mistaking a foreground overlay for
cancellation. Native operation exclusion remains in force across evaluation/read.

Disabling automatic unlock deletes the secret but retains its non-secret host pin
and biometric preference. A later setup reads that preference before saving its
new password, so an explicit Face ID opt-out is not overwritten by the default.
No previous preference means opt-in by default after successful password setup.
Manual and default Face ID setting changes have dedicated, redacted log stages.

On the observed collapsed macOS lock screen, clicks and Space did not reveal the
field; one non-secret Return did. Preparation permits this only with no password
field and a verified own-account label in the same signed loginwindow. This wake
key is a system input event, so it is not atomic against a simultaneous manual
unlock. Password characters are never sent as keyboard events. Expanded layouts
can hide FocusedUser; password delivery still requires matching console/session
UIDs, signed loginwindow identity and exact secure-field/window continuity. Any
visible mismatching account label, selector or actual recovery dialog remains rejected.

Passive forgotten-password help can appear alongside the normal secure login
field. The presence of ResetPasswordTitle/ResetUsingRecoveryButton alone does not
reject that field; actual modal recovery and user-selection still fail. The only
submit action remains LUIBUTTON_GO and recovery buttons are never invoked. The
current Mac preparation probe succeeds with this passive help visible.

### Lock on remote exit and connection loss

The Security panel includes a separate, default-off lock-on-exit preference. It is
a non-secret phone-local boolean override per computer, independent of saved
passwords and Face ID. Desktop has the same per-computer preference. New viewers
send optional `lockOnExit` on start and heartbeats, so the host owns the policy
before a connection fails. Explicit Back/disconnect and route unmount still send
`stop.lockScreen: true` when supported, including to older hosts. New hosts also
lock on signaling loss or heartbeat expiry (12-second lease, checked every second),
without needing an exit command. Live-lease resume/takeover, display changes and
background viewing with live heartbeats do not trigger locking. Old hosts ignore
the optional policy fields and still need the explicit exit command.

The existing authenticated Device Link request is bound to its exact peer and
lease. The host blocks replacement starts during the bounded lock operation,
releases held input, then the validated native helper sends the fixed macOS lock
shortcut and confirms the current console session is locked. No password, Face ID,
server endpoint or account-wide setting is involved. Lock failure is visible on
the phone; Desktop closes locally without awaiting the remote result. Background
lock failures are logged on the host. macOS and supported Linux hosts advertise
this optional capability.

### Idle protection

The separate default-five-minute idle setting is host-enforced when `idleLock` is
advertised. It does not change saved credentials, biometric checks or privacy defaults.
Timeout and loss of the protected lease block automatic resume so saved auto-unlock
cannot immediately undo locking. Local Desktop lock/suspend requests an immediate
remote lock; Mobile backgrounding without PiP does the same when idle protection is
on. See [Remote desktop](remote-desktop.md#idle-protection) for options and counting.

### Stable mobile controls

Control, Display and Security share one viewport-sized panel with persistent
navigation and exit controls. Page changes reset the scroll position; progress
updates do not remount the page. Busy indicators replace icons in fixed accessory
slots, and asynchronous notices follow the settings rather than moving their
rows. Native switch slots reserve their width before native layout completes.

iOS uses system segmented controls for input and keyboard modes and native
navigation buttons, including system glass when available. Keyboard content may
change height within its viewport limit; the stable-height contract applies to
the settings panel and asynchronous feedback, not to different keyboard layouts.
Light/Dark use the same geometry and semantic colors. Automated layout-contract
checks do not replace physical-device visual acceptance.

## Android: local descriptors

Android uses the same trust model and wire protocol as iOS; hosts need no change.
`configure` creates (or reuses) the installation's non-exportable Android Keystore
P-256 key and returns a public `LocalCredentialIdentity` descriptor, byte-identical to
Swift's encoding. The host descriptor from the authenticated connection must name the
expected device, account and region; setup pins its exact key, and later connections
fail closed on a changed key. The removed identity-directory client (enrolment,
lookups and a 10-second re-verification poll against an undeployed service) is not
replaced by any network call. The controller transaction is the pure
`ControllerCredentialSession.kt`, mirroring the Swift class; JSON strings use the
Swift/Python escaping, so identifiers containing `/` or U+2028 hash to the same session.

Secrets are AES-GCM encrypted under a per-binding Keystore key, with the full binding
as AAD, in `noBackupFilesDir`; non-secret settings (pin, binding, biometric preference)
sit beside them. Every key requires user authentication, so removing or resetting the
screen lock invalidates it irreversibly, like an iOS `WhenPasscodeSetThisDeviceOnly`
item; setting a new lock does not bring the old secret back. Without biometric
verification a screen unlock in the last 10 minutes authorizes the key with no prompt;
once that window expires the system asks once for the PIN, pattern, password or strong
biometric (before Android 11, any biometric the support library offers; a biometric
that does not authorize the key fails closed). Biometric verification
uses a strong-biometric-only key invalidated by new enrollment (no device-credential
fallback), so the successful prompt decrypts the actual secret. Changing the option
re-encrypts under a new protection version before replacing settings; turning automatic
unlock off deletes only the secret. Backgrounding (`OnActivityEntersBackground`) closes
the session and cancels any prompt or password dialog. The module exports the same
method names, argument order and results as iOS, so the shared hook needs no Android
branch; installs without `localUnlockIdentity` keep the setting hidden.

Validation: `./gradlew :cindy-remote-credentials:testDebugUnitTest writeInteropClasspath`
in a prebuilt Android project, then run `swift test --filter AndroidInteropTests` in
`packages/remote-credentials-native` with `CINDY_CREDENTIAL_JVM_CLASSPATH` (the written
classpath) and `CINDY_CREDENTIAL_JAVA`. The interop test drives the Android controller
through rejected and accepted passwords and a desktop request against the real Swift
`HostCredentialSession`. Keystore, BiometricPrompt and a physical unlock still require
on-device acceptance.

## Linux: existing system interfaces only

The Linux adapter reuses the v1 signed/encrypted credential messages and the iOS
native password vault. It adds no relay message, server dependency or migration.
Ordinary viewing/control remains independent of automatic unlock. An unsupported
or unavailable Linux locker returns `CREDENTIAL_UNLOCK_UNAVAILABLE` before any
password form opens; a saved-password reconnect checks status before reading the
secret or requesting biometrics. The phone explains the limitation and retains
ordinary remote access.

On Linux, the viewer completes optional automatic-unlock preparation before starting
capture, since a locked compositor may not provide frames. Leaving the viewer cancels
the pending start. macOS retains its existing first-frame-before-biometrics flow.

The implemented target is **Hyprlock on Hyprland**, using its documented
[SIGUSR1 unlock interface](https://wiki.hypr.land/Hypr-Ecosystem/hyprlock/).
The helper first verifies the current user's password and account through the
system `hyprlock` PAM service. It then rechecks the current local, active Wayland
session, user, compositor lock, and the same root-owned Hyprlock executable/PID
start time. A pidfd targets that exact process. One signal is sent, and success
requires the compositor lock to disappear; PAM success alone is insufficient.
There is no keyboard injection, root service, compositor force-unlock, PAM edit,
replacement locker or installation of an Omarchy extension.

The compositor probe requires `solitaryBlockedBy` in `hyprctl -j monitors` and
uses its `LOCK` reason (also used by Omarchy's existing session-lock probe).
Missing monitor/workspace evidence, inactive/foreign sessions, unknown lockers,
stranded locks and ambiguous processes fail as unavailable. Logind's advisory
`LockedHint` alone is not evidence of unlocking. Older Hyprland versions without
this probe are unsupported. SDDM/pre-login, disk encryption, GNOME/KDE and
Quickshell/Omarchy's built-in lock are not enabled by this implementation.

The isolated Python helper uses **JWCrypto** for ES256 and ECDH-ES/A256GCM with
the same strict JOSE header allowlists and session binding as the Swift core.
Only public descriptors, encrypted replies and authenticated desktop commands
cross Electron stdio; the PAM subprocess receives password bytes only through
its private stdin. Core dumps are disabled. Cancellation/parent exit closes
credential sessions and terminates pending PAM work. Repeated attempts are
deduplicated and limited across peer reconnects within the helper; the system
PAM failure policy remains authoritative across process restarts.

Host signing identities are stored in the desktop **Secret Service**, scoped by
profile and region. Only a public fingerprint is written under userData. A locked,
missing or changed pinned key never falls back to plaintext or silent replacement.
Unlike macOS's helper-restricted Keychain key, Linux Secret Service does not
provide isolation from a compromised process running as the same OS user.

### Runtime and distribution

Linux packaging includes `native/remote-desktop/linux-credentials/*.py` (excluding
tests) and its requirements manifest. The optional feature requires system Python
3.11+, JWCrypto 1.6.1+, PyGObject with the Secret-1 typelib, libpam, loginctl,
Hyprland and Hyprlock with `/etc/pam.d/hyprlock`. The default Secret Service
collection must be available. Runtime code never downloads packages or changes
system configuration. Distribution builds/users must provide these optional
dependencies; otherwise the feature reports unavailable. This is not a claim
that every Linux installation gains automatic unlock after updating Cindy.

### Validation and release boundary

Run `node apps/desktop/native/remote-desktop/linux-credentials/test.mjs <python>`
with JWCrypto installed in that interpreter. Tests use only fake credentials and
temporary storage, cover cancellation, replacement lockers, failed PAM, replay,
key continuity and rate limits, and exchange messages with the independent Node
`jose` implementation. This verifies the wire profile, not a real iOS/Hyprlock
unlock. The development machine runs Quickshell, intentionally unsupported under
the user's existing-interface-only requirement; no real password or physical
lock/unlock has been exercised here.

The existing native password/biometric labels still say “Mac”. This change keeps
those bundled resources unchanged to avoid requiring a new mobile installation
solely for wording. Linux credential support does not depend on that label.
Correcting it to “computer” requires a separately approved native mobile release:
the resource is included in both iOS and Android runtime fingerprints. Android
automatic unlock likewise arrives only with a new Android installation. Do not
describe unpublished mobile code as delivered to the phone.
