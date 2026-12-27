import { EventEmitter } from 'node:events';
import type { BrowserWindow, WebContents } from 'electron';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  createdWindows: [] as Array<{
    webContents: EventEmitter & { id: number; setWindowOpenHandler: ReturnType<typeof vi.fn> };
    destroy: ReturnType<typeof vi.fn>;
  }>,
}));

vi.mock('electron', async () => {
  const { EventEmitter: NodeEventEmitter } = await import('node:events');

  class FakeBrowserWindow extends NodeEventEmitter {
    readonly webContents = Object.assign(new NodeEventEmitter(), {
      id: mocks.createdWindows.length + 10,
      setWindowOpenHandler: vi.fn(),
    });
    destroyed = false;
    readonly setMenuBarVisibility = vi.fn();
    readonly setIgnoreMouseEvents = vi.fn();
    readonly setAlwaysOnTop = vi.fn();
    readonly setPosition = vi.fn();
    readonly setOpacity = vi.fn();
    readonly showInactive = vi.fn();
    readonly hide = vi.fn();
    readonly loadURL = vi.fn(async () => undefined);
    readonly loadFile = vi.fn(async () => undefined);
    readonly destroy = vi.fn(() => {
      this.destroyed = true;
      this.emit('closed');
    });

    constructor(readonly options: Record<string, unknown>) {
      super();
      mocks.createdWindows.push(this);
    }

    isDestroyed(): boolean {
      return this.destroyed;
    }

    isVisible(): boolean {
      return true;
    }

    isMinimized(): boolean {
      return false;
    }

    getBounds(): { x: number; y: number; width: number; height: number } {
      return { x: 0, y: 0, width: 800, height: 600 };
    }

    static getAllWindows(): FakeBrowserWindow[] {
      return mocks.createdWindows as unknown as FakeBrowserWindow[];
    }
  }

  return {
    BrowserWindow: FakeBrowserWindow,
    screen: {
      getCursorScreenPoint: () => ({ x: 1000, y: 1000 }),
      getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }),
    },
  };
});

vi.mock('../appearance-settings-reader', () => ({
  markAppearanceSettingsReaderWindow: vi.fn(),
}));

vi.mock('../secondary-windows', () => ({
  installExternalLinkGuards: vi.fn(),
  openSessionInNewWindowIfDroppedOutside: vi.fn(),
}));

vi.mock('../secondary-windows.js', () => ({
  installExternalLinkGuards: vi.fn(),
  openSessionInNewWindowIfDroppedOutside: vi.fn(),
}));

vi.mock('../windowFocusClassifier.js', () => ({
  isAppContentWindow: () => false,
}));

vi.mock('../sessionDragReleaseNativeHost.js', () => ({
  SessionDragReleaseNativeHost: class {
    arm = vi.fn(async () => undefined);
    disarm = vi.fn();
    prewarm = vi.fn();
  },
}));

vi.mock('../logger', () => ({
  createLogger: () => ({ warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

vi.mock('../logger.js', () => ({
  createLogger: () => ({ warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

import { getTrackedIsolatedRendererDescription } from '../isolatedRendererRegistry';
import { createScreenshotPageWindow } from '../region-screenshot/pageWindow';
import { beginSidebarTabDragPreview, endSidebarTabDragPreview } from '../session-drag-preview';

describe('auxiliary window isolated renderer registration', () => {
  beforeEach(() => {
    mocks.createdWindows.length = 0;
    vi.stubGlobal('MAIN_WINDOW_VITE_DEV_SERVER_URL', 'http://localhost:5173');
    vi.stubGlobal('MAIN_WINDOW_VITE_NAME', 'main_window');
  });

  it('tracks screenshot page windows as isolated renderers', () => {
    const win = createScreenshotPageWindow({
      preload: 'screenshotOverlayPreload.js',
      query: 'regionScreenshotOverlay',
    });

    expect(getTrackedIsolatedRendererDescription(win.webContents)).toBe('Region screenshot window');
  });

  it('tracks session drag preview windows as isolated renderers and destroys them on render-process-gone', () => {
    const sourceWindow = Object.assign(new EventEmitter(), {
      isDestroyed: () => false,
    }) as unknown as BrowserWindow;

    beginSidebarTabDragPreview(sourceWindow, 'Task title', {
      surface: '#ffffff',
      border: '#e5e5e5',
      text: '#111111',
    });

    expect(mocks.createdWindows).toHaveLength(1);
    const preview = mocks.createdWindows[0]!;
    expect(
      getTrackedIsolatedRendererDescription(preview.webContents as unknown as WebContents),
    ).toBe('Session drag preview');

    preview.webContents.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 143 });
    expect(preview.destroy).toHaveBeenCalledOnce();

    endSidebarTabDragPreview(sourceWindow);
  });
});
