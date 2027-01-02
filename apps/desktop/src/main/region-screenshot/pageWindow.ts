import { BrowserWindow, type BrowserWindowConstructorOptions } from 'electron';
import path from 'node:path';

import { markAppearanceSettingsReaderWindow } from '../appearance-settings-reader';
import { trackIsolatedRenderer } from '../isolatedRendererRegistry';
import { createLogger } from '../logger';
import { installExternalLinkGuards } from '../secondary-windows';

const log = createLogger('region-screenshot:window');

export function createScreenshotPageWindow(
  options: BrowserWindowConstructorOptions & { preload: string; query: string },
): BrowserWindow {
  const { preload, query, ...windowOptions } = options;
  const window = new BrowserWindow({
    show: false,
    frame: false,
    roundedCorners: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    autoHideMenuBar: true,
    ...windowOptions,
    webPreferences: {
      preload: path.join(__dirname, preload),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      nodeIntegrationInSubFrames: false,
      nodeIntegrationInWorker: false,
      webSecurity: true,
      allowRunningInsecureContent: false,
      experimentalFeatures: false,
      plugins: false,
      navigateOnDragDrop: false,
      spellcheck: false,
      webviewTag: false,
      backgroundThrottling: false,
    },
  });
  trackIsolatedRenderer(window.webContents, 'Region screenshot window');
  window.setMenuBarVisibility(false);
  installExternalLinkGuards(window);
  markAppearanceSettingsReaderWindow(window);
  const load = MAIN_WINDOW_VITE_DEV_SERVER_URL
    ? (() => {
        const url = new URL(MAIN_WINDOW_VITE_DEV_SERVER_URL);
        url.searchParams.set(query, '1');
        return window.loadURL(url.toString());
      })()
    : window.loadFile(path.join(__dirname, `../renderer/${MAIN_WINDOW_VITE_NAME}/index.html`), {
        query: { [query]: '1' },
      });
  void load.catch((error: unknown) => {
    log.warn('screenshot page load rejected', {
      query,
      error: error instanceof Error ? error.message : String(error),
    });
  });
  return window;
}
