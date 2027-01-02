// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { within } from '@testing-library/dom';
import userEvent from '@testing-library/user-event';
import { expect, it, onTestFinished, vi } from 'vitest';
import { RichAnswer } from '@/session/RichAnswer';

const device = vi.hoisted(() => ({ os: 'android', width: 1200, height: 800 }));
vi.mock('react-native', () => ({
  Platform: { get OS() { return device.os; } },
  Dimensions: { get: (kind: string) => kind === 'screen' ? device : { width: 320, height: 560 } },
  View: ({ children }: any) => <div>{children}</div>,
  Text: ({ children }: any) => <span>{children}</span>,
  TextInput: ({ accessibilityLabel, value, onChangeText }: any) =>
    <input aria-label={accessibilityLabel} value={value} onChange={event => onChangeText(event.target.value)} />,
  Pressable: ({ children, accessibilityLabel, accessibilityState, onPress }: any) =>
    <button aria-label={accessibilityLabel} aria-pressed={accessibilityState?.selected} onClick={onPress}>{children}</button>,
  AppState: { addEventListener: () => ({ remove() {} }) },
}));
vi.mock('@/session/NativePreviewModal', () => ({ NativePreviewModal: () => null }));
vi.mock('@react-native-async-storage/async-storage', () => ({ default: { getItem: async () => null, setItem: async () => undefined } }));
vi.mock('lucide-react-native', () => Object.fromEntries([
  'Mail', 'CalendarDays', 'Folder', 'ChartColumn', 'Check', 'Info', 'Clock', 'MapPin', 'Coffee', 'Image', 'Users', 'Star', 'Plus', 'X',
].map(name => [name, () => null])));
vi.mock('react-native-svg', () => ({}));
vi.mock('@/auth/AuthContext', () => ({ useAuth: () => ({ user: { id: 'table-test' } }) }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/theme/ThemeProvider', () => ({ useTheme: () => ({ colors: {} }) }));
vi.mock('@/theme', () => ({
  useTheme: () => ({ colors: {} }), iconSize: {}, iconStroke: {},
  useThemedStyles: () => ({ text: {}, heading: {}, caption: {}, iconTitle: {}, statValue: {}, buttonText: {}, input: {} }),
}));

const remove = 'message.richAnswer.removeRow';
async function table(os: string, width: number, height: number, label = 'Stops') {
  Object.assign(device, { os, width, height });
  const source = JSON.stringify({ version: 1, seq: 1, op: 'create', id: 'table', kind: 'table', props: {
    label, bind: 'stops',
    columns: [
      { key: 'name', label: 'Name', input: 'text' },
      { key: 'fare', label: 'Fare', input: 'select', options: [{ label: 'Express', value: 'express' }] },
    ],
    default: [{ name: 'A' }, { name: 'B' }, { name: 'C' }],
  } }) + '\n';
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  onTestFinished(() => { act(() => root.unmount()); host.remove(); });
  await act(async () => root.render(<RichAnswer source={source} complete stateKey={[os, width, height, label].join(':')} renderMarkdown={text => text} />));
  return within(host);
}

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

it('distinguishes row controls in a narrow Android tablet pane and renumbers them after edits', async () => {
  const ui = await table('android', 1200, 800);
  const user = userEvent.setup({ delay: null });
  const second = ui.getByRole('textbox', { name: 'Name, Stops, 2 / 3' });
  second.focus();
  await act(async () => user.keyboard('2{Tab}'));
  const express = ui.getByRole('button', { name: 'Express, Fare, Stops, 2 / 3' });
  expect(document.activeElement).toBe(express);
  await act(async () => user.keyboard('{Enter}{Tab}'));
  expect(ui.getByRole('button', { pressed: true })).toBe(express);
  expect(document.activeElement).toBe(ui.getByRole('button', { name: remove + ', Stops, 2 / 3' }));
  expect(ui.getByDisplayValue('B2')).toBe(second);
  await act(async () => user.keyboard(' '));
  expect(ui.getAllByRole('textbox').map(input => (input as HTMLInputElement).value)).toEqual(['A', 'C']);
  expect(ui.getByDisplayValue('C')).toBe(ui.getByRole('textbox', { name: 'Name, Stops, 2 / 2' }));
  expect(ui.queryAllByRole('button', { pressed: true })).toHaveLength(0);
  expect(ui.getByRole('button', { name: remove + ', Stops, 2 / 2' }).textContent).toBe(remove);
  ui.getByRole('button', { name: 'message.richAnswer.addRow' }).focus();
  await act(async () => user.keyboard('{Enter}'));
  expect(ui.getByDisplayValue('')).toBe(ui.getByRole('textbox', { name: 'Name, Stops, 3 / 3' }));
  expect(ui.getByRole('button', { name: 'Express, Fare, Stops, 3 / 3' }).textContent).toBe('Express');
});

it('uses the row position without leaking cell text for an untitled tablet table', async () => {
  const ui = await table('android', 600, 960, '');
  expect(ui.getByDisplayValue('A')).toBe(ui.getByRole('textbox', { name: 'Name, 1 / 3' }));
  expect(ui.getByRole('button', { name: remove + ', 3 / 3' }).textContent).toBe(remove);
});

it.each([
  ['android', 1000, 599],
  ['ios', 1200, 800],
] as const)('keeps the original control names on %s %ix%i', async (os, width, height) => {
  const ui = await table(os, width, height);
  expect(ui.getAllByRole('textbox', { name: 'Name' })).toHaveLength(3);
  expect(ui.getAllByRole('button', { name: 'Express' })).toHaveLength(3);
  expect(ui.getAllByRole('button', { name: remove })).toHaveLength(3);
});
