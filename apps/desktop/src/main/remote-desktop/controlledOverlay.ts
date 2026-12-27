import { createHash } from 'node:crypto';
import {
  BrowserWindow,
  nativeTheme,
  screen,
  session,
  type Display,
  type Rectangle,
} from 'electron';
import { createLogger } from '../logger';
import { trackIsolatedRenderer } from '../isolatedRendererRegistry';
import { createSecureWebPreferences } from '../security/secureWebPreferences';
import { t } from '../i18n.desktop';
import { resolveAppThemeIsDark } from '../resolved-app-theme';
import { readWindowThemeSnapshot } from '../window-theme-mode-store';
import { escapeHtml } from './privacyScreenHtml';

const log = createLogger('remote-desktop:overlay');

const HEIGHT = 36;
const INITIAL_WIDTH = 220;
const TOP_MARGIN = 12;
const MAX_FAILURES = 3;
const DISCONNECT_URL = 'https://cindy-overlay.invalid/disconnect?peer=';
const MEASURE_SCRIPT = "Math.ceil(document.querySelector('main').getBoundingClientRect().width)";
const VIEWER_POINTER_REST_MS = 1000;
const CONFIRM_WIDTH = 400;
const CONFIRM_MEASURE_SCRIPT =
  "Math.ceil(document.querySelector('main').getBoundingClientRect().height)";
const CHOICE_URL = {
  disconnect: 'https://cindy-overlay.invalid/choose/disconnect',
  cancel: 'https://cindy-overlay.invalid/choose/cancel',
  toggleRevoke: 'https://cindy-overlay.invalid/choose/toggle-revoke',
} as const;
const CONFIRM_SCRIPT = `document.querySelector('input[name="revoke"]').addEventListener('click', (event) => {
  event.preventDefault();
  location.href = '${CHOICE_URL.toggleRevoke}';
});`;
const CONFIRM_SCRIPT_HASH = createHash('sha256').update(CONFIRM_SCRIPT).digest('base64');
type DisconnectChoice = 'disconnect' | 'revoke';

export interface ControlledOverlayTarget {
  displayId: string;
  controlling: boolean;
  peer: string;
  name?: string;
  noticeOnly?: boolean;
}

function overlayHtml(text: string, label: string, dark: boolean, peer: string): string {
  return `<!doctype html><html${dark ? ' class="dark"' : ''}><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<style>
:root{color-scheme:light;--surface:#ffffff;--border:#d7d7d4;--text-primary:#262626;--accent:#ea6b17;--chip:#e5e5e5}
:root.dark{color-scheme:dark;--surface:#2c2c2a;--border:#3c3c3a;--text-primary:#d4d4d4;--chip:#3c3c3a}
html,body{margin:0;height:100%;overflow:hidden;background:transparent}
body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;user-select:none;cursor:default;-webkit-app-region:drag}
main{display:inline-flex;align-items:center;gap:10px;box-sizing:border-box;height:${HEIGHT}px;padding:0 ${label ? 4 : 16}px 0 16px;border:1px solid var(--border);border-radius:9999px;background:var(--surface);color:var(--text-primary);font-size:14px;font-weight:500;white-space:nowrap}
i{flex:none;width:8px;height:8px;border-radius:50%;background:var(--accent);animation:breathe 1.5s ease-in-out infinite}
span{max-width:320px;overflow:hidden;text-overflow:ellipsis}
a{flex:none;-webkit-app-region:no-drag;display:inline-flex;align-items:center;height:28px;padding:0 12px;border-radius:9999px;background:var(--chip);color:var(--text-primary);font-size:13px;text-decoration:none;-webkit-user-drag:none}
a:hover{opacity:.8}
@keyframes breathe{0%,100%{opacity:.3}50%{opacity:1}}
@media(prefers-reduced-motion:reduce){i{animation:none}}
</style></head><body><main><i></i><span>${escapeHtml(text)}</span>${label ? `<a href="${escapeHtml(DISCONNECT_URL + encodeURIComponent(peer))}" draggable="false">${escapeHtml(label)}</a>` : ''}</main></body></html>`;
}

function confirmHtml(
  copy: {
    title: string;
    detail: string;
    revoke: string;
    revokeHint: string;
    cancel: string;
    disconnect: string;
  },
  dark: boolean,
): string {
  return `<!doctype html><html${dark ? ' class="dark"' : ''}><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'sha256-${CONFIRM_SCRIPT_HASH}'">
<style>
:root{color-scheme:light;--surface:#ffffff;--border:#d7d7d4;--text-primary:#262626;--text-secondary:#737373;--focus:#417cdd}
:root.dark{color-scheme:dark;--surface:#2c2c2a;--border:#3c3c3a;--text-primary:#d4d4d4;--text-secondary:#a3a3a3}
html,body{margin:0;overflow:hidden;background:transparent}
body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;user-select:none;cursor:default;-webkit-app-region:drag}
main{box-sizing:border-box;width:${CONFIRM_WIDTH}px;padding:16px;border:1px solid var(--border);border-radius:12px;background:var(--surface);color:var(--text-primary)}
h1{margin:0;font-size:16px;font-weight:500;line-height:1.5}
p{margin:8px 0 0;font-size:13px;line-height:1.5;color:var(--text-secondary)}
label{display:flex;align-items:flex-start;gap:8px;margin-top:16px;-webkit-app-region:no-drag}
input{flex:none;width:16px;height:16px;margin:2px 0 0;accent-color:var(--text-primary)}
b{display:block;font-size:13px;font-weight:500;line-height:1.5}
small{display:block;font-size:12px;line-height:1.5;color:var(--text-secondary)}
nav{display:flex;flex-wrap:wrap;justify-content:flex-end;gap:10px;margin-top:24px}
a,button{-webkit-app-region:no-drag;-webkit-user-drag:none;display:inline-flex;align-items:center;justify-content:center;box-sizing:border-box;min-width:96px;min-height:36px;margin:0;padding:6px 16px;border:0;border-radius:9999px;font:inherit;font-size:14px;font-weight:500;text-decoration:none;cursor:default;outline:none}
a:focus-visible,button:focus-visible,input:focus-visible{box-shadow:0 0 0 2px var(--focus)}
a:hover,button:hover{opacity:.85}
.cancel{border:1px solid var(--border);color:var(--text-primary)}
.primary{background:var(--text-primary);color:var(--surface)}
form:has(input:checked) .primary{background:#ef4444;color:#ffffff}
</style></head><body><main><h1>${escapeHtml(copy.title)}</h1><p>${escapeHtml(copy.detail)}</p>
<form action="${CHOICE_URL.disconnect}" method="get"><label><input type="checkbox" name="revoke" value="1"><span><b>${escapeHtml(copy.revoke)}</b><small>${escapeHtml(copy.revokeHint)}</small></span></label>
<nav><a class="cancel" href="${CHOICE_URL.cancel}" draggable="false">${escapeHtml(copy.cancel)}</a><button class="primary" type="submit">${escapeHtml(copy.disconnect)}</button></nav></form></main><script>${CONFIRM_SCRIPT}</script></body></html>`;
}

function linkedPeer(url: string): string | null {
  if (!url.startsWith(DISCONNECT_URL)) return null;
  try {
    return decodeURIComponent(url.slice(DISCONNECT_URL.length)) || null;
  } catch {
    return null;
  }
}

function overlayIsDark(): boolean {
  const theme = readWindowThemeSnapshot();
  return resolveAppThemeIsDark(nativeTheme.shouldUseDarkColors, theme.mode, theme.resolvedIsDark);
}

function clamp(bounds: Rectangle, area: Rectangle): Rectangle {
  const x = Math.min(Math.max(bounds.x, area.x), area.x + area.width - bounds.width);
  const y = Math.min(Math.max(bounds.y, area.y), area.y + area.height - bounds.height);
  return { ...bounds, x: Math.round(x), y: Math.round(y) };
}

export class ControlledOverlay {
  private window: BrowserWindow | null = null;
  private target: ControlledOverlayTarget | null = null;
  private shown = false;
  private failures = 0;
  private loadedKey = '';
  private loadingKey = '';
  private loadSeq = 0;
  private placedDisplay: string | null = null;
  private generation = 0;
  private partitionConfigured = false;
  private confirmWindow: BrowserWindow | null = null;
  private overlayId: number | null = null;
  private confirmId: number | null = null;
  private passThrough = false;
  private restTimer: ReturnType<typeof setTimeout> | null = null;
  private injecting = 0;
  private injectingOver = 0;
  private geometryChangedDuringInjection = false;
  private viewerOverAt = 0;
  private injectEpoch = 0;
  private position: { x: number; y: number } | null = null;

  constructor(
    private readonly excluded: (ids: number[]) => void,
    private readonly revoke: (peer: string) => Promise<void>,
    private readonly disconnect: (peer: string) => void,
  ) {}

  get visible(): boolean {
    return this.shown && this.window !== null && !this.window.isDestroyed();
  }

  update(target: ControlledOverlayTarget | null): void {
    if (!target) {
      this.failures = 0;
      this.stop();
      return;
    }
    if (this.target && Boolean(this.target.noticeOnly) !== Boolean(target.noticeOnly)) {
      this.failures = 0;
      this.stop();
    }
    this.target = target;
    const window = this.window;
    if (!window) {
      if (this.failures < MAX_FAILURES) void this.create(this.generation + 1);
      return;
    }
    if (this.shown) {
      const generation = this.generation;
      void this.render(window, generation).catch((error) => this.fail(window, generation, error));
    }
  }

  viewerPointer(points: { x: number; y: number }[]): () => void {
    const windows = this.localOnlyWindows();
    if (!this.target || this.target.noticeOnly) return () => {};
    const over = points.some((point) =>
      windows.some((window) => {
        const { x, y, width, height } = window.getBounds();
        return point.x >= x && point.x < x + width && point.y >= y && point.y < y + height;
      }),
    );
    if (this.restTimer) clearTimeout(this.restTimer);
    this.restTimer = null;
    this.setPassThrough(over || this.geometryChangedDuringInjection);
    this.injecting++;
    if (over) {
      this.injectingOver++;
      this.viewerOverAt = Date.now();
    }
    const epoch = this.injectEpoch;
    let finished = false;
    return () => {
      if (finished || epoch !== this.injectEpoch) return;
      finished = true;
      if (over) {
        this.injectingOver--;
        this.viewerOverAt = Date.now();
      }
      if (this.geometryChangedDuringInjection) this.viewerOverAt = Date.now();
      if (--this.injecting > 0) return;
      this.geometryChangedDuringInjection = false;
      if (!this.passThrough) return;
      this.restTimer = setTimeout(() => this.setPassThrough(false), VIEWER_POINTER_REST_MS);
    };
  }

  private localOnlyWindows(): BrowserWindow[] {
    const confirmation = this.confirmWindow;
    return [
      this.shown ? this.window : null,
      confirmation?.isVisible() ? confirmation : null,
    ].filter((window): window is BrowserWindow => window !== null && !window.isDestroyed());
  }

  private viewerMayHaveClicked(): boolean {
    if (
      this.injectingOver === 0 &&
      !this.geometryChangedDuringInjection &&
      Date.now() - this.viewerOverAt >= VIEWER_POINTER_REST_MS
    )
      return false;
    log.debug('ignored a click on the overlay while the viewer pointer was over it');
    return true;
  }

  private protectChangedWindow(window: BrowserWindow): void {
    if (this.injecting > 0) {
      this.geometryChangedDuringInjection = true;
      this.viewerOverAt = Date.now();
      this.setPassThrough(true);
    }
    window.setIgnoreMouseEvents(this.passThrough || this.target?.noticeOnly === true);
  }

  private setPassThrough(on: boolean): void {
    if (this.passThrough === on) return;
    this.passThrough = on;
    for (const window of this.localOnlyWindows()) window.setIgnoreMouseEvents(on);
  }

  private publishExcluded(): void {
    this.excluded([this.overlayId, this.confirmId].filter((id): id is number => id !== null));
  }

  stop(): void {
    this.generation++;
    this.target = null;
    if (this.restTimer) clearTimeout(this.restTimer);
    this.restTimer = null;
    this.passThrough = false;
    this.injecting = 0;
    this.injectingOver = 0;
    this.geometryChangedDuringInjection = false;
    this.viewerOverAt = 0;
    this.injectEpoch++;
    const confirmation = this.confirmWindow;
    if (confirmation && !confirmation.isDestroyed()) confirmation.destroy();
    const window = this.window;
    if (!window) return;
    this.window = null;
    this.shown = false;
    this.loadedKey = '';
    this.loadingKey = '';
    this.placedDisplay = null;
    if (!window.isDestroyed()) window.destroy();
    this.overlayId = null;
    this.publishExcluded();
  }

  private fail(window: BrowserWindow, generation: number, error: unknown): void {
    if (generation !== this.generation || this.window !== window) return;
    log.warn('overlay unavailable', error);
    this.failures++;
    this.stop();
  }

  private display(): Display {
    return (
      screen.getAllDisplays().find((display) => String(display.id) === this.target?.displayId) ??
      screen.getPrimaryDisplay()
    );
  }

  private layout(window: BrowserWindow, width = window.getBounds().width): void {
    const display = this.display();
    const current = window.getBounds();
    let origin = { x: current.x, y: current.y };
    if (this.placedDisplay !== String(display.id)) {
      const remembered = this.position;
      const { bounds, workArea } = display;
      origin =
        remembered &&
        remembered.x >= bounds.x &&
        remembered.y >= bounds.y &&
        remembered.x < bounds.x + bounds.width &&
        remembered.y < bounds.y + bounds.height
          ? remembered
          : {
              x: workArea.x + Math.round((workArea.width - width) / 2),
              y: workArea.y + TOP_MARGIN,
            };
      this.placedDisplay = String(display.id);
    }
    const next = clamp({ ...origin, width, height: HEIGHT }, display.bounds);
    if (
      next.x !== current.x ||
      next.y !== current.y ||
      next.width !== current.width ||
      next.height !== current.height
    ) {
      window.setBounds(next, false);
      this.protectChangedWindow(window);
    }
  }

  private async render(window: BrowserWindow, generation: number): Promise<void> {
    const target = this.target;
    if (!target || generation !== this.generation || this.window !== window) return;
    const text = target.name
      ? t(
          target.controlling ? 'remoteDesktop.controlledByDevice' : 'remoteDesktop.viewedByDevice',
        ).replaceAll('{{name}}', target.name)
      : t(target.controlling ? 'remoteDesktop.beingControlled' : 'remoteDesktop.beingViewed');
    const label = target.noticeOnly ? '' : t('remoteDesktop.disconnect');
    const dark = overlayIsDark();
    const key = JSON.stringify([text, label, dark, target.peer]);
    if (key === this.loadedKey) {
      if (this.placedDisplay !== String(this.display().id)) this.layout(window);
      return;
    }
    if (key === this.loadingKey) return;
    const seq = ++this.loadSeq;
    this.loadingKey = key;
    const current = () =>
      seq === this.loadSeq && generation === this.generation && !window.isDestroyed();
    let width: unknown;
    try {
      await window.loadURL(
        `data:text/html;charset=utf-8,${encodeURIComponent(overlayHtml(text, label, dark, target.peer))}`,
      );
      if (!current()) return;
      width = await window.webContents.executeJavaScript(MEASURE_SCRIPT);
    } catch (error) {
      if (!current()) return;
      throw error;
    }
    if (!current()) return;
    if (typeof width !== 'number' || !Number.isFinite(width) || width <= 0)
      throw new Error('overlay label unavailable');
    this.loadingKey = '';
    this.loadedKey = key;
    this.layout(window, width);
  }

  private async confirmDisconnect(peer: string): Promise<void> {
    const open = this.confirmWindow;
    if (open && !open.isDestroyed()) {
      open.moveTop();
      return;
    }
    try {
      const choice = await this.askDisconnect();
      if (!choice) return;
      this.disconnect(peer);
      if (choice === 'revoke') await this.revoke(peer);
    } catch (error) {
      log.warn('overlay disconnect failed', error);
    }
  }

  private askDisconnect(): Promise<DisconnectChoice | null> {
    return new Promise((resolve) => {
      let window: BrowserWindow;
      try {
        window = new BrowserWindow({
          width: CONFIRM_WIDTH,
          height: 160,
          show: false,
          ...(process.platform === 'darwin' ? { type: 'panel' } : {}),
          frame: false,
          transparent: true,
          backgroundColor: '#00000000',
          acceptFirstMouse: true,
          focusable: false,
          resizable: false,
          minimizable: false,
          maximizable: false,
          fullscreenable: false,
          skipTaskbar: true,
          webPreferences: createSecureWebPreferences({
            session: this.overlaySession(),
            devTools: false,
          }),
        });
      } catch (error) {
        log.warn('disconnect choice unavailable', error);
        resolve(null);
        return;
      }
      this.confirmWindow = window;
      trackIsolatedRenderer(window.webContents, 'Remote desktop disconnect confirm');
      let settled = false;
      let revokeSelected = false;
      const finish = (choice: DisconnectChoice | null) => {
        if (settled) return;
        settled = true;
        if (this.confirmWindow === window) {
          this.confirmWindow = null;
          if (this.confirmId !== null) {
            this.confirmId = null;
            this.publishExcluded();
          }
        }
        if (!window.isDestroyed()) window.destroy();
        resolve(choice);
      };
      window.on('closed', () => finish(null));
      window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
      window.webContents.on('will-navigate', (event) => {
        event.preventDefault();
        if (settled) return;
        if (event.url === CHOICE_URL.cancel) return finish(null);
        const [base] = event.url.split('?', 2);
        if (base !== CHOICE_URL.disconnect && event.url !== CHOICE_URL.toggleRevoke) return;
        if (this.viewerMayHaveClicked()) return;
        if (event.url === CHOICE_URL.toggleRevoke) {
          revokeSelected = !revokeSelected;
          void window.webContents
            .executeJavaScript(
              `document.querySelector('input[name="revoke"]').checked = ${revokeSelected}`,
            )
            .catch(() => finish(null));
          return;
        }
        finish(revokeSelected ? 'revoke' : 'disconnect');
      });
      window.webContents.on('render-process-gone', () => finish(null));
      void (async () => {
        const copy = {
          title: t('privacyExit.title'),
          detail: t('remoteDesktop.disconnectChoiceDetail'),
          revoke: t('remoteDesktop.disconnectRevoke'),
          revokeHint: t('remoteDesktop.disconnectRevokeHint'),
          cancel: t('privacyExit.cancel'),
          disconnect: t('remoteDesktop.disconnect'),
        };
        window.setMenuBarVisibility(false);
        window.setContentProtection(true);
        window.setVisibleOnAllWorkspaces(true, {
          visibleOnFullScreen: true,
          skipTransformProcessType: true,
        });
        window.setAlwaysOnTop(true, 'screen-saver', 1);
        await window.loadURL(
          `data:text/html;charset=utf-8,${encodeURIComponent(confirmHtml(copy, overlayIsDark()))}`,
        );
        if (settled) return;
        const height: unknown = await window.webContents.executeJavaScript(CONFIRM_MEASURE_SCRIPT);
        if (settled) return;
        if (typeof height !== 'number' || !Number.isFinite(height) || height <= 0)
          throw new Error('disconnect choice unavailable');
        const { workArea } = this.display();
        window.setBounds(
          clamp(
            {
              x: workArea.x + Math.round((workArea.width - CONFIRM_WIDTH) / 2),
              y: workArea.y + Math.round((workArea.height - height) / 2),
              width: CONFIRM_WIDTH,
              height,
            },
            workArea,
          ),
          false,
        );
        const id = Number(window.getMediaSourceId().split(':')[1]);
        if (!Number.isSafeInteger(id) || id <= 0) throw new Error('disconnect choice unavailable');
        this.confirmId = id;
        this.publishExcluded();
        this.protectChangedWindow(window);
        window.showInactive();
      })().catch((error) => {
        log.warn('disconnect choice unavailable', error);
        finish(null);
      });
    });
  }

  private overlaySession(): Electron.Session {
    const partition = session.fromPartition('cindy-desktop-overlay', { cache: false });
    if (!this.partitionConfigured) {
      partition.setPermissionCheckHandler(() => false);
      partition.setPermissionRequestHandler((_webContents, _permission, callback) =>
        callback(false),
      );
      partition.webRequest.onBeforeRequest((details, callback) =>
        callback({ cancel: !details.url.startsWith('data:') }),
      );
      this.partitionConfigured = true;
    }
    return partition;
  }

  private async create(generation: number): Promise<void> {
    this.generation = generation;
    let window: BrowserWindow;
    try {
      window = new BrowserWindow({
        width: INITIAL_WIDTH,
        height: HEIGHT,
        show: false,
        ...(process.platform === 'darwin' ? { type: 'panel' } : {}),
        frame: false,
        transparent: true,
        backgroundColor: '#00000000',
        hasShadow: false,
        roundedCorners: false,
        acceptFirstMouse: true,
        focusable: false,
        resizable: false,
        minimizable: false,
        maximizable: false,
        fullscreenable: false,
        skipTaskbar: true,
        webPreferences: createSecureWebPreferences({
          session: this.overlaySession(),
          devTools: false,
        }),
      });
    } catch (error) {
      log.warn('overlay unavailable', error);
      this.failures++;
      return;
    }
    this.window = window;
    trackIsolatedRenderer(window.webContents, 'Remote desktop controlled overlay');
    this.passThrough = false;
    const relayout = () => {
      if (this.window === window && this.shown && !window.isDestroyed()) this.layout(window);
    };
    screen.on('display-metrics-changed', relayout);
    window.on('moved', () => {
      if (this.window !== window || window.isDestroyed()) return;
      this.layout(window);
      const { x, y } = window.getBounds();
      this.position = { x, y };
    });
    window.on('closed', () => {
      screen.removeListener('display-metrics-changed', relayout);
      if (this.window !== window) return;
      this.window = null;
      this.shown = false;
      this.loadedKey = '';
      this.loadingKey = '';
      this.placedDisplay = null;
      this.overlayId = null;
      this.publishExcluded();
    });
    window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    window.webContents.on('will-navigate', (event) => {
      event.preventDefault();
      const peer = linkedPeer(event.url);
      if (peer && this.window === window && !this.target?.noticeOnly && !this.viewerMayHaveClicked())
        void this.confirmDisconnect(peer);
    });
    window.webContents.on('render-process-gone', () =>
      this.fail(window, generation, new Error('overlay renderer gone')),
    );
    try {
      window.setMenuBarVisibility(false);
      window.setContentProtection(true);
      window.setVisibleOnAllWorkspaces(true, {
        visibleOnFullScreen: true,
        skipTransformProcessType: true,
      });
      window.setAlwaysOnTop(true, 'screen-saver');
      await this.render(window, generation);
      await this.render(window, generation);
      if (generation !== this.generation || window.isDestroyed() || !this.loadedKey) return;
      const id = Number(window.getMediaSourceId().split(':')[1]);
      if (!Number.isSafeInteger(id) || id <= 0) throw new Error('overlay window id unavailable');
      this.overlayId = id;
      this.publishExcluded();
      this.protectChangedWindow(window);
      window.showInactive();
      this.shown = true;
    } catch (error) {
      this.fail(window, generation, error);
    }
  }
}
