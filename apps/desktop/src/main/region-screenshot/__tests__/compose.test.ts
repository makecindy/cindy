import type { NativeImage } from 'electron';
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type MockMainWindow = EventEmitter & {
  isDestroyed: () => boolean;
  closeWindow: () => void;
  destroyContents: () => void;
  webContents: EventEmitter & {
    mainFrame: object;
    isDestroyed: () => boolean;
  };
};

function createMockMainWindow(): MockMainWindow {
  let windowDestroyed = false;
  let contentsDestroyed = false;
  const webContents = Object.assign(new EventEmitter(), {
    mainFrame: {},
    isDestroyed: () => contentsDestroyed,
  });
  const win: MockMainWindow = Object.assign(new EventEmitter(), {
    isDestroyed: () => windowDestroyed,
    closeWindow: () => {
      windowDestroyed = true;
      win.emit('closed');
    },
    destroyContents: () => {
      contentsDestroyed = true;
      webContents.emit('destroyed');
    },
    webContents,
  });
  return win;
}

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, payload?: unknown) => unknown>(),
  start: vi.fn<(target: unknown) => boolean>(() => true),
  ingest: vi.fn(),
  focusMainWindow: vi.fn(),
  sendMainWindowMessage: vi.fn(() => true),
  scope: 'owner-a:1',
  boundary: false,
  db: {},
  main: null as unknown as MockMainWindow | null,
}));
vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, fn: (event: unknown, payload?: unknown) => unknown) => mocks.handlers.set(channel, fn),
  },
}));
vi.mock('../../cindy-media/chatAttachments', () => ({ ingestChatImageBuffer: mocks.ingest }));
vi.mock('../../appSessionState', () => ({
  activeOwnerScopeKey: () => mocks.scope,
  isAppSessionBoundaryPending: () => mocks.boundary,
  getActiveDataOwnerPushStamp: () => ({ dataOwnerId: 'owner-a', ownerGeneration: 1 }),
}));
vi.mock('../../localDb/client/current', () => ({ getDbClient: () => ({ drizzle: mocks.db }) }));
vi.mock('../../deepLink', () => ({
  focusMainWindow: mocks.focusMainWindow,
  sendMainWindowMessage: mocks.sendMainWindowMessage,
  getDeepLinkMainWindow: () => mocks.main,
}));
vi.mock('../../logger', () => ({ createLogger: () => ({ info: vi.fn() }) }));
import {
  focusMainWindowForScreenshotHandoff,
  handOffScreenshotToTask,
  registerScreenshotComposeIpc,
} from '../compose';
import { REGION_SCREENSHOT_COMPOSE_CHANNEL as C } from '../../../shared/regionScreenshot';

describe('screenshot compose delivery', () => {
  const image = {
    toPNG: () => Buffer.alloc(16),
    getSize: () => ({ width: 2, height: 2 }),
  } as NativeImage;
  const mainEvent = () => ({ sender: mocks.main!.webContents, senderFrame: mocks.main!.webContents.mainFrame });
  const take = () => mocks.handlers.get(C.TAKE)!(mainEvent());
  const wakeListenerCount = (win: MockMainWindow) =>
    win.webContents.listenerCount('did-finish-load')
    + win.webContents.listenerCount('did-stop-loading')
    + win.webContents.listenerCount('destroyed')
    + win.listenerCount('closed');

  beforeEach(() => {
    vi.useFakeTimers();
    mocks.main = createMockMainWindow();
    mocks.scope = 'owner-a:1';
    mocks.boundary = false;
    mocks.ingest.mockClear();
    mocks.start.mockClear();
    mocks.focusMainWindow.mockClear();
    mocks.sendMainWindowMessage.mockReset();
    mocks.sendMainWindowMessage.mockReturnValue(true);
    registerScreenshotComposeIpc(mocks.start);
    mocks.ingest.mockResolvedValue({ url: 'media:a', filename: 'a.png' });
  });
  afterEach(() => {
    if (mocks.main && !mocks.main.isDestroyed()) take();
    vi.useRealTimers();
  });
  it('does not replay an automatic action when the main window opens much later', async () => {
    await handOffScreenshotToTask(image, 'translate');
    await vi.advanceTimersByTimeAsync(30_001);
    expect(take()).toBeNull();
  });
  it('only lets the main frame take a request once', async () => {
    await handOffScreenshotToTask(image, 'ask');
    expect(mocks.handlers.get(C.TAKE)!({ ...mainEvent(), senderFrame: {} })).toBeNull();
    expect(take()).toMatchObject({ action: 'ask', url: 'media:a' });
    expect(take()).toBeNull();
  });
  it('delivers the translation target with the screenshot', async () => {
    await handOffScreenshotToTask(image, 'translate', mocks.scope, 'fr');
    expect(take()).toMatchObject({ action: 'translate', translationLanguage: 'fr', url: 'media:a' });
  });
  it('keeps the latest action when an older media write completes last', async () => {
    let resolve!: (value: { url: string; filename: string }) => void;
    mocks.ingest.mockReturnValueOnce(
      new Promise((done) => {
        resolve = done;
      }),
    );
    const first = handOffScreenshotToTask(image, 'translate');
    await handOffScreenshotToTask(image, 'explain');
    resolve({ url: 'media:old', filename: 'old.png' });
    await first;
    expect(take()).toMatchObject({ action: 'explain', url: 'media:a' });
  });
  it.each(['ingest', 'take', 'boundary', 'capture'] as const)('rejects stale ownership at %s', async (phase) => {
    if (phase === 'capture') {
      await handOffScreenshotToTask(image, 'ask', 'older-owner');
      expect(mocks.ingest).not.toHaveBeenCalled();
    } else if (phase === 'ingest') {
      mocks.ingest.mockImplementationOnce(async (_params, db) => {
        expect(db).toBe(mocks.db);
        mocks.scope = 'owner-b:2';
        return { url: 'media:old', filename: 'old.png' };
      });
      await handOffScreenshotToTask(image, 'translate');
    } else {
      await handOffScreenshotToTask(image, 'translate');
      if (phase === 'take') mocks.scope = 'owner-b:2';
      else mocks.boundary = true;
    }
    expect(take()).toBeNull();
  });
  it('starts a composer screenshot only for the main frame and a valid input box', async () => {
    const event = mainEvent();
    const start = (sender: unknown, payload: unknown) => mocks.handlers.get(C.START)!(sender, payload);
    expect(start({ ...event, senderFrame: {} }, { draftKey: 'task-a' })).toBe(false);
    expect(start(event, { draftKey: 'x'.repeat(257) })).toBe(false);
    expect(start(event, { draftKey: '' })).toBe(false);
    expect(start(event, 'task-a')).toBe(false);
    expect(mocks.start).not.toHaveBeenCalled();
    expect(start(event, { draftKey: 'task-a', extra: true })).toBe(true);
    expect(mocks.start).toHaveBeenCalledWith({ draftKey: 'task-a' });
    await handOffScreenshotToTask(image, 'attach', mocks.scope, undefined, { draftKey: 'task-a' });
    expect(take()).toMatchObject({ action: 'attach', target: { draftKey: 'task-a' }, url: 'media:a' });
  });
  it('re-wakes the main window after load settles when the main frame was loading', async () => {
    const win = mocks.main!;
    let mainLoading = true;
    mocks.sendMainWindowMessage.mockImplementation(() => !mainLoading);
    await handOffScreenshotToTask(image, 'attach');
    expect(mocks.sendMainWindowMessage).toHaveBeenCalledTimes(1);
    expect(wakeListenerCount(win)).toBe(4);

    win.webContents.emit('did-finish-load');
    expect(mocks.sendMainWindowMessage).toHaveBeenCalledTimes(2);
    expect(wakeListenerCount(win)).toBe(4);

    mainLoading = false;
    win.webContents.emit('did-stop-loading');
    expect(mocks.sendMainWindowMessage).toHaveBeenCalledTimes(3);
    expect(mocks.sendMainWindowMessage).toHaveBeenLastCalledWith(C.WAKE, null);
    expect(wakeListenerCount(win)).toBe(0);

    win.webContents.emit('did-finish-load');
    win.webContents.emit('did-stop-loading');
    expect(mocks.sendMainWindowMessage).toHaveBeenCalledTimes(3);
    expect(take()).toMatchObject({ action: 'attach', url: 'media:a' });
  });
  it('flushes on the next turn after did-finish-load if did-stop-loading is delayed', async () => {
    const win = mocks.main!;
    let mainLoading = true;
    mocks.sendMainWindowMessage.mockImplementation(() => !mainLoading);
    await handOffScreenshotToTask(image, 'ask');

    win.webContents.emit('did-finish-load');
    mainLoading = false;
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.sendMainWindowMessage).toHaveBeenCalledTimes(3);
    expect(wakeListenerCount(win)).toBe(0);
    expect(take()).toMatchObject({ action: 'ask', url: 'media:a' });
  });
  it('cleans up deferred listeners when renderer takes the pending request before load finishes', async () => {
    const win = mocks.main!;
    mocks.sendMainWindowMessage.mockReturnValue(false);
    await handOffScreenshotToTask(image, 'ask');
    expect(wakeListenerCount(win)).toBe(4);
    expect(take()).toMatchObject({ action: 'ask', url: 'media:a' });
    expect(wakeListenerCount(win)).toBe(0);

    mocks.sendMainWindowMessage.mockReturnValue(true);
    win.webContents.emit('did-finish-load');
    win.webContents.emit('did-stop-loading');
    expect(mocks.sendMainWindowMessage).toHaveBeenCalledTimes(1);
  });
  it('cleans up deferred listeners when the window closes or is replaced', async () => {
    const firstWin = mocks.main!;
    mocks.sendMainWindowMessage.mockReturnValue(false);
    await handOffScreenshotToTask(image, 'ask');
    expect(wakeListenerCount(firstWin)).toBe(4);

    firstWin.closeWindow();
    expect(wakeListenerCount(firstWin)).toBe(0);

    const destroyedContentsWin = createMockMainWindow();
    mocks.main = destroyedContentsWin;
    await handOffScreenshotToTask(image, 'ask');
    expect(wakeListenerCount(destroyedContentsWin)).toBe(4);

    destroyedContentsWin.destroyContents();
    expect(wakeListenerCount(destroyedContentsWin)).toBe(0);

    const secondWin = createMockMainWindow();
    mocks.main = secondWin;
    await handOffScreenshotToTask(image, 'attach');
    expect(wakeListenerCount(secondWin)).toBe(4);

    mocks.main = createMockMainWindow();
    mocks.sendMainWindowMessage.mockReturnValue(true);
    secondWin.webContents.emit('did-stop-loading');
    expect(wakeListenerCount(secondWin)).toBe(0);
    expect(mocks.sendMainWindowMessage).toHaveBeenCalledTimes(3);
  });
  it.each(['ttl', 'owner', 'boundary'] as const)(
    'cancels deferred wake without sending when invalidated by %s',
    async (reason) => {
      const win = mocks.main!;
      mocks.sendMainWindowMessage.mockReturnValue(false);
      await handOffScreenshotToTask(image, 'translate');
      expect(wakeListenerCount(win)).toBe(4);

      mocks.sendMainWindowMessage.mockReturnValue(true);
      if (reason === 'ttl') {
        await vi.advanceTimersByTimeAsync(30_000);
      } else if (reason === 'owner') {
        mocks.scope = 'owner-b:2';
      } else {
        mocks.boundary = true;
      }

      win.webContents.emit('did-finish-load');
      win.webContents.emit('did-stop-loading');
      expect(mocks.sendMainWindowMessage).toHaveBeenCalledTimes(1);
      expect(wakeListenerCount(win)).toBe(0);
      expect(take()).toBeNull();
    },
  );
  it('replaces prior deferred wake listeners across consecutive screenshots', async () => {
    const win = mocks.main!;
    let mainLoading = true;
    mocks.sendMainWindowMessage.mockImplementation(() => !mainLoading);
    mocks.ingest
      .mockResolvedValueOnce({ url: 'media:first', filename: 'first.png' })
      .mockResolvedValueOnce({ url: 'media:second', filename: 'second.png' });

    await handOffScreenshotToTask(image, 'ask');
    expect(wakeListenerCount(win)).toBe(4);

    await handOffScreenshotToTask(image, 'attach');
    expect(wakeListenerCount(win)).toBe(4);

    mainLoading = false;
    win.webContents.emit('did-stop-loading');
    expect(mocks.sendMainWindowMessage).toHaveBeenCalledTimes(3);
    expect(wakeListenerCount(win)).toBe(0);
    expect(take()).toMatchObject({ action: 'attach', url: 'media:second' });
  });
  it('focuses the main window before overlay close only for the active owner scope', () => {
    focusMainWindowForScreenshotHandoff('owner-a:1');
    expect(mocks.focusMainWindow).toHaveBeenCalledTimes(1);

    focusMainWindowForScreenshotHandoff('owner-b:2');
    expect(mocks.focusMainWindow).toHaveBeenCalledTimes(1);

    mocks.boundary = true;
    focusMainWindowForScreenshotHandoff('owner-a:1');
    expect(mocks.focusMainWindow).toHaveBeenCalledTimes(1);
  });
});
