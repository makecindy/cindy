// @vitest-environment jsdom
import React from 'react';
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import NotificationSettingsScreen from '../../app/settings/notifications';

const state = vi.hoisted(() => ({ paused: true, stored: '0' as string | null, foreground: new Set<(event: string) => void>() }));
const read = vi.hoisted(() => vi.fn(async () => state.stored));
const save = vi.hoisted(() => vi.fn(async (value: string | null) => { state.stored = value; }));
const resume = vi.hoisted(() => vi.fn(async () => { state.paused = false; }));
vi.mock('@react-native-async-storage/async-storage', () => ({ default: {
  getItem: read, setItem: (_key: string, value: string) => save(value), removeItem: () => save(null),
} }));
vi.mock('../../modules/cindy-chat-notifications/src', () => ({ default: { isPaused: async () => state.paused, resume } }));
vi.mock('react-native', () => ({
  Platform: { OS: 'android' }, View: 'div', useWindowDimensions: () => ({ height: 800, width: 1024 }),
  AppState: { addEventListener: (_name: string, handler: (event: string) => void) => {
    state.foreground.add(handler);
    return { remove: () => state.foreground.delete(handler) };
  } },
}));
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0 }) }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/auth/AuthContext', () => ({ useAuth: () => ({}) }));
vi.mock('@/config/env', () => ({}));
vi.mock('@/device-link/selfHostedRelay', () => ({ useSelfHostedRelay: () => null }));
vi.mock('@/device-link/remoteStatus', () => ({ formatRemoteError: (error: Error) => error.message }));
vi.mock('@/notifications/pushNotifications', () => ({
  isPushSupported: () => true, readPushEnabled: async () => true, readPushPreviewEnabled: async () => true,
}));
vi.mock('@/widgets/agentActivityPush', () => ({ agentActivityNative: null }));
vi.mock('@/widgets/liveActivityPreference', () => ({}));
vi.mock('@/platform/AdaptiveWindowContext', () => ({ usePaneViewport: () => ({ width: 704 }) }));
vi.mock('@/settings/SettingsSubpage', () => ({
  SettingsSubpage: ({ children, overlays }: React.PropsWithChildren<{ overlays: React.ReactNode }>) => <>{children}{overlays}</>,
}));
vi.mock('@/session/SettingsGroupRows', () => ({
  SettingsGroup: ({ children }: React.PropsWithChildren) => children, SettingsSwitchRow: () => null,
  ChoicePickerRow: ({ value, onPress }: { value: string; onPress(): void }) => <button onClick={onPress}>{value}</button>,
}));
vi.mock('@/session/SheetModal', () => ({
  SheetModal: ({ visible, children }: React.PropsWithChildren<{ visible: boolean }>) => visible ? children : null,
}));
vi.mock('@/session/SheetSurface', () => ({ SheetSurface: ({ children }: React.PropsWithChildren) => children }));
vi.mock('@/session/MobileChoicePickerList', () => ({
  MobileChoicePickerList: ({ options, onSelect }: { options: { id: string }[]; onSelect(id: string): void }) =>
    options.map(({ id }) => <button key={id} onClick={() => onSelect(id)}>{id}</button>),
}));

afterEach(() => {
  cleanup();
  state.paused = true;
  state.stored = '0';
  vi.clearAllMocks();
});

const modeKey = (value: string) => `settings.notifications.backgroundModes.${value}`;

it.each(['on', 'auto'])('shows a late background choice (%s) in the reopened Android settings pane', async mode => {
  let finish!: () => void;
  save.mockImplementationOnce(value => new Promise<void>(resolve => {
    finish = () => { state.stored = value; resolve(); };
  }));
  const page = render(<NotificationSettingsScreen key="first" />);
  fireEvent.click(await page.findByText(modeKey('off')));
  fireEvent.click(page.getByText(mode));
  page.rerender(<NotificationSettingsScreen key="reopened" />);
  await page.findByText(modeKey('off'));
  await act(async () => { finish(); });
  expect(resume).toHaveBeenCalledOnce();
  expect(state.stored).toBe(mode === 'on' ? '1' : null);
  expect(page.getByRole('button').textContent).toBe(modeKey(mode));
  expect(read).toHaveBeenCalledOnce();
});

it('keeps a notification-bar stop if an older read completes late', async () => {
  state.paused = false;
  state.stored = '1';
  let finish!: () => void;
  read.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve('1'); }));
  const page = render(<NotificationSettingsScreen />);
  await act(async () => {});
  expect(read).toHaveBeenCalledOnce();
  state.paused = true;
  await act(async () => { for (const notify of state.foreground) notify('active'); });
  expect(page.getByRole('button').textContent).toBe(modeKey('off'));
  await act(async () => { finish(); });
  expect(page.getByRole('button').textContent).toBe(modeKey('off'));
  expect(save).not.toHaveBeenCalled();
  expect(resume).not.toHaveBeenCalled();
});
