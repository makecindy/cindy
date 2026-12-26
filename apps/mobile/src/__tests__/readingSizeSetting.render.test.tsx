// @vitest-environment jsdom
import React from 'react';
import { cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { GeometryContext } from '@/platform/geometryContext';
import type { WindowGeometry } from '@/platform/windowGeometry';
import { ReadingSizeSetting } from '@/settings/ReadingAppearanceSettings';
import { ReadingScaleContext } from '@/theme/ReadingScaleContext';

type NativeBoxProps = React.PropsWithChildren<{
  accessibilityLabel?: string;
  accessibilityRole?: string;
  accessibilityState?: { checked?: boolean };
  onPress?: () => void;
  style?: Record<string, unknown> | Array<Record<string, unknown> | false>;
  testID?: string;
}>;

const native = vi.hoisted(() => ({
  os: 'android',
  screen: { width: 1200, height: 800 },
  language: 'en-US',
  setScale: vi.fn(async (_step: string) => undefined),
}));

vi.mock('react-native', async () => {
  const { createElement } = await import('react');
  const box = (tag: string) => ({ children, accessibilityLabel, accessibilityRole, accessibilityState, onPress, style, testID }: NativeBoxProps) => {
    const own = Object.assign({}, ...[style].flat().filter(Boolean));
    return createElement(tag, {
      'aria-checked': accessibilityState?.checked,
      'aria-label': accessibilityLabel,
      'data-min-height': own.minHeight,
      'data-min-width': own.minWidth,
      'data-wrap': own.flexWrap,
      'data-testid': testID,
      onClick: onPress,
      role: accessibilityRole,
    }, children);
  };
  return {
    Alert: { alert: () => undefined },
    Dimensions: { get: () => native.screen },
    Platform: { get OS() { return native.os; } },
    Pressable: box('button'),
    StyleSheet: { create: (styles: Record<string, unknown>) => styles },
    View: box('div'),
  };
});

vi.mock('@/components/AppText', () => ({ Text: ({ children }: React.PropsWithChildren) => <span>{children}</span> }));
vi.mock('@/components/MobilePrimitives', () => ({ StatusDot: () => null }));
vi.mock('@/session/SettingsGroupRows', () => ({ SettingsSwitchRow: () => null, useSettingsRowStyles: () => ({}) }));
vi.mock('@/theme', () => ({
  useTheme: () => ({ setReadingScale: native.setScale }),
  useThemedStyles: (styles: (colors: Record<string, string>) => unknown) => styles({}),
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({
  i18n: { get language() { return native.language; } },
  t: (key: string) => key.split('.').at(-1) ?? key,
}) }));

function readingPage(width: number, height: number, folded = false) {
  const geometry: WindowGeometry = {
    width, height,
    insets: { top: 0, right: 0, bottom: 0, left: 0 },
    regularWidth: width >= 600, regularHeight: height >= 600,
    barEdge: 'none',
    regions: folded ? [{ kind: 'division', x: 272, y: 0, width: 20, height }] : [],
    reservedRegionsSupported: folded,
  };
  return <GeometryContext.Provider value={geometry}>
    <ReadingScaleContext.Provider value="md"><ReadingSizeSetting /></ReadingScaleContext.Provider>
  </GeometryContext.Provider>;
}

afterEach(() => {
  cleanup();
  native.os = 'android';
  native.screen = { width: 1200, height: 800 };
  native.language = 'en-US';
  native.setScale.mockClear();
});

it('keeps every reading size target independently reachable when a tablet enters and leaves split screen', () => {
  native.language = 'fr-FR';
  const page = render(readingPage(1024, 700));
  const focus = page.getByTestId('settings.appearance.readingScale.xl');
  focus.focus();
  page.rerender(readingPage(248, 320));
  expect(page.getByRole('radiogroup').getAttribute('data-wrap')).toBe('wrap');
  const scales = page.getAllByRole('radio');
  expect(scales).toHaveLength(5);
  expect(scales.every(option => Number(option.getAttribute('data-min-width')) >= 44
    && Number(option.getAttribute('data-min-height')) >= 44)).toBe(true);
  expect(scales.map(option => option.textContent)).toEqual(
    [0.88, 0.94, 1, 1.12, 1.25].map(scale => new Intl.NumberFormat('fr-FR', { style: 'percent' }).format(scale)),
  );
  expect(document.activeElement).toBe(focus);
  fireEvent.click(focus);
  expect(native.setScale).toHaveBeenCalledExactlyOnceWith('xl');
  expect(page.getByTestId('settings.appearance.readingScale.md').getAttribute('aria-checked')).toBe('true');
  page.rerender(readingPage(1024, 700));
  expect(document.activeElement).toBe(focus);
  expect(page.getAllByRole('radio')).toHaveLength(5);
});

it('handles a separating Android fold even when the display short edge is below the tablet threshold', () => {
  native.screen = { width: 560, height: 920 };
  const page = render(readingPage(560, 620, true));
  expect(page.getByRole('radiogroup').getAttribute('data-wrap')).toBe('wrap');
  expect(page.getByTestId('settings.appearance.readingScale.xs').getAttribute('data-min-width')).toBe('44');
  fireEvent.click(page.getByTestId('settings.appearance.readingScale.xs'));
  expect(native.setScale).toHaveBeenCalledExactlyOnceWith('xs');
});

it.each([
  { os: 'android', screen: { width: 390, height: 844 }, folded: false },
  { os: 'ios', screen: { width: 390, height: 844 }, folded: false },
  { os: 'ios', screen: { width: 1024, height: 768 }, folded: true },
])('retains the horizontal controls on $os $screen', ({ os, screen, folded }) => {
  native.os = os;
  native.screen = screen;
  const page = render(readingPage(screen.width, screen.height, folded));
  expect(page.getByRole('radiogroup').hasAttribute('data-wrap')).toBe(false);
  expect(page.getAllByRole('radio')).toHaveLength(5);
  expect(page.getByTestId('settings.appearance.readingScale.xl').hasAttribute('data-min-width')).toBe(false);
  fireEvent.click(page.getByTestId('settings.appearance.readingScale.md'));
  expect(native.setScale).not.toHaveBeenCalled();
});
