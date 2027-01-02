import { FloatingViewer } from './floating.js';
import type { ViewerRelay } from './hostRelayCore.js';
import {
  app,
  BrowserWindow,
  clipboard,
  ipcMain,
  screen,
  shell,
  type IpcMainInvokeEvent,
  type WebContents,
} from 'electron';
import { spawn } from 'node:child_process';
import { onPowerMonitorEvent } from '../powerMonitorHub.js';
import {
  REMOTE_DESKTOP_CHANNEL,
  DeviceLinkError,
  parseClipboardContent,
  parseDesktopFilePoint,
  parseRemoteDesktopRequest,
  remoteDesktopRequiresEncryption,
} from '@cindy/device-link';
import { createHash } from 'node:crypto';
import { DiagnosticRepeatLimiter, desktopDiagnosticCode } from '../../shared/remoteDesktopDiagnostics';
import {
  DEFAULT_VIEWER_PREFERENCES,
  LIVE_SCREEN_EMBED,
  REMOTE_VIEWER,
  type RemoteViewerPreferences,
  type RemoteViewerTarget,
} from '../../shared/remoteDesktopViewer.js';
import {
  activeOwnerScopeKey,
  getPersistedAppSessionMode,
  isAppSessionBoundaryPending,
} from '../appSessionState.js';
import { getAppCapabilities } from '../appCapabilities.js';
import {
  getSelfDeviceId,
  remoteInvoke,
  getDeviceLinkStatus,
  getDeviceLinkPeerLinks,
  hasDirectDesktopFilePath,
  getUnresponsiveDeviceIds,
} from '../device-link/index.js';
import { peerLinkIsDirect } from './linkPath.js';
import { loadDesktopVideoIceConfig } from '../remote-desktop/iceConfig.js';
import {
  assertTrustedAppRendererEvent,
  isTrustedTopLevelCindyRendererEvent,
  isTrustedCindyRendererWindow,
} from '../security/trustedAppRenderer.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { createLogger } from '../logger.js';
import { ResourceUsageWindowController } from '../resource-usage-window/controller.js';
import { createResourceUsageWindow } from '../resource-usage-window/window.js';
import type { SupportedLocale } from '../../shared/locale.js';
import { t } from '../i18n.desktop.js';
import { markRemoteDesktopViewer } from './registry.js';
import { extractIpcError } from '../../shared/ipcError.js';
import { RemoteViewerConnection } from './connection.js';
import { settleViewerFailure } from './requestFailure.js';
import { EmbeddedLiveScreens } from './embedded.js';
import type { PluginLiveScreenViews } from './pluginViews.js';
import { LIVE_SCREEN_RELAY } from '../../shared/liveScreenView.js';
import { disposeIdleViewerCredentials, ViewerCredentials } from './credentials.js';
import { readViewerPreferences, writeViewerPreferences } from './preferences.js';
import { readViewerResolution, writeViewerResolution } from './resolutionMemory.js';
import {
  requestDesktopInputPermission,
  resolveDesktopInputBinary,
} from '../remote-desktop/inputHost.js';
import { MAC_ACCESSIBILITY_SETTINGS_URL } from '../computer-permission-guide/request.js';
import {
  ViewerShortcutCaptureController,
  shouldCaptureViewerShortcuts,
} from './shortcutCaptureCore.js';
import { desktopFileClipboard } from '../remote-desktop/fileClipboardCore.js';
import { ClipboardCounter } from '../remote-desktop/clipboardCounter.js';
import {
  desktopClipboardCanClear,
  desktopClipboardEmptyIsCleared,
  transferDesktopClipboardContent,
} from '../remote-desktop/clipboard.js';

const log = createLogger('remote-viewer');
const relayTimeouts = new DiagnosticRepeatLimiter();

export const DEFAULT_INACTIVE_BOUND_VIEWER_IDLE_MS = 5 * 60_000;

async function requestRemote<T>(
  device: string,
  request: unknown,
  check: () => void,
  cancelWait?: AbortSignal,
  relay?: ViewerRelay,
  sender?: WebContents,
): Promise<T> {
  check();
  if (!getAppCapabilities().canUseDeviceLink || isAppSessionBoundaryPending())
    throw new Error('DESKTOP_STOPPED');
  const startedAt = Date.now();
  const startedMonotonic = performance.now();
  try {
    const preSend = () => {
      cancelWait?.throwIfAborted();
      check();
      if (!getAppCapabilities().canUseDeviceLink || isAppSessionBoundaryPending())
        throw new Error('DESKTOP_STOPPED');
    };
    if (relay && !sender) throw new Error('DESKTOP_STOPPED');
    const result = relay && sender
      ? await relay(sender, device, request, preSend, cancelWait)
      : await remoteInvoke(device, REMOTE_DESKTOP_CHANNEL, [request], { cancelWait, preSend });
    if (!result.ok && remoteDesktopRequiresEncryption(result.error.code, result.error.message))
      throw new Error('DESKTOP_ENCRYPTION_REQUIRED');
    if (!result.ok)
      throw new Error(result.error.code === 'IPC_ERROR' ? result.error.message : result.error.code);
    return result.result as T;
  } catch (error) {
    if (cancelWait?.aborted) throw error;
    try {
      const parsed = parseRemoteDesktopRequest(request);
      const lease = 'lease' in parsed ? parsed.lease : null;
      const code = desktopDiagnosticCode(
        error instanceof DeviceLinkError
          ? error.code
          : (extractIpcError(error)?.message ?? error),
      );
      const failedAt = performance.now();
      const timeout =
        code === 'INVOKE_TIMEOUT'
          ? relayTimeouts.admit(`${device}\0${parsed.op}`, failedAt)
          : null;
      const record = timeout ? log.warn : log.debug;
      record('desktop request failed', {
        path: 'relay',
        ...timeout,
        at: Date.now(),
        startedAt,
        elapsedMs: failedAt - startedMonotonic,
        operation: parsed.op,
        session: lease ? createHash('sha256').update(lease).digest('hex').slice(0, 16) : null,
        code,
        signaling: getDeviceLinkStatus(),
        peerUnresponsive: getUnresponsiveDeviceIds().includes(device),
        inFlight: error instanceof DeviceLinkError ? (error.inFlight ?? null) : null,
      });
    } catch {
    }
    const parsed = extractIpcError(error);
    if (remoteDesktopRequiresEncryption(
      error instanceof DeviceLinkError ? error.code : parsed?.code,
      parsed?.message ?? (error instanceof Error ? error.message : ''),
    )) throw new Error('DESKTOP_ENCRYPTION_REQUIRED');
    if (error instanceof DeviceLinkError) throw new Error(error.code);
    if (parsed?.code === 'DEVICE_LINK_CONTROL_DISABLED') throw new Error('REMOTE_DISABLED');
    if (parsed)
      throw new Error(
        /^(DESKTOP|CLIPBOARD|CREDENTIAL)_[A-Z_]+$/.test(parsed.message)
          ? parsed.message
          : parsed.code,
      );
    throw error;
  }
}

const MAX_MULTI_DISPLAY_WINDOWS = 8;
const UNUSED_VIEWER_IDLE_MS = 15_000;
const TAB_BAR_DROP_TOP_MARGIN = 12;
const TAB_BAR_DROP_HEIGHT = 96;

type PlacementDropPoint = { screenX: number; screenY: number };

type Entry = {
  floating: FloatingViewer | null;
  window: BrowserWindow | null;
  controller: ResourceUsageWindowController;
  connection: RemoteViewerConnection;
  shortcutCapture: ViewerShortcutCaptureController;
  inputCaptured: boolean;
  idleDisposeTimer: ReturnType<typeof setTimeout> | null;
  pendingPlacement: { sourceWindow: BrowserWindow | null; dropPoint?: PlacementDropPoint } | null;
  role: 'primary' | 'child';
  ownedDisplayIds: Set<string> | null;
  pendingActivate: { displayId: string; seq: number } | null;
  lastGroupSignature: string;
};

export class RemoteDesktopViewerWindows {
  private preparedFirstViewer = false;
  private entries = new Set<Entry>();
  private readonly audioOwners = new Map<string, Entry>();
  private readonly closingEntries = new Map<Entry, { deviceId: string | null; promise: Promise<void> }>();
  private readonly displayReleaseWaiters = new Set<() => void>();
  private activateSeq = 0;
  private dropTargetEntry: Entry | null = null;
  private pluginViews: PluginLiveScreenViews | null = null;
  private embedded = new EmbeddedLiveScreens({
    owner: activeOwnerScopeKey,
    available: () => getAppCapabilities().canUseDeviceLink && !isAppSessionBoundaryPending(),
    selfDeviceId: getSelfDeviceId,
    request: requestRemote,
    requestFor: sender => (device, message, check, cancel) => requestRemote(device, message, check, cancel, this.relay, sender),
    ice: loadDesktopVideoIceConfig,
  });
  private locale: SupportedLocale | null = null;
  private disposePowerMonitorListeners: (() => void) | null = null;
  private lastActiveTargetsSignature = '';
  constructor(
    private readonly isOpenSender: (sender: WebContents) => boolean,
    private readonly isRelayHost: (sender: WebContents) => boolean = isOpenSender,
    private readonly inactiveBoundIdleMs = DEFAULT_INACTIVE_BOUND_VIEWER_IDLE_MS,
    private readonly enableSpareReplenish = true,
    private readonly relay?: ViewerRelay,
  ) {}
  activeDesktopTargetDeviceIds(): string[] {
    const ids = new Set<string>();
    for (const candidate of this.entries) {
      if (
        candidate.connection.active &&
        candidate.connection.isCurrentOwner() &&
        candidate.connection.target?.deviceId &&
        !candidate.connection.target.handoff &&
        !candidate.connection.target.screen
      ) {
        ids.add(candidate.connection.target.deviceId);
      }
    }
    return [...ids].sort();
  }
  private notifyActiveTargetsChanged(): void {
    const ids = this.activeDesktopTargetDeviceIds();
    const signature = ids.join('\0');
    if (signature === this.lastActiveTargetsSignature) return;
    this.lastActiveTargetsSignature = signature;
    const windows = typeof BrowserWindow?.getAllWindows === 'function'
      ? BrowserWindow.getAllWindows()
      : [];
    for (const win of windows) {
      if (win.isDestroyed() || win.webContents.isDestroyed()) continue;
      if (!this.isOpenSender(win.webContents)) continue;
      try {
        win.webContents.send(REMOTE_VIEWER.ACTIVE_TARGETS_CHANGED, ids);
      } catch {
      }
    }
  }
  private activeDesktopEntries(deviceId: string, exclude?: Entry): Entry[] {
    const result: Entry[] = [];
    for (const candidate of this.entries) {
      if (
        candidate !== exclude &&
        candidate.connection.active &&
        candidate.connection.isCurrentOwner() &&
        candidate.connection.target?.deviceId === deviceId &&
        !candidate.connection.target.handoff &&
        !candidate.connection.target.screen
      ) {
        result.push(candidate);
      }
    }
    return result;
  }
  private isActiveViewerSender(sender: WebContents): boolean {
    for (const candidate of this.entries) {
      if (
        candidate.window &&
        !candidate.window.isDestroyed() &&
        candidate.window.webContents === sender &&
        candidate.connection.active
      ) {
        return true;
      }
    }
    return false;
  }
  private resolveAudioOwner(deviceId: string, group = this.activeDesktopEntries(deviceId)): Entry | null {
    if (group.length === 0) {
      this.audioOwners.delete(deviceId);
      return null;
    }
    const existing = this.audioOwners.get(deviceId);
    if (existing && group.includes(existing)) return existing;
    const elected = group[0]!;
    this.audioOwners.set(deviceId, elected);
    return elected;
  }
  private ownedDisplaysFor(entry: Entry, group: Entry[]): string[] {
    if (entry.ownedDisplayIds !== null) return [...entry.ownedDisplayIds];
    const allIds = entry.connection.displayIds;
    const claimed = new Set<string>();
    for (const other of group) {
      if (other === entry) continue;
      if (other.ownedDisplayIds !== null) {
        for (const id of other.ownedDisplayIds) claimed.add(id);
      } else {
        for (const id of other.connection.activeDisplayIds) claimed.add(id);
      }
    }
    if (allIds.length > 0) return allIds.filter((id) => !claimed.has(id));
    return entry.connection.activeDisplayId ? [entry.connection.activeDisplayId] : [];
  }
  private normalizeGroupOwnership(deviceId: string, group = this.activeDesktopEntries(deviceId)): void {
    if (group.length === 0) return;
    if (group.length === 1) {
      group[0]!.role = 'primary';
      group[0]!.ownedDisplayIds = null;
      return;
    }
    const primaries = group.filter((item) => item.role === 'primary');
    const primary = primaries[0] ?? group[0]!;
    primary.role = 'primary';
    primary.ownedDisplayIds = null;
    for (const member of group) {
      if (member === primary) continue;
      member.role = 'child';
      if (member.ownedDisplayIds === null) {
        const activeId = member.connection.activeDisplayId;
        member.ownedDisplayIds = activeId ? new Set([activeId]) : new Set<string>();
      }
    }
  }
  private siblingStateFor(entry: Entry): {
    siblingDisplays?: string[];
    ownedDisplays?: string[];
    hasSiblingWindows?: boolean;
    windowRole?: 'primary' | 'child';
    dropTarget?: boolean;
    activateDisplayId?: string;
    activateDisplaySeq?: number;
    audioOwner?: boolean;
  } {
    const target = entry.connection.target;
    if (!target || target.handoff || target.screen || !entry.connection.active) return {};
    const group = this.activeDesktopEntries(target.deviceId);
    const owner = this.resolveAudioOwner(target.deviceId, group);
    const activate = entry.pendingActivate;
    const dropTarget = this.dropTargetEntry === entry;
    if (group.length <= 1) {
      return {
        windowRole: 'primary',
        ...(dropTarget ? { dropTarget: true } : {}),
        ...(activate
          ? { activateDisplayId: activate.displayId, activateDisplaySeq: activate.seq }
          : {}),
      };
    }
    const siblingDisplays = [
      ...new Set(
        group
          .filter((item) => item !== entry)
          .flatMap((item) =>
            item.ownedDisplayIds !== null
              ? [...item.ownedDisplayIds]
              : item.connection.activeDisplayIds,
          ),
      ),
    ];
    const ownedDisplays = entry.ownedDisplayIds !== null ? [...entry.ownedDisplayIds] : undefined;
    return {
      siblingDisplays,
      ...(ownedDisplays ? { ownedDisplays } : {}),
      hasSiblingWindows: true,
      windowRole: entry.role,
      ...(dropTarget ? { dropTarget: true } : {}),
      ...(activate
        ? { activateDisplayId: activate.displayId, activateDisplaySeq: activate.seq }
        : {}),
      audioOwner: owner === entry,
    };
  }
  private nativeTitleFor(entry: Entry): string {
    const target = entry.connection.target;
    const multi =
      target && !target.handoff && !target.screen
        ? this.activeDesktopEntries(target.deviceId).length > 1
        : false;
    const displayLabel = multi ? entry.connection.displayName() : null;
    return [target?.name, displayLabel, t('remoteDesktop.title')].filter(Boolean).join(' · ');
  }
  private syncPeerGroup(deviceId?: string | null, skipSendEntry?: Entry): void {
    if (!deviceId) return;
    const group = this.activeDesktopEntries(deviceId);
    this.normalizeGroupOwnership(deviceId, group);
    this.resolveAudioOwner(deviceId, group);
    for (const member of group) {
      const title = this.nativeTitleFor(member);
      const snapshot = member.connection.snapshot();
      const prefs = snapshot.preferences;
      const prefSig = prefs
        ? (Object.keys(DEFAULT_VIEWER_PREFERENCES) as (keyof RemoteViewerPreferences)[])
            .map((key) => `${key}=${String(prefs[key])}`)
            .join(':')
        : '';
      const signature = `${title}|${snapshot.windowRole ?? 'primary'}|${snapshot.dropTarget ?? false}|${snapshot.audioOwner ?? true}|${snapshot.hasSiblingWindows ?? false}|${(snapshot.ownedDisplays ?? []).join(',')}|${(snapshot.siblingDisplays ?? []).join(',')}|${snapshot.activateDisplaySeq ?? 0}:${snapshot.activateDisplayId ?? ''}|${prefSig}`;
      if (member.lastGroupSignature === signature) continue;
      member.lastGroupSignature = signature;
      if (member === skipSendEntry) continue;
      const win = member.window;
      if (!win || win.isDestroyed()) continue;
      try {
        win.setTitle(title);
      } catch {
      }
      if (!win.webContents.isDestroyed()) {
        try {
          win.webContents.send(REMOTE_VIEWER.ACTIVE, snapshot);
        } catch {
        }
      }
    }
    for (const waiter of [...this.displayReleaseWaiters]) waiter();
  }
  private hasOtherClosingEntry(deviceId: string, exclude?: Entry): boolean {
    for (const [entry, info] of this.closingEntries) {
      if (entry !== exclude && info.deviceId === deviceId) return true;
    }
    return false;
  }
  private async waitForClosingEntries(deviceId: string, exclude?: Entry): Promise<void> {
    const pending: Promise<void>[] = [];
    for (const [entry, info] of this.closingEntries) {
      if (entry !== exclude && info.deviceId === deviceId) {
        pending.push(info.promise);
      }
    }
    if (pending.length > 0) await Promise.all(pending);
  }
  private closeChildEntry(entry: Entry): Promise<void> {
    const existing = this.closingEntries.get(entry);
    if (existing) return existing.promise;
    const deviceId = entry.connection.target?.deviceId ?? null;
    if (this.dropTargetEntry === entry) this.dropTargetEntry = null;
    const closeGen = entry.connection.generation;
    let promise!: Promise<void>;
    promise = (async () => {
      try {
        try {
          await entry.connection.closeAndWait(closeGen);
        } catch {
          await entry.connection.deactivate();
        }
        if (entry.connection.active) return;
        entry.ownedDisplayIds = null;
        entry.pendingActivate = null;
        entry.role = 'primary';
        if (entry.window && !entry.window.isDestroyed()) {
          entry.controller.close(entry.window.webContents);
        }
      } finally {
        if (this.closingEntries.get(entry)?.promise === promise) {
          this.closingEntries.delete(entry);
        }
      }
    })();
    this.closingEntries.set(entry, { deviceId, promise });
    return promise;
  }
  private waitForDisplayRelease(
    entry: Entry,
    displayId: string,
    timeoutMs = 2000,
  ): Promise<boolean> {
    if (!entry.connection.active || entry.connection.activeDisplayId !== displayId) {
      return Promise.resolve(true);
    }
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const done = (released: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.displayReleaseWaiters.delete(check);
        resolve(released);
      };
      const check = () => {
        if (!entry.connection.active || entry.connection.activeDisplayId !== displayId) {
          done(true);
        }
      };
      const timer = setTimeout(() => done(false), timeoutMs);
      timer.unref?.();
      this.displayReleaseWaiters.add(check);
    });
  }
  private findSiblingAtPoint(
    deviceId: string,
    dropPoint: PlacementDropPoint,
    exclude: Entry,
  ): Entry | null {
    const candidates = this.activeDesktopEntries(deviceId, exclude).filter(
      (item) => item.window && !item.window.isDestroyed(),
    );
    const ordered = [
      ...candidates.filter((item) => item.window!.isFocused()),
      ...candidates.filter((item) => !item.window!.isFocused()),
    ];
    for (const candidate of ordered) {
      const bounds = candidate.window!.getBounds();
      const dropBottom = bounds.y + Math.min(bounds.height, TAB_BAR_DROP_HEIGHT);
      if (
        dropPoint.screenX >= bounds.x &&
        dropPoint.screenX <= bounds.x + bounds.width &&
        dropPoint.screenY >= bounds.y - TAB_BAR_DROP_TOP_MARGIN &&
        dropPoint.screenY <= dropBottom
      ) {
        return candidate;
      }
    }
    return null;
  }
  private moveWindowToPoint(win: BrowserWindow, dropPoint: PlacementDropPoint): void {
    if (win.isDestroyed()) return;
    const bounds = win.getBounds();
    if (typeof screen?.getDisplayNearestPoint === 'function') {
      const targetDisplay = screen.getDisplayNearestPoint({
        x: Math.round(dropPoint.screenX),
        y: Math.round(dropPoint.screenY),
      });
      const area = targetDisplay.workArea;
      const width = Math.min(bounds.width, area.width);
      const height = Math.min(bounds.height, area.height);
      const x = Math.max(
        area.x,
        Math.min(area.x + area.width - width, Math.round(dropPoint.screenX - width / 2)),
      );
      const y = Math.max(
        area.y,
        Math.min(area.y + area.height - height, Math.round(dropPoint.screenY - 22)),
      );
      win.setBounds({ width, height, x, y });
    }
  }
  private placeSiblingWindow(
    win: BrowserWindow,
    sourceWindow: BrowserWindow | null,
    deviceId: string,
    exclude: Entry,
    dropPoint?: PlacementDropPoint,
  ): void {
    if (win.isDestroyed()) return;
    const bounds = win.getBounds();
    if (dropPoint && typeof screen?.getDisplayNearestPoint === 'function') {
      const targetDisplay = screen.getDisplayNearestPoint({
        x: Math.round(dropPoint.screenX),
        y: Math.round(dropPoint.screenY),
      });
      const area = targetDisplay.workArea;
      const width = Math.min(bounds.width, area.width);
      const height = Math.min(bounds.height, area.height);
      const x = Math.max(
        area.x,
        Math.min(area.x + area.width - width, Math.round(dropPoint.screenX - width / 2)),
      );
      const y = Math.max(
        area.y,
        Math.min(area.y + area.height - height, Math.round(dropPoint.screenY - 22)),
      );
      win.setBounds({ width, height, x, y });
      return;
    }
    const allDisplays =
      typeof screen?.getAllDisplays === 'function' ? screen.getAllDisplays() : [];
    if (allDisplays.length > 1 && typeof screen.getDisplayMatching === 'function') {
      const occupied = new Set<number>();
      for (const peer of this.activeDesktopEntries(deviceId, exclude)) {
        if (peer.window && !peer.window.isDestroyed()) {
          occupied.add(screen.getDisplayMatching(peer.window.getBounds()).id);
        }
      }
      if (sourceWindow && !sourceWindow.isDestroyed()) {
        occupied.add(screen.getDisplayMatching(sourceWindow.getBounds()).id);
      }
      const free = allDisplays.find((display) => !occupied.has(display.id));
      if (free) {
        const area = free.workArea;
        const width = Math.min(bounds.width, area.width);
        const height = Math.min(bounds.height, area.height);
        win.setBounds({
          width,
          height,
          x: Math.round(area.x + (area.width - width) / 2),
          y: Math.round(area.y + (area.height - height) / 2),
        });
        return;
      }
    }
    if (
      sourceWindow &&
      !sourceWindow.isDestroyed() &&
      typeof screen?.getDisplayMatching === 'function'
    ) {
      const sourceBounds = sourceWindow.getBounds();
      const area = screen.getDisplayMatching(sourceBounds).workArea;
      const width = Math.min(bounds.width, area.width);
      const height = Math.min(bounds.height, area.height);
      const offset = 36;
      const x = Math.max(area.x, Math.min(area.x + area.width - width, sourceBounds.x + offset));
      const y = Math.max(area.y, Math.min(area.y + area.height - height, sourceBounds.y + offset));
      win.setBounds({ width, height, x: Math.round(x), y: Math.round(y) });
    }
  }
  prewarm(): void {
    if (isAppSessionBoundaryPending()) return;
    if (!getAppCapabilities().canUseDeviceLink && getPersistedAppSessionMode() !== 'cloud') return;
    if (![...this.entries].some((e) => e.connection.target === null))
      this.create().controller.prewarm();
  }
  open(sender: WebContents, target: RemoteViewerTarget): void {
    if (
      !this.isOpenSender(sender) ||
      !getAppCapabilities().canUseDeviceLink ||
      isAppSessionBoundaryPending()
    )
      throwIpcError('PERMISSION_DENIED', 'Remote desktop unavailable');
    const deviceId = typeof target?.deviceId === 'string' ? target.deviceId.trim() : '';
    const displayId =
      typeof target?.displayId === 'string' && target.displayId.trim()
        ? target.displayId.trim()
        : undefined;
    if (
      !target ||
      !deviceId ||
      target.deviceId.length > 256 ||
      deviceId === getSelfDeviceId() ||
      typeof target.name !== 'string' ||
      target.name.length > 256 ||
      (target.displayId !== undefined &&
        (!displayId || displayId.length > 128 || target.handoff !== undefined)) ||
      (target.handoff !== undefined &&
        (typeof target.handoff !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(target.handoff)))
    )
      throwIpcError('INVALID_PARAMS', 'Invalid remote desktop target');
    let entry: Entry | undefined;
    if (displayId) {
      entry = [...this.entries].find(
        (e) =>
          e.connection.target?.deviceId === deviceId &&
          !e.connection.target.handoff &&
          !e.connection.target.screen &&
          (e.connection.activeDisplayId === displayId ||
            (e.connection.active &&
              e.connection.isCurrentOwner() &&
              this.ownsRequestedDisplay(e, displayId))),
      );
      if (!entry) {
        if (this.activeDesktopEntries(deviceId).length >= MAX_MULTI_DISPLAY_WINDOWS) {
          throwIpcError('PRECONDITION_FAILED', 'DESKTOP_DISPLAY_BUSY');
        }
        entry = [...this.entries].find((e) => !e.connection.target) ?? this.create();
      }
    } else {
      entry =
        this.activeDesktopEntries(deviceId)[0] ??
        [...this.entries].find((e) => e.connection.target?.deviceId === deviceId);
      if (!entry) entry = [...this.entries].find((e) => !e.connection.target) ?? this.create();
    }
    this.clearIdleDisposeTimer(entry);
    const normalized: RemoteViewerTarget = {
      deviceId,
      name: target.name,
      ...(displayId ? { displayId } : {}),
      ...(target.handoff ? { handoff: target.handoff } : {}),
    };
    const current = entry.connection.target;
    const isLive = entry.connection.active && entry.connection.isCurrentOwner();
    const matchesRequestedDisplay = !displayId || this.ownsRequestedDisplay(entry, displayId);
    const keepActiveWholeDesktop =
      isLive &&
      current?.deviceId === deviceId &&
      !current.handoff &&
      matchesRequestedDisplay;
    const sameActiveScope =
      isLive &&
      current?.deviceId === deviceId &&
      current.handoff === normalized.handoff &&
      matchesRequestedDisplay;
    if (!keepActiveWholeDesktop && !sameActiveScope) {
      this.setInputCaptured(entry, false);
      entry.lastGroupSignature = '';
      entry.pendingActivate = null;
      const openingChild = Boolean(displayId && this.activeDesktopEntries(deviceId, entry).length > 0);
      entry.role = openingChild ? 'child' : 'primary';
      entry.ownedDisplayIds = openingChild && displayId ? new Set([displayId]) : null;
      entry.floating?.restore(false);
      entry.connection.bind(normalized);
      if (openingChild) {
        const sibling = this.activeDesktopEntries(deviceId, entry)[0]!;
        entry.pendingPlacement = { sourceWindow: sibling.window };
      }
      if (!entry.controller.open(sender)) {
        this.notifyActiveTargetsChanged();
      }
    } else {
      if (current && normalized.name.trim() && current.name !== normalized.name) {
        entry.connection.updateTargetName(normalized.name);
      }
      if (displayId) {
        this.activateExistingWindow(entry, deviceId, displayId, sender);
      } else {
        entry.controller.open(sender);
      }
    }
    if (this.enableSpareReplenish) this.prewarm();
  }
  private ownsRequestedDisplay(entry: Entry, displayId: string): boolean {
    return (
      entry.connection.activeDisplayIds.includes(displayId) ||
      entry.ownedDisplayIds?.has(displayId) === true
    );
  }
  private activateExistingWindow(
    entry: Entry,
    deviceId: string,
    displayId: string,
    sender: WebContents,
  ): void {
    if (
      entry.connection.activeDisplayId !== displayId ||
      (entry.pendingActivate !== null && entry.pendingActivate.displayId !== displayId)
    ) {
      entry.pendingActivate = { displayId, seq: ++this.activateSeq };
      this.syncPeerGroup(deviceId);
    }
    entry.controller.open(sender);
  }
  private async transferDisplayToWindow(
    sourceEntry: Entry,
    targetEntry: Entry,
    displayId: string,
    sender: WebContents,
    activate = true,
  ): Promise<void> {
    const deviceId = sourceEntry.connection.target?.deviceId;
    if (!deviceId || sourceEntry === targetEntry) return;
    this.dropTargetEntry = null;
    const group = this.activeDesktopEntries(deviceId);
    const sourceOwned = this.ownedDisplaysFor(sourceEntry, group);
    const remainingOwned = sourceOwned.filter((id) => id !== displayId);
    const closingSource = remainingOwned.length === 0;
    if (closingSource && sourceEntry.role === 'primary') return;
    const prevSourceOwned = sourceEntry.ownedDisplayIds ? new Set(sourceEntry.ownedDisplayIds) : null;
    const prevTargetOwned = targetEntry.ownedDisplayIds ? new Set(targetEntry.ownedDisplayIds) : null;
    let switchSeq: number | null = null;
    const rollback = () => {
      if (sourceEntry.connection.active) {
        sourceEntry.ownedDisplayIds = prevSourceOwned;
        if (switchSeq !== null && sourceEntry.pendingActivate?.seq === switchSeq) {
          sourceEntry.pendingActivate = null;
        }
      }
      if (targetEntry.connection.active) {
        targetEntry.ownedDisplayIds = prevTargetOwned;
      }
      this.syncPeerGroup(deviceId);
    };
    if (sourceEntry.ownedDisplayIds !== null) sourceEntry.ownedDisplayIds.delete(displayId);
    if (targetEntry.ownedDisplayIds !== null) targetEntry.ownedDisplayIds.add(displayId);
    let released = true;
    if (closingSource) {
      await this.closeChildEntry(sourceEntry);
      released = !sourceEntry.connection.active;
    } else if (sourceEntry.connection.activeDisplayId === displayId && remainingOwned[0]) {
      switchSeq = ++this.activateSeq;
      sourceEntry.pendingActivate = { displayId: remainingOwned[0], seq: switchSeq };
      this.syncPeerGroup(deviceId);
      released = await this.waitForDisplayRelease(sourceEntry, displayId);
    }
    if (
      !released ||
      (sourceEntry.connection.active && sourceEntry.connection.activeDisplayId === displayId)
    ) {
      rollback();
      return;
    }
    if (!targetEntry.connection.active) {
      this.syncPeerGroup(deviceId);
      return;
    }
    if (activate) {
      targetEntry.pendingActivate = { displayId, seq: ++this.activateSeq };
    }
    this.syncPeerGroup(deviceId);
    if (
      targetEntry.window &&
      !targetEntry.window.isDestroyed() &&
      !targetEntry.window.webContents.isDestroyed()
    ) {
      targetEntry.controller.open(targetEntry.window.webContents);
    } else {
      targetEntry.controller.open(sender);
    }
  }
  private async returnChildToPrimary(
    childEntry: Entry,
    activateDisplay: boolean,
    activateDisplayId?: string,
  ): Promise<void> {
    const deviceId = childEntry.connection.target?.deviceId;
    if (!deviceId || this.closingEntries.has(childEntry)) return;
    if (this.dropTargetEntry === childEntry) this.dropTargetEntry = null;
    const siblings = this.activeDesktopEntries(deviceId, childEntry);
    const primary = siblings.find((item) => item.role === 'primary') ?? siblings[0] ?? null;
    const displayId = activateDisplayId ?? childEntry.connection.activeDisplayId ?? undefined;
    await this.closeChildEntry(childEntry);
    if (childEntry.connection.active) return;
    if (primary && primary.connection.active) {
      if (activateDisplay && displayId) {
        primary.pendingActivate = { displayId, seq: ++this.activateSeq };
      }
      this.syncPeerGroup(deviceId);
      if (
        primary.window &&
        !primary.window.isDestroyed() &&
        !primary.window.webContents.isDestroyed()
      ) {
        primary.controller.open(primary.window.webContents);
      }
      return;
    }
    this.syncPeerGroup(deviceId);
  }
  private handleDragHover(
    event: IpcMainInvokeEvent,
    generation: number,
    dropPoint: PlacementDropPoint | null,
  ): boolean {
    const sourceEntry = this.entry(event);
    try {
      sourceEntry.connection.check(generation);
    } catch {
      if (this.dropTargetEntry) {
        const previousDevice = this.dropTargetEntry.connection.target?.deviceId;
        this.dropTargetEntry = null;
        this.syncPeerGroup(previousDevice);
      }
      return false;
    }
    const sourceTarget = sourceEntry.connection.target;
    if (!sourceTarget || sourceTarget.handoff || sourceTarget.screen) return false;
    let nextTarget: Entry | null = null;
    if (dropPoint) {
      const group = this.activeDesktopEntries(sourceTarget.deviceId);
      const sourceOwned = this.ownedDisplaysFor(sourceEntry, group);
      if (sourceEntry.role === 'child' || sourceOwned.length > 1) {
        nextTarget = this.findSiblingAtPoint(sourceTarget.deviceId, dropPoint, sourceEntry);
      }
    }
    if (this.dropTargetEntry !== nextTarget) {
      this.dropTargetEntry = nextTarget;
      this.syncPeerGroup(sourceTarget.deviceId);
    }
    return Boolean(nextTarget);
  }
  private async openDisplay(
    event: IpcMainInvokeEvent,
    generation: number,
    displayId: string,
    dropPoint?: PlacementDropPoint,
  ): Promise<void> {
    const sourceEntry = this.entry(event);
    try {
      sourceEntry.connection.check(generation);
    } catch {
      throwIpcError('PRECONDITION_FAILED', 'DESKTOP_STOPPED');
    }
    const normalizedDisplayId = displayId.trim();
    if (
      !getAppCapabilities().canUseDeviceLink ||
      isAppSessionBoundaryPending()
    )
      throwIpcError('PERMISSION_DENIED', 'Remote desktop unavailable');
    if (
      !normalizedDisplayId ||
      normalizedDisplayId.length > 128 ||
      !sourceEntry.connection.canOpenDisplay(normalizedDisplayId)
    )
      throwIpcError('INVALID_PARAMS', 'Invalid display target');
    const sourceTarget = sourceEntry.connection.target!;
    if (this.dropTargetEntry) {
      this.dropTargetEntry = null;
      this.syncPeerGroup(sourceTarget.deviceId);
    }
    const group = this.activeDesktopEntries(sourceTarget.deviceId);
    const sourceOwned = this.ownedDisplaysFor(sourceEntry, group);
    if (dropPoint) {
      const targetSibling = this.findSiblingAtPoint(sourceTarget.deviceId, dropPoint, sourceEntry);
      if (targetSibling && (sourceEntry.role === 'child' || sourceOwned.length > 1)) {
        await this.transferDisplayToWindow(
          sourceEntry,
          targetSibling,
          normalizedDisplayId,
          event.sender,
          true,
        );
        return;
      }
    }
    if (sourceOwned.length <= 1 && sourceOwned.includes(normalizedDisplayId)) {
      if (dropPoint && sourceEntry.window && !sourceEntry.window.isDestroyed()) {
        this.moveWindowToPoint(sourceEntry.window, dropPoint);
      }
      return;
    }
    const existing = group.find(
      (candidate) =>
        candidate !== sourceEntry && this.ownsRequestedDisplay(candidate, normalizedDisplayId),
    );
    if (existing) {
      this.activateExistingWindow(existing, sourceTarget.deviceId, normalizedDisplayId, event.sender);
      return;
    }
    if (group.length >= MAX_MULTI_DISPLAY_WINDOWS) {
      throwIpcError('PRECONDITION_FAILED', 'DESKTOP_DISPLAY_BUSY');
    }
    if (sourceEntry.ownedDisplayIds !== null) {
      sourceEntry.ownedDisplayIds.delete(normalizedDisplayId);
    }
    const entry =
      [...this.entries].find(
        (e) =>
          !this.closingEntries.has(e) &&
          !e.connection.active &&
          e.connection.target?.deviceId === sourceTarget.deviceId &&
          !e.connection.target.handoff &&
          !e.connection.target.screen,
      ) ??
      [...this.entries].find((e) => !this.closingEntries.has(e) && !e.connection.target) ??
      this.create();
    this.clearIdleDisposeTimer(entry);
    this.setInputCaptured(entry, false);
    entry.lastGroupSignature = '';
    entry.pendingActivate = null;
    entry.role = 'child';
    entry.ownedDisplayIds = new Set([normalizedDisplayId]);
    entry.connection.bind({
      deviceId: sourceTarget.deviceId,
      name: sourceTarget.name,
      displayId: normalizedDisplayId,
    });
    entry.pendingPlacement = { sourceWindow: sourceEntry.window, ...(dropPoint ? { dropPoint } : {}) };
    entry.controller.open(event.sender);
    this.syncPeerGroup(sourceTarget.deviceId);
    if (this.enableSpareReplenish) this.prewarm();
  }
  private async mergeDisplay(
    event: IpcMainInvokeEvent,
    generation: number,
    displayId: string,
  ): Promise<void> {
    const sourceEntry = this.entry(event);
    try {
      sourceEntry.connection.check(generation);
    } catch {
      throwIpcError('PRECONDITION_FAILED', 'DESKTOP_STOPPED');
    }
    const normalizedDisplayId = displayId.trim();
    if (
      !normalizedDisplayId ||
      normalizedDisplayId.length > 128 ||
      !sourceEntry.connection.canOpenDisplay(normalizedDisplayId)
    )
      throwIpcError('INVALID_PARAMS', 'Invalid display target');
    const sourceTarget = sourceEntry.connection.target!;
    const group = this.activeDesktopEntries(sourceTarget.deviceId);
    const sourceOwned = this.ownedDisplaysFor(sourceEntry, group);
    if (sourceOwned.includes(normalizedDisplayId)) {
      if (sourceEntry.role === 'child') {
        await this.returnChildToPrimary(sourceEntry, true, normalizedDisplayId);
        return;
      }
      return;
    }
    const sibling = group.find(
      (candidate) =>
        candidate !== sourceEntry && this.ownsRequestedDisplay(candidate, normalizedDisplayId),
    );
    if (!sibling) return;
    await this.transferDisplayToWindow(sibling, sourceEntry, normalizedDisplayId, event.sender, true);
  }
  private async mergeAllDisplays(event: IpcMainInvokeEvent, generation: number): Promise<void> {
    const sourceEntry = this.entry(event);
    try {
      sourceEntry.connection.check(generation);
    } catch {
      throwIpcError('PRECONDITION_FAILED', 'DESKTOP_STOPPED');
    }
    const sourceTarget = sourceEntry.connection.target;
    if (!sourceTarget || sourceTarget.handoff || sourceTarget.screen) return;
    if (sourceEntry.role === 'child') {
      await this.returnChildToPrimary(sourceEntry, true);
      return;
    }
    const siblings = this.activeDesktopEntries(sourceTarget.deviceId, sourceEntry);
    await Promise.all(siblings.map((sibling) => this.closeChildEntry(sibling)));
    await this.waitForClosingEntries(sourceTarget.deviceId, sourceEntry);
    sourceEntry.ownedDisplayIds = null;
    this.syncPeerGroup(sourceTarget.deviceId);
  }
  getPrimaryActiveTarget(): { deviceId: string; deviceName?: string } | null {
    for (const entry of this.entries) {
      const target = entry.connection.target;
      if (target && !target.handoff && entry.connection.active) {
        return { deviceId: target.deviceId, deviceName: target.name };
      }
    }
    return null;
  }
  setLocale(locale: SupportedLocale): void {
    this.locale = locale;
    for (const e of this.entries) e.controller.setLocale(locale);
  }
  dispose(): void {
    this.disposePowerMonitorListeners?.();
    this.disposePowerMonitorListeners = null;
    this.reset();
  }
  reset(): void {
    this.pluginViews?.endAll();
    this.embedded.endAll();
    this.audioOwners.clear();
    this.closingEntries.clear();
    this.displayReleaseWaiters.clear();
    this.dropTargetEntry = null;
    const entries = [...this.entries];
    this.entries.clear();
    for (const e of entries) {
      this.clearIdleDisposeTimer(e);
      e.shortcutCapture.dispose();
      e.connection.deactivate();
      e.controller.dispose();
      this.clearIdleDisposeTimer(e);
    }
    disposeIdleViewerCredentials();
    this.notifyActiveTargetsChanged();
  }
  private clearIdleDisposeTimer(entry: Entry): void {
    if (!entry.idleDisposeTimer) return;
    clearTimeout(entry.idleDisposeTimer);
    entry.idleDisposeTimer = null;
  }
  private scheduleIdleDispose(entry: Entry, unused = false): void {
    if (!unused && !entry.connection.target) return;
    this.clearIdleDisposeTimer(entry);
    const delay = unused ? UNUSED_VIEWER_IDLE_MS : this.inactiveBoundIdleMs;
    if (!this.entries.has(entry) || delay <= 0) return;
    entry.idleDisposeTimer = setTimeout(() => {
      entry.idleDisposeTimer = null;
      if (!this.entries.has(entry) || entry.connection.active || unused !== (entry.connection.target === null)) {
        return;
      }
      if (entry.window && !entry.window.isDestroyed() && entry.window.isVisible()) {
        this.scheduleIdleDispose(entry, unused);
        return;
      }
      this.entries.delete(entry);
      entry.shortcutCapture.dispose();
      entry.connection.deactivate();
      entry.controller.dispose();
      this.clearIdleDisposeTimer(entry);
      if (!unused) this.prewarm();
    }, delay);
    entry.idleDisposeTimer.unref?.();
  }
  private syncShortcutCapture(entry: Entry): void {
    const win = entry.window;
    const enabled = entry.connection.captureSystemShortcutsPreference;
    if (!enabled) {
      entry.shortcutCapture.resetStatus();
      return;
    }
    const target = entry.connection.target;
    const active = Boolean(
      win &&
        !win.isDestroyed() &&
        !win.isMinimized() &&
        win.isVisible() &&
        entry.connection.active &&
        shouldCaptureViewerShortcuts({
          platform: process.platform,
          fullscreen: win.isFullScreen(),
          focused: win.isFocused(),
          inputCaptured: entry.inputCaptured,
          controlling: entry.connection.isControlling,
          enabled,
          desktopTarget: Boolean(target && !target.screen),
        }),
    );
    entry.shortcutCapture.sync(active);
  }
  private setInputCaptured(entry: Entry, captured: boolean): void {
    entry.inputCaptured = captured;
    const win = entry.window;
    if (win && !win.isDestroyed()) win.webContents.setIgnoreMenuShortcuts(captured);
    this.syncShortcutCapture(entry);
  }
  private requestClose(entry: Entry): void {
    const win = entry.window;
    if (!win || win.isDestroyed()) return;
    if (!entry.connection.active) {
      entry.controller.close(win.webContents);
      return;
    }
    const target = entry.connection.target;
    if (
      entry.role === 'child' &&
      target &&
      !target.handoff &&
      !target.screen &&
      this.activeDesktopEntries(target.deviceId, entry).length > 0
    ) {
      void this.returnChildToPrimary(entry, false);
      return;
    }
    win.webContents.send(REMOTE_VIEWER.CLOSE_REQUESTED, entry.connection.generation);
  }
  private create(): Entry {
    const counter = new ClipboardCounter(resolveDesktopInputBinary);
    const credentials: ViewerCredentials = new ViewerCredentials({
      request: (message, check) => requestRemote(connection.target!.deviceId, message, check, undefined, this.relay, entry.window?.webContents),
    });
    const connection: RemoteViewerConnection = new RemoteViewerConnection({
      owner: activeOwnerScopeKey,
      directFiles: hasDirectDesktopFilePath,
      downloads: () => app.getPath('downloads'),
      fileClipboard: desktopFileClipboard(() => counter.read(), () => clipboard.availableFormats()),
      readClipboard: () => clipboard.readText(),
      writeClipboard: (value) => clipboard.writeText(value),
      preferences: readViewerPreferences,
      savePreferences: async (device, patch) => {
        if (
          patch.privacyScreen !== undefined &&
          entry.connection.isWindowsDesktop &&
          patch.privacyScreen !== entry.connection.privacyScreenPreference
        ) {
          const siblings = this.activeDesktopEntries(device, entry);
          if (siblings.length > 0) {
            await Promise.all(siblings.map((sibling) => this.closeChildEntry(sibling)));
          }
          await this.waitForClosingEntries(device, entry);
          entry.role = 'primary';
          entry.ownedDisplayIds = null;
          this.syncPeerGroup(device);
        }
        const saved = await writeViewerPreferences(device, patch);
        for (const candidate of this.entries) {
          if (candidate !== entry && candidate.connection.target?.deviceId === device) {
            candidate.connection.applyExternalPreferences(saved);
            this.syncShortcutCapture(candidate);
          }
        }
        this.syncShortcutCapture(entry);
        this.syncPeerGroup(device, entry);
        return saved;
      },
      resolution: readViewerResolution,
      saveResolution: writeViewerResolution,
      hasSiblingDesktop: () => {
        const deviceId = entry.connection.target?.deviceId;
        return Boolean(
          deviceId &&
            (this.activeDesktopEntries(deviceId, entry).length > 0 ||
              this.hasOtherClosingEntry(deviceId, entry)),
        );
      },
      siblingState: () => this.siblingStateFor(entry),
      onDisplayChanged: () => this.syncPeerGroup(entry.connection.target?.deviceId),
      onPreferencesChanged: () => this.syncPeerGroup(entry.connection.target?.deviceId, entry),
      onControlChanged: () => this.syncShortcutCapture(entry),
      channel: (generation, id, request) => {
        const win = entry.window;
        if (!win || win.isDestroyed()) return false;
        win.webContents.send(REMOTE_VIEWER.CHANNEL_REQUEST, { generation, id, request });
        return true;
      },
      focused: () => !entry.floating?.active && entry.window?.isFocused() === true,
      clipboard: {
        version: (current) => {
          if (!current()) return Promise.reject(new Error('DESKTOP_STOPPED'));
          return counter.read();
        },
        stop: () => counter.stop(),
        read: async (current, concealed) =>
          JSON.stringify(
            await transferDesktopClipboardContent('copy', undefined, current, () => {}, {
              sync: true,
              concealed,
            }),
          ),
        ...(desktopClipboardCanClear()
          ? {
              clear: async (version: string, current: () => boolean) => {
                const result = await transferDesktopClipboardContent(
                  'clear',
                  undefined,
                  current,
                  () => {},
                  { sync: true, version },
                );
                if (!result || !('version' in result))
                  throw new Error('DESKTOP_CLIPBOARD_WRITE_FAILED');
                return result.version;
              },
            }
          : {}),
        emptyIsCleared: desktopClipboardEmptyIsCleared,
        write: async (json, version, current) => {
          const result = await transferDesktopClipboardContent(
            'paste',
            parseClipboardContent(json),
            current,
            () => {},
            { sync: true, version },
          );
          if (!result || !('version' in result)) throw new Error('DESKTOP_CLIPBOARD_WRITE_FAILED');
          return result.version;
        },
      },
      request: (device, message, check, cancel) => requestRemote(device, message, check, cancel, this.relay, entry.window?.webContents),
      credentials,
    });
    const shortcutCapture = new ViewerShortcutCaptureController({
      platform: process.platform,
      resolveBinary: resolveDesktopInputBinary,
      spawn: (binary, args) => {
        const child = spawn(binary, args, { stdio: 'pipe', windowsHide: true });
        child.stderr?.on('error', () => {});
        child.stderr?.resume();
        return child;
      },
      getWindowHandle: () => {
        const win = entry.window;
        if (!win || win.isDestroyed()) return null;
        try {
          return win.getNativeWindowHandle();
        } catch {
          return null;
        }
      },
      onEvent: (event) => {
        const win = entry.window;
        if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return;
        if (event.kind === 'escape') {
          this.setInputCaptured(entry, false);
        }
        try {
          win.webContents.send(REMOTE_VIEWER.SYSTEM_KEY, event);
        } catch {
        }
      },
    });
    const entry: Entry = {
      floating: null,
      window: null,
      connection,
      shortcutCapture,
      controller: null!,
      inputCaptured: false,
      idleDisposeTimer: null,
      pendingPlacement: null,
      role: 'primary',
      ownedDisplayIds: null,
      pendingActivate: null,
      lastGroupSignature: '',
    };
    entry.controller = new ResourceUsageWindowController({
      isOpenSender: (sender) => this.isOpenSender(sender) || this.isActiveViewerSender(sender),
      prewarmWork: false,
      pauseWhenHidden: false,
      activityChannel: REMOTE_VIEWER.ACTIVE,
      activityPayload: () => connection.snapshot(),
      localeChannel: REMOTE_VIEWER.LOCALE,
      onCloseRequested: () => this.requestClose(entry),
      resolveNativeTitle: () => this.nativeTitleFor(entry),
      onBeforeShow: (win) => {
        const placement = entry.pendingPlacement;
        entry.pendingPlacement = null;
        const deviceId = connection.target?.deviceId;
        if (placement && deviceId) {
          this.placeSiblingWindow(
            win,
            placement.sourceWindow,
            deviceId,
            entry,
            placement.dropPoint,
          );
        }
      },
      onActivityChanged: (win, active) => {
        const deviceId = connection.target?.deviceId;
        entry.lastGroupSignature = '';
        connection.setActive(active);
        if (active) {
          this.clearIdleDisposeTimer(entry);
          entry.shortcutCapture.resetStatus();
          this.syncShortcutCapture(entry);
        } else {
          entry.floating?.restore(false);
          if (this.dropTargetEntry === entry) this.dropTargetEntry = null;
          entry.role = 'primary';
          entry.ownedDisplayIds = null;
          entry.pendingActivate = null;
          this.setInputCaptured(entry, false);
          entry.shortcutCapture.resetStatus();
          this.scheduleIdleDispose(entry);
        }
        this.syncPeerGroup(deviceId);
        this.notifyActiveTargetsChanged();
      },
      createWindow: () => {
        const win = createResourceUsageWindow(undefined, {
          title: t('remoteDesktop.title'),
          preload: 'remoteDesktopViewerPreload.js',
          query: 'remoteDesktopViewer',
          hash: '/remote-desktop-viewer',
          width: 1180,
          height: 780,
          minWidth: 720,
          minHeight: 420,
          register: markRemoteDesktopViewer,
        });
        entry.window = win;
        entry.floating = new FloatingViewer(win);
        const isCurrentWindow = () => entry.window === win;
        win.on('blur', () => {
          if (!isCurrentWindow()) return;
          this.setInputCaptured(entry, false);
          void connection.focusChanged();
        });
        win.on('focus', () => {
          if (!isCurrentWindow()) return;
          this.syncShortcutCapture(entry);
          void connection.focusChanged();
        });
        win.on('enter-full-screen', () => {
          if (isCurrentWindow()) this.syncShortcutCapture(entry);
        });
        win.on('leave-full-screen', () => {
          if (isCurrentWindow()) this.syncShortcutCapture(entry);
        });
        const hidden = (value: boolean) => () => {
          if (!isCurrentWindow()) return;
          this.syncShortcutCapture(entry);
          if (!win.isDestroyed() && !win.webContents.isDestroyed())
            win.webContents.send(REMOTE_VIEWER.HIDDEN, value);
        };
        win.on('hide', hidden(true));
        win.on('minimize', hidden(true));
        win.on('show', hidden(false));
        win.on('restore', hidden(false));
        const retire = () => {
          if (!isCurrentWindow()) return;
          entry.floating?.restore(false);
          this.clearIdleDisposeTimer(entry);
          this.setInputCaptured(entry, false);
          entry.shortcutCapture.resetStatus();
          connection.deactivate();
          this.notifyActiveTargetsChanged();
        };
        win.webContents.on('did-start-navigation', (_event, _url, isInPlace, isMainFrame) => {
          if (isMainFrame && !isInPlace) retire();
        });
        win.webContents.on('render-process-gone', retire);
        win.on('closed', () => {
          retire();
          if (entry.window === win) entry.window = null;
        });
        win.webContents.on('before-input-event', (event, input) => {
          if (
            !entry.inputCaptured &&
            input.type === 'keyDown' &&
            input.code === 'KeyW' &&
            (input.meta || input.control)
          ) {
            event.preventDefault();
            this.requestClose(entry);
          }
        });
        return win;
      },
    });
    this.entries.add(entry);
    if (this.locale) entry.controller.setLocale(this.locale);
    return entry;
  }
  private entry(event: IpcMainInvokeEvent): Entry {
    if (!isTrustedTopLevelCindyRendererEvent(event))
      throwIpcError('PERMISSION_DENIED', 'Invalid viewer');
    const entry = [...this.entries].find(
      (e) => e.window && !e.window.isDestroyed() && e.window.webContents === event.sender,
    );
    if (!entry || !isTrustedCindyRendererWindow(entry.window))
      throwIpcError('PERMISSION_DENIED', 'Invalid viewer');
    return entry;
  }
  private readonly endForLocalLock = () => {
    this.pluginViews?.endAll();
    this.embedded.endAll();
    const closeImmediately = (entry: Entry) => {
      if (!entry.connection.active) return;
      try {
        entry.connection.close(entry.connection.generation);
      } catch {
        entry.connection.deactivate();
      }
      const win = entry.window;
      if (win && !win.isDestroyed()) entry.controller.close(win.webContents);
    };
    const groups = new Map<string, Entry[]>();
    for (const entry of this.entries) {
      if (!entry.connection.active) continue;
      const target = entry.connection.target;
      if (!target || target.handoff || target.screen) {
        closeImmediately(entry);
        continue;
      }
      const list = groups.get(target.deviceId);
      if (list) list.push(entry);
      else groups.set(target.deviceId, [entry]);
    }
    for (const [deviceId, group] of groups) {
      const lastEntry = group.find((item) => item.role === 'primary') ?? group[0]!;
      const others = group.filter((item) => item !== lastEntry);
      if (others.length === 0 && !this.hasOtherClosingEntry(deviceId, lastEntry)) {
        closeImmediately(lastEntry);
        continue;
      }
      void (async () => {
        if (others.length > 0) {
          await Promise.all(others.map((child) => this.closeChildEntry(child)));
        }
        await this.waitForClosingEntries(deviceId, lastEntry);
        closeImmediately(lastEntry);
      })();
    }
  };
  register(pluginViews?: PluginLiveScreenViews): void {
    this.pluginViews = pluginViews ?? null;
    if (pluginViews) {
      pluginViews.connect({
        selfDeviceId: getSelfDeviceId,
        invoke: (deviceId, request) => requestRemote(deviceId, request, () => {}, undefined, this.relay, pluginViews.relayHost()),
      });
      ipcMain.handle(LIVE_SCREEN_RELAY.HOST, (event) => {
        assertTrustedAppRendererEvent(event);
        if (this.isRelayHost(event.sender)) pluginViews.setHost(event.sender);
      });
      ipcMain.on(LIVE_SCREEN_RELAY.STATE, (event, relayId, state) =>
        pluginViews.state(event.sender, relayId, state),
      );
      ipcMain.on(LIVE_SCREEN_RELAY.FRAME, (event, relayId, kind, bytes) =>
        pluginViews.frame(event.sender, relayId, kind, bytes),
      );
    }
    this.disposePowerMonitorListeners?.();
    const stopLockScreen = onPowerMonitorEvent('lock-screen', this.endForLocalLock);
    const stopSuspend = onPowerMonitorEvent('suspend', this.endForLocalLock);
    this.disposePowerMonitorListeners = () => {
      stopLockScreen();
      stopSuspend();
    };
    ipcMain.handle(REMOTE_VIEWER.ACTIVE_TARGETS, (event) => {
      assertTrustedAppRendererEvent(event);
      return this.activeDesktopTargetDeviceIds();
    });
    ipcMain.handle(REMOTE_VIEWER.PREPARE, (event, ...args: unknown[]) => {
      assertTrustedAppRendererEvent(event);
      if (
        args.length || process.platform !== 'win32' || this.preparedFirstViewer || this.entries.size ||
        !this.isOpenSender(event.sender) || !getAppCapabilities().canUseDeviceLink || isAppSessionBoundaryPending()
      ) return;
      this.preparedFirstViewer = true;
      const entry = this.create();
      entry.controller.prewarm();
      this.scheduleIdleDispose(entry, true);
    });
    ipcMain.handle(REMOTE_VIEWER.OPEN, async (event, target) => {
      if (
        target &&
        typeof target === 'object' &&
        !Array.isArray(target) &&
        typeof (target as { generation?: unknown }).generation === 'number' &&
        !('deviceId' in target)
      ) {
        const payload = target as {
          generation: number;
          action?: unknown;
          displayId?: unknown;
          screenX?: unknown;
          screenY?: unknown;
        };
        if (payload.action === 'dragHover') {
          const dropPoint =
            typeof payload.screenX === 'number' &&
            Number.isFinite(payload.screenX) &&
            typeof payload.screenY === 'number' &&
            Number.isFinite(payload.screenY)
              ? { screenX: payload.screenX, screenY: payload.screenY }
              : null;
          return this.handleDragHover(event, payload.generation, dropPoint);
        }
        if (payload.action === 'dragClear') {
          this.handleDragHover(event, payload.generation, null);
          return false;
        }
        if (payload.action === 'mergeAll') {
          await this.mergeAllDisplays(event, payload.generation);
          return;
        }
        if (payload.action === 'merge' && typeof payload.displayId === 'string') {
          await this.mergeDisplay(event, payload.generation, payload.displayId);
          return;
        }
        if (payload.action !== undefined) {
          throwIpcError('INVALID_PARAMS', 'Invalid display action');
        }
        if (typeof payload.displayId === 'string') {
          const dropPoint =
            typeof payload.screenX === 'number' &&
            Number.isFinite(payload.screenX) &&
            typeof payload.screenY === 'number' &&
            Number.isFinite(payload.screenY)
              ? { screenX: payload.screenX, screenY: payload.screenY }
              : undefined;
          await this.openDisplay(event, payload.generation, payload.displayId, dropPoint);
          return;
        }
      }
      assertTrustedAppRendererEvent(event);
      this.open(event.sender, target);
    });
    ipcMain.handle(LIVE_SCREEN_EMBED.OPEN, (event, embedId, target) => {
      assertTrustedAppRendererEvent(event);
      return this.embedded.open(event.sender, embedId, target);
    });
    ipcMain.handle(LIVE_SCREEN_EMBED.CLOSE, (event, embedId) => {
      assertTrustedAppRendererEvent(event);
      this.embedded.close(event.sender, embedId);
    });
    ipcMain.handle(LIVE_SCREEN_EMBED.REQUEST, (event, embedId, generation, request, attempt) => {
      assertTrustedAppRendererEvent(event);
      return this.embedded.request(event.sender, embedId, generation, request, attempt);
    });
    ipcMain.handle(LIVE_SCREEN_EMBED.ICE, (event, embedId, generation, attempt, direct) => {
      assertTrustedAppRendererEvent(event);
      return this.embedded.ice(event.sender, embedId, generation, attempt, direct);
    });
    ipcMain.handle(LIVE_SCREEN_EMBED.CHANNEL_REPLY, (event, embedId, generation, id, outcome) => {
      assertTrustedAppRendererEvent(event);
      return this.embedded.channelReply(event.sender, embedId, generation, id, outcome);
    });
    ipcMain.handle(REMOTE_VIEWER.STATE, (event) => this.entry(event).connection.snapshot());
    ipcMain.handle(REMOTE_VIEWER.READY, (event) => {
      this.entry(event).controller.markRendererReady(event.sender);
    });
    ipcMain.handle(REMOTE_VIEWER.PRESENTED, (event) => {
      this.entry(event).controller.markPresentationReady(event.sender);
    });
    ipcMain.handle(REMOTE_VIEWER.CLOSE, async (event, generation) => {
      const entry = this.entry(event);
      if (generation !== entry.connection.generation) return;
      const target = entry.connection.target;
      if (
        entry.role === 'child' &&
        target &&
        !target.handoff &&
        !target.screen &&
        this.activeDesktopEntries(target.deviceId, entry).length > 0
      ) {
        await this.returnChildToPrimary(entry, false);
        return;
      }
      if (entry.role === 'primary' && target && !target.handoff && !target.screen) {
        this.dropTargetEntry = null;
        const children = this.activeDesktopEntries(target.deviceId, entry);
        if (children.length > 0 || this.hasOtherClosingEntry(target.deviceId, entry)) {
          if (children.length > 0) {
            await Promise.all(children.map((child) => this.closeChildEntry(child)));
          }
          await this.waitForClosingEntries(target.deviceId, entry);
        }
      }
      if (generation !== entry.connection.generation) return;
      try {
        entry.connection.close(generation);
      } catch {
        throwIpcError('PRECONDITION_FAILED', 'DESKTOP_STOP_FAILED');
      }
      entry.controller.close(event.sender);
    });
    ipcMain.handle(REMOTE_VIEWER.PREFERENCES, async (event, generation, patch) => {
      try {
        return await this.entry(event).connection.preferences(generation, patch);
      } catch {
        throwIpcError('PRECONDITION_FAILED', 'DESKTOP_SETTINGS_FAILED');
      }
    });
    ipcMain.handle(REMOTE_VIEWER.RESOLUTION, async (event, generation, displayId, value) => {
      const entry = this.entry(event);
      try {
        return await entry.connection.resolution(generation, displayId, value);
      } catch {
        throwIpcError('PRECONDITION_FAILED', 'DESKTOP_SETTINGS_FAILED');
      }
    });
    ipcMain.handle(REMOTE_VIEWER.CHANNEL_REPLY, (event, generation, id, outcome) => {
      const { connection } = this.entry(event);
      if (connection.hasEnded(generation)) return;
      try {
        return connection.channelReply(generation, id, outcome);
      } catch {
        throwIpcError('PRECONDITION_FAILED', 'DESKTOP_STOPPED');
      }
    });
    ipcMain.handle(REMOTE_VIEWER.SAFETY, async (event, generation, retry) => {
      if (retry !== undefined && typeof retry !== 'boolean')
        throwIpcError('INVALID_PARAMS', 'Invalid retry');
      const { connection } = this.entry(event);
      try {
        return { result: await connection.safety(generation, retry) };
      } catch {
        return settleViewerFailure(connection, generation, 'DESKTOP_STOPPED');
      }
    });
    ipcMain.handle(REMOTE_VIEWER.CLIPBOARD_SYNC, async (event, generation, intent) => {
      if (intent !== undefined && intent !== 'copy' && intent !== 'paste')
        throwIpcError('INVALID_PARAMS', 'Invalid clipboard sync intent');
      const { connection } = this.entry(event);
      try {
        return { result: await connection.syncClipboard(generation, intent) };
      } catch {
        return settleViewerFailure(connection, generation, 'DESKTOP_STOPPED');
      }
    });
    ipcMain.handle(REMOTE_VIEWER.REQUEST, async (event, generation, request, attempt) => {
      const { connection } = this.entry(event);
      const result = await connection.request(generation, request, attempt);
      if (!result.ok) return settleViewerFailure(connection, generation, result.code);
      return { result: result.result };
    });
    ipcMain.handle(REMOTE_VIEWER.CLIPBOARD, async (event, generation, action) => {
      const { connection } = this.entry(event);
      if (action?.kind === 'files') {
        const value = action.value;
        try {
          if (value === 'copy' || value === 'paste' || value === 'download' || value === 'cancel' || value === 'resume')
            return await connection.files(generation, value);
          if (!Array.isArray(value?.paths) || !value.paths.length ||
              value.paths.some((p: unknown) => typeof p !== 'string' || !p || p.length > 32768))
            throw new Error('INVALID_REQUEST');
          return await connection.files(generation, { paths: value.paths, point: parseDesktopFilePoint(value.point) });
        } catch (error) {
          const code = error instanceof Error ? error.message : '';
          if (code === 'DESKTOP_FILE_DIRECT_REQUIRED') throwIpcError('PRECONDITION_FAILED', 'CLIPBOARD_TOO_LONG');
          throwIpcError('PRECONDITION_FAILED',
            ['CLIPBOARD_TOO_LONG', 'DESKTOP_DROP_TARGET', 'DESKTOP_FILE_NO_SPACE', 'DESKTOP_CLIPBOARD_COPY_FAILED'].includes(code)
              ? code : 'DESKTOP_FILE_TRANSFER_FAILED');
        }
      }
      const result = await connection.clipboard(generation, action);
      if (!result.ok) {
        log.warn('clipboard transfer failed', {
          action: action === 'copy' || action === 'paste' ? action : 'invalid',
          code: result.code,
        });
        throwIpcError('PRECONDITION_FAILED', result.code);
      }
    });
    ipcMain.handle(REMOTE_VIEWER.CREDENTIAL, async (event, generation, action, enabled) => {
      try {
        return await this.entry(event).connection.credential(generation, action, enabled);
      } catch (error) {
        throwIpcError(
          'PRECONDITION_FAILED',
          error instanceof Error && /^CREDENTIAL_[A-Z_]+$/.test(error.message)
            ? error.message
            : 'CREDENTIAL_UNAVAILABLE',
        );
      }
    });
    ipcMain.handle(REMOTE_VIEWER.ICE, async (event, generation, attempt, direct) => {
      const entry = this.entry(event);
      if (direct !== undefined && typeof direct !== 'boolean')
        throwIpcError('INVALID_PARAMS', 'Invalid direct flag');
      let peerDeviceId: string;
      try {
        peerDeviceId = entry.connection.beginMedia(generation, attempt);
      } catch {
        throwIpcError('PRECONDITION_FAILED', 'DESKTOP_VIDEO_STOPPED');
      }
      if (direct === true) return { kind: 'stun' as const };
      const result = await loadDesktopVideoIceConfig(peerDeviceId);
      try {
        entry.connection.checkMedia(generation, attempt);
      } catch {
        throwIpcError('PRECONDITION_FAILED', 'DESKTOP_VIDEO_STOPPED');
      }
      return result;
    });
    ipcMain.handle(REMOTE_VIEWER.LINK, (event, generation) => {
      const entry = this.entry(event);
      let peerDeviceId: string;
      try {
        peerDeviceId = entry.connection.peer(generation);
      } catch {
        return false;
      }
      return peerLinkIsDirect(getDeviceLinkPeerLinks(), peerDeviceId);
    });
    ipcMain.handle(REMOTE_VIEWER.FLOATING, async (event, generation, command) => {
      const entry = this.entry(event);
      const check = () => entry.connection.check(generation);
      check();
      const target = entry.connection.target;
      if (!entry.floating || !target || target.handoff || target.screen)
        throwIpcError('PRECONDITION_FAILED', 'Floating viewer unavailable');
      if (command?.kind === 'enter') this.setInputCaptured(entry, false);
      await entry.floating.command(command, check);
      if (command.kind === 'enter' || command.kind === 'leave') {
        check();
        void entry.connection.focusChanged();
      }
    });
    ipcMain.handle(REMOTE_VIEWER.RESIZE, (event, generation, width, height) => {
      const entry = this.entry(event);
      entry.connection.check(generation);
      if (![width, height].every((value) => Number.isInteger(value) && value > 0 && value <= 32768))
        throwIpcError('INVALID_PARAMS', 'Invalid viewer size');
      const win = entry.window!;
      const resize = () => {
        if (win.isDestroyed() || entry.floating?.active) return;
        try {
          entry.connection.check(generation);
        } catch {
          return;
        }
        const bounds = win.getBounds();
        const content = win.getContentBounds();
        const area = screen.getDisplayMatching(bounds).workArea;
        const [minWidth, minHeight] = win.getMinimumSize();
        const w = Math.min(area.width, Math.max(minWidth, width + bounds.width - content.width));
        const h = Math.min(
          area.height,
          Math.max(minHeight, height + bounds.height - content.height),
        );
        win.setBounds({
          width: w,
          height: h,
          x: Math.round(
            Math.max(area.x, Math.min(area.x + area.width - w, bounds.x + (bounds.width - w) / 2)),
          ),
          y: Math.round(
            Math.max(
              area.y,
              Math.min(area.y + area.height - h, bounds.y + (bounds.height - h) / 2),
            ),
          ),
        });
      };
      const restore = () => {
        if (win.isDestroyed() || entry.floating?.active) return;
        try {
          entry.connection.check(generation);
        } catch {
          return;
        }
        if (win.isMaximized()) {
          win.once('unmaximize', resize);
          win.unmaximize();
        } else resize();
      };
      if (win.isFullScreen()) {
        win.once('leave-full-screen', restore);
        win.setFullScreen(false);
      } else restore();
    });
    ipcMain.handle(REMOTE_VIEWER.FULLSCREEN, (event) => {
      const entry = this.entry(event);
      const win = entry.window!;
      if (!entry.floating?.active) win.setFullScreen(!win.isFullScreen());
    });
    ipcMain.handle(REMOTE_VIEWER.INPUT_FOCUS, (event, generation, focused) => {
      const entry = this.entry(event);
      if (typeof focused !== 'boolean') throwIpcError('INVALID_PARAMS', 'Invalid input focus');
      if (focused) {
        try {
          entry.connection.check(generation);
        } catch {
          throwIpcError('PRECONDITION_FAILED', 'DESKTOP_STOPPED');
        }
      } else if (generation !== entry.connection.generation) return;
      this.setInputCaptured(entry, focused && !entry.floating?.active && entry.window!.isFocused());
    });
    ipcMain.handle(REMOTE_VIEWER.SHORTCUT_PERMISSION, async (event) => {
      const entry = this.entry(event);
      entry.shortcutCapture.resetStatus();
      if (process.platform !== 'darwin') return true;
      const abort = new AbortController();
      const granted = await requestDesktopInputPermission(
        () => Boolean(entry.window && !entry.window.isDestroyed()),
        abort.signal,
        'accessibility',
      ).catch(() => false);
      if (!granted) {
        await shell.openExternal(MAC_ACCESSIBILITY_SETTINGS_URL).catch(() => {});
      } else {
        this.syncShortcutCapture(entry);
      }
      return granted;
    });
  }
}
