import { BrowserWindow, session, type IpcMainInvokeEvent, type Session } from 'electron';
import path from 'node:path';
import { REMOTE_DESKTOP_OFFER_BUDGET } from '@cindy/device-link';
import { readFile } from 'node:fs/promises';
import { installContentSecurityPolicy, parseOrigin } from '../security/csp';
import { throwIpcError } from '../utils/ipcValidate';
import { markCaptureWindowWebContents } from './captureWindowRegistry';
import type { RecordingAudioOptions } from '../../shared/recordingAudio';
import { createLogger } from '../logger';

declare const DESKTOP_CAPTURE_VITE_DEV_SERVER_URL: string | undefined;
declare const DESKTOP_CAPTURE_VITE_NAME: string;
const CAPTURE_URL = 'cindy-desktop-capture://capture/index.html';
const partitionWindows = new WeakMap<Session, Set<DesktopCaptureWindow>>();
const windowLog = createLogger('desktop-capture:window');

function traceCaptureWindow(win: BrowserWindow, mode: string): void {
  const id = win.id;
  let remaining = 32;
  const record = (action: string, origin: 'lifecycle' | 'js-call' | 'native-event') => {
    if (remaining < 0) return;
    try {
      if (remaining-- === 0) {
        windowLog.info('capture window diagnostic limit reached', { id, mode });
        return;
      }
      const stack = origin === 'js-call' ? (new Error().stack ?? '').split('\n').slice(1, 13).flatMap((line) => {
        const source = /(?:[/\\]|\()([\w.-]+\.(?:[cm]?js|tsx?)):(\d+):(\d+)\)?$/.exec(line);
        if (!source) return [];
        const name = /^\s*at ([\w.$<>]+) \(/.exec(line)?.[1]?.slice(0, 120) ?? '<anonymous>';
        return [`${name} (${source[1]}:${source[2]}:${source[3]})`];
      }) : undefined;
      const state = win.isDestroyed() ? { destroyed: true } : {
        nativeHandle: Buffer.from(win.getNativeWindowHandle()).reverse().toString('hex'),
        visible: win.isVisible(), focused: win.isFocused(), minimized: win.isMinimized(),
        bounds: win.getBounds(), contentBounds: win.getContentBounds(),
      };
      const details = { id, mode, action, origin, ...state, ...(stack ? { stack } : {}) };
      if (origin === 'lifecycle') windowLog.info('capture window created', details);
      else windowLog.warn('capture window visibility activity', details);
    } catch {
    }
  };
  for (const method of ['show', 'showInactive', 'restore', 'focus'] as const) {
    const original = win[method];
    win[method] = () => { record(method, 'js-call'); original.call(win); };
  }
  const setAlwaysOnTop = win.setAlwaysOnTop;
  win.setAlwaysOnTop = (...args: Parameters<BrowserWindow['setAlwaysOnTop']>) => {
    record('setAlwaysOnTop', 'js-call');
    setAlwaysOnTop.apply(win, args);
  };
  win.on('show', () => record('show', 'native-event'));
  win.on('hide', () => record('hide', 'native-event'));
  win.on('focus', () => record('focus', 'native-event'));
  win.on('restore', () => record('restore', 'native-event'));
  record('created', 'lifecycle');
}

export class DesktopCaptureWindow {
  private window: BrowserWindow | null = null;
  private ready: {
    resolve(): void;
    reject(error: Error): void;
    timer: ReturnType<typeof setTimeout>;
  } | null = null;
  private captureSession: Session | null = null;
  private readonly retiring = new Set<Electron.WebContents>();
  private get url(): string {
    const base = DESKTOP_CAPTURE_VITE_DEV_SERVER_URL
      ? new URL('index.html', DESKTOP_CAPTURE_VITE_DEV_SERVER_URL).href
      : CAPTURE_URL;
    return this.mode === 'desktop' ? base : `${base}?mode=${this.mode}`;
  }

  constructor(
    private readonly failed: () => void,
    private readonly mode: 'desktop' | 'files' | 'direct' | 'recording' = 'desktop',
    private readonly recordingAudio?: RecordingAudioOptions,
  ) {}

  get contents() {
    const win = this.window;
    if (!win || win.isDestroyed()) return null;
    try {
      const contents = win.webContents;
      return contents && !contents.isDestroyed() ? contents : null;
    } catch {
      return null;
    }
  }

  private sentByMainFrameOf(owner: Electron.WebContents | null, event: IpcMainInvokeEvent): boolean {
    return (
      owner !== null &&
      !owner.isDestroyed() &&
      event.sender === owner &&
      event.senderFrame === owner.mainFrame &&
      event.senderFrame?.parent === null &&
      event.senderFrame.url === this.url
    );
  }

  assertSender(event: IpcMainInvokeEvent): void {
    if (!this.sentByMainFrameOf(this.contents, event))
      throwIpcError('PERMISSION_DENIED', 'Invalid desktop capture process');
  }

  retiringSender(event: IpcMainInvokeEvent): boolean {
    return this.retiring.has(event.sender) && this.sentByMainFrameOf(event.sender, event);
  }

  registered(event: IpcMainInvokeEvent): void {
    this.assertSender(event);
    this.takePendingReady()?.resolve();
  }

  private takePendingReady() {
    const pending = this.ready;
    this.ready = null;
    if (pending) clearTimeout(pending.timer);
    return pending;
  }

  private allowsPermissionCheck(
    owner: Electron.WebContents | null,
    permission: string,
    requestingOrigin: string,
    details: Electron.PermissionCheckHandlerHandlerDetails,
  ): boolean {
    const origin = `${new URL(this.url).protocol}//${new URL(this.url).host}`;
    return (
      (this.mode === 'desktop' || this.mode === 'recording') &&
      owner === this.contents &&
      owner?.mainFrame.url === this.url &&
      (requestingOrigin === origin || requestingOrigin === `${origin}/`) &&
      permission === 'media' &&
      (this.mode !== 'recording' ||
        (details.isMainFrame &&
          (this.recordingAudio?.system === true ||
            (details.mediaType === 'audio' && this.recordingAudio?.microphone === true))))
    );
  }

  private allowsPermissionRequest(
    owner: Electron.WebContents,
    permission: string,
    details: Parameters<NonNullable<Parameters<Session['setPermissionRequestHandler']>[0]>>[3],
  ): boolean {
    return (
      (this.mode === 'desktop' || this.mode === 'recording') &&
      owner === this.contents &&
      owner?.mainFrame.url === this.url &&
      details.isMainFrame === true &&
      details.requestingUrl === this.url &&
      permission === 'media' &&
      'mediaTypes' in details &&
      (this.mode === 'recording'
        ? details.mediaTypes?.length === 0
          ? this.recordingAudio?.system === true
          : this.recordingAudio?.microphone === true &&
            details.mediaTypes?.length === 1 &&
            details.mediaTypes[0] === 'audio'
        : details.mediaTypes?.length === 0)
    );
  }

  private getSession(): Session {
    if (this.captureSession) {
      partitionWindows.get(this.captureSession)?.add(this);
      return this.captureSession;
    }
    const ses = session.fromPartition(
      this.mode === 'desktop' ? 'cindy-desktop-capture' : this.mode === 'files' ? 'cindy-file-peer' : this.mode === 'recording' ? 'cindy-recording-audio' : 'cindy-direct-peer',
      { cache: false },
    );
    let members = partitionWindows.get(ses);
    if (!members) {
      members = new Set<DesktopCaptureWindow>();
      const partitionMode = this.mode;
      installContentSecurityPolicy(ses, {
        isDev: Boolean(DESKTOP_CAPTURE_VITE_DEV_SERVER_URL),
        devServerOrigin: parseOrigin(DESKTOP_CAPTURE_VITE_DEV_SERVER_URL),
        desktopCapture: true,
      });
      ses.setPermissionCheckHandler((owner, permission, requestingOrigin, details) => {
        for (const member of members!) {
          if (member.allowsPermissionCheck(owner, permission, requestingOrigin, details))
            return true;
        }
        return false;
      });
      ses.setPermissionRequestHandler((owner, permission, callback, details) => {
        let allowed = false;
        for (const member of members!) {
          if (member.allowsPermissionRequest(owner, permission, details)) {
            allowed = true;
            break;
          }
        }
        callback(allowed);
      });
      ses.on('will-download', (event) => event.preventDefault());
      if (!DESKTOP_CAPTURE_VITE_DEV_SERVER_URL) {
        ses.protocol.handle('cindy-desktop-capture', async (request) => {
          const url = new URL(request.url);
          if (
            request.method !== 'GET' ||
            url.host !== 'capture' ||
            (url.search !== '' &&
              !(
                partitionMode !== 'desktop' &&
                url.search === `?mode=${partitionMode}` &&
                url.pathname === '/index.html'
              )) ||
            !/^\/(?:index\.html|assets\/[A-Za-z0-9_-]+\.js)$/.test(url.pathname)
          )
            return new Response(null, { status: 403 });
          try {
            const file = path.join(
              __dirname,
              '../renderer',
              DESKTOP_CAPTURE_VITE_NAME,
              url.pathname.slice(1),
            );
            const bytes = await readFile(file);
            return new Response(new Uint8Array(bytes), {
              headers: {
                'Content-Type': url.pathname.endsWith('.html') ? 'text/html' : 'text/javascript',
              },
            });
          } catch {
            return new Response(null, { status: 404 });
          }
        });
      }
      partitionWindows.set(ses, members);
    }
    members.add(this);
    this.captureSession = ses;
    return ses;
  }

  async start(): Promise<void> {
    this.dispose();
    const fileTransfer = this.mode === 'files';
    const startedAt = performance.now();
    if (fileTransfer) windowLog.info('file transfer window starting', { stage: 'create-window' });
    const win = new BrowserWindow({
      show: false,
      focusable: false,
      skipTaskbar: true,
      width: 1,
      height: 1,
      webPreferences: {
        session: this.getSession(),
        preload: path.join(__dirname, 'desktopCapturePreload.js'),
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
        webviewTag: false,
        backgroundThrottling: false,
        autoplayPolicy: 'no-user-gesture-required',
        spellcheck: false,
      },
    });
    this.window = win;
    traceCaptureWindow(win, this.mode);
    markCaptureWindowWebContents(win.webContents);
    if (this.mode === 'direct' || this.mode === 'files') {
      win.webContents.setWebRTCIPHandlingPolicy('default_public_and_private_interfaces');
    }
    const id = win.id;
    let stage: 'load-page' | 'register-renderer' = 'load-page';
    const progress = () => ({ id, stage, elapsedMs: Math.round(performance.now() - startedAt) });
    const failed = (reason: 'timeout' | 'load-error' | 'navigation' | 'redirect' | 'renderer-gone' | 'destroyed') => {
      if (this.window !== win) return;
      if (fileTransfer && this.ready) {
        windowLog.warn('file transfer window startup failed', { ...progress(), reason });
        if (reason === 'timeout') {
          this.takePendingReady()?.reject(new Error(`FILE_PEER_WINDOW_READY_TIMEOUT stage=${stage}`));
        }
      }
      this.dispose();
      this.failed();
    };
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-attach-webview', (event) => event.preventDefault());
    win.webContents.on('will-navigate', (event) => {
      event.preventDefault();
      failed('navigation');
    });
    win.webContents.on('will-redirect', (event) => {
      event.preventDefault();
      failed('redirect');
    });
    win.webContents.on('render-process-gone', () => failed('renderer-gone'));
    win.webContents.on('destroyed', () => failed('destroyed'));
    win.once('closed', () => failed('destroyed'));
    if (fileTransfer) {
      win.webContents.once('did-finish-load', () => {
        if (this.window !== win) return;
        windowLog.info('file transfer window page loaded', progress());
        stage = 'register-renderer';
      });
      win.webContents.once('preload-error', () => {
        if (this.window === win && this.ready) windowLog.warn('file transfer window preload failed', progress());
      });
    }
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => failed('timeout'), REMOTE_DESKTOP_OFFER_BUDGET.captureReadyMs);
      this.ready = {
        resolve: () => {
          if (fileTransfer) windowLog.info('file transfer window ready', { ...progress(), stage: 'register-renderer' });
          resolve();
        },
        reject,
        timer,
      };
      if (fileTransfer) windowLog.info('file transfer window loading', progress());
      void win.loadURL(this.url).catch(() => failed('load-error'));
    });
  }

  dispose(beforeDestroy?: (contents: Electron.WebContents, destroy: () => void) => void): void {
    const win = this.window;
    this.window = null;
    if (this.captureSession) partitionWindows.get(this.captureSession)?.delete(this);
    const pending = this.takePendingReady();
    pending?.reject(new Error('DESKTOP_VIDEO_STOPPED'));
    if (!win || win.isDestroyed()) return;
    const destroy = () => {
      try {
        if (!win.isDestroyed()) win.destroy();
      } catch {
      }
    };
    if (beforeDestroy && !pending && this.mode !== 'recording') {
      let contents: Electron.WebContents | null = null;
      try {
        contents = win.isDestroyed() ? null : win.webContents;
      } catch {
        contents = null;
      }
      if (contents && !contents.isDestroyed()) {
        const retired = contents;
        const forget = () => {
          this.retiring.delete(retired);
        };
        this.retiring.add(retired);
        retired.once('destroyed', forget);
        try {
          beforeDestroy(retired, () => {
            forget();
            destroy();
          });
        } catch (error) {
          forget();
          destroy();
          throw error;
        }
        return;
      }
    }
    destroy();
  }
}
