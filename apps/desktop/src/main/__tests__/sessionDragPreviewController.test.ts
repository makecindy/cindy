import { EventEmitter } from 'node:events';
import type { BrowserWindow } from 'electron';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  SessionDragPreviewController,
  type SessionDragPreviewWindowLike,
} from '../sessionDragPreviewController';
import type { SessionDragPreviewPalette } from '../../shared/sessionDragPreview';
import {
  beginSessionDragPreview,
  beginSidebarTabDragPreview,
  endSessionDragPreview,
  endSidebarTabDragPreview,
} from '../session-drag-preview';
import { markAppContentWindow } from '../windowFocusClassifier';

const desktop = vi.hoisted(() => ({
  create: vi.fn(),
  warn: vi.fn(),
  windows: vi.fn(),
  cursor: { x: 200, y: 200 },
}));
vi.mock('electron', () => ({
  app: {},
  BrowserWindow: Object.assign(desktop.create, { getAllWindows: desktop.windows }),
  screen: {
    getCursorScreenPoint: () => desktop.cursor,
    getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 1200, height: 800 } }),
  },
}));
vi.mock('../secondary-windows.js', () => ({ openSessionInNewWindowIfDroppedOutside: vi.fn() }));
vi.mock('../logger.js', () => ({ createLogger: () => ({ warn: desktop.warn }) }));

const PALETTE: SessionDragPreviewPalette = {
  surface: 'rgb(31, 32, 34)',
  border: 'rgb(64, 66, 70)',
  text: 'rgb(244, 244, 242)',
};

function createPreviewWindow(): SessionDragPreviewWindowLike & {
  setPosition: ReturnType<typeof vi.fn>;
  setOpacity: ReturnType<typeof vi.fn>;
  showInactive: ReturnType<typeof vi.fn>;
  hide: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
} {
  return {
    ready: Promise.resolve(),
    isDestroyed: vi.fn(() => false),
    setPosition: vi.fn(),
    setOpacity: vi.fn(),
    showInactive: vi.fn(),
    hide: vi.fn(),
    close: vi.fn(),
  };
}

describe('SessionDragPreviewController', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('keeps the preview hidden while the pointer is inside Cindy windows', () => {
    const owner = {};
    const preview = createPreviewWindow();
    const create = vi.fn(() => preview);
    const controller = new SessionDragPreviewController({
      screen: {
        getCursorScreenPoint: () => ({ x: 200, y: 200 }),
        getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 1200, height: 800 } }),
      },
      getAppWindowBounds: () => [{ x: 0, y: 0, width: 800, height: 600 }],
      createPreviewWindow: create,
    });

    controller.begin(owner, '任务 A', PALETTE);
    vi.advanceTimersByTime(48);

    expect(create).toHaveBeenCalledWith('任务 A', PALETTE);
    expect(preview.showInactive).not.toHaveBeenCalled();
    expect(controller.isActive()).toBe(true);
    controller.end(owner);
  });

  it('shows and follows a preview only after the pointer leaves all Cindy windows', async () => {
    const owner = {};
    let point = { x: 200, y: 200 };
    const preview = createPreviewWindow();
    const create = vi.fn(() => preview);
    const controller = new SessionDragPreviewController({
      screen: {
        getCursorScreenPoint: () => point,
        getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 1200, height: 800 } }),
      },
      getAppWindowBounds: () => [{ x: 0, y: 0, width: 800, height: 600 }],
      createPreviewWindow: create,
    });

    controller.begin(owner, '任务 A', PALETTE);
    point = { x: 900, y: 700 };
    vi.advanceTimersByTime(16);
    await Promise.resolve();

    expect(create).toHaveBeenCalledWith('任务 A', PALETTE);
    expect(preview.setPosition).toHaveBeenCalledWith(880, 708, false);
    expect(preview.showInactive).toHaveBeenCalled();

    point = { x: 300, y: 300 };
    vi.advanceTimersByTime(16);
    expect(preview.hide).toHaveBeenCalled();

    point = { x: 900, y: 700 };
    vi.advanceTimersByTime(16);
    expect(create).toHaveBeenCalledOnce();
    expect(preview.showInactive).toHaveBeenCalledTimes(2);

    controller.end(owner);
    expect(preview.hide).toHaveBeenCalled();
    expect(preview.setOpacity).not.toHaveBeenCalled();
    expect(preview.close).not.toHaveBeenCalled();
    vi.runOnlyPendingTimers();
    expect(preview.setOpacity).toHaveBeenCalledWith(0);
    expect(preview.close).toHaveBeenCalledOnce();
    expect(controller.isActive()).toBe(false);
  });

  it('can show again when the preview finishes loading after re-entering Cindy', async () => {
    const owner = {};
    let point = { x: 200, y: 200 };
    let resolveReady!: () => void;
    const preview = {
      ...createPreviewWindow(),
      ready: new Promise<void>((resolve) => {
        resolveReady = resolve;
      }),
    };
    const create = vi.fn(() => preview);
    const controller = new SessionDragPreviewController({
      screen: {
        getCursorScreenPoint: () => point,
        getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 1200, height: 800 } }),
      },
      getAppWindowBounds: () => [{ x: 0, y: 0, width: 800, height: 600 }],
      createPreviewWindow: create,
    });

    controller.begin(owner, '任务 A', PALETTE);
    point = { x: 900, y: 700 };
    vi.advanceTimersByTime(16);
    point = { x: 300, y: 300 };
    vi.advanceTimersByTime(16);
    resolveReady();
    await Promise.resolve();

    expect(preview.showInactive).not.toHaveBeenCalled();

    point = { x: 900, y: 700 };
    vi.advanceTimersByTime(16);
    expect(preview.showInactive).toHaveBeenCalledOnce();

    controller.end(owner);
  });

  it('does not let another window stop the active drag', () => {
    const owner = {};
    const other = {};
    const preview = createPreviewWindow();
    const controller = new SessionDragPreviewController({
      screen: {
        getCursorScreenPoint: () => ({ x: 900, y: 700 }),
        getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 1200, height: 800 } }),
      },
      getAppWindowBounds: () => [],
      createPreviewWindow: () => preview,
    });

    controller.begin(owner, '任务 A', PALETTE);
    controller.end(other);

    expect(controller.isActive()).toBe(true);
    controller.end(owner);
  });

  it('ignores a native release from an older drag token', () => {
    const owner = {};
    const firstPreview = createPreviewWindow();
    const secondPreview = createPreviewWindow();
    const controller = new SessionDragPreviewController({
      screen: {
        getCursorScreenPoint: () => ({ x: 900, y: 700 }),
        getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 1200, height: 800 } }),
      },
      getAppWindowBounds: () => [],
      createPreviewWindow: vi.fn().mockReturnValueOnce(firstPreview).mockReturnValue(secondPreview),
    });

    const firstToken = controller.begin(owner, '任务 A', PALETTE);
    const secondToken = controller.begin(owner, '任务 B', PALETTE);
    expect(firstToken).not.toBe(secondToken);

    expect(controller.endByToken(firstToken!)).toBe(false);
    expect(controller.isActive()).toBe(true);
    expect(secondPreview.hide).not.toHaveBeenCalled();

    expect(controller.endByToken(secondToken!)).toBe(true);
    expect(controller.isActive()).toBe(false);
    expect(secondPreview.hide).toHaveBeenCalledOnce();
  });

  it('notifies native cleanup when the safety timeout ends a drag', () => {
    const onStopped = vi.fn();
    const controller = new SessionDragPreviewController({
      screen: {
        getCursorScreenPoint: () => ({ x: 900, y: 700 }),
        getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 1200, height: 800 } }),
      },
      getAppWindowBounds: () => [],
      createPreviewWindow,
      maxDurationMs: 32,
      onStopped,
    });

    const token = controller.begin({}, '任务 A', PALETTE);
    vi.advanceTimersByTime(48);

    expect(controller.isActive()).toBe(false);
    expect(onStopped).toHaveBeenCalledWith(token);
  });
});

function nextPreviewWindow() {
  const preview = Object.assign(new EventEmitter(), {
    ...createPreviewWindow(),
    isDestroyed: vi.fn(() => false),
    webContents: new EventEmitter(),
    loadURL: vi.fn().mockResolvedValue(undefined),
    setIgnoreMouseEvents: vi.fn(),
    setAlwaysOnTop: vi.fn(),
    destroy: vi.fn(),
  });
  preview.destroy.mockImplementation(() => {
    preview.isDestroyed.mockReturnValue(true);
    preview.emit('closed');
  });
  desktop.create.mockReturnValueOnce(preview);
  return preview;
}

describe('session and sidebar drag preview windows', () => {
  const platform = process.platform;
  const owner = Object.assign(new EventEmitter(), {
    isDestroyed: () => false,
    isVisible: () => true,
    isMinimized: () => false,
    getBounds: () => ({ x: 0, y: 0, width: 800, height: 600 }),
  }) as BrowserWindow;

  beforeEach(() => {
    vi.useFakeTimers();
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    markAppContentWindow(owner);
    desktop.windows.mockReturnValue([owner]);
    desktop.cursor.x = 200;
  });

  afterEach(() => {
    endSessionDragPreview(owner);
    vi.runOnlyPendingTimers();
    vi.useRealTimers();
    Object.defineProperty(process, 'platform', { value: platform, configurable: true });
    desktop.create.mockReset();
    vi.clearAllMocks();
  });

  it.each(['session', 'sidebar'])('allows immediate handoff when the %s source closes', async (kind) => {
    const first = nextPreviewWindow();
    const next = Object.assign(new EventEmitter(), { isDestroyed: () => false }) as BrowserWindow;
    desktop.cursor.x = 900;
    if (kind === 'session') {
      beginSessionDragPreview(owner, '任务 A', 'a', null, PALETTE);
      first.webContents.emit('did-finish-load');
      await Promise.resolve();
      expect(first.showInactive).toHaveBeenCalledOnce();
    } else {
      beginSidebarTabDragPreview(owner, '标签 A', PALETTE);
    }
    owner.emit('closed');
    expect(first.hide).toHaveBeenCalledOnce();
    const second = nextPreviewWindow();
    beginSessionDragPreview(next, '任务 B', 'b', null, PALETTE);
    endSessionDragPreview(owner);
    first.webContents.emit('did-finish-load');
    second.webContents.emit('did-finish-load');
    await Promise.resolve();
    vi.advanceTimersByTime(0);
    expect(first.showInactive).toHaveBeenCalledTimes(kind === 'session' ? 1 : 0);
    expect(first.destroy).toHaveBeenCalledOnce();
    expect(second.showInactive).toHaveBeenCalledOnce();
    expect(second.hide).not.toHaveBeenCalled();
    endSessionDragPreview(next);
    expect(next.listenerCount('closed')).toBe(0);
    vi.runOnlyPendingTimers();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('ignores a destroyed source before creating a preview', () => {
    const closed = Object.assign(new EventEmitter(), { isDestroyed: () => true }) as BrowserWindow;
    nextPreviewWindow();
    beginSidebarTabDragPreview(closed, '标签 A', PALETTE);
    endSidebarTabDragPreview(closed);
    expect(desktop.create).not.toHaveBeenCalled();
  });

  it('keeps a static preview click-through without forwarding mouse moves across hide and reshow', async () => {
    const preview = nextPreviewWindow();
    beginSessionDragPreview(owner, '任务 A', 'a', null, PALETTE);
    preview.webContents.emit('did-finish-load');
    await Promise.resolve();
    expect(preview.showInactive).not.toHaveBeenCalled();
    desktop.cursor.x = 900;
    vi.advanceTimersByTime(16);
    expect(preview.showInactive).toHaveBeenCalledOnce();
    desktop.cursor.x = 200;
    vi.advanceTimersByTime(48);
    expect(preview.hide).toHaveBeenCalledOnce();
    expect(preview.destroy).not.toHaveBeenCalled();
    desktop.cursor.x = 900;
    vi.advanceTimersByTime(16);
    expect(preview.showInactive).toHaveBeenCalledTimes(2);
    expect(desktop.create).toHaveBeenCalledOnce();
    endSessionDragPreview(owner);
    expect(preview.setIgnoreMouseEvents.mock.calls).toEqual([[true]]);
  });

  it('destroys a non-closable Windows preview once without disturbing the next drag', async () => {
    desktop.cursor.x = 900;
    const first = nextPreviewWindow();
    beginSessionDragPreview(owner, '任务 A', 'a', null, PALETTE);
    expect(desktop.create).toHaveBeenCalledWith(expect.objectContaining({ closable: false, show: false }));
    endSessionDragPreview(owner);
    endSessionDragPreview(owner);
    expect(first.hide).toHaveBeenCalledOnce();
    expect(first.destroy).not.toHaveBeenCalled();
    const second = nextPreviewWindow();
    beginSidebarTabDragPreview(owner, '标签 B', PALETTE);
    await vi.advanceTimersByTimeAsync(0);
    expect(first.destroy).toHaveBeenCalledOnce();
    expect(first.close).not.toHaveBeenCalled();
    expect(first.showInactive).not.toHaveBeenCalled();
    expect(second.destroy).not.toHaveBeenCalled();
    second.webContents.emit('did-finish-load');
    await Promise.resolve();
    expect(second.showInactive).toHaveBeenCalledOnce();
    endSidebarTabDragPreview(owner);
    vi.runOnlyPendingTimers();
    expect(second.destroy).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('destroys a still-loading hidden Windows preview if the release never arrives', () => {
    const preview = nextPreviewWindow();
    beginSidebarTabDragPreview(owner, '标签 A', PALETTE);
    vi.advanceTimersByTime(30_032);
    expect(preview.showInactive).not.toHaveBeenCalled();
    expect(preview.setIgnoreMouseEvents.mock.calls).toEqual([[true]]);
    expect(preview.destroy).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  async function rejectPreviewLoad(error: Error, state: 'live' | 'disposed') {
    const preview = nextPreviewWindow();
    const load = Promise.withResolvers<void>();
    preview.loadURL.mockReturnValueOnce(load.promise);
    beginSidebarTabDragPreview(owner, '标签 A', PALETTE);
    if (state === 'disposed') {
      endSidebarTabDragPreview(owner);
      vi.runOnlyPendingTimers();
      expect(preview.destroy).toHaveBeenCalledOnce();
    }
    load.reject(error);
    await Promise.resolve();
    expect(preview.showInactive).not.toHaveBeenCalled();
  }

  it.each(['ERR_FAILED', 'ERR_ABORTED'])('ignores %s only after preview disposal', async (code) => {
    const error = Object.assign(new Error('navigation aborted'), { code });
    await rejectPreviewLoad(error, 'disposed');
    expect(desktop.warn).not.toHaveBeenCalled();

    await rejectPreviewLoad(error, 'live');
    expect(desktop.warn).toHaveBeenCalledExactlyOnceWith('session drag preview failed to load', {
      errorName: 'Error',
    });
  });

  it.each(['live', 'disposed'] as const)('reports unrelated load failures for a %s preview', async (state) => {
    await rejectPreviewLoad(new TypeError('load failed'), state);
    expect(desktop.warn).toHaveBeenCalledExactlyOnceWith('session drag preview failed to load', {
      errorName: 'TypeError',
    });
  });

  it.each(['darwin', 'linux', 'win32'])('disposes a non-closable sidebar preview after hiding it on %s', (platform) => {
    Object.defineProperty(process, 'platform', { value: platform, configurable: true });
    const preview = nextPreviewWindow();
    beginSidebarTabDragPreview(owner, '标签 A', PALETTE);
    endSidebarTabDragPreview(owner);
    expect(preview.hide).toHaveBeenCalledOnce();
    expect(preview.destroy).not.toHaveBeenCalled();
    vi.runOnlyPendingTimers();
    expect(preview.destroy).toHaveBeenCalledOnce();
    expect(preview.close).not.toHaveBeenCalled();
  });
});
