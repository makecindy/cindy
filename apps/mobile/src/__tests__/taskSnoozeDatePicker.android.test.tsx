// @vitest-environment jsdom
import type { PropsWithChildren } from 'react';
import { cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { TextInputProps } from 'react-native';
import en from '@/i18n/locales/en/devices.json';
import zh from '@/i18n/locales/zh-CN/devices.json';
import { TaskSnoozeSheet } from '@/session/TaskSnoozeSheet';
import { TaskSnoozeSheet as IOSNativeSnoozeSheet } from '@/session/TaskSnoozeSheet.ios';

const environment = vi.hoisted(() => ({
  window: { width: 1024, height: 720 },
  screen: { width: 1200, height: 800 },
  language: 'en',
}));
vi.mock('react-native', () => ({
  Dimensions: { get: (kind: 'screen' | 'window') => environment[kind] },
  useWindowDimensions: () => environment.window,
  StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
  View: ({ children, testID }: PropsWithChildren<{ testID?: string }>) => <div data-testid={testID}>{children}</div>,
  Pressable: ({ children, testID, onPress }: PropsWithChildren<{ testID?: string; onPress(): void }>) =>
    <button onClick={onPress} data-testid={testID}>{children}</button>,
  ScrollView: ({ children, keyboardShouldPersistTaps }: PropsWithChildren<{ keyboardShouldPersistTaps: string }>) =>
    <div data-testid="scroll" data-keyboard-taps={keyboardShouldPersistTaps}>{children}</div>,
}));
vi.mock('@/platform/gestureHandler', () => ({ GestureHandlerRootView: ({ children }: PropsWithChildren) => children }));
vi.mock('@/session/TaskSnoozeDatePicker', () => import('@/session/TaskSnoozeDatePicker.android'));
vi.mock('@/session/SessionActionSheetFrame', () => import('@/session/SessionActionSheetFrame.android'));
vi.mock('@expo/ui', () => ({ Host: ({ children }: PropsWithChildren) => children }));
vi.mock('@expo/ui/jetpack-compose', () => ({
  Host: ({ children }: PropsWithChildren) => children,
  ModalBottomSheet: ({ children }: PropsWithChildren) => children,
  RNHostView: ({ children }: PropsWithChildren) => children,
  Column: ({ children }: PropsWithChildren) => children,
  DateTimePicker: ({ displayedComponents }: { displayedComponents: string }) => <div data-testid={displayedComponents} />,
}));
vi.mock('@/session/ComposerSheet', () => ({
  ComposerSheet: ({ visible, children }: PropsWithChildren<{ visible: boolean }>) => visible ? children : null,
}));
vi.mock('@/session/ComposerNativeSection', () => ({
  ComposerNativeSection: ({ children }: PropsWithChildren) => children,
}));
vi.mock('@/session/ComposerNativeRow', () => ({
  ComposerNativeRow: ({ testID, onPress, title }: { testID: string; onPress(): void; title: string }) =>
    <button data-testid={testID} onClick={onPress}>{title}</button>,
}));
vi.mock('@expo/ui/swift-ui', () => ({
  DatePicker: ({ testID, onDateChange, displayedComponents }: {
    testID: string; onDateChange(date: Date): void; displayedComponents: string[];
  }) => <button data-testid={testID} data-components={displayedComponents.join(',')}
    onClick={() => onDateChange(new Date(2026, 11, 1, 20, 9))} />,
  Text: ({ children }: PropsWithChildren) => <span>{children}</span>,
}));
vi.mock('@expo/ui/swift-ui/modifiers', () => ({
  datePickerStyle: () => ({}), foregroundStyle: () => ({}), listRowInsets: () => ({}),
}));
vi.mock('@/components/AppText', () => ({
  Text: ({ children, accessibilityRole }: PropsWithChildren<{ accessibilityRole?: string }>) =>
    <span role={accessibilityRole}>{children}</span>,
  TextInput: ({ accessibilityLabel, accessibilityHint, value, onChangeText, testID }: TextInputProps) =>
    <input aria-label={accessibilityLabel} aria-description={accessibilityHint} value={value}
      onChange={event => onChangeText?.(event.currentTarget.value)} data-testid={testID} />,
}));
vi.mock('@/theme', async () => {
  const tokens = await import('@/theme/tokens');
  return { ...tokens, useTheme: () => ({ mode: 'light', colors: tokens.lightColors }),
    useThemedStyles: (make: (colors: typeof tokens.lightColors) => unknown) => make(tokens.lightColors) };
});
vi.mock('react-i18next', () => ({ useTranslation: () => {
  const labels = (environment.language === 'en' ? en : zh).list.menu.inbox;
  return { t: (key: string) => key.startsWith('devices.list.menu.inbox.')
    ? labels[key.split('.').at(-1) as keyof typeof labels] ?? key : key, i18n: { language: environment.language } };
} }));

const confirm = vi.fn();
const sheet = () => <TaskSnoozeSheet visible onClose={() => {}} onClosed={() => {}} onConfirm={confirm} />;
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 10, 13, 10));
  environment.window = { width: 1024, height: 720 };
  environment.screen = { width: 1200, height: 800 };
  environment.language = 'en';
  confirm.mockClear();
});
afterEach(() => { cleanup(); vi.useRealTimers(); });

it.each([
  ['short', 800, 290],
  ['narrow', 320, 760],
] as const)('opens a compact keyboard editor in a %s Android tablet split and saves the entered local time', (_, width, height) => {
  environment.window = { width, height };
  const view = render(sheet());
  fireEvent.click(view.getByTestId('home.snoozeCustom'));
  const input = view.getByRole('textbox', { name: 'Snooze session' }) as HTMLInputElement;
  expect(view.queryByTestId('date')).toBeNull();
  expect(view.queryByTestId('hourAndMinute')).toBeNull();
  expect(input.value).toBe('2026-11-13 11:00');
  expect(input.getAttribute('aria-description')).toBe('YYYY-MM-DD HH:mm');
  expect(view.getByTestId('scroll').getAttribute('data-keyboard-taps')).toBe('handled');
  fireEvent.change(input, { target: { value: '2026-12-01 20:09' } });
  fireEvent.keyDown(input, { key: 'Enter' });
  expect(confirm).not.toHaveBeenCalled();
  fireEvent.click(view.getByTestId('home.snoozeConfirm'));
  expect(confirm).toHaveBeenCalledWith(new Date(2026, 11, 1, 20, 9).toISOString());
});

it('preserves a focused partial draft while resizing the tablet and rejects invalid or expired dates', () => {
  const view = render(sheet());
  fireEvent.click(view.getByTestId('home.snoozeCustom'));
  expect(view.getByTestId('date')).not.toBeNull();
  environment.window = { width: 310, height: 640 };
  view.rerender(sheet());
  const input = view.getByRole('textbox', { name: 'Snooze session' }) as HTMLInputElement;
  input.focus();
  fireEvent.change(input, { target: { value: '2026-11-1' } });
  for (const window of [{ width: 310, height: 270 }, { width: 1024, height: 720 }, { width: 310, height: 640 }]) {
    environment.window = window;
    view.rerender(sheet());
    expect(view.getByRole('textbox', { name: 'Snooze session' })).toBe(input);
    expect(document.activeElement).toBe(input);
    expect(input.value).toBe('2026-11-1');
  }
  for (const value of ['2026-11-1', '2026-02-30 12:00', '2026-11-13 09:59', '2028-01-01 10:30']) {
    fireEvent.change(input, { target: { value } });
    fireEvent.click(view.getByTestId('home.snoozeConfirm'));
    expect(view.getByRole('alert').textContent).toBe('Choose a future date and time within one year.');
    expect(confirm).not.toHaveBeenCalled();
  }
  fireEvent.change(input, { target: { value: '2026-11-14 21:30' } });
  fireEvent.click(view.getByTestId('home.snoozeConfirm'));
  expect(confirm).toHaveBeenCalledExactlyOnceWith(new Date(2026, 10, 14, 21, 30).toISOString());
});

it('keeps Chinese input accessible and uses the existing localized date-validation message', () => {
  environment.language = 'zh-CN';
  environment.window = { width: 310, height: 640 };
  const view = render(sheet());
  fireEvent.click(view.getByTestId('home.snoozeCustom'));
  const input = view.getByRole('textbox', { name: '稍后处理' });
  expect(view.getByText('YYYY-MM-DD HH:mm')).not.toBeNull();
  fireEvent.change(input, { target: { value: '11/14/2026 12:30' } });
  fireEvent.click(view.getByTestId('home.snoozeConfirm'));
  expect(view.getByRole('alert').textContent).toBe('请选择未来一年内的日期和时间。');
  expect(confirm).not.toHaveBeenCalled();
});

it.each([
  ['full tablet', { width: 1024, height: 720 }, { width: 1200, height: 800 }],
  ['phone', { width: 390, height: 780 }, { width: 390, height: 820 }],
] as const)('retains the original native calendar and time dial on a %s', (_, window, screen) => {
  environment.window = window;
  environment.screen = screen;
  const view = render(sheet());
  fireEvent.click(view.getByTestId('home.snoozeCustom'));
  expect(view.getByTestId('date')).not.toBeNull();
  expect(view.getByTestId('hourAndMinute')).not.toBeNull();
  expect(view.queryByRole('textbox')).toBeNull();
});

it('preserves the native date and time editor on an iOS split window', () => {
  environment.window = { width: 320, height: 300 };
  const view = render(<IOSNativeSnoozeSheet visible onClose={() => {}} onClosed={() => {}} onConfirm={confirm} />);
  fireEvent.click(view.getByTestId('home.snoozeCustom'));
  expect(view.queryByRole('textbox')).toBeNull();
  const picker = view.getByTestId('home.snoozeDate');
  expect(picker.getAttribute('data-components')).toBe('date,hourAndMinute');
  fireEvent.click(picker);
  fireEvent.click(view.getByTestId('home.snoozeConfirm'));
  expect(confirm).toHaveBeenCalledExactlyOnceWith(new Date(2026, 11, 1, 20, 9).toISOString());
});
