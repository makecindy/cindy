import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-native', () => ({
  DevSettings: { addMenuItem: vi.fn(), reload: vi.fn() },
}));
vi.mock('@/session/mobileSessionMessageCache', () => ({
  clearCachedSessionMessages: vi.fn().mockResolvedValue(undefined),
}));

async function loadFresh(dev: boolean) {
  vi.resetModules();
  (globalThis as unknown as { __DEV__: boolean }).__DEV__ = dev;
  const rn = await import('react-native');
  const messageCache = await import('@/session/mobileSessionMessageCache');
  const mod = await import('@/debug/devCacheMenu');
  return {
    addMenuItem: vi.mocked(rn.DevSettings.addMenuItem),
    reload: vi.mocked(rn.DevSettings.reload),
    clearCachedSessionMessages: vi.mocked(messageCache.clearCachedSessionMessages),
    registerDevCacheMenu: mod.registerDevCacheMenu,
  };
}

const flushMicrotasks = () => new Promise((r) => setTimeout(r, 0));

describe('registerDevCacheMenu (dev-only debug entry — runtime gate)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });
  afterEach(() => {
    delete (globalThis as unknown as { __DEV__?: boolean }).__DEV__;
  });

  it('is unreachable in production: __DEV__=false → addMenuItem is never called', async () => {
    const { addMenuItem, registerDevCacheMenu } = await loadFresh(false);
    registerDevCacheMenu();
    expect(addMenuItem).not.toHaveBeenCalled();
  });

  it('registers exactly once in dev, and re-invoking (Fast-Refresh) does not register again', async () => {
    const { addMenuItem, registerDevCacheMenu } = await loadFresh(true);
    registerDevCacheMenu();
    registerDevCacheMenu();
    registerDevCacheMenu();
    expect(addMenuItem).toHaveBeenCalledTimes(1);
    expect(addMenuItem).toHaveBeenCalledWith('🧹 Clear session caches & reload', expect.any(Function));
  });

  it('the registered handler clears both caches then reloads', async () => {
    const {
      addMenuItem,
      reload,
      clearCachedSessionMessages,
      registerDevCacheMenu,
    } = await loadFresh(true);
    registerDevCacheMenu();
    const handler = addMenuItem.mock.calls[0][1] as () => void;
    handler();
    await flushMicrotasks();
    expect(clearCachedSessionMessages).toHaveBeenCalledTimes(1);
    expect(reload).toHaveBeenCalledTimes(1);
  });
});
