import {
  app,
  clipboard,
  desktopCapturer,
  dialog,
  globalShortcut,
  ipcMain,
  screen,
  shell,
  systemPreferences,
  type BrowserWindow,
  type Display,
} from 'electron';

import { createLogger } from '../logger';
import { measureTraceOperation } from '../performance-trace/measure';
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../appSessionState';
import { t } from '../i18n.desktop';
import type { SupportedLocale } from '../../shared/locale';
import {
  getAppShortcutStore,
  setGlobalShortcutRegistrationFailures,
  subscribeAppShortcutRecording,
} from '../app-shortcuts';
import { enumerateDesktopSources } from '../remote-desktop/captureSource';
import { MAC_SCREEN_RECORDING_SETTINGS_URL } from '../computer-permission-guide/request';
import { comboToElectronAccelerator } from '../../shared/appShortcuts';
import {
  isRegionScreenshotAiAction,
  REGION_SCREENSHOT_CHANNEL as C,
  type RegionRect,
  type RegionScreenshotAction,
  type RegionScreenshotComposeTarget,
} from '../../shared/regionScreenshot';
import { handOffScreenshotToTask, registerScreenshotComposeIpc } from './compose';
import { OverlayPool } from './overlays';
import { ScreenshotEditor } from './editor';
import { RecordingPreview } from './recordingPreview';
import { closeAllPins, openPin, registerPinIpc } from './pins';
import { saveScreenshotImage } from './save';
import {
  RegionScreenshotSession,
  type RegionScreenshotResult,
} from './session';
import { SnapshotHelper, type SnapshotWindow } from './snapshotHost';
import { captureScreenshotDisplays, nativeScreenshotPrecheck } from './liveCapture';
import { REGION_CAPTURE_CHANNEL as LIVE } from '../../shared/regionCapture';
import { registerRecordingAudioIpc } from './recordingAudio';

const log = createLogger('region-screenshot');
const DISABLE_GLOBAL_SHORTCUTS = process.env.XDT_DISABLE_GLOBAL_SHORTCUTS === '1';
const SHORTCUT_ID = 'region-screenshot' as const;
const CAPTURE_TIMEOUT_MS = 5000;

let initialized = false;
let registeredAccelerator: string | null = null;
let recording = false;
let starting = false;
let active: RegionScreenshotSession | null = null;
const pool = new OverlayPool();
const recordingPreview = new RecordingPreview();
const editor = new ScreenshotEditor((result) => {
  lastRegions.set(result.display.id, result.selection);
  void runAction(result);
});
const lastRegions = new Map<number, RegionRect>();
const disposers: Array<() => void> = [];

export function setRegionScreenshotLocale(locale: SupportedLocale): void {
  editor.setLocale(locale);
  active?.setLocale(locale);
}

export function initRegionScreenshot(): void {
  if (initialized) return;
  initialized = true;
  registerIpc();
  editor.registerIpc();
  recordingPreview.registerIpc();
  registerPinIpc();
  registerScreenshotComposeIpc(startFromComposer);
  pool.setGoneHandler((overlay) => {
    if (active?.owns(overlay)) active.close();
  });
  disposers.push(getAppShortcutStore().subscribe(syncShortcut));
  disposers.push(
    subscribeAppShortcutRecording((isRecording) => {
      recording = isRecording;
      syncShortcut();
    }),
  );
  const onDisplaysChanged = () => {
    active?.close();
    pool.reset();
  };
  screen.on('display-added', onDisplaysChanged);
  screen.on('display-removed', onDisplaysChanged);
  const onMetricsChanged = (_event: Electron.Event, _display: Display, metrics: string[]) => {
    if (metrics.some((metric) => ['bounds', 'scaleFactor', 'rotation'].includes(metric))) onDisplaysChanged();
  };
  screen.on('display-metrics-changed', onMetricsChanged);
  disposers.push(() => {
    screen.removeListener('display-added', onDisplaysChanged);
    screen.removeListener('display-removed', onDisplaysChanged);
    screen.removeListener('display-metrics-changed', onMetricsChanged);
  });
  syncShortcut();
}

export function stopRegionScreenshot(): void {
  for (const dispose of disposers.splice(0)) dispose();
  if (registeredAccelerator) globalShortcut.unregister(registeredAccelerator);
  registeredAccelerator = null;
  active?.close();
  pool.destroyAll();
  editor.dispose();
  recordingPreview.dispose();
  closeAllPins();
}

function desiredAccelerator(): string | null {
  const combo = getAppShortcutStore().getEffectiveCombos(SHORTCUT_ID)[0];
  return combo ? comboToElectronAccelerator(combo, process.platform) : null;
}

function syncShortcut(): void {
  if (!initialized) return;
  if (DISABLE_GLOBAL_SHORTCUTS) {
    setGlobalShortcutRegistrationFailures([]);
    return;
  }
  const desired = recording ? null : desiredAccelerator();
  if (desired === registeredAccelerator) return;
  if (registeredAccelerator) globalShortcut.unregister(registeredAccelerator);
  registeredAccelerator = null;
  if (recording) return;
  if (!desired) {
    setGlobalShortcutRegistrationFailures([]);
    return;
  }
  let ok = false;
  try {
    ok = globalShortcut.register(desired, () => {
      void startRegionScreenshot();
    });
  } catch (error) {
    log.warn('screenshot shortcut registration threw', { accelerator: desired, error });
  }
  if (ok) {
    registeredAccelerator = desired;
    setGlobalShortcutRegistrationFailures([]);
  } else {
    log.warn('screenshot shortcut is unavailable', { accelerator: desired });
    setGlobalShortcutRegistrationFailures([SHORTCUT_ID]);
  }
}

function registerIpc(): void {
  registerRecordingAudioIpc();
  ipcMain.handle(LIVE.AUDIO_START, (event, token: unknown, options: unknown) => active?.startAudio(event.sender, event.senderFrame, token, options) ?? 'audioFailed');
  ipcMain.handle(LIVE.AUDIO_READ, (event, token: unknown) => active?.readAudio(event.sender, event.senderFrame, token));
  ipcMain.handle(LIVE.AUDIO_STOP, (event, token: unknown) => active?.stopAudio(event.sender, event.senderFrame, token));
  ipcMain.handle(LIVE.CONTROLS, (event, token: unknown, expanded: unknown, point: unknown, dragging: unknown) => active?.updateRecordingControls(event.sender, event.senderFrame, token, expanded, point, dragging) ?? null);
  ipcMain.handle(LIVE.PREVIEW, (event, token: unknown, bytes: unknown, format: unknown) => active?.previewRecording(event.sender, event.senderFrame, token, bytes, format) ?? false);
  ipcMain.handle(LIVE.AUTO_SCROLL, (event, token: unknown, enabled: unknown) => active?.autoScroll(event.sender, event.senderFrame, token, enabled) ?? false);
  ipcMain.handle(LIVE.START, (event, token: unknown, mode: unknown, selection: unknown) => active?.startLive(event.sender, event.senderFrame, token, mode, selection) ?? null);
  ipcMain.handle(LIVE.FRAME, (event, token: unknown, keys: unknown, previewHeight: unknown) => active?.liveFrame(event.sender, event.senderFrame, token, keys, previewHeight) ?? null);
  ipcMain.handle(LIVE.SAVE, (event, token: unknown, bytes: unknown, format: unknown) => active?.saveRecording(event.sender, event.senderFrame, token, bytes, format) ?? false);
  ipcMain.handle(LIVE.EDIT, (event, token: unknown, image: unknown) => active?.restoreEditor(event.sender, event.senderFrame, token, image) ?? false);
  ipcMain.handle(LIVE.HOLD, (event, token: unknown) => active?.holdCapture(event.sender, event.senderFrame, token));
  ipcMain.on(C.SHELL_READY, (event) => pool.markShellReady(event.sender, event.senderFrame));
  ipcMain.on(C.PAINTED, (event, token: unknown) =>
    active?.painted(event.sender, event.senderFrame, token),
  );
  ipcMain.on(C.FOCUSED, (event, token: unknown) =>
    active?.focused(event.sender, event.senderFrame, token),
  );
  ipcMain.on(C.SELECTION_START, (event, token: unknown) =>
    active?.selectionStarted(event.sender, event.senderFrame, token),
  );
  ipcMain.on(C.COPY_TEXT, (event, token: unknown, text: unknown) =>
    active?.copyText(event.sender, event.senderFrame, token, text),
  );
  ipcMain.on(C.CANCEL, (event, token: unknown) =>
    active?.cancel(event.sender, event.senderFrame, token),
  );
  ipcMain.on(C.ABANDON, (event) => {
    const overlay = pool.forContents(event.sender);
    if (!overlay || !active?.owns(overlay) || event.senderFrame !== event.sender.mainFrame) return;
    active.abandon(event.sender, event.senderFrame);
    pool.discard(overlay);
  });
  ipcMain.handle(
    C.ELEMENTS_AT,
    (event, token: unknown, windowId: unknown, x: unknown, y: unknown) =>
      active?.elementsAt(event.sender, event.senderFrame, token, windowId, x, y) ?? null,
  );
  ipcMain.handle(
    C.EXPORT,
    (event, token: unknown, payload: unknown) =>
      active?.export(event.sender, event.senderFrame, token, payload) ?? false,
  );
  ipcMain.handle(C.SET_TRANSLATION_LANGUAGE, (event, token: unknown, value: unknown) =>
    active?.setTranslationLanguage(event.sender, event.senderFrame, token, value) ?? false);
}

function startFromComposer(target: RegionScreenshotComposeTarget, windowToHide?: BrowserWindow): boolean {
  if (process.platform !== 'darwin' && process.platform !== 'win32') return false;
  if (isAppSessionBoundaryPending() || active || starting) return false;
  void startRegionScreenshot(target, windowToHide);
  return true;
}

async function startRegionScreenshot(
  composerTarget: RegionScreenshotComposeTarget | null = null,
  windowToHide?: BrowserWindow,
): Promise<void> {
  if (isAppSessionBoundaryPending()) return;
  const ownerScope = activeOwnerScopeKey();
  if (active || starting) return;
  if (pool.isDisabled) {
    void dialog.showMessageBox({ type: 'warning', message: t('regionScreenshot.captureFailed'), noLink: true });
    return;
  }
  starting = true;
  const startedAt = Date.now();
  let helper: SnapshotHelper | null = null;
  let abandoned = false;
  let hidden = false;
  let sessionOpened = false;
  const restoreWindow = (focus: boolean) => {
    if (!hidden || !windowToHide || windowToHide.isDestroyed()) return;
    hidden = false;
    if (focus) windowToHide.show();
    else windowToHide.showInactive();
  };
  try {
    if (process.platform === 'darwin' && !(await ensureMacScreenRecordingPermission())) return;
    if (windowToHide) {
      if (windowToHide.isDestroyed() || !windowToHide.isVisible()) return;
      windowToHide.hide();
      hidden = true;
      await new Promise<void>((resolve) => setTimeout(resolve, 200));
      if (windowToHide.isDestroyed() || windowToHide.isVisible()
        || isAppSessionBoundaryPending() || ownerScope !== activeOwnerScopeKey()) return;
    }
    const helperReady = SnapshotHelper.start(false).then((value) => {
      if (abandoned) value.dispose();
      else helper = value;
      return value;
    });
    let snapshotMs = 0;
    let captureMs = 0;
    const displays = screen.getAllDisplays();
    let releaseHelper!: () => void;
    const helperFree = new Promise<void>((resolve) => { releaseHelper = resolve; });
    const snapshot = helperReady.then(async (h) => {
      if (!nativeScreenshotPrecheck(displays, h)) await helperFree;
      const result = await measureTraceOperation('region-screenshot:windows', async () => ({
        windows: await h.windows(),
        frontmostPid: await h.frontmostPid(),
        topInsets: await h.screenInsets(),
      }));
      snapshotMs = Date.now() - startedAt;
      return result;
    });
    const captureReady = helperReady.then(async (h) => {
      const result = await captureScreenshotDisplays(displays, h, releaseHelper);
      captureMs = Date.now() - startedAt;
      return result;
    });
    void captureReady.then(releaseHelper, releaseHelper);
    const [capture, snap] = await Promise.all([
      captureReady,
      snapshot.catch(() => ({ windows: [] as SnapshotWindow[], frontmostPid: null, topInsets: new Map<number, number>() })),
    ]);
    const { captures, backend, fallbackReason } = capture;
    helper = await helperReady;
    if (isAppSessionBoundaryPending() || ownerScope !== activeOwnerScopeKey()) return;
    const capturedAt = Date.now();
    if (captures.length === 0) {
      log.warn('no display could be captured');
      void dialog.showMessageBox({ type: 'warning', message: t('regionScreenshot.captureFailed'), noLink: true });
      return;
    }
    const sessionHelper = helper;
    let result: RegionScreenshotResult | null = null;
    const session = new RegionScreenshotSession({
      pool,
      captures,
      helper: sessionHelper,
      windows: snap.windows,
      topInsets: snap.topInsets,
      lastRegions,
      onRevealed: () => log.info('screenshot visible', {
        totalMs: Date.now() - startedAt, captureMs, snapshotMs, backend, fallbackReason,
        displayCount: captures.length,
      }),
      openEditor: (image, display, selection) => editor.open(image, display, selection, ownerScope, composerTarget),
      openRecording: (bytes, format, display) => recordingPreview.open(bytes, format, display, ownerScope),
      onResult: (value) => {
        result = value;
        lastRegions.set(value.display.id, value.selection);
        void runAction({ ...value, ownerScope, composerTarget });
      },
      onClosed: () => {
        if (active === session) active = null;
        queueMicrotask(() => {
          const action = (result as RegionScreenshotResult | null)?.action ?? null;
          restoreWindow(action === null && !session.hasEditor);
          if (!windowToHide && snap.frontmostPid !== null && !session.hasEditor && !takesFocus(action, composerTarget)) {
            void sessionHelper.activate(snap.frontmostPid).finally(() => sessionHelper.dispose());
          } else {
            sessionHelper.dispose();
          }
        });
      },
    });
    active = session;
    helper = null;
    sessionOpened = await session.open();
    log.info('screenshot opened', {
      opened: sessionOpened,
      captureMs: capturedAt - startedAt,
      frameMs: captureMs,
      snapshotMs,
      backend,
      fallbackReason,
      openMs: Date.now() - capturedAt,
      windows: snap.windows.length,
    });
  } catch (error) {
    log.warn('region screenshot failed', { error });
    active?.close();
  } finally {
    if (!sessionOpened) restoreWindow(true);
    abandoned = true;
    helper?.dispose();
    starting = false;
  }
}

function takesFocus(action: RegionScreenshotAction | null, composerTarget: RegionScreenshotComposeTarget | null): boolean {
  return action === 'save' || isRegionScreenshotAiAction(action) || (action === 'copy' && !!composerTarget);
}

async function runAction({ action, image, display, selection, ownerScope, translationLanguage, composerTarget }: RegionScreenshotResult) {
  try {
    if (action === 'copy') {
      clipboard.writeImage(image);
      if (composerTarget) await handOffScreenshotToTask(image, 'attach', ownerScope, undefined, composerTarget);
    } else if (action === 'save') {
      await saveScreenshotImage(image);
    } else if (action === 'pin') {
      openPin(image, {
        x: Math.round(display.bounds.x + selection.x),
        y: Math.round(display.bounds.y + selection.y),
        width: Math.max(1, Math.round(selection.width)),
        height: Math.max(1, Math.round(selection.height)),
      }, ownerScope);
    } else {
      await handOffScreenshotToTask(image, action, ownerScope, translationLanguage, action === 'attach' ? composerTarget : null);
    }
  } catch (error) {
    log.warn('screenshot action failed', { action, error });
  }
}

async function ensureMacScreenRecordingPermission(): Promise<boolean> {
  if (systemPreferences.getMediaAccessStatus('screen') === 'granted') return true;
  await enumerateDesktopSources(
    () => desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } }),
    CAPTURE_TIMEOUT_MS,
  ).catch(() => undefined);
  if (systemPreferences.getMediaAccessStatus('screen') === 'granted') return true;
  app.focus({ steal: true });
  const { response } = await dialog.showMessageBox({
    type: 'info',
    message: t('regionScreenshot.permission.title'),
    detail: t('regionScreenshot.permission.detail'),
    buttons: [t('regionScreenshot.permission.openSettings'), t('regionScreenshot.permission.later')],
    defaultId: 0,
    cancelId: 1,
    noLink: true,
  });
  if (response === 0) await shell.openExternal(MAC_SCREEN_RECORDING_SETTINGS_URL);
  return false;
}
