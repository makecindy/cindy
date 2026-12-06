import {
  BrowserWindow,
  clipboard,
  ipcMain,
  nativeImage,
  screen,
  type IpcMainInvokeEvent,
  type WebContents,
} from 'electron';
import { onPowerMonitorEvent } from '../powerMonitorHub.js';
import {
  REMOTE_DESKTOP_CHANNEL,
  REMOTE_DESKTOP_THUMBNAIL_CHANNEL,
  DeviceLinkError,
  parseClipboardContent,
  parseRemoteDesktopRequest,
  parseRemoteDesktopThumbnailResponse,
} from '@cindy/device-link';
import {
  handBackRemoteDesktopToAgent,
  handOffRemoteDesktopFrameToTask,
} from '../region-screenshot/compose.js';
import { createHash } from 'node:crypto';
import { desktopDiagnosticCode } from '../../shared/remoteDesktopDiagnostics';
import {
  LIVE_SCREEN_EMBED,
  REMOTE_VIEWER,
  sameViewerScope,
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
  getUnresponsiveDeviceIds,
} from '../device-link/index.js';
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
import { EmbeddedLiveScreens } from './embedded.js';
import type { PluginLiveScreenViews } from './pluginViews.js';
import { LIVE_SCREEN_RELAY } from '../../shared/liveScreenView.js';
import { disposeIdleViewerCredentials, ViewerCredentials } from './credentials.js';
import { readViewerPreferences, writeViewerPreferences } from './preferences.js';
import { readViewerResolution, writeViewerResolution } from './resolutionMemory.js';
import { resolveDesktopInputBinary } from '../remote-desktop/inputHost.js';
import { ClipboardCounter } from '../remote-desktop/clipboardCounter.js';
import { transferDesktopClipboardContent } from '../remote-desktop/clipboard.js';

const log = createLogger('remote-viewer');

/**
 * Closed bound viewer windows stay warm briefly so immediate re-opens reuse the
 * same window, then get disposed so old devices do not accumulate hidden
 * Chromium renderer processes alongside the single unbound prewarmed spare.
 */
export const DEFAULT_INACTIVE_BOUND_VIEWER_IDLE_MS = 5 * 60_000;

async function requestRemote<T>(device: string, request: unknown, check: () => void): Promise<T> {
  check();
  if (!getAppCapabilities().canUseDeviceLink || isAppSessionBoundaryPending())
    throw new Error('DESKTOP_STOPPED');
  const startedAt = Date.now();
  const startedMonotonic = performance.now();
  try {
    const result = await remoteInvoke(device, REMOTE_DESKTOP_CHANNEL, [request], {
      preSend: () => {
        check();
        if (!getAppCapabilities().canUseDeviceLink || isAppSessionBoundaryPending())
          throw new Error('DESKTOP_STOPPED');
      },
    });
    if (!result.ok)
      throw new Error(result.error.code === 'IPC_ERROR' ? result.error.message : result.error.code);
    return result.result as T;
  } catch (error) {
    try {
      const parsed = parseRemoteDesktopRequest(request);
      const lease = 'lease' in parsed ? parsed.lease : null;
      log.debug('desktop request failed', {
        at: Date.now(),
        startedAt,
        elapsedMs: performance.now() - startedMonotonic,
        operation: parsed.op,
        session: lease ? createHash('sha256').update(lease).digest('hex').slice(0, 16) : null,
        code: desktopDiagnosticCode(
          error instanceof DeviceLinkError
            ? error.code
            : (extractIpcError(error)?.message ?? error),
        ),
        signaling: getDeviceLinkStatus(),
        peerUnresponsive: getUnresponsiveDeviceIds().includes(device),
        inFlight: error instanceof DeviceLinkError ? (error.inFlight ?? null) : null,
      });
    } catch {
      /* Diagnostics must preserve the original request failure. */
    }
    if (error instanceof DeviceLinkError) throw new Error(error.code);
    const parsed = extractIpcError(error);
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

type Entry = {
  window: BrowserWindow | null;
  controller: ResourceUsageWindowController;
  connection: RemoteViewerConnection;
  /** The remote keyboard surface owns shortcuts, including Cmd/Ctrl+W. */
  inputCaptured: boolean;
  idleDisposeTimer: ReturnType<typeof setTimeout> | null;
};

/** Reuses the existing auxiliary-window lifecycle. One window per remote computer plus
 * one unbound prewarmed shell; no capture, link or input during prewarming.
 */
export class RemoteDesktopViewerWindows {
  private entries = new Set<Entry>();
  private pluginViews: PluginLiveScreenViews | null = null;
  /** Device screens shown inside app windows; same authority, no window of their own. */
  private embedded = new EmbeddedLiveScreens({
    owner: activeOwnerScopeKey,
    available: () => getAppCapabilities().canUseDeviceLink && !isAppSessionBoundaryPending(),
    selfDeviceId: getSelfDeviceId,
    request: requestRemote,
    ice: loadDesktopVideoIceConfig,
  });
  private locale: SupportedLocale | null = null;
  private disposePowerMonitorListeners: (() => void) | null = null;
  constructor(
    private readonly isOpenSender: (sender: WebContents) => boolean,
    private readonly isRelayHost: (sender: WebContents) => boolean = isOpenSender,
    private readonly inactiveBoundIdleMs = DEFAULT_INACTIVE_BOUND_VIEWER_IDLE_MS,
    private readonly enableSpareReplenish = true,
  ) {}
  prewarm(): void {
    // Remote desktop needs a Cindy account, so local and signed-out profiles
    // never keep a spare shell. A persisted cloud intent still prewarms while
    // auth is verifying at startup; a later sign-in opens the first viewer cold.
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
    if (
      !target ||
      !deviceId ||
      target.deviceId.length > 256 ||
      deviceId === getSelfDeviceId() ||
      typeof target.name !== 'string' ||
      target.name.length > 256 ||
      (target.handoff !== undefined &&
        (typeof target.handoff !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(target.handoff))) ||
      (target.screen !== undefined &&
        (target.handoff !== undefined ||
          !target.screen ||
          typeof target.screen !== 'object' ||
          Array.isArray(target.screen) ||
          typeof target.screen.plugin !== 'string' ||
          !target.screen.plugin.trim() ||
          target.screen.plugin.length > 128 ||
          typeof target.screen.id !== 'string' ||
          !target.screen.id.trim() ||
          target.screen.id.length > 128 ||
          (target.screen.pluginIdentity !== undefined &&
            (typeof target.screen.pluginIdentity !== 'string' ||
              !target.screen.pluginIdentity.trim() ||
              target.screen.pluginIdentity.length > 256)) ||
          (target.screen.name !== undefined &&
            (typeof target.screen.name !== 'string' || target.screen.name.length > 256)))) ||
      (target.sessionId !== undefined &&
        (typeof target.sessionId !== 'string' || !target.sessionId.trim() || target.sessionId.length > 256)) ||
      (target.sessionTitle !== undefined &&
        (typeof target.sessionTitle !== 'string' || target.sessionTitle.length > 256))
    )
      throwIpcError('INVALID_PARAMS', 'Invalid remote desktop target');
    const normalizedScreen = target.screen
      ? {
          plugin: target.screen.plugin.trim(),
          id: target.screen.id.trim(),
          ...(target.screen.pluginIdentity?.trim()
            ? { pluginIdentity: target.screen.pluginIdentity.trim() }
            : {}),
          ...(target.screen.name !== undefined ? { name: target.screen.name } : {}),
        }
      : undefined;
    const nextSessionId = target.sessionId?.trim() || undefined;
    const nextSessionTitle = target.sessionTitle || undefined;
    const normalized: RemoteViewerTarget = {
      deviceId,
      name: target.name,
      ...(target.handoff ? { handoff: target.handoff } : {}),
      ...(normalizedScreen ? { screen: normalizedScreen } : {}),
      ...(nextSessionId ? { sessionId: nextSessionId } : {}),
      ...(nextSessionTitle ? { sessionTitle: nextSessionTitle } : {}),
    };
    // Plugin live-screen windows stay isolated by full viewer scope (device + screen/pluginIdentity)
    // so Task B never reuses Task A's plugin screen or whole-desktop viewer. Whole-desktop and
    // handoff views share one viewer window per controlled computer.
    let entry = normalizedScreen
      ? [...this.entries].find(
          (e) => e.connection.target !== null && sameViewerScope(e.connection.target, normalized),
        )
      : [...this.entries].find(
          (e) => e.connection.target?.deviceId === deviceId && !e.connection.target.screen,
        );
    if (!entry) entry = [...this.entries].find((e) => !e.connection.target) ?? this.create();
    this.clearIdleDisposeTimer(entry);
    const current = entry.connection.target;
    const isLive = entry.connection.active && entry.connection.isCurrentOwner();
    const keepActiveWholeDesktop =
      isLive && current?.deviceId === deviceId && !current.handoff && !current.screen && !normalized.screen;
    const sameActiveScope = isLive && current !== null && sameViewerScope(current, normalized);
    if (!keepActiveWholeDesktop && !sameActiveScope) {
      this.setInputCaptured(entry, false);
      entry.connection.bind(normalized);
    } else {
      if (current && normalized.name.trim() && current.name !== normalized.name) {
        entry.connection.updateTargetName(normalized.name);
      }
      entry.connection.rebindSession(nextSessionId, nextSessionTitle);
    }
    entry.controller.open(sender);
    // Only replenish a spare shell when enabled; Desktop low-memory mode keeps zero idle viewers.
    if (this.enableSpareReplenish) this.prewarm();
  }
  /** Read-only snapshot of the primary active whole-desktop viewer target (for post-upgrade resume). */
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
    const entries = [...this.entries];
    this.entries.clear();
    for (const e of entries) {
      this.clearIdleDisposeTimer(e);
      e.connection.deactivate();
      e.controller.dispose();
      this.clearIdleDisposeTimer(e);
    }
    disposeIdleViewerCredentials();
  }
  private clearIdleDisposeTimer(entry: Entry): void {
    if (!entry.idleDisposeTimer) return;
    clearTimeout(entry.idleDisposeTimer);
    entry.idleDisposeTimer = null;
  }
  private scheduleIdleDispose(entry: Entry): void {
    this.clearIdleDisposeTimer(entry);
    if (!this.entries.has(entry) || this.inactiveBoundIdleMs <= 0 || entry.connection.target === null) {
      return;
    }
    entry.idleDisposeTimer = setTimeout(() => {
      entry.idleDisposeTimer = null;
      if (!this.entries.has(entry) || entry.connection.active || entry.connection.target === null) {
        return;
      }
      if (entry.window && !entry.window.isDestroyed() && entry.window.isVisible()) {
        // macOS fullscreen close leaves fullscreen asynchronously before hiding;
        // reschedule instead of permanently abandoning idle disposal.
        this.scheduleIdleDispose(entry);
        return;
      }
      this.entries.delete(entry);
      entry.connection.deactivate();
      entry.controller.dispose();
      this.clearIdleDisposeTimer(entry);
      this.prewarm();
    }, this.inactiveBoundIdleMs);
    entry.idleDisposeTimer.unref?.();
  }
  private setInputCaptured(entry: Entry, captured: boolean): void {
    entry.inputCaptured = captured;
    const win = entry.window;
    if (win && !win.isDestroyed()) win.webContents.setIgnoreMenuShortcuts(captured);
  }
  private requestClose(entry: Entry): void {
    const win = entry.window;
    if (!win || win.isDestroyed()) return;
    if (!entry.connection.active) {
      entry.controller.close(win.webContents);
      return;
    }
    win.webContents.send(REMOTE_VIEWER.CLOSE_REQUESTED, entry.connection.generation);
  }
  private create(): Entry {
    const counter = new ClipboardCounter(resolveDesktopInputBinary);
    const credentials: ViewerCredentials = new ViewerCredentials({
      request: (message, check) => requestRemote(connection.target!.deviceId, message, check),
    });
    const connection: RemoteViewerConnection = new RemoteViewerConnection({
      owner: activeOwnerScopeKey,
      readClipboard: () => clipboard.readText(),
      writeClipboard: (value) => clipboard.writeText(value),
      preferences: readViewerPreferences,
      savePreferences: writeViewerPreferences,
      resolution: readViewerResolution,
      saveResolution: writeViewerResolution,
      channel: (generation, id, request) => {
        const win = entry.window;
        if (!win || win.isDestroyed()) return false;
        win.webContents.send(REMOTE_VIEWER.CHANNEL_REQUEST, { generation, id, request });
        return true;
      },
      focused: () => entry.window?.isFocused() === true,
      clipboard: {
        // The plain counter: a multi-item local clipboard (several files) is
        // reported by the content read and skipped, without failing the pass.
        version: (current) => {
          if (!current()) return Promise.reject(new Error('DESKTOP_STOPPED'));
          return counter.read();
        },
        stop: () => counter.stop(),
        read: async (current) =>
          JSON.stringify(
            await transferDesktopClipboardContent('copy', undefined, current, () => {}, {
              sync: true,
            }),
          ),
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
      request: requestRemote,
      credentials,
    });
    const entry: Entry = {
      window: null,
      connection,
      controller: null!,
      inputCaptured: false,
      idleDisposeTimer: null,
    };
    entry.controller = new ResourceUsageWindowController({
      isOpenSender: this.isOpenSender,
      // Independent top-level windows do not follow main-window minimize/hide.
      prewarmWork: false,
      // A live session survives minimize, Space switches and fullscreen transitions;
      // only closing the viewer disconnects.
      pauseWhenHidden: false,
      activityChannel: REMOTE_VIEWER.ACTIVE,
      activityPayload: () => connection.snapshot(),
      localeChannel: REMOTE_VIEWER.LOCALE,
      onCloseRequested: () => this.requestClose(entry),
      resolveNativeTitle: () =>
        [connection.target?.name, t('remoteDesktop.title')].filter(Boolean).join(' · '),
      onActivityChanged: (win, active) => {
        connection.setActive(active);
        if (active) {
          this.clearIdleDisposeTimer(entry);
        } else {
          this.setInputCaptured(entry, false);
          this.scheduleIdleDispose(entry);
        }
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
        win.on('blur', () => {
          this.setInputCaptured(entry, false);
          void connection.focusChanged();
        });
        win.on('focus', () => void connection.focusChanged());
        // The session survives hiding; the page pauses the host's video instead.
        const hidden = (value: boolean) => () => {
          if (!win.isDestroyed() && !win.webContents.isDestroyed())
            win.webContents.send(REMOTE_VIEWER.HIDDEN, value);
        };
        win.on('hide', hidden(true));
        win.on('minimize', hidden(true));
        win.on('show', hidden(false));
        win.on('restore', hidden(false));
        // Local navigation/reloads/crashes immediately retire authority, including in-flight starts.
        // A retired renderer can no longer report focus loss, so its shortcut capture ends too.
        const retire = () => {
          this.clearIdleDisposeTimer(entry);
          this.setInputCaptured(entry, false);
          connection.deactivate();
        };
        win.webContents.on('did-start-navigation', (_event, _url, isInPlace, isMainFrame) => {
          if (isMainFrame && !isInPlace) retire();
        });
        win.webContents.on('render-process-gone', retire);
        win.on('closed', retire);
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
    for (const entry of this.entries) {
      if (!entry.connection.active) continue;
      try {
        // Disconnect now; the remote computer is protected as the viewer's exit setting says.
        entry.connection.close(entry.connection.generation);
      } catch {
        // An account change can retire the owner between the power event and
        // its handler. Revoke locally without acting as the previous owner.
        entry.connection.deactivate();
      }
      const win = entry.window;
      if (win && !win.isDestroyed()) entry.controller.close(win.webContents);
    }
  };
  /**
   * `pluginViews` serves plugins that draw their own device screens: the app
   * window that registers here holds those connections and relays the picture.
   */
  register(pluginViews?: PluginLiveScreenViews): void {
    this.pluginViews = pluginViews ?? null;
    if (pluginViews) {
      pluginViews.connect({
        selfDeviceId: getSelfDeviceId,
        invoke: (deviceId, request) => requestRemote(deviceId, request, () => {}),
      });
      ipcMain.handle(LIVE_SCREEN_RELAY.HOST, (event) => {
        assertTrustedAppRendererEvent(event);
        // Secondary task windows mount the same relay bridge. Only the
        // designated main window may own it, including after a reload.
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
    ipcMain.handle(REMOTE_VIEWER.OPEN, (event, target) => {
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
      this.embedded.channelReply(event.sender, embedId, generation, id, outcome);
    });
    ipcMain.handle(REMOTE_VIEWER.STATE, (event) => this.entry(event).connection.snapshot());
    ipcMain.handle(REMOTE_VIEWER.READY, (event) => {
      this.entry(event).controller.markRendererReady(event.sender);
    });
    ipcMain.handle(REMOTE_VIEWER.PRESENTED, (event) => {
      this.entry(event).controller.markPresentationReady(event.sender);
    });
    ipcMain.handle(REMOTE_VIEWER.CLOSE, (event, generation) => {
      const entry = this.entry(event);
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
        // An omitted value reads; an explicit null forgets.
        return await entry.connection.resolution(generation, displayId, value);
      } catch {
        throwIpcError('PRECONDITION_FAILED', 'DESKTOP_SETTINGS_FAILED');
      }
    });
    ipcMain.handle(REMOTE_VIEWER.CHANNEL_REPLY, (event, generation, id, outcome) => {
      const entry = this.entry(event);
      try {
        entry.connection.channelReply(generation, id, outcome);
      } catch {
        throwIpcError('PRECONDITION_FAILED', 'DESKTOP_STOPPED');
      }
    });
    ipcMain.handle(REMOTE_VIEWER.SAFETY, async (event, generation, retry) => {
      if (retry !== undefined && typeof retry !== 'boolean')
        throwIpcError('INVALID_PARAMS', 'Invalid retry');
      try {
        return await this.entry(event).connection.safety(generation, retry);
      } catch {
        throwIpcError('PRECONDITION_FAILED', 'DESKTOP_STOPPED');
      }
    });
    ipcMain.handle(REMOTE_VIEWER.CLIPBOARD_SYNC, async (event, generation) => {
      try {
        return await this.entry(event).connection.syncClipboard(generation);
      } catch {
        throwIpcError('PRECONDITION_FAILED', 'DESKTOP_STOPPED');
      }
    });
    ipcMain.handle(REMOTE_VIEWER.REQUEST, async (event, generation, request, attempt) => {
      const result = await this.entry(event).connection.request(generation, request, attempt);
      if (!result.ok) throwIpcError('PRECONDITION_FAILED', result.code);
      return result.result;
    });
    ipcMain.handle(REMOTE_VIEWER.CLIPBOARD, async (event, generation, action) => {
      const result = await this.entry(event).connection.clipboard(generation, action);
      if (!result.ok) {
        // Code only: clipboard contents never reach logs.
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
    ipcMain.handle(REMOTE_VIEWER.SEND_FRAME_TO_TASK, async (event, generation, rawOptions) => {
      const entry = this.entry(event);
      entry.connection.check(generation);
      const target = entry.connection.target;
      if (!target) throwIpcError('PRECONDITION_FAILED', 'DESKTOP_STOPPED');
      // 严禁在敏感 input-handoff 密码输入态下启用抓帧，守住 input-handoff.md 不留痕红线。
      if (target.handoff) {
        throwIpcError('PERMISSION_DENIED', 'HANDOFF_SENSITIVE_BLOCKED');
      }
      if (
        rawOptions !== undefined &&
        (rawOptions === null || typeof rawOptions !== 'object' || Array.isArray(rawOptions))
      ) {
        throwIpcError('INVALID_PARAMS', 'Invalid remote desktop frame capture options');
      }
      const opts = (rawOptions ?? {}) as {
        displayId?: unknown;
        sessionBindingGen?: unknown;
        screen?: unknown;
      };
      if (
        opts.sessionBindingGen !== undefined &&
        (!Number.isInteger(opts.sessionBindingGen) ||
          opts.sessionBindingGen !== entry.connection.sessionBindingGen)
      ) {
        throwIpcError('PRECONDITION_FAILED', 'TASK_BINDING_CHANGED');
      }
      let displayId: string | undefined;
      if (opts.displayId !== undefined) {
        if (
          typeof opts.displayId !== 'string' ||
          !opts.displayId.trim() ||
          opts.displayId.length > 128
        ) {
          throwIpcError('INVALID_PARAMS', 'Invalid displayId');
        }
        displayId = opts.displayId.trim();
      }
      if (target.screen || opts.screen !== undefined) {
        // Plugin live screens do not carry verifiable producer capture epochs; block export
        // explicitly rather than falling back to the host computer's desktop.
        throwIpcError('PRECONDITION_FAILED', 'FRAME_CAPTURE_UNSUPPORTED');
      }
      const originBindingGen = entry.connection.sessionBindingGen;
      const originSessionId = target.sessionId;
      const originDeviceName = target.name;

      // Single atomic host authorization + capture operation: fail closed on any probe
      // failure, timeout, unparseable payload, lock, privacy cover, disabled state, or
      // active sensitive password handoff — never fall back to viewer-cached pixels.
      let probe: Awaited<ReturnType<typeof remoteInvoke>>;
      try {
        probe = await remoteInvoke(target.deviceId, REMOTE_DESKTOP_THUMBNAIL_CHANNEL, [
          {
            version: 1,
            maxWidth: 640,
            format: 'jpeg',
            ...(displayId ? { displayId } : {}),
          },
        ]);
      } catch {
        throwIpcError('PRECONDITION_FAILED', 'FRAME_CAPTURE_UNAVAILABLE');
      }
      if (!probe.ok) {
        throwIpcError('PRECONDITION_FAILED', 'FRAME_CAPTURE_UNAVAILABLE');
      }
      const parsed = parseRemoteDesktopThumbnailResponse(probe.result);
      if (!parsed) {
        throwIpcError('PRECONDITION_FAILED', 'FRAME_CAPTURE_UNAVAILABLE');
      }
      if (parsed.status === 'sensitive-handoff' || parsed.attention?.activeHandoffPassword) {
        throwIpcError('PERMISSION_DENIED', 'HANDOFF_SENSITIVE_BLOCKED');
      }
      if (parsed.status !== 'ok') {
        throwIpcError('PRECONDITION_FAILED', `FRAME_CAPTURE_${parsed.status.toUpperCase().replace(/-/g, '_')}`);
      }
      // Re-verify connection & task binding after async capture before writing any media.
      entry.connection.check(generation);
      if (
        entry.connection.sessionBindingGen !== originBindingGen ||
        entry.connection.target?.sessionId !== originSessionId
      ) {
        throwIpcError('PRECONDITION_FAILED', 'TASK_BINDING_CHANGED');
      }
      const buffer = Buffer.from(parsed.dataBase64, 'base64');
      const image = nativeImage.createFromBuffer(buffer);
      if (image.isEmpty()) {
        throwIpcError('PRECONDITION_FAILED', 'FRAME_CAPTURE_UNAVAILABLE');
      }
      await handOffRemoteDesktopFrameToTask(image, {
        sessionId: originSessionId,
        deviceName: originDeviceName,
      });
    });
    ipcMain.handle(
      REMOTE_VIEWER.HAND_BACK_TO_AGENT,
      async (event, generation, expectedBindingGen) => {
        const entry = this.entry(event);
        entry.connection.check(generation);
        const target = entry.connection.target;
        if (!target) throwIpcError('PRECONDITION_FAILED', 'DESKTOP_STOPPED');
        if (
          expectedBindingGen !== undefined &&
          (!Number.isInteger(expectedBindingGen) ||
            expectedBindingGen !== entry.connection.sessionBindingGen)
        ) {
          throwIpcError('PRECONDITION_FAILED', 'TASK_BINDING_CHANGED');
        }
        handBackRemoteDesktopToAgent({
          sessionId: target.sessionId,
          deviceName: target.name,
        });
      },
    );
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
    ipcMain.handle(REMOTE_VIEWER.RESIZE, (event, generation, width, height) => {
      const entry = this.entry(event);
      entry.connection.check(generation);
      if (![width, height].every((value) => Number.isInteger(value) && value > 0 && value <= 32768))
        throwIpcError('INVALID_PARAMS', 'Invalid viewer size');
      const win = entry.window!;
      const resize = () => {
        if (win.isDestroyed()) return;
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
        if (win.isDestroyed()) return;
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
      win.setFullScreen(!win.isFullScreen());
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
      this.setInputCaptured(entry, focused && entry.window!.isFocused());
    });
  }
}
