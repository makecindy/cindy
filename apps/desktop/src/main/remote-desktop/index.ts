import { supportsX11Clipboard } from './linuxX11Clipboard';
import { linuxX11Modes } from './linuxX11Modes';
import { readLinuxInputSupport } from './linuxInputHost';
import { getInstanceConfig } from '../instance-runtime/config.js';
import {
  app,
  clipboard,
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
import path from 'node:path';
import { resolveAttachedServiceProfile } from '../attachedClientDataCore.js';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readdirSync } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { release as osRelease } from 'node:os';
import { createLogger } from '../logger';
import { onPowerMonitorEvent } from '../powerMonitorHub.js';
import { loadDesktopVideoIceConfig } from './iceConfig';
import { remoteCredentialHost } from './credentialHost';
import {
  desktopPermissionReady,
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
import { createStandbyRemoteDesktopRouter } from './standbyRouting';
import {
  DESKTOP_LOCAL,
  DESKTOP_AUDIO_RETRY_MS,
  type DesktopHostCommand,
  type DesktopChannelResult,
  type DesktopHostReply,
  type WindowsDesktopSupport,
} from '../../shared/remoteDesktop';
import { desktopVideoProfile } from '../../shared/remoteDesktopQuality';
import {
  desktopDiagnosticCode,
  parseDesktopHostDiagnostic,
} from '../../shared/remoteDesktopDiagnostics';
import { assertTrustedAppRendererEvent } from '../security/trustedAppRenderer';
import { DesktopCaptureWindow } from './captureWindow';
import { denyAppDesktopCapture } from './capturePermissions';
import { readDeviceLinkSettings, writeDeviceLinkSetting } from '../device-link/settings-store.desktop';
import { throwIpcError } from '../utils/ipcValidate';
import { RemoteDesktopController, type DesktopControllerDeps, type DesktopOfferIceContext } from './controller';
import { getInputHandoffService } from '../input-handoff/service';
import { dropCoordinates, resolveDropFolder } from './desktopDropTargetCore';
import { desktopFileClipboard, fileClipboardSupported } from './fileClipboardCore';
import { DesktopFileHost } from './desktopFilesTransportCore';
import { resolveExplorerView } from './windowsExplorerFiles';
import { ClipboardCounter } from './clipboardCounter';
import { onQuit } from '../lifecycle';
import {
  viewerDisplayDeps,
  viewerDisplaySupported,
  waitForDisplayRestore,
} from './viewerDisplay';
import { desktopCaptureSource, desktopDisplayList, enumerateDesktopSources } from './captureSource';
import {
  isWaylandDesktop,
  WAYLAND_DISPLAY_ID,
  selectPortalSource,
  waylandDesktopSize,
  xwaylandSessionEvidence,
} from './waylandCapture';
import { encodeDesktopFrame, encodeNativeRelayFrame } from './frame';
import {
  desktopClipboardCanClear,
  desktopClipboardEmptyIsCleared,
  transferDesktopClipboard,
  transferDesktopClipboardContent,
} from './clipboard';
import {
  NativeDesktopCapture,
  clearX11CaptureDisplayCache,
  macCaptureServicesReady,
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
import {
  authorizeKdeDesktop,
  isKdeWaylandSession,
  kdeDesktopAuthorized,
  kdeDesktopReady,
  kdeDisplay,
  kdeMonitor,
  kdeMonitors,
  onKdeUserStopped,
  openKdeStream,
  readKdeDesktopSupport,
  resetKdeSession,
} from './kdeDesktop';
import { LinuxDesktopMute, supportsLinuxMute } from './linuxMute';
import { readLinuxX11PrivacyInputSupport } from './privacyInput';
import { PrivacyScreen } from './privacyScreen';
import { setLocalPrivacyScreenActive } from './privacyScreenPresence';
import {
  WindowsSessionPrivacy,
  windowsPrivacyStartEnabled,
} from '../../../../remote-daemon/src/platform/windowsPrivacy.js';
import {
  coverDesktopLockFailure,
  coverRemoteDesktopExit,
  displayNeededForWork,
  hostAwayAfterMs,
  isAwayCoverUp,
  notifyLinuxAwayFailure,
  privacyScreenAvailable,
  privacyScreenEnabled,
  setLinuxAwayBackgroundFailure,
  setLinuxPrivacyAvailable,
  supportsRemoteExitPrivacy,
  WINDOWS_PRIVACY_SCREEN_ENABLED,
} from './awayGuardService';
import { ControlledOverlay } from './controlledOverlay';
import {
  hasLinuxScreenLocker,
  LinuxAwayCoverController,
  LinuxPrivacyScreen,
  prepareLinuxPrivacy,
  readLinuxPhysicalIdleMs,
  supportsLinuxPrivacy,
} from './linuxPrivacy';
import { LinuxWindowActions, supportsOmarchyMenu } from './linuxWindowActions';
import { bindWindowsMuteHelper, systemAudioMuteGuard } from '../voice-input/SystemAudioMuteGuard.js';
import {
  readWindowsDesktopSupport,
  readWindowsDesktopRegistration,
  configureWindowsDesktopSupport,
  prepareWindowsGpuCapture,
  WindowsDesktopSetupError,
} from './windowsHost';
import { WindowsGpuCapture, gpuCaptureEnabled } from './gpuCapture';
import {
  DesktopInputHost,
  clearSavedWindowsDisplayMode,
  clearSavedX11DisplayMode,
  readDesktopDisplayModes,
  isEditableDesktopPoint,
  setDesktopDisplayMode,
  waitForWindowsDisplay,
  windowsDisplayModesAvailable,
  windowsPhysicalRectForDisplay,
  readDesktopInputAccess,
  resolveDesktopInputBinary,
  readDesktopLockState,
  lockDesktopScreen,
  requestDesktopInputPermission,
} from './inputHost';
import { WINDOWS_DISPLAY_RECT_TOLERANCE } from './windowsDisplayModesCore';
import { getDeepLinkMainWindow } from '../deepLink';
import { getActiveRemoteDaemonBridge } from '../remote-daemon-bridge/index.desktop.js';
import type { StandbyServiceView } from './hostStandbyCore.js';
import { RemoteDesktopPermissionsService } from './permissions';
import { STANDBY_APP_ICON, StandbyPermissionGuide, standbyAppName } from './standbyGuide.js';
import { resolvePreferredSystemLocale } from '../../shared/locale.js';
import { LiveScreenRetirement, LiveScreenSession, type LiveScreenProvider } from './liveScreen';
import {
  MAC_ACCESSIBILITY_SETTINGS_URL,
  MAC_SCREEN_RECORDING_SETTINGS_URL,
} from '../computer-permission-guide/request';

const log = createLogger('remote-desktop');
const runMacOpen = promisify(execFile);

let hostStandby: StandbyServiceView | null = null;
export function setHostRemoteDesktopService(service: StandbyServiceView): void { hostStandby = service; }
const standbyService = (): StandbyServiceView | null => getActiveRemoteDaemonBridge() ?? hostStandby;
const standbyOwnsMacPermissions = (service: StandbyServiceView | null): service is StandbyServiceView =>
  process.platform === 'darwin' && service !== null && (service === hostStandby || service.isDesktopStandby);

const standbyGuide = new StandbyPermissionGuide();
const permissionLanguages = () => app.getPreferredSystemLanguages?.() ?? [];
let inputChosenAppsOnly = false;
const permissions = new RemoteDesktopPermissionsService({
  get required() {
    return process.platform === 'darwin' || kdeWayland();
  },
  requestOnly: () => kdeWayland(),
  screen: () => {
    if (kdeWayland()) return kdeDesktopAuthorized() ? 'granted' : 'missing';
    const status = systemPreferences.getMediaAccessStatus('screen');
    return status === 'granted' ? 'granted' : status === 'unknown' ? 'unknown' : 'missing';
  },
  accessibility: async () => {
    if (kdeWayland()) return kdeDesktopAuthorized() ? 'granted' : 'missing';
    const access = await readDesktopInputAccess('postEvents');
    inputChosenAppsOnly = access.chosenAppsOnly === true;
    return access.status;
  },
  request: async (permission, isCurrent, signal) => {
    if (kdeWayland()) return authorizeKdeDesktop(signal);
    const service = standbyService();
    if (standbyOwnsMacPermissions(service)) {
      const access = await service.desktopPermissions().catch(() => null);
      if (!isCurrent() || signal.aborted || !access || service !== standbyService()) return false;
      return permission === 'screenRecording' ? access.capture : access.control;
    }
    if (permission === 'accessibility') return requestDesktopInputPermission(isCurrent, signal, 'postEvents');
    if (process.platform === 'darwin' && !(await macCaptureServicesReady())) return false;
    if (signal.aborted || !isCurrent()) return false;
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
      await runMacOpen('/usr/bin/open', ['-n', '-b', 'com.apple.systempreferences', url], { timeout: 5000 });
      return;
    }
    await shell.openExternal(url);
  },
  closeAccessory: () => standbyGuide.dismiss(),
  settingsOpened: permission => {
    const service = standbyService();
    if (process.platform !== 'darwin' || !service?.isDesktopStandby) return;
    void standbyGuide.open(permission, resolvePreferredSystemLocale(permissionLanguages()),
      () => readMacStandbyPermissions(service),
      () => service === standbyService() && service.isDesktopStandby && readDeviceLinkSettings().remoteDesktopEnabled,
      next => void permissions.open(next).catch(() => log.warn('remote desktop next permission unavailable')),
    ).catch(() => log.warn('remote desktop permission guide unavailable'));
  },
  showGuide: () => {
    const window = getDeepLinkMainWindow();
    if (window && !window.isDestroyed()) {
      if (window.isMinimized()) window.restore();
      window.show();
      window.focus();
    }
  },
  guideChanged: () => {
    const window = getDeepLinkMainWindow();
    if (window && !window.isDestroyed()) window.webContents.send(DESKTOP_LOCAL.GUIDE_CHANGED);
  },
});

async function readMacStandbyPermissions(
  service: StandbyServiceView,
  includeIcon = false,
) {
  const access = await service.desktopPermissions().catch(() => null);
  const appBundlePath = access ? path.join(resolveAttachedServiceProfile(app.getPath('userData')), 'remote-desktop-service',
    access.macSupervisor ? 'state' : 'current', 'CindyRemoteDaemon.app') : undefined;
  const resources = appBundlePath && (!access?.capture || !access.control)
    ? await readdir(path.join(appBundlePath, 'Contents', 'Resources')).catch(() => undefined)
    : undefined;
  const status = {
    screenRecording: access ? access.capture ? 'granted' : 'missing' : 'unknown',
    accessibility: access ? access.control ? 'granted' : 'missing' : 'unknown',
    ...(appBundlePath ? { appBundlePath } : {}),
    permissionAppName: standbyAppName(permissionLanguages(), resources),
    macSystemVersion: process.getSystemVersion?.() ?? osRelease(),
    separateWindowRetries: access?.capture && access.control ? [] : permissions.separateWindowRetries,
  } as const;
  return includeIcon && !resources?.includes(STANDBY_APP_ICON) ? withPermissionAppIcon(status) : status;
}

const permissionAppIcons = new Map<string, Promise<string | undefined>>();

async function withPermissionAppIcon<T extends { appBundlePath?: string; screenRecording: string; accessibility: string }>(status: T) {
  const bundle = status.appBundlePath;
  const needed = [status.screenRecording, status.accessibility].some(value => value === 'missing' || value === 'unknown');
  if (!bundle || !needed) return status;
  const info = await stat(path.join(bundle, 'Contents', 'Info.plist')).catch(() => null);
  if (!info) return status;
  const key = `${bundle}\0${info.mtimeMs}`;
  let icon = permissionAppIcons.get(key);
  if (!icon) {
    if (permissionAppIcons.size >= 4) permissionAppIcons.clear();
    icon = app.getFileIcon(bundle, { size: 'normal' })
      .then(image => (image.isEmpty() ? undefined : image.toDataURL()), () => undefined);
    permissionAppIcons.set(key, icon);
  }
  const permissionAppIcon = await icon;
  return permissionAppIcon ? { ...status, permissionAppIcon } : status;
}

export async function showMacStandbyPermissions(): Promise<void> {
  const service = standbyService();
  if (process.platform !== 'darwin' || !service?.isDesktopStandby) return;
  await permissions.showIfNeeded(
    () => service === standbyService() && service.isDesktopStandby && readDeviceLinkSettings().remoteDesktopEnabled,
    () => readMacStandbyPermissions(service),
  );
}

interface CaptureGrant {
  source: DesktopCapturerSource | null;
  lease: string;
  audio: boolean;
  remaining: number;
  used: boolean;
  restore?: boolean;
}

interface PendingHostRequest {
  id: string;
  op: 'offer' | 'ice' | 'frame' | 'display-swap' | 'viewer-hidden';
  resolve(result: DesktopHostReply): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
}

interface VideoSlot {
  captureWindow: DesktopCaptureWindow;
  nativeCapture: NativeDesktopCapture;
  hyprlandCapture: HyprlandCapture;
  gpuCapture: WindowsGpuCapture;
  host: WebContents | null;
  reservedLease: string | null;
  videoLease: string | null;
  portalReady: Promise<void> | null;
  portalGrant: boolean;
  portalSelecting: number | null;
  offerGeneration: number;
  nativeDisplay: string | null;
  nativeOverlay: boolean;
  hostUsingNativeVideo: boolean;
  nativeAudioActive: boolean;
  nativeSettings: RemoteDesktopVideoSettings | undefined;
  preparingOffer: boolean;
  videoAttempt: string | undefined;
  pending: PendingHostRequest | null;
  videoPaused: boolean;
  gpuDisplay: string | null;
  gpuOfferId: string | undefined;
  usingDisplayMedia: boolean;
  captureGrant: CaptureGrant | null;
  hostPeerActive: boolean;
  windowsFrameLockChecked: { lease: string; transition: number } | null;
}

const wayland = () => isWaylandDesktop(process.platform, process.env);
const slots = new Set<VideoSlot>();
const slotsByLease = new Map<string, VideoSlot>();
const retiringWindows = new Set<DesktopCaptureWindow>();
const displayMediaSessions = new WeakSet<Electron.Session>();

function createVideoSlot(isPrimary = false): VideoSlot {
  const slot: VideoSlot = {
    captureWindow: null as unknown as DesktopCaptureWindow,
    nativeCapture: new NativeDesktopCapture({
      encodeOnRequest: true,
      onUserStopped: () => {
        const activeLease = slot.videoLease ?? slot.reservedLease;
        if (activeLease ? remoteDesktop.hasLease(activeLease) : Boolean(remoteDesktop.state)) {
          remoteDesktop.stopByUser();
        }
      },
    }),
    hyprlandCapture: new HyprlandCapture(),
    gpuCapture: new WindowsGpuCapture(),
    host: null,
    reservedLease: null,
    videoLease: null,
    portalReady: null,
    portalGrant: false,
    portalSelecting: null,
    offerGeneration: 0,
    nativeDisplay: null,
    nativeOverlay: false,
    hostUsingNativeVideo: false,
    nativeAudioActive: false,
    nativeSettings: undefined,
    preparingOffer: false,
    videoAttempt: undefined,
    pending: null,
    videoPaused: false,
    gpuDisplay: null,
    gpuOfferId: undefined,
    usingDisplayMedia: false,
    captureGrant: null,
    hostPeerActive: false,
    windowsFrameLockChecked: null,
  };
  slot.captureWindow = new DesktopCaptureWindow(() => {
    stopSlotSession(slot, 'capture-exited');
  });
  if (!isPrimary) {
    const excluded = [...privacyExcluded, ...overlayExcluded, ...awayExcluded];
    if (excluded.length) slot.nativeCapture.setExcludedWindows(excluded);
  }
  slots.add(slot);
  return slot;
}

const primarySlot = createVideoSlot(true);

function reserveSlotLease(slot: VideoSlot, lease: string): void {
  if (
    slot.reservedLease &&
    slot.reservedLease !== lease &&
    slotsByLease.get(slot.reservedLease) === slot
  ) {
    slotsByLease.delete(slot.reservedLease);
  }
  slot.reservedLease = lease;
  slotsByLease.set(lease, slot);
}

function setSlotLease(slot: VideoSlot, lease: string | null): void {
  if (
    slot.videoLease &&
    slot.videoLease !== lease &&
    slotsByLease.get(slot.videoLease) === slot
  ) {
    slotsByLease.delete(slot.videoLease);
  }
  slot.videoLease = lease;
  if (lease) {
    reserveSlotLease(slot, lease);
  } else {
    slot.reservedLease = null;
  }
}

function stopSlotSession(slot: VideoSlot, reason: 'capture-exited' | 'capture-stop'): void {
  const activeLease = slot.videoLease ?? slot.reservedLease;
  if (activeLease) {
    if (typeof remoteDesktop.stopLeaseById === 'function') {
      remoteDesktop.stopLeaseById(activeLease, reason);
    } else {
      remoteDesktop.stop(undefined, undefined, reason);
    }
    return;
  }
  stopSlot(slot);
}

function slotForLease(lease: string, create = false): VideoSlot | null {
  const existing = slotsByLease.get(lease);
  if (existing) return existing;
  if (!create) return null;
  if (
    primarySlot.reservedLease === null &&
    primarySlot.videoLease === null &&
    !primarySlot.preparingOffer &&
    !primarySlot.host &&
    !primarySlot.pending
  ) {
    reserveSlotLease(primarySlot, lease);
    return primarySlot;
  }
  const slot = createVideoSlot(false);
  reserveSlotLease(slot, lease);
  return slot;
}

function findSlotForSender(sender: WebContents): VideoSlot {
  for (const slot of slots) {
    if (slot.captureWindow.contents === sender || slot.host === sender) return slot;
  }
  return primarySlot;
}

function isRetiringCaptureSender(event: Electron.IpcMainInvokeEvent): boolean {
  for (const slot of slots) {
    if (slot.captureWindow.retiringSender(event)) return true;
  }
  for (const win of retiringWindows) {
    if (win.retiringSender(event)) return true;
  }
  return false;
}

function activeDisplayIds(): string[] {
  const ids = remoteDesktop.displayIds;
  if (ids && ids.length > 0) return ids;
  return remoteDesktop.displayId ? [remoteDesktop.displayId] : [];
}

async function ensurePortalCapture(lease: string): Promise<void> {
  if (!remoteDesktop.hasLease(lease)) throw new Error('DESKTOP_LEASE_EXPIRED');
  const slot = primarySlot;
  if (slot.videoLease === lease && slot.portalReady) return slot.portalReady;
  stopSlot(slot);
  setSlotLease(slot, lease);
  const ready = slot.captureWindow.start();
  slot.host = slot.captureWindow.contents;
  const owner = slot.host;
  const generation = slot.offerGeneration;
  slot.portalGrant = true;
  slot.portalReady = ready.then(() => {
    if (generation !== slot.offerGeneration || slot.host !== owner || !remoteDesktop.hasLease(lease))
      throw new Error('DESKTOP_LEASE_EXPIRED');
    owner!.send(DESKTOP_LOCAL.COMMAND, {
      id: randomUUID(),
      op: 'prepare',
      lease,
      portalCapture: true,
    } satisfies DesktopHostCommand);
  });
  return slot.portalReady;
}
const linuxAudio = new LinuxDesktopAudio();
const linuxMute = new LinuxDesktopMute();
const linuxWindows = new LinuxWindowActions();
const nativeWayland = () => wayland() && supportsHyprlandCapture();
const x11CursorCapture = async (displayId?: string) =>
  isX11Desktop() &&
  (await readLinuxX11CaptureSupport()) &&
  (displayId === undefined || (await resolveX11CaptureDisplay(displayId)) !== null);
const gnomeWayland = () => wayland() && !nativeWayland() && gnomeDesktopReady();
const kdeWayland = () => wayland() && !nativeWayland() && !gnomeWayland() && kdeDesktopReady();
const portalWayland = () =>
  wayland() && !nativeWayland() && !gnomeWayland() && !kdeWayland();
const displayBackendLog = createLogger('remote-desktop:display-backend');
let xwaylandChecked = false;
function warnIfXWaylandCapture(): void {
  if (xwaylandChecked || process.platform !== 'linux' || nativeWayland()) return;
  xwaylandChecked = true;
  let entries: string[] = [];
  try {
    entries = readdirSync(process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid?.()}`);
  } catch {
  }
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
let privacyExcluded: number[] = [];
let overlayExcluded: number[] = [];
let awayExcluded: number[] = [];
let preparingPrivacyCount = 0;
const hasExcludedWindows = () =>
  privacyExcluded.length > 0 || overlayExcluded.length > 0 || awayExcluded.length > 0;
const switchHostToNativeVideo = () => {
  if (process.platform !== 'darwin') return;
  for (const slot of slots) {
    if (
      slot.hostUsingNativeVideo ||
      !slot.videoLease ||
      !slot.nativeDisplay ||
      !slot.host ||
      slot.host.isDestroyed()
    )
      continue;
    slot.hostUsingNativeVideo = true;
    slot.host.send(DESKTOP_LOCAL.COMMAND, {
      id: randomUUID(),
      op: 'capture-reset',
      lease: slot.videoLease,
      ...(slot.nativeAudioActive ? { nativeAudio: true } : {}),
    } satisfies DesktopHostCommand);
  }
};
const applyExcludedWindows = (switchToNative = true) => {
  const excluded = [...privacyExcluded, ...overlayExcluded, ...awayExcluded];
  for (const slot of slots) slot.nativeCapture.setExcludedWindows(excluded);
  if (switchToNative && preparingPrivacyCount === 0 && excluded.length > 0)
    switchHostToNativeVideo();
};
export function setAwayCaptureExcludedWindows(ids: number[]): void {
  awayExcluded = ids;
  applyExcludedWindows();
}
async function linuxInputSupported(): Promise<boolean> {
  if (!wayland() && getInstanceConfig()) return readLinuxInputSupport();
  if (gnomeWayland()) return readLinuxDesktopInputSupport(true);
  if (kdeWayland()) return true;
  return (nativeWayland() || isX11Desktop()) && (await readLinuxDesktopInputSupport());
}
const pauseInputForPrivacy = (): Promise<() => Promise<void>> =>
  remoteDesktop.viewOnlyBackground ? Promise.resolve(async () => {}) : input.pauseForPrivacy();
const privacyScreen = new PrivacyScreen(
  (ids) => {
    privacyExcluded = ids;
    applyExcludedWindows(preparingPrivacyCount === 0);
  },
  () => {
    return remoteDesktop
      .stopPrivacyByUser()
      .catch((error) => console.error('[remote-desktop] privacy exit lock failed', error));
  },
  pauseInputForPrivacy,
  undefined,
  {
    failed: () =>
      remoteDesktop
        .privacyFailed(process.platform === 'win32')
        .catch((error) => console.error('[remote-desktop] privacy failure protection failed', error)),
  },
);
const windowsPrivacy = new WindowsSessionPrivacy(() => resolveDesktopInputBinary());
let windowsPrivacyCurrent: (() => boolean) | null = null;
function endWindowsPrivacy(local: boolean): void {
  const ending = local ? remoteDesktop.stopPrivacyByUser() : remoteDesktop.privacyFailed(true);
  void ending.catch((error) => log.warn('Windows privacy stop failed', {
    code: desktopDiagnosticCode(error),
  }));
}
function invalidatePrivacyCoverage(): boolean {
  if (!windowsPrivacyCurrent?.()) return privacyScreen.invalidateCoverage();
  endWindowsPrivacy(false);
  return true;
}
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
  (peer) => {
    cancelPendingRemoteDesktopStart();
    if (remoteDesktop.state?.peer === peer) remoteDesktop.stopByUser();
  },
);
export interface RemoteDesktopControllerDirectory {
  directFiles?(peer: string): boolean;
  name(peer: string): string | undefined;
  revoke(peer: string): Promise<void>;
  notifyRemoteDesktopEnabled?(enabled: boolean): void;
  setRemoteCaptionDrag?(enabled: boolean, finalPoint?: { x: number; y: number }): void;
  notifyRemoteDesktopSessionChanged?(state: { peer: string; controlling: boolean } | null): void;
}
let controllerDirectory: RemoteDesktopControllerDirectory | null = null;
const standbyPrivacyOwner = {};
let privacyRequested = false;
export function syncControlledOverlay(): void {
  const bridge = standbyService();
  const standby = bridge?.isConnected && !remoteDesktop.state;
  const covered = standby && bridge.currentRemoteDesktop?.privacyActive === true;
  setLocalPrivacyScreenActive(standbyPrivacyOwner, Boolean(covered));
  if (standby) {
    controllerDirectory?.notifyRemoteDesktopSessionChanged?.(null);
    const active = bridge.currentRemoteDesktop;
    controlledOverlay.update(active && !covered ? {
      displayId: active.displayId,
      controlling: active.controlling,
      peer: active.peer,
      noticeOnly: true,
    } : null);
    return;
  }
  const state = remoteDesktop.state;
  const displayId = remoteDesktop.displayId;
  if (!state) x11LocalCapture = false;
  controllerDirectory?.notifyRemoteDesktopSessionChanged?.(
    state && !liveSession ? { peer: state.peer, controlling: state.controlling } : null,
  );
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
let windowsAvailable = false;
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
const UNLOCK_CAPTURE_SETTLE_MS = 750;
let linuxAudioLock: ReturnType<typeof watchLogindAudioLock> | null = null;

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
        let original: Awaited<ReturnType<typeof resolveLinuxGraphicalSession>>;
        try {
          desktopSession ??= resolveLinuxGraphicalSession();
          original = await desktopSession;
        } catch {
          original = { kind: 'unavailable' };
        }
        if (original.kind === 'unavailable') desktopSession = null;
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
let sessionTransition = 0;
let liveSession: LiveScreenSession | null = null;
const liveRetirement = new LiveScreenRetirement();
const input = new DesktopInputHost(
  () => {
    void remoteDesktop.releaseControl(true);
  },
  undefined,
  (points) => controlledOverlay.viewerPointer(points),
  process.platform === 'darwin' ? (id, serial) => remoteDesktop.windowFocused(id, serial) : undefined,
  (enabled, finalPoint) => controllerDirectory?.setRemoteCaptionDrag?.(enabled, finalPoint),
);
bindWindowsMuteHelper(() => resolveDesktopInputBinary());
const clipboardCounter = new ClipboardCounter(resolveDesktopInputBinary);
function stopGpuCapture(slot: VideoSlot, fallback: boolean): void {
  const lease = slot.videoLease;
  const wasActive = slot.gpuCapture.active;
  slot.gpuCapture.stop();
  if (!fallback || !wasActive || !lease || !slot.host || slot.host.isDestroyed()) return;
  slot.host.send(DESKTOP_LOCAL.COMMAND, {
    id: randomUUID(),
    op: 'capture-reset',
    lease,
    gpuFallback: true,
  } satisfies DesktopHostCommand);
}
function pauseVideo(lease?: string): boolean {
  const slot = lease ? slotsByLease.get(lease) : primarySlot;
  if (!slot || !slot.videoLease || !slot.host || slot.host.isDestroyed()) return false;
  const canSwapGpu = Boolean(slot.gpuDisplay && slot.gpuCapture.active);
  const canSwapNative = Boolean(slot.nativeDisplay);
  const canSwapDisplayMedia = Boolean(slot.usingDisplayMedia && !portalWayland());
  if (!canSwapGpu && !canSwapNative && !canSwapDisplayMedia) return false;
  slot.videoPaused = true;
  if (canSwapGpu) slot.gpuCapture.stop();
  if (canSwapGpu || canSwapNative) {
    slot.host.send(DESKTOP_LOCAL.COMMAND, {
      id: randomUUID(),
      op: 'display-hold',
      lease: slot.videoLease,
    } satisfies DesktopHostCommand);
  }
  return true;
}
async function resumeVideo(display: RemoteDesktopDisplay, leaseArg?: string): Promise<boolean> {
  const slot = leaseArg ? slotsByLease.get(leaseArg) : primarySlot;
  if (!slot || !slot.videoPaused || !slot.videoLease || !slot.host || slot.host.isDestroyed())
    return false;
  const lease = slot.videoLease;
  const target = slot.host;
  const generation = slot.offerGeneration;
  const stillValid = () =>
    slot.videoLease === lease &&
    generation === slot.offerGeneration &&
    slot.host === target &&
    !target.isDestroyed() &&
    remoteDesktop.hasLease(lease);
  if (slot.gpuDisplay) {
    const electronDisplay = screen.getAllDisplays().find((item) => String(item.id) === display.id);
    if (!electronDisplay) {
      slot.videoPaused = false;
      return false;
    }
    const center = screen.dipToScreenPoint({
      x: Math.round(electronDisplay.bounds.x + electronDisplay.bounds.width / 2),
      y: Math.round(electronDisplay.bounds.y + electronDisplay.bounds.height / 2),
    });
    const maxEdge = desktopVideoProfile(slot.nativeSettings).captureMaxEdge;
    slot.gpuDisplay = display.id;
    if (slot.nativeDisplay) slot.nativeDisplay = display.id;
    slot.videoPaused = false;
    try {
      await slot.gpuCapture.start(target, center, maxEdge, () => {
        if (generation !== slot.offerGeneration || target.isDestroyed()) return;
        target.send(DESKTOP_LOCAL.COMMAND, {
          id: randomUUID(),
          op: 'capture-reset',
          lease,
          gpuFallback: true,
        } satisfies DesktopHostCommand);
      });
      if (!stillValid()) {
        slot.gpuCapture.stop();
        return false;
      }
      const kept = await requestHost(
        slot,
        { id: randomUUID(), op: 'display-swap', lease, gpuCapture: true },
        2000,
      );
      return kept === true && slot.videoLease === lease;
    } catch {
      return false;
    }
  }
  let swapSourceId: string | undefined;
  if (slot.usingDisplayMedia && !slot.hostUsingNativeVideo && !portalWayland()) {
    const available = await sources(false, 1500).catch(() => []);
    if (!slot.videoPaused || !stillValid()) return false;
    let source: DesktopCapturerSource | null = null;
    try {
      source = desktopCaptureSource(available, display.id, screen.getAllDisplays());
    } catch {
      source = null;
    }
    if (source) {
      swapSourceId = source.id;
      slot.captureGrant = {
        source,
        lease,
        audio: false,
        used: false,
        restore: true,
        remaining: 1,
      };
    } else if (!slot.nativeDisplay) {
      slot.videoPaused = false;
      return false;
    }
  }
  if (isX11Desktop()) {
    const supported = await x11CursorCapture(display.id);
    if (
      !supported ||
      !slot.videoPaused ||
      slot.videoLease !== lease ||
      generation !== slot.offerGeneration ||
      !slot.host ||
      slot.host.isDestroyed()
    )
      return false;
  }
  if (slot.nativeDisplay || !swapSourceId) {
    slot.nativeDisplay = display.id;
    stopGpuCapture(slot, true);
    slot.nativeCapture.stop();
    slot.hyprlandCapture.stop();
  }
  slot.videoPaused = false;
  try {
    const kept = await requestHost(
      slot,
      {
        id: randomUUID(),
        op: 'display-swap',
        lease,
        ...(swapSourceId ? { sourceId: swapSourceId } : {}),
      },
      swapSourceId ? 4000 : 2000,
    );
    return kept === true && slot.videoLease === lease;
  } catch {
    return false;
  }
}
async function setViewerHidden(lease: string, hidden: boolean): Promise<void> {
  const slot = slotsByLease.get(lease);
  if (!slot || lease !== slot.videoLease) throw new Error('DESKTOP_VIDEO_STOPPED');
  const applied = await requestHost(
    slot,
    { id: randomUUID(), op: 'viewer-hidden', lease, hidden },
    2000,
  );
  if (applied !== true || lease !== slot.videoLease) throw new Error('DESKTOP_VIDEO_UNAVAILABLE');
}
function setVideoBackground(lease: string, background: boolean): void {
  const slot = slotsByLease.get(lease);
  if (!slot || lease !== slot.videoLease || !slot.host || slot.host.isDestroyed()) return;
  slot.host.send(DESKTOP_LOCAL.COMMAND, {
    id: randomUUID(),
    op: 'background-viewing',
    lease,
    background,
  } satisfies DesktopHostCommand);
}
const DESKTOP_CAPTURE_CLOSE_GRACE_MS = 250;
const pendingCaptureDestroys = new Set<() => void>();
const closingInputLeases = new WeakMap<WebContents, string>();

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
    closingInputLeases.delete(contents);
    if (timer !== undefined) clearTimeout(timer);
    try {
      if (!contents.isDestroyed()) contents.removeListener('destroyed', finish);
    } catch {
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

function stopSlot(slot: VideoSlot): void {
  const hadHostPeer = slot.hostPeerActive;
  slot.hostPeerActive = false;
  slot.videoPaused = false;
  slot.offerGeneration++;
  slot.portalReady = null;
  slot.portalGrant = false;
  slot.portalSelecting = null;
  slot.videoAttempt = undefined;
  slot.nativeOverlay = false;
  slot.hostUsingNativeVideo = false;
  slot.nativeAudioActive = false;
  slot.nativeSettings = undefined;
  slot.gpuCapture.stop();
  slot.gpuDisplay = null;
  slot.gpuOfferId = undefined;
  slot.usingDisplayMedia = false;
  slot.nativeCapture.stop();
  slot.nativeCapture.setWindow(null);
  slot.hyprlandCapture.stop();
  slot.nativeDisplay = null;
  slot.captureGrant = null;
  slot.windowsFrameLockChecked = null;
  if (hadHostPeer && slot.host && slot.videoLease) {
    closingInputLeases.set(slot.host, slot.videoLease);
  }
  for (const [leaseKey, owner] of Array.from(slotsByLease.entries())) {
    if (owner === slot) slotsByLease.delete(leaseKey);
  }
  slot.reservedLease = null;
  slot.videoLease = null;
  slot.host = null;
  slot.preparingOffer = false;
  if (slot !== primarySlot) {
    slots.delete(slot);
    if (hadHostPeer) {
      const retiring = slot.captureWindow;
      retiringWindows.add(retiring);
      retiring.dispose((contents, destroy) => {
        closeDesktopCapture(contents, () => {
          retiringWindows.delete(retiring);
          destroy();
        });
      });
    } else {
      slot.captureWindow.dispose();
    }
  } else if (hadHostPeer) {
    slot.captureWindow.dispose(closeDesktopCapture);
  } else {
    slot.captureWindow.dispose();
  }
  if (slot.pending) {
    clearTimeout(slot.pending.timer);
    slot.pending.reject(new Error('DESKTOP_VIDEO_STOPPED'));
    slot.pending = null;
  }
}

function stopVideo(lease?: string): void {
  if (lease !== undefined) {
    const slot = slotsByLease.get(lease);
    if (slot) stopSlot(slot);
    let anyNativeAudio = false;
    for (const candidate of slots) {
      if (candidate.nativeAudioActive) {
        anyNativeAudio = true;
        break;
      }
    }
    if (!anyNativeAudio) {
      linuxAudioLock?.stop();
      linuxAudioLock = null;
      linuxAudio.stop();
    }
    return;
  }
  linuxAudioLock?.stop();
  linuxAudioLock = null;
  linuxAudio.stop();
  clearX11CaptureDisplayCache();
  liveSession?.disconnect();
  for (const slot of Array.from(slots)) stopSlot(slot);
  slotsByLease.clear();
}
const WINDOWS_CAPTURE_PASSTHROUGH_ERRORS = new Set([
  'DESKTOP_AUDIO_UNAVAILABLE',
  'DESKTOP_DISPLAY_MISSING',
  'DESKTOP_LEASE_EXPIRED',
  'DESKTOP_VIDEO_STOPPED',
]);

async function readWindowsLockStateSafely(): Promise<
  Awaited<ReturnType<typeof readDesktopLockState>>
> {
  try {
    return await readDesktopLockState();
  } catch {
    return 'unavailable';
  }
}

async function diagnoseWindowsCaptureFailure(
  op: 'offer' | 'frame',
  windowsSupport: WindowsDesktopSupport | undefined,
  isCurrent: () => boolean,
): Promise<{
  windowsSupport: WindowsDesktopSupport;
  lockState: Awaited<ReturnType<typeof readDesktopLockState>>;
}> {
  const lockState = await readWindowsLockStateSafely();
  if (!isCurrent()) throw new Error('DESKTOP_LEASE_EXPIRED');
  const support = windowsSupport ?? 'unavailable';
  if (lockState === 'locked') {
    log.warn('remote-desktop capture requires lock-screen service on locked Windows desktop', {
      op,
      windowsSupport: support,
      lockState,
    });
    throw new Error('DESKTOP_LOCK_SCREEN_SERVICE_REQUIRED');
  }
  return { windowsSupport: support, lockState };
}

async function sources(
  thumbnail: boolean | 'probe' = false,
  timeoutMs: number = REMOTE_DESKTOP_OFFER_BUDGET.sourcesMs,
) {
  if (
    process.platform === 'darwin' &&
    systemPreferences.getMediaAccessStatus('screen') !== 'granted'
  )
    throw new Error('DESKTOP_SCREEN_PERMISSION_REQUIRED');
  if (process.platform === 'darwin' && !(await macCaptureServicesReady()))
    throw new Error('DESKTOP_VIDEO_TIMEOUT');
  return enumerateDesktopSources(
    () =>
      desktopCapturer.getSources({
        types: ['screen'],
        thumbnailSize: thumbnail === 'probe'
            ? { width: 1, height: 1 }
            : thumbnail ? { width: 1280, height: 1280 } : { width: 0, height: 0 },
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
  for (const [activeLease, activeSlot] of Array.from(slotsByLease.entries())) {
    if (activeLease !== lease.lease && !remoteDesktop.hasLease(activeLease)) {
      stopSlot(activeSlot);
    }
  }
  const existing = slotsByLease.get(lease.lease);
  if (existing && (existing.pending || existing.preparingOffer))
    throw new Error('DESKTOP_VIDEO_BUSY');
  if (remoteDesktop.liveScreen(lease.lease))
    return liveScreenOffer(lease, sdp, settings, attemptId, ice);
  warnIfXWaylandCapture();
  if (portalWayland()) {
    const slot = primarySlot;
    if (slot.pending || slot.preparingOffer) throw new Error('DESKTOP_VIDEO_BUSY');
    if (lease.display.id !== WAYLAND_DISPLAY_ID) throw new Error('DESKTOP_DISPLAY_MISSING');
    await ensurePortalCapture(lease.lease);
    if (slot.pending || slot.preparingOffer) throw new Error('DESKTOP_VIDEO_BUSY');
    slot.preparingOffer = true;
    const generation = slot.offerGeneration;
    try {
      const frame = await requestHost(
        slot,
        { id: randomUUID(), op: 'frame', lease: lease.lease },
        2000,
      );
      if (generation !== slot.offerGeneration || !remoteDesktop.hasLease(lease.lease))
        throw new Error('DESKTOP_LEASE_EXPIRED');
      if (frame === null) throw new Error('DESKTOP_CAPTURE_PENDING');
      let iceDiagnostic: DesktopIceConfigDiagnostic | undefined;
      const iceConfig = await loadOfferIce(ice, (result) => {
        iceDiagnostic = result;
      });
      if (generation !== slot.offerGeneration || !remoteDesktop.hasLease(lease.lease))
        throw new Error('DESKTOP_LEASE_EXPIRED');
      slot.videoAttempt = attemptId;
      const result = await requestHost(
        slot,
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
      if (generation === slot.offerGeneration) slot.preparingOffer = false;
    }
  }
  const handoff = remoteDesktop.handoffWindow(lease.lease);
  if (handoff && process.platform !== 'darwin') throw new Error('DESKTOP_HANDOFF_UNAVAILABLE');
  if (handoff && settings?.audio) throw new Error('DESKTOP_AUDIO_UNAVAILABLE');
  if (existing) stopSlot(existing);
  let slot = slotForLease(lease.lease, true)!;
  if (slot === primarySlot && !existing) {
    stopSlot(slot);
    reserveSlotLease(slot, lease.lease);
  }
  slot.nativeCapture.setWindow(handoff?.windowId ?? null);
  slot.preparingOffer = true;
  let activeGeneration = slot.offerGeneration;
  const current = () =>
    activeGeneration === slot.offerGeneration && remoteDesktop.hasLease(lease.lease);
  try {
    const useGpu = gpuCaptureEnabled() && !handoff && !!settings &&
      app.isHardwareAccelerationEnabled?.() !== false;
    const ready = slot.captureWindow.start();
    slot.host = slot.captureWindow.contents;
    const currentHost = slot.host;
    let iceDiagnostic: DesktopIceConfigDiagnostic | undefined;
    const parallelReady = useGpu ? ready.then(() => null, (error: unknown) => ({ error })) : null;
    const [, iceConfig, windowsSupport] = await Promise.all([
      parallelReady ? undefined : ready,
      loadOfferIce(ice, (result) => {
        iceDiagnostic = result;
      }),
      process.platform === 'win32' ? readWindowsDesktopSupport() : undefined,
      ...(settings?.audio && usesLinuxNativeAudio() ? [probeRawOutputArgs()] : []),
    ]);
    if (!current() || slot.host !== currentHost || !currentHost || currentHost.isDestroyed())
      throw new Error('DESKTOP_LEASE_EXPIRED');
    let source: DesktopCapturerSource | null = null;
    let gpuOnly = false;
    const hyprland = nativeWayland();
    if (hyprland && lease.display.id !== WAYLAND_DISPLAY_ID) await linuxMonitor(lease.display.id);
    const gnome = gnomeWayland();
    if (gnome) await gnomeMonitor(lease.display.id);
    const kde = kdeWayland();
    if (kde) (await openKdeStream(lease.display.id)).release();
    const x11Native =
      !hyprland && !handoff && cursorOverlay === true && (await x11CursorCapture(lease.display.id));
    const x11Local = x11Native && (await readLinuxX11LocalOnlySupport());
    const offerCurrent = () => current() && slot.host === currentHost && !currentHost.isDestroyed();
    let nativeAvailable = process.platform === 'darwin' || hyprland || gnome || kde || x11Native;
    if (!hyprland && !gnome && !kde && !handoff) {
      if (process.platform === 'win32') {
        nativeAvailable ||= windowsSupport === 'ready';
      }
      const windowsLocked =
        process.platform === 'win32' &&
        nativeAvailable &&
        (() => {
          try {
            return powerMonitor.getSystemIdleState(1) === 'locked';
          } catch {
            return false;
          }
        })();
      const nativeMacVideoOnly =
        process.platform === 'darwin' &&
        !settings?.audio &&
        (cursorOverlay === true || hasExcludedWindows());
      if (nativeMacVideoOnly && systemPreferences.getMediaAccessStatus('screen') !== 'granted')
        throw new Error('DESKTOP_SCREEN_PERMISSION_REQUIRED');
      if (!windowsLocked && !nativeMacVideoOnly) {
        try {
          const started = performance.now();
          const available = await sources(
            false,
            nativeAvailable ? 2000 : REMOTE_DESKTOP_OFFER_BUDGET.sourcesMs,
          );
          source = desktopCaptureSource(available, lease.display.id, screen.getAllDisplays());
          gpuOnly = !source && !nativeAvailable && useGpu &&
            available.some((item) => item.display_id === '');
          if (gpuOnly) log.info('remote-desktop using GPU display binding without a Chromium screen ID');
          if (!source && !gpuOnly && process.platform === 'win32' && !nativeAvailable && offerCurrent()) {
            const transient = available.some((item) => item.display_id === '');
            if (transient) {
              await new Promise((resolve) => setTimeout(resolve, 250));
              if (!offerCurrent()) throw new Error('DESKTOP_LEASE_EXPIRED');
            }
            const remaining = REMOTE_DESKTOP_OFFER_BUDGET.sourcesMs - (performance.now() - started);
            if (remaining > 0) {
              const refreshed = await sources('probe', Math.min(remaining, 750));
              if (!offerCurrent()) throw new Error('DESKTOP_LEASE_EXPIRED');
              source = desktopCaptureSource(refreshed, lease.display.id, screen.getAllDisplays());
              log.info('remote-desktop Windows capture source retry', {
                missingDisplayId: transient,
                initialCount: available.length,
                retryCount: refreshed.length,
                matched: Boolean(source),
              });
            }
          }
        } catch (error) {
          if (
            !nativeAvailable ||
            (process.platform === 'darwin' &&
              systemPreferences.getMediaAccessStatus('screen') !== 'granted')
          ) {
            const message = error instanceof Error ? error.message : '';
            if (
              process.platform === 'win32' &&
              !nativeAvailable &&
              !WINDOWS_CAPTURE_PASSTHROUGH_ERRORS.has(message)
            ) {
              const info = await diagnoseWindowsCaptureFailure('offer', windowsSupport, offerCurrent);
              log.warn('remote-desktop capture source enumeration failed on Windows', {
                op: 'offer',
                windowsSupport: info.windowsSupport,
                lockState: info.lockState,
                code: desktopDiagnosticCode(error),
              });
            }
            throw error;
          }
        }
      }
    }
    const startupFailure = await parallelReady;
    if (startupFailure) throw startupFailure.error;
    if (!current() || slot.host !== currentHost || currentHost.isDestroyed())
      throw new Error('DESKTOP_LEASE_EXPIRED');
    if (!source && !nativeAvailable && !gpuOnly) {
      if (process.platform === 'win32') {
        const info = await diagnoseWindowsCaptureFailure('offer', windowsSupport, offerCurrent);
        log.warn('remote-desktop capture source unavailable on Windows', {
          op: 'offer',
          windowsSupport: info.windowsSupport,
          lockState: info.lockState,
        });
      }
      throw new Error('DESKTOP_VIDEO_UNAVAILABLE');
    }
    if (
      activeGeneration !== slot.offerGeneration ||
      !remoteDesktop.hasLease(lease.lease) ||
      slot.host !== currentHost ||
      currentHost.isDestroyed()
    )
      throw new Error('DESKTOP_LEASE_EXPIRED');
    if (settings?.audio && !supportsSystemAudio()) throw new Error('DESKTOP_AUDIO_UNAVAILABLE');
    if (process.platform === 'win32' && !nativeAvailable) {
      await diagnoseWindowsCaptureFailure('offer', windowsSupport, offerCurrent);
    }
    if (
      process.platform === 'win32' &&
      nativeAvailable &&
      source &&
      (settings || !cursorOverlay)
    ) {
      const lockState = await readWindowsLockStateSafely();
      if (!offerCurrent()) throw new Error('DESKTOP_LEASE_EXPIRED');
      if (lockState === 'locked') source = null;
    }
    const nativeAudio = settings?.audio === true && usesLinuxNativeAudio();
    slot.captureGrant = source || (gpuOnly && settings?.audio)
      ? {
          source,
          lease: lease.lease,
          audio: settings?.audio === true && !nativeAudio,
          remaining: settings?.audio && !nativeAudio ? 1 + DESKTOP_AUDIO_RETRY_MS.length : 1,
          used: false,
        }
      : null;
    slot.nativeDisplay = nativeAvailable ? lease.display.id : null;
    slot.gpuDisplay = (source || gpuOnly) && useGpu ? lease.display.id : null;
    slot.nativeOverlay =
      Boolean(handoff) ||
      (cursorOverlay === true &&
        (process.platform === 'darwin' ||
          (process.platform === 'win32' && !settings && !!source && nativeAvailable && !slot.gpuDisplay) ||
          x11Native ||
          gnome ||
          kde ||
          (hyprland && (await readLinuxCursorSupport()))));
    if (!current() || slot.host !== currentHost || currentHost.isDestroyed())
      throw new Error('DESKTOP_LEASE_EXPIRED');
    if (process.platform === 'linux') {
      x11LocalCapture = x11Local;
      syncControlledOverlay();
    }
    slot.nativeSettings = settings;
    slot.nativeAudioActive = nativeAudio;
    const preferNativeVideo =
      process.platform === 'darwin' && nativeAvailable && hasExcludedWindows();
    slot.hostUsingNativeVideo = slot.nativeOverlay || preferNativeVideo || hyprland || gnome || kde;
    slot.usingDisplayMedia = Boolean(
      !slot.hostUsingNativeVideo && !slot.gpuDisplay && source,
    );
    setSlotLease(slot, lease.lease);
    if (nativeAudio && !hyprland) {
      linuxAudioLock = watchLogindAudioLock(
        () => current() && slot.host === currentHost && !currentHost.isDestroyed(),
        (unlocked) =>
          currentHost.send(DESKTOP_LOCAL.COMMAND, {
            id: randomUUID(),
            op: 'capture-reset',
            lease: lease.lease,
            nativeAudio: unlocked,
          } satisfies DesktopHostCommand),
      );
      await linuxAudioLock.check();
      if (!current() || slot.host !== currentHost || currentHost.isDestroyed())
        throw new Error('DESKTOP_LEASE_EXPIRED');
    } else if (nativeAudio) {
      const transition = sessionTransition;
      const unlocked = await isLinuxDesktopUnlocked();
      if (!current() || slot.host !== currentHost || currentHost.isDestroyed())
        throw new Error('DESKTOP_LEASE_EXPIRED');
      if (transition === sessionTransition) {
        if (unlocked) linuxAudio.start();
        else linuxAudio.stop();
      }
    }
    slot.videoAttempt = attemptId;
    const useNativeOverlay = slot.nativeOverlay;
    let result: DesktopHostReply;
    try {
      result = await requestHost(
        slot,
        {
          id: randomUUID(),
          op: 'offer',
          sourceId: source?.id,
          nativeCapture: nativeAvailable,
          ...(preferNativeVideo ? { preferNativeVideo: true } : {}),
          continuousNativeCapture: hyprland || gnome || kde,
          ...(slot.gpuDisplay ? { gpuCapture: true } : {}),
          nativeAudio,
          cursorOverlay: slot.nativeOverlay,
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
    } catch (error) {
      const message = error instanceof Error ? error.message : '';
      if (
        process.platform === 'win32' &&
        !nativeAvailable &&
        !WINDOWS_CAPTURE_PASSTHROUGH_ERRORS.has(message)
      ) {
        if (slot.offerGeneration > activeGeneration + 1 || !remoteDesktop.hasLease(lease.lease))
          throw new Error('DESKTOP_LEASE_EXPIRED');
        const postFailureGeneration = slot.offerGeneration;
        const postFailureCurrent = () =>
          slot.offerGeneration === postFailureGeneration && remoteDesktop.hasLease(lease.lease);
        const info = await diagnoseWindowsCaptureFailure(
          'offer',
          windowsSupport,
          postFailureCurrent,
        );
        log.warn('remote-desktop host capture failed on Windows', {
          op: 'offer',
          windowsSupport: info.windowsSupport,
          lockState: info.lockState,
          code: desktopDiagnosticCode(error),
        });
      } else if (
        process.platform === 'win32' &&
        nativeAvailable &&
        useNativeOverlay &&
        !WINDOWS_CAPTURE_PASSTHROUGH_ERRORS.has(message)
      ) {
        if (slot.offerGeneration > activeGeneration + 1 || !remoteDesktop.hasLease(lease.lease))
          throw new Error('DESKTOP_LEASE_EXPIRED');
        if (slot.offerGeneration === activeGeneration) stopSlot(slot);
        else if (slot.preparingOffer || slot.pending) throw new Error('DESKTOP_LEASE_EXPIRED');
        const fallbackSlot = slotForLease(lease.lease, true)!;
        slot = fallbackSlot;
        fallbackSlot.preparingOffer = true;
        activeGeneration = fallbackSlot.offerGeneration;
        const lockState = await readWindowsLockStateSafely();
        if (activeGeneration !== fallbackSlot.offerGeneration || !remoteDesktop.hasLease(lease.lease))
          throw new Error('DESKTOP_LEASE_EXPIRED');
        const canFallback = Boolean(source) && lockState !== 'locked';
        log.warn('remote-desktop host native capture failed on Windows', {
          op: 'offer',
          windowsSupport: windowsSupport ?? 'unavailable',
          lockState,
          code: desktopDiagnosticCode(error),
          fallback: canFallback,
        });
        if (canFallback && source) {
          const fallbackReady = fallbackSlot.captureWindow.start();
          fallbackSlot.host = fallbackSlot.captureWindow.contents;
          const fallbackHost = fallbackSlot.host;
          await fallbackReady;
          if (
            activeGeneration !== fallbackSlot.offerGeneration ||
            !remoteDesktop.hasLease(lease.lease) ||
            fallbackSlot.host !== fallbackHost ||
            !fallbackHost ||
            fallbackHost.isDestroyed()
          )
            throw new Error('DESKTOP_LEASE_EXPIRED');
          fallbackSlot.captureGrant = {
            source,
            lease: lease.lease,
            audio: settings?.audio === true && !nativeAudio,
            remaining: settings?.audio && !nativeAudio ? 1 + DESKTOP_AUDIO_RETRY_MS.length : 1,
            used: false,
          };
          fallbackSlot.nativeDisplay = lease.display.id;
          fallbackSlot.nativeOverlay = false;
          fallbackSlot.hostUsingNativeVideo = false;
          fallbackSlot.usingDisplayMedia = Boolean(source);
          fallbackSlot.nativeSettings = settings;
          fallbackSlot.nativeAudioActive = nativeAudio;
          setSlotLease(fallbackSlot, lease.lease);
          fallbackSlot.videoAttempt = attemptId;
          const fallbackResult = await requestHost(
            fallbackSlot,
            {
              id: randomUUID(),
              op: 'offer',
              sourceId: source.id,
              nativeCapture: true,
              continuousNativeCapture: false,
              nativeAudio,
              cursorOverlay: false,
              lease: lease.lease,
              sdp,
              settings,
              background: remoteDesktop.isBackgroundViewing(lease.lease),
              attemptId,
              ...offerIce(iceConfig, ice, attemptId, iceDiagnostic),
            },
            REMOTE_DESKTOP_OFFER_BUDGET.hostMs,
          );
          if (typeof fallbackResult !== 'string') throw new Error('DESKTOP_VIDEO_UNAVAILABLE');
          return fallbackResult;
        }
      }
      throw error;
    }
    return result;
  } catch (error) {
    if (activeGeneration === slot.offerGeneration) stopSlot(slot);
    throw error;
  } finally {
    if (activeGeneration === slot.offerGeneration) slot.preparingOffer = false;
  }
}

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
  const existing = slotsByLease.get(lease.lease);
  if (existing) stopSlot(existing);
  const slot = slotForLease(lease.lease, true)!;
  slot.preparingOffer = true;
  const generation = slot.offerGeneration;
  const current = () =>
    generation === slot.offerGeneration &&
    remoteDesktop.hasLease(lease.lease) &&
    liveSession === session;
  try {
    const ready = slot.captureWindow.start();
    slot.host = slot.captureWindow.contents;
    const currentHost = slot.host;
    let iceDiagnostic: DesktopIceConfigDiagnostic | undefined;
    const [, iceConfig] = await Promise.all([
      ready,
      loadOfferIce(ice, (result) => {
        iceDiagnostic = result;
      }),
      session.connect(),
    ]);
    if (!current() || slot.host !== currentHost || !currentHost || currentHost.isDestroyed())
      throw new Error('DESKTOP_LEASE_EXPIRED');
    setSlotLease(slot, lease.lease);
    slot.videoAttempt = attemptId;
    const result = await requestHost(
      slot,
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
    if (generation === slot.offerGeneration) stopSlot(slot);
    throw error;
  } finally {
    if (generation === slot.offerGeneration) slot.preparingOffer = false;
  }
}

let liveScreenProvider: (() => LiveScreenProvider) | null = null;
function liveScreenSource(): LiveScreenProvider {
  if (!liveScreenProvider) throw new Error('DESKTOP_SCREEN_UNAVAILABLE');
  return liveScreenProvider();
}

function liveScreenDeps(): Pick<DesktopControllerDeps, 'liveScreens'> {
  return {
    liveScreens: {
      list: () => liveScreenSource().list(),
      open: async (plugin, id, ended, identity, options) => {
        const provider = liveScreenSource();
        const source = {
          open: (p: string, key: string) => provider.open(p, key, identity, { reconnect: true }),
          input: (p: string, key: string, events: Parameters<typeof provider.input>[2]) => provider.input(p, key, events, identity),
          control: (p: string, key: string, options: Parameters<typeof provider.control>[2]) => provider.control(p, key, options, identity),
          close: (p: string, key: string) => provider.close(p, key, identity),
        };
        const listed = (
          await provider.list(options?.resume ? undefined : { bypassBackoffFor: plugin })
        ).find(
          (item) => item.plugin === plugin && item.id === id && (identity === undefined || item.pluginIdentity === identity),
        );
        if (!listed) throw new Error('DESKTOP_SCREEN_NOT_FOUND');
        if (listed.state !== 'running') throw new Error('DESKTOP_SCREEN_NOT_RUNNING');
        const previous = liveSession;
        liveSession = null;
        liveRetirement.retire(previous);
        await liveRetirement.settled();
        const opened = await provider.open(plugin, id, identity);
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

function requestHost(
  slot: VideoSlot,
  command: DesktopHostCommand & {
    op: 'offer' | 'ice' | 'frame' | 'display-swap' | 'viewer-hidden';
  },
  timeoutMs: number,
): Promise<DesktopHostReply> {
  const currentHost = slot.host;
  if (!currentHost || currentHost.isDestroyed())
    return Promise.reject(new Error('DESKTOP_VIDEO_UNAVAILABLE'));
  if (slot.pending) return Promise.reject(new Error('DESKTOP_VIDEO_BUSY'));
  return new Promise((resolve, reject) => {
    const { id } = command;
    const timer = setTimeout(() => {
      if (slot.pending?.id === id) {
        slot.pending = null;
        if (command.op === 'offer') {
          if (portalWayland()) {
            try {
              currentHost.send(DESKTOP_LOCAL.COMMAND, { id: randomUUID(), op: 'stop' });
            } catch {
              stopSlot(slot);
            }
          } else stopSlot(slot);
        } else if (command.op === 'ice' && command.retire && !portalWayland()) {
          stopSlot(slot);
        }
        reject(new Error('DESKTOP_VIDEO_TIMEOUT'));
      }
    }, timeoutMs);
    slot.pending = { id, op: command.op, resolve, reject, timer };
    try {
      if (command.op === 'offer') slot.gpuOfferId = command.gpuCapture ? id : undefined;
      currentHost.send(DESKTOP_LOCAL.COMMAND, command);
      if (command.op === 'offer') slot.hostPeerActive = true;
    } catch {
      stopSlot(slot);
    }
  });
}

async function ice(request: RemoteDesktopIceRequest): Promise<RemoteDesktopIceReply> {
  const slot = slotsByLease.get(request.lease);
  if (
    !slot ||
    request.lease !== slot.videoLease ||
    request.attemptId !== slot.videoAttempt ||
    !remoteDesktop.hasLease(request.lease)
  )
    throw new Error('DESKTOP_VIDEO_STOPPED');
  if (request.retire && slot.pending?.op === 'ice') {
    clearTimeout(slot.pending.timer);
    slot.pending.reject(new Error('DESKTOP_VIDEO_STOPPED'));
    slot.pending = null;
  }
  const generation = slot.offerGeneration;
  const result = await requestHost(slot, { ...request, id: randomUUID() }, 4000);
  if (
    generation !== slot.offerGeneration ||
    request.lease !== slot.videoLease ||
    request.attemptId !== slot.videoAttempt
  )
    throw new Error('DESKTOP_VIDEO_STOPPED');
  const reply = parseDesktopIceReply(result);
  if (request.retire) {
    if (!reply.complete || reply.next !== 0 || reply.candidates.length)
      throw new Error('DESKTOP_VIDEO_STOPPED');
    if (portalWayland()) slot.videoAttempt = undefined;
    else stopSlot(slot);
  }
  return reply;
}

const standbyRemoteDesktopRouter = createStandbyRemoteDesktopRouter({
  platform: () => process.platform,
  readLockState: readDesktopLockState,
  isAuthorized: (peer) => {
    const settings = readDeviceLinkSettings();
    return (
      settings.remoteControlEnabled &&
      settings.remoteDesktopEnabled &&
      !settings.revokedControllers.includes(peer)
    );
  },
  getStandbyService: () => getActiveRemoteDaemonBridge(),
  hasEmbeddedState: () => Boolean(remoteDesktop.state),
  embeddedPeer: () => remoteDesktop.state?.peer ?? null,
  hasEmbeddedLease: (lease) => Boolean(remoteDesktop.state) && remoteDesktop.hasLease(lease),
  requestEmbedded: (peer, value, source) => remoteDesktop.request(peer, value, source),
  stopEmbeddedForTakeover: async () => {
    await remoteDesktop.stop(undefined, false, 'takeover');
  },
  stopEmbeddedForCancel: async (peer) => {
    await remoteDesktop.stop(peer, false, 'peer-closed');
  },
  preflightHandoff: async (requestId) => {
    if (process.platform !== 'darwin') throw new Error('DESKTOP_HANDOFF_UNAVAILABLE');
    const status = await permissions.read();
    if (!desktopPermissionReady(status.screenRecording)) {
      throw new Error('DESKTOP_SCREEN_PERMISSION_REQUIRED');
    }
    if (!getInputHandoffService()?.isCurrent(requestId)) {
      throw new Error('DESKTOP_HANDOFF_ENDED');
    }
  },
  preflightScreen: async (target, options) => {
    const listed = (
      await liveScreenSource().list(options?.resume ? undefined : { bypassBackoffFor: target.plugin })
    ).find(
      (item) =>
        item.plugin === target.plugin &&
        item.id === target.id &&
        (target.pluginIdentity === undefined || item.pluginIdentity === target.pluginIdentity),
    );
    if (!listed) throw new Error('DESKTOP_SCREEN_NOT_FOUND');
    if (listed.state !== 'running') throw new Error('DESKTOP_SCREEN_NOT_RUNNING');
  },
  onOverlaySync: () => {
    syncControlledOverlay();
  },
});

export function cancelPendingRemoteDesktopStart(peer?: string): void {
  standbyRemoteDesktopRouter.cancel(peer);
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
  const isObjectRequest = value !== null && typeof value === 'object' && !Array.isArray(value);
  const requestOp = isObjectRequest ? (value as { op?: unknown }).op : undefined;
  if (requestOp === 'credential') {
    if (
      (process.platform === 'darwin' || process.platform === 'linux') &&
      'version' in (value as object) &&
      (value as { version?: unknown }).version === 1 &&
      'kind' in (value as object)
    ) {
      const kind = (value as { kind?: unknown }).kind;
      if (kind === 'status') return { version: 1, state: await readDesktopLockState() };
      if (kind === 'prepare') {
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
    return process.platform === 'darwin' || process.platform === 'linux'
      ? remoteCredentialHost.request(peer, value, (body) => remoteDesktop.request(peer, body, source))
      : remoteDesktop.request(peer, value, source);
  }
  return standbyRemoteDesktopRouter.route(peer, value, source);
}

function handoffWindowDeps(): Pick<
  DesktopControllerDeps,
  'handoffWindow' | 'handoffCurrent' | 'handoffFinished' | 'handoffEnded'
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
    handoffFinished: (requestId) => getInputHandoffService()?.finishedNormally(requestId) ?? false,
    handoffEnded: (requestId) => getInputHandoffService()?.liveViewEnded(requestId),
  };
}

async function setPrivacyScreen(enabled: boolean, current: () => boolean): Promise<void> {
  const activeNativeSlots = Array.from(slots).filter(
    (slot) => Boolean(slot.videoLease && slot.nativeDisplay),
  );
  if (
    enabled &&
    (process.platform === 'darwin' || (process.platform === 'linux' && isX11Desktop())) &&
    activeNativeSlots.length > 0
  ) {
    await privacyScreen.set(true, current);
    try {
      for (const slot of activeNativeSlots) {
        const useOverlay = process.platform === 'linux' ? true : slot.nativeOverlay;
        if (process.platform === 'linux') slot.nativeOverlay = true;
        await slot.nativeCapture.preparePrivacy(slot.nativeDisplay!, slot.nativeSettings, useOverlay);
      }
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
  const targets = activeNativeSlots.length > 0 ? activeNativeSlots : [primarySlot];
  const deadline = Date.now() + 4500;
  while (
    current() &&
    !targets.every((slot) => slot.nativeCapture.privacyReady) &&
    Date.now() < deadline
  )
    await new Promise((resolve) => setTimeout(resolve, 50));
  if (!current()) throw new Error('DESKTOP_LEASE_EXPIRED');
  if (!targets.every((slot) => slot.nativeCapture.privacyReady)) {
    privacyScreen.stop();
    throw new Error('DESKTOP_PRIVACY_UNAVAILABLE');
  }
}

export const remoteDesktop: RemoteDesktopController = new RemoteDesktopController({
  multiDisplay: process.platform === 'darwin' || process.platform === 'win32',
  directFiles: peer => controllerDirectory?.directFiles?.(peer) === true,
  files: fileClipboardSupported ? new DesktopFileHost(
    desktopFileClipboard(() => clipboardCounter.read(), () => clipboard.availableFormats()),
    async (id, point) => {
      const display = screen.getAllDisplays().find(item => String(item.id) === id);
      if (!display) throw new Error('DESKTOP_DROP_TARGET');
      const local = dropCoordinates(display.bounds, point);
      return process.platform === 'win32'
        ? resolveDropFolder(screen.dipToScreenPoint(local))
        : resolveDropFolder(local, await resolveDesktopInputBinary());
    },
    process.platform === 'win32' ? async (id, action) => {
      const display = screen.getAllDisplays().find(item => String(item.id) === id);
      if (!display) throw new Error('DESKTOP_DISPLAY_MISSING');
      return resolveExplorerView(screen.dipToScreenRect(null, display.bounds), action);
    } : undefined,
  ) : undefined,
  prepare: async (current) => {
    if (nativeWayland() && (await supportsLinuxPrivacy())) {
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
    if (enabled && isKdeWaylandSession()) await readKdeDesktopSupport();
    const gnomeClipboard = enabled && gnomeWayland() && (await readGnomeClipboardSupport());
    const desktopClipboard =
      process.platform === 'darwin' ||
      process.platform === 'win32' ||
      (supportsLinuxLock() && supportsHyprlandClipboard()) ||
      x11Clipboard ||
      gnomeClipboard;
    const gnomeDisplays =
      enabled && gnomeWayland()
        ? (await gnomeMonitors().catch(() => [])).map(gnomeDisplay)
        : null;
    const kdeDisplays =
      enabled && kdeWayland() ? (await kdeMonitors().catch(() => [])).map(kdeDisplay) : null;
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
    const canControl =
      process.platform === 'darwin' ||
      process.platform === 'win32' ||
      (enabled && (await linuxInputSupported()));
    const windowsModes =
      enabled &&
      process.platform === 'win32' &&
      (await windowsDisplayModesAvailable().catch(() => false));
    return {
      version: 1,
      windowActions: Boolean(linuxDisplays),
      workspaceNavigation: Boolean(linuxDisplays),
      omarchyMenu: Boolean(linuxDisplays) && supportsOmarchyMenu(),
      cursorOverlay:
        process.platform === 'darwin' ||
        Boolean(enabled && nativeWayland() && (await readLinuxCursorSupport())) ||
        Boolean(enabled && (gnomeWayland() || kdeWayland())) ||
        Boolean(x11Cursor),
      lockOnExit:
        process.platform === 'darwin' ||
        (process.platform === 'win32' && WINDOWS_PRIVACY_SCREEN_ENABLED) ||
        (process.platform === 'linux' && (await resolveLinuxGraphicalSession()).kind === 'session'),
      clipboardContent: desktopClipboard,
      clipboardSync: desktopClipboard,
      clipboardInline: desktopClipboard,
      clipboardClear: desktopClipboard && desktopClipboardCanClear(),
      clipboardEmptyIsCleared: desktopClipboard && desktopClipboardEmptyIsCleared(),
      privacyScreen:
        supportsNativePrivacyScreen() ||
        (enabled && nativeWayland() && (await supportsLinuxPrivacy())) ||
        (enabled && (await supportsX11PrivacyScreen())),
      ...(process.platform === 'win32'
        ? {
            privacyScreenOnStart: Boolean(enabled && windowsPrivacyStartEnabled() &&
              supportsNativePrivacyScreen() && await windowsPrivacy.available()),
          }
        : {}),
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
      liveDisplaySwitch:
        process.platform === 'darwin' ||
        Boolean(enabled && (nativeWayland() || gnomeWayland() || kdeWayland() || x11Cursor)),
      displayModes:
        process.platform === 'darwin' ||
        windowsModes ||
        Boolean(linuxDisplays?.length) ||
        x11Modes ||
        Boolean(gnomeDisplays?.length),
      enabled,
      canControl,
      ...(canControl ? { extendedKeys: true } : {}),
      platform: process.platform,
      ...(enabled ? { permissions: await permissions.read() } : {}),
      displays:
        linuxDisplays ??
        gnomeDisplays ??
        kdeDisplays ??
        (enabled && wayland()
          ?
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
            ? desktopDisplayList(screen.getAllDisplays(), screen.getPrimaryDisplay?.()?.id)
            : []),
    };
  },
  permissions: async (action) => {
    if (action === 'guide') permissions.show();
    return permissions.read();
  },
  frame: async (displayId, cursorOverlay, lease) => {
    const slot = (lease ? slotForLease(lease, true) : null) ?? primarySlot;
    if (nativeWayland()) {
      if (!lease || !remoteDesktop.hasLease(lease)) throw new Error('DESKTOP_LEASE_EXPIRED');
      if (slot.preparingOffer) return null;
      const frame = await slot.hyprlandCapture.frame(displayId, cursorOverlay);
      if (!remoteDesktop.hasLease(lease)) return null;
      return encodeNativeRelayFrame(frame, (jpeg) => nativeImage.createFromBuffer(jpeg));
    }
    if (gnomeWayland() || kdeWayland()) {
      if (!lease || !remoteDesktop.hasLease(lease)) throw new Error('DESKTOP_LEASE_EXPIRED');
      if (slot.preparingOffer) return null;
      const frame = await slot.nativeCapture.frame(displayId, cursorOverlay === true, slot.nativeSettings);
      if (!remoteDesktop.hasLease(lease)) return null;
      return encodeNativeRelayFrame(frame, (jpeg) => nativeImage.createFromBuffer(jpeg));
    }
    if (portalWayland()) {
      if (displayId !== WAYLAND_DISPLAY_ID || !lease) throw new Error('DESKTOP_DISPLAY_MISSING');
      if (primarySlot.pending || primarySlot.preparingOffer) return null;
      await ensurePortalCapture(lease);
      if (primarySlot.pending || primarySlot.preparingOffer) return null;
      const result = await requestHost(primarySlot, { id: randomUUID(), op: 'frame', lease }, 2000);
      return encodeNativeRelayFrame(typeof result === 'string' ? result : null, (jpeg) =>
        nativeImage.createFromBuffer(jpeg),
      );
    }
    if (slot.preparingOffer) return null;
    const handoff = lease ? remoteDesktop.handoffWindow(lease) : null;
    if (handoff && process.platform !== 'darwin') throw new Error('DESKTOP_HANDOFF_UNAVAILABLE');
    if (process.platform === 'darwin' || windowsAvailable) {
      if (!slot.videoLease) slot.nativeCapture.setWindow(handoff?.windowId ?? null);
      const frame = await slot.nativeCapture.frame(
        displayId,
        Boolean(handoff) || cursorOverlay === true,
        slot.nativeSettings,
      );
      const encoded = encodeNativeRelayFrame(frame, (jpeg) => nativeImage.createFromBuffer(jpeg));
      if (encoded !== null || process.platform !== 'win32' || handoff) return encoded;
      const frameCurrent = () => !lease || remoteDesktop.hasLease(lease);
      const lockState = await readWindowsLockStateSafely();
      if (!frameCurrent()) throw new Error('DESKTOP_LEASE_EXPIRED');
      if (lockState === 'locked') return null;
    }
    if (process.platform === 'linux') {
      const generation = slot.offerGeneration;
      const current = () =>
        generation === slot.offerGeneration && (!lease || remoteDesktop.hasLease(lease));
      const overlay = cursorOverlay === true;
      if (overlay || privacyExcluded.length || awayExcluded.length) {
        const supported = await x11CursorCapture(displayId);
        if (!current()) return null;
        if (supported) {
          const frame = await slot.nativeCapture.frame(displayId, overlay, slot.nativeSettings);
          if (!current()) return null;
          if (frame) return encodeNativeRelayFrame(frame, (jpeg) => nativeImage.createFromBuffer(jpeg));
        }
        if (!overlay || privacyExcluded.length || awayExcluded.length) return null;
      }
      if (overlayExcluded.length) {
        x11LocalCapture = false;
        syncControlledOverlay();
        return null;
      }
    }
    const frameCurrent = () => !lease || remoteDesktop.hasLease(lease);
    const checkWindowsLockedFrame = async (): Promise<boolean> => {
      if (process.platform !== 'win32') return true;
      const windowsSupport = await readWindowsDesktopSupport();
      if (!frameCurrent()) throw new Error('DESKTOP_LEASE_EXPIRED');
      if (windowsSupport === 'ready') return true;
      const info = await diagnoseWindowsCaptureFailure('frame', windowsSupport, frameCurrent);
      return info.lockState === 'unlocked';
    };
    let available: DesktopCapturerSource[];
    try {
      available = await sources(true);
    } catch (error) {
      if (error instanceof Error && error.message === 'DESKTOP_VIDEO_TIMEOUT') {
        available = [];
      } else {
        const message = error instanceof Error ? error.message : '';
        if (!WINDOWS_CAPTURE_PASSTHROUGH_ERRORS.has(message)) await checkWindowsLockedFrame();
        throw error;
      }
    }
    const source = desktopCaptureSource(available, displayId, screen.getAllDisplays());
    const frame = source ? encodeDesktopFrame(source.thumbnail) : null;
    if (frame !== null) {
      if (
        process.platform === 'win32' &&
        !windowsAvailable &&
        (!lease ||
          slot.windowsFrameLockChecked?.lease !== lease ||
          slot.windowsFrameLockChecked.transition !== sessionTransition)
      ) {
        const checkedTransition = sessionTransition;
        if ((await checkWindowsLockedFrame()) && lease)
          slot.windowsFrameLockChecked = { lease, transition: checkedTransition };
      }
      return frame;
    }
    await checkWindowsLockedFrame();
    return null;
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
  clipboardVersion: () => clipboardCounter.read(),
  stopClipboardVersion: () => clipboardCounter.stop(),
  privacyScreen: async (enabled, current, purpose) => {
    if (process.platform === 'linux' && !isX11Desktop()) {
      try {
        return await linuxPrivacy.set(enabled, current);
      } catch (error) {
        log.warn('Failed to toggle privacy screen', {
          enabled,
          code: desktopDiagnosticCode(error),
        });
        throw error;
      }
    }
    if (process.platform === 'linux') {
      if (enabled && (!x11LocalCapture || !(await supportsX11PrivacyScreen())))
        throw new Error('DESKTOP_PRIVACY_UNAVAILABLE');
    } else if (!supportsNativePrivacyScreen()) {
      throw new Error('DESKTOP_PRIVACY_UNAVAILABLE');
    }
    const prepareNative =
      enabled &&
      (process.platform === 'darwin' || (process.platform === 'linux' && isX11Desktop())) &&
      Array.from(slots).some((slot) => Boolean(slot.videoLease && slot.nativeDisplay));
    if (prepareNative) preparingPrivacyCount++;
    let restoreOverlay = !enabled;
    try {
      if (enabled) {
        privacyRequested = true;
        syncControlledOverlay();
      }
      if (process.platform === 'win32' && purpose === 'protected-start') {
        if (!enabled || !windowsPrivacyStartEnabled()) throw new Error('DESKTOP_PRIVACY_UNAVAILABLE');
        windowsPrivacyCurrent = current;
        await windowsPrivacy.set(true, current, (local) => {
          if (windowsPrivacyCurrent === current && current()) endWindowsPrivacy(local);
        });
        if (windowsPrivacyCurrent !== current || !current()) throw new Error('DESKTOP_LEASE_EXPIRED');
        setLocalPrivacyScreenActive(windowsPrivacy, true);
      } else {
        await setPrivacyScreen(enabled, current);
      }
    } catch (error) {
      restoreOverlay = true;
      log.warn('Failed to toggle privacy screen', {
        enabled,
        code: desktopDiagnosticCode(error),
      });
      throw error;
    } finally {
      if (prepareNative) {
        preparingPrivacyCount--;
        if (preparingPrivacyCount === 0 && hasExcludedWindows()) switchHostToNativeVideo();
      }
      if (restoreOverlay && current()) {
        privacyRequested = false;
        syncControlledOverlay();
      }
    }
  },
  recheckPrivacyScreen: process.platform === 'darwin' ? () => privacyScreen.recheckCoverage() : undefined,
  stopPrivacyScreen: () => {
    if (windowsPrivacyCurrent) {
      windowsPrivacyCurrent = null;
      void windowsPrivacy.stop();
      setLocalPrivacyScreenActive(windowsPrivacy, false);
    }
    privacyScreen.stop();
    linuxPrivacy.stopSession();
    privacyRequested = false;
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
  ...(process.platform === 'win32'
    ? {
        editableAvailable: input.windowsEditable.editableAvailable,
        editableAt: input.windowsEditable.editableAt,
      }
    : { editableAt: process.platform === 'darwin' ? isEditableDesktopPoint : undefined }),
  displayModes: readDesktopDisplayModes,
  displayPresent: async (displayId) => {
    if (gnomeWayland())
      return (await gnomeMonitors()).some((m) => gnomeDisplay(m).id === displayId);
    if (kdeWayland()) return (await kdeMonitors()).some((m) => kdeDisplay(m).id === displayId);
    if (nativeWayland()) {
      const monitors = await linuxMonitors();
      return displayId === WAYLAND_DISPLAY_ID
        ? monitors.length === 1
        : monitors.some((m) => linuxDisplay(m).id === displayId);
    }
    const present = screen.getAllDisplays().some((display) => String(display.id) === displayId);
    if (!present) {
      clearSavedX11DisplayMode(displayId);
      clearSavedWindowsDisplayMode(displayId);
    }
    return present;
  },
  resolution: async (displayId, modeId, beforeChange, expected) => {
    await setDesktopDisplayMode(displayId, modeId, beforeChange, false, Boolean(expected));
    if (nativeWayland()) await waitForLinuxDisplay(displayId, expected, beforeChange);
    else if (gnomeWayland()) {
      if (expected) await waitForGnomeDisplay(displayId, expected, beforeChange);
    } else if (process.platform === 'win32') {
      if (expected) {
        await waitForWindowsDisplay(displayId, expected, beforeChange, { requirePresent: true });
      }
    } else if (expected)
      await waitForDisplayRestore(displayId, expected, beforeChange, (displays) =>
        displays.some((display) => String(display.id) === displayId),
      );
  },
  restoreResolution: async (displayId, modeId, beforeChange, expected) => {
    await setDesktopDisplayMode(displayId, modeId, beforeChange, true);
    if (nativeWayland()) await waitForLinuxDisplay(displayId, expected, beforeChange);
    else if (gnomeWayland()) await waitForGnomeDisplay(displayId, expected, beforeChange);
    else if (process.platform === 'win32') {
      await waitForWindowsDisplay(displayId, expected, beforeChange);
      clearSavedWindowsDisplayMode(displayId);
    } else await waitForDisplayRestore(displayId, expected, beforeChange);
  },
  ...viewerDisplayDeps,
  ...(process.platform === 'darwin' ? handoffWindowDeps() : {}),
  ...liveScreenDeps(),
  startInput: async (displayId, window, lease) => {
    if (process.platform === 'linux' && !(await linuxInputSupported()))
      throw new Error('DESKTOP_INPUT_UNSUPPORTED');
    if (window) await input.start(displayId, { windowId: window.windowId, pid: window.pid }, lease);
    else if (lease !== undefined) await input.start(displayId, undefined, lease);
    else await input.start(displayId);
  },
  input: (events, sequence, displayId) => {
    if (liveSession) {
      liveSession.input(events);
      return;
    }
    try {
      return input.input(events, sequence, displayId);
    } catch (error) {
      void remoteDesktop.releaseControl(true);
      throw error;
    }
  },
  stopInput: (lease, displayId) => {
    input.stop(lease, displayId);
    if (!lease) liveSession?.release();
  },
  releaseInput: () => input.release(),
  switchInputSource:
    process.platform === 'darwin' || process.platform === 'win32'
      ? () => input.switchInputSource()
      : undefined,
  windowDisplay: process.platform === 'darwin' ? {
    switchInput: (id, lease) => input.switchInput(id, lease),
    moveHere: (id) => input.moveWindowHere(id),
    notify: (lease, windowDisplay) => {
      const slot = slotsByLease.get(lease);
      if (slot && lease === slot.videoLease && slot.host && !slot.host.isDestroyed())
        slot.host.send(DESKTOP_LOCAL.COMMAND, {
          id: randomUUID(), op: 'window-display', lease, windowDisplay,
        } satisfies DesktopHostCommand);
    },
  } : undefined,
  ...(process.platform === 'darwin' || process.platform === 'win32'
    ? { switchInput: (id: string, lease?: string) => input.switchDisplay(id, lease) }
    : {}),
  listDisplays: async () => {
    const settings = readDeviceLinkSettings();
    if (!settings.remoteDesktopEnabled || !settings.remoteControlEnabled) return [];
    if (nativeWayland() && supportsLinuxDisplay()) return (await linuxMonitors()).map(linuxDisplay);
    if (gnomeWayland()) return (await gnomeMonitors().catch(() => [])).map(gnomeDisplay);
    if (kdeWayland()) return (await kdeMonitors().catch(() => [])).map(kdeDisplay);
    if (wayland()) {
      return [
        {
          id: WAYLAND_DISPLAY_ID,
          name: '',
          ...(nativeWayland()
            ? waylandDesktopSize(screen.getAllDisplays())
            : { width: 1280, height: 720 }),
        },
      ];
    }
    return desktopDisplayList(screen.getAllDisplays(), screen.getPrimaryDisplay?.()?.id);
  },
  pauseVideo,
  resumeVideo,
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
  ...(supportsRemoteExitPrivacy() || nativeWayland()
    ? {
        hostIdle: () => (!privacyScreenAvailable() ? null : {
            awayAfterMs: hostAwayAfterMs() ?? 10 * 60_000,
            keepWhileWorking: privacyScreenEnabled() && displayNeededForWork(),
          }),
        exitCoverUp: () => isAwayCoverUp() || linuxPrivacy.inputShielded,
        exitProtection: (): 'privacy-screen' | 'lock' | undefined =>
          !privacyScreenAvailable() ? undefined : privacyScreenEnabled() ? 'privacy-screen' : 'lock',
      }
    : {}),
  ...(supportsRemoteExitPrivacy() || nativeWayland()
    ? {
        protectOnExit: async (isCurrent: () => boolean, signal: AbortSignal) => {
          await input.release();
          if (!isCurrent() || signal.aborted) throw new Error('DESKTOP_LEASE_EXPIRED');
          if (!privacyScreenEnabled()) {
            try {
              await lockDesktopScreen(isCurrent, signal);
            } catch (error) {
              const coverFailure =
                process.platform === 'linux' && privacyScreenAvailable()
                  ? () => linuxPrivacy.coverOnExit(isCurrent)
                  : supportsRemoteExitPrivacy()
                    ? coverDesktopLockFailure
                    : null;
              if (!isCurrent() || signal.aborted || !coverFailure) throw error;
              log.warn('Exit screen lock failed; keeping the desktop covered', error);
              await coverFailure().catch(() => {
                throw error;
              });
            }
            return;
          }
          try {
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
): void {
  controllerDirectory = controllers ?? null;
  liveScreenProvider = liveScreens ?? null;
  denyAppDesktopCapture(session.defaultSession, isVoiceInputOwner);
  onKdeUserStopped(() => {
    if (remoteDesktop.state) remoteDesktop.stopByUser();
  });
  const timer = setInterval(() => {
    remoteDesktop.tick();
    syncControlledOverlay();
  }, 1000);
  timer.unref();
  onQuit('remote-desktop-clipboard', stopLinuxClipboardWriter);
  onQuit('remote-desktop-stop', () => {
    clearInterval(timer);
    disposeRemoteDesktopPowerListeners?.();
    disposeRemoteDesktopPowerListeners = null;
    permissions.dismiss();
    standbyRemoteDesktopRouter.cancel();
    remoteDesktop.stop(undefined, undefined, 'shutdown');
    flushPendingCaptureDestroys();
  });
  onQuit('linux-privacy-lock', () => linuxPrivacy.lockOnExit(), 'async');
  onQuit('remote-desktop-restore', () => remoteDesktop.stopAndRestore(), 'async');
  const stopAffectedDisplay = (displayId: string, reason: 'display-changed' | 'display-failed') => {
    if (typeof remoteDesktop.stopDisplay === 'function') remoteDesktop.stopDisplay(displayId, reason);
    else remoteDesktop.stop(undefined, undefined, reason);
  };
  const linuxLayoutChanged = () => {
    const displays = activeDisplayIds();
    if (remoteDesktop.changingDisplay || displays.length === 0 || liveSession) return;
    if (isX11Desktop()) {
      void remoteDesktop.releaseControl();
      for (const slot of slots) slot.nativeCapture.stop();
      return;
    }
    const kde = kdeWayland();
    if (gnomeWayland() || kde) {
      void remoteDesktop.releaseControl();
      for (const slot of slots) slot.nativeCapture.stop();
      if (kde) resetKdeSession();
      for (const id of displays) {
        const slot =
          Array.from(slots).find((item) => item.nativeDisplay === id) ?? primarySlot;
        const generation = slot.offerGeneration;
        void (kde ? kdeMonitor(id).then(kdeDisplay) : gnomeMonitor(id).then(gnomeDisplay))
          .then((display) => {
            if (generation !== slot.offerGeneration || remoteDesktop.changingDisplay) return;
            if (!remoteDesktop.displayGeometryMatches(id, display.width, display.height))
              stopAffectedDisplay(id, 'display-changed');
          })
          .catch(() => {
            if (generation === slot.offerGeneration && !remoteDesktop.changingDisplay)
              stopAffectedDisplay(id, 'display-failed');
          });
      }
      return;
    }
    if (!nativeWayland()) return;
    void remoteDesktop.releaseControl();
    for (const id of displays) {
      const slot =
        Array.from(slots).find((item) => item.nativeDisplay === id) ?? primarySlot;
      const generation = slot.offerGeneration;
      void linuxMonitor(id)
        .then((monitor) => {
          if (generation !== slot.offerGeneration || remoteDesktop.changingDisplay) return;
          const display = linuxDisplay(monitor);
          if (!remoteDesktop.displayGeometryMatches(id, display.width, display.height))
            stopAffectedDisplay(id, 'display-changed');
        })
        .catch(() => {
          if (generation === slot.offerGeneration && !remoteDesktop.changingDisplay)
            stopAffectedDisplay(id, 'display-failed');
        });
    }
  };
  const recheckMacPrivacy = () => {
    if (process.platform !== 'darwin' || !privacyScreen.active) return;
    void privacyScreen.recheckCoverage().catch(() => {});
  };
  screen.on('display-removed', (_event, display) => {
    if (invalidatePrivacyCoverage()) return;
    clearX11CaptureDisplayCache();
    linuxLayoutChanged();
    if (remoteDesktop.changingDisplay) return;
    const removed = String(display.id);
    const displays = activeDisplayIds();
    if (displays.includes(removed)) {
      stopAffectedDisplay(removed, 'display-changed');
      if (!displays.some((id) => id !== removed)) return;
    }
    recheckMacPrivacy();
  });
  screen.on('display-added', () => {
    if (invalidatePrivacyCoverage()) return;
    clearX11CaptureDisplayCache();
    linuxLayoutChanged();
    if (process.platform === 'darwin') {
      recheckMacPrivacy();
      return;
    }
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
      if (invalidatePrivacyCoverage()) return;
      clearX11CaptureDisplayCache();
      linuxLayoutChanged();
      recheckMacPrivacy();
    }
    if (remoteDesktop.changingDisplay) return;
    if (
      activeDisplayIds().includes(String(display.id)) &&
      !(
        metrics.every(
          (metric) => metric === 'bounds' || metric === 'workArea' || metric === 'scaleFactor',
        ) &&
        (process.platform === 'win32'
          ? (() => {
              const rect = display.bounds ? windowsPhysicalRectForDisplay(display) : null;
              return remoteDesktop.displayGeometryMatches(
                String(display.id),
                rect?.width ?? display.size.width,
                rect?.height ?? display.size.height,
                WINDOWS_DISPLAY_RECT_TOLERANCE,
              );
            })()
          : remoteDesktop.displayGeometryMatches(
              String(display.id),
              display.size.width,
              display.size.height,
            ))
      ) &&
      metrics.some(
        (metric) => metric === 'bounds' || metric === 'scaleFactor' || metric === 'rotation',
      )
    )
      stopAffectedDisplay(String(display.id), 'display-changed');
  });
  const sessionChanged = (unlock = false) => {
    invalidatePrivacyCoverage();
    if (unlock) recheckMacPrivacy();
    const transition = ++sessionTransition;
    clearX11CaptureDisplayCache();
    linuxAudioLock?.invalidate();
    linuxAudio.stop();
    stopGnomeClipboard();
    if (remoteDesktop.state?.controlling) {
      try {
        if (liveSession) liveSession.release();
        else input.input([{ kind: 'release' }]);
      } catch {
        remoteDesktop.stop(undefined, undefined, 'input-failed');
      }
    }
    for (const slot of Array.from(slots)) {
      stopGpuCapture(slot, true);
      slot.nativeCapture.stop();
      if (unlock && process.platform === 'darwin')
        slot.nativeCapture.deferRestart(UNLOCK_CAPTURE_SETTLE_MS);
      slot.hyprlandCapture.stop();
      if (
        slot.videoLease &&
        (slot.nativeDisplay || (slot.nativeSettings?.audio && slot.nativeAudioActive)) &&
        slot.host &&
        !slot.host.isDestroyed()
      )
        slot.host.send(DESKTOP_LOCAL.COMMAND, {
          id: randomUUID(),
          op: 'capture-reset',
          lease: slot.videoLease,
        } satisfies DesktopHostCommand);
      const lease = slot.videoLease;
      const generation = slot.offerGeneration;
      const owner = slot.host;
      if (
        unlock &&
        process.platform === 'win32' &&
        lease &&
        slot.nativeDisplay &&
        !slot.nativeOverlay &&
        !liveSession
      ) {
        const displayId = slot.nativeDisplay;
        void sources(false, 2000)
          .then((available) => {
            if (
              transition !== sessionTransition ||
              generation !== slot.offerGeneration ||
              lease !== slot.videoLease ||
              displayId !== slot.nativeDisplay ||
              !remoteDesktop.hasLease(lease) ||
              owner !== slot.host ||
              !owner ||
              owner.isDestroyed()
            )
              return;
            const restored = desktopCaptureSource(available, displayId, screen.getAllDisplays());
            if (!restored) return;
            slot.captureGrant = {
              source: restored,
              lease,
              audio: slot.nativeSettings?.audio === true,
              remaining: 1,
              used: false,
              restore: true,
            };
            owner.send(DESKTOP_LOCAL.COMMAND, {
              id: randomUUID(),
              op: 'capture-reset',
              lease,
              restoreDisplayCapture: true,
              sourceId: restored.id,
            } satisfies DesktopHostCommand);
          })
          .catch(() => {});
      }
      if (unlock && lease && slot.nativeSettings?.audio && linuxAudioLock) {
        void linuxAudioLock.check();
      } else if (unlock && lease && slot.nativeSettings?.audio && nativeWayland()) {
        void isLinuxDesktopUnlocked()
          .then((unlocked) => {
            if (
              !unlocked ||
              transition !== sessionTransition ||
              generation !== slot.offerGeneration ||
              lease !== slot.videoLease ||
              !remoteDesktop.hasLease(lease) ||
              owner !== slot.host ||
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
  ipcMain.handle(DESKTOP_LOCAL.NATIVE_FRAME, async (event, lease: unknown, keyframe: unknown, texture?: unknown) => {
    if (isRetiringCaptureSender(event)) return null;
    const slot = findSlotForSender(event.sender);
    slot.captureWindow.assertSender(event);
    if (
      event.sender !== slot.host ||
      typeof lease !== 'string' ||
      lease !== slot.videoLease ||
      !slot.nativeDisplay ||
      !remoteDesktop.hasLease(lease)
    ) {
      if (isRetiringCaptureSender(event)) return null;
      throwIpcError('PERMISSION_DENIED', 'Invalid desktop capture lease');
    }
    if (slot.videoPaused || preparingPrivacyCount > 0) return null;
    const generation = slot.offerGeneration;
    const current = () =>
      generation === slot.offerGeneration &&
      event.sender === slot.host &&
      slot.videoLease === lease &&
      !slot.videoPaused &&
      remoteDesktop.hasLease(lease);
    const frame = await (
      nativeWayland()
        ? slot.hyprlandCapture.frame(slot.nativeDisplay, slot.nativeOverlay, slot.nativeSettings)
        : typeof keyframe === 'boolean'
          ? slot.nativeCapture.frame(slot.nativeDisplay, slot.nativeOverlay, slot.nativeSettings, {
              unchanged: true,
              keyframe,
              ...(process.platform === 'darwin' && texture === true
                ? { texture: { target: event.sender, current } }
                : {}),
            })
          : slot.nativeCapture.frame(slot.nativeDisplay, slot.nativeOverlay, slot.nativeSettings)
    ).catch(() => null);
    return current() ? frame : null;
  });
  if (gpuCaptureEnabled()) prepareWindowsGpuCapture();
  ipcMain.handle(DESKTOP_LOCAL.GPU_CAPTURE, async (event, lease: unknown, operation?: unknown, offerId?: unknown) => {
    if (isRetiringCaptureSender(event)) return operation === true ? null : false;
    const slot = findSlotForSender(event.sender);
    slot.captureWindow.assertSender(event);
    if (
      event.sender !== slot.host ||
      typeof lease !== 'string' ||
      lease !== slot.videoLease ||
      !slot.gpuDisplay ||
      !remoteDesktop.hasLease(lease)
    )
      throwIpcError('PERMISSION_DENIED', 'Invalid desktop capture lease');
    const target = slot.host;
    const generation = slot.offerGeneration;
    if (operation === 'stop') {
      if (typeof offerId !== 'string' || offerId !== slot.gpuOfferId) return false;
      slot.gpuOfferId = undefined;
      slot.gpuDisplay = null;
      slot.gpuCapture.stop();
      return true;
    }
    if (operation === true) {
      const id = slot.gpuDisplay;
      slot.gpuOfferId = undefined;
      slot.gpuDisplay = null;
      slot.gpuCapture.stop();
      const available = await sources(false, 1500);
      if (
        generation !== slot.offerGeneration ||
        slot.host !== target ||
        lease !== slot.videoLease ||
        !remoteDesktop.hasLease(lease)
      )
        return null;
      const source = desktopCaptureSource(available, id, screen.getAllDisplays());
      if (!source) return null;
      const audio = slot.nativeSettings?.audio === true;
      slot.usingDisplayMedia = true;
      slot.captureGrant = {
        source,
        lease,
        audio,
        used: false,
        restore: true,
        remaining: audio ? 1 + DESKTOP_AUDIO_RETRY_MS.length : 1,
      };
      return source.id;
    }
    if (operation !== undefined) throwIpcError('INVALID_PARAMS', 'Invalid GPU capture operation');
    const display = screen.getAllDisplays().find((item) => String(item.id) === slot.gpuDisplay);
    if (!display) return false;
    const center = screen.dipToScreenPoint({
      x: Math.round(display.bounds.x + display.bounds.width / 2),
      y: Math.round(display.bounds.y + display.bounds.height / 2),
    });
    const maxEdge = desktopVideoProfile(slot.nativeSettings).captureMaxEdge;
    try {
      await slot.gpuCapture.start(target, center, maxEdge, () => {
        if (generation !== slot.offerGeneration || target.isDestroyed()) return;
        target.send(DESKTOP_LOCAL.COMMAND, {
          id: randomUUID(),
          op: 'capture-reset',
          lease,
          gpuFallback: true,
        } satisfies DesktopHostCommand);
      });
    } catch (error) {
      log.warn('gpu capture unavailable', error instanceof Error ? error.message : 'unknown');
      return false;
    }
    if (generation !== slot.offerGeneration || !remoteDesktop.hasLease(lease)) {
      slot.gpuCapture.stop();
      return false;
    }
    return true;
  });
  ipcMain.handle(DESKTOP_LOCAL.NATIVE_AUDIO, async (event, lease: unknown) => {
    if (isRetiringCaptureSender(event)) return new Uint8Array(0);
    const slot = findSlotForSender(event.sender);
    slot.captureWindow.assertSender(event);
    if (
      event.sender !== slot.host ||
      typeof lease !== 'string' ||
      lease !== slot.videoLease ||
      !remoteDesktop.hasLease(lease) ||
      !slot.nativeSettings?.audio ||
      !slot.nativeAudioActive
    ) {
      if (isRetiringCaptureSender(event)) return new Uint8Array(0);
      throwIpcError('PERMISSION_DENIED', 'Invalid desktop audio lease');
    }
    try {
      const generation = slot.offerGeneration;
      const transition = sessionTransition;
      const unlocked = linuxAudioLock
        ? await linuxAudioLock.check()
        : nativeWayland() && (await isLinuxDesktopUnlocked());
      if (
        transition !== sessionTransition ||
        generation !== slot.offerGeneration ||
        lease !== slot.videoLease ||
        !remoteDesktop.hasLease(lease)
      ) {
        if (isRetiringCaptureSender(event)) return new Uint8Array(0);
        throw new Error('DESKTOP_LEASE_EXPIRED');
      }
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
      if (isRetiringCaptureSender(event)) return null;
      const slot = findSlotForSender(event.sender);
      slot.captureWindow.assertSender(event);
      const session = liveSession;
      if (
        event.sender !== slot.host ||
        typeof lease !== 'string' ||
        lease !== slot.videoLease ||
        typeof keyframe !== 'boolean' ||
        !session ||
        !remoteDesktop.liveScreen(lease)
      )
        throwIpcError('PERMISSION_DENIED', 'Invalid live screen lease');
      const messages = await session.pull(1000, keyframe);
      if (liveSession !== session || lease !== slot.videoLease) return null;
      return messages;
    },
  );
  ipcMain.handle(DESKTOP_LOCAL.VIEW_HEARTBEAT, (event, lease: unknown) => {
    if (isRetiringCaptureSender(event)) return;
    const slot = findSlotForSender(event.sender);
    slot.captureWindow.assertSender(event);
    if (event.sender !== slot.host || typeof lease !== 'string' || lease !== slot.videoLease)
      throwIpcError('PERMISSION_DENIED', 'Invalid desktop viewer heartbeat');
    remoteDesktop.viewHeartbeat(lease);
  });
  ipcMain.handle(DESKTOP_LOCAL.DIAGNOSTIC, (event, lease: unknown, entry: unknown) => {
    if (isRetiringCaptureSender(event)) return;
    const slot = findSlotForSender(event.sender);
    slot.captureWindow.assertSender(event);
    if (event.sender !== slot.host || typeof lease !== 'string' || lease !== slot.videoLease)
      throwIpcError('PERMISSION_DENIED', 'Invalid desktop host diagnostic');
    const parsed = parseDesktopHostDiagnostic(entry);
    if (!parsed) throwIpcError('INVALID_PARAMS', 'Invalid desktop host diagnostic');
    if (parsed.event === 'route') {
      const { event: _event, ...fields } = parsed;
      log.info('remote-desktop host route', fields);
    } else if (parsed.event === 'state') {
      const { event: _event, ...fields } = parsed;
      log.info('remote-desktop host state', fields);
    } else if (parsed.event === 'slow-heartbeat') {
      const { event: _event, ...fields } = parsed;
      log.info('remote-desktop host slow heartbeat', { path: 'channel', ...fields });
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
    const bridge = standbyService();
    const active = bridge?.isConnected ? bridge.currentRemoteDesktop : null;
    return {
      enabled,
      permissionGuide: permissions.guideOpen,
      ...(bridge?.isDesktopStandby ? { backgroundService: true } : {}),
      ...(active?.lease ? { daemonSession: active.controlling ? 'controlling' : 'viewing' } : {}),
      ...(process.platform === 'win32' && checkWindowsSupport === true
        ? enabled
          ? { windowsSupport: await readWindowsDesktopSupport(), windowsPersistentApproval: app.isPackaged }
          : { windowsRegistration: await readWindowsDesktopRegistration() }
        : {}),
    };
  });
  let windowsSetupBusy = false;
  ipcMain.handle(DESKTOP_LOCAL.WINDOWS_SUPPORT, async (event, enabled: unknown) => {
    assertTrustedAppRendererEvent(event);
    if (process.platform !== 'win32' || typeof enabled !== 'boolean')
      throwIpcError('INVALID_PARAMS', 'Invalid Windows desktop support request');
    if (
      event.sender !== getDeepLinkMainWindow()?.webContents ||
      windowsSetupBusy ||
      (enabled && !readDeviceLinkSettings().remoteDesktopEnabled)
    )
      throwIpcError('PERMISSION_DENIED', 'Windows desktop setup unavailable');
    windowsSetupBusy = true;
    remoteDesktop.stop(undefined, undefined, 'disabled');
    try {
      await configureWindowsDesktopSupport(enabled);
    } catch (error) {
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
      standbyRemoteDesktopRouter.cancel();
      remoteDesktop.stop(undefined, undefined, 'disabled');
      permissions.dismiss();
    } else {
      if (process.platform === 'darwin' && standbyService()?.isDesktopStandby) {
        await showMacStandbyPermissions();
      } else if (!hostStandby) {
        if (isKdeWaylandSession()) await readKdeDesktopSupport();
        await permissions.showIfNeeded(() => readDeviceLinkSettings().remoteDesktopEnabled);
      }
    }
  });
  ipcMain.handle(DESKTOP_LOCAL.PERMISSIONS, async (event) => {
    assertTrustedAppRendererEvent(event);
    const service = standbyService();
    if (standbyOwnsMacPermissions(service)) {
      return readMacStandbyPermissions(service, true);
    }
    if (isKdeWaylandSession()) await readKdeDesktopSupport();
    const status = await permissions.read();
    const bundle = macPermissionAppPath(process.platform, process.execPath);
    return withPermissionAppIcon({
      ...status,
      ...(bundle ? { appBundlePath: bundle } : {}),
      ...(status.accessibility === 'missing' && inputChosenAppsOnly ? { accessibilityChosenAppsOnly: true } : {}),
      ...(kdeWayland() ? { kdeRemoteControl: true as const } : {}),
      separateWindowRetries: permissions.separateWindowRetries,
    });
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
    standbyRemoteDesktopRouter.cancel();
    const bridge = standbyService();
    if (bridge?.isConnected && !remoteDesktop.state) {
      const active = bridge.currentRemoteDesktop;
      const leases = active?.leases?.length ? active.leases : active?.lease ? [active.lease] : [];
      for (const lease of leases) await bridge.stopRemoteDesktopLease(lease);
      return;
    }
    remoteDesktop.stopByUser();
  });
  ipcMain.handle(DESKTOP_LOCAL.REGISTER, (event) => {
    const slot = findSlotForSender(event.sender);
    slot.captureWindow.registered(event);
    const ownerSession = event.sender.session;
    if (displayMediaSessions.has(ownerSession)) return;
    displayMediaSessions.add(ownerSession);
    ownerSession.setDisplayMediaRequestHandler((request, callback) => {
      let targetSlot: VideoSlot | null = null;
      for (const candidate of slots) {
        if (candidate.host && !candidate.host.isDestroyed() && request.frame === candidate.host.mainFrame) {
          targetSlot = candidate;
          break;
        }
      }
      if (!targetSlot || !targetSlot.host) {
        callback({});
        return;
      }
      const owner = targetSlot.host;
      if (portalWayland()) {
        const lease = targetSlot.videoLease;
        if (
          !targetSlot.portalGrant ||
          targetSlot.portalSelecting === targetSlot.offerGeneration ||
          request.frame !== owner.mainFrame ||
          !request.videoRequested ||
          request.audioRequested ||
          !lease ||
          !remoteDesktop.hasLease(lease)
        ) {
          callback({});
          return;
        }
        targetSlot.portalGrant = false;
        const generation = targetSlot.offerGeneration;
        targetSlot.portalSelecting = generation;
        const activeSlot = targetSlot;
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
              generation === activeSlot.offerGeneration &&
              activeSlot.host === owner &&
              !owner.isDestroyed() &&
              remoteDesktop.hasLease(lease)
            )
              callback({ video: source });
            else callback({});
          })
          .catch(() => {
            try {
              callback({});
            } catch {
            }
          })
          .finally(() => {
            if (activeSlot.portalSelecting === generation) activeSlot.portalSelecting = null;
          });
        return;
      }
      const grant = targetSlot.captureGrant;
      if (
        !grant ||
        request.frame !== owner.mainFrame ||
        !remoteDesktop.hasLease(grant.lease) ||
        targetSlot.videoLease !== grant.lease ||
        (!grant.source && (!targetSlot.gpuDisplay || !grant.audio || !request.audioRequested)) ||
        ((grant.used || (targetSlot.pending?.op !== 'offer' && !grant.restore)) &&
          (!grant.audio || !request.audioRequested)) ||
        !request.videoRequested
      ) {
        callback({});
        return;
      }
      grant.used = true;
      if (--grant.remaining === 0) targetSlot.captureGrant = null;
      callback({
        video: grant.source ?? owner.mainFrame,
        ...(grant.audio && request.audioRequested ? { audio: 'loopback' as const } : {}),
      });
    });
  });
  ipcMain.handle(DESKTOP_LOCAL.CAPTURE_STOP, (event) => {
    const slot = findSlotForSender(event.sender);
    slot.captureWindow.assertSender(event);
    stopSlotSession(slot, 'capture-stop');
  });
  ipcMain.handle(DESKTOP_LOCAL.REPLY, (event, id: unknown, sdp: unknown) => {
    const slot = findSlotForSender(event.sender);
    slot.captureWindow.assertSender(event);
    if (event.sender !== slot.host || !slot.pending || id !== slot.pending.id)
      throwIpcError('PERMISSION_DENIED', 'Invalid desktop host reply');
    const request = slot.pending;
    slot.pending = null;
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
        if (result.attemptId !== slot.videoAttempt) throw new Error('DESKTOP_VIDEO_STOPPED');
        request.resolve(result);
      } else throw new Error('DESKTOP_VIDEO_UNAVAILABLE');
    } catch (error) {
      if (request.op === 'offer' && !portalWayland()) stopSlot(slot);
      request.reject(error instanceof Error ? error : new Error('DESKTOP_VIDEO_UNAVAILABLE'));
    }
  });
  ipcMain.handle(
    DESKTOP_LOCAL.INPUT,
    (event, lease: unknown, sequence: unknown, events: unknown, unordered?: unknown) => {
      const slot = findSlotForSender(event.sender);
      if (
        event.sender !== slot.host &&
        typeof lease === 'string' &&
        closingInputLeases.get(event.sender) === lease &&
        isRetiringCaptureSender(event) &&
        typeof sequence === 'number' &&
        Array.isArray(events) &&
        events.length > 0
      )
        return;
      slot.captureWindow.assertSender(event);
      if (
        event.sender !== slot.host ||
        lease !== slot.videoLease ||
        typeof lease !== 'string' ||
        typeof sequence !== 'number'
      )
        throwIpcError('PERMISSION_DENIED', 'Invalid desktop host input');
      try {
        remoteDesktop.input(lease, sequence, events, unordered === true);
        if (process.platform === 'darwin') slot.nativeCapture.noteInput();
      } catch (error) {
        if (error instanceof Error && error.message === 'DESKTOP_VIEW_ONLY') return;
        throwIpcError('PERMISSION_DENIED', 'Desktop input rejected');
      }
    },
  );
  ipcMain.handle(
    DESKTOP_LOCAL.CHANNEL_REQUEST,
    async (event, lease: unknown, value: unknown): Promise<DesktopChannelResult> => {
      const slot = findSlotForSender(event.sender);
      slot.captureWindow.assertSender(event);
      if (event.sender !== slot.host || typeof lease !== 'string' || lease !== slot.videoLease)
        throwIpcError('PERMISSION_DENIED', 'Invalid desktop channel request');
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
        return { ok: false, error: desktopErrorCode(error) };
      }
    },
  );
}

function desktopErrorCode(error: unknown): string {
  const message = error instanceof Error ? error.message : '';
  if (/^[A-Z][A-Z0-9_]{0,63}$/.test(message)) return message;
  return (
    message.match(/\b(?:DESKTOP|CREDENTIAL|REMOTE|ACCESS)_[A-Z_]{1,56}\b/)?.[0] ??
    'DESKTOP_REQUEST_FAILED'
  );
}

export function startLinuxAwayCover(): void {
  if (process.platform !== 'linux' || !nativeWayland()) return;
  const awayCover = new LinuxAwayCoverController({
    enabled: privacyScreenEnabled,
    coverActive: () => linuxPrivacy.active,
    remoteSessionActive: () => Boolean(remoteDesktop.state),
    isUnlocked: isLinuxDesktopUnlocked,
    hasLocker: hasLinuxScreenLocker,
    prepare: () => prepareLinuxPrivacy(() => true, true),
    readIdleMs: readLinuxPhysicalIdleMs,
    awayAfterMs: () => hostAwayAfterMs() ?? 10 * 60_000,
    cover: () => linuxPrivacy.coverOnExit(() => true),
    keepAwake: setLinuxAwayAwake,
    now: Date.now,
    onError: (error) => log.warn('Hyprland away cover unavailable', error),
    notifyFailure: notifyLinuxAwayFailure,
    clearFailure: () => setLinuxAwayBackgroundFailure(undefined),
  });
  void supportsLinuxPrivacy().then((available) => {
    setLinuxPrivacyAvailable(
      available,
      available ? () => linuxPrivacy.lockOnExit() : null,
      available
        ? async () => {
            awayCover.resetBackoff();
            await awayCover.tick();
          }
        : null,
    );
    if (!available) return;
    const timer = setInterval(() => void awayCover.tick(), 2000);
    timer.unref();
    onQuit('linux-away-cover', () => clearInterval(timer));
  });
}
