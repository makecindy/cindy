// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import AsyncStorage from '@react-native-async-storage/async-storage';
import type { ImagePickerAsset } from 'expo-image-picker';
import { afterEach, expect, it, vi } from 'vitest';
import { useWallpaperAdjustment } from '@/settings/useWallpaperAdjustment';
import { WallpaperProvider } from '@/theme/WallpaperProvider';
import {
  companionWallpaperKey,
  useAppWallpaper,
  useBindCompanionWallpaper,
  useClearCompanionWallpaper,
  useCompanionWallpaper,
  useWallpaper,
  type CustomWallpaperFile,
} from '@/theme/wallpaper';

const storage = vi.hoisted(() => new Map<string, string>());
const discard = vi.hoisted(() => vi.fn(async (_id: string) => {}));
const cleaned = vi.hoisted(() => vi.fn(async (_keep?: string | Iterable<string>) => {}));
vi.mock('@/theme/customWallpaper', () => {
  const resolve = (file: CustomWallpaperFile) => ({
    ...file, imageUri: 'file:///docs/' + file.id + '/poster.jpg',
    videoUri: file.video ? 'file:///docs/' + file.id + '/loop.mp4' : null,
  });
  return {
    cleanUnusedCustomWallpapers: cleaned,
    prepareCustomWallpaper: async (asset: ImagePickerAsset) => resolve({
      id: (asset.fileName?.replace(/\.[^.]+$/, '') || asset.type || 'image'), width: 1200, height: 800, video: asset.type === 'video' ? 'mp4' : null,
    }),
    restoreCustomWallpaper: async (file: CustomWallpaperFile) => resolve(file),
    discardCustomWallpaper: discard,
  };
});
vi.mock('@react-native-async-storage/async-storage', () => ({ default: {
  getItem: vi.fn(async (key: string) => storage.get(key) ?? null),
  setItem: vi.fn(async (key: string, value: string) => { storage.set(key, value); }),
  removeItem: async (key: string) => { storage.delete(key); },
} }));
vi.mock('react-native', () => ({ StyleSheet: { create: (styles: unknown) => styles } }));
vi.mock('@/theme', () => ({ useTheme: () => ({ mode: 'light' }) }));
afterEach(() => { cleanup(); storage.clear(); vi.clearAllMocks(); });
const mount = () => renderHook(useWallpaper, { wrapper: WallpaperProvider });

// Unit: the settings and screen canvases share this provider. Theme mode tests do
// not cover wallpaper restoration or a late startup read overtaking a new choice.
it('restores the chosen scene after remount and removes its override on None', async () => {
  const first = mount();
  await act(() => first.result.current.select('cindy-whisper'));
  first.unmount();
  const second = mount();
  await waitFor(() => expect(second.result.current.selected).toBe('cindy-whisper'));
  await act(() => second.result.current.select('none'));
  expect(second.result.current.selected).toBe('none');
  expect(storage.size).toBe(0);
});

it('keeps the last tap when storage returns an older scene after selection', async () => {
  let finishRead!: (stored: string) => void;
  vi.mocked(AsyncStorage.getItem).mockImplementationOnce(() => new Promise(resolve => { finishRead = resolve; }));
  const { result } = mount();
  await act(async () => {
    const pending = Promise.all([result.current.select('cindy-neon'), result.current.select('cindy-prism')]);
    finishRead('cindy-whisper');
    await pending;
  });
  expect(result.current.selected).toBe('cindy-prism');
  expect([...storage.values()]).toEqual(['cindy-prism']);
});

it('remembers motion across scenes and restarts, then restores static mode on None', async () => {
  const first = mount();
  await act(() => first.result.current.select('cindy-neon', true));
  await act(() => first.result.current.select('cindy-prism'));
  first.unmount();
  const restored = mount();
  await waitFor(() => expect(restored.result.current.dynamic).toBe(true));
  expect(restored.result.current.selected).toBe('cindy-prism');
  await act(() => restored.result.current.select('none'));
  await act(() => restored.result.current.select('cindy-whisper'));
  expect(restored.result.current.dynamic).toBe(false);
  expect([...storage.values()]).toEqual(['cindy-whisper']);
});

// Unit, #15793: an imported clip and subsequent scene changes must preserve both
// appearance controls across restart. The existing motion-only test uses the legacy string format.
it('restores adjusted visibility and blur without losing the media or motion preference', async () => {
  const first = mount();
  await act(() => first.result.current.importCustom(video));
  await act(async () => {
    await Promise.all([
      first.result.current.setAppearance({ visibility: 0 }),
      first.result.current.setAppearance({ blur: 12 }),
      first.result.current.select('cindy-neon', true),
    ]);
  });
  first.unmount();
  const restored = mount();
  await waitFor(() => expect(restored.result.current.selected).toBe('cindy-neon'));
  expect(restored.result.current.appearance).toEqual({ visibility: 0, blur: 12 });
  expect(restored.result.current.custom?.video).toBe('mp4');
  expect(restored.result.current.dynamic).toBe(true);
  await act(() => restored.result.current.setAppearance({ visibility: null, blur: 0 }));
  await act(() => restored.result.current.removeCustom());
  expect([...storage.values()]).toEqual(['dynamic:cindy-neon']);
});

// The settings preview and slider both consume this value after responder release.
it.each([true, false])('retains the released slider value while storage is pending (success=%s)', async success => {
  const failed = vi.fn();
  const { result } = renderHook(() => {
    const app = useAppWallpaper();
    return { app, ...useWallpaperAdjustment(app, failed) };
  }, { wrapper: WallpaperProvider });
  await act(() => result.current.app.select('cindy-neon'));
  let finish!: () => void;
  vi.mocked(AsyncStorage.setItem).mockImplementationOnce(() => new Promise<void>((resolve, reject) => {
    finish = () => success ? resolve() : reject(new Error('disk full'));
  }));
  act(() => result.current.setDraft({ visibility: 87 }));
  await act(async () => {
    result.current.adjust({ visibility: 87 });
    result.current.setDraft(null);
  });
  expect(result.current.appearance.visibility).toBe(87);
  expect(result.current.app.appearance?.visibility ?? null).toBeNull();
  await act(async () => finish());
  expect(result.current.appearance.visibility).toBe(success ? 87 : null);
  expect(failed).toHaveBeenCalledTimes(success ? 0 : 1);
});

const photo: ImagePickerAsset = { uri: 'file:///picker/photo.jpg', type: 'image', width: 1200, height: 800 };
const video: ImagePickerAsset = { ...photo, type: 'video', uri: 'file:///picker/clip.mp4' };

// Unit: switching to None must keep a custom clip available after restart,
// while explicitly removing the clip must keep an active built-in scene.
it('keeps imported media across None and restart, and releases it on explicit removal', async () => {
  const first = mount();
  await act(() => first.result.current.importCustom(video));
  expect(first.result.current.dynamic).toBe(true);
  await act(() => first.result.current.select('custom', false));
  await act(() => first.result.current.select('none'));
  expect([...storage.values()][0]).not.toContain('file:');
  first.unmount();
  const restored = mount();
  await waitFor(() => expect(restored.result.current.custom?.video).toBe('mp4'));
  expect(restored.result.current.selected).toBe('none');
  await act(() => restored.result.current.select('custom'));
  expect(restored.result.current.dynamic).toBe(false);
  await act(() => restored.result.current.select('cindy-neon'));
  await act(() => restored.result.current.removeCustom());
  expect(discard).toHaveBeenCalledWith('video');
  expect(restored.result.current.custom).toBeNull();
  expect([...storage.values()]).toEqual(['cindy-neon']);
});

// Unit: disk-full during a replacement must preserve the working wallpaper
// and release only the new staging files. The user can still replace it later.
it('preserves the original until a replacement commits and keeps photos static', async () => {
  const { result } = mount();
  await act(() => result.current.importCustom(video));
  vi.mocked(AsyncStorage.setItem).mockRejectedValueOnce(new Error('disk full'));
  await act(async () => { await expect(result.current.importCustom(photo)).rejects.toThrow('disk full'); });
  expect(result.current.custom?.id).toEqual('video');
  expect(discard.mock.calls).toEqual([['image']]);
  await act(() => result.current.importCustom(photo));
  await act(() => result.current.select('custom', true));
  expect(result.current.custom?.id).toEqual('image');
  expect(result.current.dynamic).toBe(false);
  expect(discard.mock.calls).toEqual([['image'], ['video']]);
  await act(() => result.current.removeCustom());
  expect(result.current.selected).toBe('none');
  expect(storage.size).toBe(0);
});

it('resolves cloud vs host-scoped buddy wallpaper keys and rejects unsafe keys', () => {
  expect(companionWallpaperKey('bot-1', 'mac-1', false)).toBe('remote:mac-1:bot-1');
  expect(companionWallpaperKey('bot-1', 'mac-1', true)).toBe('bot-1');
  expect(companionWallpaperKey('bot-1', null, false)).toBe('bot-1');
  expect(companionWallpaperKey('', 'mac-1', false)).toBeNull();
  expect(companionWallpaperKey('__proto__', null, true)).toBeNull();
  expect(companionWallpaperKey('../evil', null, true)).toBeNull();
});

it('switches effective wallpaper per active buddy, restores app wallpaper on leave, and isolates custom media cleanup', async () => {
  const { result, rerender } = renderHook(
    ({ activeKey }: { activeKey: string | null }) => {
      useBindCompanionWallpaper(activeKey);
      return {
        effective: useWallpaper(),
        app: useAppWallpaper(),
        buddyA: useCompanionWallpaper('bot-a'),
        buddyB: useCompanionWallpaper('bot-b'),
        clearBuddy: useClearCompanionWallpaper(),
      };
    },
    { wrapper: WallpaperProvider, initialProps: { activeKey: null as string | null } },
  );

  // Set global App wallpaper + Buddy A / Buddy B independent wallpapers.
  await act(() => result.current.app.select('cindy-whisper'));
  await act(() => result.current.buddyA.select('cindy-neon', true));
  await act(() => result.current.buddyB.select('none'));
  expect(result.current.effective.selected).toBe('cindy-whisper');

  // Entering Buddy A switches effective wallpaper to Buddy A while App stays cindy-whisper.
  rerender({ activeKey: 'bot-a' });
  expect(result.current.effective.selected).toBe('cindy-neon');
  expect(result.current.effective.dynamic).toBe(true);
  expect(result.current.app.selected).toBe('cindy-whisper');

  // Entering Buddy B (explicit 'none') hides the App wallpaper while inside Buddy B.
  rerender({ activeKey: 'bot-b' });
  expect(result.current.effective.selected).toBe('none');

  // Leaving to an uncustomized buddy or ordinary screen restores the App wallpaper.
  rerender({ activeKey: 'bot-c' });
  expect(result.current.effective.selected).toBe('cindy-whisper');
  rerender({ activeKey: null });
  expect(result.current.effective.selected).toBe('cindy-whisper');

  // Custom media isolation: importing for App and Buddy A retains both IDs during cleanup.
  await act(() => result.current.app.importCustom({ ...photo, fileName: 'app-photo.jpg' }));
  await act(() => result.current.buddyA.importCustom({ ...photo, fileName: 'buddy-a-photo.jpg' }));
  const keepArg = cleaned.mock.calls[cleaned.mock.calls.length - 1]?.[0];
  expect(keepArg ? new Set(keepArg) : new Set()).toEqual(new Set(['app-photo']));

  // Follow app keeps custom file available; removing custom returns Buddy A to follow-app and discards only Buddy A's file.
  await act(() => result.current.buddyA.followApp());
  expect(result.current.buddyA.isFollowingApp).toBe(true);
  expect(result.current.buddyA.custom?.id).toBe('buddy-a-photo');
  await act(() => result.current.buddyA.select('custom'));
  expect(result.current.buddyA.isFollowingApp).toBe(false);
  await act(() => result.current.buddyA.removeCustom());
  expect(discard).toHaveBeenCalledWith('buddy-a-photo');
  expect(result.current.buddyA.isFollowingApp).toBe(true);
  expect(result.current.buddyA.custom).toBeNull();
  expect(result.current.app.custom?.id).toBe('app-photo');

  // Deleting Buddy B clears its stored entry.
  await act(() => result.current.clearBuddy('bot-b'));
  expect(result.current.buddyB.isFollowingApp).toBe(true);
});
