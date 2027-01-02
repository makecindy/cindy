// @vitest-environment jsdom
import type { ReactNode } from 'react';
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { RichData, RichNode } from '@cindy/maker-shared/rich-answer';
import { RichAnnotate } from '@/session/RichAnnotate';

const stage = vi.hoisted(() => ({
  width: (_width: number) => {},
  load: (_width: number, _height: number) => {},
  read: vi.fn(),
}));
vi.mock('@cindy/maker-shared/rich-answer', async original => {
  const real = await original<typeof import('@cindy/maker-shared/rich-answer')>();
  return {
    ...real,
    richMarks(value: RichData) {
      const marks = real.richMarks(value);
      const point = marks[0]?.points?.[0];
      if (point) {
        const x = point[0];
        Object.defineProperty(point, '0', { get() { stage.read(); return x; } });
      }
      return marks;
    },
  };
});
vi.mock('react-native', () => ({
  Platform: { OS: 'android' },
  Dimensions: { get: () => ({ width: 1200, height: 800 }) },
  useWindowDimensions: () => ({ width: 1000, height: 800 }),
  View: ({ children, onLayout }: any) => {
    if (onLayout) stage.width = width => onLayout({ nativeEvent: { layout: { width } } });
    return <div>{children}</div>;
  },
  Image: ({ onLoad }: any) => {
    stage.load = (width, height) => onLoad({ nativeEvent: { source: { width, height } } });
    return null;
  },
  Pressable: ({ children }: { children: ReactNode }) => children,
}));
vi.mock('react-native-gesture-handler', () => ({
  GestureDetector: ({ children }: { children: ReactNode }) => children,
  Gesture: { Pan: () => ({
    runOnJS() { return this; }, minDistance() { return this; }, enabled() { return this; },
    onBegin() { return this; }, onUpdate() { return this; }, onFinalize() { return this; },
  }) },
}));
vi.mock('react-native-svg', () => ({
  default: ({ children }: { children: ReactNode }) => <svg>{children}</svg>,
  Path: 'path',
  Polyline: ({ points, ...props }: any) => <path d={points && 'M' + points.replaceAll(',', ' ')} {...props} />,
}));
vi.mock('lucide-react-native', () => Object.fromEntries([
  'ArrowUpRight', 'Crosshair', 'Hand', 'Maximize', 'Minus', 'MousePointer2', 'Pencil', 'Plus',
  'Redo2', 'Square', 'Trash2', 'Undo2',
].map(name => [name, () => null])));
vi.mock('@/theme', () => ({
  useTheme: () => ({ colors: { textPrimary: '#111', surface: '#fff' } }),
  useThemedStyles: () => ({}), iconSize: {}, iconStroke: {},
}));
vi.mock('@/components/AppText', () => ({ Text: 'span' }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

const node: RichNode = { id: 'drawing', kind: 'annotate', props: { tools: ['brush'] }, children: [] };
const stroke = (x: number): RichData => [{ type: 'brush', id: 'A1', x, y: 0.5, points: [[x, 0.5], [0.75, 1]] }];
const drawing = (value: RichData) => <RichAnnotate node={node} value={value} url="file:///drawing.png" onChange={vi.fn()} />;
afterEach(() => { cleanup(); stage.read.mockClear(); });

it('reuses the saved brush geometry while the tablet pane changes the stroke widths', () => {
  const { container } = render(drawing(stroke(0.25)));
  act(() => { stage.width(800); stage.load(1000, 500); });
  const paths = () => [...container.querySelectorAll('path')].map(path => [
    path.getAttribute('d'), path.getAttribute('stroke-width'), path.getAttribute('stroke'),
  ]);
  expect(paths()).toEqual([['M250 250 750 500', '5', '#fff'], ['M250 250 750 500', '2.5', '#111']]);
  expect(stage.read).toHaveBeenCalled();
  stage.read.mockClear();
  for (const width of [600, 320, 400]) act(() => stage.width(width));
  expect(paths()).toEqual([['M250 250 750 500', '10', '#fff'], ['M250 250 750 500', '5', '#111']]);
  expect(stage.read).not.toHaveBeenCalled();
});

it('updates both passes for replaced points with the same ID and for a different image size', () => {
  const ui = render(drawing(stroke(0.25)));
  act(() => { stage.width(800); stage.load(1000, 500); });
  const data = () => [...ui.container.querySelectorAll('path')].map(path => path.getAttribute('d'));
  ui.rerender(drawing(stroke(0.5)));
  expect(data()).toEqual(['M500 250 750 500', 'M500 250 750 500']);
  act(() => stage.load(600, 500));
  expect(data()).toEqual(['M300 250 450 500', 'M300 250 450 500']);
  act(() => stage.load(600, 400));
  expect(data()).toEqual(['M300 200 450 400', 'M300 200 450 400']);
});
