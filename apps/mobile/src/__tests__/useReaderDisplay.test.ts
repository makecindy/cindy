// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const storage = vi.hoisted(() => ({
  getItem: vi.fn<(key: string) => Promise<string | null>>(),
  setItem: vi.fn(async (_key: string, _value: string): Promise<void> => undefined),
  removeItem: vi.fn(async () => undefined),
}));
vi.mock('@react-native-async-storage/async-storage', () => ({ default: storage }));

const KEY = 'cindy.mobile.reader-display.v1';
let root: Root;
let host: HTMLElement;

async function restartApp() {
  // reset-modules: 模拟 App 重启后首次读取已保存的阅读选项
  vi.resetModules();
  const store = await import('@/session/useReaderDisplay');
  const Probe = () => createElement('p', null, JSON.stringify(store.useReaderDisplay().display));
  await act(async () => root.render(createElement(Probe)));
  return { store, shown: () => JSON.parse(host.textContent!) as unknown };
}

describe('mobile reader display store', () => {
  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.clearAllMocks();
    host = document.createElement('div');
    root = createRoot(host);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  });

  it('restores the saved choice', async () => {
    const saved = { fontScale: 1.5, lineSpacing: 'loose', palette: 'green' };
    storage.getItem.mockResolvedValue(JSON.stringify(saved));
    const { shown } = await restartApp();
    expect(shown()).toEqual(saved);
  });

  it('keeps a choice made before the saved one finishes loading', async () => {
    let finish!: (value: string) => void;
    storage.getItem.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    const { store, shown } = await restartApp();
    await act(async () => { await store.updateReaderDisplay({ palette: 'night' }); });
    await act(async () => finish(JSON.stringify({ palette: 'sepia' })));
    expect(shown()).toMatchObject({ palette: 'night' });
    expect(storage.setItem).toHaveBeenCalledWith(KEY, JSON.stringify({ fontScale: 1, lineSpacing: 'standard', palette: 'night' }));
  });

  it('clears storage when everything is back to default', async () => {
    storage.getItem.mockResolvedValue(JSON.stringify({ palette: 'sepia' }));
    const { store } = await restartApp();
    await act(async () => { await store.updateReaderDisplay({ palette: 'theme' }); });
    expect(storage.removeItem).toHaveBeenCalledWith(KEY);
  });

  it('keeps the choice on screen and leaves a diagnostic when saving fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    storage.getItem.mockResolvedValue(null);
    storage.setItem.mockRejectedValueOnce(new Error('disk full')).mockRejectedValueOnce(new Error('disk full'));
    const { store, shown } = await restartApp();
    await act(async () => { await store.updateReaderDisplay({ palette: 'night' }); });
    await act(async () => { await store.updateReaderDisplay({ palette: 'sepia' }); });
    expect(shown()).toMatchObject({ palette: 'sepia' });
    expect(warn).toHaveBeenCalledExactlyOnceWith('[reader-display] reader display write failed (Error)');
    warn.mockRestore();
  });
});
