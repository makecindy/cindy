// @vitest-environment jsdom
import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';
import { beforeEach, expect, it, vi, type Mock } from 'vitest';
import type { WebContents } from 'electron';
import { getTrackedIsolatedRendererDescription } from '../../isolatedRendererRegistry';

interface Bounds {
  x: number;
  y: number;
  width: number;
  height: number;
}
type Options = Record<string, unknown> & { width: number; height: number };
interface FakeWindow extends EventEmitter {
  destroyed: boolean;
  options: Options;
  html: string;
  loadURL: Mock;
  webContents: EventEmitter & { executeJavaScript: Mock };
  setContentProtection: Mock;
  setAlwaysOnTop: Mock;
  setIgnoreMouseEvents: Mock;
  focus: Mock;
  moveTop: Mock;
  getBounds(): Bounds;
  setBounds(bounds: Bounds): void;
  isVisible(): boolean;
}

const state = vi.hoisted(() => ({
  windows: [] as FakeWindow[],
  displays: [] as Array<{ id: number; bounds: Bounds; workArea: Bounds }>,
  events: [] as string[],
  load: null as null | ((window: FakeWindow) => Promise<void> | void),
  confirm: vi.fn(),
  themeMode: 'system' as 'system' | 'light' | 'dark',
}));
vi.mock('../../i18n.desktop', () => ({
  t: (key: string) => (key.endsWith('ByDevice') ? `${key}:{{name}}` : key),
}));
vi.mock('../../window-theme-mode-store', () => ({
  readWindowThemeSnapshot: () => ({ mode: state.themeMode }),
}));
vi.mock('../../logger', () => ({ createLogger: () => ({ debug: vi.fn(), warn: vi.fn() }) }));
vi.mock('../privacyScreenHtml', () => ({
  escapeHtml: (value: string) =>
    value.replace(
      /[&<>"']/g,
      (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!,
    ),
}));
vi.mock('electron', () => ({
  app: { focus: vi.fn() },
  dialog: { showMessageBox: state.confirm },
  nativeTheme: { shouldUseDarkColors: false },
  BrowserWindow: class extends EventEmitter {
    id = state.windows.length + 1;
    destroyed = false;
    visible = false;
    html = '';
    options: Options;
    bounds: Bounds;
    webContents = Object.assign(new EventEmitter(), {
      setWindowOpenHandler: vi.fn(),
      executeJavaScript: vi.fn(async () =>
        this.html.includes('disconnectChoiceDetail')
          ? 150
          : this.html.includes('ByDevice')
            ? 240
            : this.html.includes('beingControlled')
              ? 180
              : 160,
      ),
    });
    constructor(options: Options) {
      super();
      this.options = options;
      this.bounds = { x: 0, y: 0, width: options.width, height: options.height };
      state.windows.push(this as unknown as FakeWindow);
    }
    setMenuBarVisibility() {}
    loadURL = vi.fn(async (url: string) => {
      await state.load?.(this as unknown as FakeWindow);
      this.html = decodeURIComponent(url.slice(url.indexOf(',') + 1));
    });
    setContentProtection = vi.fn();
    setVisibleOnAllWorkspaces = vi.fn();
    setAlwaysOnTop = vi.fn();
    setIgnoreMouseEvents = vi.fn();
    getMediaSourceId() {
      return `window:${100 + this.id}:0`;
    }
    getBounds() {
      return this.bounds;
    }
    setBounds(bounds: Bounds) {
      this.bounds = bounds;
    }
    showInactive() {
      state.events.push(`show:${100 + this.id}`);
      this.visible = true;
    }
    show() {
      this.visible = true;
    }
    focus = vi.fn();
    moveTop = vi.fn();
    isVisible() {
      return this.visible;
    }
    isDestroyed() {
      return this.destroyed;
    }
    destroy() {
      this.destroyed = true;
      this.emit('closed');
    }
  },
  screen: Object.assign(new EventEmitter(), {
    getAllDisplays: () => state.displays,
    getPrimaryDisplay: () => state.displays[0],
  }),
  session: {
    fromPartition: () => ({
      setPermissionCheckHandler() {},
      setPermissionRequestHandler() {},
      webRequest: { onBeforeRequest() {} },
    }),
  },
}));

import { screen } from 'electron';
import { ControlledOverlay } from '../controlledOverlay';

const primary = {
  id: 1,
  bounds: { x: 0, y: 0, width: 1440, height: 900 },
  workArea: { x: 0, y: 25, width: 1440, height: 875 },
};
const secondary = {
  id: 2,
  bounds: { x: 1440, y: 0, width: 1920, height: 1080 },
  workArea: { x: 1440, y: 0, width: 1920, height: 1040 },
};
const phone = { displayId: '1', controlling: true, peer: 'phone', name: 'iPhone' };
const laptop = { displayId: '1', controlling: true, peer: 'laptop', name: 'MacBook' };
const settle = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};
function fixture() {
  const excluded = vi.fn((ids: number[]) => state.events.push(`exclude:${ids.join(',')}`));
  const revoke = vi.fn<(peer: string) => Promise<void>>(async () => {});
  const disconnect = vi.fn<(peer: string) => void>();
  return {
    overlay: new ControlledOverlay(excluded, revoke, disconnect),
    excluded,
    revoke,
    disconnect,
  };
}
const navigate = (window: FakeWindow, url: string) => {
  const event = { url, preventDefault: vi.fn() };
  window.webContents.emit('will-navigate', event);
  return event;
};
const answer = (window: FakeWindow, choice: 'disconnect' | 'revoke' | 'cancel') => {
  if (choice === 'revoke') navigate(window, 'https://cindy-overlay.invalid/choose/toggle-revoke');
  return navigate(
    window,
    choice === 'cancel'
      ? 'https://cindy-overlay.invalid/choose/cancel'
      : `https://cindy-overlay.invalid/choose/disconnect?${choice === 'revoke' ? 'revoke=1' : ''}`,
  );
};
const clickDisconnect = (window: FakeWindow) => {
  const href = /<a href="([^"]+)"/.exec(window.html)?.[1].replaceAll('&amp;', '&');
  return navigate(window, href!);
};

beforeEach(() => {
  screen.removeAllListeners();
  state.windows.length = 0;
  state.events.length = 0;
  state.displays = [primary, secondary];
  state.load = null;
  state.confirm.mockReset();
  state.themeMode = 'system';
});

it('filters the overlay from capture before its first visible frame', async () => {
  const { overlay } = fixture();
  overlay.update({ displayId: '1', controlling: false, peer: 'phone' });
  await settle();
  const [window] = state.windows;
  expect(window.options).toMatchObject({
    show: false,
    frame: false,
    transparent: true,
    focusable: false,
    skipTaskbar: true,
    webPreferences: expect.objectContaining({ sandbox: true, contextIsolation: true }),
  });
  expect(window.options.closable).toBeUndefined();
  expect(window.setContentProtection).toHaveBeenCalledWith(true);
  expect(window.setAlwaysOnTop).toHaveBeenCalledWith(true, 'screen-saver');
  expect(state.events).toEqual(['exclude:101', 'show:101']);
  expect(window.html).toContain('remoteDesktop.beingViewed');
  expect(window.getBounds()).toEqual({ x: 640, y: 37, width: 160, height: 36 });
});

it('shows a daemon-controlled desktop without exposing local actions to injected clicks (#15119)', async () => {
  const { overlay, disconnect, revoke } = fixture();
  overlay.update({ displayId: '1', controlling: true, peer: 'phone', noticeOnly: true });
  await settle();
  const [notice] = state.windows;
  expect(notice.html).toContain('remoteDesktop.beingControlled');
  expect(notice.html).not.toContain('<a href');
  expect(notice.setIgnoreMouseEvents).toHaveBeenLastCalledWith(true);
  navigate(notice, 'https://cindy-overlay.invalid/disconnect?peer=phone');
  expect(state.windows).toHaveLength(1);
  expect(disconnect).not.toHaveBeenCalled();
  expect(revoke).not.toHaveBeenCalled();

  overlay.update({ displayId: '1', controlling: false, peer: 'phone' });
  await settle();
  expect(notice.destroyed).toBe(true);
  expect(state.windows.at(-1)?.html).toContain('remoteDesktop.disconnect');
});

it('reloads the label in place when control is granted', async () => {
  const { overlay, excluded } = fixture();
  overlay.update({ displayId: '1', controlling: false, peer: 'phone' });
  await settle();
  overlay.update({ displayId: '1', controlling: true, peer: 'phone' });
  await settle();
  expect(state.windows).toHaveLength(1);
  expect(state.windows[0].html).toContain('remoteDesktop.beingControlled');
  expect(state.windows[0].getBounds()).toMatchObject({ x: 640, width: 180 });
  expect(excluded).toHaveBeenCalledTimes(1);
});

it('keeps a dragged overlay on the shared display and remembers it for the run', async () => {
  const { overlay } = fixture();
  const target = { displayId: '1', controlling: true, peer: 'phone' };
  overlay.update(target);
  await settle();
  const window = state.windows[0];
  window.setBounds({ x: 1400, y: 500, width: 180, height: 36 });
  window.emit('moved');
  expect(window.getBounds()).toEqual({ x: 1260, y: 500, width: 180, height: 36 });
  overlay.update(null);
  overlay.update(target);
  await settle();
  expect(state.windows[1].getBounds()).toEqual({ x: 1260, y: 500, width: 180, height: 36 });
  overlay.update({ ...target, displayId: '2' });
  await settle();
  expect(state.windows[1].getBounds()).toEqual({ x: 2310, y: 12, width: 180, height: 36 });
});

it('removes the window and its capture filter when the lease or privacy ends it', async () => {
  const { overlay, excluded } = fixture();
  overlay.update(phone);
  await settle();
  expect(overlay.visible).toBe(true);
  overlay.update(null);
  expect(overlay.visible).toBe(false);
  expect(state.windows[0].destroyed).toBe(true);
  expect(excluded).toHaveBeenLastCalledWith([]);
  expect(screen.listenerCount('display-metrics-changed')).toBe(0);
  overlay.update(null);
  expect(excluded).toHaveBeenCalledTimes(2);
});

it('never shows or filters a window whose lease ended while it loaded', async () => {
  let finish!: () => void;
  state.load = () => new Promise<void>((resolve) => (finish = resolve));
  const { overlay, excluded } = fixture();
  overlay.update(phone);
  overlay.update(null);
  finish();
  await settle();
  expect(state.windows[0].destroyed).toBe(true);
  expect(state.windows[0].isVisible()).toBe(false);
  expect(excluded).not.toHaveBeenCalledWith([101]);
});

it('drops the filter if the renderer dies and recreates on the next sync', async () => {
  const { overlay, excluded } = fixture();
  overlay.update(phone);
  await settle();
  expect(
    getTrackedIsolatedRendererDescription(state.windows[0].webContents as unknown as WebContents),
  ).toBe('Remote desktop controlled overlay');
  state.windows[0].webContents.emit('render-process-gone');
  expect(excluded).toHaveBeenLastCalledWith([]);
  overlay.update(phone);
  await settle();
  expect(state.events.at(-1)).toBe('show:102');
});

it('renders the viewing device name as escaped markup and skips unchanged targets', async () => {
  const { overlay, revoke } = fixture();
  const target = { displayId: '1', controlling: true, peer: 'p&1', name: 'x</span><b>y' };
  overlay.update(target);
  await settle();
  const window = state.windows[0];
  expect(window.html).toContain('remoteDesktop.controlledByDevice:x&lt;/span&gt;&lt;b&gt;y');
  expect(window.html).not.toContain('<b>');
  expect(window.html).toContain('remoteDesktop.disconnect');
  expect(window.getBounds()).toMatchObject({ x: 600, width: 240 });
  expect(new Set(window.webContents.executeJavaScript.mock.calls.map(([code]) => code)).size).toBe(
    1,
  );
  overlay.update({ ...target });
  await settle();
  expect(window.loadURL).toHaveBeenCalledTimes(1);
  clickDisconnect(window);
  await settle();
  expect(
    getTrackedIsolatedRendererDescription(state.windows[1].webContents as unknown as WebContents),
  ).toBe('Remote desktop disconnect confirm');
  answer(state.windows[1], 'revoke');
  await settle();
  expect(revoke).toHaveBeenCalledExactlyOnceWith('p&1');
});

it('disconnects the device named on the clicked page, revoking it only when ticked', async () => {
  const { overlay, revoke, disconnect } = fixture();
  overlay.update(phone);
  await settle();
  const window = state.windows[0];
  expect(clickDisconnect(window).preventDefault).toHaveBeenCalled();
  await settle();
  answer(state.windows[1], 'cancel');
  await settle();
  expect(state.windows[1].destroyed).toBe(true);
  expect(disconnect).not.toHaveBeenCalled();
  expect(revoke).not.toHaveBeenCalled();

  let finishLoad!: () => void;
  state.load = (loading) =>
    loading === window ? new Promise<void>((resolve) => (finishLoad = resolve)) : undefined;
  overlay.update(laptop);
  overlay.update(laptop);
  await settle();
  expect(window.loadURL).toHaveBeenCalledTimes(2);
  clickDisconnect(window);
  await settle();
  clickDisconnect(window);
  await settle();
  expect(state.windows).toHaveLength(3);
  expect(state.windows[2].moveTop).toHaveBeenCalledOnce();
  answer(state.windows[2], 'revoke');
  await settle();
  expect(disconnect).toHaveBeenCalledExactlyOnceWith('phone');
  expect(revoke).toHaveBeenCalledExactlyOnceWith('phone');

  finishLoad();
  await settle();
  clickDisconnect(window);
  await settle();
  answer(state.windows[3], 'disconnect');
  await settle();
  expect(disconnect).toHaveBeenLastCalledWith('laptop');
  expect(revoke).toHaveBeenCalledTimes(1);
});

it('asks only the local user: hidden from capture, passed through, never focused', async () => {
  vi.useFakeTimers();
  try {
    const { overlay, revoke, excluded } = fixture();
    overlay.update(phone);
    await settle();
    clickDisconnect(state.windows[0]);
    await settle();
    const confirmation = state.windows[1];
    expect(state.confirm).not.toHaveBeenCalled();
    expect(confirmation.setContentProtection).toHaveBeenCalledWith(true);
    expect(state.events.slice(-2)).toEqual(['exclude:101,102', 'show:102']);
    expect(confirmation.options).toMatchObject({ focusable: false, acceptFirstMouse: true });
    expect(confirmation.focus).not.toHaveBeenCalled();
    expect(confirmation.setAlwaysOnTop).toHaveBeenCalledWith(true, 'screen-saver', 1);
    expect(confirmation.html).toContain('<input type="checkbox" name="revoke" value="1">');
    expect(confirmation.getBounds()).toEqual({ x: 520, y: 388, width: 400, height: 150 });

    const done = overlay.viewerPointer([{ x: 700, y: 450 }]);
    done();
    expect(confirmation.setIgnoreMouseEvents).toHaveBeenLastCalledWith(true);
    expect(state.windows[0].setIgnoreMouseEvents).toHaveBeenLastCalledWith(true);
    vi.advanceTimersByTime(1000);
    expect(confirmation.setIgnoreMouseEvents).toHaveBeenLastCalledWith(false);

    answer(confirmation, 'cancel');
    await settle();
    expect(confirmation.destroyed).toBe(true);
    expect(excluded).toHaveBeenLastCalledWith([101]);

    clickDisconnect(state.windows[0]);
    await settle();
    overlay.update(null);
    await settle();
    expect(state.windows[2].destroyed).toBe(true);
    expect(excluded).toHaveBeenLastCalledWith([]);
    expect(revoke).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

it("lets the viewer's pointer pass through for each batch's whole injection", async () => {
  vi.useFakeTimers();
  try {
    const { overlay } = fixture();
    overlay.update(phone);
    await settle();
    const window = state.windows[0];
    const ignored = () => window.setIgnoreMouseEvents.mock.lastCall?.[0];
    const over = { x: 700, y: 50 };
    const clear = { x: 700, y: 200 };

    const slow = overlay.viewerPointer([over]);
    vi.advanceTimersByTime(5000);
    expect(ignored()).toBe(true);
    slow();
    vi.advanceTimersByTime(999);
    expect(ignored()).toBe(true);
    vi.advanceTimersByTime(1);
    expect(ignored()).toBe(false);

    overlay.viewerPointer([over, clear])();
    expect(ignored()).toBe(true);
    overlay.viewerPointer([clear])();
    expect(ignored()).toBe(false);

    overlay.viewerPointer([over])();
    vi.advanceTimersByTime(600);
    overlay.viewerPointer([over])();
    vi.advanceTimersByTime(600);
    expect(ignored()).toBe(true);

    const late = overlay.viewerPointer([over]);
    overlay.update(null);
    overlay.update(phone);
    await settle();
    const next = state.windows[1];
    const calls = next.setIgnoreMouseEvents.mock.calls.length;
    late();
    vi.runAllTimers();
    expect(next.setIgnoreMouseEvents.mock.calls.length).toBe(calls);
    expect(window.destroyed).toBe(true);
  } finally {
    vi.useRealTimers();
  }
});

it("ignores Disconnect clicks that may be the viewer's own", async () => {
  vi.useFakeTimers();
  try {
    const { overlay, disconnect } = fixture();
    overlay.update(phone);
    await settle();
    const window = state.windows[0];
    const over = { x: 700, y: 50 };
    const clear = { x: 100, y: 200 };

    const batch = overlay.viewerPointer([over]);
    clickDisconnect(window);
    batch();
    overlay.viewerPointer([clear])();
    clickDisconnect(window);
    await settle();
    expect(state.windows).toHaveLength(1);

    vi.advanceTimersByTime(1000);
    clickDisconnect(window);
    await settle();
    const confirmation = state.windows[1];
    expect(confirmation.destroyed).toBe(false);

    overlay.viewerPointer([{ x: 800, y: 500 }])();
    answer(confirmation, 'disconnect');
    await settle();
    expect(confirmation.destroyed).toBe(false);
    expect(disconnect).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1000);
    answer(confirmation, 'disconnect');
    await settle();
    expect(disconnect).toHaveBeenCalledWith('phone');
  } finally {
    vi.useRealTimers();
  }
});

it.each(['overlay', 'confirmation'] as const)(
  'protects a %s that appears during an unfinished pointer batch',
  async (surface) => {
    vi.useFakeTimers();
    try {
      const { overlay, disconnect } = fixture();
      overlay.update(phone);
      if (surface === 'confirmation') await settle();
      const batch = overlay.viewerPointer([{ x: 800, y: 500 }]);
      if (surface === 'confirmation') clickDisconnect(state.windows[0]);
      await settle();
      const window = state.windows[surface === 'overlay' ? 0 : 1];
      expect(window.setIgnoreMouseEvents).toHaveBeenLastCalledWith(true);
      vi.advanceTimersByTime(5000);
      if (surface === 'overlay') clickDisconnect(window);
      else answer(window, 'disconnect');
      await settle();
      expect(disconnect).not.toHaveBeenCalled();
      expect(state.windows).toHaveLength(surface === 'overlay' ? 1 : 2);
      batch();
      vi.advanceTimersByTime(999);
      if (surface === 'overlay') clickDisconnect(window);
      else answer(window, 'disconnect');
      await settle();
      expect(disconnect).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      if (surface === 'overlay') clickDisconnect(window);
      else answer(window, 'disconnect');
      await settle();
      if (surface === 'overlay') expect(state.windows).toHaveLength(2);
      else expect(disconnect).toHaveBeenCalledWith('phone');
      overlay.stop();
    } finally {
      vi.useRealTimers();
    }
  },
);

it.each(['viewer', 'local'] as const)(
  'authorizes a %s checkbox click including its native default action',
  async (source) => {
    vi.useFakeTimers();
    const { overlay, revoke } = fixture();
    try {
      overlay.update(phone);
      await settle();
      clickDisconnect(state.windows[0]);
      await settle();
      const confirmation = state.windows[1];
      const doc = new DOMParser().parseFromString(confirmation.html, 'text/html');
      const script = doc.querySelector('script')!.textContent!;
      expect(
        doc.querySelector('meta[http-equiv="Content-Security-Policy"]')!.getAttribute('content'),
      ).toContain(`script-src 'sha256-${createHash('sha256').update(script).digest('base64')}'`);
      new Function('document', 'location', script)(doc, {
        set href(url: string) {
          navigate(confirmation, url);
        },
      });
      confirmation.webContents.executeJavaScript.mockImplementation(async (code: string) => {
        await Promise.resolve();
        return new Function('document', code)(doc);
      });
      if (source === 'viewer') overlay.viewerPointer([{ x: 700, y: 450 }])();
      doc.querySelector('label')!.click();
      await settle();
      expect(doc.querySelector('input')!.checked).toBe(source === 'local');
      vi.advanceTimersByTime(1000);
      navigate(confirmation, 'https://cindy-overlay.invalid/choose/disconnect?revoke=1');
      await settle();
      expect(revoke).toHaveBeenCalledTimes(source === 'local' ? 1 : 0);
    } finally {
      overlay.stop();
      vi.useRealTimers();
    }
  },
);

it('does not trust a revoke checkbox changed by a racing viewer click', async () => {
  vi.useFakeTimers();
  try {
    const { overlay, disconnect, revoke } = fixture();
    overlay.update(phone);
    await settle();
    clickDisconnect(state.windows[0]);
    await settle();
    const confirmation = state.windows[1];
    overlay.viewerPointer([{ x: 700, y: 450 }])();
    navigate(confirmation, 'https://cindy-overlay.invalid/choose/toggle-revoke');
    vi.advanceTimersByTime(1000);
    navigate(confirmation, 'https://cindy-overlay.invalid/choose/disconnect?revoke=1');
    await settle();
    expect(disconnect).toHaveBeenCalledWith('phone');
    expect(revoke).not.toHaveBeenCalled();
    overlay.stop();
  } finally {
    vi.useRealTimers();
  }
});

it('cancels every other navigation without acting', async () => {
  const { overlay, revoke, disconnect } = fixture();
  overlay.update(phone);
  await settle();
  expect(navigate(state.windows[0], 'https://example.com/').preventDefault).toHaveBeenCalled();
  expect(
    navigate(state.windows[0], 'https://cindy-overlay.invalid/disconnect?peer=').preventDefault,
  ).toHaveBeenCalled();
  await settle();
  expect(state.windows).toHaveLength(1);
  expect(disconnect).not.toHaveBeenCalled();
  expect(revoke).not.toHaveBeenCalled();
});

it('stops recreating after repeated renderer crashes until the lease ends', async () => {
  const { overlay } = fixture();
  for (let i = 0; i < 3; i++) {
    overlay.update(phone);
    await settle();
    state.windows.at(-1)!.webContents.emit('render-process-gone');
  }
  overlay.update(phone);
  await settle();
  expect(state.windows).toHaveLength(3);
  overlay.update(null);
  overlay.update(phone);
  await settle();
  expect(state.windows).toHaveLength(4);
});

it('does not charge a lease for loads aborted by a newer page or an earlier lease', async () => {
  const { overlay } = fixture();
  let abortFirst!: (error: Error) => void;
  state.load = () => new Promise<void>((_, reject) => (abortFirst = reject));
  overlay.update(phone);
  overlay.update(null);
  state.load = null;
  overlay.update(laptop);
  abortFirst(new Error('ERR_ABORTED'));
  await settle();
  expect(state.events.at(-1)).toBe('show:102');
  const window = state.windows[1];
  let abortPending!: (error: Error) => void;
  state.load = () => new Promise<void>((_, reject) => (abortPending = reject));
  overlay.update(phone);
  state.load = null;
  overlay.update({ ...phone, controlling: false });
  abortPending(new Error('ERR_ABORTED'));
  await settle();
  expect(window.destroyed).toBe(false);
  expect(window.html).toContain('remoteDesktop.viewedByDevice');
  for (let i = 0; i < 2; i++) {
    overlay.update(laptop);
    await settle();
    state.windows.at(-1)!.webContents.emit('render-process-gone');
  }
  overlay.update(laptop);
  await settle();
  expect(state.windows.at(-1)!.isVisible()).toBe(true);
});

it('never shows a window whose first page could not be measured', async () => {
  const { overlay, excluded } = fixture();
  state.load = (window) => {
    window.webContents.executeJavaScript.mockRejectedValueOnce(new Error('x'));
  };
  overlay.update(phone);
  await settle();
  expect(state.windows[0].destroyed).toBe(true);
  expect(state.windows[0].isVisible()).toBe(false);
  expect(excluded).not.toHaveBeenCalledWith([101]);
});

it("follows Cindy's selected appearance rather than only the OS", async () => {
  const { overlay } = fixture();
  state.themeMode = 'dark';
  overlay.update(phone);
  await settle();
  const window = state.windows[0];
  expect(window.html).toContain('<html class="dark">');
  state.themeMode = 'light';
  overlay.update(phone);
  await settle();
  expect(window.html).toContain('<html>');
});

it('does not fail when a newer page interrupts the previous measurement', async () => {
  const { overlay } = fixture();
  overlay.update(phone);
  await settle();
  const window = state.windows[0];
  let interrupt!: (error: Error) => void;
  window.webContents.executeJavaScript.mockImplementationOnce(
    () => new Promise((_, reject) => (interrupt = reject)),
  );
  overlay.update(laptop);
  await settle();
  overlay.update({ ...laptop, controlling: false });
  interrupt(new Error('Execution context was destroyed'));
  await settle();
  expect(window.destroyed).toBe(false);
  expect(window.html).toContain('remoteDesktop.viewedByDevice:MacBook');
});
