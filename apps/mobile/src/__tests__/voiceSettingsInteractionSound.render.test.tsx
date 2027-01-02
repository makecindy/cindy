// @vitest-environment jsdom
import React, { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { DL_VOICE_CALL_CHANNEL } from '@cindy/device-link';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  __resetMobileVoiceInteractionSoundCacheForTests,
  clearAllMobileVoiceInteractionSounds,
  hydrateMobileVoiceInteractionSounds,
  readCachedMobileVoiceInteractionSound,
  resolveMobileVoiceInteractionSound,
  setMobileVoiceInteractionSoundAccountScope,
} from '@/session/mobileVoiceInteractionSoundStore';
import type { VoiceChoiceSheetContent } from '@/voice-call/VoiceChoiceSheet';
import { resetVoiceSettingsStore } from '@/voice-call/voiceSettingsStore';
import VoiceSettingsScreen from '../../app/settings/voice';

const h = vi.hoisted(() => ({
  invoke: vi.fn(),
  openLink: vi.fn(async () => undefined),
  generation: 1,
  speakerFilter: { supported: false },
  storage: new Map<string, string>(),
  devices: ['A', 'B'].map((deviceId) => ({ deviceId, name: deviceId, online: true })),
}));

vi.mock('@react-native-async-storage/async-storage', () => ({
  default: {
    getItem: async (key: string) => h.storage.get(key) ?? null,
    multiGet: async (keys: readonly string[]) =>
      keys.map((key) => [key, h.storage.has(key) ? (h.storage.get(key) ?? '') : null] as [string, string | null]),
    setItem: async (key: string, value: string) => { h.storage.set(key, value); },
    removeItem: async (key: string) => { h.storage.delete(key); },
  },
}));
vi.mock('expo-router', () => ({
  useLocalSearchParams: () => ({ deviceId: 'A' }),
  useRouter: () => ({}),
}));
vi.mock('react-native', () => ({
  ActivityIndicator: () => null,
  Alert: { alert: vi.fn() },
  AppState: { addEventListener: () => ({ remove: () => undefined }) },
  Pressable: ({ children, onPress, disabled, testID }: {
    children: ReactNode; onPress: () => void; disabled?: boolean; testID?: string;
  }) => <button onClick={onPress} disabled={disabled} data-testid={testID}>{children}</button>,
  StyleSheet: { create: (styles: unknown) => styles },
  View: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));
vi.mock('@/auth/authOwnerGeneration', () => ({ subscribeMobileAuthOwner: () => () => undefined }));
vi.mock('@/device-link/selfHostedRelayRouting', () => ({
  subscribeSelfHostedRelayRoute: () => () => undefined,
}));
vi.mock('@/platform/chrome', () => ({
  NativePullDownMenu: ({ children }: { children: ReactNode }) => children,
  usesNativePullDownMenu: () => false,
}));
vi.mock('@/components/ErrorNotice', () => ({
  ErrorNotice: ({ message, actions }: { message: string; actions?: ReactNode }) => <div>{message}{actions}</div>,
  ErrorNoticeAction: () => null,
}));
vi.mock('@/voice-call/VoiceChoiceSheet', () => ({
  VoiceChoiceSheet: ({ content, visible, onClose }: {
    content: VoiceChoiceSheetContent | null; visible: boolean; onClose(): void;
  }) => <>{visible && content?.sections.flatMap((section) => section.choices).map((choice) => (
    <button data-testid={`settings.voice.option.${choice.id}`} key={choice.id}
      onClick={() => { content.onSelect(choice.id); onClose(); }} />
  ))}</>,
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@cindy/maker-shared', () => ({ resolveCindyRealtimePerMinuteRange: () => null }));
vi.mock('@/auth/AuthContext', () => ({ useAuth: () => ({ accountGeneration: h.generation }) }));
vi.mock('@/config/env', () => ({ getActiveMobileSessionRealm: () => 'global' }));
vi.mock('@/components/AppText', () => ({
  Text: ({ children }: { children: ReactNode }) => <span>{children}</span>,
  TextInput: () => null,
}));
vi.mock('@/device-link/useDeviceLinkActions', () => ({
  useDeviceLinkActions: () => ({ invoke: h.invoke, openLink: h.openLink }),
}));
vi.mock('@/session/mobileSpeakerFilter', () => ({
  getMobileSpeakerFilterSnapshot: () => h.speakerFilter,
  hydrateMobileSpeakerFilter: async () => undefined,
  subscribeMobileSpeakerFilter: () => () => undefined,
}));
vi.mock('@/session/mobileVoiceDictionaryCache', () => ({
  hydrateAllCachedMobileVoiceDictionaries: async () => [],
  readCachedMobileVoiceDictionarySnapshot: () => [],
  subscribeMobileVoiceDictionaryCache: () => () => undefined,
}));
vi.mock('@/session/mobileVoiceDictionaryView', () => ({
  buildMobileVoiceDictionaryEntryViews: () => [],
}));
vi.mock('@/session/settingsDeviceDirectory', () => ({
  useSettingsDeviceDirectory: () => ({ desktopDevices: h.devices }),
}));
vi.mock('@/session/SettingsGroupRows', () => ({
  ActionInfoRow: () => null,
  ChoicePickerRow: ({ onPress, testID }: { onPress(): void; testID: string }) =>
    <button data-testid={testID} onClick={onPress} />,
  SettingsGroup: ({ children }: { children: ReactNode }) => <section>{children}</section>,
  SettingsSwitchRow: ({ value, onValueChange, disabled, testID }: {
    value: boolean; onValueChange: (value: boolean) => void; disabled: boolean; testID: string;
  }) => <button role="switch" aria-checked={value} onClick={() => onValueChange(!value)}
    disabled={disabled} data-testid={testID} />,
}));
vi.mock('@/theme', () => ({
  useTheme: () => ({ colors: {} }), useThemedStyles: () => ({}),
  fontWeight: {}, iconSize: {}, iconStroke: {}, radius: {}, spacing: {}, textStyles: {},
}));
vi.mock('@/settings/SettingsSubpage', () => ({
  SettingsSubpage: ({ children, overlays }: { children: ReactNode; overlays: ReactNode }) =>
    <div>{children}{overlays}</div>,
}));

const settings = (enabled: boolean) => ({
  models: [], globalMode: 'speech', playInteractionSound: enabled,
});
const storageKey = 'xdt.mobileVoiceInteractionSound.v1.scope.first';

function deferred() {
  let resolve!: (value: ReturnType<typeof settings>) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<ReturnType<typeof settings>>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

let root: Root | null;
let host: HTMLDivElement;

async function click(id: string) {
  await act(async () => {
    const button = host.querySelector<HTMLButtonElement>(`[data-testid="settings.voice.${id}"]`);
    expect(button?.disabled).toBe(false);
    button?.click();
  });
}

async function selectComputer(id: string) {
  await click('host');
  await click(`option.${id}`);
}

function soundSwitch() {
  return host.querySelector<HTMLButtonElement>('[data-testid="settings.voice.interactionSoundRow"]');
}

async function unmount() {
  await act(async () => root?.unmount());
  root = null;
}

beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  h.storage.clear();
  h.generation = 1;
  resetVoiceSettingsStore();
  __resetMobileVoiceInteractionSoundCacheForTests();
  setMobileVoiceInteractionSoundAccountScope('first');
  h.invoke.mockReset().mockResolvedValue(settings(true));
  host = document.createElement('div');
  root = createRoot(host);
  await act(async () => root?.render(<VoiceSettingsScreen />));
});

afterEach(async () => {
  await unmount();
  vi.unstubAllGlobals();
});

describe('voice settings interaction sound', () => {
  it.each(['switch', 'unmount'] as const)('retains the original computer save after %s', async (exit) => {
    const save = deferred();
    const otherSave = deferred();
    h.invoke.mockReturnValueOnce(save.promise);
    await click('interactionSoundRow');
    expect(h.invoke).toHaveBeenLastCalledWith('A', DL_VOICE_CALL_CHANNEL, [
      { op: 'set-settings', scope: 'global', playInteractionSound: false },
    ]);
    expect(soundSwitch()?.getAttribute('aria-checked')).toBe('false');
    if (exit === 'switch') {
      await selectComputer('B');
      expect(soundSwitch()?.getAttribute('aria-checked')).toBe('true');
      h.invoke.mockReturnValueOnce(otherSave.promise);
      await click('interactionSoundRow');
      expect(h.invoke).toHaveBeenLastCalledWith('B', DL_VOICE_CALL_CHANNEL, [
        { op: 'set-settings', scope: 'global', playInteractionSound: false },
      ]);
    } else {
      await unmount();
    }
    await act(async () => save.resolve(settings(false)));
    expect(resolveMobileVoiceInteractionSound('A')).toBe(false);
    if (exit === 'switch') {
      expect(readCachedMobileVoiceInteractionSound('B')).toBe(true);
      await act(async () => otherSave.resolve(settings(false)));
      expect(soundSwitch()?.getAttribute('aria-checked')).toBe('false');
      expect(readCachedMobileVoiceInteractionSound('B')).toBe(false);
    }
    expect(JSON.parse(h.storage.get(storageKey) ?? '{}')).toMatchObject({ A: false });
    await unmount();
    __resetMobileVoiceInteractionSoundCacheForTests();
    setMobileVoiceInteractionSoundAccountScope('first');
    await hydrateMobileVoiceInteractionSounds();
    expect(resolveMobileVoiceInteractionSound('A')).toBe(false);
  });

  it.each(['logout', 'account switch'] as const)('discards the save after %s', async (exit) => {
    const save = deferred();
    h.invoke.mockReturnValueOnce(save.promise);
    await click('interactionSoundRow');
    if (exit === 'logout') {
      await unmount();
      setMobileVoiceInteractionSoundAccountScope('');
      await clearAllMobileVoiceInteractionSounds();
    } else {
      setMobileVoiceInteractionSoundAccountScope('second');
      h.generation++;
      await act(async () => root?.render(<VoiceSettingsScreen />));
    }
    await act(async () => save.resolve(settings(false)));
    if (exit === 'logout') {
      expect(h.storage.has(storageKey)).toBe(false);
      expect(readCachedMobileVoiceInteractionSound('A')).toBeUndefined();
    } else {
      expect(JSON.parse(h.storage.get(storageKey) ?? '{}')).toEqual({ A: true });
      expect(readCachedMobileVoiceInteractionSound('A')).toBe(true);
      expect(soundSwitch()?.getAttribute('aria-checked')).toBe('true');
    }
  });

  it('keeps the confirmed setting when the save fails', async () => {
    const save = deferred();
    h.invoke.mockReturnValueOnce(save.promise);
    await click('interactionSoundRow');
    expect(soundSwitch()?.getAttribute('aria-checked')).toBe('false');
    expect(resolveMobileVoiceInteractionSound('A')).toBe(true);
    await act(async () => save.reject(new Error('failed')));
    expect(soundSwitch()?.getAttribute('aria-checked')).toBe('true');
    expect(soundSwitch()?.disabled).toBe(false);
    expect(host.textContent).toContain('message.voiceCall.settings.saveFailed');
    expect(resolveMobileVoiceInteractionSound('A')).toBe(true);
    expect(JSON.parse(h.storage.get(storageKey) ?? '{}')).toEqual({ A: true });
  });

  it('keeps a confirmed save when an older read returns last', async () => {
    const save = deferred();
    const read = deferred();
    h.invoke.mockReturnValueOnce(save.promise);
    await click('interactionSoundRow');
    await selectComputer('B');
    h.invoke.mockReturnValueOnce(read.promise);
    await selectComputer('A');
    expect(h.invoke).toHaveBeenLastCalledWith('A', DL_VOICE_CALL_CHANNEL, [{ op: 'get-settings' }]);
    expect(soundSwitch()?.getAttribute('aria-checked')).toBe('false');
    await act(async () => save.resolve(settings(false)));
    await act(async () => read.resolve(settings(true)));
    expect(soundSwitch()?.getAttribute('aria-checked')).toBe('false');
    expect(resolveMobileVoiceInteractionSound('A')).toBe(false);
    expect(JSON.parse(h.storage.get(storageKey) ?? '{}')).toMatchObject({ A: false });
  });
});
