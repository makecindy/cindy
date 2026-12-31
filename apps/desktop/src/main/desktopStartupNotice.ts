import type { App, BrowserWindowConstructorOptions, NativeTheme } from 'electron';

const CLOSE_WAIT_MS = 500;

export interface StartupNoticeHandle {
  close(): Promise<void>;
}

export interface StartupNoticeHost {
  open(onClosedByUser?: () => void, onShown?: () => void): StartupNoticeHandle;
}

interface NoticeWindow {
  once(event: 'ready-to-show' | 'closed', listener: () => void): unknown;
  showInactive(): void;
  destroy(): void;
  isDestroyed(): boolean;
  loadURL(url: string): Promise<void>;
  webContents: {
    setWindowOpenHandler(handler: () => { action: 'deny' }): void;
    on(event: 'will-navigate', listener: (event: { preventDefault(): void }) => void): unknown;
  };
}

export interface StartupNoticeElectron {
  app: Pick<App, 'on'>;
  nativeTheme: Pick<NativeTheme, 'shouldUseDarkColors'>;
  createWindow(options: BrowserWindowConstructorOptions): NoticeWindow;
}

const PALETTE = {
  light: { surface: '#f8f8f6', text: '#262626', muted: '#d7d7d4', accent: '#737373' },
  dark: { surface: '#1f1f1e', text: '#d4d4d4', muted: '#3c3c3a', accent: '#a3a3a3' },
} as const;

export function startupNoticeDocument(text: string, dark: boolean): string {
  const palette = dark ? PALETTE.dark : PALETTE.light;
  const escaped = text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  return `<!doctype html><html><head><meta charset="utf-8">` +
    `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">` +
    `<style>html,body{margin:0;height:100%;background:${palette.surface};color:${palette.text};` +
    `font-size:14px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',system-ui,sans-serif;-webkit-user-select:none;user-select:none;cursor:default}` +
    `body{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:16px;box-sizing:border-box;border:1px solid ${palette.muted}}` +
    `.bar{width:120px;height:2px;background:${palette.muted};overflow:hidden;border-radius:1px}` +
    `.bar i{display:block;width:40%;height:100%;background:${palette.accent};animation:slide 1.4s ease-in-out infinite}` +
    `@keyframes slide{from{transform:translateX(-100%)}to{transform:translateX(300%)}}` +
    `@media (prefers-reduced-motion:reduce){.bar i{animation:none;width:100%}}</style></head>` +
    `<body><div class="bar"><i></i></div><div>${escaped}</div></body></html>`;
}

export function createStartupNoticeHost(electron: StartupNoticeElectron, text: () => string): StartupNoticeHost {
  let keepAlive = false;
  return {
    open(onClosedByUser, onShown) {
      if (!keepAlive) {
        keepAlive = true;
        electron.app.on('window-all-closed', () => undefined);
      }
      const dark = electron.nativeTheme.shouldUseDarkColors;
      const window = electron.createWindow({
        width: 320, height: 120, show: false, frame: false, resizable: false, minimizable: false, maximizable: false,
        fullscreenable: false, movable: true, center: true, alwaysOnTop: false, skipTaskbar: true, focusable: false,
        backgroundColor: (dark ? PALETTE.dark : PALETTE.light).surface,
        webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, partition: 'cindy-startup-notice', spellcheck: false },
      });
      window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
      window.webContents.on('will-navigate', event => event.preventDefault());
      window.once('ready-to-show', () => {
        if (window.isDestroyed()) return;
        window.showInactive();
        onShown?.();
      });
      void window.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(startupNoticeDocument(text(), dark))}`).catch(() => undefined);
      let closing = false;
      window.once('closed', () => { if (!closing) onClosedByUser?.(); });
      return {
        close: () => new Promise<void>(resolve => {
          if (closing || window.isDestroyed()) return resolve();
          closing = true;
          const timer = setTimeout(resolve, CLOSE_WAIT_MS);
          window.once('closed', () => { clearTimeout(timer); resolve(); });
          window.destroy();
        }),
      };
    },
  };
}
