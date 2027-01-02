// @vitest-environment jsdom
import type { ReactNode } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { RemoteVoiceCallPushPayload } from '@cindy/device-link';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

type PushListener = (deviceId: string, payload: RemoteVoiceCallPushPayload) => void;

const h = vi.hoisted(() => ({
  calls: 0,
  invoke: vi.fn(),
  openLink: vi.fn(async () => undefined),
  pushes: new Set<unknown>(),
  disconnects: new Set<(deviceId: string) => void>(),
  appState: new Set<(state: string) => void>(),
  players: [] as { play: ReturnType<typeof vi.fn>; release: ReturnType<typeof vi.fn> }[],
  deleted: vi.fn(),
  audioMode: vi.fn(async () => undefined),
}));

vi.mock('react-native', () => ({
  Platform: { OS: 'ios' },
  ActivityIndicator: () => <i data-testid="spinner" />,
  FlatList: ({ data, renderItem, ListEmptyComponent, ListFooterComponent }: {
    data: { key: string }[];
    renderItem(input: { item: { key: string } }): ReactNode;
    ListEmptyComponent: ReactNode;
    ListFooterComponent: ReactNode;
  }) => (
    <div>
      {data.length ? data.map((item) => <div key={item.key}>{renderItem({ item })}</div>) : ListEmptyComponent}
      {ListFooterComponent}
    </div>
  ),
  Pressable: ({ accessibilityLabel, children, onPress, testID }: {
    accessibilityLabel?: string; children: ReactNode; onPress(): void; testID: string;
  }) => <button aria-label={accessibilityLabel} data-testid={testID} onClick={onPress}>{children}</button>,
  StyleSheet: { create: (styles: unknown) => styles },
  View: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  useWindowDimensions: () => ({ height: 800, width: 400 }),
  AppState: {
    addEventListener: (_event: string, listener: (state: string) => void) => {
      h.appState.add(listener);
      return { remove: () => h.appState.delete(listener) };
    },
  },
}));
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ bottom: 0, top: 0 }) }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, values?: { voice?: string }) => [key, values?.voice].filter(Boolean).join(' '),
  }),
}));
vi.mock('lucide-react-native', () => ({
  Check: () => null, Search: () => null, Square: () => <i data-testid="stop" />, Volume2: () => <i data-testid="speaker" />,
}));
vi.mock('@/components/AppText', () => ({
  Text: ({ children, testID }: { children: ReactNode; testID?: string }) => <span data-testid={testID}>{children}</span>,
  TextInput: () => null,
}));
vi.mock('@/components/mobileInteractionStyles', () => ({ mobileInteractionStyles: {} }));
vi.mock('@/session/SheetModal', () => ({ SheetModal: ({ children }: { children: ReactNode }) => <>{children}</> }));
vi.mock('@/session/SheetSurface', () => ({
  SheetSurface: ({ onBack, pinnedTop, renderScrollContent }: {
    onBack?(): void; pinnedTop: ReactNode; renderScrollContent(props: object): ReactNode;
  }) => <>{onBack ? <button data-testid="back" onClick={onBack} /> : null}{pinnedTop}{renderScrollContent({})}</>,
}));
vi.mock('@/theme', () => ({
  useTheme: () => ({ colors: {} }), useThemedStyles: () => ({}),
  fontWeight: {}, iconSize: {}, iconStroke: {}, lineHeight: {}, radius: {}, spacing: {}, typeScale: {},
}));
vi.mock('expo-crypto', () => ({ randomUUID: () => `preview-${++h.calls}` }));
vi.mock('expo-audio', () => ({
  setAudioModeAsync: h.audioMode,
  createAudioPlayer: () => {
    const player = { play: vi.fn(), release: vi.fn() };
    h.players.push(player);
    return { ...player, addListener: () => ({ remove: vi.fn() }) };
  },
}));
vi.mock('expo-file-system', () => ({
  Paths: { cache: 'cache' },
  File: class { uri = 'cache/preview.wav'; exists = true; write = vi.fn(); delete = h.deleted; },
}));
vi.mock('@/device-link/DeviceLinkContext', () => ({
  subscribeRemoteVoiceCallEvent: (listener: unknown) => {
    h.pushes.add(listener);
    return () => h.pushes.delete(listener);
  },
  subscribeRemoteVoiceCallHostDisconnected: (listener: (deviceId: string) => void) => {
    h.disconnects.add(listener);
    return () => h.disconnects.delete(listener);
  },
}));
vi.mock('@/device-link/useDeviceLinkActions', () => ({
  useDeviceLinkActions: () => ({ invoke: h.invoke, openLink: h.openLink }),
}));
vi.mock('@/session/mobileRealtimeAudio', () => ({
  decodeBase64ToArrayBuffer: (data: string) => Uint8Array.from(Buffer.from(data, 'base64')).buffer,
}));
vi.mock('@/session/mobileVoiceCue', () => ({ buildWav: () => new Uint8Array(46) }));

import { VoiceChoiceSheet, type VoiceChoiceSheetContent } from '../VoiceChoiceSheet';

const flush = () => act(async () => {
  for (let i = 0; i < 6; i++) await Promise.resolve();
});

const pushAudio = (callId: string, deviceId: string) => act(async () => {
  for (const listener of [...h.pushes] as PushListener[]) {
    listener(deviceId, {
      callId,
      event: {
        type: 'realtime-audio-chunk', itemId: callId, seq: 0, pcmBase64: 'AAA=', sampleRate: 24_000, done: true,
      },
    });
  }
});

const makeContent = (deviceId: string): VoiceChoiceSheetContent => ({
  id: 'speech.voice',
  title: 'Voice',
  selectedId: 'alloy',
  sections: [{
    key: 'voices',
    choices: [{ id: 'alloy', title: 'Alloy' }, { id: 'coral', title: 'Coral' }],
  }],
  note: 'settings.voice.previewCost',
  preview: {
    deviceId,
    selectionFor: (voice) => ({
      mode: 'speech', providerId: 'xd', modelId: 'tts', protocol: 'openai', voice,
    }),
  },
  onSelect: vi.fn(),
});

beforeEach(() => {
  h.calls = 0;
  h.players.length = 0;
  h.deleted.mockClear();
  h.audioMode.mockClear();
  h.openLink.mockReset().mockResolvedValue(undefined);
  h.invoke.mockReset().mockImplementation(() => new Promise(() => undefined));
});
afterEach(cleanup);

it('restores preview button on computer switch so the very first tap previews on the new computer', async () => {
  const view = render(
    <VoiceChoiceSheet content={makeContent('mac-1')} onClose={vi.fn()} onClosed={vi.fn()} visible />,
  );

  fireEvent.click(screen.getByTestId('settings.voice.sheet.preview.alloy'));
  await flush();
  await pushAudio('preview-1', 'mac-1');
  await flush();
  expect(screen.getByTestId('settings.voice.sheet.preview.alloy').querySelector('[data-testid="stop"]')).not.toBeNull();

  view.rerender(
    <VoiceChoiceSheet content={makeContent('mac-2')} onClose={vi.fn()} onClosed={vi.fn()} visible />,
  );
  await flush();
  expect(h.players[0]!.release).toHaveBeenCalledOnce();
  const button = screen.getByTestId('settings.voice.sheet.preview.alloy');
  expect(button.querySelector('[data-testid="speaker"]')).not.toBeNull();
  expect(button.getAttribute('aria-label')).toBe('settings.voice.previewVoice Alloy');

  fireEvent.click(button);
  await flush();
  expect(h.invoke.mock.calls.at(-1)?.[0]).toBe('mac-2');
  expect(h.invoke.mock.calls.at(-1)?.[2]?.[0]).toMatchObject({ op: 'preview-voice', callId: 'preview-2' });
  expect(button.querySelector('[data-testid="spinner"]')).not.toBeNull();

  await pushAudio('preview-2', 'mac-2');
  await flush();
  expect(button.querySelector('[data-testid="stop"]')).not.toBeNull();
});

it('clears the previous computer failure note when switching computers', async () => {
  h.invoke.mockRejectedValueOnce(new Error('VOICE_CONVERSATION_BUSY: busy'));
  const view = render(
    <VoiceChoiceSheet content={makeContent('mac-1')} onClose={vi.fn()} onClosed={vi.fn()} visible />,
  );

  fireEvent.click(screen.getByTestId('settings.voice.sheet.preview.alloy'));
  await flush();
  expect(screen.getByTestId('settings.voice.sheet.note').textContent).toBe('settings.voice.previewBusy');

  view.rerender(
    <VoiceChoiceSheet content={makeContent('mac-2')} onClose={vi.fn()} onClosed={vi.fn()} visible />,
  );
  await flush();
  expect(screen.getByTestId('settings.voice.sheet.note').textContent).toBe('settings.voice.previewCost');
});
