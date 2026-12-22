import { createRequire } from 'node:module';
import path from 'node:path';
import { app, dialog, type BrowserWindow, type OpenDialogOptions, type OpenDialogReturnValue } from 'electron';
import { createLogger } from '../logger.js';

interface OpenPanel {
  promise: Promise<OpenDialogReturnValue>;
  cancel?: () => boolean;
}

type OpenOwnedPanel = (handle: Buffer, open: () => Promise<OpenDialogReturnValue>) => OpenPanel | null;
type NativePanelLoadErrorCode = 'DLOPEN_FAILED' | 'ACCESS_DENIED' | 'LOAD_FAILED';

const log = createLogger('plugin-open-panel');
const requireNative = createRequire(__filename);
let openOwnedPanel: OpenOwnedPanel | null | undefined;

function unexpectedNativePanelLoadCode(error: unknown): NativePanelLoadErrorCode | null {
  const code = typeof error === 'object' && error !== null && 'code' in error
    ? (error as { code?: unknown }).code
    : undefined;
  switch (code) {
    case 'MODULE_NOT_FOUND':
    case 'ENOENT':
      return null;
    case 'ERR_DLOPEN_FAILED':
      return 'DLOPEN_FAILED';
    case 'EACCES':
    case 'EPERM':
      return 'ACCESS_DENIED';
    default:
      return 'LOAD_FAILED';
  }
}

function loadNativePanel(): OpenOwnedPanel | null {
  if (openOwnedPanel === undefined) {
    try {
      const resources = app.isPackaged ? process.resourcesPath : path.join(app.getAppPath(), 'resources');
      openOwnedPanel = requireNative(path.join(resources, 'tools/plugin-open-panel/cindy-plugin-open-panel.node')) as OpenOwnedPanel;
    } catch (error) {
      openOwnedPanel = null;
      const code = unexpectedNativePanelLoadCode(error);
      if (code) {
        log.warn('Native plugin open panel unavailable; falling back to Electron dialog', {
          operation: 'pluginOpenPanel',
          stage: 'load_native_addon',
          code,
        });
      }
    }
  }
  return openOwnedPanel;
}

export function resetPluginOpenPanelCacheForTest(): void {
  openOwnedPanel = undefined;
}

function waitForSheetToEnd(parent: BrowserWindow, signal: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    const done = () => {
      parent.removeListener('sheet-end', done);
      parent.removeListener('closed', done);
      signal.removeEventListener('abort', done);
      resolve();
    };
    parent.once('sheet-end', done);
    parent.once('closed', done);
    signal.addEventListener('abort', done, { once: true });
    if (parent.isDestroyed() || signal.aborted) done();
  });
}

export async function showPluginOpenDialog(
  parent: BrowserWindow,
  options: OpenDialogOptions,
  signal?: AbortSignal,
): Promise<OpenDialogReturnValue> {
  const open = () => dialog.showOpenDialog(parent, options);
  if (signal?.aborted) return { canceled: true, filePaths: [] };

  const openNative = process.platform === 'darwin' && signal ? loadNativePanel() : null;
  if (!openNative || !signal) return open();

  while (!signal.aborted && !parent.isDestroyed()) {
    const panel = openNative(parent.getNativeWindowHandle(), open);
    if (!panel) {
      await waitForSheetToEnd(parent, signal);
      await new Promise<void>(resolve => setImmediate(resolve));
      continue;
    }
    if (!panel.cancel) return panel.promise;
    const cancel = panel.cancel;
    signal.addEventListener('abort', cancel, { once: true });
    try {
      if (signal.aborted) cancel();
      return await panel.promise;
    } finally {
      signal.removeEventListener('abort', cancel);
    }
  }
  return { canceled: true, filePaths: [] };
}
