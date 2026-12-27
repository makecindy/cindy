// @vitest-environment jsdom
import { act, createElement, useEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const storage = vi.hoisted(() => new Map<string, string>());
const h = vi.hoisted(() => {
  const api = {
    renders: {} as Record<string, number>,
    hue: null as null | Record<string, any>,
    count(name: string) {
      api.renders[name] = (api.renders[name] ?? 0) + 1;
    },
  };
  return api;
});

vi.mock('@react-native-async-storage/async-storage', () => ({
  default: {
    getItem: vi.fn(async (key: string) => storage.get(key) ?? null),
    setItem: vi.fn(async (key: string, value: string) => {
      storage.set(key, value);
    }),
    removeItem: vi.fn(async (key: string) => {
      storage.delete(key);
    }),
  },
}));
vi.mock('@/theme/ThemeProvider', async () => {
  const tokens = await import('@/theme/tokens');
  return { useTheme: () => ({ mode: 'light', colors: tokens.palettes.light }) };
});
vi.mock('@/theme', async () => {
  const tokens = await import('@/theme/tokens');
  return {
    ...tokens,
    useTheme: () => ({ mode: 'light', colors: tokens.palettes.light }),
    useThemedStyles: (make: (colors: unknown) => unknown) => make(tokens.palettes.light),
  };
});
vi.mock('react-native', async () => {
  const { createElement, useEffect } = await import('react');
  return {
    Alert: { alert: vi.fn() },
    StyleSheet: { create: (styles: any) => styles, hairlineWidth: 1 },
    View: function View(props: any) {
      const { children, style, testID, onLayout } = props;
      const pick = (key: string) =>
        [style].flat(Infinity).reduce((found: unknown, s: any) => s?.[key] ?? found, undefined);
      useEffect(() => {
        onLayout?.({ nativeEvent: { layout: { width: 320, height: 44 } } });
      }, [onLayout]);
      if (testID === 'settings.userBubble.hue') {
        h.count('hue');
        h.hue = props;
      }
      return createElement(
        'div',
        { 'data-testid': testID, 'data-bg': pick('backgroundColor'), 'data-left': pick('left') },
        children,
      );
    },
  };
});
vi.mock('react-native-safe-area-context', async () => {
  const { createElement } = await import('react');
  return {
    SafeAreaView: ({ children, testID }: any) => {
      h.count('screen');
      return createElement('div', { 'data-testid': testID }, children);
    },
  };
});
vi.mock('react-native-svg', () => ({
  default: ({ children }: any) => createElement('svg', null, children),
  Defs: ({ children }: any) => createElement('defs', null, children),
  LinearGradient: ({ children }: any) => createElement('linearGradient', null, children),
  Rect: () => null,
  Stop: () => null,
}));
vi.mock('expo-router', () => ({ useRouter: () => ({ back: vi.fn() }) }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/components/AppText', () => ({
  Text: ({ children }: any) => {
    h.count(`Text:${children}`);
    return createElement('span', null, children);
  },
  TextInput: () => null,
}));
vi.mock('@/platform/chrome', () => ({
  SimpleStackHeader: ({ title }: any) => createElement('i', { 'data-title': title }),
  simpleScreenSafeAreaEdges: () => [],
}));
vi.mock('@/utils/backGuard', () => ({ goBackGuarded: vi.fn() }));
vi.mock('@expo/ui', async () => {
  const { createElement } = await import('react');
  return {
    Host: ({ children }: any) => {
      h.count('Host');
      return createElement('div', null, children);
    },
  };
});
vi.mock('@expo/ui/swift-ui', async () => {
  const { createElement } = await import('react');
  const tagOf = (modifiers: any) =>
    [modifiers ?? []].flat().find((modifier: any) => modifier && 'tag' in modifier)?.tag;
  const native = (name: string) => (props: any) => {
    const { children, modifiers, testID } = props;
    const tag = tagOf(modifiers);
    h.count(tag === undefined ? name : `${name}:${tag}`);
    return createElement(
      'div',
      {
        'data-native': name,
        'data-tag': tag,
        'data-modifiers': modifiers === undefined ? undefined : JSON.stringify(modifiers),
        'data-testid': testID,
      },
      children,
    );
  };
  return {
    Circle: native('Circle'),
    Form: native('Form'),
    HStack: native('HStack'),
    Picker: native('Picker'),
    RNHostView: native('RNHostView'),
    Section: native('Section'),
    Text: native('NativeText'),
  };
});
vi.mock('@expo/ui/swift-ui/modifiers', () => ({
  ...Object.fromEntries(
    ['foregroundStyle', 'frame', 'pickerStyle', 'scrollContentBackground', 'scrollDisabled', 'strokeBorder', 'tag'].map(
      (key) => [key, (value: any) => ({ [key]: value })],
    ),
  ),
  labelsHidden: () => ({ labelsHidden: true }),
}));

import AsyncStorage from '@react-native-async-storage/async-storage';
import { parseUserBubblePreference } from '@cindy/maker-shared';
import { palettes } from '@/theme/tokens';
import { resolveMobileUserBubbleColors, saveUserBubblePreference } from '@/theme/userBubblePreference';
import { hexToHue, hueToHex } from '@/settings/UserBubbleHueSlider';
import { UserBubblePage } from '@/settings/UserBubblePage.ios';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const KEY = 'cindy.mobile.user-bubble.v1';
const START = '#ff0000';
const SLIDER_WIDTH = 320;
const THUMB = 28;
const BUBBLE_LABEL = 'Text:settings.appearance.userBubble.sampleUser';
const hexAt = (locationX: number) =>
  hueToHex((((locationX - THUMB / 2) / (SLIDER_WIDTH - THUMB)) * 359));
const tintOf = (hex: string) =>
  resolveMobileUserBubbleColors(parseUserBubblePreference(hex), 'light', palettes.light)!;
const handleLeftAt = (hex: string) => Math.min(1, hexToHue(hex) / 359) * (SLIDER_WIDTH - THUMB);

let root: Root;
let container: HTMLDivElement;

beforeEach(async () => {
  h.renders = {};
  h.hue = null;
  await act(async () => {
    await saveUserBubblePreference(START);
  });
  vi.mocked(AsyncStorage.setItem).mockClear();
  container = document.createElement('div');
  root = createRoot(container);
  await act(async () => {
    root.render(createElement(UserBubblePage));
  });
  await act(async () => {});
});

afterEach(() => {
  act(() => root.unmount());
});

const renderedSince = (before: Record<string, number>) =>
  Object.fromEntries(
    Object.entries(h.renders)
      .filter(([name, count]) => count !== (before[name] ?? 0))
      .map(([name, count]) => [name, count - (before[name] ?? 0)]),
  );
const bubbleFill = () =>
  container.querySelector('[data-testid="settings.userBubble.preview"] [data-bg]')!.getAttribute('data-bg');
const handleFill = () =>
  container.querySelector('[data-testid="settings.userBubble.hue"] [data-bg]')!.getAttribute('data-bg');
const handleLeft = () =>
  container.querySelector('[data-testid="settings.userBubble.hue"] [data-left]')!.getAttribute('data-left');
const swatchFill = () => {
  const circles = container.querySelectorAll('[data-native="Circle"]');
  const modifiers = JSON.parse(circles[circles.length - 1].getAttribute('data-modifiers') ?? '[]');
  return modifiers.find((modifier: any) => 'foregroundStyle' in modifier).foregroundStyle;
};
const scrollLocked = () => {
  const modifiers = JSON.parse(
    container.querySelector('[data-native="Form"]')!.getAttribute('data-modifiers') ?? '[]',
  );
  return modifiers.find((modifier: any) => 'scrollDisabled' in modifier).scrollDisabled;
};
const grant = (locationX: number) => {
  const props = h.hue!;
  act(() => props.onResponderGrant({ nativeEvent: { locationX } }));
};
const move = (locationX: number) => {
  const props = h.hue!;
  act(() => props.onResponderMove({ nativeEvent: { locationX } }));
};
const release = () => {
  const props = h.hue!;
  act(() => props.onResponderRelease());
};

it('re-renders only the live swatch, preview bubble and slider on each hue step', async () => {
  grant(100);
  await act(async () => {});
  const beforeFirst = { ...h.renders };
  move(160);
  expect(renderedSince(beforeFirst)).toEqual({ Circle: 1, hue: 1, [BUBBLE_LABEL]: 1 });

  const beforeSecond = { ...h.renders };
  move(220);
  expect(renderedSince(beforeSecond)).toEqual({ Circle: 1, hue: 1, [BUBBLE_LABEL]: 1 });
});

it('previews every drag step live, locks scrolling during the drag and saves once on release', async () => {
  grant(100);
  move(160);
  const first = hexAt(160);
  expect(handleFill()).toBe(first);
  expect(Number(handleLeft())).toBe(handleLeftAt(first));
  expect(bubbleFill()).toBe(tintOf(first).background);
  expect(swatchFill()).toBe(tintOf(first).background);
  expect(scrollLocked()).toBe(true);
  expect(AsyncStorage.setItem).not.toHaveBeenCalled();

  move(220);
  const last = hexAt(220);
  expect(handleFill()).toBe(last);
  expect(Number(handleLeft())).toBe(handleLeftAt(last));
  expect(bubbleFill()).toBe(tintOf(last).background);

  release();
  await act(async () => {});
  expect(AsyncStorage.setItem).toHaveBeenCalledTimes(1);
  expect(AsyncStorage.setItem).toHaveBeenCalledWith(KEY, last);
  expect(scrollLocked()).toBe(false);
  expect(bubbleFill()).toBe(tintOf(last).background);
  expect(swatchFill()).toBe(tintOf(last).background);
  expect(handleFill()).toBe(last);
  expect(Number(handleLeft())).toBe(handleLeftAt(last));
});

it('saves one step from the accessibility action without leaving a live draft', async () => {
  const raised = hueToHex(Math.min(359, Math.max(0, hexToHue(START) + 10)));
  act(() => h.hue!.onAccessibilityAction({ nativeEvent: { actionName: 'increment' } }));
  await act(async () => {});
  expect(AsyncStorage.setItem).toHaveBeenCalledTimes(1);
  expect(AsyncStorage.setItem).toHaveBeenCalledWith(KEY, raised);
  expect(handleFill()).toBe(raised);
  expect(Number(handleLeft())).toBe(handleLeftAt(raised));
  expect(bubbleFill()).toBe(tintOf(raised).background);
  expect(swatchFill()).toBe(tintOf(raised).background);
  expect(scrollLocked()).toBe(false);

  const lowered = hueToHex(Math.min(359, Math.max(0, hexToHue(raised) - 10)));
  act(() => h.hue!.onAccessibilityAction({ nativeEvent: { actionName: 'decrement' } }));
  await act(async () => {});
  expect(AsyncStorage.setItem).toHaveBeenCalledTimes(2);
  expect(AsyncStorage.setItem).toHaveBeenLastCalledWith(KEY, lowered);
  expect(handleFill()).toBe(lowered);
  expect(bubbleFill()).toBe(tintOf(lowered).background);
});
