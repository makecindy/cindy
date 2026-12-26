// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RichNode, RichPalette } from '@cindy/maker-shared/rich-answer';
import { AnswerVector, RichAnswer } from '@/session/RichAnswer';

const probe = vi.hoisted(() => ({
  colors: { textPrimary: '#theme' },
  layouts: new Map<string, (width: number) => void>(),
  shapeRenders: 0,
}));

vi.mock('react-native', () => ({
  Platform: { OS: 'android' },
  View: ({ children, onLayout, testID }: any) => {
    if (onLayout) probe.layouts.set(testID ?? 'vector', width => onLayout({ nativeEvent: { layout: { width } } }));
    return <div>{children}</div>;
  },
  Pressable: ({ children, onPress }: any) => <button onClick={onPress}>{children}</button>,
  Switch: () => null,
  StyleSheet: { create: (styles: unknown) => styles, flatten: (style: unknown) => Object.assign({}, ...[style].flat(Infinity)) },
  AppState: { currentState: 'active', addEventListener: () => ({ remove() {} }) },
  ActivityIndicator: () => null,
}));
vi.mock('react-native-svg', () => {
  const tag = (name: string) => ({ children, ...props }: any) => {
    if (name !== 'svg') probe.shapeRenders++;
    return createElement(name, { 'data-props': JSON.stringify(props) }, children);
  };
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
  useTheme: () => ({ colors: probe.colors }),
  useThemedStyles: () => ({ text: {}, heading: {}, caption: {}, iconTitle: {}, statValue: {}, buttonText: {}, input: {} }),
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
  probe.layouts.clear();
  probe.shapeRenders = 0;
  container = document.createElement('div');
  root = createRoot(container);
});
afterEach(() => act(() => root.unmount()));

const props = (selector: string) => JSON.parse(container.querySelector(selector)!.getAttribute('data-props')!);

describe('AnswerVector', () => {
  it('resizes both the Android tablet answer and its SVG without rebuilding unchanged shapes', async () => {
    const source = JSON.stringify({ version: 1, seq: 1, op: 'create', ...node }) + '\n';
    const render = (text: string) => root.render(
      <RichAnswer stateKey="resize-vector" source={text} complete renderMarkdown={value => value} />,
    );
    await act(async () => render(source));
    expect(props('rect').stroke).toBe('#theme');
    const initialRenders = probe.shapeRenders;
    for (const width of [1000, 800, 600, 400]) {
      act(() => {
        probe.layouts.get('message.richAnswer')!(width);
        probe.layouts.get('vector')!(width - 20);
      });
      expect(props('svg').height).toBe((width - 20) / 5);
    }
    expect(probe.shapeRenders).toBe(initialRenders);
    const update = { seq: 2, op: 'patch', id: 'v', props: { viewBox: '0 0 100 50', shapes: [{ type: 'circle', r: 4 }] } };
    await act(async () => render(source + JSON.stringify(update) + '\n'));
    expect(props('svg').height).toBe(190);
    expect(container.querySelector('rect')).toBeNull();
    expect(props('circle').r).toBe(4);
  });

  it('keeps height responsive and refreshes shapes for palette and raw-color policy changes', async () => {
    await act(async () => root.render(<AnswerVector node={node} palette={palette} rawColors style={{ maxHeight: 120 }} />));
    const initialRenders = probe.shapeRenders;
    act(() => probe.layouts.get('vector')!(800));
    expect(props('svg').height).toBe(120);
    act(() => probe.layouts.get('vector')!(360));
    expect(props('svg').height).toBe(72);
    expect(probe.shapeRenders).toBe(initialRenders);
    expect(props('rect').fill).toBe('#2196f3');
    act(() => root.render(<AnswerVector node={node} palette={palette} />));
    expect(props('rect').fill).toBeUndefined();
    expect(container.querySelector('tspan')).toBeNull();
    act(() => root.render(<AnswerVector node={node} palette={{ ...palette, primary: '#changed' }} />));
    expect(props('rect').stroke).toBe('#changed');
  });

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
