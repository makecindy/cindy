// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, onTestFinished, vi } from 'vitest';
import { RichAnswer, snapshotRichAnswerValues } from '@/session/RichAnswer';

type Slider = {
  accessibilityLabel: string;
  accessibilityRole: string;
  accessibilityValue: { min?: number; max?: number; now?: number; text?: string };
  accessibilityLiveRegion?: string;
  accessibilityActions: { name: string }[];
  onAccessibilityAction(event: { nativeEvent: { actionName: string } }): void;
  onLayout(event: { nativeEvent: { layout: { width: number } } }): void;
  onResponderGrant(event: { nativeEvent: { locationX: number } }): void;
};
const device = vi.hoisted(() => ({ os: 'android', edge: 800, slider: null as Slider | null }));

vi.mock('react-native', () => ({
  Platform: { get OS() { return device.os; } },
  Dimensions: { get: (key: string) => key === 'screen' ? { width: 1200, height: device.edge } : { width: 320, height: 480 } },
  View: (props: Slider & { children: ReactNode }) => {
    if (props.accessibilityRole === 'adjustable') device.slider = props;
    return <div>{props.children}</div>;
  },
  Text: ({ children }: { children: ReactNode }) => <span>{children}</span>,
  AppState: { addEventListener: () => ({ remove() {} }) },
}));
vi.mock('@/session/NativePreviewModal', () => ({ NativePreviewModal: () => null }));
vi.mock('@react-native-async-storage/async-storage', () => ({ default: { getItem: async () => null, setItem: async () => undefined } }));
vi.mock('lucide-react-native', () => Object.fromEntries([
  'Mail', 'CalendarDays', 'Folder', 'ChartColumn', 'Check', 'Info', 'Clock', 'MapPin', 'Coffee', 'Image', 'Users', 'Star', 'Plus', 'X',
].map(name => [name, () => null])));
vi.mock('react-native-svg', () => ({}));
vi.mock('@/auth/AuthContext', () => ({ useAuth: () => ({ user: { id: 'range-test' } }) }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/theme/ThemeProvider', () => ({ useTheme: () => ({ colors: {} }) }));
vi.mock('@/theme', () => ({
  useTheme: () => ({ colors: {} }), iconSize: {}, iconStroke: {},
  useThemedStyles: () => ({ text: {}, heading: {}, caption: {}, iconTitle: {}, statValue: {}, buttonText: {}, input: {} }),
}));

let next = 0;
async function renderRange(props: Record<string, number | string | undefined> = {}, os = 'android', edge = 800) {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  Object.assign(device, { os, edge, slider: null });
  const source = JSON.stringify({ version: 1, seq: 1, op: 'create', id: 'length', kind: 'range',
    props: { label: 'Length', min: 0, max: 1, step: 0.25, default: 0.25, suffix: ' m', ...props } });
  const messageKey = 'measure-' + next++;
  const host = document.createElement('div');
  const root = createRoot(host);
  onTestFinished(() => { act(() => root.unmount()); });
  await act(async () => root.render(<RichAnswer source={source} stateKey={'::' + messageKey + ':1'} complete renderMarkdown={s => s} />));
  const body = '\n```cindy-ui\n' + source + '\n```';
  const saved = () => snapshotRichAnswerValues(body, { userId: 'range-test', origin: null, messageKey })[1]?.length;
  const adjust = (actionName: string) => act(() => device.slider!.onAccessibilityAction({ nativeEvent: { actionName } }));
  return { host, saved, adjust };
}

function expectReading(amount: string) {
  const control = device.slider!;
  expect(control.accessibilityRole).toBe('adjustable');
  expect(control.accessibilityLabel).toBe('Length');
  expect(control.accessibilityValue).toEqual({ text: amount });
  expect(control.accessibilityLiveRegion).toBe('polite');
}

it('keeps fractional units distinct without changing increment and decrement steps', async () => {
  const { host, saved, adjust } = await renderRange({}, 'android', 600);
  expect(device.slider!.accessibilityActions).toEqual([{ name: 'increment' }, { name: 'decrement' }]);
  expectReading('0.25 m');
  adjust('decrement');
  expect(saved()).toBe(0);
  expectReading('0 m');
  adjust('increment');
  adjust('increment');
  expectReading('0.5 m');
  expect(saved()).toBe(0.5);
  adjust('increment');
  expectReading('0.75 m');
  expect(host.textContent).toContain('0.75 m');
  adjust('decrement');
  expect(saved()).toBe(0.5);
  expectReading('0.5 m');
});

it('preserves a range crossing zero and keeps touch and the endpoints on the original scale', async () => {
  const { saved, adjust } = await renderRange({ min: -0.5, max: 0.5, default: -0.5 });
  expectReading('-0.5 m');
  adjust('decrement');
  expect(saved()).toBe(-0.5);
  act(() => device.slider!.onLayout({ nativeEvent: { layout: { width: 128 } } }));
  act(() => device.slider!.onResponderGrant({ nativeEvent: { locationX: 89 } }));
  expect(saved()).toBe(0.25);
  expectReading('0.25 m');
  adjust('increment');
  adjust('increment');
  expect(saved()).toBe(0.5);
  expectReading('0.5 m');
});

it('keeps an off-grid default in text mode when a whole step reaches zero', async () => {
  const { adjust, saved } = await renderRange({ min: 0, max: 10, step: 1, default: 1.125, suffix: '' });
  expectReading('1.125');
  adjust('decrement');
  expectReading('0.125');
  adjust('decrement');
  expect(saved()).toBe(0);
  expectReading('0');
});

it.each([['android', 599], ['ios', 800]] as const)('keeps native fractional values for %s at %i dp', async (os, edge) => {
  const { adjust, saved } = await renderRange({}, os, edge);
  expect(device.slider!.accessibilityLabel).toBe('Length');
  expect(device.slider!.accessibilityLiveRegion).toBeUndefined();
  expect(device.slider!.accessibilityValue).toEqual({ min: 0, max: 1, now: 0.25 });
  adjust('increment');
  expect(saved()).toBe(0.5);
});

it.each([6, undefined])('leaves integer ranges with default %s alone on tablets', async (initial) => {
  await renderRange({ min: 1, max: 24, default: initial, step: 1 });
  expect(device.slider!.accessibilityLabel).toBe('Length');
  expect(device.slider!.accessibilityLiveRegion).toBeUndefined();
  expect(device.slider!.accessibilityValue).toEqual({ min: 1, max: 24, now: initial ?? 1 });
});
