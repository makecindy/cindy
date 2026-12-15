import './browser-runtime-env.js';
import nodePath from 'node:path';
import { app, BrowserWindow, clipboard, dialog, ipcMain, type IpcMainInvokeEvent } from 'electron';
import { createBrowserRuntime } from './browser.js';
import { genericOAuthSecretIo } from '../secrets/providerSecretStore.js';
import * as settings from '../browser-backend-settings-store.desktop.js';
import * as loader from '../browser-recipes/loader.desktop.js';
import * as writer from '../browser-recipes/writer.desktop.js';
import { RsbWebviewBackend } from './browser-backend/rsb-webview-backend.js';
import { getRsbBrowserBridge } from '../rsb-browser-bridge/index.js';
import { getActiveRsbSessionId, setActiveRsbSessionId } from '../rsb-browser-bridge/active-session.js';
import type { AdditionalListHost } from '../rsb-browser-bridge/renderer-bridge.js';
import type { RsbBrowserBridgeTabOp } from '../../shared/rsbBrowserBridge.js';
import { requireObject, optionalNullableString, throwIpcError } from '../utils/ipcValidate.js';
import { assertTrustedAppRendererEvent } from '../security/trustedAppRenderer.js';
import { isHostClientMode } from '../host-client-mode.js';
import { createLogger } from '../logger.js';
import { uiText } from '../uiText.js';
import { createCustomBrowserStore, resolvePickedCustomBrowserExecutable } from './browser-backend/custom-browser.js';
import { aiVirtualDisplay, setManagedBrowserIdentityProvider } from '../ai-virtual-display/index.js';
import { deviceName } from '../device-link/deviceName.js';
export { extractBrowserAvailability, type BrowserAvailability } from './browser-availability.js';
const logger = createLogger('mcp/cindy_browser');
let mainWindowAccessor: (op?: RsbBrowserBridgeTabOp) => Electron.WebContents | null = () => null;
let additionalListHostsAccessor: (sessionId: string) => AdditionalListHost[] = () => [];
let ensureHost: (sessionId?: string) => Promise<void> = () => Promise.resolve();
let isDetached = () => false;
export function setMainWindowAccessorForBackend(accessor: typeof mainWindowAccessor) { mainWindowAccessor = accessor; }
export function setAdditionalListHostsAccessorForBackend(accessor: typeof additionalListHostsAccessor) { additionalListHostsAccessor = accessor; }
export function setEnsureHostForBackend(impl: typeof ensureHost) { ensureHost = impl; }
export function setIsDetachedForBackend(impl: typeof isDetached) { isDetached = impl; }
export function createDesktopEmbeddedBackend(resolveUploadRoots: (sessionId: string) => Promise<string[]>) {
  return new RsbWebviewBackend({ registry: getRsbBrowserBridge(),
    getActiveSessionId: () => getActiveRsbSessionId(), artifactRoot: () => nodePath.join(app.getPath('temp'), 'cindy-browser-artifacts'),
    readClipboardText: () => clipboard.readText(),
    resolveUploadRoots, bridge: { getHostWebContents: op => mainWindowAccessor(op), getAdditionalListHostsForSession: id => additionalListHostsAccessor(id), ensureHost: id => ensureHost(id), isDetached: () => isDetached(), logger }, logger });
}
const runtime = createBrowserRuntime({ tempDir: () => app.getPath('temp'), deviceName: () => deviceName(), settings,
  recipes: { ...loader, ...writer }, secretIo: genericOAuthSecretIo,
  createEmbeddedBackend: createDesktopEmbeddedBackend,
  customBrowserStore: app?.getPath ? createCustomBrowserStore(app.getPath('userData')) : null,
  getLaunchDisplayEnv: () => aiVirtualDisplay.getLaunchDisplayEnv(),
});
setManagedBrowserIdentityProvider(() => runtime.getManagedBrowserIdentity());
export const { setBrowserSessionUploadRootResolver, setUserBrowserPageControlProvider, clearUserBrowserMarksForSession, setActiveBrowserBackendKind, setBrowserUseRealProfile, getBrowserMcpDeps, getBrowserAvailability, getActiveBrowserBackendKind, getManagedBrowserIdentity, recoverActiveBrowserBackend, getBrowserBackendHealth, createBrowserSettingsHandlers, openBrowserForLogin, disposeBrowserRuntime, commitHostBrowserBackendKind } = runtime;

async function pickCustomBrowser(event: IpcMainInvokeEvent): Promise<string | null> {
  const owner = BrowserWindow.fromWebContents(event.sender);
  if (!owner || owner.isDestroyed()) throwIpcError('PERMISSION_DENIED', 'The browser picker needs a local window.');
  const title = uiText('settings.computerUse.customBrowser.choose', 'Choose browser');
  const extension = process.platform === 'darwin' ? 'app' : process.platform === 'win32' ? 'exe' : null;
  const result = await dialog.showOpenDialog(owner, {
    title,
    buttonLabel: title,
    properties: ['openFile', 'dontAddToRecent'],
    ...(extension ? { filters: [{ name: `Chromium (.${extension})`, extensions: [extension] }] } : {}),
  }).catch(() => throwIpcError('INTERNAL', 'Could not open the browser picker.'));
  if (result.canceled) return null;
  const executable = result.filePaths.length === 1
    ? await resolvePickedCustomBrowserExecutable(result.filePaths[0]!)
    : null;
  if (!executable) throwIpcError('CUSTOM_BROWSER_INVALID', 'Select an installed Chromium browser application.');
  return executable;
}
let registered = false;
export function registerBrowserBackendIpc() {
  if (registered) return;
  registered = true;
  const handlers = runtime.createBrowserSettingsHandlers((event: IpcMainInvokeEvent) => {
    assertTrustedAppRendererEvent(event);
    if (isHostClientMode()) {
      throwIpcError('PERMISSION_DENIED', 'Local browser settings are unavailable in Host client mode.');
    }
  }, pickCustomBrowser);
  ipcMain.handle('browser-backend:get-state', handlers.getState);
  ipcMain.handle('browser-backend:set-kind', handlers.setKind);
  ipcMain.handle('browser-backend:set-use-real-profile', handlers.setUseRealProfile);
  ipcMain.handle('browser-backend:pick-custom-browser', handlers.pickCustomBrowser);
  ipcMain.handle('browser-backend:reset-custom-browser', handlers.resetCustomBrowser);
  ipcMain.handle('browser-backend:reset', handlers.reset);
  ipcMain.handle('browser-backend:get-health', handlers.getHealth);
  ipcMain.handle('browser-backend:recover', handlers.recover);
  ipcMain.handle('browser-backend:probe-source-read', handlers.probeSourceRead);
  ipcMain.handle('browser-backend:open-extension-store', handlers.openExtensionStore);
  ipcMain.handle('rsb-browser-bridge:set-active-session', (_event, payload: unknown) => {
    const obj = requireObject(payload, 'set-active-session payload');
    setActiveRsbSessionId(optionalNullableString(obj.sessionId) ?? null);
    return { ok: true };
  });
  logger.info('browser-backend IPC handlers registered');
}
