import { EventEmitter } from 'node:events';
import { beforeEach, expect, it, vi, type Mock } from 'vitest';

interface Bounds {
  x: number;
  y: number;
  width: number;
  height: number;
}
type Options = Record<string, unknown> & Partial<Bounds>;
interface FakeWindow extends EventEmitter {
  destroyed: boolean;
  visible: boolean;
  options: Options;
  bounds: Bounds;
  scripts: string[];
  webContents: EventEmitter & { executeJavaScript: Mock; setWindowOpenHandler: Mock };
  loadURL: Mock;
  setIgnoreMouseEvents: Mock;
  setContentProtection: Mock;
  setAlwaysOnTop: Mock;
  showInactive: Mock;
  hide: Mock;
  getBounds(): Bounds;
  setBounds(bounds: Bounds): void;
  isVisible(): boolean;
  isDestroyed(): boolean;
  destroy(): void;
}

const state = vi.hoisted(() => ({
  windows: [] as FakeWindow[],
  displays: [] as Array<{ id: number; bounds: Bounds; workArea: Bounds }>,
  html: [] as string[],
  quitListeners: [] as Array<() => void>,
}));

vi.mock('../../i18n.desktop', () => ({ t: (key: string) => key }));
vi.mock('../../logger', () => ({
  createLogger: () => ({ debug: vi.fn(), warn: vi.fn(), info: vi.fn() }),
}));
// The real module pulls renderer assets through `?inline`; only escaping matters here.
vi.mock('../../remote-desktop/privacyScreenHtml', () => ({
  escapeHtml: (value: string) =>
    value.replace(
      /[&<>"']/g,
      (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!,
    ),
}));
vi.mock('electron', () => ({
  app: { once: (_event: string, listener: () => void) => state.quitListeners.push(listener) },
  screen: { getAllDisplays: () => state.displays },
  session: {
    fromPartition: () => ({
      setPermissionCheckHandler: vi.fn(),
      setPermissionRequestHandler: vi.fn(),
      webRequest: { onBeforeRequest: vi.fn() },
    }),
  },
  BrowserWindow: class extends EventEmitter {
    destroyed = false;
    visible = false;
    options: Options;
    bounds: Bounds;
    scripts: string[] = [];
    webContents = Object.assign(new EventEmitter(), {
      executeJavaScript: vi.fn(async (script: string) => {
        this.scripts.push(script);
      }),
      setWindowOpenHandler: vi.fn(),
    });
    setMenuBarVisibility = vi.fn();
    setIgnoreMouseEvents = vi.fn();
    setContentProtection = vi.fn();
    setAlwaysOnTop = vi.fn();
    setVisibleOnAllWorkspaces = vi.fn();
    showInactive = vi.fn(() => {
      this.visible = true;
      return Promise.resolve();
    });
    hide = vi.fn(() => {
      this.visible = false;
    });
    loadURL = vi.fn(async (url: string) => {
      state.html.push(decodeURIComponent(url.replace(/^data:text\/html;charset=utf-8,/, '')));
      this.webContents.emit('did-finish-load');
    });
    setBounds = vi.fn((bounds: Bounds) => {
      this.bounds = { ...bounds };
    });

    constructor(options: Options = {}) {
      super();
      this.options = options;
      this.bounds = {
        x: options.x ?? 0,
        y: options.y ?? 0,
        width: options.width ?? 0,
        height: options.height ?? 0,
      };
      state.windows.push(this as unknown as FakeWindow);
    }

    getBounds(): Bounds {
      return { ...this.bounds };
    }

    isVisible(): boolean {
      return this.visible;
    }

    isDestroyed(): boolean {
      return this.destroyed;
    }

    destroy(): void {
      this.destroyed = true;
      this.visible = false;
      this.emit('closed');
    }
  },
}));

import { ComputerActivityIndicator, ACTIVITY_HOLD_MS, USER_INPUT_HOLD_MS } from '../indicator.js';

const OVERLAY_FADE_MS = 180;

function display(id: number, x = 0): { id: number; bounds: Bounds; workArea: Bounds } {
  const bounds = { x, y: 0, width: 1440, height: 900 };
  return { id, bounds, workArea: bounds };
}

/** Let the data URL load settle and the fade timer run out. */
async function settle(ms = 0): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms);
}

beforeEach(() => {
  vi.useFakeTimers();
  state.windows = [];
  state.html = [];
  state.displays = [display(1)];
  state.quitListeners = [];
});

it('lights every display while an action runs and fades out after it settles', async () => {
  state.displays = [display(1), display(2, 1440)];
  const indicator = new ComputerActivityIndicator();

  indicator.actionStarted();
  await settle();

  expect(state.windows).toHaveLength(2);
  for (const window of state.windows) {
    expect(window.visible).toBe(true);
    expect(window.options.focusable).toBe(false);
    expect(window.options.transparent).toBe(true);
    // Clicks must reach the desktop underneath, and the light must not appear in
    // the Agent's own screenshots or in a screen recording.
    expect(window.setIgnoreMouseEvents).toHaveBeenCalledWith(true);
    expect(window.setContentProtection).toHaveBeenCalledWith(true);
    expect(window.setAlwaysOnTop).toHaveBeenCalledWith(true, 'screen-saver', 1);
    expect(window.scripts.at(-1)).toContain("document.body.dataset.visible='true'");
    expect(window.scripts.at(-1)).toContain("document.body.dataset.state='acting'");
  }

  indicator.actionSettled();
  await settle(ACTIVITY_HOLD_MS - 1);
  expect(state.windows[0].visible).toBe(true);

  await settle(1 + OVERLAY_FADE_MS);
  for (const window of state.windows) expect(window.visible).toBe(false);
  // Windows stay alive for the next action instead of being recreated.
  expect(state.windows).toHaveLength(2);
  indicator.dispose();
});

it('stays lit while another action is already in flight', async () => {
  const indicator = new ComputerActivityIndicator();
  indicator.actionStarted();
  indicator.actionStarted();
  await settle();

  indicator.actionSettled();
  await settle(ACTIVITY_HOLD_MS + OVERLAY_FADE_MS);

  expect(state.windows[0].visible).toBe(true);

  indicator.actionSettled();
  await settle(ACTIVITY_HOLD_MS + OVERLAY_FADE_MS);
  expect(state.windows[0].visible).toBe(false);
  indicator.dispose();
});

it('tells the person they took over when foreground input was refused', async () => {
  const indicator = new ComputerActivityIndicator();
  indicator.actionStarted();
  indicator.actionSettled();
  await settle();

  indicator.userInputRefused();
  await settle();

  expect(state.windows[0].scripts.at(-1)).toContain("document.body.dataset.state='paused'");
  await settle(USER_INPUT_HOLD_MS + OVERLAY_FADE_MS);
  expect(state.windows[0].visible).toBe(false);
  indicator.dispose();
});

it('drops the overlay windows when the app quits', async () => {
  const indicator = new ComputerActivityIndicator();
  indicator.actionStarted();
  await settle();
  expect(state.windows).toHaveLength(1);

  for (const listener of state.quitListeners) listener();
  await settle();

  expect(state.windows[0].isDestroyed()).toBe(true);
  // A late action after dispose must not build a new overlay.
  indicator.actionStarted();
  await settle();
  expect(state.windows).toHaveLength(1);
});
