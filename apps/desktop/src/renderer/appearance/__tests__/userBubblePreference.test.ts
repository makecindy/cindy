// @vitest-environment jsdom

import { sharedTaskHostPeer } from '@cindy/device-link';
import {
  bubbleHueColor,
  contrastRatio,
  USER_BUBBLE_PRESETS,
  type UserBubblePreference,
} from '@cindy/maker-shared';
import { MODEL_SPECTRUM_COLORS } from '@cindy/model-providers/branding';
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

  it('resolves model-spectrum CSS variables and non-6-digit CSS color formats for contrast checks', () => {
    const spectrumColor = MODEL_SPECTRUM_COLORS.dark[0];
    const spectrumTheme = {
      ...githubDark,
      id: 'custom-github-dark-spectrum',
      colors: {
        ...githubDark.colors,
        'text-secondary': 'var(--model-spectrum-1)',
        'text-secondary-mid': 'var(--model-spectrum-1)',
      },
    };
    const fullHexTheme = {
      ...githubDark,
      id: 'custom-github-dark-hex6',
      colors: {
        ...githubDark.colors,
        'text-secondary': '#999999',
        'text-secondary-mid': '#999999',
      },
    };
    const shortHexTheme = {
      ...githubDark,
      id: 'custom-github-dark-hex3',
      colors: {
        ...githubDark.colors,
        'text-secondary': '#999',
        'text-secondary-mid': '#999',
      },
    };
    const hslTheme = {
      ...githubDark,
      id: 'custom-github-dark-hsl',
      colors: {
        ...githubDark.colors,
        'text-secondary': 'hsl(0 0% 60%)',
        'text-secondary-mid': 'rgb(153 153 153 / 1)',
      },
    };
    const alphaHexTheme = {
      ...githubDark,
      id: 'custom-github-dark-hex8',
      colors: {
        ...githubDark.colors,
        'text-secondary': '#999999ff',
        'text-secondary-mid': '#999f',
      },
    };
    const domVarTheme = {
      ...githubDark,
      id: 'custom-github-dark-dom-var',
      colors: {
        ...githubDark.colors,
        'text-secondary': 'var(--custom-ext-bubble-role)',
        'text-secondary-mid': 'var(--custom-ext-bubble-role)',
      },
    };

    const unmount = mountDesktopUserBubbleAppearance();
    try {
      setDesktopUserBubblePreference('#ffffff');

      themeService.applyTheme(spectrumTheme);
      const spectrumBg = document.documentElement.style.getPropertyValue('--own-bubble-dark-background');
      expect(contrastRatio(spectrumBg, spectrumColor)).toBeGreaterThanOrEqual(4.5);

      themeService.applyTheme(fullHexTheme);
      const fullHexBg = document.documentElement.style.getPropertyValue('--own-bubble-dark-background');
      expect(contrastRatio(fullHexBg, '#999999')).toBeGreaterThanOrEqual(4.5);

      for (const equivalentTheme of [shortHexTheme, hslTheme, alphaHexTheme]) {
        themeService.applyTheme(equivalentTheme);
        const bg = document.documentElement.style.getPropertyValue('--own-bubble-dark-background');
        expect(bg).toBe(fullHexBg);
        expect(contrastRatio(bg, '#999999')).toBeGreaterThanOrEqual(4.5);
      }

      document.documentElement.style.setProperty('--custom-ext-bubble-role', '#999');
      try {
        themeService.applyTheme(domVarTheme);
        const domVarBg = document.documentElement.style.getPropertyValue('--own-bubble-dark-background');
        expect(domVarBg).toBe(fullHexBg);
        expect(contrastRatio(domVarBg, '#999999')).toBeGreaterThanOrEqual(4.5);
      } finally {
        document.documentElement.style.removeProperty('--custom-ext-bubble-role');
      }

      const srgbTheme = {
        ...githubDark,
        id: 'custom-github-dark-srgb',
        colors: {
          ...githubDark.colors,
          'text-secondary': 'color(srgb 0.6 0.6 0.6)',
          'text-secondary-mid': 'color(srgb 60% 60% 60% / 1)',
        },
      };
      themeService.applyTheme(srgbTheme);
      const srgbBg = document.documentElement.style.getPropertyValue('--own-bubble-dark-background');
      expect(srgbBg).toBe(fullHexBg);
      expect(contrastRatio(srgbBg, '#999999')).toBeGreaterThanOrEqual(4.5);

      const extendedAlphaSrgbTheme = {
        ...githubDark,
        id: 'custom-github-dark-extended-srgb-alpha',
        colors: {
          ...githubDark.colors,
          'text-secondary': 'color(srgb 1.1 0.4 0.95 / 0.75)',
          'text-secondary-mid': 'color(srgb 1.1 0.4 0.95 / 0.75)',
        },
      };
      const equivalentCompositedHex = '#d953bc';
      themeService.applyTheme(extendedAlphaSrgbTheme);
      const extendedSrgbBg = document.documentElement.style.getPropertyValue('--own-bubble-dark-background');
      expect(contrastRatio(extendedSrgbBg, equivalentCompositedHex)).toBeGreaterThanOrEqual(4.5);
      const equivalentOpaqueTheme = {
        ...githubDark,
        id: 'custom-github-dark-extended-srgb-opaque-equivalent',
        colors: {
          ...githubDark.colors,
          'text-secondary': equivalentCompositedHex,
          'text-secondary-mid': equivalentCompositedHex,
        },
      };
      themeService.applyTheme(equivalentOpaqueTheme);
      expect(extendedSrgbBg).toBe(document.documentElement.style.getPropertyValue('--own-bubble-dark-background'));

      const colorMixTheme = {
        ...githubDark,
        id: 'custom-github-dark-color-mix',
        colors: {
          ...githubDark.colors,
          'text-secondary': 'color-mix(in srgb, #888, #aaa)',
          'text-secondary-mid': 'color-mix(in srgb, #888, #aaa)',
        },
      };
      const originalSetProperty = CSSStyleDeclaration.prototype.setProperty;
      const originalGetPropertyValue = CSSStyleDeclaration.prototype.getPropertyValue;
      const originalGetComputedStyle = window.getComputedStyle;
      const probeColors = new WeakMap<CSSStyleDeclaration, string>();
      vi.spyOn(CSSStyleDeclaration.prototype, 'setProperty').mockImplementation(function (
        this: CSSStyleDeclaration,
        property: string,
        value: string | null,
        priority?: string,
      ) {
        if (property === 'color' && value && (value.startsWith('color-mix(') || value.startsWith('oklch('))) {
          probeColors.set(this, value);
          return;
        }
        return originalSetProperty.call(this, property, value, priority);
      });
      vi.spyOn(CSSStyleDeclaration.prototype, 'getPropertyValue').mockImplementation(function (
        this: CSSStyleDeclaration,
        property: string,
      ) {
        if (property === 'color' && probeColors.has(this)) {
          return probeColors.get(this)!;
        }
        return originalGetPropertyValue.call(this, property);
      });
      vi.spyOn(window, 'getComputedStyle').mockImplementation((element: Element, pseudoElt?: string | null) => {
        if (element instanceof HTMLElement && probeColors.has(element.style)) {
          const raw = probeColors.get(element.style)!;
          return {
            color: raw.startsWith('color-mix(') ? 'color(srgb 0.6 0.6 0.6)' : 'oklch(0.68 0 0)',
          } as CSSStyleDeclaration;
        }
        return originalGetComputedStyle.call(window, element, pseudoElt);
      });

      themeService.applyTheme(colorMixTheme);
      const colorMixBg = document.documentElement.style.getPropertyValue('--own-bubble-dark-background');
      expect(colorMixBg).toBe(fullHexBg);
      expect(contrastRatio(colorMixBg, '#999999')).toBeGreaterThanOrEqual(4.5);

      const oklchTheme = {
        ...githubDark,
        id: 'custom-github-dark-oklch',
        colors: {
          ...githubDark.colors,
          'text-secondary': 'oklch(0.68 0 0)',
          'text-secondary-mid': 'oklch(0.68 0 0)',
        },
      };
      vi.stubGlobal('OffscreenCanvas', class {
        getContext() {
          return {
            fillStyle: '',
            fillRect: () => undefined,
            getImageData: () => ({ data: new Uint8ClampedArray([153, 153, 153, 255]) }),
          };
        }
      });
      try {
        themeService.applyTheme(oklchTheme);
        const oklchBg = document.documentElement.style.getPropertyValue('--own-bubble-dark-background');
        expect(oklchBg).toBe(fullHexBg);
        expect(contrastRatio(oklchBg, '#999999')).toBeGreaterThanOrEqual(4.5);
      } finally {
        vi.unstubAllGlobals();
      }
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
