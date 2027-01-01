// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const platform = vi.hoisted(() => ({ os: 'ios' }));
const mediaLibrary = vi.hoisted(() => ({
  listeners: new Set<() => void>(),
  exeForMetadata: vi.fn(),
  getPermissionsAsync: vi.fn(),
  requestPermissionsAsync: vi.fn(),
  openSettings: vi.fn(),
}));
const foreground = vi.hoisted(() => ({
  listeners: new Set<(state: string) => void>(),
}));

vi.mock('react-native', () => ({
  Linking: { openSettings: mediaLibrary.openSettings },
  Platform: { get OS() { return platform.os; } },
}));
vi.mock('@/platform/appForegroundState', () => ({
  subscribeAppForegroundState: (listener: (state: string) => void) => {
    foreground.listeners.add(listener);
    return { remove: () => foreground.listeners.delete(listener) };
  },
}));
vi.mock('expo-media-library', () => ({
  AssetField: {},
  MediaSubtype: {},
  MediaType: {},
  Query: class {
    contains() { return this; }
    eq() { return this; }
    limit() { return this; }
    orderBy() { return this; }
    exeForMetadata() { return mediaLibrary.exeForMetadata(); }
  },
}));
vi.mock('expo-media-library/legacy', () => ({
  addListener: (listener: () => void) => {
    mediaLibrary.listeners.add(listener);
    return { remove: () => mediaLibrary.listeners.delete(listener) };
  },
  getPermissionsAsync: mediaLibrary.getPermissionsAsync,
  requestPermissionsAsync: mediaLibrary.requestPermissionsAsync,
}));
vi.mock('expo-image-manipulator', () => ({
  ImageManipulator: { manipulate: vi.fn() },
  SaveFormat: { JPEG: 'jpeg' },
}));
vi.mock('@/i18n', () => ({
  i18n: { t: (key: string) => key },
}));

import { prefetchContextSheetMediaAssets, useContextSheetMediaAssets } from '@/session/useContextSheetMediaAssets';

const LIBRARY_SIZE = 24;
const library = Array.from({ length: LIBRARY_SIZE }, (_, index) => ({
  id: `asset-${index}`,
  filename: `IMG_${index}.HEIC`,
  uri: `ph://asset-${index}`,
  width: 4032,
  height: 3024,
}));
const found = (assets: typeof library) => assets.map(({ uri, ...asset }) => ({ ...asset, id: uri }));

function failNextRead(call: 'getPermissionsAsync' | 'exeForMetadata') {
  mediaLibrary[call].mockRejectedValueOnce(new Error('Photo library unavailable'));
}

beforeEach(() => {
  platform.os = 'ios';
  foreground.listeners.clear();
  mediaLibrary.exeForMetadata.mockReset();
  mediaLibrary.getPermissionsAsync.mockReset();
  mediaLibrary.requestPermissionsAsync.mockReset();
  mediaLibrary.openSettings.mockReset();
  mediaLibrary.getPermissionsAsync.mockResolvedValue({ granted: true, accessPrivileges: 'all' });
});

afterEach(() => {
  cleanup();
  expect(foreground.listeners.size).toBe(0);
  expect(mediaLibrary.listeners.size).toBe(0);
});

const notifyLibraryChanged = () => act(async () => mediaLibrary.listeners.forEach((listener) => listener()));
const returnToForeground = () => act(async () => foreground.listeners.forEach((listener) => listener('active')));

describe('useContextSheetMediaAssets', () => {
  it.each([
    ['getPermissionsAsync'],
    ['exeForMetadata'],
  ] as const)('已就绪的照片条在 %s 重新读取失败后保留缓存的 24 张', async (failing) => {
    mediaLibrary.exeForMetadata.mockResolvedValueOnce(found(library));
    const first = renderHook(() => useContextSheetMediaAssets({ enabled: true, kind: 'recent' }));
    await act(async () => {});
    expect(first.result.current.status).toBe('ready');
    expect(first.result.current.assets).toEqual(library);
    first.unmount();

    failNextRead(failing);
    const second = renderHook(() => useContextSheetMediaAssets({ enabled: true, kind: 'recent' }));
    expect(second.result.current.status).toBe('ready');
    await act(async () => {});
    expect(mediaLibrary[failing]).toHaveBeenCalledTimes(2);
    expect(second.result.current.status).toBe('ready');
    expect(second.result.current.assets).toHaveLength(LIBRARY_SIZE);
  });

  it.each([
    ['getPermissionsAsync'],
    ['exeForMetadata'],
  ] as const)('首次读取在 %s 失败时仍是 unavailable 且没有资产', async (failing) => {
    failNextRead(failing);
    const { result } = renderHook(() => useContextSheetMediaAssets({ enabled: true, kind: 'screenshots' }));
    expect(result.current.status).toBe('idle');
    await act(async () => {});
    expect(mediaLibrary[failing]).toHaveBeenCalledOnce();
    expect(result.current.status).toBe('unavailable');
    expect(result.current.assets).toEqual([]);
  });

  it('面板保持打开时，新授权的照片立即出现，取消授权的照片立即消失', async () => {
    mediaLibrary.getPermissionsAsync.mockResolvedValue({ granted: true, accessPrivileges: 'limited' });
    mediaLibrary.exeForMetadata.mockResolvedValueOnce(found(library.slice(2, 3)));
    const { result } = renderHook(() => useContextSheetMediaAssets({ enabled: true, kind: 'recent' }));
    await act(async () => {});
    expect(result.current.assets).toEqual(library.slice(2, 3));

    mediaLibrary.exeForMetadata.mockResolvedValueOnce(found(library.slice(0, 3)));
    await notifyLibraryChanged();
    expect(result.current.assets).toEqual(library.slice(0, 3));

    mediaLibrary.exeForMetadata.mockResolvedValueOnce(found(library.slice(1, 2)));
    await notifyLibraryChanged();
    expect(result.current.assets).toEqual(library.slice(1, 2));
    expect(mediaLibrary.exeForMetadata).toHaveBeenCalledTimes(3);
  });

  it('读取期间连续到达的相册变化合并成一次补读，并以最新结果为准', async () => {
    mediaLibrary.exeForMetadata.mockResolvedValueOnce([]);
    const { result } = renderHook(() => useContextSheetMediaAssets({ enabled: true, kind: 'recent' }));
    await act(async () => {});

    let finishRead!: (assets: ReturnType<typeof found>) => void;
    mediaLibrary.exeForMetadata.mockReturnValueOnce(new Promise((resolve) => { finishRead = resolve; }));
    for (let change = 0; change < 5; change += 1) await notifyLibraryChanged();
    expect(mediaLibrary.exeForMetadata).toHaveBeenCalledTimes(2);

    mediaLibrary.exeForMetadata.mockResolvedValueOnce(found(library));
    await act(async () => { finishRead(found(library.slice(0, 1))); });
    expect(result.current.assets).toEqual(library);
    expect(mediaLibrary.exeForMetadata).toHaveBeenCalledTimes(3);
  });

  it('面板关着时预取到的新照片，再打开的第一帧就能看到', async () => {
    mediaLibrary.exeForMetadata.mockResolvedValueOnce(found(library.slice(1)));
    const strip = renderHook(({ enabled }) => useContextSheetMediaAssets({ enabled, kind: 'recent' }), {
      initialProps: { enabled: true },
    });
    await act(async () => {});
    strip.rerender({ enabled: false });
    expect(strip.result.current.assets).toEqual(library.slice(1));

    mediaLibrary.exeForMetadata.mockResolvedValueOnce(found(library));
    await act(() => prefetchContextSheetMediaAssets('recent'));
    mediaLibrary.exeForMetadata.mockReturnValueOnce(new Promise(() => {}));
    strip.rerender({ enabled: true });
    expect(strip.result.current.status).toBe('ready');
    expect(strip.result.current.assets).toEqual(library);
  });

  it('较早开始却更晚返回的预取不会盖掉面板刚读到的新照片', async () => {
    let finishPrefetch!: (assets: ReturnType<typeof found>) => void;
    mediaLibrary.exeForMetadata.mockReturnValueOnce(new Promise((resolve) => { finishPrefetch = resolve; }));
    const prefetching = prefetchContextSheetMediaAssets('recent');
    await act(async () => {});

    mediaLibrary.exeForMetadata.mockResolvedValueOnce(found(library));
    const { result } = renderHook(() => useContextSheetMediaAssets({ enabled: true, kind: 'recent' }));
    await act(async () => {});
    await act(async () => {
      finishPrefetch(found(library.slice(1)));
      await prefetching;
    });
    expect(result.current.assets).toEqual(library);
  });

  it('授权被收回后，缓存的照片不会因之后的读取失败重新出现', async () => {
    mediaLibrary.exeForMetadata.mockResolvedValueOnce(found(library));
    const { result } = renderHook(() => useContextSheetMediaAssets({ enabled: true, kind: 'recent' }));
    await act(async () => {});
    expect(result.current.assets).toEqual(library);

    mediaLibrary.getPermissionsAsync.mockResolvedValueOnce({ granted: false, canAskAgain: false });
    await act(() => prefetchContextSheetMediaAssets('recent'));
    expect(result.current.assets).toEqual([]);

    failNextRead('getPermissionsAsync');
    await notifyLibraryChanged();
    await act(async () => { result.current.requestPermission(); });
    expect(result.current.status).not.toBe('ready');
    expect(result.current.assets).toEqual([]);
  });

  it('照片条打开期间授权被收回时，切到未授权提示而不是空白', async () => {
    mediaLibrary.exeForMetadata.mockResolvedValueOnce(found(library));
    const { result } = renderHook(() => useContextSheetMediaAssets({ enabled: true, kind: 'recent' }));
    await act(async () => {});
    expect(result.current.status).toBe('ready');

    mediaLibrary.getPermissionsAsync.mockResolvedValueOnce({ granted: false, canAskAgain: false });
    await act(() => prefetchContextSheetMediaAssets('recent'));
    expect(result.current.status).toBe('denied');
  });

  it('较早开始的未授权预取不会清掉之后授权读到的照片，较早的查询也不会写回已收回授权的照片', async () => {
    let denyPrefetch!: (permission: { granted: boolean; canAskAgain: boolean }) => void;
    mediaLibrary.getPermissionsAsync.mockReturnValueOnce(new Promise((resolve) => { denyPrefetch = resolve; }));
    const prefetching = prefetchContextSheetMediaAssets('recent');

    mediaLibrary.exeForMetadata.mockResolvedValueOnce(found(library));
    const { result } = renderHook(() => useContextSheetMediaAssets({ enabled: true, kind: 'recent' }));
    await act(async () => {});
    await act(async () => {
      denyPrefetch({ granted: false, canAskAgain: false });
      await prefetching;
    });
    expect(result.current.assets).toEqual(library);

    let finishOldQuery!: (assets: ReturnType<typeof found>) => void;
    mediaLibrary.exeForMetadata.mockReturnValueOnce(new Promise((resolve) => { finishOldQuery = resolve; }));
    const oldPrefetch = prefetchContextSheetMediaAssets('recent');
    await act(async () => {});
    mediaLibrary.getPermissionsAsync.mockResolvedValueOnce({ granted: false, canAskAgain: false });
    await act(() => prefetchContextSheetMediaAssets('recent'));
    await act(async () => {
      finishOldQuery(found(library.slice(1)));
      await oldPrefetch;
    });
    expect(result.current.assets).toEqual([]);
  });

  it('系统授权弹窗期间的未授权预取，不会擦掉弹窗确认后读到的照片', async () => {
    mediaLibrary.getPermissionsAsync.mockResolvedValue({ granted: false, canAskAgain: true });
    let answerPrompt!: (permission: { granted: boolean; accessPrivileges: string }) => void;
    mediaLibrary.requestPermissionsAsync.mockReturnValueOnce(new Promise((resolve) => { answerPrompt = resolve; }));
    const { result } = renderHook(() => useContextSheetMediaAssets({ enabled: true, kind: 'recent' }));
    await act(async () => {});

    await act(() => prefetchContextSheetMediaAssets('recent'));
    mediaLibrary.exeForMetadata.mockResolvedValueOnce(found(library));
    await act(async () => { answerPrompt({ granted: true, accessPrivileges: 'all' }); });
    expect(result.current.status).toBe('ready');
    expect(result.current.assets).toEqual(library);
  });

  it('读取失败后，同一条照片条之后被别处刷新成功时恢复显示', async () => {
    failNextRead('exeForMetadata');
    const { result } = renderHook(() => useContextSheetMediaAssets({ enabled: true, kind: 'screenshots' }));
    await act(async () => {});
    expect(result.current.status).toBe('unavailable');

    mediaLibrary.exeForMetadata.mockResolvedValueOnce(found(library));
    await act(() => prefetchContextSheetMediaAssets('screenshots'));
    expect(result.current.status).toBe('ready');
    expect(result.current.assets).toEqual(library);
  });

  it('只在面板打开期间监听相册变化', async () => {
    mediaLibrary.exeForMetadata.mockResolvedValue(found(library));
    const strip = renderHook(({ enabled }) => useContextSheetMediaAssets({ enabled, kind: 'recent' }), {
      initialProps: { enabled: true },
    });
    await act(async () => {});
    expect(mediaLibrary.listeners.size).toBe(1);
    strip.rerender({ enabled: false });
    expect(mediaLibrary.listeners.size).toBe(0);
    strip.rerender({ enabled: true });
    await act(async () => {});
    expect(mediaLibrary.listeners.size).toBe(1);
  });

  it.each([
    ['未授权', 'ios', 'denied'],
    ['Android', 'android', 'unavailable'],
  ] as const)('%s时不监听相册，避免额外触发系统权限提醒', async (_label, os, status) => {
    platform.os = os;
    mediaLibrary.getPermissionsAsync.mockResolvedValue({ granted: false, canAskAgain: false });
    const { result } = renderHook(() => useContextSheetMediaAssets({ enabled: true, kind: 'screenshots' }));
    await act(async () => {});
    expect(result.current.status).toBe(status);
    expect(mediaLibrary.listeners.size).toBe(0);
    expect(mediaLibrary.exeForMetadata).not.toHaveBeenCalled();
  });

  it.each(['disable', 'unmount'] as const)('结束最近照片读取后，迟到结果不能覆盖刚确认的空相册：%s', async (end) => {
    let finishOlderRead!: (value: ReturnType<typeof found>) => void;
    mediaLibrary.exeForMetadata.mockReturnValueOnce(new Promise((resolve) => { finishOlderRead = resolve; }));
    const older = renderHook(({ enabled }) => useContextSheetMediaAssets({ enabled, kind: 'recent' }), {
      initialProps: { enabled: true },
    });
    await act(async () => {});
    expect(mediaLibrary.exeForMetadata).toHaveBeenCalledTimes(1);
    if (end === 'unmount') older.unmount();
    else older.rerender({ enabled: false });

    mediaLibrary.exeForMetadata.mockResolvedValueOnce([]);
    const latest = renderHook(() => useContextSheetMediaAssets({ enabled: true, kind: 'recent' }));
    await act(async () => {});
    expect(latest.result.current.status).toBe('ready');
    expect(latest.result.current.assets).toEqual([]);

    await act(async () => { finishOlderRead(found(library)); });
    expect(latest.result.current.assets).toEqual([]);
    latest.unmount();

    failNextRead('exeForMetadata');
    const reopened = renderHook(() => useContextSheetMediaAssets({ enabled: true, kind: 'recent' }));
    await act(async () => {});
    expect(mediaLibrary.exeForMetadata).toHaveBeenCalledTimes(3);
    expect(reopened.result.current.assets).toEqual([]);
  });

  it('关闭照片条后，迟到的自动权限检查不触发系统权限请求', async () => {
    let finishCheck!: (permission: { granted: boolean; canAskAgain: boolean }) => void;
    mediaLibrary.getPermissionsAsync.mockReturnValueOnce(new Promise((resolve) => { finishCheck = resolve; }));
    mediaLibrary.requestPermissionsAsync.mockResolvedValueOnce({ granted: false, canAskAgain: false });
    const strip = renderHook(({ enabled }) => useContextSheetMediaAssets({ enabled, kind: 'recent' }), {
      initialProps: { enabled: true },
    });
    await act(async () => {});
    strip.rerender({ enabled: false });
    await act(async () => { finishCheck({ granted: false, canAskAgain: true }); });
    expect(mediaLibrary.requestPermissionsAsync).not.toHaveBeenCalled();
    expect(mediaLibrary.exeForMetadata).not.toHaveBeenCalled();
  });

  it.each([
    ['disable', { granted: true, canAskAgain: false }],
    ['unmount', { granted: true, canAskAgain: false }],
    ['unmount', { granted: false, canAskAgain: false }],
  ] as const)('结束照片条后，迟到的手动权限检查不刷新相册或打开设置：%s %j', async (end, result) => {
    let finishCheck!: (permission: { granted: boolean; canAskAgain: boolean }) => void;
    mediaLibrary.getPermissionsAsync.mockResolvedValueOnce({ granted: false, canAskAgain: false })
      .mockReturnValueOnce(new Promise((resolve) => { finishCheck = resolve; }));
    mediaLibrary.exeForMetadata.mockResolvedValue(found(library));
    const strip = renderHook(({ enabled }) => useContextSheetMediaAssets({ enabled, kind: 'recent' }), {
      initialProps: { enabled: true },
    });
    await act(async () => {});
    expect(strip.result.current.status).toBe('denied');
    const requestPermission = strip.result.current.requestPermission;
    act(requestPermission);
    expect(mediaLibrary.getPermissionsAsync).toHaveBeenCalledTimes(2);

    if (end === 'unmount') strip.unmount();
    else strip.rerender({ enabled: false });
    await act(async () => { finishCheck(result); });
    expect(mediaLibrary.getPermissionsAsync).toHaveBeenCalledTimes(2);
    expect(mediaLibrary.exeForMetadata).not.toHaveBeenCalled();
    expect(mediaLibrary.openSettings).not.toHaveBeenCalled();
    act(requestPermission);
    expect(mediaLibrary.getPermissionsAsync).toHaveBeenCalledTimes(2);
  });

  it('仍在使用的照片条允许用户请求系统权限，并读出刚授权的照片', async () => {
    const canAsk = { granted: false, canAskAgain: true };
    mediaLibrary.getPermissionsAsync.mockResolvedValueOnce({ granted: false, canAskAgain: false })
      .mockResolvedValueOnce(canAsk).mockResolvedValueOnce(canAsk);
    mediaLibrary.requestPermissionsAsync.mockResolvedValueOnce({ granted: true, accessPrivileges: 'all' });
    mediaLibrary.exeForMetadata.mockResolvedValueOnce(found(library));
    const strip = renderHook(() => useContextSheetMediaAssets({ enabled: true, kind: 'recent' }));
    await act(async () => {});
    expect(strip.result.current.status).toBe('denied');
    await act(async () => { strip.result.current.requestPermission(); });
    expect(mediaLibrary.requestPermissionsAsync).toHaveBeenCalledExactlyOnceWith(false, ['photo']);
    expect(mediaLibrary.exeForMetadata).toHaveBeenCalledOnce();
    expect(strip.result.current.assets).toEqual(library);
    expect(strip.result.current.status).toBe('ready');
  });

  it('照片条仍打开且系统不再询问时，允许用户打开系统设置', async () => {
    mediaLibrary.getPermissionsAsync.mockResolvedValue({ granted: false, canAskAgain: false });
    const strip = renderHook(() => useContextSheetMediaAssets({ enabled: true, kind: 'recent' }));
    await act(async () => {});
    expect(strip.result.current.status).toBe('denied');
    await act(async () => { strip.result.current.requestPermission(); });
    expect(mediaLibrary.openSettings).toHaveBeenCalledOnce();
    expect(mediaLibrary.requestPermissionsAsync).not.toHaveBeenCalled();
    expect(mediaLibrary.exeForMetadata).not.toHaveBeenCalled();
  });

  it.each([
    ['完全访问', { granted: true, accessPrivileges: 'all' }],
    ['部分照片', { granted: true, accessPrivileges: 'limited' }],
  ] as const)('去系统设置恢复%s后回到仍打开的面板，照片条立即显示照片', async (_label, permission) => {
    mediaLibrary.getPermissionsAsync.mockResolvedValue({ granted: false, canAskAgain: false });
    const { result } = renderHook(() => useContextSheetMediaAssets({ enabled: true, kind: 'recent' }));
    await act(async () => {});
    expect(result.current.status).toBe('denied');
    await act(async () => { result.current.requestPermission(); });
    expect(mediaLibrary.openSettings).toHaveBeenCalledOnce();

    mediaLibrary.getPermissionsAsync.mockResolvedValue(permission);
    mediaLibrary.exeForMetadata.mockResolvedValueOnce(found(library));
    await returnToForeground();
    expect(result.current.assets).toEqual(library);
    expect(result.current.status).toBe('ready');
    expect(mediaLibrary.requestPermissionsAsync).not.toHaveBeenCalled();
  });

  it('系统授权弹窗关闭时回到前台，不打断正在等待的授权结果', async () => {
    const denied = { granted: false, canAskAgain: false };
    const canAsk = { granted: false, canAskAgain: true };
    mediaLibrary.getPermissionsAsync.mockResolvedValueOnce(denied)
      .mockResolvedValueOnce(canAsk)
      .mockResolvedValueOnce(canAsk);
    let answerPrompt!: (permission: { granted: boolean; accessPrivileges: string }) => void;
    mediaLibrary.requestPermissionsAsync.mockReturnValueOnce(new Promise((resolve) => { answerPrompt = resolve; }));
    const { result } = renderHook(() => useContextSheetMediaAssets({ enabled: true, kind: 'recent' }));
    await act(async () => {});
    expect(result.current.status).toBe('denied');
    await act(async () => { result.current.requestPermission(); });
    expect(mediaLibrary.requestPermissionsAsync).toHaveBeenCalledOnce();

    await returnToForeground();
    expect(mediaLibrary.exeForMetadata).not.toHaveBeenCalled();
    mediaLibrary.exeForMetadata.mockResolvedValueOnce(found(library));
    await act(async () => { answerPrompt({ granted: true, accessPrivileges: 'all' }); });
    expect(result.current.status).toBe('ready');
    expect(result.current.assets).toEqual(library);
  });

  it('切换读取类别后，旧照片条的权限回调不触发额外检查', async () => {
    mediaLibrary.getPermissionsAsync.mockResolvedValueOnce({ granted: false, canAskAgain: false });
    mediaLibrary.exeForMetadata.mockResolvedValueOnce([]);
    const strip = renderHook((input) => useContextSheetMediaAssets(input), {
      initialProps: { enabled: true, kind: 'recent' as 'recent' | 'screenshots' },
    });
    await act(async () => {});
    expect(strip.result.current.status).toBe('denied');
    const olderPermission = strip.result.current.requestPermission;
    strip.rerender({ enabled: true, kind: 'screenshots' });
    await act(async () => {});
    expect(strip.result.current.status).toBe('ready');
    await act(async () => { olderPermission(); });
    expect(mediaLibrary.getPermissionsAsync).toHaveBeenCalledTimes(2);
    expect(mediaLibrary.exeForMetadata).toHaveBeenCalledOnce();
  });

  it('关闭面板后，监听器已经开始的读取不能写入共享缓存或重新发起补读', async () => {
    mediaLibrary.exeForMetadata.mockResolvedValueOnce(found(library.slice(0, 1)));
    const strip = renderHook(({ enabled }) => useContextSheetMediaAssets({ enabled, kind: 'recent' }), {
      initialProps: { enabled: true },
    });
    await act(async () => {});
    let finishRead!: (assets: ReturnType<typeof found>) => void;
    mediaLibrary.exeForMetadata.mockReturnValueOnce(new Promise((resolve) => { finishRead = resolve; }));
    await notifyLibraryChanged();
    await notifyLibraryChanged();
    expect(mediaLibrary.exeForMetadata).toHaveBeenCalledTimes(2);
    strip.rerender({ enabled: false });
    expect(mediaLibrary.listeners.size).toBe(0);
    await act(async () => { finishRead(found(library.slice(1, 2))); });
    expect(mediaLibrary.exeForMetadata).toHaveBeenCalledTimes(2);
    mediaLibrary.exeForMetadata.mockReturnValueOnce(new Promise(() => {}));
    strip.rerender({ enabled: true });
    expect(strip.result.current.assets).toEqual(library.slice(0, 1));
  });

  it('即使旧原生变化回调在面板重新打开后才送达，它也不能再次读取相册', async () => {
    mediaLibrary.exeForMetadata.mockResolvedValue(found(library));
    const strip = renderHook(({ enabled }) => useContextSheetMediaAssets({ enabled, kind: 'recent' }), {
      initialProps: { enabled: true },
    });
    await act(async () => {});
    const [deliverOldChange] = mediaLibrary.listeners;
    strip.rerender({ enabled: false });
    strip.rerender({ enabled: true });
    await act(async () => {});
    expect(mediaLibrary.listeners.has(deliverOldChange)).toBe(false);
    await act(async () => { deliverOldChange(); });
    expect(mediaLibrary.getPermissionsAsync).toHaveBeenCalledTimes(2);
    expect(mediaLibrary.exeForMetadata).toHaveBeenCalledTimes(2);
    await notifyLibraryChanged();
    expect(mediaLibrary.exeForMetadata).toHaveBeenCalledTimes(3);
  });
});
