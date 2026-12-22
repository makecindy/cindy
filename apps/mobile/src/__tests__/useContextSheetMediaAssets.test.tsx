// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const platform = vi.hoisted(() => ({ os: 'ios' }));
const mediaLibrary = vi.hoisted(() => ({
  listeners: new Set<() => void>(),
  getAssetsAsync: vi.fn(),
  getPermissionsAsync: vi.fn(),
}));

vi.mock('react-native', () => ({
  Linking: { openSettings: vi.fn() },
  Platform: { get OS() { return platform.os; } },
}));
vi.mock('expo-media-library/legacy', () => ({
  addListener: (listener: () => void) => {
    mediaLibrary.listeners.add(listener);
    return { remove: () => mediaLibrary.listeners.delete(listener) };
  },
  getAssetsAsync: mediaLibrary.getAssetsAsync,
  getPermissionsAsync: mediaLibrary.getPermissionsAsync,
  MediaType: { photo: 'photo' },
  SortBy: { creationTime: 'creationTime' },
}));
vi.mock('expo-image-manipulator', () => ({
  ImageManipulator: { manipulate: vi.fn() },
  SaveFormat: { JPEG: 'jpeg' },
}));
vi.mock('@/i18n', () => ({
  i18n: { t: (key: string) => key },
}));

import { useContextSheetMediaAssets } from '@/session/useContextSheetMediaAssets';

const LIBRARY_SIZE = 24;
const library = Array.from({ length: LIBRARY_SIZE }, (_, index) => ({
  id: `asset-${index}`,
  filename: `IMG_${index}.HEIC`,
  uri: `ph://asset-${index}`,
  width: 4032,
  height: 3024,
}));

function failNextRead(call: 'getPermissionsAsync' | 'getAssetsAsync') {
  mediaLibrary[call].mockRejectedValueOnce(new Error('Photo library unavailable'));
}

beforeEach(() => {
  platform.os = 'ios';
  mediaLibrary.getAssetsAsync.mockReset();
  mediaLibrary.getPermissionsAsync.mockReset();
  mediaLibrary.getPermissionsAsync.mockResolvedValue({ granted: true, accessPrivileges: 'all' });
});

afterEach(() => {
  cleanup();
  expect(mediaLibrary.listeners.size).toBe(0);
});

const notifyLibraryChanged = () => act(async () => mediaLibrary.listeners.forEach((listener) => listener()));

describe('useContextSheetMediaAssets', () => {
  it.each([
    ['getPermissionsAsync'],
    ['getAssetsAsync'],
  ] as const)('已就绪的照片条在 %s 重新读取失败后保留缓存的 24 张', async (failing) => {
    mediaLibrary.getAssetsAsync.mockResolvedValueOnce({ assets: library });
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
    ['getAssetsAsync'],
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
    mediaLibrary.getAssetsAsync.mockResolvedValueOnce({ assets: library.slice(2, 3) });
    const { result } = renderHook(() => useContextSheetMediaAssets({ enabled: true, kind: 'recent' }));
    await act(async () => {});
    expect(result.current.assets).toEqual(library.slice(2, 3));

    mediaLibrary.getAssetsAsync.mockResolvedValueOnce({ assets: library.slice(0, 3) });
    await notifyLibraryChanged();
    expect(result.current.assets).toEqual(library.slice(0, 3));

    mediaLibrary.getAssetsAsync.mockResolvedValueOnce({ assets: library.slice(1, 2) });
    await notifyLibraryChanged();
    expect(result.current.assets).toEqual(library.slice(1, 2));
    expect(mediaLibrary.getAssetsAsync).toHaveBeenCalledTimes(3);
  });

  it('读取期间连续到达的相册变化合并成一次补读，并以最新结果为准', async () => {
    mediaLibrary.getAssetsAsync.mockResolvedValueOnce({ assets: [] });
    const { result } = renderHook(() => useContextSheetMediaAssets({ enabled: true, kind: 'recent' }));
    await act(async () => {});

    let finishRead!: (page: { assets: typeof library }) => void;
    mediaLibrary.getAssetsAsync.mockReturnValueOnce(new Promise((resolve) => { finishRead = resolve; }));
    for (let change = 0; change < 5; change += 1) await notifyLibraryChanged();
    expect(mediaLibrary.getAssetsAsync).toHaveBeenCalledTimes(2);

    mediaLibrary.getAssetsAsync.mockResolvedValueOnce({ assets: library });
    await act(async () => { finishRead({ assets: library.slice(0, 1) }); });
    expect(result.current.assets).toEqual(library);
    expect(mediaLibrary.getAssetsAsync).toHaveBeenCalledTimes(3);
  });

  it('只在面板打开期间监听相册变化', async () => {
    mediaLibrary.getAssetsAsync.mockResolvedValue({ assets: library });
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
    expect(mediaLibrary.getAssetsAsync).not.toHaveBeenCalled();
  });
});
