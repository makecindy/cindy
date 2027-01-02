// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  auth: { isAuthenticated: true, deviceId: 'phone', accountGeneration: 1, apiFetch: vi.fn() },
  deviceLink: { lastPresenceBatch: null as null | object[], lastPresenceSnapshot: null },
  invoke: vi.fn(async () => { throw new Error('timeout'); }),
  openLink: vi.fn(async () => {}),
}));
vi.mock('react-native', async () => {
  const { createElement: el, Fragment } = await import('react');
  const Box = ({ children, testID, accessibilityRole }: any) => el('div', { 'data-testid': testID, role: accessibilityRole }, children);
  return {
    ActivityIndicator: () => null, Alert: { alert: vi.fn() }, AppState: { addEventListener: () => ({ remove: () => {} }) }, KeyboardAvoidingView: Box, Platform: { OS: 'ios' },
    StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 }, View: Box,
    Modal: ({ children, visible }: any) => (visible ? el('div', {}, children) : null),
    Pressable: ({ children, onPress, disabled, testID }: any) => el('button', { onClick: onPress, disabled, 'data-testid': testID }, children),
    FlatList: ({ data, renderItem, keyExtractor, ListHeaderComponent, ListFooterComponent }: any) => el('div', {},
      ListHeaderComponent, data.map((item: any) => el(Fragment, { key: keyExtractor(item) }, renderItem({ item }))), ListFooterComponent),
  };
});
vi.mock('react-native-safe-area-context', async () => ({ SafeAreaView: (await import('react-native')).View }));
vi.mock('lucide-react-native', () => ({ CircleAlert: () => null, Info: () => null, RefreshCw: () => null, X: () => null }));
vi.mock('expo-router', () => ({ useRouter: () => ({}), useLocalSearchParams: () => ({}) }));
vi.mock('react-i18next', () => {
  const t = (key: string) => key;
  return { useTranslation: () => ({ t }) };
});
vi.mock('@react-native-async-storage/async-storage', () => ({
  default: { getItem: async () => null, setItem: async () => {}, removeItem: async () => {}, getAllKeys: async () => [] },
}));
vi.mock('@/auth/secureStorage', () => ({ getSecureItem: async () => null, setSecureItem: async () => {}, deleteSecureItem: async () => {} }));
vi.mock('@/platform/chrome', () => ({ NativePullDownMenu: ({ children }: any) => children, SimpleStackHeader: () => null, simpleScrollInsetProps: {}, simpleScrollScreenSafeAreaEdges: () => [], usesNativePullDownMenu: () => false }));
vi.mock('@/voice-call/VoiceChoiceSheet', () => ({ VoiceChoiceSheet: () => null }));
vi.mock('@/settings/SettingsSubpage', async () => ({ SettingsSubpage: (await import('react-native')).View }));
vi.mock('@/session/SettingsGroupRows', async () => {
  const { View } = await import('react-native');
  return { useSettingsRowStyles: () => ({}), SettingsGroup: View, SettingsSwitchRow: () => null, ActionInfoRow: () => null, ChoicePickerRow: () => null };
});
vi.mock('@/components/AppText', async () => {
  const { createElement: el } = await import('react');
  return { Text: ({ children }: any) => el('span', {}, children), TextInput: () => null };
});
vi.mock('@/theme', async () => ({
  ...(await import('@/theme/tokens')), useTheme: () => ({ colors: {} }), useThemedStyles: (make: any) => make({}),
}));
vi.mock('@/session/mobileSpeakerFilter', () => {
  const snapshot = { supported: false };
  return { getMobileSpeakerFilterSnapshot: () => snapshot, hydrateMobileSpeakerFilter: async () => {}, subscribeMobileSpeakerFilter: () => () => {} };
});
vi.mock('@/auth/AuthContext', () => ({ useAuth: () => h.auth }));
vi.mock('@/device-link/DeviceLinkContext', () => ({ useDeviceLink: () => h.deviceLink }));
vi.mock('@/device-link/useDeviceLinkActions', () => {
  const actions = { invoke: h.invoke, openLink: h.openLink };
  return { useDeviceLinkActions: () => actions };
});

import { getMobileAuthOwner, setMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { activateDeviceDirectoryScope, installDeviceDirectoryStorage, putCachedDeviceDirectory, resetDeviceDirectoryCacheForTests } from '@/device-link/deviceDirectoryCache';
import { getSelfHostedRelayRouteGeneration } from '@/device-link/selfHostedRelayRouting';
import { applyMobileVoiceDictionarySnapshot } from '@/session/mobileVoiceDictionaryCache';
import VoiceSettingsScreen from '../../app/settings/voice';
import VoiceDictionaryScreen from '../../app/settings/voice-dictionary';

const desktop = { deviceId: 'mac', name: 'Studio', platform: 'darwin', online: false };
const pages = [
  { name: 'dictionary', Page: VoiceDictionaryScreen, failed: 'settings.mcp.errors.loadDevicesFailed', retry: 'devices.resources.retry', empty: 'settings.voiceDictionary.noDesktops', offline: 'settings.voiceDictionary.offlineHint' },
  { name: 'voice', Page: VoiceSettingsScreen, failed: 'message.voiceCall.settings.loadFailed', retry: 'message.voiceCall.settings.retry', empty: 'settings.voice.noOnlineHost', offline: 'message.voiceCall.settings.offline' },
];
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
function pending() {
  let resolve!: (value: unknown) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise((done, fail) => { resolve = done; reject = fail; });
  h.auth.apiFetch.mockReturnValueOnce(promise);
  return { resolve, reject };
}

beforeEach(() => {
  setMobileAuthOwner('owner-a');
  h.auth = { isAuthenticated: true, deviceId: 'phone', accountGeneration: 1, apiFetch: vi.fn(async () => ({ devices: [] })) };
  h.deviceLink = { lastPresenceBatch: null, lastPresenceSnapshot: null };
});
afterEach(() => { cleanup(); resetDeviceDirectoryCacheForTests(); setMobileAuthOwner(null); });

describe.each(pages)('$name settings when the computer list cannot be read', ({ Page, failed, retry, empty, offline }) => {
  it('reports the failure, then reads the list again on retry', async () => {
    h.auth.apiFetch.mockRejectedValueOnce(new Error('offline'));
    render(<Page />);
    await settle();
    expect(screen.queryByText(empty)).toBeNull();
    expect(screen.getByRole('alert').textContent).toContain(failed);

    const second = pending();
    fireEvent.click(screen.getByText(retry));
    await settle();
    expect(h.auth.apiFetch).toHaveBeenCalledTimes(2);
    expect(screen.getByText(failed)).toBeTruthy();
    expect((screen.getByText(retry).closest('button') as HTMLButtonElement).disabled).toBe(true);

    second.reject(new Error('offline'));
    await settle();
    expect((screen.getByText(retry).closest('button') as HTMLButtonElement).disabled).toBe(false);

    h.auth.apiFetch.mockResolvedValueOnce({ devices: [desktop] });
    fireEvent.click(screen.getByText(retry));
    await settle();
    expect(screen.queryByText(failed)).toBeNull();
    expect(screen.getByText(offline)).toBeTruthy();
  });

  it('still says there is no computer when the list is really empty', async () => {
    render(<Page />);
    await settle();
    expect(screen.getByText(empty)).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('keeps cached computers after a failed read', async () => {
    installDeviceDirectoryStorage({ getItem: async () => null, setItem: async () => {}, removeItem: async () => {}, getAllKeys: async () => [] } as never);
    await activateDeviceDirectoryScope('owner-a', 'relay');
    putCachedDeviceDirectory(getMobileAuthOwner(), getSelfHostedRelayRouteGeneration(), [desktop] as never);
    h.auth.apiFetch.mockRejectedValueOnce(new Error('offline'));
    render(<Page />);
    await settle();
    expect(screen.getByText(offline)).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('drops the failure once a computer comes online', async () => {
    h.auth.apiFetch.mockRejectedValueOnce(new Error('offline'));
    const view = render(<Page />);
    await settle();
    expect(screen.getByText(failed)).toBeTruthy();
    h.deviceLink = { ...h.deviceLink, lastPresenceBatch: [{ deviceId: 'mac', deviceName: 'Studio', platform: 'darwin', online: false }] };
    view.rerender(<Page />);
    await settle();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByText(offline)).toBeTruthy();
  });

  it('ignores a failure that arrives after the account changed', async () => {
    const old = pending();
    const view = render(<Page />);
    await act(async () => { setMobileAuthOwner('owner-b'); });
    old.reject(new Error('offline'));
    await settle();
    expect(screen.queryByRole('alert')).toBeNull();
    h.auth = { ...h.auth, accountGeneration: 2 };
    view.rerender(<Page />);
    await settle();
    expect(screen.getByText(empty)).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('does not carry a shown failure over to the next account', async () => {
    h.auth.apiFetch.mockRejectedValueOnce(new Error('offline'));
    const view = render(<Page />);
    await settle();
    expect(screen.getByText(failed)).toBeTruthy();
    pending();
    await act(async () => { setMobileAuthOwner('owner-b'); });
    h.auth = { ...h.auth, accountGeneration: 2 };
    view.rerender(<Page />);
    await settle();
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

it('keeps cached dictionary entries and offers a retry after a failed read', async () => {
  await applyMobileVoiceDictionarySnapshot('mac', {
    ok: true, entries: [{ text: 'Cindy', aliases: [] }],
  } as never);
  h.auth.apiFetch.mockRejectedValueOnce(new Error('offline'));
  render(<VoiceDictionaryScreen />);
  await settle();
  expect(screen.getByText('Cindy')).toBeTruthy();
  expect(screen.getByRole('alert').textContent).toContain('settings.mcp.errors.loadDevicesFailed');

  const second = pending();
  fireEvent.click(screen.getByText('devices.resources.retry'));
  await settle();
  expect(h.auth.apiFetch).toHaveBeenCalledTimes(2);
  expect(screen.getByText('Cindy')).toBeTruthy();
  expect(screen.getByRole('alert').textContent).toContain('settings.mcp.errors.loadDevicesFailed');
});
