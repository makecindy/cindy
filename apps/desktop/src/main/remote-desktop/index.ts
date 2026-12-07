import { supportsX11Clipboard } from './linuxX11Clipboard';
import { linuxX11Modes } from './linuxX11Modes';
import { readLinuxInputSupport } from './linuxInputHost';
import { getInstanceConfig } from '../instance-runtime/config.js';
import {
  app,
  desktopCapturer,
  ipcMain,
  nativeImage,
  powerMonitor,
  powerSaveBlocker,
  screen,
  session,
  shell,
  systemPreferences,
  type WebContents,
  type DesktopCapturerSource,
} from 'electron';
import { macPermissionAppPath } from '../../shared/macControlPermission.js';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readdirSync } from 'node:fs';
import { release as osRelease } from 'node:os';
import { createLogger } from '../logger';
import { onPowerMonitorEvent } from '../powerMonitorHub.js';
import { loadDesktopVideoIceConfig } from './iceConfig';
import { remoteCredentialHost } from './credentialHost';
import {
  isDesktopAttemptId,
  isDesktopIceRegion,
  isDesktopPermission,
  REMOTE_DESKTOP_OFFER_BUDGET,
  REMOTE_DESKTOP_MAX_FRAME_BYTES,
  parseDesktopIceReply,
  parseRemoteDesktopRequest,
  isRemoteDesktopChannelRequest,
  type RemoteDesktopCapabilities,
  type RemoteDesktopIceRequest,
  type RemoteDesktopIceReply,
  type RemoteDesktopDisplay,
  type RemoteDesktopLease,
  type RemoteDesktopVideoSettings,
  type DesktopIceConfigDiagnostic,
  type DesktopIceServer,
  type DesktopVideoIceConfig,
  selectDesktopAnswerIce,
} from '@cindy/device-link';
import {
  DESKTOP_LOCAL,
  DESKTOP_AUDIO_RETRY_MS,
  type DesktopHostCommand,
  type DesktopChannelResult,
  type DesktopHostReply,
} from '../../shared/remoteDesktop';
import { parseDesktopHostDiagnostic } from '../../shared/remoteDesktopDiagnostics';
import { assertTrustedAppRendererEvent } from '../security/trustedAppRenderer';
import { DesktopCaptureWindow } from './captureWindow';
import { denyAppDesktopCapture } from './capturePermissions';
import { readDeviceLinkSettings, writeDeviceLinkSetting } from '../device-link/settings-store.desktop';
import { throwIpcError } from '../utils/ipcValidate';
import { RemoteDesktopController, type DesktopControllerDeps, type DesktopOfferIceContext } from './controller';
import { getInputHandoffService } from '../input-handoff/service';
import { ClipboardCounter } from './clipboardCounter';
import { onQuit } from '../lifecycle';
import {
  createViewerDisplay,
  viewerDisplaySupported,
  waitForDisplayRestore,
} from './viewerDisplay';
import { desktopCaptureSource, enumerateDesktopSources } from './captureSource';
import {
  isWaylandDesktop,
  WAYLAND_DISPLAY_ID,
  selectPortalSource,
  waylandDesktopSize,
  xwaylandSessionEvidence,
} from './waylandCapture';
import { encodeDesktopFrame, encodeNativeRelayFrame } from './frame';
import { createRemoteDesktopThumbnailHandler } from './thumbnail';
import { transferDesktopClipboard, transferDesktopClipboardContent } from './clipboard';
import {
  NativeDesktopCapture,
  clearX11CaptureDisplayCache,
  resolveX11CaptureDisplay,
} from './nativeCapture';
import { HyprlandCapture, supportsHyprlandCapture } from './hyprlandCapture';
import { readLinuxDesktopInputSupport, isX11Desktop, x11PhysicalBounds } from './linuxInput';
import { LinuxDesktopAudio, probeRawOutputArgs, supportsLinuxAudio } from './linuxAudio';
import {
  isLinuxDesktopUnlocked,
  isLogindSessionUnlocked,
  resolveLinuxGraphicalSession,
} from './linuxSessionLock';
import { supportsHyprlandClipboard, stopLinuxClipboardWriter } from './linuxClipboardNative';
import { readGnomeClipboardSupport, stopGnomeClipboard } from './linuxGnomeClipboard';
import {
  supportsLinuxDisplay,
  supportsLinuxLock,
  waitForLinuxDisplay,
  linuxMonitors,
  linuxDisplay,
  linuxMonitor,
} from './linuxDesktop';
import {
  readLinuxCursorSupport,
  readLinuxX11CaptureSupport,
  readLinuxX11LocalOnlySupport,
} from './linuxCapture';
import {
  gnomeDesktopReady,
  gnomeDisplay,
  gnomeMonitor,
  gnomeMonitors,
  isGnomeWaylandSession,
  readGnomeDesktopSupport,
  waitForGnomeDisplay,
} from './gnomeDesktop';
import { LinuxDesktopMute, supportsLinuxMute } from './linuxMute';
import { readLinuxX11PrivacyInputSupport } from './privacyInput';
import { PrivacyScreen } from './privacyScreen';
import { getLocalPrivacyScreenEpoch } from './privacyScreenPresence';
import {
  coverDesktopLockFailure,
  coverRemoteDesktopExit,
  displayNeededForWork,
  hostAwayAfterMs,
  isAwayCoverUp,
  privacyScreenAvailable,
  privacyScreenEnabled,
  setLinuxPrivacyAvailable,
  supportsRemoteExitPrivacy,
  WINDOWS_PRIVACY_SCREEN_ENABLED,
} from './awayGuardService';
import { ControlledOverlay } from './controlledOverlay';
import {
  LinuxAwayCoverController,
  LinuxPrivacyScreen,
  prepareLinuxPrivacy,
  readLinuxPhysicalIdleMs,
  supportsLinuxPrivacy,
} from './linuxPrivacy';
import { LinuxWindowActions, supportsOmarchyMenu } from './linuxWindowActions';
import { systemAudioMuteGuard } from '../voice-input/SystemAudioMuteGuard.js';
import {
  readWindowsDesktopSupport,
  configureWindowsDesktopSupport,
  WindowsDesktopSetupError,
} from './windowsHost';
import {
  DesktopInputHost,
  clearSavedX11DisplayMode,
  readDesktopDisplayModes,
  isEditableDesktopPoint,
  setDesktopDisplayMode,
  readDesktopInputAccess,
  resolveDesktopInputBinary,
  readDesktopLockState,
  lockDesktopScreen,
  requestDesktopInputPermission,
} from './inputHost';
import { getDeepLinkMainWindow } from '../deepLink';
import { getActiveRemoteDaemonBridge } from '../remote-daemon-bridge/index.desktop.js';
import { RemoteDesktopPermissionsService } from './permissions';
import { LiveScreenRetirement, LiveScreenSession, type LiveScreenProvider } from './liveScreen';
import {
  MAC_ACCESSIBILITY_SETTINGS_URL,
  MAC_SCREEN_RECORDING_SETTINGS_URL,
} from '../computer-permission-guide/request';

const log = createLogger('remote-desktop');
const runMacOpen = promisify(execFile);

// Local settings only: why remote keyboard and mouse are still missing on
// macOS 27.3 when the person allowed Cindy to control chosen apps only.
let inputChosenAppsOnly = false;
const permissions = new RemoteDesktopPermissionsService({
  required: process.platform === 'darwin',
  screen: () => {
    const status = systemPreferences.getMediaAccessStatus('screen');
    return status === 'granted' ? 'granted' : status === 'unknown' ? 'unknown' : 'missing';
  },
  accessibility: async () => {
    const access = await readDesktopInputAccess('postEvents');
    inputChosenAppsOnly = access.chosenAppsOnly === true;
    return access.status;
  },
  request: async (permission, isCurrent, signal) => {
    if (permission === 'accessibility') return requestDesktopInputPermission(isCurrent, signal, 'postEvents');
    await enumerateDesktopSources(
      () =>
        desktopCapturer.getSources({
          types: ['screen'],
          thumbnailSize: { width: 0, height: 0 },
        }),
      REMOTE_DESKTOP_OFFER_BUDGET.sourcesMs,
    );
    return systemPreferences.getMediaAccessStatus('screen') === 'granted';
  },
  openSettings: async (permission, separateWindow) => {
    const url = permission === 'screenRecording' ? MAC_SCREEN_RECORDING_SETTINGS_URL : MAC_ACCESSIBILITY_SETTINGS_URL;
    if (separateWindow) {
      // Open a separate system-owned settings window without interacting with
      // another pane's pending edits. Fixed app and URL, no shell interpolation.
      await runMacOpen('/usr/bin/open', ['-n', '-b', 'com.apple.systempreferences', url], { timeout: 5000 });
      return;
    }
    await shell.openExternal(url);
  },
  showGuide: () => {
    const window = getDeepLinkMainWindow();
    if (window && !window.isDestroyed()) {
      if (window.isMinimized()) window.restore();
      window.show();
      window.focus();
    }
  },
  // Only the main window shows the guide (RemoteDesktopHost). A window created
  // later reads the current state on mount, so a missed push needs no replay.
  guideChanged: () => {
    const window = getDeepLinkMainWindow();
    if (window && !window.isDestroyed()) window.webContents.send(DESKTOP_LOCAL.GUIDE_CHANGED);
  },
});

let host: WebContents | null = null;
const wayland = () => isWaylandDesktop(process.platform, process.env);
let portalReady: Promise<void> | null = null;
let portalGrant = false;
// Electron cannot cancel getSources. Exclusivity belongs to its capture owner;
// a retired owner's late callback must neither grant nor block a replacement.
let portalSelecting: number | null = null;
async function ensurePortalCapture(lease: string): Promise<void> {
  if (!remoteDesktop.hasLease(lease)) throw new Error('DESKTOP_LEASE_EXPIRED');
  if (videoLease === lease && portalReady) return portalReady;
  stopVideo();
  setVideoLease(lease);
  const ready = captureWindow.start();
  host = captureWindow.contents;
  const owner = host;
  const generation = offerGeneration;
  portalGrant = true;
  portalReady = ready.then(() => {
    if (generation !== offerGeneration || host !== owner || !remoteDesktop.hasLease(lease))
      throw new Error('DESKTOP_LEASE_EXPIRED');
    owner!.send(DESKTOP_LOCAL.COMMAND, {
      id: randomUUID(),
      op: 'prepare',
      lease,
      portalCapture: true,
    } satisfies DesktopHostCommand);
  });
  return portalReady;
}
const captureWindow = new DesktopCaptureWindow(() =>
  remoteDesktop.stop(undefined, undefined, 'capture-exited'),
);
// Demand encoding: the helper encodes only frames the capture surface pulls,
// never every screen update, and names an unchanged picture instead of resending it.
const nativeCapture = new NativeDesktopCapture({ encodeOnRequest: true });
const hyprlandCapture = new HyprlandCapture();
const linuxAudio = new LinuxDesktopAudio();
const linuxMute = new LinuxDesktopMute();
const linuxWindows = new LinuxWindowActions();
const nativeWayland = () => wayland() && supportsHyprlandCapture();
/** X11 sessions show the remote pointer as the viewer's own cursor when the
 * native root capture is ready and the display's geometry is unambiguous. */
const x11CursorCapture = async (displayId?: string) =>
  isX11Desktop() &&
  (await readLinuxX11CaptureSupport()) &&
  (displayId === undefined || (await resolveX11CaptureDisplay(displayId)) !== null);
/** GNOME Shell's own screen-cast/remote-desktop APIs replace the portal picker
 * once their probe succeeds (gnomeDesktop.ts). */
const gnomeWayland = () => wayland() && !nativeWayland() && gnomeDesktopReady();
const portalWayland = () => wayland() && !nativeWayland() && !gnomeWayland();
// #9712: diagnostics only. The logged facts are fixed labels and wayland-N socket names.
const displayBackendLog = createLogger('remote-desktop:display-backend');
let xwaylandChecked = false;
function warnIfXWaylandCapture(): void {
  // Hyprland's native screencopy talks to the compositor, not to XWayland's root window.
  if (xwaylandChecked || process.platform !== 'linux' || nativeWayland()) return;
  xwaylandChecked = true;
  let entries: string[] = [];
  try {
    entries = readdirSync(process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid?.()}`);
  } catch {
    // No runtime dir: rely on the environment signals alone.
  }
  // Electron resolves the Ozone platform at startup and writes it back to its own switches.
  const evidence = xwaylandSessionEvidence(
    app.commandLine.getSwitchValue('ozone-platform'),
    process.env,
    entries,
  );
  if (!evidence.length) return;
  displayBackendLog.warn(
    `Electron is running on X11 (XWayland) inside a Wayland session (${evidence.join(', ')}). ` +
      'Remote desktop capture will likely show a black screen with only the pointer. ' +
      'Start Cindy from the Wayland session environment (XDG_SESSION_TYPE=wayland and ' +
      'WAYLAND_DISPLAY set) or with --ozone-platform=wayland.',
  );
}
// Privacy masks and the controlled-desktop overlay share one capture filter.
let privacyExcluded: number[] = [];
let overlayExcluded: number[] = [];
let awayExcluded: number[] = [];
let privacyCoverToggleEpoch = 0;
const applyExcludedWindows = () =>
  nativeCapture.setExcludedWindows([...privacyExcluded, ...overlayExcluded, ...awayExcluded]);
export function setAwayCaptureExcludedWindows(ids: number[]): void {
  awayExcluded = ids;
  privacyCoverToggleEpoch += 1;
  applyExcludedWindows();
}
async function linuxInputSupported(): Promise<boolean> {
  // The managed cloud X11 desktop keeps its guarded X11 input adapter.
  if (!wayland() && getInstanceConfig()) return readLinuxInputSupport();
  // Portal-selected Wayland surfaces must remain view-only.
  if (gnomeWayland()) return readLinuxDesktopInputSupport(true);
  return (nativeWayland() || isX11Desktop()) && (await readLinuxDesktopInputSupport());
}
// While the phone shows picture-in-picture the input helper is stopped on purpose;
// the local exit confirmation then has nothing to pause, and cancelling it must not
// bring remote control back.
const pauseInputForPrivacy = (): Promise<() => Promise<void>> =>
  remoteDesktop.viewOnlyBackground ? Promise.resolve(async () => {}) : input.pauseForPrivacy();
const privacyScreen = new PrivacyScreen(
  (ids) => {
    privacyExcluded = ids;
    privacyCoverToggleEpoch += 1;
    applyExcludedWindows();
  },
  // Someone here chose 「断开连接」: the only remote-session end that really locks.
  () => {
    return remoteDesktop
      .stopPrivacyByUser()
      .catch((error) => console.error('[remote-desktop] privacy exit lock failed', error));
  },
  pauseInputForPrivacy,
  undefined,
  {
    // The masks or their input guard could not be restored: end like a lost connection.
    failed: () =>
      remoteDesktop
        .privacyFailed()
        .catch((error) => console.error('[remote-desktop] privacy failure protection failed', error)),
  },
);
let linuxAwayAwake: number | null = null;
const setLinuxAwayAwake = (awake: boolean) => {
  if (awake && linuxAwayAwake === null)
    linuxAwayAwake = powerSaveBlocker.start('prevent-display-sleep');
  else if (!awake && linuxAwayAwake !== null) {
    powerSaveBlocker.stop(linuxAwayAwake);
    linuxAwayAwake = null;
  }
};
const linuxPrivacy = new LinuxPrivacyScreen(
  () => remoteDesktop.stopPrivacyByUser(),
  pauseInputForPrivacy,
  undefined,
  // A cover left by a remote exit keeps the display awake only while 「用隐私屏代替锁屏」
  // is on; otherwise the system's own sleep and lock apply behind it.
  (awake) => setLinuxAwayAwake(awake && privacyScreenEnabled()),
  () => remoteDesktop.privacyFailed(),
);
export function isLinuxAwayCoverUp(): boolean {
  return linuxPrivacy.inputShielded;
}

function supportsNativePrivacyScreen(): boolean {
  return (
    (process.platform === 'darwin' &&
      typeof process.getSystemVersion === 'function' &&
      Number(process.getSystemVersion().split('.')[0]) >= 14) ||
    (process.platform === 'win32' && Number(osRelease().split('.')[2]) >= 19041)
  );
}
async function supportsX11PrivacyScreen(): Promise<boolean> {
  return (
    isX11Desktop() &&
    (await readLinuxX11CaptureSupport()) &&
    (await readLinuxX11LocalOnlySupport()) &&
    (await readLinuxX11PrivacyInputSupport())
  );
}
// Windows honours content protection in capture; modern macOS capture needs the
// explicit filter. Same platform floor as the privacy masks. X11 shows it only
// while the native helper rebuilds its area from the windows beneath (x11.h).
/** The current offer's video is X11 native capture that keeps local-only
 * windows out. Every other Linux capture contains whatever is on screen, so
 * the overlay stays off there; GNOME and portal desktops show their own
 * screen-sharing indicators. */
let x11LocalCapture = false;
const controlledOverlay = new ControlledOverlay(
  (ids) => {
    if (process.platform === 'win32') return;
    overlayExcluded = ids;
    applyExcludedWindows();
  },
  async (peer) => {
    if (!controllerDirectory) throw new Error('controller directory unavailable');
    await controllerDirectory.revoke(peer);
  },
  // Same as the main window's Disconnect, for the session the overlay names only.
  (peer) => {
    if (remoteDesktop.state?.peer === peer) remoteDesktop.stopByUser();
  },
);
/** Device-link owns names and revocation; injected at registration (no import cycle). */
export interface RemoteDesktopControllerDirectory {
  name(peer: string): string | undefined;
  revoke(peer: string): Promise<void>;
  notifyRemoteDesktopEnabled?(enabled: boolean): void;
  notifyRemoteDesktopSessionChanged?(state: { peer: string; controlling: boolean } | null): void;
}
let controllerDirectory: RemoteDesktopControllerDirectory | null = null;
// The privacy masks replace the overlay for as long as they are requested.
let privacyRequested = false;
export function syncControlledOverlay(): void {
  const bridge = getActiveRemoteDaemonBridge();
  if (bridge?.isConnected) {
    const active = bridge.currentRemoteDesktop;
    controlledOverlay.update(active ? {
      displayId: active.displayId,
      controlling: active.controlling,
      peer: active.peer,
      noticeOnly: true,
    } : null);
    return;
  }
  const state = remoteDesktop.state;
  const displayId = remoteDesktop.displayId;
  // A new lease decides again in its own offer.
  if (!state) x11LocalCapture = false;
  controllerDirectory?.notifyRemoteDesktopSessionChanged?.(
    state && !liveSession ? { peer: state.peer, controlling: state.controlling } : null,
  );
  // A phone using a plugin screen controls nothing on this desktop.
  controlledOverlay.update(
    (supportsNativePrivacyScreen() || x11LocalCapture) &&
      state &&
      displayId &&
      !liveSession &&
      !privacyRequested
      ? {
          displayId,
          controlling: state.controlling,
          peer: state.peer,
          name: controllerDirectory?.name(state.peer),
        }
      : null,
  );
}
let displayAwake: number | null = null;
let nativeDisplay: string | null = null;
let windowsAvailable = false;
let captureGrant: {
  source: DesktopCapturerSource;
  lease: string;
  audio: boolean;
  remaining: number;
  used: boolean;
} | null = null;
const usesLinuxNativeAudio = () =>
  (nativeWayland() || gnomeWayland() || isX11Desktop()) && supportsLinuxAudio();
function linuxAudioPowerMonitorUnlocked(): boolean {
  try {
    const state = powerMonitor.getSystemIdleState(1);
    return state === 'active' || state === 'idle';
  } catch {
    return false;
  }
}
const LINUX_AUDIO_LOCK_INTERVAL_MS = 250;
// After unlock, give macOS this long to finish switching login state before a
// new capture helper queries ScreenCaptureKit; failures then back off further.
const UNLOCK_CAPTURE_SETTLE_MS = 750;
let linuxAudioLock: ReturnType<typeof watchLogindAudioLock> | null = null;

/** Electron does not emit Linux lock/unlock events on all desktops. Poll only
 * during the owning X11 or GNOME Wayland offer, share the probe with pending
 * sample requests, and discard buffered audio before resuming on a verified unlock. */
function watchLogindAudioLock(current: () => boolean, resume: (unlocked: boolean) => void) {
  let lastCheck = -Infinity;
  let unlocked: boolean | undefined;
  let pending: Promise<boolean> | null = null;
  let stopped = false;
  let revision = 0;
  let desktopSession: Promise<Awaited<ReturnType<typeof resolveLinuxGraphicalSession>>> | null =
    null;
  const apply = (next: boolean) => {
    if (stopped || !current()) return false;
    lastCheck = Date.now();
    if (unlocked !== next) {
      const notify = unlocked !== undefined;
      unlocked = next;
      if (next) linuxAudio.start();
      else linuxAudio.stop();
      if (notify) resume(next);
    }
    return next;
  };
  const check = async () => {
    if (stopped || !current()) return false;
    if (!linuxAudioPowerMonitorUnlocked()) return apply(false);
    if (unlocked !== undefined && Date.now() - lastCheck < LINUX_AUDIO_LOCK_INTERVAL_MS)
      return unlocked;
    const probeRevision = revision;
    if (!pending) {
      const run = (async () => {
        // Discovery fails while the session is switched away (Active=no) or
        // logind is briefly unreachable. Keep audio off and look again, so a
        // later unlock resumes sound without a new video offer.
        let original: Awaited<ReturnType<typeof resolveLinuxGraphicalSession>>;
        try {
          desktopSession ??= resolveLinuxGraphicalSession();
          original = await desktopSession;
        } catch {
          original = { kind: 'unavailable' };
        }
        if (original.kind === 'unavailable') desktopSession = null;
        // A login session must remain active and unlocked. Isolated headless
        // displays have no logind session, and are checked again before samples leave.
        let checked = false;
        if (original.kind === 'session') {
          try {
            checked = await isLogindSessionUnlocked({ XDG_SESSION_ID: original.id }, true);
          } catch {
            checked = false;
          }
        } else if (original.kind === 'none') {
          try {
            checked = (await resolveLinuxGraphicalSession()).kind === 'none';
          } catch {
            checked = false;
          }
        }
        return probeRevision === revision && apply(checked && linuxAudioPowerMonitorUnlocked());
      })().finally(() => {
        if (pending === run) pending = null;
      });
      pending = run;
    }
    return pending;
  };
  const timer = setInterval(() => void check(), LINUX_AUDIO_LOCK_INTERVAL_MS);
  timer.unref?.();
  return {
    check,
    invalidate: () => {
      revision++;
      lastCheck = -Infinity;
      unlocked = false;
      pending = null;
    },
    stop: () => {
      stopped = true;
      clearInterval(timer);
    },
  };
}
const supportsSystemAudio = () =>
  usesLinuxNativeAudio() ||
  process.platform === 'win32' ||
  (process.platform === 'darwin' &&
    typeof process.getSystemVersion === 'function' &&
    (() => {
      const [major, minor] = process.getSystemVersion().split('.').map(Number);
      return major > 14 || (major === 14 && minor >= 2);
    })());
let videoLease: string | null = null;
let sessionTransition = 0;
/** The plugin screen the current live screen lease shows; null for desktop leases. */
let liveSession: LiveScreenSession | null = null;
const liveRetirement = new LiveScreenRetirement();
function setVideoLease(lease: string | null): void {
  videoLease = lease;
}
let offerGeneration = 0;
let nativeOverlay = false;
let nativeAudioActive = false;
let nativeSettings: RemoteDesktopVideoSettings | undefined;
let preparingOffer = false;
let videoAttempt: string | undefined;
let pending: {
  id: string;
  op: 'offer' | 'ice' | 'frame' | 'display-swap' | 'viewer-hidden';
  resolve(result: DesktopHostReply): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
} | null = null;
// A dead input helper or a refused injection is an input failure, not a session
// failure: repair input once while keeping the lease, capture and media running.
const input = new DesktopInputHost(
  () => {
    void remoteDesktop.releaseControl(true);
  },
  undefined,
  (points) => controlledOverlay.viewerPointer(points),
);
const clipboardCounter = new ClipboardCounter(resolveDesktopInputBinary);
// A display change holds native capture instead of stopping it: frames pause
// until the changed display is known, then the same stream follows it. The
// capture page also pauses its no-frame timeout, since the change may be slow.
let videoPaused = false;
function pauseVideo(): boolean {
  if (!videoLease || !nativeDisplay || !host || host.isDestroyed()) return false;
  videoPaused = true;
  host.send(DESKTOP_LOCAL.COMMAND, {
    id: randomUUID(),
    op: 'display-hold',
    lease: videoLease,
  } satisfies DesktopHostCommand);
  return true;
}
/** True only when the capture page confirms a live native stream now follows `display`. */
async function resumeVideo(display: RemoteDesktopDisplay): Promise<boolean> {
  if (!videoPaused || !videoLease || !host || host.isDestroyed()) return false;
  const lease = videoLease;
  const generation = offerGeneration;
  if (isX11Desktop()) {
    const supported = await x11CursorCapture(display.id);
    if (
      !supported ||
      !videoPaused ||
      videoLease !== lease ||
      generation !== offerGeneration ||
      !host ||
      host.isDestroyed()
    )
      return false;
  }
  nativeDisplay = display.id;
  // Helpers bind their capture geometry at start; the next frame restarts them.
  nativeCapture.stop();
  hyprlandCapture.stop();
  videoPaused = false;
  try {
    const kept = await requestHost({ id: randomUUID(), op: 'display-swap', lease }, 2000);
    return kept === true && videoLease === lease;
  } catch {
    return false;
  }
}
/** The viewer is hidden: the capture page stops sending the current stream until shown.
 * Resolves only once the encoder applied it, so a failed resume reaches the viewer. */
async function setViewerHidden(lease: string, hidden: boolean): Promise<void> {
  if (lease !== videoLease) throw new Error('DESKTOP_VIDEO_STOPPED');
  const applied = await requestHost({ id: randomUUID(), op: 'viewer-hidden', lease, hidden }, 2000);
  if (applied !== true || lease !== videoLease) throw new Error('DESKTOP_VIDEO_UNAVAILABLE');
}
/** Retunes the live encoder in place; a later offer reads the state from the lease. */
function setVideoBackground(lease: string, background: boolean): void {
  if (lease !== videoLease || !host || host.isDestroyed()) return;
  host.send(DESKTOP_LOCAL.COMMAND, {
    id: randomUUID(),
    op: 'background-viewing',
    lease,
    background,
  } satisfies DesktopHostCommand);
}
// Give Chromium's WebRTC network thread a bounded window after peer.close() to
// flush TURN REFRESH lifetime=0 before win.destroy() tears down its sockets.
const DESKTOP_CAPTURE_CLOSE_GRACE_MS = 250;
const pendingCaptureDestroys = new Set<() => void>();
let hostPeerActive = false;

function flushPendingCaptureDestroys(): void {
  for (const finish of Array.from(pendingCaptureDestroys)) finish();
}

function closeDesktopCapture(contents: WebContents, destroy: () => void): void {
  if (contents.isDestroyed()) {
    destroy();
    return;
  }
  let done = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const finish = () => {
    if (done) return;
    done = true;
    pendingCaptureDestroys.delete(finish);
    if (timer !== undefined) clearTimeout(timer);
    try {
      if (!contents.isDestroyed()) contents.removeListener('destroyed', finish);
    } catch {
      // WebContents may already be torn down natively.
    }
    destroy();
  };
  pendingCaptureDestroys.add(finish);
  try {
    contents.once('destroyed', finish);
    contents.send(DESKTOP_LOCAL.COMMAND, {
      id: randomUUID(),
      op: 'stop',
    } satisfies DesktopHostCommand);
  } catch {
    finish();
    return;
  }
  timer = setTimeout(finish, DESKTOP_CAPTURE_CLOSE_GRACE_MS);
  timer.unref?.();
}

function stopVideo(): void {
  const hadHostPeer = hostPeerActive;
  hostPeerActive = false;
  videoPaused = false;
  offerGeneration++;
  portalReady = null;
  portalGrant = false;
  portalSelecting = null;
  videoAttempt = undefined;
  nativeOverlay = false;
  nativeAudioActive = false;
  nativeSettings = undefined;
  nativeCapture.stop();
  clearX11CaptureDisplayCache();
  nativeCapture.setWindow(null);
  hyprlandCapture.stop();
  linuxAudioLock?.stop();
  linuxAudioLock = null;
  linuxAudio.stop();
  nativeDisplay = null;
  captureGrant = null;
  setVideoLease(null);
  host = null;
  preparingOffer = false;
  liveSession?.disconnect();
  if (hadHostPeer) captureWindow.dispose(closeDesktopCapture);
  else captureWindow.dispose();
  if (pending) {
    clearTimeout(pending.timer);
    pending.reject(new Error('DESKTOP_VIDEO_STOPPED'));
    pending = null;
  }
}
async function sources(thumbnail = false, timeoutMs = REMOTE_DESKTOP_OFFER_BUDGET.sourcesMs) {
  if (
    process.platform === 'darwin' &&
    systemPreferences.getMediaAccessStatus('screen') !== 'granted'
  )
    throw new Error('DESKTOP_SCREEN_PERMISSION_REQUIRED');
  return enumerateDesktopSources(
    () =>
      desktopCapturer.getSources({
        types: ['screen'],
        thumbnailSize: thumbnail ? { width: 1280, height: 1280 } : { width: 0, height: 0 },
        fetchWindowIcons: false,
      }),
    timeoutMs,
  );
}
function loadOfferIce(
  context?: DesktopOfferIceContext,
  onDiagnostic?: (result: DesktopIceConfigDiagnostic) => void,
): Promise<DesktopVideoIceConfig> {
  if (context?.route === 'direct') return Promise.resolve({ kind: 'stun' });
  // CIS browser sessions have their own authorized controller identity, not a Device Link device.
  const peer = context?.peerDeviceId;
  return loadDesktopVideoIceConfig(peer?.startsWith('web:') ? undefined : peer, onDiagnostic);
}
function summarizeIceServerUrls(servers: DesktopIceServer[]) {
  const turnUrls = servers
    .flatMap((server) => server.urls)
    .filter((url) => /^turns?:/.test(url));
  return {
    serverCount: servers.length,
    turnUrlCount: turnUrls.length,
    turnUdpUrlCount: turnUrls.filter(
      (url) => url.startsWith('turn:') && !url.endsWith('?transport=tcp'),
    ).length,
    turnTcpUrlCount: turnUrls.filter(
      (url) => url.startsWith('turn:') && url.endsWith('?transport=tcp'),
    ).length,
    turnTlsUrlCount: turnUrls.filter((url) => url.startsWith('turns:')).length,
  };
}
function offerIce(
  config: DesktopVideoIceConfig,
  context?: DesktopOfferIceContext,
  attemptId?: string,
  diagnostic?: DesktopIceConfigDiagnostic,
) {
  const result = selectDesktopAnswerIce(config, context?.region, context?.route);
  if (result.kind === 'region-unavailable') log.debug('offer ICE region unavailable');
  try {
    log.info('remote-desktop host ice', {
      attempt: attemptId && isDesktopAttemptId(attemptId) ? attemptId.slice(0, 8) : null,
      configOutcome:
        diagnostic?.outcome ?? (context?.route === 'direct' ? 'skipped-direct' : 'unknown'),
      ...(diagnostic ? { configElapsedMs: diagnostic.elapsedMs } : {}),
      ...(diagnostic?.status !== undefined ? { configStatus: diagnostic.status } : {}),
      configKind: config.kind,
      groupCount: config.kind === 'grouped' ? config.groups.length : 0,
      selectionKind: result.kind,
      requestedRoute: context?.route ?? 'auto',
      requestedRegion:
        context?.region === undefined
          ? null
          : isDesktopIceRegion(context.region)
            ? context.region
            : 'invalid',
      iceTransportPolicy: result.iceTransportPolicy,
      hasTurn: result.hasTurn,
      ...summarizeIceServerUrls(result.iceServers),
    });
  } catch {
    /* Diagnostics must never disrupt an offer. */
  }
  return {
    iceServers: result.iceServers,
    ...(result.iceTransportPolicy === 'relay' ? { iceTransportPolicy: 'relay' as const } : {}),
  };
}

async function offer(
  lease: RemoteDesktopLease,
  sdp: string,
  settings?: RemoteDesktopVideoSettings,
  cursorOverlay?: boolean,
  attemptId?: string,
  ice?: DesktopOfferIceContext,
): Promise<string> {
  if (pending || preparingOffer) throw new Error('DESKTOP_VIDEO_BUSY');
  if (remoteDesktop.liveScreen(lease.lease))
    return liveScreenOffer(lease, sdp, settings, attemptId, ice);
  warnIfXWaylandCapture();
  if (portalWayland()) {
    if (lease.display.id !== WAYLAND_DISPLAY_ID) throw new Error('DESKTOP_DISPLAY_MISSING');
    await ensurePortalCapture(lease.lease);
    // ICE retries replace the peer, not the user-authorized capture stream.
    if (pending || preparingOffer) throw new Error('DESKTOP_VIDEO_BUSY');
    preparingOffer = true;
    const generation = offerGeneration;
    try {
      // Consent has its own bounded lifetime in PortalCaptureStream. Do not
      // spend an SDP attempt waiting for the local user to choose a surface.
      const frame = await requestHost({ id: randomUUID(), op: 'frame', lease: lease.lease }, 2000);
      if (generation !== offerGeneration || !remoteDesktop.hasLease(lease.lease))
        throw new Error('DESKTOP_LEASE_EXPIRED');
      if (frame === null) throw new Error('DESKTOP_CAPTURE_PENDING');
      let iceDiagnostic: DesktopIceConfigDiagnostic | undefined;
      const iceConfig = await loadOfferIce(ice, (result) => {
        iceDiagnostic = result;
      });
      if (generation !== offerGeneration || !remoteDesktop.hasLease(lease.lease))
        throw new Error('DESKTOP_LEASE_EXPIRED');
      videoAttempt = attemptId;
      const result = await requestHost(
        {
          id: randomUUID(),
          op: 'offer',
          lease: lease.lease,
          portalCapture: true,
          sdp,
          settings,
          background: remoteDesktop.isBackgroundViewing(lease.lease),
          attemptId,
          ...offerIce(iceConfig, ice, attemptId, iceDiagnostic),
        },
        REMOTE_DESKTOP_OFFER_BUDGET.hostMs,
      );
      if (typeof result !== 'string') throw new Error('DESKTOP_VIDEO_UNAVAILABLE');
      return result;
    } finally {
      if (generation === offerGeneration) preparingOffer = false;
    }
  }
  stopVideo();
  // A 代输入 lease shows one window: only the macOS window stream, never a screen source or audio.
  const handoff = remoteDesktop.handoffWindow(lease.lease);
  if (handoff && process.platform !== 'darwin') throw new Error('DESKTOP_HANDOFF_UNAVAILABLE');
  if (handoff && settings?.audio) throw new Error('DESKTOP_AUDIO_UNAVAILABLE');
  nativeCapture.setWindow(handoff?.windowId ?? null);
  preparingOffer = true;
  const generation = offerGeneration;
  const current = () => generation === offerGeneration && remoteDesktop.hasLease(lease.lease);
  try {
    const ready = captureWindow.start();
    host = captureWindow.contents;
    const currentHost = host;
    let iceDiagnostic: DesktopIceConfigDiagnostic | undefined;
    const [, iceConfig] = await Promise.all([
      ready,
      loadOfferIce(ice, (result) => {
        iceDiagnostic = result;
      }),
      ...(settings?.audio && usesLinuxNativeAudio() ? [probeRawOutputArgs()] : []),
    ]);
    if (!current() || host !== currentHost || !currentHost || currentHost.isDestroyed())
      throw new Error('DESKTOP_LEASE_EXPIRED');
    let source: DesktopCapturerSource | null = null;
    const hyprland = nativeWayland();
    if (hyprland && lease.display.id !== WAYLAND_DISPLAY_ID) await linuxMonitor(lease.display.id);
    // GNOME records the selected monitor itself; never enumerate (and so never
    // open) the portal picker for it.
    const gnome = gnomeWayland();
    if (gnome) await gnomeMonitor(lease.display.id);
    // Only a cursor-overlay viewer moves X11 off Chromium's capture; older
    // viewers keep the embedded pointer and their existing timing.
    const x11Native =
      !hyprland && !handoff && cursorOverlay === true && (await x11CursorCapture(lease.display.id));
    const x11Local = x11Native && (await readLinuxX11LocalOnlySupport());
    let nativeAvailable = process.platform === 'darwin' || hyprland || gnome || x11Native;
    if (!hyprland && !gnome && !handoff) {
      nativeAvailable ||=
        process.platform === 'win32' && (await readWindowsDesktopSupport()) === 'ready';
      try {
        const available = await sources(
          false,
          nativeAvailable ? 2000 : REMOTE_DESKTOP_OFFER_BUDGET.sourcesMs,
        );
        source = desktopCaptureSource(available, lease.display.id, screen.getAllDisplays());
      } catch (error) {
        // A locked macOS session can reject Chromium's source enumeration even
        // though the user has granted capture. Only the native adapter may recover.
        if (
          !nativeAvailable ||
          (process.platform === 'darwin' &&
            systemPreferences.getMediaAccessStatus('screen') !== 'granted')
        )
          throw error;
      }
    }
    if (!source && !nativeAvailable) throw new Error('DESKTOP_VIDEO_UNAVAILABLE');
    if (
      generation !== offerGeneration ||
      !remoteDesktop.hasLease(lease.lease) ||
      host !== currentHost ||
      currentHost.isDestroyed()
    )
      throw new Error('DESKTOP_LEASE_EXPIRED');
    if (settings?.audio && !supportsSystemAudio()) throw new Error('DESKTOP_AUDIO_UNAVAILABLE');
    const nativeAudio = settings?.audio === true && usesLinuxNativeAudio();
    captureGrant = source
      ? {
          source,
          lease: lease.lease,
          audio: settings?.audio === true && !nativeAudio,
          remaining: settings?.audio && !nativeAudio ? 1 + DESKTOP_AUDIO_RETRY_MS.length : 1,
          used: false,
        }
      : null;
    nativeDisplay = nativeAvailable ? lease.display.id : null;
    nativeOverlay =
      Boolean(handoff) ||
      (cursorOverlay === true &&
        (process.platform === 'darwin' ||
          (process.platform === 'win32' && nativeAvailable) ||
          x11Native ||
          gnome ||
          (hyprland && (await readLinuxCursorSupport()))));
    if (!current() || host !== currentHost || currentHost.isDestroyed())
      throw new Error('DESKTOP_LEASE_EXPIRED');
    if (process.platform === 'linux') {
      // Before capture starts: a Chromium-captured offer removes the overlay first.
      x11LocalCapture = x11Local;
      syncControlledOverlay();
    }
    nativeSettings = settings;
    nativeAudioActive = nativeAudio;
    setVideoLease(lease.lease);
    if (nativeAudio && !hyprland) {
      linuxAudioLock = watchLogindAudioLock(
        () => current() && host === currentHost && !currentHost.isDestroyed(),
        (unlocked) =>
          currentHost.send(DESKTOP_LOCAL.COMMAND, {
            id: randomUUID(),
            op: 'capture-reset',
            lease: lease.lease,
            nativeAudio: unlocked,
          } satisfies DesktopHostCommand),
      );
      await linuxAudioLock.check();
      if (!current() || host !== currentHost || currentHost.isDestroyed())
        throw new Error('DESKTOP_LEASE_EXPIRED');
    } else if (nativeAudio) {
      const transition = sessionTransition;
      const unlocked = await isLinuxDesktopUnlocked();
      if (!current() || host !== currentHost || currentHost.isDestroyed())
        throw new Error('DESKTOP_LEASE_EXPIRED');
      if (transition === sessionTransition) {
        if (unlocked) linuxAudio.start();
        else linuxAudio.stop();
      }
    }
    videoAttempt = attemptId;
    const result = await requestHost(
      {
        id: randomUUID(),
        op: 'offer',
        sourceId: source?.id,
        nativeCapture: nativeAvailable,
        continuousNativeCapture: hyprland || gnome,
        nativeAudio,
        cursorOverlay: nativeOverlay,
        lease: lease.lease,
        sdp,
        settings,
        background: remoteDesktop.isBackgroundViewing(lease.lease),
        attemptId,
        ...offerIce(iceConfig, ice, attemptId, iceDiagnostic),
      },
      REMOTE_DESKTOP_OFFER_BUDGET.hostMs,
    );
    if (typeof result !== 'string') throw new Error('DESKTOP_VIDEO_UNAVAILABLE');
    return result;
  } catch (error) {
    if (generation === offerGeneration) stopVideo();
    throw error;
  } finally {
    if (generation === offerGeneration) preparingOffer = false;
  }
}

/**
 * A live screen lease's video: the plugin's frame stream decoded in the capture
 * page. No screen source, no native capture and no audio are involved.
 */
async function liveScreenOffer(
  lease: RemoteDesktopLease,
  sdp: string,
  settings?: RemoteDesktopVideoSettings,
  attemptId?: string,
  ice?: DesktopOfferIceContext,
): Promise<string> {
  if (settings?.audio) throw new Error('DESKTOP_AUDIO_UNAVAILABLE');
  const session = liveSession;
  if (!session) throw new Error('DESKTOP_SCREEN_ENDED');
  stopVideo();
  preparingOffer = true;
  const generation = offerGeneration;
  const current = () =>
    generation === offerGeneration &&
    remoteDesktop.hasLease(lease.lease) &&
    liveSession === session;
  try {
    const ready = captureWindow.start();
    host = captureWindow.contents;
    const currentHost = host;
    let iceDiagnostic: DesktopIceConfigDiagnostic | undefined;
    const [, iceConfig] = await Promise.all([
      ready,
      loadOfferIce(ice, (result) => {
        iceDiagnostic = result;
      }),
      session.connect(),
    ]);
    if (!current() || host !== currentHost || !currentHost || currentHost.isDestroyed())
      throw new Error('DESKTOP_LEASE_EXPIRED');
    setVideoLease(lease.lease);
    videoAttempt = attemptId;
    const result = await requestHost(
      {
        id: randomUUID(),
        op: 'offer',
        liveScreen: true,
        lease: lease.lease,
        sdp,
        settings,
        background: remoteDesktop.isBackgroundViewing(lease.lease),
        attemptId,
        ...offerIce(iceConfig, ice, attemptId, iceDiagnostic),
      },
      REMOTE_DESKTOP_OFFER_BUDGET.hostMs,
    );
    if (typeof result !== 'string') throw new Error('DESKTOP_VIDEO_UNAVAILABLE');
    return result;
  } catch (error) {
    if (generation === offerGeneration) stopVideo();
    throw error;
  } finally {
    if (generation === offerGeneration) preparingOffer = false;
  }
}

/** Plugin live screens, injected by registration so remote desktop never loads the plugin host. */
let liveScreenProvider: (() => LiveScreenProvider) | null = null;
function liveScreenSource(): LiveScreenProvider {
  if (!liveScreenProvider) throw new Error('DESKTOP_SCREEN_UNAVAILABLE');
  return liveScreenProvider();
}

/** Plugin screens for remote desktop; one session at a time, owned by the lease. */
function liveScreenDeps(): Pick<DesktopControllerDeps, 'liveScreens'> {
  return {
    liveScreens: {
      list: () => liveScreenSource().list(),
      open: async (plugin, id, ended, identity) => {
        const provider = liveScreenSource();
        // Keep the expected logical source on every operation, including reconnect/cleanup.
        const source = identity === undefined ? provider : {
          list: () => provider.list(),
          open: (p: string, key: string) => provider.open(p, key, identity),
          input: (p: string, key: string, events: Parameters<typeof provider.input>[2]) => provider.input(p, key, events, identity),
          control: (p: string, key: string, options: Parameters<typeof provider.control>[2]) => provider.control(p, key, options, identity),
          close: (p: string, key: string) => provider.close(p, key, identity),
        };
        const listed = (await source.list()).find(
          (item) => item.plugin === plugin && item.id === id && (identity === undefined || item.pluginIdentity === identity),
        );
        if (!listed) throw new Error('DESKTOP_SCREEN_NOT_FOUND');
        if (listed.state !== 'running') throw new Error('DESKTOP_SCREEN_NOT_RUNNING');
        const previous = liveSession;
        liveSession = null;
        liveRetirement.retire(previous);
        await liveRetirement.settled();
        const opened = await source.open(plugin, id);
        const { width, height, ...descriptor } = opened.screen;
        const screen = { plugin, id, ...(identity === undefined ? {} : {pluginIdentity:identity}), name: listed.name, ...descriptor };
        const session = new LiveScreenSession(
          plugin,
          id,
          screen,
          { width, height },
          opened,
          source,
          () => {
            if (liveSession === session) liveSession = null;
            // The session closed itself: it still has to finish before a reopen.
            liveRetirement.retire(session);
            ended();
          },
        );
        liveSession = session;
        return {
          screen,
          width,
          height,
          shape: () => session.shape,
          watchShape: (listener) => session.onShape(listener),
        };
      },
      close: () => {
        const session = liveSession;
        liveSession = null;
        liveRetirement.retire(session);
        syncControlledOverlay();
      },
    },
  };
}

/** One bounded command to the existing capture owner; never reset the shared device link. */
function requestHost(
  command: DesktopHostCommand & {
    op: 'offer' | 'ice' | 'frame' | 'display-swap' | 'viewer-hidden';
  },
  timeoutMs: number,
): Promise<DesktopHostReply> {
  const currentHost = host;
  if (!currentHost || currentHost.isDestroyed())
    return Promise.reject(new Error('DESKTOP_VIDEO_UNAVAILABLE'));
  if (pending) return Promise.reject(new Error('DESKTOP_VIDEO_BUSY'));
  return new Promise((resolve, reject) => {
    const { id } = command;
    const timer = setTimeout(() => {
      if (pending?.id === id) {
        pending = null;
        if (command.op === 'offer') {
          if (portalWayland()) {
            try {
              currentHost.send(DESKTOP_LOCAL.COMMAND, { id: randomUUID(), op: 'stop' });
            } catch {
              stopVideo();
            }
          } else stopVideo();
        }
        reject(new Error('DESKTOP_VIDEO_TIMEOUT'));
      }
    }, timeoutMs);
    pending = { id, op: command.op, resolve, reject, timer };
    try {
      currentHost.send(DESKTOP_LOCAL.COMMAND, command);
      if (command.op === 'offer') hostPeerActive = true;
    } catch {
      stopVideo();
    }
  });
}

async function ice(request: RemoteDesktopIceRequest): Promise<RemoteDesktopIceReply> {
  if (
    request.lease !== videoLease ||
    request.attemptId !== videoAttempt ||
    !remoteDesktop.hasLease(request.lease)
  )
    throw new Error('DESKTOP_VIDEO_STOPPED');
  // The only command we may preempt is the in-flight ICE exchange for this
  // same video attempt. Lease traffic and capture/display work keep their budgets.
  if (request.retire && pending?.op === 'ice') {
    clearTimeout(pending.timer);
    pending.reject(new Error('DESKTOP_VIDEO_STOPPED'));
    pending = null;
  }
  const generation = offerGeneration;
  const result = await requestHost({ ...request, id: randomUUID() }, 4000);
  if (
    generation !== offerGeneration ||
    request.lease !== videoLease ||
    request.attemptId !== videoAttempt
  )
    throw new Error('DESKTOP_VIDEO_STOPPED');
  const reply = parseDesktopIceReply(result);
  if (request.retire) {
    if (!reply.complete || reply.next !== 0 || reply.candidates.length)
      throw new Error('DESKTOP_VIDEO_STOPPED');
    if (portalWayland()) videoAttempt = undefined;
    else stopVideo();
  }
  return reply;
}

export async function requestRemoteDesktop(
  peer: string,
  value: unknown,
  source: 'relay' | 'media' = 'relay',
): Promise<unknown> {
  const settings = readDeviceLinkSettings();
  if (!settings.remoteControlEnabled || settings.revokedControllers.includes(peer))
    throw new Error('DESKTOP_UNAVAILABLE');
  if (!settings.remoteDesktopEnabled) {
    // Read-only availability probes from authorized, unrevoked peers receive a
    // structured disabled capability reply instead of an IPC error storm; all
    // capture/control/credential operations remain strictly rejected.
    if (
      source === 'relay' &&
      value !== null &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      (value as { op?: unknown }).op === 'capabilities'
    ) {
      return {
        version: 1,
        enabled: false,
        canControl: false,
        platform: process.platform,
        displays: [],
      } satisfies RemoteDesktopCapabilities;
    }
    throw new Error('DESKTOP_UNAVAILABLE');
  }
  if (
    (process.platform === 'darwin' || process.platform === 'linux') &&
    value !== null &&
    typeof value === 'object' &&
    'op' in value &&
    value.op === 'credential' &&
    'version' in value &&
    value.version === 1 &&
    'kind' in value
  ) {
    if (value.kind === 'status') return { version: 1, state: await readDesktopLockState() };
    if (value.kind === 'prepare') {
      const credentials = remoteCredentialHost.currentIdentity?.();
      if (!credentials) throw new Error('CREDENTIAL_INVALID_IDENTITY');
      const descriptor = await remoteCredentialHost.configure(
        credentials.realm,
        credentials.membership,
        credentials.authDevice,
      );
      return { version: 1, ready: true, descriptor };
    }
  }
  return (process.platform === 'darwin' || process.platform === 'linux') &&
    value !== null &&
    typeof value === 'object' &&
    'op' in value &&
    value.op === 'credential'
    ? remoteCredentialHost.request(peer, value, (body) => remoteDesktop.request(peer, body, source))
    : remoteDesktop.request(peer, value, source);
}

let pendingInteractionCountReader: (() => number) | null = null;

function readDesktopCaptureEpoch(): string | null {
  try {
    if (powerMonitor.getSystemIdleState(1) === 'locked') {
      return null;
    }
  } catch {
    /* fall through */
  }
  const handoffEpoch = getInputHandoffService()?.sensitiveEpoch?.() ?? 0;
  const coverEpoch =
    getLocalPrivacyScreenEpoch() + linuxPrivacy.transitionEpoch + privacyCoverToggleEpoch;
  return `desktop:${sessionTransition}:${handoffEpoch}:${coverEpoch}`;
}

const thumbnailHandler = createRemoteDesktopThumbnailHandler({
  readSettings: () => readDeviceLinkSettings(),
  isPrivacyCovered: () =>
    privacyScreen.active ||
    isAwayCoverUp() ||
    linuxPrivacy.active ||
    linuxPrivacy.inputShielded ||
    privacyExcluded.length > 0 ||
    awayExcluded.length > 0,
  readLockState: async () => {
    try {
      if (powerMonitor.getSystemIdleState(1) === 'locked') {
        return 'locked';
      }
    } catch {
      /* fall through to platform probe */
    }
    return readDesktopLockState();
  },
  readScreenPermission: async () => {
    const status = await permissions.read();
    return status.screenRecording;
  },
  readAttention: () => {
    const snapshots = getInputHandoffService()?.pendingSnapshots() ?? [];
    const activeHandoffPassword = snapshots.some(({ request }) =>
      request.controls.some(
        (control) =>
          control.kind === 'text' &&
          (control.contentType === 'password' || control.contentType === 'one-time-code'),
      ),
    );
    const rawPendingInteractionCount = pendingInteractionCountReader?.() ?? 0;
    const pendingInteractionCount =
      Number.isInteger(rawPendingInteractionCount) && rawPendingInteractionCount > 0
        ? rawPendingInteractionCount
        : 0;
    return {
      pendingHandoffCount: snapshots.length,
      pendingInteractionCount,
      activeHandoffPassword,
    };
  },
  readCaptureEpoch: () => readDesktopCaptureEpoch(),
  captureDisplay: async (requestedDisplayId, maxWidth) => {
    const originEpoch = readDesktopCaptureEpoch();
    if (originEpoch === null) return null;
    const displays = screen.getAllDisplays();
    if (displays.length === 0) return null;
    const targetDisplay = requestedDisplayId
      ? displays.find((display) => String(display.id) === requestedDisplayId) ?? null
      : screen.getPrimaryDisplay() ?? displays[0] ?? null;
    if (!targetDisplay) return null;
    const targetId = String(targetDisplay.id);
    // Avoid Wayland portal prompt dialogs during passive monitor-wall thumbnail probes.
    if (portalWayland()) return null;
    if (nativeWayland()) {
      const frame = await hyprlandCapture.frame(targetId, false).catch(() => null);
      const jpeg = typeof frame === 'string' ? frame : frame?.jpeg;
      if (!jpeg) return null;
      return {
        image: nativeImage.createFromBuffer(Buffer.from(jpeg, 'base64')),
        displayId: targetId,
        displayCount: displays.length,
        captureEpoch: originEpoch,
      };
    }
    const available = await desktopCapturer
      .getSources({
        types: ['screen'],
        thumbnailSize: { width: maxWidth, height: Math.round((maxWidth * 3) / 4) },
        fetchWindowIcons: false,
      })
      .catch(() => []);
    const source = desktopCaptureSource(available, targetId, displays);
    if (!source || source.thumbnail.isEmpty()) return null;
    return {
      image: source.thumbnail,
      displayId: targetId,
      displayCount: displays.length,
      captureEpoch: originEpoch,
    };
  },
});

export function requestRemoteDesktopThumbnail(peer: string, value: unknown) {
  return thumbnailHandler(peer, value);
}

/**
 * 代输入 live view: the window a waiting request is about, chosen here from the
 * request alone (never by the viewer), sized in points like a display.
 */
function handoffWindowDeps(): Pick<
  DesktopControllerDeps,
  'handoffWindow' | 'handoffCurrent' | 'handoffEnded'
> {
  return {
    handoffWindow: async (requestId) => {
      const live = await getInputHandoffService()?.liveWindow(requestId);
      if (!live) return null;
      const [x, y, width, height] = live.frame as [number, number, number, number];
      const display = screen.getDisplayMatching({
        x: Math.round(x),
        y: Math.round(y),
        width: Math.max(1, Math.round(width)),
        height: Math.max(1, Math.round(height)),
      });
      return {
        requestId,
        windowId: live.windowId,
        pid: live.pid,
        displayId: String(display.id),
        app: live.app,
        ...(live.title ? { title: live.title } : {}),
        width: Math.max(1, Math.round(width)),
        height: Math.max(1, Math.round(height)),
      };
    },
    handoffCurrent: (requestId) => getInputHandoffService()?.isCurrent(requestId) ?? false,
    handoffEnded: (requestId) => getInputHandoffService()?.liveViewEnded(requestId),
  };
}

async function setPrivacyScreen(enabled: boolean, current: () => boolean): Promise<void> {
  privacyCoverToggleEpoch += 1;
  if (
    enabled &&
    (process.platform === 'darwin' || (process.platform === 'linux' && isX11Desktop())) &&
    videoLease &&
    nativeDisplay
  ) {
    nativeOverlay = true;
    await privacyScreen.set(true, current);
    try {
      await nativeCapture.preparePrivacy(nativeDisplay, nativeSettings);
    } catch (error) {
      if (current()) privacyScreen.stop();
      throw error;
    }
    if (!current()) {
      throw new Error('DESKTOP_LEASE_EXPIRED');
    }
    return;
  }
  await privacyScreen.set(enabled, current);
  if (!enabled || process.platform === 'win32') return;
  const deadline = Date.now() + 4500;
  while (current() && !nativeCapture.privacyReady && Date.now() < deadline)
    await new Promise((resolve) => setTimeout(resolve, 50));
  if (!current()) throw new Error('DESKTOP_LEASE_EXPIRED');
  if (!nativeCapture.privacyReady) {
    privacyScreen.stop();
    throw new Error('DESKTOP_PRIVACY_UNAVAILABLE');
  }
}

export const remoteDesktop: RemoteDesktopController = new RemoteDesktopController({
  prepare: async (current) => {
    if (nativeWayland() && (await supportsLinuxPrivacy())) {
      // Optional privacy support cannot make ordinary viewing unavailable.
      await prepareLinuxPrivacy(current, true).catch(() => {});
    }
  },
  authorized: (peer) => {
    const settings = readDeviceLinkSettings();
    return (
      settings.remoteControlEnabled &&
      settings.remoteDesktopEnabled &&
      !settings.revokedControllers.includes(peer)
    );
  },
  capabilities: async () => {
    windowsAvailable = (await readWindowsDesktopSupport()) === 'ready';
    const settings = readDeviceLinkSettings();
    const enabled = settings.remoteDesktopEnabled && settings.remoteControlEnabled;
    const viewerDisplay = enabled && (await viewerDisplaySupported());
    const x11Clipboard = enabled && (await supportsX11Clipboard());
    const linuxDisplays =
      enabled && nativeWayland() && supportsLinuxDisplay()
        ? (await linuxMonitors()).map(linuxDisplay)
        : null;
    if (enabled && isGnomeWaylandSession()) await readGnomeDesktopSupport();
    const gnomeClipboard = enabled && gnomeWayland() && (await readGnomeClipboardSupport());
    const desktopClipboard =
      process.platform === 'darwin' ||
      process.platform === 'win32' ||
      (supportsLinuxLock() && supportsHyprlandClipboard()) ||
      x11Clipboard ||
      gnomeClipboard;
    // Hyprland-only extras (window actions, workspaces, modes) stay keyed to linuxDisplays.
    const gnomeDisplays =
      enabled && gnomeWayland()
        ? (await gnomeMonitors().catch(() => [])).map(gnomeDisplay)
        : null;
    // Viewers read capabilities before offering audio: settle the pw-record
    // flag here, asynchronously, so starting capture never blocks.
    if (enabled && usesLinuxNativeAudio()) await probeRawOutputArgs();
    const x11Cursor = enabled && (await x11CursorCapture());
    const x11Modes =
      enabled &&
      isX11Desktop() &&
      (await (async () => {
        const displays = screen.getAllDisplays();
        const mixed =
          displays.length > 1 &&
          displays.some((display) => display.scaleFactor !== displays[0]?.scaleFactor);
        const randr = mixed ? await linuxX11Modes.readOutputs().catch(() => null) : undefined;
        const space = randr ? ('absolute' as const) : ('normalized' as const);
        const primaryId = screen.getPrimaryDisplay?.()?.id;
        return linuxX11Modes.available(
          displays.flatMap((display) => {
            try {
              return [
                {
                  bounds: x11PhysicalBounds(
                    displays,
                    String(display.id),
                    randr ?? undefined,
                    primaryId,
                  ),
                  space,
                },
              ];
            } catch {
              return [];
            }
          }),
        );
      })().catch(() => false));
    return {
      version: 1,
      windowActions: Boolean(linuxDisplays),
      workspaceNavigation: Boolean(linuxDisplays),
      omarchyMenu: Boolean(linuxDisplays) && supportsOmarchyMenu(),
      cursorOverlay:
        process.platform === 'darwin' ||
        (process.platform === 'win32' && windowsAvailable) ||
        Boolean(enabled && nativeWayland() && (await readLinuxCursorSupport())) ||
        Boolean(enabled && gnomeWayland()) ||
        Boolean(x11Cursor),
      lockOnExit:
        process.platform === 'darwin' ||
        (process.platform === 'win32' && WINDOWS_PRIVACY_SCREEN_ENABLED) ||
        (process.platform === 'linux' && (await resolveLinuxGraphicalSession()).kind === 'session'),
      clipboardContent: desktopClipboard,
      clipboardSync: desktopClipboard,
      clipboardInline: desktopClipboard,
      privacyScreen:
        supportsNativePrivacyScreen() ||
        (enabled && nativeWayland() && (await supportsLinuxPrivacy())) ||
        (enabled && (await supportsX11PrivacyScreen())),
      hostMute:
        process.platform === 'darwin' || process.platform === 'win32' || supportsLinuxMute(),
      clipboardText: desktopClipboard,
      videoSettings: true,
      trickleIce: true,
      iceRegion: true,
      iceTransportPolicy: true,
      backgroundViewing: true,
      systemAudio: supportsSystemAudio(),
      viewerDisplay,
      viewerDisplayRestore: viewerDisplay,
      channelRequests: true,
      signalingContinuity: true,
      viewerHidden: true,
      // Native canvas capture can follow a display change without a new offer.
      liveDisplaySwitch:
        process.platform === 'darwin' ||
        (process.platform === 'win32' && windowsAvailable) ||
        Boolean(enabled && (nativeWayland() || gnomeWayland() || x11Cursor)),
      displayModes:
        process.platform === 'darwin' ||
        Boolean(linuxDisplays?.length) ||
        x11Modes ||
        Boolean(gnomeDisplays?.length),
      enabled,
      canControl:
        process.platform === 'darwin' ||
        process.platform === 'win32' ||
        (enabled && (await linuxInputSupported())),
      platform: process.platform,
      ...(enabled ? { permissions: await permissions.read() } : {}),
      displays:
        linuxDisplays ??
        gnomeDisplays ??
        (enabled && wayland()
          ? // PipeWire exposes the user's selection, not a mapping to Electron's
            // physical display IDs. Never label an arbitrary selected screen as monitor 1.
            [
              {
                id: WAYLAND_DISPLAY_ID,
                name: '',
                ...(nativeWayland()
                  ? waylandDesktopSize(screen.getAllDisplays())
                  : { width: 1280, height: 720 }),
              },
            ]
          : enabled
            ? screen.getAllDisplays().map((d, i) => ({
                id: String(d.id),
                name: d.label || `Display ${i + 1}`,
                width: d.size.width,
                height: d.size.height,
              }))
            : []),
    };
  },
  permissions: async (action) => {
    // Dedicated remote-desktop guide only. No remote OS settings URL or opt-in write.
    if (action === 'guide') permissions.show();
    return permissions.read();
  },
  frame: async (displayId, cursorOverlay, lease) => {
    if (nativeWayland()) {
      if (!lease || !remoteDesktop.hasLease(lease)) throw new Error('DESKTOP_LEASE_EXPIRED');
      if (preparingOffer) return null;
      const frame = await hyprlandCapture.frame(displayId, cursorOverlay);
      if (!remoteDesktop.hasLease(lease)) return null;
      return encodeNativeRelayFrame(frame, (jpeg) => nativeImage.createFromBuffer(jpeg));
    }
    if (gnomeWayland()) {
      if (!lease || !remoteDesktop.hasLease(lease)) throw new Error('DESKTOP_LEASE_EXPIRED');
      if (preparingOffer) return null;
      const frame = await nativeCapture.frame(displayId, cursorOverlay === true, nativeSettings);
      if (!remoteDesktop.hasLease(lease)) return null;
      return encodeNativeRelayFrame(frame, (jpeg) => nativeImage.createFromBuffer(jpeg));
    }
    if (portalWayland()) {
      if (displayId !== WAYLAND_DISPLAY_ID || !lease) throw new Error('DESKTOP_DISPLAY_MISSING');
      if (pending || preparingOffer) return null;
      await ensurePortalCapture(lease);
      if (pending || preparingOffer) return null;
      const result = await requestHost({ id: randomUUID(), op: 'frame', lease }, 2000);
      return encodeNativeRelayFrame(typeof result === 'string' ? result : null, (jpeg) =>
        nativeImage.createFromBuffer(jpeg),
      );
    }
    // offer() cancels the previous read before acquiring the capture owner.
    // Leave its required first frame uncontested; relay polling resumes afterwards.
    if (preparingOffer) return null;
    // Compatibility viewers must also wake/capture without waiting for
    // Chromium's thumbnail enumeration, which may hang on a sleeping display.
    const handoff = lease ? remoteDesktop.handoffWindow(lease) : null;
    if (handoff && process.platform !== 'darwin') throw new Error('DESKTOP_HANDOFF_UNAVAILABLE');
    if (process.platform === 'darwin' || windowsAvailable) {
      // A 代输入 lease reads only its window (the window stream needs the overlay mode).
      if (!videoLease) nativeCapture.setWindow(handoff?.windowId ?? null);
      const frame = await nativeCapture.frame(
        displayId,
        Boolean(handoff) || cursorOverlay === true,
        nativeSettings,
      );
      return encodeNativeRelayFrame(frame, (jpeg) => nativeImage.createFromBuffer(jpeg));
    }
    if (cursorOverlay === true && (await x11CursorCapture(displayId))) {
      const frame = await nativeCapture.frame(displayId, true, nativeSettings);
      // A failed helper falls back to the screenshot below, pointer included,
      // unless local-only privacy masks or overlays are up.
      if (frame) return encodeNativeRelayFrame(frame, (jpeg) => nativeImage.createFromBuffer(jpeg));
    }
    if (process.platform === 'linux' && (privacyExcluded.length || awayExcluded.length)) {
      // Never fall back to Chromium's screenshot while X11 privacy masks are active;
      // the root thumbnail would expose the local blackout masks to the remote viewer.
      // A pointer-less request still reads the mask-excluded native frame.
      if (cursorOverlay !== true && (await x11CursorCapture(displayId))) {
        const frame = await nativeCapture.frame(displayId, false, nativeSettings);
        if (frame) return encodeNativeRelayFrame(frame, (jpeg) => nativeImage.createFromBuffer(jpeg));
      }
      return null;
    }
    if (process.platform === 'linux' && overlayExcluded.length) {
      // The screenshot would contain the local-only overlay: remove it first.
      x11LocalCapture = false;
      syncControlledOverlay();
      return null;
    }
    const available = await sources(true).catch((error) => {
      if (error instanceof Error && error.message === 'DESKTOP_VIDEO_TIMEOUT') return [];
      throw error;
    });
    const source = desktopCaptureSource(available, displayId, screen.getAllDisplays());
    return source ? encodeDesktopFrame(source.thumbnail) : null;
  },
  clipboard: (action, text, isCurrent, options) =>
    transferDesktopClipboard(action, text, isCurrent, (events) => input.input(events), options),
  clipboardContent: (action, content, isCurrent, options) =>
    transferDesktopClipboardContent(
      action,
      content,
      isCurrent,
      (events) => input.input(events),
      options,
    ),
  // Poll counters even for nonportable items; the content read owns format validation.
  clipboardVersion: () => clipboardCounter.read(),
  stopClipboardVersion: () => clipboardCounter.stop(),
  privacyScreen: async (enabled, current) => {
    if (process.platform === 'linux' && !isX11Desktop()) return linuxPrivacy.set(enabled, current);
    if (process.platform === 'linux') {
      if (enabled && (!x11LocalCapture || !(await supportsX11PrivacyScreen())))
        throw new Error('DESKTOP_PRIVACY_UNAVAILABLE');
    } else if (!supportsNativePrivacyScreen()) {
      throw new Error('DESKTOP_PRIVACY_UNAVAILABLE');
    }
    // The masks replace the overlay: remove it before they appear, restore it
    // after they are gone, so the privacy filter only ever covers masks.
    if (enabled) {
      privacyRequested = true;
      syncControlledOverlay();
    }
    let restoreOverlay = !enabled;
    try {
      await setPrivacyScreen(enabled, current);
    } catch (error) {
      restoreOverlay = true;
      throw error;
    } finally {
      // A newer privacy request or the lease teardown owns the flag otherwise.
      if (restoreOverlay && current()) {
        privacyRequested = false;
        syncControlledOverlay();
      }
    }
  },
  stopPrivacyScreen: () => {
    privacyScreen.stop();
    linuxPrivacy.stopSession();
    privacyRequested = false;
    // Called from inside lease teardown; read controller state afterwards.
    queueMicrotask(syncControlledOverlay);
  },
  windowAction: (action, id, display, current) => {
    if (!nativeWayland()) throw new Error('DESKTOP_INPUT_UNSUPPORTED');
    return linuxWindows.request(action, id, display, current);
  },
  stopWindowActions: () => linuxWindows.stop(),
  hostMute: async (enabled) => {
    if (process.platform === 'linux') return linuxMute.set(enabled);
    if (enabled) await systemAudioMuteGuard.mute('remote-desktop');
    else await systemAudioMuteGuard.restore('remote-desktop');
  },
  stopHostMute: () =>
    process.platform === 'linux'
      ? linuxMute.set(false)
      : systemAudioMuteGuard.restore('remote-desktop'),
  viewerHidden: setViewerHidden,
  videoBackground: setVideoBackground,
  editableAt: process.platform === 'darwin' ? isEditableDesktopPoint : undefined,
  displayModes: readDesktopDisplayModes,
  displayPresent: async (displayId) => {
    if (gnomeWayland())
      return (await gnomeMonitors()).some((m) => gnomeDisplay(m).id === displayId);
    if (nativeWayland()) {
      const monitors = await linuxMonitors();
      return displayId === WAYLAND_DISPLAY_ID
        ? monitors.length === 1
        : monitors.some((m) => linuxDisplay(m).id === displayId);
    }
    const present = screen.getAllDisplays().some((display) => String(display.id) === displayId);
    if (!present) clearSavedX11DisplayMode(displayId);
    return present;
  },
  resolution: async (displayId, modeId, beforeChange, expected) => {
    await setDesktopDisplayMode(displayId, modeId, beforeChange, false, Boolean(expected));
    if (nativeWayland()) await waitForLinuxDisplay(displayId, expected, beforeChange);
    else if (gnomeWayland()) {
      if (expected) await waitForGnomeDisplay(displayId, expected, beforeChange);
    } else if (expected)
      await waitForDisplayRestore(displayId, expected, beforeChange, (displays) =>
        // Restoration may retire an unplugged monitor; selection must not
        // publish usable geometry for a monitor that no longer exists.
        displays.some((display) => String(display.id) === displayId),
      );
  },
  restoreResolution: async (displayId, modeId, beforeChange, expected) => {
    await setDesktopDisplayMode(displayId, modeId, beforeChange, true);
    if (nativeWayland()) await waitForLinuxDisplay(displayId, expected, beforeChange);
    else if (gnomeWayland()) await waitForGnomeDisplay(displayId, expected, beforeChange);
    else await waitForDisplayRestore(displayId, expected, beforeChange);
  },
  createViewerDisplay,
  ...(process.platform === 'darwin' ? handoffWindowDeps() : {}),
  ...liveScreenDeps(),
  startInput: async (displayId, window) => {
    // A portal-selected window is not the whole compositor coordinate space.
    // Never allow a forged control request to drive that view-only fallback.
    if (process.platform === 'linux' && !(await linuxInputSupported()))
      throw new Error('DESKTOP_INPUT_UNSUPPORTED');
    if (window) await input.start(displayId, { windowId: window.windowId, pid: window.pid });
    else await input.start(displayId);
  },
  input: (events) => {
    // The controller admits touches and buttons only on a live screen lease.
    if (liveSession) {
      liveSession.input(events);
      return;
    }
    try {
      return input.input(events);
    } catch (error) {
      // The input host refused before injecting anything (helper gone, or this
      // lease's display is unavailable). Release control so the host and the
      // viewer agree, and so taking control again genuinely restarts the
      // helper instead of being skipped as "already controlling".
      void remoteDesktop.releaseControl(true);
      throw error;
    }
  },
  stopInput: () => {
    input.stop();
    liveSession?.release();
  },
  releaseInput: () => input.release(),
  pauseVideo,
  resumeVideo,
  // Windows locking is implemented but off until verified on Windows hardware.
  ...(process.platform === 'darwin' ||
  (process.platform === 'win32' && WINDOWS_PRIVACY_SCREEN_ENABLED) ||
  process.platform === 'linux'
    ? {
        lockScreen: async (isCurrent: () => boolean, signal: AbortSignal) => {
          await input.release();
          await lockDesktopScreen(isCurrent, signal);
        },
      }
    : {}),
  ...(supportsRemoteExitPrivacy() ? { coverLockFailure: coverDesktopLockFailure } : {}),
  // Idle viewers follow this computer's own away time (docs/product-rules/privacy-screen.md).
  ...(supportsRemoteExitPrivacy() || nativeWayland()
    ? {
        // Checked per call: Hyprland's backend becomes available asynchronously.
        hostIdle: () => (!privacyScreenAvailable() ? null : {
            // Before the away guard reads the system times, use its own fallback.
            awayAfterMs: hostAwayAfterMs() ?? 10 * 60_000,
            keepWhileWorking: privacyScreenEnabled() && displayNeededForWork(),
          }),
        exitCoverUp: () => isAwayCoverUp() || linuxPrivacy.inputShielded,
        // Every protected end covers wherever a privacy screen exists, whatever this
        // computer's own setting; that setting only decides whether the display stays awake.
        exitProtection: (): 'privacy-screen' | 'lock' | undefined =>
          privacyScreenAvailable() ? 'privacy-screen' : undefined,
      }
    : {}),
  ...(supportsRemoteExitPrivacy() || nativeWayland()
    ? {
        protectOnExit: async (isCurrent: () => boolean, signal: AbortSignal) => {
          await input.release();
          if (!isCurrent() || signal.aborted) throw new Error('DESKTOP_LEASE_EXPIRED');
          try {
            // A remote session ending is not someone here leaving the privacy screen: cover,
            // even with 「用隐私屏代替锁屏」 off (the system's own sleep and lock then apply).
            if (process.platform === 'linux') await linuxPrivacy.coverOnExit(isCurrent);
            else await coverRemoteDesktopExit();
            return 'covered';
          } catch (error) {
            log.warn('Exit privacy cover unavailable; falling back to screen lock', error);
            await lockDesktopScreen(isCurrent, signal);
          }
        },
      }
    : {}),
  offer,
  ice,
  stopVideo,
  changed: () => {
    // Applies to the viewer lease, not the global remote-control preference.
    // All supported Electron platforms release this assertion on disconnect.
    if (remoteDesktop.state && displayAwake === null)
      displayAwake = powerSaveBlocker.start('prevent-display-sleep');
    else if (!remoteDesktop.state && displayAwake !== null) {
      powerSaveBlocker.stop(displayAwake);
      displayAwake = null;
    }
    if (!remoteDesktop.state) stopGnomeClipboard();
    syncControlledOverlay();
  },
});

let disposeRemoteDesktopPowerListeners: (() => void) | null = null;

export function registerRemoteDesktopIpc(
  isVoiceInputOwner?: Parameters<typeof denyAppDesktopCapture>[1],
  controllers?: RemoteDesktopControllerDirectory,
  liveScreens?: () => LiveScreenProvider,
  readPendingInteractionCount?: () => number,
): void {
  controllerDirectory = controllers ?? null;
  liveScreenProvider = liveScreens ?? null;
  pendingInteractionCountReader = readPendingInteractionCount ?? null;
  denyAppDesktopCapture(session.defaultSession, isVoiceInputOwner);
  const timer = setInterval(() => {
    remoteDesktop.tick();
    // Device names can arrive after the lease starts (presence refresh).
    syncControlledOverlay();
  }, 1000);
  timer.unref();
  onQuit('remote-desktop-clipboard', stopLinuxClipboardWriter);
  onQuit('remote-desktop-stop', () => {
    clearInterval(timer);
    disposeRemoteDesktopPowerListeners?.();
    disposeRemoteDesktopPowerListeners = null;
    permissions.dismiss();
    remoteDesktop.stop(undefined, undefined, 'shutdown');
    flushPendingCaptureDestroys();
  });
  onQuit('linux-privacy-lock', () => linuxPrivacy.lockOnExit(), 'async');
  onQuit('remote-desktop-restore', () => remoteDesktop.stopAndRestore(), 'async');
  const linuxLayoutChanged = () => {
    if (remoteDesktop.changingDisplay || !remoteDesktop.displayId || liveSession) return;
    if (isX11Desktop()) {
      // Another monitor moving changes the X root origin too. Drop queued input,
      // and restart root capture so its next frame uses the new rectangle.
      void remoteDesktop.releaseControl();
      nativeCapture.stop();
      return;
    }
    if (gnomeWayland()) {
      const generation = offerGeneration,
        id = remoteDesktop.displayId;
      // The input stream and capture size are bound at start; rebuild both.
      void remoteDesktop.releaseControl();
      nativeCapture.stop();
      void gnomeMonitor(id)
        .then((monitor) => {
          if (generation !== offerGeneration || remoteDesktop.changingDisplay) return;
          const display = gnomeDisplay(monitor);
          if (!remoteDesktop.displayGeometryMatches(id, display.width, display.height))
            remoteDesktop.stop(undefined, undefined, 'display-changed');
        })
        .catch(() => {
          if (generation === offerGeneration && !remoteDesktop.changingDisplay)
            remoteDesktop.stop(undefined, undefined, 'display-failed');
        });
      return;
    }
    if (!nativeWayland()) return;
    const generation = offerGeneration,
      id = remoteDesktop.displayId;
    // The virtual pointer covers the entire layout: even another output moving
    // invalidates its mapping. Release input immediately while checking geometry.
    remoteDesktop.releaseControl();
    void linuxMonitor(id)
      .then((monitor) => {
        if (generation !== offerGeneration || remoteDesktop.changingDisplay) return;
        const display = linuxDisplay(monitor);
        if (!remoteDesktop.displayGeometryMatches(id, display.width, display.height))
          remoteDesktop.stop(undefined, undefined, 'display-changed');
      })
      .catch(() => {
        if (generation === offerGeneration && !remoteDesktop.changingDisplay)
          remoteDesktop.stop(undefined, undefined, 'display-failed');
      });
  };
  screen.on('display-removed', (_event, display) => {
    clearX11CaptureDisplayCache();
    linuxLayoutChanged();
    if (remoteDesktop.changingDisplay) return;
    if (String(display.id) === remoteDesktop.displayId)
      remoteDesktop.stop(undefined, undefined, 'display-changed');
  });
  screen.on('display-added', () => {
    clearX11CaptureDisplayCache();
    linuxLayoutChanged();
    // A new screen invalidates mask coverage, not the selected capture geometry: cover it
    // too (masks still being prepared finish first). Only a screen that cannot be covered
    // ends the lease, protected like any other end.
    if (privacyScreen.active && !remoteDesktop.changingDisplay)
      void privacyScreen.extend().catch((error) => {
        console.warn('[remote-desktop] privacy masks could not cover a new display', error);
        if (privacyScreen.active && !remoteDesktop.changingDisplay)
          remoteDesktop.stop(undefined, undefined, 'display-changed');
      });
  });
  screen.on('display-metrics-changed', (_event, display, metrics) => {
    if (
      metrics.some(
        (metric) => metric === 'bounds' || metric === 'scaleFactor' || metric === 'rotation',
      )
    ) {
      clearX11CaptureDisplayCache();
      linuxLayoutChanged();
    }
    if (remoteDesktop.changingDisplay) return;
    // Managed resolution changes can deliver scaleFactor after preparation
    // finishes. Matching logical geometry keeps input coordinates valid;
    // rotation still invalidates the lease, even for an unchanged size.
    if (
      String(display.id) === remoteDesktop.displayId &&
      !(
        metrics.every(
          (metric) => metric === 'bounds' || metric === 'workArea' || metric === 'scaleFactor',
        ) &&
        remoteDesktop.displayGeometryMatches(
          String(display.id),
          display.size.width,
          display.size.height,
        )
      ) &&
      metrics.some(
        (metric) => metric === 'bounds' || metric === 'scaleFactor' || metric === 'rotation',
      )
    )
      remoteDesktop.stop(undefined, undefined, 'display-changed');
  });
  const sessionChanged = (unlock = false) => {
    const transition = ++sessionTransition;
    nativeCapture.stop(); // do not retain pixels from the previous OS session state
    clearX11CaptureDisplayCache();
    // ScreenCaptureKit rejects content queries while macOS is still switching
    // login state; restarting capture in that window fails the helper (code 5).
    if (unlock && process.platform === 'darwin')
      nativeCapture.deferRestart(UNLOCK_CAPTURE_SETTLE_MS);
    hyprlandCapture.stop();
    linuxAudioLock?.invalidate();
    linuxAudio.stop(); // Clear buffered PCM as well as pixels across lock transitions.
    stopGnomeClipboard();
    if (remoteDesktop.state?.controlling) {
      try {
        // A live screen lease never starts the desktop input helper.
        if (liveSession) liveSession.release();
        else input.input([{ kind: 'release' }]);
      } catch {
        remoteDesktop.stop(undefined, undefined, 'input-failed');
      }
    }
    if (
      videoLease &&
      (nativeDisplay || (nativeSettings?.audio && nativeAudioActive)) &&
      host &&
      !host.isDestroyed()
    )
      host.send(DESKTOP_LOCAL.COMMAND, {
        id: randomUUID(),
        op: 'capture-reset',
        lease: videoLease,
      } satisfies DesktopHostCommand);
    const lease = videoLease;
    const generation = offerGeneration;
    const owner = host;
    if (unlock && lease && nativeSettings?.audio && linuxAudioLock) {
      void linuxAudioLock.check();
    } else if (unlock && lease && nativeSettings?.audio && nativeWayland()) {
      void isLinuxDesktopUnlocked()
        .then((unlocked) => {
          if (
            !unlocked ||
            transition !== sessionTransition ||
            generation !== offerGeneration ||
            lease !== videoLease ||
            !remoteDesktop.hasLease(lease) ||
            owner !== host ||
            !owner ||
            owner.isDestroyed()
          )
            return;
          linuxAudio.start();
          owner.send(DESKTOP_LOCAL.COMMAND, {
            id: randomUUID(),
            op: 'capture-reset',
            lease,
            nativeAudio: true,
          } satisfies DesktopHostCommand);
        })
        .catch(() => {});
    }
  };
  disposeRemoteDesktopPowerListeners?.();
  const stopLockScreen = onPowerMonitorEvent('lock-screen', () => sessionChanged());
  const stopUnlockScreen = onPowerMonitorEvent('unlock-screen', () => {
    sessionChanged(true);
    void linuxWindows.unlock().catch(() => {});
  });
  disposeRemoteDesktopPowerListeners = () => {
    stopLockScreen();
    stopUnlockScreen();
  };
  ipcMain.handle(DESKTOP_LOCAL.NATIVE_FRAME, async (event, lease: unknown, keyframe: unknown) => {
    captureWindow.assertSender(event);
    if (
      event.sender !== host ||
      typeof lease !== 'string' ||
      lease !== videoLease ||
      !nativeDisplay ||
      !remoteDesktop.hasLease(lease)
    )
      throwIpcError('PERMISSION_DENIED', 'Invalid desktop capture lease');
    // Frames from the previous display geometry must not reach the held stream.
    if (videoPaused) return null;
    const generation = offerGeneration;
    const jpeg = await (
      nativeWayland()
        ? hyprlandCapture.frame(nativeDisplay, nativeOverlay, nativeSettings)
        : typeof keyframe === 'boolean'
          ? nativeCapture.frame(nativeDisplay, nativeOverlay, nativeSettings, { unchanged: true, keyframe })
          : nativeCapture.frame(nativeDisplay, nativeOverlay, nativeSettings)
    ).catch(() => null);
    if (generation !== offerGeneration || !remoteDesktop.hasLease(lease)) return null;
    return jpeg;
  });
  ipcMain.handle(DESKTOP_LOCAL.NATIVE_AUDIO, async (event, lease: unknown) => {
    captureWindow.assertSender(event);
    if (
      event.sender !== host ||
      typeof lease !== 'string' ||
      lease !== videoLease ||
      !remoteDesktop.hasLease(lease) ||
      !nativeSettings?.audio ||
      !nativeAudioActive
    )
      throwIpcError('PERMISSION_DENIED', 'Invalid desktop audio lease');
    try {
      const generation = offerGeneration;
      const transition = sessionTransition;
      const unlocked = linuxAudioLock
        ? await linuxAudioLock.check()
        : nativeWayland() && (await isLinuxDesktopUnlocked());
      // A late check must not read or stop a replacement capture's audio.
      if (
        transition !== sessionTransition ||
        generation !== offerGeneration ||
        lease !== videoLease ||
        !remoteDesktop.hasLease(lease)
      )
        throw new Error('DESKTOP_LEASE_EXPIRED');
      if (!unlocked) {
        linuxAudio.stop();
        throw new Error('DESKTOP_LOCKED');
      }
      return linuxAudio.read();
    } catch {
      throwIpcError('PERMISSION_DENIED', 'Desktop audio unavailable');
    }
  });
  ipcMain.handle(
    DESKTOP_LOCAL.LIVE_SCREEN_FRAMES,
    async (event, lease: unknown, keyframe: unknown) => {
      captureWindow.assertSender(event);
      const session = liveSession;
      if (
        event.sender !== host ||
        typeof lease !== 'string' ||
        lease !== videoLease ||
        typeof keyframe !== 'boolean' ||
        !session ||
        !remoteDesktop.liveScreen(lease)
      )
        throwIpcError('PERMISSION_DENIED', 'Invalid live screen lease');
      const messages = await session.pull(1000, keyframe);
      if (liveSession !== session || lease !== videoLease) return null;
      return messages;
    },
  );
  ipcMain.handle(DESKTOP_LOCAL.VIEW_HEARTBEAT, (event, lease: unknown) => {
    captureWindow.assertSender(event);
    if (event.sender !== host || typeof lease !== 'string' || lease !== videoLease)
      throwIpcError('PERMISSION_DENIED', 'Invalid desktop viewer heartbeat');
    remoteDesktop.viewHeartbeat(lease);
  });
  ipcMain.handle(DESKTOP_LOCAL.DIAGNOSTIC, (event, lease: unknown, entry: unknown) => {
    captureWindow.assertSender(event);
    if (event.sender !== host || typeof lease !== 'string' || lease !== videoLease)
      throwIpcError('PERMISSION_DENIED', 'Invalid desktop host diagnostic');
    const parsed = parseDesktopHostDiagnostic(entry);
    if (!parsed) throwIpcError('INVALID_PARAMS', 'Invalid desktop host diagnostic');
    if (parsed.event === 'route') {
      const { event: _event, ...fields } = parsed;
      log.info('remote-desktop host route', fields);
    } else if (parsed.event === 'state') {
      const { event: _event, ...fields } = parsed;
      log.info('remote-desktop host state', fields);
    } else {
      const { event: _event, ...fields } = parsed;
      log.info('remote-desktop host ice-error', fields);
    }
  });
  ipcMain.handle(DESKTOP_LOCAL.STATE, async (event, checkWindowsSupport: unknown) => {
    assertTrustedAppRendererEvent(event);
    if (checkWindowsSupport !== undefined && typeof checkWindowsSupport !== 'boolean')
      throwIpcError('INVALID_PARAMS', 'Invalid Windows support status request');
    const enabled = readDeviceLinkSettings().remoteDesktopEnabled;
    const bridge = getActiveRemoteDaemonBridge();
    const active = bridge?.isConnected ? bridge.currentRemoteDesktop : null;
    return {
      enabled,
      permissionGuide: permissions.guideOpen,
      ...(active?.lease ? { daemonSession: active.controlling ? 'controlling' : 'viewing' } : {}),
      ...(enabled && checkWindowsSupport === true
        ? { windowsSupport: await readWindowsDesktopSupport() }
        : {}),
    };
  });
  let windowsSetupBusy = false;
  ipcMain.handle(DESKTOP_LOCAL.WINDOWS_SUPPORT, async (event, enabled: unknown) => {
    assertTrustedAppRendererEvent(event);
    if (process.platform !== 'win32' || typeof enabled !== 'boolean')
      throwIpcError('INVALID_PARAMS', 'Invalid Windows desktop support request');
    if (event.sender !== getDeepLinkMainWindow()?.webContents || windowsSetupBusy)
      throwIpcError('PERMISSION_DENIED', 'Windows desktop setup unavailable');
    windowsSetupBusy = true;
    remoteDesktop.stop(undefined, undefined, 'disabled');
    try {
      await configureWindowsDesktopSupport(enabled);
    } catch (error) {
      // Carry the helper's step code so settings can name the failed step.
      // It holds no path or account name, only a fixed code and OS number.
      const detail = error instanceof WindowsDesktopSetupError ? error.detail : undefined;
      throwIpcError('PERMISSION_DENIED', detail ?? 'Windows desktop support setup failed');
    } finally {
      windowsSetupBusy = false;
    }
    windowsAvailable = enabled;
  });
  ipcMain.handle(DESKTOP_LOCAL.ENABLE, async (event, enabled: unknown) => {
    assertTrustedAppRendererEvent(event);
    if (typeof enabled !== 'boolean') throwIpcError('INVALID_PARAMS', 'Invalid desktop setting');
    await writeDeviceLinkSetting('remoteDesktopEnabled', enabled);
    controllerDirectory?.notifyRemoteDesktopEnabled?.(enabled);
    if (!enabled) {
      remoteDesktop.stop(undefined, undefined, 'disabled');
      permissions.dismiss();
    } else {
      await permissions.showIfNeeded(() => readDeviceLinkSettings().remoteDesktopEnabled);
    }
  });
  ipcMain.handle(DESKTOP_LOCAL.PERMISSIONS, async (event) => {
    assertTrustedAppRendererEvent(event);
    const status = await permissions.read();
    // Finder can distinguish identically named official and personal installs.
    // Never attach this local path to device-link permission replies.
    const bundle = macPermissionAppPath(process.platform, process.execPath);
    return {
      ...status,
      ...(bundle ? { appBundlePath: bundle } : {}),
      ...(status.accessibility === 'missing' && inputChosenAppsOnly ? { accessibilityChosenAppsOnly: true } : {}),
      separateWindowRetries: permissions.separateWindowRetries,
    };
  });
  ipcMain.handle(DESKTOP_LOCAL.OPEN_PERMISSION, (event, permission: unknown) => {
    assertTrustedAppRendererEvent(event);
    if (!isDesktopPermission(permission))
      throwIpcError('INVALID_PARAMS', 'Invalid desktop permission');
    return permissions.open(permission);
  });
  ipcMain.handle(DESKTOP_LOCAL.DISMISS_GUIDE, (event) => {
    assertTrustedAppRendererEvent(event);
    permissions.dismiss();
  });
  ipcMain.handle(DESKTOP_LOCAL.STOP, async (event) => {
    assertTrustedAppRendererEvent(event);
    const bridge = getActiveRemoteDaemonBridge();
    if (bridge?.isConnected) {
      const lease = bridge.currentRemoteDesktop?.lease;
      if (lease) await bridge.stopRemoteDesktopLease(lease);
      return;
    }
    remoteDesktop.stopByUser();
  });
  ipcMain.handle(DESKTOP_LOCAL.REGISTER, (event) => {
    captureWindow.registered(event);
    const owner = event.sender;
    owner.session.setDisplayMediaRequestHandler((request, callback) => {
      if (portalWayland()) {
        const lease = videoLease;
        if (
          !portalGrant ||
          portalSelecting === offerGeneration ||
          host !== owner ||
          request.frame !== owner.mainFrame ||
          !request.videoRequested ||
          request.audioRequested ||
          !lease ||
          !remoteDesktop.hasLease(lease)
        ) {
          callback({});
          return;
        }
        portalGrant = false;
        const generation = offerGeneration;
        portalSelecting = generation;
        void desktopCapturer
          .getSources({
            types: ['screen'],
            thumbnailSize: { width: 0, height: 0 },
            fetchWindowIcons: false,
          })
          .then((available) => {
            const source = selectPortalSource(available);
            if (
              source &&
              generation === offerGeneration &&
              host === owner &&
              !owner.isDestroyed() &&
              remoteDesktop.hasLease(lease)
            )
              callback({ video: source });
            else callback({});
          })
          .catch(() => {
            // The callback can itself throw if Chromium disposed the request.
            try {
              callback({});
            } catch {
              /* old capture process is already gone */
            }
          })
          .finally(() => {
            if (portalSelecting === generation) portalSelecting = null;
          });
        return;
      }
      const grant = captureGrant;
      if (
        !grant ||
        host !== owner ||
        request.frame !== owner.mainFrame ||
        !remoteDesktop.hasLease(grant.lease) ||
        videoLease !== grant.lease ||
        ((grant.used || pending?.op !== 'offer') && (!grant.audio || !request.audioRequested)) ||
        !request.videoRequested
      ) {
        callback({});
        return;
      }
      // Reuse only this screen/lease's audio-enabled grant, never a general
      // display picker grant. OS permission is checked on every capture.
      grant.used = true;
      if (--grant.remaining === 0) captureGrant = null;
      callback({
        video: grant.source,
        ...(grant.audio && request.audioRequested ? { audio: 'loopback' as const } : {}),
      });
    });
  });
  ipcMain.handle(DESKTOP_LOCAL.CAPTURE_STOP, (event) => {
    captureWindow.assertSender(event);
    remoteDesktop.stop(undefined, undefined, 'capture-stop');
  });
  ipcMain.handle(DESKTOP_LOCAL.REPLY, (event, id: unknown, sdp: unknown) => {
    captureWindow.assertSender(event);
    if (event.sender !== host || !pending || id !== pending.id)
      throwIpcError('PERMISSION_DENIED', 'Invalid desktop host reply');
    const request = pending;
    pending = null;
    clearTimeout(request.timer);
    try {
      if (
        sdp &&
        typeof sdp === 'object' &&
        'error' in sdp &&
        [
          'DESKTOP_AUDIO_UNAVAILABLE',
          'DESKTOP_VIDEO_UNAVAILABLE',
          'DESKTOP_VIDEO_TIMEOUT',
          'DESKTOP_VIDEO_STOPPED',
        ].includes(String(sdp.error))
      )
        throw new Error(String(sdp.error));
      if (request.op === 'offer' && typeof sdp === 'string' && sdp.length <= 64_000)
        request.resolve(sdp);
      else if (
        request.op === 'frame' &&
        wayland() &&
        (sdp === null ||
          (typeof sdp === 'string' &&
            sdp.length <= Math.ceil(REMOTE_DESKTOP_MAX_FRAME_BYTES / 3) * 4 &&
            /^[A-Za-z0-9+/]+={0,2}$/.test(sdp)))
      )
        request.resolve(sdp);
      else if (
        (request.op === 'display-swap' || request.op === 'viewer-hidden') &&
        typeof sdp === 'boolean'
      )
        request.resolve(sdp);
      else if (request.op === 'ice') {
        const result = parseDesktopIceReply(sdp);
        if (result.attemptId !== videoAttempt) throw new Error('DESKTOP_VIDEO_STOPPED');
        request.resolve(result);
      } else throw new Error('DESKTOP_VIDEO_UNAVAILABLE');
    } catch (error) {
      if (request.op === 'offer' && !portalWayland()) stopVideo();
      request.reject(error instanceof Error ? error : new Error('DESKTOP_VIDEO_UNAVAILABLE'));
    }
  });
  ipcMain.handle(
    DESKTOP_LOCAL.INPUT,
    (event, lease: unknown, sequence: unknown, events: unknown) => {
      captureWindow.assertSender(event);
      if (
        event.sender !== host ||
        lease !== videoLease ||
        typeof lease !== 'string' ||
        typeof sequence !== 'number'
      )
        throwIpcError('PERMISSION_DENIED', 'Invalid desktop host input');
      try {
        remoteDesktop.input(lease, sequence, events);
      } catch (error) {
        // PiP can revoke control before an in-flight input arrives. Drop that
        // input without closing the DataChannel that also carries view heartbeats.
        if (error instanceof Error && error.message === 'DESKTOP_VIEW_ONLY') return;
        throwIpcError('PERMISSION_DENIED', 'Desktop input rejected');
      }
    },
  );
  ipcMain.handle(
    DESKTOP_LOCAL.CHANNEL_REQUEST,
    async (event, lease: unknown, value: unknown): Promise<DesktopChannelResult> => {
      captureWindow.assertSender(event);
      if (event.sender !== host || typeof lease !== 'string' || lease !== videoLease)
        throwIpcError('PERMISSION_DENIED', 'Invalid desktop channel request');
      // Same authority as the relay path: the peer owning this lease, with the
      // settings and revocation checks of requestRemoteDesktop and the lease
      // check of the controller. Only small control operations ride here.
      try {
        const request = parseRemoteDesktopRequest(value);
        if (
          !('lease' in request) ||
          request.lease !== lease ||
          !isRemoteDesktopChannelRequest(request)
        )
          throw new Error('INVALID_REQUEST');
        const owner = remoteDesktop.state;
        if (!owner || !remoteDesktop.hasLease(lease)) throw new Error('DESKTOP_LEASE_EXPIRED');
        return { ok: true, result: await requestRemoteDesktop(owner.peer, request, 'media') };
      } catch (error) {
        // Business refusals are replies, not IPC failures: no error log per tap.
        return { ok: false, error: desktopErrorCode(error) };
      }
    },
  );
}

/** Stable code of a request failure; never forwards free-form messages. */
function desktopErrorCode(error: unknown): string {
  const message = error instanceof Error ? error.message : '';
  if (/^[A-Z][A-Z0-9_]{0,63}$/.test(message)) return message;
  return (
    message.match(/\b(?:DESKTOP|CREDENTIAL|REMOTE|ACCESS)_[A-Z_]{1,56}\b/)?.[0] ??
    'DESKTOP_REQUEST_FAILED'
  );
}

/**
 * Hyprland's automatic privacy screen (docs/product-rules/privacy-screen.md): with
 * 「用隐私屏代替锁屏」 on and the session unlocked, keep the display awake (even with no
 * running task) and, once nobody has touched this computer for its away time (the
 * compositor's idle time), adopt the same persistent compositor cover a remote exit uses.
 * Touching it locks through the compositor. Any lock/prepare/idle failure releases the
 * display so the OS can lock by itself. Not verified on a real Hyprland session yet.
 */
export function startLinuxAwayCover(): void {
  if (process.platform !== 'linux' || !nativeWayland()) return;
  const awayCover = new LinuxAwayCoverController({
    enabled: privacyScreenEnabled,
    coverActive: () => linuxPrivacy.active,
    remoteSessionActive: () => Boolean(remoteDesktop.state),
    isUnlocked: isLinuxDesktopUnlocked,
    prepare: () => prepareLinuxPrivacy(() => true, true),
    readIdleMs: readLinuxPhysicalIdleMs,
    awayAfterMs: () => hostAwayAfterMs() ?? 10 * 60_000,
    cover: () => linuxPrivacy.coverOnExit(() => true),
    keepAwake: setLinuxAwayAwake,
    now: Date.now,
    onError: (error) => log.warn('Hyprland away cover unavailable', error),
  });
  void supportsLinuxPrivacy().then((available) => {
    setLinuxPrivacyAvailable(available);
    if (!available) return;
    const timer = setInterval(() => void awayCover.tick(), 2000);
    timer.unref();
    onQuit('linux-away-cover', () => clearInterval(timer));
  });
}
