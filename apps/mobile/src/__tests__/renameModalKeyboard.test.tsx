// @vitest-environment jsdom
import { act, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { within } from '@testing-library/dom';
import userEvent from '@testing-library/user-event';
import { expect, it, onTestFinished, vi } from 'vitest';
import { RenameDeviceModal } from '@/session/RenameDeviceModal';
import { RenameSessionModal } from '@/session/RenameSessionModal';

const device = vi.hoisted(() => ({ os: 'android', width: 1200, height: 800 }));
vi.mock('react-native', () => ({
  Platform: { get OS() { return device.os; } },
  Dimensions: { get: (kind: string) => kind === 'screen' ? device : { width: 320, height: 480 } },
  Modal: ({ children, visible }: any) => visible ? children : null,
  ScrollView: ({ children }: any) => children,
  View: ({ children }: any) => <div>{children}</div>,
  Text: ({ children }: any) => <span>{children}</span>,
  TextInput: ({ autoFocus, editable, value, onChangeText, onSubmitEditing, submitBehavior }: any) =>
    <input autoFocus={autoFocus} readOnly={!editable} value={value} data-submit={submitBehavior}
      onChange={event => onChangeText(event.target.value)}
      onKeyDown={event => {
        if (event.key !== 'Enter' || !editable) return;
        onSubmitEditing();
        if (submitBehavior !== 'submit') event.currentTarget.blur();
      }} />,
  StyleSheet: { create: (styles: unknown) => styles, absoluteFill: {} },
}));
vi.mock('@/platform/AdaptiveWindowContext', () => ({ useAdaptiveWindow: () => ({
  width: 320, height: 480, regularWidth: false, regularHeight: false,
  insets: { left: 0, right: 0, top: 0, bottom: 0 }, regions: [],
}) }));
vi.mock('@/session/useMobileKeyboardState', () => ({ useMobileKeyboardState: () => ({ height: 0 }) }));
vi.mock('@/theme', () => ({ useThemedStyles: () => ({}), useTheme: () => ({ colors: {} }), spacing: { lg: 16 } }));
vi.mock('@/theme/ThemeProvider', () => ({ useTheme: () => ({ colors: {} }) }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/components/MobilePrimitives', () => ({
  MainWindowActionGroup: ({ primaryActions: [save], cancelAction }: any) => <>
    <button disabled={save.disabled} onClick={save.onPress}>{save.label}</button>
    <button disabled={cancelAction.disabled} onClick={cancelAction.onPress}>{cancelAction.label}</button>
  </>,
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

function open(kind: string, os: string, width: number, height: number, busy?: 'saving' | 'generating') {
  Object.assign(device, { os, width, height });
  const confirm = vi.fn();
  const cancel = vi.fn();
  function Editor() {
    const [draft, onChangeDraft] = useState(busy ? '' : 'Before');
    const props = { draft, onChangeDraft, onCancel: cancel, onConfirm: () => confirm(draft), saving: busy === 'saving', visible: true };
    return kind === 'device' ? <RenameDeviceModal {...props} error={null} />
      : <RenameSessionModal {...props} generating={busy === 'generating'} />;
  }
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  onTestFinished(() => { act(() => root.unmount()); host.remove(); });
  act(() => root.render(<Editor />));
  const ui = within(host);
  return {
    input: ui.getByRole('textbox') as HTMLInputElement,
    save: ui.getByRole('button', { name: 'devices.common.save' }) as HTMLButtonElement,
    user: userEvent.setup({ delay: null }), confirm, cancel,
  };
}

it.each([
  ['session', 1200, 800],
  ['device', 600, 960],
] as const)('keeps editing a blank %s name on an Android tablet until a valid submission', async (kind, width, height) => {
  const { input, save, user, confirm, cancel } = open(kind, 'android', width, height);
  await act(async () => user.clear(input));
  expect(save.disabled).toBe(true);
  await act(async () => user.keyboard('{Enter}'));
  expect(document.activeElement).toBe(input);
  await act(async () => user.keyboard('   '));
  await act(async () => user.keyboard('{Enter}'));
  expect(document.activeElement).toBe(input);
  expect(confirm).not.toHaveBeenCalled();
  expect(cancel).not.toHaveBeenCalled();
  await act(async () => user.keyboard('After'));
  expect(save.disabled).toBe(false);
  await act(async () => user.keyboard('{Enter}'));
  expect(confirm).toHaveBeenCalledExactlyOnceWith('   After');
  expect(document.activeElement).not.toBe(input);
});

it.each([
  ['session', 'android', 920, 599],
  ['device', 'android', 920, 599],
  ['session', 'ios', 1200, 800],
  ['device', 'ios', 1200, 800],
] as const)('preserves normal blur for a blank %s name on %s %ix%i', async (kind, os, width, height) => {
  const { input, user, confirm } = open(kind, os, width, height);
  await act(async () => user.clear(input));
  await act(async () => user.keyboard('{Enter}'));
  expect(document.activeElement).not.toBe(input);
  expect(confirm).not.toHaveBeenCalled();
});

it.each([['device', 'saving'], ['session', 'saving'], ['session', 'generating']] as const)(
  'does not override the disabled %s input while %s', (kind, busy) => {
    const { input, save } = open(kind, 'android', 1200, 800, busy);
    expect(input.readOnly).toBe(true);
    expect(input.hasAttribute('data-submit')).toBe(false);
    expect(save.disabled).toBe(true);
  },
);
