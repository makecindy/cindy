import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { createStartupNoticeHost, startupNoticeDocument } from '../desktopStartupNotice.js';

class FakeWindow extends EventEmitter {
  destroyed = false;
  shown = false;
  url = '';
  openHandler: (() => { action: string }) | undefined;
  navigation = new EventEmitter();
  closeOnDestroy = true;
  webContents = {
    setWindowOpenHandler: (handler: () => { action: 'deny' }) => { this.openHandler = handler; },
    on: (event: 'will-navigate', listener: (event: { preventDefault(): void }) => void) => this.navigation.on(event, listener),
  };
  showInactive() { this.shown = true; }
  isDestroyed() { return this.destroyed; }
  async loadURL(url: string) { this.url = url; }
  destroy() {
    this.destroyed = true;
    if (this.closeOnDestroy) this.emit('closed');
  }
}

function electronFake(dark = false) {
  const app = new EventEmitter();
  const windows: FakeWindow[] = [];
  const options: Record<string, unknown>[] = [];
  return {
    app, windows, options,
    electron: {
      app: app as never,
      nativeTheme: { shouldUseDarkColors: dark },
      createWindow: (value: Record<string, unknown>) => { options.push(value); const window = new FakeWindow(); windows.push(window); return window; },
    },
  };
}

describe('createStartupNoticeHost', () => {
  it('opens a sandboxed, non-persistent window with the localized text and shows it when ready', () => {
    const fake = electronFake();
    const host = createStartupNoticeHost(fake.electron, () => 'Starting Cindy…');
    host.open();
    const window = fake.windows[0];
    expect(fake.options[0]).toMatchObject({
      show: false, frame: false, alwaysOnTop: false, skipTaskbar: true, focusable: false,
      webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, partition: 'cindy-startup-notice' },
    });
    expect(decodeURIComponent(window.url)).toContain('Starting Cindy…');
    expect(window.shown).toBe(false);
    window.emit('ready-to-show');
    expect(window.shown).toBe(true);
    expect(window.openHandler?.()).toEqual({ action: 'deny' });
    const navigation = { preventDefault: vi.fn() };
    window.navigation.emit('will-navigate', navigation);
    expect(navigation.preventDefault).toHaveBeenCalled();
  });

  it('keeps a window-all-closed listener installed while and after the notice closes, so Electron does not quit by default', async () => {
    const fake = electronFake();
    const host = createStartupNoticeHost(fake.electron, () => 'x');
    expect(fake.app.listenerCount('window-all-closed')).toBe(0);
    const first = host.open();
    const second = host.open();
    expect(fake.app.listenerCount('window-all-closed')).toBe(1);
    await first.close();
    await second.close();
    expect(fake.app.listenerCount('window-all-closed')).toBe(1);
    expect(fake.windows.every(window => window.destroyed)).toBe(true);
  });

  it('resolves close() after the window reports closed, immediately when already destroyed, and after a short wait when it never reports', async () => {
    vi.useFakeTimers();
    try {
      const fake = electronFake();
      const host = createStartupNoticeHost(fake.electron, () => 'x');
      const normal = host.open();
      await normal.close();
      expect(fake.windows[0].destroyed).toBe(true);
      await normal.close();

      const stuck = host.open();
      fake.windows[1].closeOnDestroy = false;
      let done = false;
      const closing = stuck.close().then(() => { done = true; });
      await vi.advanceTimersByTimeAsync(400);
      expect(done).toBe(false);
      await vi.advanceTimersByTimeAsync(200);
      await closing;
      expect(done).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('reports a close by the user but not a close requested by the owner', async () => {
    const fake = electronFake();
    const host = createStartupNoticeHost(fake.electron, () => 'x');
    const byUser = vi.fn();
    host.open(byUser);
    fake.windows[0].emit('closed');
    expect(byUser).toHaveBeenCalledTimes(1);
    const byOwner = vi.fn();
    const handle = host.open(byOwner);
    await handle.close();
    expect(byOwner).not.toHaveBeenCalled();
  });

  it('chooses the dark palette from the operating system theme', () => {
    const dark = electronFake(true);
    createStartupNoticeHost(dark.electron, () => 'x').open();
    expect(dark.options[0].backgroundColor).toBe('#1f1f1e');
    const light = electronFake(false);
    createStartupNoticeHost(light.electron, () => 'x').open();
    expect(light.options[0].backgroundColor).toBe('#f8f8f6');
  });
});

describe('startupNoticeDocument', () => {
  it('escapes the text, forbids scripts and remote content, and stops the animation for reduced motion', () => {
    const html = startupNoticeDocument('<img src=x onerror=alert(1)> & "q"', false);
    expect(html).not.toContain('<img');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt; &amp; &quot;q&quot;');
    expect(html).toContain("default-src 'none'");
    expect(html).not.toMatch(/<script|<link|https?:/);
    expect(html).toContain('prefers-reduced-motion:reduce');
  });

  it('uses design-token surface and text colors for each theme', () => {
    expect(startupNoticeDocument('x', false)).toContain('background:#f8f8f6;color:#262626');
    expect(startupNoticeDocument('x', true)).toContain('background:#1f1f1e;color:#d4d4d4');
  });
});
