// @vitest-environment jsdom
import type { ReactNode } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { RemoteVoiceCallSettingsResult } from '@cindy/device-link';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  invoke: vi.fn(),
  openLink: vi.fn(async () => undefined),
  call: { target: null as object | null, snapshot: { phase: 'idle' } },
  nativeMenu: { value: false },
}));

vi.mock('@react-native-async-storage/async-storage', () => ({
  default: { getItem: async () => null, setItem: async () => undefined, removeItem: async () => undefined },
}));
vi.mock('react-native', () => ({
  ActivityIndicator: () => <i data-testid="loading" />,
  AppState: { addEventListener: () => ({ remove: () => undefined }) },
  StyleSheet: { create: (styles: unknown) => styles },
  View: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  useWindowDimensions: () => ({ height: 800, width: 400 }),
}));
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ bottom: 0, top: 0 }) }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key.split('.').at(-1) }) }));
vi.mock('@cindy/maker-shared', () => ({ resolveCindyRealtimePerMinuteRange: () => undefined }));
vi.mock('@/auth/AuthContext', () => ({ useAuth: () => ({ accountGeneration: 1 }) }));
vi.mock('@/auth/authOwnerGeneration', () => ({ subscribeMobileAuthOwner: () => () => undefined }));
vi.mock('@/config/env', () => ({ getActiveMobileSessionRealm: () => 'global' }));
vi.mock('@/device-link/selfHostedRelayRouting', () => ({ subscribeSelfHostedRelayRoute: () => () => undefined }));
vi.mock('@/device-link/useDeviceLinkActions', () => ({
  useDeviceLinkActions: () => ({ invoke: h.invoke, openLink: h.openLink }),
}));
vi.mock('@/platform/chrome', () => ({
  NativePullDownMenu: ({ actions, children, onAction }: {
    actions: { id: string; title: string }[]; children: ReactNode; onAction(id: string): void;
  }) => (
    <>
      {children}
      {actions.map((action) => (
        <button data-testid={`menu.${action.id || 'EMPTY'}`} key={action.id} onClick={() => action.id && onAction(action.id)} />
      ))}
    </>
  ),
  usesNativePullDownMenu: () => h.nativeMenu.value,
}));
vi.mock('@/components/ErrorNotice', () => ({
  ErrorNotice: ({ message, actions }: { message: string; actions?: ReactNode }) =>
    <div data-testid="notice">{message}{actions}</div>,
  ErrorNoticeAction: ({ onPress, testID }: { onPress(): void; testID: string }) =>
    <button data-testid={testID} onClick={onPress} />,
}));
vi.mock('@/session/SettingsGroupRows', () => ({
  ActionInfoRow: ({ onPress, testID, value }: { onPress(): void; testID: string; value?: string }) =>
    <button data-testid={testID} onClick={onPress}>{value}</button>,
  ChoicePickerRow: ({ disabled, onPress, testID, value }: {
    disabled: boolean; onPress(): void; testID: string; value: string;
  }) => <button data-testid={testID} disabled={disabled} onClick={onPress}>{value}</button>,
  SettingsGroup: ({ children, footer }: { children: ReactNode; footer?: string | null }) =>
    <section>{children}{footer ? <p>{footer}</p> : null}</section>,
}));
vi.mock('@/session/SheetModal', () => ({ SheetModal: ({ children }: { children: ReactNode }) => <>{children}</> }));
vi.mock('@/session/SheetSurface', () => ({
  SheetSurface: ({ children, title }: { children: ReactNode; title: string }) => <div><h1>{title}</h1>{children}</div>,
}));
vi.mock('@/theme', () => ({ spacing: {}, useTheme: () => ({ colors: {} }) }));
vi.mock('../mobileVoiceCallStore', () => ({ useMobileVoiceCallState: () => h.call }));
vi.mock('../VoiceChoiceSheet', () => ({
  VoiceChoiceSurface: ({ content, onBack, onDone }: {
    content: import('../VoiceChoiceSheet').VoiceChoiceSheetContent; onBack(): void; onDone(): void;
  }) => (
    <div>
      <button data-testid="back" onClick={onBack} />
      <p data-testid="note">{content.note}</p>
      <p data-testid="previewable">{String(Boolean(content.preview))}</p>
      {content.sections.flatMap((section) => section.choices).map((choice) => (
        <button data-testid={`option.${choice.id}`} key={choice.id}
          onClick={() => { content.onSelect(choice.id); onDone(); }}>{choice.title}</button>
      ))}
    </div>
  ),
}));

import { MobileVoiceSettingsSheet } from '../MobileVoiceSettingsSheet';
import { resetVoiceSettingsStore } from '../voiceSettingsStore';

const live = {
  mode: 'realtime' as const, providerId: 'xd', modelId: 'live', protocol: 'openai-realtime' as const, voice: 'marin',
};
const older: RemoteVoiceCallSettingsResult = {
  models: [{
    id: 'live', name: 'Live', providerId: 'xd', providerName: 'Cindy AI', protocol: 'openai-realtime',
    protocolLocked: true, systemVoices: [{ id: 'marin', name: 'Marin' }, { id: 'cedar', name: 'Cedar' }],
  }],
  selection: null,
  previousSelection: null,
  resolvedDefault: live,
};
const current: RemoteVoiceCallSettingsResult = {
  ...older, speechModels: [], globalMode: 'realtime', globalRealtimeSelection: live, companionOverride: null, voicePreview: true,
};
const requests = () => h.invoke.mock.calls.map(([, , [request]]) => request);
const click = (id: string) => act(async () => { fireEvent.click(screen.getByTestId(id)); });
const text = (id: string) => screen.getByTestId(id).textContent;

async function open(props: { online?: boolean; onOpenGlobal?(): void } = {}) {
  await act(async () => {
    render(
      <MobileVoiceSettingsSheet
        botId="bot" botName="Mia" deviceId="mac" deviceName="Mac" online={props.online ?? true}
        onClose={vi.fn()} onOpenGlobalVoiceSettings={props.onOpenGlobal ?? vi.fn()} visible
      />,
    );
  });
}

beforeEach(() => {
  resetVoiceSettingsStore();
  h.invoke.mockReset().mockResolvedValue(current);
  h.call = { target: null, snapshot: { phase: 'idle' } };
  h.nativeMenu.value = false;
});
afterEach(cleanup);

it('summarises the buddy in two rows and leads to the global settings', async () => {
  const onOpenGlobal = vi.fn();
  await open({ onOpenGlobal });
  expect(screen.getByRole('heading').textContent).toBe('Mia · screenTitle');
  expect(text('voiceSettings.mode')).toBe('followGlobal');
  expect(text('voiceSettings.voice')).toBe('followGlobal');
  expect(text('voiceSettings.openGlobal')).toBe('modeRealtime');
  expect(screen.queryByTestId('voiceSettings.override.reset')).toBeNull();
  expect(screen.queryByTestId('notice')).toBeNull();
  await click('voiceSettings.openGlobal');
  expect(onOpenGlobal).toHaveBeenCalledOnce();
});

it('returns to the panel after choosing a voice and can follow global again', async () => {
  await open();
  h.invoke.mockImplementation(async (_device: string, _channel: string, [request]) =>
    ({ ...current, companionOverride: request.override }));
  await click('voiceSettings.voice');
  expect(text('previewable')).toBe('true');
  await click('option.cedar');
  expect(requests().at(-1)).toMatchObject({ op: 'set-settings', botId: 'bot', override: { realtimeVoice: 'cedar' } });
  expect(text('voiceSettings.voice')).toBe('Cedar');
  await click('voiceSettings.override.reset');
  expect(requests().at(-1)).toEqual({ op: 'set-settings', botId: 'bot', override: null });
  expect(text('voiceSettings.voice')).toBe('followGlobal');
});

it('explains during a call that changes apply next time and previews wait', async () => {
  h.call = { target: { botId: 'bot', deviceId: 'mac' }, snapshot: { phase: 'listening' } };
  await open();
  expect(screen.getByText('nextCallHint')).toBeTruthy();
  await click('voiceSettings.voice');
  expect(text('note')).toBe('previewAfterCall');
  expect(text('previewable')).toBe('false');
});

it.each(['paused', 'error'])('allows previews once the call is %s', async (phase) => {
  h.call = { target: { botId: 'bot', deviceId: 'mac' }, snapshot: { phase } };
  await open();
  expect(screen.queryByText('nextCallHint')).toBeNull();
  await click('voiceSettings.voice');
  expect(text('note')).toBe('previewCost');
  expect(text('previewable')).toBe('true');
});

it('keeps model and voice selection for an older computer', async () => {
  h.invoke.mockResolvedValue(older);
  await open();
  expect(screen.queryByTestId('voiceSettings.mode')).toBeNull();
  expect(screen.queryByTestId('voiceSettings.openGlobal')).toBeNull();
  expect(text('voiceSettings.model')).toBe('Live');
  await click('voiceSettings.voice');
  expect(text('note')).toBe('');
  await click('option.cedar');
  expect(requests().at(-1)).toEqual({ op: 'set-settings', botId: 'bot', selection: { ...live, voice: 'cedar' } });
});

it('shows one notice at a time and retries a failed read', async () => {
  h.invoke.mockRejectedValueOnce(new Error('boom'));
  await open();
  expect(screen.getAllByTestId('notice')).toHaveLength(1);
  expect(text('notice')).toBe('loadFailed');
  await click('voiceSettings.retry');
  expect(screen.queryByTestId('notice')).toBeNull();
  expect(text('voiceSettings.mode')).toBe('followGlobal');
});

it('does not ask an offline computer', async () => {
  await open({ online: false });
  expect(text('notice')).toBe('offline');
  expect(h.invoke).not.toHaveBeenCalled();
});

it('lets a native menu clear the conversation mode back to the global one', async () => {
  h.nativeMenu.value = true;
  h.invoke.mockImplementation(async (_device: string, _channel: string, [request]) =>
    request.override === undefined ? { ...current, companionOverride: { mode: 'speech' } } : { ...current, companionOverride: request.override });
  await open();
  expect(screen.queryByTestId('menu.EMPTY')).toBeNull();
  await click('menu.follow-global');
  expect(requests().at(-1)).toEqual({ op: 'set-settings', botId: 'bot', override: null });
  expect(text('voiceSettings.mode')).toBe('followGlobal');
});
