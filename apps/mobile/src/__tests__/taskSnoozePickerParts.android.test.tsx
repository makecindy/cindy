// @vitest-environment jsdom
import type { PropsWithChildren } from 'react';
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { TaskSnoozeSheet } from '@/session/TaskSnoozeSheet';

type Picker = {
  displayedComponents: 'date' | 'hourAndMinute';
  initialDate: string;
  onDateSelected(value: Date | null): void;
};
const native = vi.hoisted(() => ({
  screen: { width: 1200, height: 800 },
  pickers: {} as Record<Picker['displayedComponents'], Picker>,
}));
vi.mock('react-native', () => ({
  Dimensions: { get: () => native.screen },
  useWindowDimensions: () => ({ width: 560, height: 720 }),
  StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
  View: ({ children }: PropsWithChildren) => children,
  Pressable: ({ children, testID, onPress }: PropsWithChildren<{ testID: string; onPress(): void }>) =>
    <button onClick={onPress} data-testid={testID}>{children}</button>,
}));
vi.mock('@/session/TaskSnoozeDatePicker', () => import('@/session/TaskSnoozeDatePicker.android'));
vi.mock('@/session/SessionActionSheetFrame', () => ({
  SessionActionSheetFrame: ({ children }: PropsWithChildren) => children,
}));
vi.mock('@expo/ui', () => ({ Host: ({ children }: PropsWithChildren) => children }));
vi.mock('@expo/ui/jetpack-compose', () => ({
  Column: ({ children }: PropsWithChildren) => children,
  DateTimePicker: (props: Picker) => { native.pickers[props.displayedComponents] = props; return null; },
}));
vi.mock('@/components/AppText', () => ({
  Text: ({ children, accessibilityRole }: PropsWithChildren<{ accessibilityRole?: string }>) =>
    <span role={accessibilityRole}>{children}</span>,
}));
vi.mock('@/theme', async () => {
  const tokens = await import('@/theme/tokens');
  return {
    ...tokens,
    useTheme: () => ({ mode: 'light', colors: tokens.lightColors }),
    useThemedStyles: (make: (colors: typeof tokens.lightColors) => unknown) => make(tokens.lightColors),
  };
});
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }) }));

const { pickers } = native;
const tomorrow = new Date(Date.UTC(2026, 11, 16));
const afternoon = new Date(2026, 11, 15, 16, 20);
const expected = new Date(2026, 11, 16, 16, 20).toISOString();

function open(shortEdge = 800) {
  native.screen.height = shortEdge;
  const confirm = vi.fn();
  const view = render(<TaskSnoozeSheet visible onClose={() => {}} onClosed={() => {}} onConfirm={confirm} />);
  fireEvent.click(view.getByTestId('home.snoozeCustom'));
  return { confirm, save: () => fireEvent.click(view.getByTestId('home.snoozeConfirm')), view };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 11, 15, 10));
});
afterEach(() => { cleanup(); vi.useRealTimers(); });

it('does not schedule today when time changes while a tablet calendar entry is incomplete', () => {
  const { save, confirm, view } = open();
  act(() => pickers.date.onDateSelected(tomorrow));
  act(() => pickers.date.onDateSelected(null));
  act(() => pickers.hourAndMinute.onDateSelected(afternoon));
  save();
  expect(confirm).not.toHaveBeenCalled();
  expect(view.getByRole('alert').textContent).toBe('devices.list.menu.inbox.invalidTime');
  act(() => pickers.date.onDateSelected(tomorrow));
  save();
  expect(confirm).toHaveBeenCalledExactlyOnceWith(expected);
});

it('keeps both tablet picker seeds stable through a partial date and correction', () => {
  const { save, confirm } = open(600);
  const seeds = () => [pickers.date.initialDate, pickers.hourAndMinute.initialDate];
  const start = seeds();
  expect(start).toEqual([new Date(Date.UTC(2026, 11, 15)).toISOString(), new Date(2026, 11, 15, 11).toISOString()]);
  act(() => pickers.hourAndMinute.onDateSelected(afternoon));
  act(() => pickers.date.onDateSelected(null));
  expect(seeds()).toEqual(start);
  act(() => pickers.date.onDateSelected(tomorrow));
  expect(seeds()).toEqual(start);
  save();
  expect(confirm).toHaveBeenCalledExactlyOnceWith(expected);
});

it.each(['date', 'hourAndMinute'] as const)('combines tablet edits delivered together, %s first', first => {
  const { save, confirm } = open();
  act(() => {
    if (first === 'date') pickers.date.onDateSelected(tomorrow);
    pickers.hourAndMinute.onDateSelected(afternoon);
    if (first !== 'date') pickers.date.onDateSelected(tomorrow);
  });
  save();
  expect(confirm).toHaveBeenCalledExactlyOnceWith(expected);
});

it('retains the controlled Android phone picker seeds and sequential edits', () => {
  const { save, confirm } = open(599);
  act(() => pickers.date.onDateSelected(tomorrow));
  expect(pickers.date.initialDate).toBe(tomorrow.toISOString());
  act(() => pickers.hourAndMinute.onDateSelected(afternoon));
  expect(pickers.hourAndMinute.initialDate).toBe(expected);
  save();
  expect(confirm).toHaveBeenCalledExactlyOnceWith(expected);
});
