// @vitest-environment jsdom

import { sharedTaskHostPeer } from '@cindy/device-link';
import {
  bubbleHueColor,
  contrastRatio,
  USER_BUBBLE_PRESETS,
  type UserBubblePreference,
} from '@cindy/maker-shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import '@/themes/colors';
import { githubDark } from '@/themes/builtin/github-dark';
import { defaultDark } from '@/themes/builtin/default-dark';
import { colorRegistry } from '@/themes/color-registry';
import { themeService } from '@/themes/theme-service';
import {
  __resetDesktopUserBubblePreferenceForTest,
  isDesktopOwnUserBubble,
  mountDesktopUserBubbleAppearance,
  resolveDesktopUserBubbleColors,
  setDesktopUserBubblePreference,
} from '../userBubblePreference';

describe('desktop user bubble preference', () => {
  beforeEach(() => {
    window.localStorage.clear();
    __resetDesktopUserBubblePreferenceForTest();
    themeService.applyTheme(defaultDark);
    document.documentElement.removeAttribute('data-own-bubble-color');
    for (const mode of ['light', 'dark'] as const) {
      for (const role of ['background', 'foreground', 'border'] as const) {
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
      expect(window.localStorage.getItem('appearance.userBubbleColor')).toBe('sage');
      expect(document.documentElement.hasAttribute('data-own-bubble-color')).toBe(true);
      expect(document.documentElement.style.getPropertyValue('--own-bubble-light-background')).toBe(
        resolveDesktopUserBubbleColors('sage', 'light')!.background,
      );
      expect(document.documentElement.style.getPropertyValue('--own-bubble-dark-background')).toBe(
        resolveDesktopUserBubbleColors('sage', 'dark')!.background,
      );

      setDesktopUserBubblePreference('#AbCdEf');
      expect(window.localStorage.getItem('appearance.userBubbleColor')).toBe('#abcdef');
      expect(document.documentElement.style.getPropertyValue('--own-bubble-light-background')).toBe(
        resolveDesktopUserBubbleColors('#abcdef', 'light')!.background,
      );

      window.localStorage.setItem('appearance.userBubbleColor', 'peach');
      window.dispatchEvent(new StorageEvent('storage', { key: 'appearance.userBubbleColor' }));
      expect(document.documentElement.style.getPropertyValue('--own-bubble-light-background')).toBe(
        resolveDesktopUserBubbleColors('peach', 'light')!.background,
      );

      window.localStorage.setItem('appearance.userBubbleColor', 'not-a-color');
      window.dispatchEvent(new StorageEvent('storage', { key: 'appearance.userBubbleColor' }));
      expect(document.documentElement.hasAttribute('data-own-bubble-color')).toBe(false);

      setDesktopUserBubblePreference('blue');
      setDesktopUserBubblePreference('default');
      expect(window.localStorage.getItem('appearance.userBubbleColor')).toBeNull();
      expect(document.documentElement.hasAttribute('data-own-bubble-color')).toBe(false);
      expect(document.documentElement.style.getPropertyValue('--own-bubble-light-background')).toBe('');
      expect(document.documentElement.style.getPropertyValue('--own-bubble-dark-background')).toBe('');
    } finally {
      unmount();
    }
  });

  it('recalculates bubble contrast when switching to a theme with dimmer secondary text or var() aliases', () => {
    const aliasedGithubDark = {
      ...githubDark,
      id: 'custom-github-dark-alias',
      colors: {
        ...githubDark.colors,
        'text-secondary': 'var(--text-secondary-cross)',
        'text-secondary-mid': 'var(--text-secondary-cross)',
        'text-secondary-cross': githubDark.colors['text-secondary']!,
      },
    };
    const cyclicTheme = {
      ...githubDark,
      id: 'custom-cyclic-alias',
      colors: {
        ...githubDark.colors,
        'text-secondary': 'var(--text-secondary-mid)',
        'text-secondary-mid': 'var(--text-secondary)',
      },
    };
    const unmount = mountDesktopUserBubbleAppearance();
    try {
      setDesktopUserBubblePreference('#ffffff');
      const before = document.documentElement.style.getPropertyValue('--own-bubble-dark-background');
      themeService.applyTheme(githubDark);
      const literalBackground = document.documentElement.style.getPropertyValue('--own-bubble-dark-background');
      expect(literalBackground).not.toBe(before);
      expect(contrastRatio(literalBackground, githubDark.colors['text-secondary']!)).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(literalBackground, githubDark.colors['text-primary']!)).toBeGreaterThanOrEqual(4.5);

      themeService.applyTheme(aliasedGithubDark);
      const aliasedBackground = document.documentElement.style.getPropertyValue('--own-bubble-dark-background');
      expect(aliasedBackground).toBe(literalBackground);
      expect(contrastRatio(aliasedBackground, githubDark.colors['text-secondary']!)).toBeGreaterThanOrEqual(4.5);

      expect(() => themeService.applyTheme(cyclicTheme)).not.toThrow();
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

  it('maintains readable contrast in light and dark modes across all presets and custom colors', () => {
    const custom: UserBubblePreference[] = [
      '#000000',
      '#ffffff',
      '#ff0000',
      '#00ff00',
      '#0000ff',
      ...Array.from({ length: 36 }, (_, index) => bubbleHueColor(index * 10) as `#${string}`),
    ];
    for (const mode of ['light', 'dark'] as const) {
      const textRoles = [
        colorRegistry.resolveDefault('text-primary', mode)!,
        colorRegistry.resolveDefault('text-secondary-mid', mode)!,
      ];
      expect(resolveDesktopUserBubbleColors('default', mode, null)).toBeNull();
      for (const value of [...USER_BUBBLE_PRESETS.slice(1), ...custom]) {
        const colors = resolveDesktopUserBubbleColors(value, mode, null)!;
        expect(contrastRatio(colors.background, colors.foreground)).toBeGreaterThanOrEqual(7);
        for (const role of textRoles) {
          expect(contrastRatio(colors.background, role)).toBeGreaterThanOrEqual(4.5);
        }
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
