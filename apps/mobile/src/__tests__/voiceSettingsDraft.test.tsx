// @vitest-environment jsdom
import React, { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import VoiceSettingsScreen from '../../app/settings/voice';

const h = vi.hoisted(() => ({
  auth: { isAuthenticated: true, accountGeneration: 1, deviceId: 'phone', apiFetch: vi.fn() },
  presence: { deviceId: 'host', deviceName: 'Studio', platform: 'darwin', online: true },
  invoke: vi.fn(), openLink: vi.fn(async () => {}), speaker: { supported: false },
}));
vi.mock('@/auth/AuthContext', () => ({ useAuth: () => h.auth }));
vi.mock('@/config/env', () => ({ DEVICE_LINK_API_BASE_URL: '', getActiveMobileSessionRealm: () => 'global' }));
vi.mock('@/device-link/DeviceLinkContext', () => ({ useDeviceLink: () => ({ lastPresenceSnapshot: h.presence }) }));
vi.mock('@/device-link/useDeviceLinkActions', () => ({ useDeviceLinkActions: () => h }));
vi.mock('@/session/mobileSpeakerFilter', () => ({
  getMobileSpeakerFilterSnapshot: () => h.speaker, subscribeMobileSpeakerFilter: () => () => {},
  hydrateMobileSpeakerFilter: async () => {},
}));
vi.mock('@/session/mobileVoiceDictionaryCache', () => ({
  hydrateAllCachedMobileVoiceDictionaries: async () => [], readCachedMobileVoiceDictionarySnapshot: () => null,
  subscribeMobileVoiceDictionaryCache: () => () => {},
}));
vi.mock('expo-router', () => ({ useRouter: () => ({}), useLocalSearchParams: () => ({}) }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('lucide-react-native', () => ({ Check: () => null, ChevronDown: () => null, ChevronUp: () => null, RefreshCw: () => null }));
vi.mock('@/theme', () => ({
  useTheme: () => ({ colors: {} }), useThemedStyles: () => ({}), iconSize: {}, iconStroke: {}, spacing: {},
}));
vi.mock('react-native', () => ({
  Platform: { OS: 'android' }, ActivityIndicator: () => null,
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  Pressable: ({ children, onPress, disabled, testID }: {
    children?: ReactNode; onPress: () => void; disabled?: boolean; testID?: string;
  }) => <button data-id={testID} disabled={disabled} onClick={onPress}>{children}</button>,
}));
vi.mock('@/components/AppText', () => ({
  Text: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
  TextInput: ({ value, onChangeText }: { value: string; onChangeText: (value: string) => void }) =>
    <input value={value} onChange={event => onChangeText(event.currentTarget.value)} />,
}));
vi.mock('@/settings/SettingsSubpage', () => ({
  SettingsSubpage: ({ children, headerRight }: { children: ReactNode; headerRight?: ReactNode }) =>
    <div>{headerRight}{children}</div>,
}));
vi.mock('@/session/SettingsGroupRows', () => ({
  SettingsGroup: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  SettingsSwitchRow: () => null, ActionInfoRow: () => null,
}));

const devices = [
  { ...h.presence, name: 'Studio' },
  { ...h.presence, deviceId: 'other', name: 'Workstation' },
];
let host: HTMLDivElement;
let root: Root;
let finishListing: () => void;
const input = () => host.querySelector('input');
const button = (key: string) => [...host.querySelectorAll('button')].find(b =>
  b.textContent === 'message.voiceCall.settings.' + key || b.dataset.id === key)!;
const reads = () => h.invoke.mock.calls.filter(([, , [request]]) => request.op === 'get-settings').map(([id]) => id);

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  h.presence = { ...h.presence, deviceName: 'Studio', online: true };
  h.auth.apiFetch.mockReturnValue(new Promise(resolve => { finishListing = () => resolve({ devices }); }));
  h.invoke.mockReset();
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

async function start(mode: 'realtime' | 'speech') {
  const model = { id: 'synth', name: 'Synth', providerId: 'example', providerName: 'Example' };
  const selection = { modelId: model.id, providerId: model.providerId, voice: 'alloy' };
  h.invoke.mockImplementation(async (_host, _channel, [request]) => request.op === 'get-voices' ? { voices: [] } : {
    globalMode: mode, models: [{ ...model, protocol: 'openai-realtime', systemVoices: [] }],
    globalRealtimeSelection: { ...selection, protocol: 'openai-realtime' },
    speechModels: [{ ...model, protocol: 'openai' }],
    globalSpeechSelection: { ...selection, mode: 'speech', protocol: 'openai' },
  });
  await act(async () => root.render(<VoiceSettingsScreen />));
  act(() => button('manualVoice').click());
  const editor = input()!;
  act(() => {
    editor.focus();
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(editor, 'custom-新音色');
    editor.dispatchEvent(new Event('input', { bubbles: true }));
  });
  expect(input()?.value).toBe('custom-新音色');
  return editor;
}

it.each(['realtime', 'speech'] as const)('keeps the %s draft when an initial host list arrives after presence', async mode => {
  const editor = await start(mode);
  await act(async () => finishListing());
  expect(input()).toBe(editor);
  expect(input()?.value).toBe('custom-新音色');
  expect(document.activeElement).toBe(editor);
  expect(reads()).toEqual(['host']);
  await act(async () => button('applyVoice').click());
  expect(h.invoke).toHaveBeenCalledWith('host', expect.any(String), [expect.objectContaining({
    op: 'set-settings', [mode + 'Selection']: expect.objectContaining({ voice: 'custom-新音色' }),
  })]);
});

it('does not reset the manual editor when the same computer changes name', async () => {
  const editor = await start('realtime');
  h.presence = { ...h.presence, deviceName: 'Renamed' };
  await act(async () => root.render(<VoiceSettingsScreen />));
  expect(input()).toBe(editor);
  expect(reads()).toEqual(['host']);
});

it('still resets on disconnect or a computer change and honors explicit refresh', async () => {
  await start('realtime');
  h.presence = { ...h.presence, online: false };
  await act(async () => root.render(<VoiceSettingsScreen />));
  expect(input()).toBeNull();
  await act(async () => finishListing());
  expect(reads()).toEqual(['host', 'host']);
  act(() => button('manualVoice').click());
  await act(async () => button('settings.voice.host.other').click());
  expect(input()).toBeNull();
  await act(async () => button('settings.voice.refreshButton').click());
  expect(reads()).toEqual(['host', 'host', 'other', 'other']);
});
