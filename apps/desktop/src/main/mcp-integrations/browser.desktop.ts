import './browser-runtime-env.js';
import nodePath from 'node:path';
import { app, clipboard, ipcMain } from 'electron';
import { createBrowserRuntime } from './browser.js';
import type { BrowserControlRuntime } from '@cindy/browser-control-runtime';
import { genericOAuthSecretIo } from '../secrets/providerSecretStore.js';
import * as settings from '../browser-backend-settings-store.desktop.js';
import * as loader from '../browser-recipes/loader.desktop.js';
import { browserExperienceStore } from '../browser-recipes/experience.js';
import * as writer from '../browser-recipes/writer.desktop.js';
import { RsbWebviewBackend } from './browser-backend/rsb-webview-backend.js';
import { getRsbBrowserBridge } from '../rsb-browser-bridge/index.js';
import {
  getRsbNativePopupOwnerWebContents,
  withRsbNativePopupFeedbackSuspended,
} from '../rsb-browser-bridge/native-popup-surfaces.js';
import { getActiveRsbSessionId, setActiveRsbSessionId } from '../rsb-browser-bridge/active-session.js';
import type { AdditionalListHost } from '../rsb-browser-bridge/renderer-bridge.js';
import type { RsbBrowserBridgeTabOp } from '../../shared/rsbBrowserBridge.js';
import { requireObject, optionalNullableString } from '../utils/ipcValidate.js';
import { assertTrustedAppRendererEvent } from '../security/trustedAppRenderer.js';
import { createLogger } from '../logger.js';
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
const liveEmbeddedBackends = new Set<RsbWebviewBackend>();
export function createDesktopEmbeddedBackend(resolveUploadRoots: (sessionId: string) => Promise<string[]>) {
  const backend = new RsbWebviewBackend({ registry: getRsbBrowserBridge(),
    getActiveSessionId: () => getActiveRsbSessionId(), artifactRoot: () => nodePath.join(app.getPath('temp'), 'cindy-browser-artifacts'),
    getNativePopupOwnerWebContents: getRsbNativePopupOwnerWebContents,
    withNativePopupFeedbackSuspended: withRsbNativePopupFeedbackSuspended,
    readClipboardText: () => clipboard.readText(),
    resolveUploadRoots, bridge: { getHostWebContents: op => mainWindowAccessor(op), getAdditionalListHostsForSession: id => additionalListHostsAccessor(id), ensureHost: id => ensureHost(id), isDetached: () => isDetached(), logger }, logger });
  liveEmbeddedBackends.add(backend);
  if (typeof backend?.dispose === 'function') {
    const dispose = backend.dispose.bind(backend);
    backend.dispose = () => {
      liveEmbeddedBackends.delete(backend);
      return dispose();
    };
  }
  return backend;
}
const createDesktopRuntime = () => createBrowserRuntime({ tempDir: () => app.getPath('temp'), deviceName: () => deviceName(), settings,
  recipes: { ...loader, ...writer }, secretIo: genericOAuthSecretIo,
  createEmbeddedBackend: createDesktopEmbeddedBackend,
  getLaunchDisplayEnv: () => aiVirtualDisplay.getLaunchDisplayEnv(),
});
type DesktopRuntime = ReturnType<typeof createDesktopRuntime>;
let runtime: DesktopRuntime | undefined;
let disposed = false;
let uploadResolver: Parameters<DesktopRuntime['setBrowserSessionUploadRootResolver']>[0] | undefined;
let userControl: Parameters<DesktopRuntime['setUserBrowserPageControlProvider']> | undefined;
function getRuntime(): DesktopRuntime {
  if (disposed) throw new Error('browser runtime is shutting down');
  if (runtime) return runtime;
  const created = createDesktopRuntime();
  if (uploadResolver) created.setBrowserSessionUploadRootResolver(uploadResolver);
  if (userControl) created.setUserBrowserPageControlProvider(...userControl);
  return runtime = created;
}
export const setBrowserSessionUploadRootResolver: DesktopRuntime['setBrowserSessionUploadRootResolver'] = resolver => {
  uploadResolver = resolver;
  runtime?.setBrowserSessionUploadRootResolver(resolver);
};
export const setUserBrowserPageControlProvider: DesktopRuntime['setUserBrowserPageControlProvider'] = (...args) => {
  userControl = args;
  runtime?.setUserBrowserPageControlProvider(...args);
};
export const clearUserBrowserMarksForSession: DesktopRuntime['clearUserBrowserMarksForSession'] = id => runtime?.clearUserBrowserMarksForSession(id);
export const clearEmbeddedBrowserMarksForSession: DesktopRuntime['clearEmbeddedBrowserMarksForSession'] = id => {
  runtime?.clearEmbeddedBrowserMarksForSession(id);
  for (const backend of [...liveEmbeddedBackends]) {
    backend?.clearSessionMarks?.(id);
  }
};
export const disposeBrowserRuntime = () => {
  disposed = true;
  return runtime?.disposeBrowserRuntime() ?? Promise.resolve();
};
export const setActiveBrowserBackendKind: DesktopRuntime['setActiveBrowserBackendKind'] = (...args) => getRuntime().setActiveBrowserBackendKind(...args);
export const setBrowserUseRealProfile: DesktopRuntime['setBrowserUseRealProfile'] = (...args) => getRuntime().setBrowserUseRealProfile(...args);
export function getBrowserMcpDeps(): ReturnType<DesktopRuntime['getBrowserMcpDeps']> {
  let deps: ReturnType<DesktopRuntime['getBrowserMcpDeps']> | undefined;
  const active = () => {
    const current = getRuntime();
    return deps ??= current.getBrowserMcpDeps();
  };
  const control: BrowserControlRuntime = {
    async call(request, options) {
      if (disposed) return {
        ok: false, action: request.action, errorCode: 'BROWSER_RUNTIME_UNAVAILABLE',
        message: 'managed browser is shutting down; new calls are not accepted',
      };
      return active().getRuntime().call(request, options);
    },
  };
  return {
    experienceStore: browserExperienceStore(loader.userRecipesDir()),
    logger,
    getUserRecipes: loader.loadUserBrowserRecipes,
    saveUserRecipe: writer.writeUserRecipe,
    recipeSecrets: { read: key => active().recipeSecrets.read(key), write: (key, value) => active().recipeSecrets.write(key, value) },
    recipeFiles: sessionId => active().recipeFiles(sessionId),
    getRuntime: () => control,
    resolveProfile: profile => active().resolveProfile(profile),
    getBackendScope: () => active().getBackendScope(),
    getBackendKind: () => active().getBackendKind(),
    resolveScreenshot: result => active().resolveScreenshot(result),
    compressInlineImage: (...args) => active().compressInlineImage(...args),
    setBackend: kind => active().setBackend(kind),
    supportsResourceDownloads: () => active().supportsResourceDownloads(),
    supportsSemanticQueries: () => active().supportsSemanticQueries(),
    backendCapabilities: () => active().backendCapabilities(),
    pageReadsRestricted: target => active().pageReadsRestricted(target),
  };
}
export const getBrowserAvailability: DesktopRuntime['getBrowserAvailability'] = (...args) => getRuntime().getBrowserAvailability(...args);
export const getActiveBrowserBackendKind: DesktopRuntime['getActiveBrowserBackendKind'] = (...args) => getRuntime().getActiveBrowserBackendKind(...args);
export const recoverActiveBrowserBackend: DesktopRuntime['recoverActiveBrowserBackend'] = (...args) => getRuntime().recoverActiveBrowserBackend(...args);
export const getBrowserBackendHealth: DesktopRuntime['getBrowserBackendHealth'] = (...args) => getRuntime().getBrowserBackendHealth(...args);
export const openBrowserForLogin: DesktopRuntime['openBrowserForLogin'] = (...args) => getRuntime().openBrowserForLogin(...args);
export const commitHostBrowserBackendKind: DesktopRuntime['commitHostBrowserBackendKind'] = (...args) => getRuntime().commitHostBrowserBackendKind(...args);
export function createBrowserSettingsHandlers<Event>(assertTrusted: (event: Event) => void) {
  return getRuntime().createBrowserSettingsHandlers(assertTrusted);
}
export const getManagedBrowserIdentity: DesktopRuntime['getManagedBrowserIdentity'] = () => getRuntime().getManagedBrowserIdentity();
setManagedBrowserIdentityProvider(getManagedBrowserIdentity);
let registered = false;
export function registerBrowserBackendIpc() {
  if (registered) return;
  registered = true;
  let registeredHandlers: ReturnType<typeof createBrowserSettingsHandlers<Electron.IpcMainInvokeEvent>> | undefined;
  const handlers = () => {
    const current = getRuntime();
    return registeredHandlers ??= current.createBrowserSettingsHandlers(assertTrustedAppRendererEvent);
  };
  ipcMain.handle('browser-backend:get-state', (event) => handlers().getState(event));
  ipcMain.handle('browser-backend:set-kind', (event, payload) => handlers().setKind(event, payload));
  ipcMain.handle('browser-backend:set-use-real-profile', (event, payload) => handlers().setUseRealProfile(event, payload));
  ipcMain.handle('browser-backend:reset', (event) => handlers().reset(event));
  ipcMain.handle('browser-backend:get-health', (event) => handlers().getHealth(event));
  ipcMain.handle('browser-backend:recover', (event) => handlers().recover(event));
  ipcMain.handle('browser-backend:probe-source-read', (event) => handlers().probeSourceRead(event));
  ipcMain.handle('browser-backend:open-extension-store', (event) => handlers().openExtensionStore(event));
  ipcMain.handle('rsb-browser-bridge:set-active-session', (_event, payload: unknown) => {
    const obj = requireObject(payload, 'set-active-session payload');
    setActiveRsbSessionId(optionalNullableString(obj.sessionId) ?? null);
    return { ok: true };
  });
  logger.info('browser-backend IPC handlers registered');
}
