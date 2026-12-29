// @vitest-environment jsdom

import { sharedTaskHostPeer } from '@cindy/device-link';
import {
  bubbleHueColor,
  contrastRatio,
  USER_BUBBLE_PRESETS,
  type UserBubblePreference,
} from '@cindy/maker-shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  __resetDesktopUserBubblePreferenceForTest,
  isDesktopOwnUserBubble,
  mountDesktopUserBubbleAppearance,
  resolveDesktopUserBubbleColors,
  setDesktopUserBubblePreference,
  USER_BUBBLE_STORAGE_KEY,
} from '../userBubblePreference';

describe('desktop user bubble preference', () => {
  beforeEach(() => {
    window.localStorage.clear();
    __resetDesktopUserBubblePreferenceForTest();
    document.documentElement.removeAttribute('data-own-bubble-color');
    for (const mode of ['light', 'dark'] as const) {
      for (const role of ['background', 'foreground', 'border', 'secondary'] as const) {
        document.documentElement.style.removeProperty(`--own-bubble-${mode}-${role}`);
      }
    }
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('persists presets and custom colors, clears storage on default, and syncs storage events', () => {
    const unmount = mountDesktopUserBubbleAppearance();
    try {
      expect(document.documentElement.hasAttribute('data-own-bubble-color')).toBe(false);
      expect(document.documentElement.style.getPropertyValue('--own-bubble-light-background')).toBe('');

      setDesktopUserBubblePreference('sage');
      expect(window.localStorage.getItem(USER_BUBBLE_STORAGE_KEY)).toBe('sage');
      expect(document.documentElement.hasAttribute('data-own-bubble-color')).toBe(true);
      const sageLight = resolveDesktopUserBubbleColors('sage', 'light')!;
      const sageDark = resolveDesktopUserBubbleColors('sage', 'dark')!;
      expect(document.documentElement.style.getPropertyValue('--own-bubble-light-background')).toBe(sageLight.background);
      expect(document.documentElement.style.getPropertyValue('--own-bubble-light-secondary')).toBe(sageLight.secondary);
      expect(document.documentElement.style.getPropertyValue('--own-bubble-dark-background')).toBe(sageDark.background);
      expect(document.documentElement.style.getPropertyValue('--own-bubble-dark-secondary')).toBe(sageDark.secondary);

      setDesktopUserBubblePreference('#AbCdEf');
      expect(window.localStorage.getItem(USER_BUBBLE_STORAGE_KEY)).toBe('#abcdef');
      expect(document.documentElement.style.getPropertyValue('--own-bubble-light-background')).toBe(
        resolveDesktopUserBubbleColors('#abcdef', 'light')!.background,
      );

      window.localStorage.setItem(USER_BUBBLE_STORAGE_KEY, 'peach');
      window.dispatchEvent(new StorageEvent('storage', { key: USER_BUBBLE_STORAGE_KEY }));
      expect(document.documentElement.style.getPropertyValue('--own-bubble-light-background')).toBe(
        resolveDesktopUserBubbleColors('peach', 'light')!.background,
      );

      window.localStorage.setItem(USER_BUBBLE_STORAGE_KEY, 'not-a-color');
      window.dispatchEvent(new StorageEvent('storage', { key: USER_BUBBLE_STORAGE_KEY }));
      expect(document.documentElement.hasAttribute('data-own-bubble-color')).toBe(false);

      setDesktopUserBubblePreference('blue');
      setDesktopUserBubblePreference('default');
      expect(window.localStorage.getItem(USER_BUBBLE_STORAGE_KEY)).toBeNull();
      expect(document.documentElement.hasAttribute('data-own-bubble-color')).toBe(false);
      expect(document.documentElement.style.getPropertyValue('--own-bubble-light-background')).toBe('');
      expect(document.documentElement.style.getPropertyValue('--own-bubble-light-secondary')).toBe('');
      expect(document.documentElement.style.getPropertyValue('--own-bubble-dark-background')).toBe('');
      expect(document.documentElement.style.getPropertyValue('--own-bubble-dark-secondary')).toBe('');
    } finally {
      unmount();
    }
  });

  it('falls back safely when localStorage throws', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('denied');
    });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('denied');
    });
    const unmount = mountDesktopUserBubbleAppearance();
    try {
      expect(document.documentElement.hasAttribute('data-own-bubble-color')).toBe(false);
      expect(() => setDesktopUserBubblePreference('red')).not.toThrow();
      expect(document.documentElement.hasAttribute('data-own-bubble-color')).toBe(true);
    } finally {
      unmount();
    }
  });

  it('maintains readable primary and secondary contrast in light and dark modes across all presets and custom colors', () => {
    const custom: UserBubblePreference[] = [
      '#000000',
      '#ffffff',
      '#ff0000',
      '#00ff00',
      '#0000ff',
      ...Array.from({ length: 36 }, (_, index) => bubbleHueColor(index * 10) as `#${string}`),
    ];
    for (const mode of ['light', 'dark'] as const) {
      expect(resolveDesktopUserBubbleColors('default', mode)).toBeNull();
      for (const value of [...USER_BUBBLE_PRESETS.slice(1), ...custom]) {
        const colors = resolveDesktopUserBubbleColors(value, mode)!;
        expect(contrastRatio(colors.background, colors.foreground)).toBeGreaterThanOrEqual(7);
        expect(contrastRatio(colors.background, colors.secondary)).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it('applies only to the current user own messages across shared, plugin, automation, and hook sources', () => {
    const ownRemoteDevice = 'dev-own-mac';
    const sharedPeer = sharedTaskHostPeer('host-device-1', 'task-share-1');

    expect(isDesktopOwnUserBubble({}, { accountId: 'owner', remoteDeviceId: undefined })).toBe(true);
    expect(isDesktopOwnUserBubble({}, { accountId: 'owner', remoteDeviceId: ownRemoteDevice })).toBe(true);
    expect(
      isDesktopOwnUserBubble(
        { sharedAuthorName: 'Guest', sharedAuthorAccountId: 'guest' },
        { accountId: 'owner', remoteDeviceId: ownRemoteDevice },
      ),
    ).toBe(false);

    expect(isDesktopOwnUserBubble({}, { accountId: 'guest', remoteDeviceId: sharedPeer })).toBe(false);
    expect(
      isDesktopOwnUserBubble(
        { isLocalPending: true },
        { accountId: 'guest', remoteDeviceId: sharedPeer },
      ),
    ).toBe(true);
    expect(
      isDesktopOwnUserBubble(
        { sharedAuthorName: 'Me', sharedAuthorAccountId: 'guest' },
        { accountId: 'guest', remoteDeviceId: sharedPeer },
      ),
    ).toBe(true);
    expect(
      isDesktopOwnUserBubble(
        { sharedAuthorName: 'Other', sharedAuthorAccountId: 'other' },
        { accountId: 'guest', remoteDeviceId: sharedPeer },
      ),
    ).toBe(false);
    expect(
      isDesktopOwnUserBubble(
        { sharedAuthorName: 'Legacy' },
        { accountId: 'owner', remoteDeviceId: ownRemoteDevice },
      ),
    ).toBe(false);
    expect(
      isDesktopOwnUserBubble(
        { sharedAuthorName: 'Guest', sharedAuthorAccountId: 'guest' },
        { accountId: null, remoteDeviceId: sharedPeer },
      ),
    ).toBe(false);

    expect(
      isDesktopOwnUserBubble({ sourcePlugin: { pluginId: 'p1' } }, { accountId: 'owner' }),
    ).toBe(false);
    expect(
      isDesktopOwnUserBubble({ automationOrigin: { kind: 'scheduler' } }, { accountId: 'owner' }),
    ).toBe(false);
    expect(
      isDesktopOwnUserBubble({ hookSource: { im: 'feishu' } }, { accountId: 'owner' }),
    ).toBe(false);
    expect(
      isDesktopOwnUserBubble({ isSyntheticTrigger: true }, { accountId: 'owner' }),
    ).toBe(false);
  });
});
