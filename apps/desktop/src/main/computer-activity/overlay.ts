import { BrowserWindow, screen, session, type Display } from 'electron';

import { t } from '../i18n.desktop';
import { createLogger } from '../logger';
import { escapeHtml } from '../remote-desktop/privacyScreenHtml';

const log = createLogger('computer-activity:overlay');

/** 淡出时长，必须与页面 CSS 的 transition 一致；隐藏窗口要等它跑完。 */
const FADE_MS = 180;

/** 光边与状态条的两种状态：正在操作，以及检测到用户自己动手后暂时让出。 */
export type ComputerActivityState = 'acting' | 'paused';

interface Entry {
  window: BrowserWindow;
  displayId: number;
  /** 页面加载完成前不能写入可见状态，否则会闪一帧空窗口。 */
  loaded: boolean;
}

/**
 * 单块显示器上的全屏光边页面。
 *
 * 页面只加载一次（两种状态的文案都在里面，切换只改 `data-state`），因此睡眠期间
 * 反复显隐不产生加载与闪烁。运行中配色取 DESIGN.md §15.14 的 Thinking Orange
 * (`--warning-accent` #EA6B17)：这是「正在运行」的语义色，不是品牌红。
 */
function computerActivityOverlayHtml(copy: { acting: string; paused: string }, pillTop: number): string {
  return `<!doctype html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<style>
:root{--edge:234,107,23;--surface:#ffffff;--border:#d7d7d4;--text-primary:#262626;--text-secondary:#737373;color-scheme:light dark}
@media (prefers-color-scheme:dark){:root{--surface:#2c2c2a;--border:#3c3c3a;--text-primary:#d4d4d4;--text-secondary:#a3a3a3}}
html,body{margin:0;height:100%;overflow:hidden;background:transparent}
body{opacity:0;transition:opacity ${FADE_MS}ms ease-out;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;user-select:none;cursor:default}
body[data-visible="true"]{opacity:1}
@media (prefers-reduced-motion:reduce){body{transition:none}}
/* 屏幕四周的渐隐光边：一圈细实线 + 向内延伸的柔和光晕，中点不遮挡桌面内容。 */
article{position:fixed;inset:0;pointer-events:none;
  box-shadow:inset 0 0 0 2px rgba(var(--edge),.55),inset 0 0 26px 4px rgba(var(--edge),.26);
  animation:breathe 2.4s ease-in-out infinite}
main{position:fixed;top:${pillTop}px;left:50%;transform:translateX(-50%);display:inline-flex;align-items:center;gap:10px;
  box-sizing:border-box;height:36px;padding:0 16px;border:1px solid var(--border);border-radius:9999px;
  background:var(--surface);color:var(--text-primary);font-size:14px;font-weight:500;white-space:nowrap;
  box-shadow:0 6px 20px rgba(0,0,0,.18)}
i{flex:none;width:8px;height:8px;border-radius:50%;background:rgb(var(--edge));animation:breathe 1.5s ease-in-out infinite}
span.paused{display:none;color:var(--text-secondary)}
body[data-state="paused"] span.paused{display:inline}
body[data-state="paused"] span.acting{display:none}
@keyframes breathe{0%,100%{opacity:.45}50%{opacity:1}}
@media (prefers-reduced-motion:reduce){article,i{animation:none}}
</style></head><body data-state="acting" data-visible="false">
<article></article>
<main><i></i><span class="acting">${escapeHtml(copy.acting)}</span><span class="paused">${escapeHtml(copy.paused)}</span></main>
</body></html>`;
}

/**
 * 「Cindy 正在操作这台电脑」的屏幕光边。
 *
 * 这是 Agent 真在动鼠标／键盘时才出现的浮层，不是常驻遮罩：动作开始显示，停手
 * `ACTIVITY_HOLD_MS` 后淡出隐藏，窗口留着下次复用。每块显示器一个，全屏覆盖、
 * 鼠标穿透、从不抢焦点，并且对截屏隐藏（`setContentProtection`），否则 Agent 自己
 * 的截图和录屏里会多出一圈光边和一条状态条。
 *
 * 与 electron-security-and-process-boundaries.md §3.1 的差异（透明、置顶、不可聚焦
 * 的一次性浮层不在强制复用范围内）：不预热、不加父子关系、不进任务栏；页面是
 * data URL 内联标记，不挂 preload，也就没有任何 IPC 能力；显示器增减时按显示器重建。
 */
export class ComputerActivityOverlay {
  private readonly entries = new Map<number, Entry>();
  private readonly hideTimers = new Set<ReturnType<typeof setTimeout>>();
  private state: ComputerActivityState = 'acting';
  private visible = false;
  private partitionConfigured = false;
  private disposed = false;

  /** 显示光边；每块屏一个窗口，首次按需创建。 */
  show(state: ComputerActivityState): void {
    if (this.disposed) return;
    this.state = state;
    this.visible = true;
    for (const timer of this.hideTimers) clearTimeout(timer);
    this.hideTimers.clear();
    let displays: Display[];
    try {
      displays = screen.getAllDisplays();
    } catch (error) {
      log.warn('screen unavailable for the computer activity overlay', { error });
      return;
    }
    for (const [displayId, entry] of [...this.entries]) {
      if (!displays.some((display) => display.id === displayId)) this.destroy(entry);
    }
    for (const display of displays) {
      const entry = this.ensure(display);
      if (entry) this.present(entry, display);
    }
  }

  /** 淡出后隐藏窗口；窗口与页面留着复用。 */
  hide(): void {
    if (this.disposed) return;
    this.visible = false;
    for (const entry of this.entries.values()) {
      if (entry.window.isDestroyed()) continue;
      this.write(entry, `document.body.dataset.visible='false'`);
      const timer = setTimeout(() => {
        this.hideTimers.delete(timer);
        if (this.visible || entry.window.isDestroyed()) return;
        entry.window.hide();
      }, FADE_MS);
      this.hideTimers.add(timer);
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.visible = false;
    for (const timer of this.hideTimers) clearTimeout(timer);
    this.hideTimers.clear();
    for (const entry of [...this.entries.values()]) this.destroy(entry);
  }

  private ensure(display: Display): Entry | null {
    const existing = this.entries.get(display.id);
    if (existing && !existing.window.isDestroyed()) return existing;
    if (existing) this.entries.delete(display.id);
    let window: BrowserWindow;
    try {
      window = new BrowserWindow({
        show: false,
        ...display.bounds,
        // 不激活当前 App 的面板：全屏 Space 里也能出现，且不会把 Cindy 拉到前台。
        ...(process.platform === 'darwin' ? { type: 'panel' as const } : {}),
        frame: false,
        transparent: true,
        backgroundColor: '#00000000',
        hasShadow: false,
        roundedCorners: false,
        focusable: false,
        resizable: false,
        minimizable: false,
        maximizable: false,
        fullscreenable: false,
        skipTaskbar: true,
        enableLargerThanScreen: true,
        autoHideMenuBar: true,
        webPreferences: this.webPreferences(),
      });
    } catch (error) {
      log.warn('computer activity overlay unavailable', { error });
      return null;
    }
    const entry: Entry = { window, displayId: display.id, loaded: false };
    this.entries.set(display.id, entry);
    window.setMenuBarVisibility(false);
    window.setAlwaysOnTop(true, 'screen-saver', 1);
    window.setVisibleOnAllWorkspaces(true, {
      visibleOnFullScreen: true,
      skipTransformProcessType: true,
    });
    // 鼠标事件全部穿透：光边绝不能挡住用户点桌面上的东西。
    window.setIgnoreMouseEvents(true);
    // 与 Cindy 自己的远程控制提示一致：不进截屏／录屏，Agent 的截图里没有这层光边。
    window.setContentProtection(true);
    window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    window.once('closed', () => {
      entry.loaded = false;
      if (this.entries.get(display.id) === entry) this.entries.delete(display.id);
    });
    window.webContents.once('did-finish-load', () => {
      if (window.isDestroyed() || this.disposed) return;
      entry.loaded = true;
      const current = screen.getAllDisplays().find((item) => item.id === entry.displayId);
      if (current) this.present(entry, current);
      else this.destroy(entry);
    });
    const copy = { acting: t('computerActivity.acting'), paused: t('computerActivity.paused') };
    // Keep the pill clear of the macOS menu bar / Windows app-bar strip that sits
    // inside this display's bounds: the window covers the whole display.
    const pillTop = Math.max(12, display.workArea.y - display.bounds.y + 12);
    void window
      .loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(computerActivityOverlayHtml(copy, pillTop))}`)
      .catch((error: unknown) => {
        log.warn('computer activity overlay load failed', { error });
        this.destroy(entry);
      });
    return entry;
  }

  private present(entry: Entry, display: Display): void {
    const { window } = entry;
    if (this.disposed || !this.visible || window.isDestroyed()) return;
    if (!entry.loaded) return;
    const bounds = window.getBounds();
    if (
      bounds.x !== display.bounds.x ||
      bounds.y !== display.bounds.y ||
      bounds.width !== display.bounds.width ||
      bounds.height !== display.bounds.height
    ) {
      window.setBounds(display.bounds, false);
    }
    this.write(
      entry,
      `document.body.dataset.state='${this.state}';document.body.dataset.visible='true'`,
    );
    if (!window.isVisible()) window.showInactive();
  }

  /** 页面脚本只改这两个 data 属性；任何失败都不许冒到工具调用路径上。 */
  private write(entry: Entry, script: string): void {
    if (this.disposed || !entry.loaded || entry.window.isDestroyed()) return;
    void entry.window.webContents
      .executeJavaScript(script)
      .catch((error: unknown) => log.debug('overlay state write skipped', { error }));
  }

  private destroy(entry: Entry): void {
    this.entries.delete(entry.displayId);
    if (!entry.window.isDestroyed()) entry.window.destroy();
  }

  /** 隔离分区：没有远程资源、没有权限、没有 preload，页面只是内联标记。 */
  private webPreferences(): Electron.WebPreferences {
    const partition = session.fromPartition('cindy-computer-activity', { cache: false });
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
    return {
      session: partition,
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
      devTools: false,
    };
  }
}
