// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RichNode, RichPalette } from '@cindy/maker-shared/rich-answer';
import { AnswerVector } from '@/session/RichAnswer';

vi.mock('react-native', () => ({
  View: ({ children }: any) => <div>{children}</div>,
  Pressable: ({ children, onPress }: any) => <button onClick={onPress}>{children}</button>,
  Switch: () => null,
  StyleSheet: { create: (styles: unknown) => styles, flatten: (style: unknown) => style },
  AppState: { currentState: 'active', addEventListener: () => ({ remove() {} }) },
  ActivityIndicator: () => null,
}));
vi.mock('react-native-svg', () => {
  const tag = (name: string) => ({ children, ...props }: any) => createElement(name, { 'data-props': JSON.stringify(props) }, children);
  return {
    default: tag('svg'),
    Path: tag('path'),
    Rect: tag('rect'),
    Ellipse: tag('ellipse'),
    Polygon: tag('polygon'),
    Polyline: tag('polyline'),
    Line: tag('line'),
    Circle: tag('circle'),
    Text: tag('text'),
    TSpan: tag('tspan'),
  };
});
vi.mock('expo-router', () => ({ useIsFocused: () => true }));
vi.mock('@/session/VideoDownloadButton', () => ({ VideoDownloadButton: () => null }));
vi.mock('@/session/NativeVideoPlayer', () => ({ NativeVideoPlayer: () => null }));
vi.mock('@/components/AppText', () => ({ Text: ({ children }: any) => <span>{children}</span>, TextInput: () => null }));
vi.mock('@react-native-async-storage/async-storage', () => ({ default: { getItem: async () => null, setItem: async () => undefined } }));
vi.mock('lucide-react-native', () => Object.fromEntries(['Mail', 'CalendarDays', 'Folder', 'ChartColumn', 'Check', 'Info', 'Clock', 'MapPin', 'Coffee', 'Image', 'Users', 'Star', 'Play', 'Plus', 'X', 'Maximize2', 'ExternalLink', 'ChevronDown'].map(name => [name, () => null])));
vi.mock('@/platform/chrome/NativePullDownMenu', () => ({ usesNativePullDownMenu: () => false, NativePullDownMenu: ({ children }: any) => children }));
vi.mock('@/auth/AuthContext', () => ({ useAuth: () => ({ user: { id: 'answer-vector-test' } }) }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/i18n', () => ({ i18n: { t: (key: string) => key } }));
vi.mock('@/theme', () => ({
  useTheme: () => ({ colors: {} }),
  useThemedStyles: () => ({}),
  spacing: {}, radius: {}, textStyles: {}, fontWeight: {}, iconSize: {}, iconStroke: {},
}));

const palette: RichPalette = {
  primary: '#text', secondary: '#second', tertiary: '#third', success: '#ok', warning: '#warn', danger: '#bad', border: '#line',
};
const node: RichNode = {
  id: 'v',
  kind: 'svg',
  props: {
    viewBox: '0 0 100 20',
    shapes: [
      { type: 'rect', width: 10, height: 10, fill: '#2196f3', stroke: 'primary' },
      { type: 'text', x: 0, y: 15, text: 'North South', fill: '#3f51b5', runs: [{ text: 'North ', fill: '#3f51b5' }, { text: 'South', fill: '#9c27b0' }] },
    ],
  },
  children: [],
};

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  container = document.createElement('div');
  root = createRoot(container);
});
afterEach(() => act(() => root.unmount()));

const props = (selector: string) => JSON.parse(container.querySelector(selector)!.getAttribute('data-props')!);

describe('AnswerVector', () => {
  it('draws svg code block colors and colored text runs when raw colors are allowed', async () => {
    await act(async () => root.render(createElement(AnswerVector, { node, palette, rawColors: true })));
    expect(props('rect')).toMatchObject({ fill: '#2196f3', stroke: '#text' });
    const spans = [...container.querySelectorAll('text tspan')];
    expect(spans.map((span) => [span.textContent, JSON.parse(span.getAttribute('data-props')!).fill])).toEqual([
      ['North ', '#3f51b5'],
      ['South', '#9c27b0'],
    ]);
  });

  it('keeps cindy-ui vectors on theme colors only', async () => {
    await act(async () => root.render(createElement(AnswerVector, { node, palette })));
    expect(props('rect').fill).toBeUndefined();
    expect(props('rect').stroke).toBe('#text');
    expect(container.querySelector('tspan')).toBeNull();
    expect(container.querySelector('text')!.textContent).toBe('North South');
  });
});
