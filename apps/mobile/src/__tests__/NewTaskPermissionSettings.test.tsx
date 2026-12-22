// @vitest-environment jsdom
import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { setMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { clearNewSessionPreferences, readNewSessionPreferences, saveNewTaskDefaultPermission } from '@/session/newSessionPreferenceStore';
import { NewTaskPermissionSettings } from '@/settings/NewTaskPermissionSettings';

const storage = vi.hoisted(() => new Map<string, string>());
const native = vi.hoisted(() => ({ menu: true }));
vi.mock('@react-native-async-storage/async-storage', () => ({ default: {
  getItem: vi.fn(async (key: string) => storage.get(key) ?? null),
  setItem: vi.fn(async (key: string, value: string) => { storage.set(key, value); }),
  removeItem: vi.fn(async (key: string) => { storage.delete(key); }),
} }));
vi.mock('react-native', () => ({ useWindowDimensions: () => ({ width: 390, height: 844 }) }));
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }));
vi.mock('react-i18next', async (importOriginal) => ({
  ...await importOriginal<typeof import('react-i18next')>(),
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('@/session/permissionPresentation', () => ({
  permissionPresentation: (id: string) => ({ label: id, description: `${id} description` }),
}));
vi.mock('@/platform/chrome', () => ({
  usesNativePullDownMenu: () => native.menu,
  NativePullDownMenu: ({ actions, children, disabled, onAction }: any) => <>
    {children}
    {native.menu && !disabled ? actions.map((action: any) => (
      <button aria-pressed={action.state === 'on'} key={action.id} onClick={() => onAction(action.id)}>{action.title}</button>
    )) : null}
  </>,
}));
vi.mock('@/session/SettingsGroupRows', () => ({
  SettingsGroup: ({ children, messages }: any) => <section>{children}
    {messages.filter(Boolean).map((message: any) => <p key={message.text}>{message.text}</p>)}</section>,
  ChoicePickerRow: ({ onPress, testID, value }: any) => <button data-testid={testID} onClick={onPress}>{`value:${value}`}</button>,
}));
vi.mock('@/session/SheetModal', () => ({ SheetModal: ({ children, visible }: any) => (visible ? children : null) }));
vi.mock('@/session/SheetSurface', () => ({ SheetSurface: ({ children }: any) => children }));
vi.mock('@/session/MobileChoicePickerList', () => ({
  MobileChoicePickerList: ({ onSelect, options }: any) => options.map((option: any) => (
    <button key={option.id} onClick={() => onSelect(option.id)}>{option.label}</button>
  )),
}));

const FOLLOW_LAST = 'settings.newTaskPermission.followLast';
const value = () => screen.getByTestId('settings.newTaskPermission.picker').textContent;
const stored = async () => (await readNewSessionPreferences()).defaultPermissionMode;

beforeEach(async () => {
  native.menu = true;
  setMobileAuthOwner('account-a');
  await clearNewSessionPreferences();
  storage.clear();
});
afterEach(cleanup);

it('follows the last selection by default, saves a fixed permission and can go back', async () => {
  render(<NewTaskPermissionSettings />);
  await waitFor(() => expect(value()).toBe(`value:${FOLLOW_LAST}`));
  fireEvent.click(screen.getByRole('button', { name: 'bypassPermissions' }));
  expect(value()).toBe('value:bypassPermissions');
  expect(await stored()).toBe('bypassPermissions');
  fireEvent.click(screen.getByRole('button', { name: FOLLOW_LAST }));
  expect(value()).toBe(`value:${FOLLOW_LAST}`);
  expect(await stored()).toBeUndefined();
});

it('offers the same choices in a sheet when the native menu is unavailable', async () => {
  native.menu = false;
  render(<NewTaskPermissionSettings />);
  await waitFor(() => expect(value()).toBe(`value:${FOLLOW_LAST}`));
  fireEvent.click(screen.getByTestId('settings.newTaskPermission.picker'));
  fireEvent.click(screen.getByRole('button', { name: 'auto' }));
  expect(screen.queryByRole('button', { name: 'auto' })).toBeNull();
  expect(await stored()).toBe('auto');
});

it('shows the saved value again when saving fails', async () => {
  await saveNewTaskDefaultPermission('auto');
  render(<NewTaskPermissionSettings />);
  await waitFor(() => expect(value()).toBe('value:auto'));
  vi.mocked(AsyncStorage.setItem).mockRejectedValueOnce(new Error('full'));
  fireEvent.click(screen.getByRole('button', { name: 'bypassPermissions' }));
  await waitFor(() => expect(screen.getByText('settings.newTaskPermission.saveFailed')).toBeTruthy());
  await waitFor(() => expect(value()).toBe('value:auto'));
});

it('shows the setting of the account that is signed in', async () => {
  await saveNewTaskDefaultPermission('bypassPermissions');
  render(<NewTaskPermissionSettings />);
  await waitFor(() => expect(value()).toBe('value:bypassPermissions'));
  act(() => setMobileAuthOwner('account-b'));
  await waitFor(() => expect(value()).toBe(`value:${FOLLOW_LAST}`));
});
