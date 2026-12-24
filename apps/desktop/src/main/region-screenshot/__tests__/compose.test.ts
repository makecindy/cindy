import type { NativeImage } from 'electron';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, payload?: unknown) => unknown>(),
  start: vi.fn<(target: unknown) => boolean>(() => true),
  ingest: vi.fn(),
  scope: 'owner-a:1',
  boundary: false,
  db: {},
  main: { isVisible: () => true, isDestroyed: () => false, webContents: { mainFrame: {} } },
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
  focusMainWindow: vi.fn(),
  sendMainWindowMessage: vi.fn(),
  getDeepLinkMainWindow: () => mocks.main,
}));
vi.mock('../../logger', () => ({ createLogger: () => ({ info: vi.fn() }) }));
import { handOffScreenshotToTask, registerScreenshotComposeIpc } from '../compose';
import { REGION_SCREENSHOT_COMPOSE_CHANNEL as C } from '../../../shared/regionScreenshot';

describe('screenshot compose delivery', () => {
  const image = {
    toPNG: () => Buffer.alloc(16),
    getSize: () => ({ width: 2, height: 2 }),
  } as NativeImage;
  const event = { sender: mocks.main.webContents, senderFrame: mocks.main.webContents.mainFrame };
  const take = () => mocks.handlers.get(C.TAKE)!(event);
  beforeEach(() => {
    vi.useFakeTimers();
    mocks.scope = 'owner-a:1';
    mocks.boundary = false;
    mocks.ingest.mockClear();
    mocks.start.mockClear();
    registerScreenshotComposeIpc(mocks.start);
    mocks.ingest.mockResolvedValue({ url: 'media:a', filename: 'a.png' });
  });
  afterEach(() => {
    take();
    vi.useRealTimers();
  });
  it('does not replay an automatic action when the main window opens much later', async () => {
    await handOffScreenshotToTask(image, 'translate');
    await vi.advanceTimersByTimeAsync(30_001);
    expect(take()).toBeNull();
  });
  it('only lets the main frame take a request once', async () => {
    await handOffScreenshotToTask(image, 'ask');
    expect(mocks.handlers.get(C.TAKE)!({ ...event, senderFrame: {} })).toBeNull();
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
    const start = (sender: unknown, payload: unknown) => mocks.handlers.get(C.START)!(sender, payload);
    expect(start({ ...event, senderFrame: {} }, { draftKey: 'task-a' })).toBe(false);
    expect(start(event, { draftKey: 'x'.repeat(257) })).toBe(false);
    expect(start(event, { draftKey: '' })).toBe(false);
    expect(start(event, 'task-a')).toBe(false);
    expect(mocks.start).not.toHaveBeenCalled();
    expect(start(event, { draftKey: 'task-a', extra: true })).toBe(true);
    expect(mocks.start).toHaveBeenCalledWith({ draftKey: 'task-a' });
    expect(start(event, { draftKey: 'task-a', hideCurrentWindow: true })).toBe(true);
    expect(mocks.start).toHaveBeenLastCalledWith({ draftKey: 'task-a' }, mocks.main);
    await handOffScreenshotToTask(image, 'attach', mocks.scope, undefined, { draftKey: 'task-a' });
    expect(take()).toMatchObject({ action: 'attach', target: { draftKey: 'task-a' }, url: 'media:a' });
  });
});
