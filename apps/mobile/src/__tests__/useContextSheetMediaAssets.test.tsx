// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const platform = vi.hoisted(() => ({ os: 'ios' }));
const mediaLibrary = vi.hoisted(() => ({
  getAssetsAsync: vi.fn(),
  getPermissionsAsync: vi.fn(),
}));

vi.mock('react-native', () => ({
  Linking: { openSettings: vi.fn() },
  Platform: { get OS() { return platform.os; } },
}));
vi.mock('expo-media-library/legacy', () => ({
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
});
