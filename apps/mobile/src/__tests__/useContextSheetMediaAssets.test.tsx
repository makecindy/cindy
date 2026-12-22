// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const platform = vi.hoisted(() => ({ os: 'ios' }));
const mediaLibrary = vi.hoisted(() => ({
  getAssetsAsync: vi.fn(),
  getPermissionsAsync: vi.fn(),
  requestPermissionsAsync: vi.fn(),
  openSettings: vi.fn(),
}));

vi.mock('react-native', () => ({
  Linking: { openSettings: mediaLibrary.openSettings },
  Platform: { get OS() { return platform.os; } },
}));
vi.mock('expo-media-library/legacy', () => ({
  getAssetsAsync: mediaLibrary.getAssetsAsync,
  getPermissionsAsync: mediaLibrary.getPermissionsAsync,
  requestPermissionsAsync: mediaLibrary.requestPermissionsAsync,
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
  mediaLibrary.requestPermissionsAsync.mockReset();
  mediaLibrary.openSettings.mockReset();
  mediaLibrary.getPermissionsAsync.mockResolvedValue({ granted: true, accessPrivileges: 'all' });
});

afterEach(() => {
  cleanup();
});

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

  it.each(['disable', 'unmount'] as const)('结束最近照片读取后，迟到结果不能覆盖刚确认的空相册：%s', async (end) => {
    let finishOlderRead!: (value: { assets: typeof library }) => void;
    mediaLibrary.getAssetsAsync.mockReturnValueOnce(new Promise((resolve) => { finishOlderRead = resolve; }));
    const older = renderHook(({ enabled }) => useContextSheetMediaAssets({ enabled, kind: 'recent' }), {
      initialProps: { enabled: true },
    });
    await act(async () => {});
    expect(mediaLibrary.getAssetsAsync).toHaveBeenCalledTimes(1);
    if (end === 'unmount') older.unmount();
    else older.rerender({ enabled: false });

    mediaLibrary.getAssetsAsync.mockResolvedValueOnce({ assets: [] });
    const latest = renderHook(() => useContextSheetMediaAssets({ enabled: true, kind: 'recent' }));
    await act(async () => {});
    expect(latest.result.current.status).toBe('ready');
    expect(latest.result.current.assets).toEqual([]);

    await act(async () => { finishOlderRead({ assets: library }); });
    expect(latest.result.current.assets).toEqual([]);
    latest.unmount();

    failNextRead('getAssetsAsync');
    const reopened = renderHook(() => useContextSheetMediaAssets({ enabled: true, kind: 'recent' }));
    await act(async () => {});
    expect(mediaLibrary.getAssetsAsync).toHaveBeenCalledTimes(3);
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
    expect(mediaLibrary.getAssetsAsync).not.toHaveBeenCalled();
  });

  it.each([
    ['disable', { granted: true, canAskAgain: false }],
    ['unmount', { granted: true, canAskAgain: false }],
    ['unmount', { granted: false, canAskAgain: false }],
  ] as const)('结束照片条后，迟到的手动权限检查不刷新相册或打开设置：%s %j', async (end, result) => {
    let finishCheck!: (permission: { granted: boolean; canAskAgain: boolean }) => void;
    mediaLibrary.getPermissionsAsync.mockResolvedValueOnce({ granted: false, canAskAgain: false })
      .mockReturnValueOnce(new Promise((resolve) => { finishCheck = resolve; }));
    mediaLibrary.getAssetsAsync.mockResolvedValue({ assets: library });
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
    expect(mediaLibrary.getAssetsAsync).not.toHaveBeenCalled();
    expect(mediaLibrary.openSettings).not.toHaveBeenCalled();
    act(requestPermission);
    expect(mediaLibrary.getPermissionsAsync).toHaveBeenCalledTimes(2);
  });

  it('仍在使用的照片条允许用户请求系统权限，并读出刚授权的照片', async () => {
    const canAsk = { granted: false, canAskAgain: true };
    mediaLibrary.getPermissionsAsync.mockResolvedValueOnce({ granted: false, canAskAgain: false })
      .mockResolvedValueOnce(canAsk).mockResolvedValueOnce(canAsk);
    mediaLibrary.requestPermissionsAsync.mockResolvedValueOnce({ granted: true, accessPrivileges: 'all' });
    mediaLibrary.getAssetsAsync.mockResolvedValueOnce({ assets: library });
    const strip = renderHook(() => useContextSheetMediaAssets({ enabled: true, kind: 'recent' }));
    await act(async () => {});
    expect(strip.result.current.status).toBe('denied');
    await act(async () => { strip.result.current.requestPermission(); });
    expect(mediaLibrary.requestPermissionsAsync).toHaveBeenCalledExactlyOnceWith(false, ['photo']);
    expect(mediaLibrary.getAssetsAsync).toHaveBeenCalledOnce();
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
    expect(mediaLibrary.getAssetsAsync).not.toHaveBeenCalled();
  });

  it('切换读取类别后，旧照片条的权限回调不触发额外检查', async () => {
    mediaLibrary.getPermissionsAsync.mockResolvedValueOnce({ granted: false, canAskAgain: false });
    mediaLibrary.getAssetsAsync.mockResolvedValueOnce({ assets: [] });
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
    expect(mediaLibrary.getAssetsAsync).toHaveBeenCalledOnce();
  });
});
