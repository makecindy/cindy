// @vitest-environment jsdom
import { act, useLayoutEffect, useState, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sharedTaskHostPeer } from '@cindy/device-link';
import {
  PLUGIN_INSTALL_ALWAYS_ALLOW_FORGE,
  PROVIDER_SHARE_CREDENTIAL_SESSION_APPROVAL,
  PROVIDER_SHARE_CREDENTIAL_TRUST_SHARE,
  classifyAskUserCard,
} from '@cindy/maker-shared/interaction';
import { AuthorizationMessageCard } from '@/session/AuthorizationMessageCard';
import { OwnedSharedTasksContext } from '@/session/ownedSharedTasks';
import { indexOwnedSharedHomeSessions } from '@/session/sharedHomeGroup';
import { AskUserHistoryCard } from '@/session/AskUserHistoryCard';
import type { NormalizedRemoteMessage } from '@/session/messageNormalize';
import { InteractionPanel, PluginSetupMessageContent } from '@/session/InteractionPanel';
import { mobileVoiceCallStore } from '@/voice-call/mobileVoiceCallStore';
import { remoteSessionStore, useSessionPendingInteractions } from '@/session/remoteSessionStore';
import {
  clearAllInteractionDrafts,
  clearAskFollowUpDraftIfRevision,
  readAskFollowUpDraft,
  readAskUserDraft,
  readPlanReviewDraft,
  readPluginPublishDraft,
  savePluginPublishDraft,
} from '@/session/interactionDraftStore';
import { forwardNavigationLock } from '@/utils/navigationLock';
import { ChatFilePathContext, type ChatFilePathContextValue } from '@/session/chatFilePathContext';
import { QuestionReferenceText } from '@/session/QuestionReferenceText';
import { ChatPathChipSpan } from '@/session/ChatPathChipSpan';
import { classifyChatPathLinkTarget } from '@/session/chatPathCandidate';
import { Text } from '@/components/AppText';
import { _clearRemotePathVerdictCache } from '@/session/remotePathVerdict';
import { i18n } from '@/i18n';
import { AskCardAuthContext } from '@/session/askCardAuth';
import { darkColors, lightColors } from '@/theme/tokens';

vi.mock('@/platform/haptics', () => ({ playHaptic: vi.fn() }));

vi.mock('@/session/MessageRenderer', () => ({ MarkdownBody: ({ text }: { text: string }) => <span>{text}</span> }));

const voiceStarter = vi.hoisted(() => ({ start: vi.fn() }));
const theme = vi.hoisted(() => ({ mode: 'light' as 'light' | 'dark' }));
const publishDirectory = vi.hoisted(() => vi.fn());
vi.mock('@/auth/AuthContext', () => ({ useAuth: () => ({ apiFetch: publishDirectory }) }));
vi.mock('@/session/SheetModal', () => ({
  SheetModal: ({ visible, children, keyboardAvoidingBehavior }: { visible: boolean; children: ReactNode; keyboardAvoidingBehavior?: string }) =>
    visible ? <div data-keyboard-behavior={keyboardAvoidingBehavior}>{children}</div> : null,
}));
vi.mock('@/session/askCardVoiceStart', () => ({ startAskCardDictation: voiceStarter.start }));

const appChanges = vi.hoisted(() => new Set<(state: string) => void>());
const evidence = vi.hoisted(() => ({ openURL: vi.fn(), keyboardDismiss: vi.fn() }));
vi.mock('@legendapp/list/react-native', async () => {
  const { useState } = await import('react');
  return { useRecyclingState: (initial: unknown) => [useState(initial)[0], () => {}] };
});

const { resolveInteraction, invoke, push } = vi.hoisted(() => ({ resolveInteraction: vi.fn(), invoke: vi.fn(), push: vi.fn() }));
const asyncReply = vi.hoisted(() => ({
  getSession: vi.fn(), aroundMessagesByClientId: vi.fn(),
  input: { steer: vi.fn(), enqueue: vi.fn(), resume: vi.fn() },
}));
const { routeParams } = vi.hoisted(() => ({ routeParams: {} as { deviceId?: string; sessionId?: string } }));
const { textLayouts } = vi.hoisted(() => ({ textLayouts: new Map<string, (event: { nativeEvent: { lines: unknown[] } }) => void>() }));
vi.mock('expo-router', async () => {
  const { useEffect } = await import('react');
  return { useLocalSearchParams: () => routeParams, useRouter: () => ({ push }),
    useNavigation: () => ({ isFocused: () => true, addListener: () => () => {} }),
    useFocusEffect: useEffect };
});
vi.mock('@/device-link/DeviceLinkContext', () => ({ useDeviceLink: () => ({ invoke }) }));
vi.mock('@/device-link/useMobileMakerTransport', () => ({
  useMobileMakerTransport: () => ({ resolveInteraction, ...asyncReply }),
}));
vi.mock('@/inputHandoff/InputHandoffCard', () => ({ InputHandoffCard: () => null }));
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }) }));
vi.mock('@/components/PaperPlaneIcon', () => ({ PaperPlaneIcon: () => null }));
vi.mock('react-native', async () => {
  const window = { width: 390, height: 844, scale: 3, fontScale: 1 };
  const { createElement } = await import('react');
  const view = (tag: string) => ({ children, onPress, disabled, testID, accessibilityState, accessibilityLabel, accessibilityElementsHidden, importantForAccessibility, style }: {
    children?: ReactNode; onPress?: () => void; disabled?: boolean; testID?: string; accessibilityState?: { busy?: boolean }; accessibilityLabel?: string;
    accessibilityElementsHidden?: boolean; importantForAccessibility?: string; style?: unknown;
  }) => createElement(tag, { onClick: onPress, disabled, 'data-testid': testID, 'data-native-style': JSON.stringify(style), 'aria-busy': accessibilityState?.busy, 'aria-label': accessibilityLabel,
    'data-native-style-pressed': typeof style === 'function' ? JSON.stringify(style({ pressed: true })) : undefined,
    'data-native-style-released': typeof style === 'function' ? JSON.stringify(style({ pressed: false })) : undefined,
    'aria-hidden': accessibilityElementsHidden, 'data-important-for-accessibility': importantForAccessibility }, children);
  const Text = ({ children, onTextLayout, onPress, onLongPress, testID }: { children?: ReactNode; onTextLayout?: (event: { nativeEvent: { lines: unknown[] } }) => void; onPress?: () => void; onLongPress?: () => void; testID?: string }) => {
    if (onTextLayout) textLayouts.set(String(children), onTextLayout);
    return createElement('span', { onClick: onPress, onContextMenu: onLongPress, 'data-testid': testID }, children);
  };
  return { Platform: { OS: 'ios' }, View: view('div'), Text, Pressable: view('button'), Linking: { openURL: evidence.openURL },
    AppState: {
      currentState: 'active',
      addEventListener(_event: string, listener: (state: string) => void) {
        appChanges.add(listener);
        return { remove: () => appChanges.delete(listener) };
      },
    },
    Keyboard: { dismiss: evidence.keyboardDismiss },
    ScrollView: view('div'), Image: () => null, ActivityIndicator: () => null,
    useWindowDimensions: () => window,
    Dimensions: { get: () => window, addEventListener: () => ({ remove() {} }) },
    StyleSheet: { create: (s: unknown) => s, hairlineWidth: 1 } };
});
vi.mock('@/components/AppText', async () => {
  const { createElement } = await import('react');
  return { Text: (await import('react-native')).Text,
    TextInput: ({ value, onChangeText, testID, multiline, editable }: {
      value: string; onChangeText: (value: string) => void; testID: string; multiline?: boolean; editable?: boolean;
    }) => createElement(multiline ? 'textarea' : 'input', { value, 'data-testid': testID,
      onInput: (event: { currentTarget: HTMLInputElement }) => onChangeText(event.currentTarget.value),
      readOnly: editable === false }),
  };
});
vi.mock('lucide-react-native', async () => {
  const { createElement } = await import('react');
  return { Sparkles: () => createElement('svg', { 'data-icon': 'sparkles' }), ArrowUpRight: () => null, Globe2: () => null, ShieldCheck: () => null, MessageCircle: () => null, ChevronDown: () => null, ChevronUp: () => null, Check: () => null, CornerDownLeft: () => null,
    Maximize2: () => null, Minimize2: () => null, Minus: () => null, Mic: ({ color }: { color: string }) => createElement('span', { 'data-mic-color': color }), Square: ({ color }: { color: string }) => createElement('span', { 'data-stop-color': color }), Pencil: () => null, Plus: () => null };
});
vi.mock('react-i18next', async (importOriginal) => ({
  ...await importOriginal<typeof import('react-i18next')>(),
  useTranslation: () => ({
    t: (key: string, options?: { label?: string }) => key === 'interaction.panel.selectAnswer' || key === 'interaction.panel.recommendedOption' || key === 'interaction.panel.recommended' || key === 'interaction.permission.sessionAllowScope'
      ? i18n.t(key, { ...options, lng: 'en' }) : key,
    i18n: { language: 'en' },
  }),
}));
vi.mock('@/theme', async () => {
  const tokens = await import('@/theme/tokens');
  const colors = () => theme.mode === 'dark' ? tokens.darkColors : tokens.lightColors;
  return { ...tokens, monoFont: 'monospace', useTheme: () => ({ colors: colors() }),
    useThemedStyles: (make: (colors: typeof tokens.lightColors) => unknown) => make(colors()) };
});

let root: Root;
let host: HTMLDivElement;
const requestId = 'codex:test:0';
const onError = vi.fn();
function Harness({ companion = false, deviceId = 'd1', fileContext }: { companion?: boolean; deviceId?: string; fileContext?: ChatFilePathContextValue }) {
  const interactions = useSessionPendingInteractions('s1');
  return <InteractionPanel companion={companion} deviceId={deviceId} sessionId="s1" fileContext={fileContext} interactions={interactions} onError={onError} />;
}
function CollapsibleHarness() {
  const interactions = useSessionPendingInteractions('s1');
  const [requestIds, setRequestIds] = useState<readonly string[]>([]);
  return <InteractionPanel deviceId="d1" sessionId="s1" interactions={interactions} onError={onError}
    collapse={{ requestIds, onToggle: (id) => setRequestIds((ids) => ids.includes(id) ? ids.filter((value) => value !== id) : [...ids, id]) }} />;
}
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.resetAllMocks();
  theme.mode = 'light';
  _clearRemotePathVerdictCache();
  evidence.openURL.mockResolvedValue(undefined);
  routeParams.deviceId = 'd1'; routeParams.sessionId = 's1';
  forwardNavigationLock.reset();
  remoteSessionStore.clear();
  clearAllInteractionDrafts();
  host = document.createElement('div');
  root = createRoot(host);
});
afterEach(() => act(() => root.unmount()));

async function click(id: string) {
  const button = host.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`);
  expect(button, id).not.toBeNull();
  await act(async () => button!.click());
}
async function type(id: string, value: string) {
  await act(async () => {
    const input = host.querySelector<HTMLInputElement>(`[data-testid="${id}"]`)!;
    input.value = value;
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

it.each(['light', 'dark'] as const)('keeps the recording mic visible in %s answer layouts', async (mode) => {
  theme.mode = mode;
  const colors = mode === 'dark' ? darkColors : lightColors;
  const stop = vi.fn(async () => undefined);
  let onListening!: () => void;
  voiceStarter.start.mockImplementation(async (input) => {
    onListening = input.onListening;
    return { stop, cancel: vi.fn(async () => undefined) };
  });
  const button = () => host.querySelector<HTMLButtonElement>('[data-testid="interaction.ask.voice"]')!;
  const style = () => Object.assign({}, ...[JSON.parse(button().getAttribute('data-native-style')!)].flat(Infinity));
  const micColor = () => button().querySelector('[data-mic-color]')!.getAttribute('data-mic-color');
  for (const layout of ['free', 'custom-closed', 'custom-open']) {
    await act(async () => remoteSessionStore.setPendingInteractions('s1', [{ request: {
      kind: 'ask_user_question', requestId: requestId + ':' + layout,
      questions: [{ question: 'Answer?', ...(layout === 'free' ? {} : { options: [{ label: 'A' }] }) }],
    } }]));
    await act(async () => root.render(<AskCardAuthContext.Provider value={{
      getAccessToken: async () => null, refreshAccessToken: async () => null, apiFetch: async () => null,
    }}><Harness /></AskCardAuthContext.Provider>));
    if (layout === 'custom-open') await click('interaction.ask.showCustomButton');
    const idleStyle = style();
    expect(micColor()).toBe(colors.textSecondary);
    expect(idleStyle.backgroundColor).toBeUndefined();
    await click('interaction.ask.voice');
    expect(button().getAttribute('aria-busy')).toBe('true');
    expect(button().querySelector('[data-mic-color]')).toBeNull();
    expect(style()).toEqual(idleStyle);
    await act(async () => onListening());
    expect(button().getAttribute('aria-label')).toBe('session.common.voiceStopRecording');
    expect(button().getAttribute('aria-busy')).toBe('false');
    expect(style()).toEqual(idleStyle);
    expect(button().querySelector('[data-stop-color]')!.getAttribute('data-stop-color')).toBe(colors.textSecondary);
    await click('interaction.ask.voice');
    expect(button().getAttribute('aria-label')).toBe('session.screen.voiceStartInput');
    expect(style()).toEqual(idleStyle);
    expect(micColor()).toBe(colors.textSecondary);
  }
  expect(stop).toHaveBeenCalledTimes(3);
  expect(resolveInteraction).not.toHaveBeenCalled();
});

it.each([
  { multiSelect: false, connecting: false },
  { multiSelect: true, connecting: false },
  { multiSelect: false, connecting: true },
])('waits for voice finalization and submits once (%o)', async ({ multiSelect, connecting }) => {
  let finish!: () => void;
  const stop = vi.fn();
  voiceStarter.start.mockImplementation(async (input) => {
    const run = { stop: () => stop(), cancel: vi.fn(async () => undefined) };
    let ready: (() => void) | undefined;
    stop.mockImplementation(() => new Promise<void>((resolve) => { finish = () => { input.setText('完整回答'); ready?.(); resolve(); }; }));
    input.onRunCreated(run);
    input.onListening();
    return connecting ? new Promise((resolve) => { ready = () => resolve(run); }) : run;
  });
  remoteSessionStore.setPendingInteractions('s1', [{ request: {
    kind: 'ask_user_question', requestId, questions: [{ question: 'Answer?', multiSelect }],
  } }]);
  await act(async () => root.render(<AskCardAuthContext.Provider value={{
    getAccessToken: async () => null, refreshAccessToken: async () => null, apiFetch: async () => null,
  }}><Harness /></AskCardAuthContext.Provider>));
  await click('interaction.ask.voice');
  expect(host.querySelector<HTMLButtonElement>('[data-testid="interaction.ask.submitButton"]')!.disabled).toBe(false);
  await click('interaction.ask.submitButton');
  await click('interaction.ask.submitButton');
  expect(stop).toHaveBeenCalledOnce();
  expect(resolveInteraction).not.toHaveBeenCalled();
  await act(async () => finish());
  expect(resolveInteraction).toHaveBeenCalledOnce();
  expect(JSON.stringify(resolveInteraction.mock.calls[0])).toContain('完整回答');
});

it('queues a submit before the voice handle exists without pretending to record', async () => {
  let publish!: () => void;
  let finish!: () => void;
  const stop = vi.fn(() => new Promise<void>((resolve) => { finish = resolve; }));
  voiceStarter.start.mockImplementation((input) => new Promise((resolve) => {
    const run = { stop: async () => { await stop(); input.setText('最终回答'); }, cancel: vi.fn(async () => undefined) };
    publish = () => { input.onRunCreated(run); resolve(run); };
  }));
  remoteSessionStore.setPendingInteractions('s1', [{ request: {
    kind: 'ask_user_question', requestId, questions: [{ question: 'Answer?' }],
  } }]);
  await act(async () => root.render(<AskCardAuthContext.Provider value={{
    getAccessToken: async () => null, refreshAccessToken: async () => null, apiFetch: async () => null,
  }}><Harness /></AskCardAuthContext.Provider>));
  await type('interaction.ask.textInput', '已有文字');
  await click('interaction.ask.voice');
  const mic = host.querySelector('[data-testid="interaction.ask.voice"]')!;
  expect(mic.getAttribute('aria-busy')).toBe('true');
  expect(mic.getAttribute('aria-label')).toBe('session.common.voiceStopRecording');
  await click('interaction.ask.submitButton');
  const submit = host.querySelector('[data-testid="interaction.ask.submitButton"]')!;
  expect(submit.getAttribute('aria-busy')).toBe('true');
  expect(resolveInteraction).not.toHaveBeenCalled();
  await act(async () => publish());
  expect(stop).toHaveBeenCalledOnce();
  await act(async () => finish());
  expect(resolveInteraction).toHaveBeenCalledOnce();
  expect(JSON.stringify(resolveInteraction.mock.calls[0])).toContain('最终回答');
});

it('unlocks a backgrounded voice submit before its old stop settles and ignores the late text', async () => {
  const stopping = Promise.withResolvers<void>();
  const stop = vi.fn(() => stopping.promise);
  const cancel = vi.fn(async () => undefined);
  voiceStarter.start.mockImplementationOnce(async (input) => {
    input.onListening();
    input.setText('已听写');
    return { stop: async () => { await stop(); input.setText('迟到的尾句'); }, cancel };
  }).mockImplementationOnce(async (input) => {
    input.onListening();
    return { stop: vi.fn(), cancel: vi.fn(async () => undefined) };
  });
  remoteSessionStore.setPendingInteractions('s1', [{ request: {
    kind: 'ask_user_question', requestId, questions: [{ question: 'Answer?' }],
  } }]);
  await act(async () => root.render(<AskCardAuthContext.Provider value={{
    getAccessToken: async () => null, refreshAccessToken: async () => null, apiFetch: async () => null,
  }}><Harness /></AskCardAuthContext.Provider>));
  const mic = () => host.querySelector<HTMLButtonElement>('[data-testid="interaction.ask.voice"]')!;
  const submit = () => host.querySelector<HTMLButtonElement>('[data-testid="interaction.ask.submitButton"]')!;
  const answer = () => host.querySelector<HTMLInputElement>('[data-testid="interaction.ask.textInput"]')!.value;
  await click('interaction.ask.voice');
  await click('interaction.ask.submitButton');
  expect(stop).toHaveBeenCalledOnce();
  expect(submit().disabled).toBe(true);
  await act(async () => appChanges.forEach(listener => listener('background')));
  await act(async () => appChanges.forEach(listener => listener('active')));
  expect(mic().disabled).toBe(false);
  expect(submit().disabled).toBe(false);
  expect(cancel).toHaveBeenCalledOnce();
  expect(answer()).toBe('已听写');
  await click('interaction.ask.voice');
  expect(voiceStarter.start).toHaveBeenCalledTimes(2);
  await act(async () => stopping.resolve());
  expect(mic().getAttribute('aria-label')).toBe('session.common.voiceStopRecording');
  expect(answer()).toBe('已听写');
  expect(resolveInteraction).not.toHaveBeenCalled();
});

it('keeps the new recording and answer when a stop from before backgrounding rejects late', async () => {
  const stopping = Promise.withResolvers<void>();
  const cancel = vi.fn(async () => undefined);
  voiceStarter.start.mockImplementation(async (input) => {
    input.onListening();
    input.setText('已听写');
    return { stop: () => stopping.promise, cancel };
  });
  remoteSessionStore.setPendingInteractions('s1', [{ request: {
    kind: 'ask_user_question', requestId, questions: [{ question: 'Answer?' }],
  } }]);
  await act(async () => root.render(<AskCardAuthContext.Provider value={{
    getAccessToken: async () => null, refreshAccessToken: async () => null, apiFetch: async () => null,
  }}><Harness /></AskCardAuthContext.Provider>));
  await click('interaction.ask.voice');
  await click('interaction.ask.voice');
  await act(async () => appChanges.forEach(listener => listener('background')));
  expect(cancel).toHaveBeenCalledOnce();
  expect(appChanges.size).toBe(0);
  expect(host.querySelector<HTMLInputElement>('[data-testid="interaction.ask.textInput"]')!.value).toBe('已听写');
  await act(async () => appChanges.forEach(listener => listener('active')));
  await click('interaction.ask.voice');
  expect(voiceStarter.start).toHaveBeenCalledTimes(2);
  await act(async () => stopping.reject(new Error('late')));
  expect(host.querySelector('[data-testid="interaction.ask.voiceError"]')).toBeNull();
  expect(host.querySelector('[data-testid="interaction.ask.voice"]')!.getAttribute('aria-label')).toBe('session.common.voiceStopRecording');
  expect(resolveInteraction).not.toHaveBeenCalled();
});

it('continues a second dictation after the first sentence and shows processing while stopping', async () => {
  const selections: unknown[] = [];
  let finish!: () => void;
  voiceStarter.start.mockImplementation(async (input) => {
    selections.push(input.getSelection());
    input.onListening();
    return {
      stop: () => new Promise<void>((resolve) => {
        finish = () => { input.setText('第一句', { start: 3, end: 3 }); resolve(); };
      }),
      cancel: async () => undefined,
    };
  });
  remoteSessionStore.setPendingInteractions('s1', [{ request: {
    kind: 'ask_user_question', requestId, questions: [{ question: 'Answer?' }],
  } }]);
  await act(async () => root.render(<AskCardAuthContext.Provider value={{
    getAccessToken: async () => null, refreshAccessToken: async () => null, apiFetch: async () => null,
  }}><Harness /></AskCardAuthContext.Provider>));
  await click('interaction.ask.voice');
  await click('interaction.ask.voice');
  const button = host.querySelector('[data-testid="interaction.ask.voice"]')!;
  expect(button.getAttribute('aria-busy')).toBe('true');
  await act(async () => finish());
  await click('interaction.ask.voice');
  expect(selections).toEqual([{ start: 0, end: 0 }, { start: 3, end: 3 }]);
  expect(resolveInteraction).not.toHaveBeenCalled();
});

it.each(['stop', 'live'] as const)('retains text and permits manual correction after a %s failure', async (failure) => {
  let fail!: () => void;
  voiceStarter.start.mockImplementation(async (input) => {
    const run = { stop: async () => { input.setText('保留文字'); throw new Error('识别失败'); }, cancel: async () => undefined };
    fail = () => { input.setText('保留文字'); input.onError('识别失败'); };
    input.onRunCreated(run);
    input.onListening();
    return run;
  });
  remoteSessionStore.setPendingInteractions('s1', [{ request: {
    kind: 'ask_user_question', requestId, questions: [{ question: 'Answer?' }],
  } }]);
  await act(async () => root.render(<AskCardAuthContext.Provider value={{
    getAccessToken: async () => null, refreshAccessToken: async () => null, apiFetch: async () => null,
  }}><Harness /></AskCardAuthContext.Provider>));
  await click('interaction.ask.voice');
  if (failure === 'stop') await click('interaction.ask.submitButton');
  else await act(async () => fail());
  expect(resolveInteraction).not.toHaveBeenCalled();
  expect(host.querySelector<HTMLInputElement>('[data-testid="interaction.ask.textInput"]')!.value).toBe('保留文字');
  expect(host.querySelector('[data-testid="interaction.ask.voiceError"]')!.textContent).toBe('识别失败');
  await type('interaction.ask.textInput', '修改后的回答');
  evidence.keyboardDismiss.mockClear();
  await click('interaction.ask.submitButton');
  expect(evidence.keyboardDismiss).toHaveBeenCalledOnce();
  expect(resolveInteraction).toHaveBeenCalledOnce();
  expect(JSON.stringify(resolveInteraction.mock.calls[0])).toContain('修改后的回答');
});

it.each(['free', 'custom', 'multi', 'failed', 'removed', 'connecting', 'connecting-failed', 'connecting-removed', 'connecting-cancelled'])(
  'submits final voice text once and preserves failed/cancelled answers: %s', async (mode) => {
    let finish!: () => void;
    let fail!: (error: Error) => void;
    let connect!: () => void;
    let failConnection!: (error: Error) => void;
    let signal: AbortSignal | undefined;
    const stop = vi.fn();
    const cancel = vi.fn(async () => undefined);
    voiceStarter.start.mockImplementation(async (input: { signal?: AbortSignal; onListening: () => void; setText: (text: string) => void }) => {
      signal = input.signal;
      stop.mockImplementation(() => new Promise<void>((resolve, reject) => {
        finish = () => { input.setText('Final answer'); resolve(); };
        fail = reject;
      }));
      const run = { stop, cancel };
      if (mode.startsWith('connecting')) {
        await new Promise<void>((resolve, reject) => { connect = resolve; failConnection = reject; });
      }
      input.onListening();
      return run;
    });
    remoteSessionStore.setPendingInteractions('s1', [{ request: {
      kind: 'ask_user_question', requestId, questions: [{ question: 'Question?',
        ...(mode === 'custom' || mode === 'multi' ? { options: [{ label: 'A' }] } : {}),
        multiSelect: mode === 'multi',
      }],
    } }]);
    resolveInteraction.mockResolvedValue({ accepted: true });
    await act(async () => root.render(
      <AskCardAuthContext.Provider value={{ getAccessToken: async () => 'test', refreshAccessToken: async () => 'test', apiFetch: async () => ({}) }}>
        <Harness />
      </AskCardAuthContext.Provider>,
    ));
    if (mode === 'multi') await click('interaction.ask.option.1');
    if (mode === 'failed' || mode === 'connecting-failed') await type('interaction.ask.textInput', 'Saved draft');
    await click('interaction.ask.voice');
    const send = host.querySelector<HTMLButtonElement>('[data-testid="interaction.ask.submitButton"]')!;
    expect(send.disabled).toBe(false);
    if (mode === 'connecting-cancelled') {
      expect(host.querySelector('[data-testid="interaction.ask.voice"]')!.getAttribute('aria-label')).toBe('session.common.voiceStopRecording');
      await click('interaction.ask.voice');
      expect(signal?.aborted).toBe(true);
      expect(host.querySelector('[data-testid="interaction.ask.voice"]')!.getAttribute('aria-label')).toBe('session.screen.voiceStartInput');
      await act(async () => connect());
      expect(cancel).toHaveBeenCalledOnce();
      expect(stop).not.toHaveBeenCalled();
      expect(resolveInteraction).not.toHaveBeenCalled();
      return;
    }
    await click('interaction.ask.submitButton');
    await click('interaction.ask.submitButton');
    if (mode.startsWith('connecting')) {
      expect(signal?.aborted).toBe(false);
      expect(stop).not.toHaveBeenCalled();
      expect(resolveInteraction).not.toHaveBeenCalled();
      if (mode === 'connecting-removed') {
        await act(async () => remoteSessionStore.setPendingInteractions('s1', []));
        expect(signal?.aborted).toBe(true);
      }
      await act(async () => mode === 'connecting-failed' ? failConnection(new Error('Connection failed')) : connect());
      if (mode !== 'connecting') {
        expect(resolveInteraction).not.toHaveBeenCalled();
        expect(stop).not.toHaveBeenCalled();
        if (mode === 'connecting-failed') expect(readAskUserDraft(requestId)?.customInput).toBe('Saved draft');
        else expect(cancel).toHaveBeenCalledOnce();
        return;
      }
    }
    expect(stop).toHaveBeenCalledOnce();
    expect(resolveInteraction).not.toHaveBeenCalled();
    if (mode === 'removed') await act(async () => remoteSessionStore.setPendingInteractions('s1', []));
    await act(async () => mode === 'failed' ? fail(new Error('Voice failed')) : finish());
    if (mode === 'failed' || mode === 'removed') {
      expect(resolveInteraction).not.toHaveBeenCalled();
      if (mode === 'failed') expect(readAskUserDraft(requestId)?.customInput).toBe('Saved draft');
    } else {
      expect(resolveInteraction).toHaveBeenCalledExactlyOnceWith(requestId, {
        kind: 'ask_user_question', answers: { 'Question?': mode === 'multi' ? '["A","Final answer"]' : 'Final answer' },
      });
    }
  },
);

it.each(['options', 'previous'])('protects the answer while submitting before the first audio chunk: %s', async (action) => {
  let connect!: () => void;
  const stop = vi.fn();
  voiceStarter.start.mockImplementation(async (input: { setText: (text: string) => void }) => {
    stop.mockImplementation(async () => input.setText('Final answer'));
    await new Promise<void>((resolve) => { connect = resolve; });
    return { stop, cancel: vi.fn(async () => undefined) };
  });
  remoteSessionStore.setPendingInteractions('s1', [{ request: {
    kind: 'ask_user_question', requestId, questions: [
      ...(action === 'previous' ? [{ question: 'First?', multiSelect: true, options: [{ label: 'X' }, { label: 'Y' }] }] : []),
      { question: 'Current?', multiSelect: true, options: [{ label: 'A' }, { label: 'B' }] },
    ],
  } }]);
  resolveInteraction.mockResolvedValue({ accepted: true });
  await act(async () => root.render(
    <AskCardAuthContext.Provider value={{ getAccessToken: async () => 'test', refreshAccessToken: async () => 'test', apiFetch: async () => ({}) }}>
      <Harness />
    </AskCardAuthContext.Provider>,
  ));
  if (action === 'previous') {
    await click('interaction.ask.option.1');
    await click('interaction.ask.submitButton');
  }
  await click('interaction.ask.option.1');
  await click('interaction.ask.voice');
  await click('interaction.ask.submitButton');
  expect(resolveInteraction).not.toHaveBeenCalled();
  expect(stop).not.toHaveBeenCalled();
  expect(host.querySelector<HTMLInputElement>('[data-testid="interaction.ask.customInput"]')!.readOnly).toBe(true);
  for (const id of ['interaction.ask.option.2', 'interaction.ask.skipButton',
    ...(action === 'previous' ? ['interaction.ask.previousButton'] : [])]) {
    expect(host.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`)!.disabled).toBe(true);
    await click(id);
  }
  expect(host.querySelector('[data-testid="interaction.ask.question"]')!.textContent).toBe('Current?');
  expect(readAskUserDraft(requestId)?.selectedLabels).toEqual(['A']);
  await act(async () => connect());
  expect(resolveInteraction).toHaveBeenCalledExactlyOnceWith(requestId, {
    kind: 'ask_user_question', answers: {
      ...(action === 'previous' ? { 'First?': '["X"]' } : {}),
      'Current?': '["A","Final answer"]',
    },
  });

});

it.each(['en', 'zh-CN', 'zh-TW', 'ja', 'ko', "es", "fr", "de", "pt-PT", "pt-BR"])('localizes the signed-out voice error in %s', async (locale) => {
  const previousLanguage = i18n.language;
  try {
    await i18n.changeLanguage(locale);
    remoteSessionStore.setPendingInteractions('s1', [{ request: {
      kind: 'ask_user_question', requestId, questions: [{ question: 'Answer?' }],
    } }]);
    await act(async () => root.render(<Harness />));
    expect(host.querySelector('[data-testid="interaction.ask.voiceError"]')).toBeNull();
    await click('interaction.ask.voice');
    expect(host.querySelector('[data-testid="interaction.ask.voiceError"]')?.textContent)
      .toBe(i18n.t('composer.voice.loginRequired'));
    expect(resolveInteraction).not.toHaveBeenCalled();
  } finally {
    await i18n.changeLanguage(previousLanguage);
  }
});

it('opens question files on the controlled computer and URLs without resolving the question', async () => {
  const onOpenPath = vi.fn();
  const fileContext: ChatFilePathContextValue = {
    deviceId: 'd1', sessionId: 's1', workdir: '/repo', onOpenPath,
    statPath: vi.fn(async (absPath: string) => ({ kind: absPath.endsWith('missing.html') ? 'missing' as const : 'file' as const, resolvedPath: absPath })),
  };
  remoteSessionStore.setPendingInteractions('s1', [{ request: {
    kind: 'ask_user_question', requestId,
    questions: [{ question: '请查看 sidebar-layout-v1.html 和 https://example.com/view。 missing.html' }],
  } }]);
  await act(async () => root.render(<Harness fileContext={fileContext} />));
  await click('message.markdownPathChip');
  expect(onOpenPath).toHaveBeenCalledWith({ kind: 'file', absPath: '/repo/sidebar-layout-v1.html', relPath: 'sidebar-layout-v1.html' });
  expect(host.querySelectorAll('[data-testid="message.markdownPathChip"]')).toHaveLength(1);
  const url = Array.from(host.querySelectorAll('span')).find((element) => element.textContent === 'https://example.com/view')!;
  await act(async () => url.click());
  expect(evidence.openURL).toHaveBeenCalledWith('https://example.com/view');
  expect(resolveInteraction).not.toHaveBeenCalled();
  expect(host.querySelector('[data-testid="interaction.ask.card"]')).not.toBeNull();
});

it('keeps a changed question reference unclickable until its own verification', async () => {
  const onOpenPath = vi.fn();
  const fileContext: ChatFilePathContextValue = {
    deviceId: 'd1', sessionId: 's1', workdir: '/repo', onOpenPath,
    statPath: vi.fn((absPath: string) => absPath.endsWith('present.html')
      ? Promise.resolve({ kind: 'file' as const, resolvedPath: absPath })
      : new Promise<never>(() => {})),
  };
  const changedFrame: boolean[] = [];
  function ReferenceFrame({ text }: { text: string }) {
    useLayoutEffect(() => {
      if (text !== 'missing.html') return;
      const chip = host.querySelector<HTMLElement>('[data-testid="message.markdownPathChip"]');
      changedFrame.push(!!chip);
      chip?.click();
    }, [text]);
    return <ChatFilePathContext.Provider value={fileContext}><QuestionReferenceText text={text} /></ChatFilePathContext.Provider>;
  }
  await act(async () => root.render(<ReferenceFrame text="present.html" />));
  expect(host.querySelector('[data-testid="message.markdownPathChip"]')).not.toBeNull();
  await act(async () => root.render(<ReferenceFrame text="missing.html" />));
  expect(changedFrame).toEqual([false]);
  expect(onOpenPath).not.toHaveBeenCalled();
});

it.each([true, false])('keeps missing file links actionable only when authored: %s', async (explicitLink) => {
  const onOpenPath = vi.fn();
  const fileContext: ChatFilePathContextValue = {
    deviceId: 'd1', sessionId: 's1', workdir: '/repo', onOpenPath,
    statPath: vi.fn(async (absPath: string) => ({ kind: 'missing' as const, resolvedPath: absPath })),
  };
  await act(async () => root.render(
    <ChatFilePathContext.Provider value={fileContext}>
      <ChatPathChipSpan
        candidate={classifyChatPathLinkTarget('/repo/missing.html')}
        explicitLink={explicitLink}
        display="查看报告" SpanText={Text} chipStyle={{ textDecorationLine: 'underline' }}
        plainStyle={{}} usePathState={useState}
      />
    </ChatFilePathContext.Provider>,
  ));
  const link = host.querySelector<HTMLElement>('[data-testid="message.markdownPathChip"]');
  expect(!!link).toBe(explicitLink);
  if (link) {
    await act(async () => link.click());
    expect(onOpenPath).toHaveBeenCalledExactlyOnceWith({
      kind: 'file', absPath: '/repo/missing.html', relPath: 'missing.html',
    });
  } else {
    expect(onOpenPath).not.toHaveBeenCalled();
  }
});

it.each(['open', 'menu', 'unmounted', 'outside'] as const)('waits for an authored directory kind before acting: %s', async (mode) => {
  const onOpenPath = vi.fn();
  const onLongPressPath = vi.fn();
  let finishStat!: (value: { kind: 'dir'; resolvedPath: string }) => void;
  const pending = new Promise<{ kind: 'dir'; resolvedPath: string }>((resolve) => { finishStat = resolve; });
  const fileContext: ChatFilePathContextValue = {
    deviceId: 'd1', sessionId: 's1', workdir: '/repo', onOpenPath, onLongPressPath,
    statPath: vi.fn(() => pending),
  };
  await act(async () => root.render(
    <ChatFilePathContext.Provider value={fileContext}>
      <ChatPathChipSpan candidate={classifyChatPathLinkTarget(mode === 'outside' ? '/other/components' : 'src/components')} explicitLink
        display="目录" SpanText={Text} chipStyle={{}} plainStyle={{}} usePathState={useState} />
    </ChatFilePathContext.Provider>,
  ));
  const link = host.querySelector<HTMLElement>('[data-testid="message.markdownPathChip"]')!;
  await act(async () => mode === 'menu'
    ? link.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }))
    : link.click());
  expect(onOpenPath).not.toHaveBeenCalled();
  expect(onLongPressPath).not.toHaveBeenCalled();
  if (mode === 'unmounted') await act(async () => root.render(null));
  await act(async () => finishStat({ kind: 'dir', resolvedPath: '/repo/src/components' }));
  if (mode === 'unmounted' || mode === 'outside') {
    expect(onOpenPath).not.toHaveBeenCalled();
    expect(onLongPressPath).not.toHaveBeenCalled();
    return;
  }
  expect(mode === 'menu' ? onLongPressPath : onOpenPath).toHaveBeenCalledExactlyOnceWith({
    kind: 'directory', absPath: '/repo/src/components', relPath: 'src/components',
  });
});

it.each(['push-first', 'receipt-first', 'lost-receipt', 'other-client'] as const)(
  'finalizes retained answers without stale snapshot resurrection: %s',
  async (order) => {
    const item = { persistId: 'original-row', request: {
      kind: 'ask_user_question', requestId, delivery: 'async', questions: [{ question: 'Original?' }],
    } };
    remoteSessionStore.setPendingInteractions('s1', [item]);
    await act(async () => root.render(<Harness />));
    await type('interaction.ask.textInput', 'Finished');
    let accept!: (value: { accepted: boolean }) => void;
    let reject!: (error: Error) => void;
    resolveInteraction.mockImplementationOnce(() => new Promise((resolve, fail) => {
      accept = resolve; reject = fail;
    }));
    if (order !== 'other-client') await click('interaction.ask.submitButton');
    if (order === 'receipt-first') await act(async () => accept({ accepted: true }));
    await act(async () => {
      remoteSessionStore.applyRemotePush('d1', 'maker:interaction-dismissed', {
        sessionId: 's1', requestId, reason: 'resolved',
        decision: { kind: 'ask_user_question', answers: { 'Original?': 'Finished' } },
      });
      remoteSessionStore.setPendingInteractions('s1', [item]);
    });
    expect(remoteSessionStore.getVisiblePendingInteractions('s1')).toEqual([]);
    expect(readAskUserDraft(requestId)).toBeNull();
    expect(host.querySelector('[data-testid="interaction.ask.card"]')).toBeNull();
    if (order === 'push-first') await act(async () => accept({ accepted: true }));
    if (order === 'lost-receipt') await act(async () => reject(new Error('receipt lost')));
    expect(asyncReply.input.enqueue).not.toHaveBeenCalled();
    expect(readAskUserDraft(requestId)).toBeNull();
    expect(onError.mock.calls.every(([error]) => error === null)).toBe(true);
  },
);

it.each(['send', 'close', 'stopped', 'stopped-empty', 'execution-pause', 'already-answered', 'unconfirmed', 'unknown-steer'])('retains edited async answers across expiry and new questions: %s', async (action) => {
  remoteSessionStore.setPendingInteractions('s1', [{
    persistId: 'original-row',
    request: { kind: 'ask_user_question', requestId, delivery: 'async', questions: [{ question: 'Original?' }] },
  }]);
  await act(async () => root.render(<Harness />));
  await type('interaction.ask.textInput', 'Writing');
  await type('interaction.ask.textInput', '');
  const input = host.querySelector('[data-testid="interaction.ask.textInput"]');
  await act(async () => remoteSessionStore.setPendingInteractions('s1', [{
    request: { kind: 'ask_user_question', requestId: 'new-question', delivery: 'async', questions: [{ question: 'New?' }] },
  }]));
  expect(host.querySelector('[data-testid="interaction.ask.textInput"]')).toBe(input);
  expect(host.textContent).toContain('Original?');
  await type('interaction.ask.textInput', 'Finished');
  resolveInteraction.mockResolvedValue({ accepted: false });
  asyncReply.aroundMessagesByClientId.mockResolvedValue([{
    clientId: 'original-row', role: 'ask_user', content: {
      requestId, status: action === 'already-answered' ? 'answered' : action === 'unconfirmed' ? 'pending' : 'cancelled',
    },
  }]);
  asyncReply.getSession.mockResolvedValue({ id: 's1', agentKind: 'codex', model: 'test', effort: 'medium',
    permissionMode: 'ask', workingDir: '/repo' });
  asyncReply.input.steer.mockResolvedValue(action === 'unknown-steer' ? undefined : false);
  const projection = remoteSessionStore.getInputProjection('s1');
  asyncReply.input.enqueue.mockResolvedValue({
    ...projection,
    queuePaused: action === 'stopped' || action === 'execution-pause',
    queueInteractionLocks: action === 'execution-pause' ? ['execution-pause'] : [],
  });
  asyncReply.input.resume.mockResolvedValue({ ...projection, queuePaused: false });
  if (action === 'stopped' || action === 'execution-pause') {
    await act(async () => remoteSessionStore.setInputProjection('s1', {
      ...projection, queuePaused: true, queueInteractionLocks: action === 'execution-pause' ? ['execution-pause'] : [],
    }));
    expect(host.querySelector('[data-testid="interaction.ask.submitButton"]')?.getAttribute('aria-label')).toBe(
      action === 'stopped' ? 'interaction.panel.sendAndContinue' : 'interaction.panel.submitAnswerAccessibility',
    );
  }
  if (action === 'stopped-empty') {
    expect(host.querySelector('[data-testid="interaction.ask.submitButton"]')?.getAttribute('aria-label')).toBe('interaction.panel.sendAndContinue');
    expect(asyncReply.input.enqueue).not.toHaveBeenCalled();
  }
  await click(action === 'close' ? 'interaction.ask.closeButton' : 'interaction.ask.submitButton');
  if (action === 'unconfirmed' || action === 'unknown-steer') {
    expect(host.textContent).toContain('Original?');
    expect(readAskUserDraft(requestId)?.customInput).toBe('Finished');
    expect(onError).toHaveBeenLastCalledWith('interaction.panel.decisionNotAccepted');
  } else {
    expect(onError.mock.calls).toEqual([[null]]);
    expect(host.textContent).toContain('New?');
  }
  if (action === 'send' || action === 'stopped' || action === 'stopped-empty' || action === 'execution-pause') {
    expect(asyncReply.input.enqueue).toHaveBeenCalledOnce();
    expect(asyncReply.input.enqueue.mock.calls[0][1]).toMatchObject({
      clientId: expect.stringMatching(/^question-reply:codex:test:0:[a-f0-9]{64}$/),
    });
    const text = asyncReply.input.enqueue.mock.calls[0][1].text;
    expect(text.split('\n\n<cindy_question_context>')[0]).toBe('> Original?\n\nFinished');
    expect(text).toContain('This is a delayed answer');
    expect(text).toContain('do not repeat work already completed');
    expect(asyncReply.input.enqueue.mock.calls[0][1].chatMessage.content).toBe('> Original?\n\nFinished');
    expect(asyncReply.input.enqueue.mock.calls[0][1].persistedContent).not.toContain('cindy_question_context');
    expect(asyncReply.input.resume).toHaveBeenCalledTimes(action === 'stopped' ? 1 : 0);
    if (action === 'stopped') expect(asyncReply.input.resume).toHaveBeenCalledWith('s1', { resumeExecution: false });
  } else expect(asyncReply.input.enqueue).not.toHaveBeenCalled();
});

it('does not retain an untouched async card', async () => {
  remoteSessionStore.setPendingInteractions('s1', [{
    request: { kind: 'ask_user_question', requestId, delivery: 'async', questions: [{ question: 'Original?' }] },
  }]);
  await act(async () => root.render(<Harness />));
  await act(async () => remoteSessionStore.setPendingInteractions('s1', []));
  expect(host.querySelector('[data-testid="interaction.ask.card"]')).toBeNull();
});

it.each(['permission', 'ask_user_question', 'plan_review'])('lets a shared guest submit %s through its decision button', async (kind) => {
  remoteSessionStore.setPendingInteractions('s1', [{ request: {
    kind, requestId, toolName: 'Read', input: { path: '/tmp/test.txt' },
    questions: [{ question: 'Continue?', options: [{ label: 'Yes' }] }], plan: 'Read the file.',
  } }]);
  await act(async () => root.render(<Harness deviceId={sharedTaskHostPeer('shared', 'd1')} />));
  expect(host.querySelector('[data-testid="interaction.readOnlyCard"]')).toBeNull();
  resolveInteraction.mockResolvedValueOnce({ accepted: true });
  if (kind === 'ask_user_question') {
    await click('interaction.ask.option.1');
    await click('interaction.ask.submitButton');
  }
  else await click(kind === 'permission' ? 'interaction.permission.allowOnceButton' : 'interaction.plan.approveButton');
  expect(resolveInteraction).toHaveBeenCalledWith(requestId, expect.objectContaining(
    kind === 'ask_user_question' ? { kind, answers: { 'Continue?': 'Yes' } } : { kind, behavior: 'allow' },
  ));
});

it.each([false, true])('renders IM source once with companion=%s and keeps the operation as its title', async companion => {
  const source = '来源：测试群\n原消息：检查目录';
  remoteSessionStore.setPendingInteractions('s1', [{ request: {
    kind: 'permission', requestId, toolName: 'Read', input: { path: '/tmp/test.txt' },
    description: `${source}\n\nRead the requested file`, metadata: { imSourceDescription: source },
  } }]);
  await act(async () => root.render(<Harness companion={companion} />));
  expect(host.textContent!.split(source)).toHaveLength(2);
  expect(host.textContent).toContain('Read the requested file');
  if (companion) {
    const card = host.querySelector('[data-testid="interaction.permission.card"]')!;
    expect(card.children[1].textContent).toBe('Read the requested file');
  }
});

it.each([false, true])('names the folder a session approval opens with companion=%s', async companion => {
  remoteSessionStore.setPendingInteractions('s1', [{ request: {
    kind: 'permission', requestId, toolName: 'Write', input: { file_path: '/repo/app/a.ts' },
    suggestions: [{ type: 'addRules', behavior: 'allow', destination: 'session', rules: [{ toolName: 'Edit', ruleContent: '//repo/app/**' }] }],
  } }]);
  await act(async () => root.render(<Harness companion={companion} />));
  expect(host.querySelector('[data-testid="interaction.permission.sessionAllowScope"]')?.textContent).toContain('/repo/app');
});

it.each([
  ['Codex session approval', 'Shell', { command: 'git status' }, { type: 'codexSessionApproval', destination: 'session' }],
  ['file edit folder', 'Write', { file_path: '/repo/a.ts' },
    { type: 'addRules', behavior: 'allow', destination: 'session', rules: [{ toolName: 'Edit', ruleContent: '//repo/**' }] }],
])('submits the host-provided %s from the shared guest always-allow button', async (_label, toolName, input, suggestion) => {
  const suggestions = [suggestion];
  remoteSessionStore.setPendingInteractions('s1', [{ request: {
    kind: 'permission', requestId, toolName, input, suggestions,
  } }]);
  await act(async () => root.render(<Harness deviceId={sharedTaskHostPeer('shared', 'd1')} />));
  resolveInteraction.mockResolvedValueOnce({ accepted: true });
  await click('interaction.permission.alwaysAllowButton');
  expect(resolveInteraction).toHaveBeenCalledExactlyOnceWith(requestId, {
    kind: 'permission', behavior: 'allow', permissionUpdates: suggestions,
  });
});

it.each(['plugin_setup', 'issue_confirm', 'ghost_grant_confirm', 'rename_sessions_confirm'])('keeps shared guest %s confirmation read-only', async (kind) => {
  remoteSessionStore.setPendingInteractions('s1', [{ request: { kind, requestId, remoteConfirmSupported: true } }]);
  await act(async () => root.render(<Harness deviceId={sharedTaskHostPeer('shared', 'd1')} />));
  expect(host.querySelector('[data-testid="interaction.readOnlyCard"]')).not.toBeNull();
  expect(resolveInteraction).not.toHaveBeenCalled();
});

it('reviews and submits feedback on mobile, retaining edits after a failed receipt', async () => {
  remoteSessionStore.setPendingInteractions('s1', [{ request: { kind: 'issue_confirm', requestId,
    remoteConfirmSupported: true, draft: { title: 'Bug', body: 'Steps', type: 'bug' },
    env: { appVersion: '1', platform: 'darwin', arch: 'arm64', osVersion: '1' },
    submissionIdentity: { kind: 'platform', login: 'bot' }, suggestedPublicName: 'Reporter',
    githubUserIdentity: { kind: 'github-user', login: 'octocat' },
  } }]);
  await act(async () => root.render(<CollapsibleHarness />));
  expect(host.querySelector('[data-testid="interaction.panelHeader"]')).toBeNull();
  await click('interaction.panel.collapseButton');
  expect(host.querySelector('[data-testid="interaction.panel.collapsedBar"]')).not.toBeNull();
  await click('interaction.panel.collapsedBar');
  expect(host.querySelector('[data-testid="interaction.issue.title"]')).toBeNull();
  expect(resolveInteraction).not.toHaveBeenCalled();
  const issueStyle = (id: string, pressed: boolean) => {
    const attribute = host.querySelector(`[data-testid="${id}"]`)!.getAttribute(pressed ? 'data-native-style-pressed' : 'data-native-style-released')!;
    return Object.assign({}, ...[JSON.parse(attribute)].flat(Infinity));
  };
  const expectPressedFeedback = (...ids: string[]) => {
    for (const id of ids) {
      const released = issueStyle(id, false);
      expect.soft(released, id).not.toHaveProperty('opacity');
      expect.soft(issueStyle(id, true), id).toEqual({ ...released, opacity: 0.75 });
    }
  };
  expectPressedFeedback('interaction.issue.submit', 'interaction.issue.cancel', 'interaction.issue.edit', 'interaction.panel.collapseButton',
    'interaction.issue.identity', 'interaction.issue.environment');
  await click('interaction.issue.edit');
  expectPressedFeedback('interaction.issue.bug', 'interaction.issue.feature', 'interaction.issue.done');
  await click('interaction.issue.feature');
  await type('interaction.issue.title', 'Edited bug');
  await type('interaction.issue.body', 'Edited steps');
  expect(host.querySelector('[data-testid="interaction.issue.submit"]')).toBeNull();
  await click('interaction.issue.done');
  resolveInteraction.mockRejectedValueOnce(new Error('PERMISSION_DENIED'));
  await click('interaction.issue.submit');
  expect(resolveInteraction).toHaveBeenCalledWith(requestId, { kind: 'issue_confirm', confirmed: true,
    title: 'Edited bug', body: 'Edited steps', type: 'feature', submissionIdentity: { kind: 'platform', login: 'bot' },
    publicName: 'Reporter', uiLanguage: 'en' });
  expect(host.textContent).toContain('Edited steps');
  await click('interaction.issue.identity');
  expectPressedFeedback('interaction.issue.platform', 'interaction.issue.github-user', 'interaction.issue.anonymous');
  await click('interaction.issue.github-user');
  resolveInteraction.mockResolvedValueOnce({ accepted: true });
  await click('interaction.issue.submit');
  expect(resolveInteraction).toHaveBeenLastCalledWith(requestId, expect.objectContaining({
    submissionIdentity: { kind: 'github-user', login: 'octocat' }, type: 'feature',
  }));
  expect(resolveInteraction.mock.calls.at(-1)![1]).not.toHaveProperty('publicName');
});

it('cancels mobile feedback without requiring public-content approval', async () => {
  remoteSessionStore.setPendingInteractions('s1', [{ request: { kind: 'issue_confirm', requestId,
    remoteConfirmSupported: true, draft: { title: 'Bug', body: 'Steps', type: 'bug' },
    env: {}, submissionIdentity: { kind: 'platform', login: 'bot' },
  } }]);
  await act(async () => root.render(<Harness />));
  resolveInteraction.mockResolvedValueOnce({ accepted: true });
  await click('interaction.issue.cancel');
  expect(resolveInteraction).toHaveBeenCalledExactlyOnceWith(requestId, { kind: 'issue_confirm', confirmed: false });
});

it('collapses through the supplied intent, restores that intent after queue churn, and expands again', async () => {
  const ask = { request: { kind: 'ask_user_question', requestId: 'ask-collapse', questions: [{ question: 'Continue?' }] } };
  remoteSessionStore.setPendingInteractions('s1', [ask]);
  await act(async () => root.render(<CollapsibleHarness />));
  await click('interaction.panel.collapseButton');
  expect(host.querySelector('[data-testid="interaction.panel.collapsedBar"]')).not.toBeNull();
  expect(host.querySelector('[data-testid="interaction.ask.submitButton"]')).toBeNull();
  await act(async () => remoteSessionStore.setPendingInteractions('s1', [{ request: { kind: 'plugin_setup', requestId: 'setup-switch', revision: 1 } }]));
  expect(host.querySelector('[data-testid="interaction.panel.collapsedBar"]')).toBeNull();
  expect(host.querySelector('[data-testid="interaction.panel.collapseButton"]')).toBeNull();
  await act(async () => remoteSessionStore.setPendingInteractions('s1', [ask]));
  await click('interaction.panel.collapsedBar');
  expect(host.querySelector('[data-testid="interaction.ask.submitButton"]')).not.toBeNull();
});

it.each(['permission.extra', '__proto__', 'constructor', 'unknown'])('normalizes remote kind %s to its translated fallback', async (kind) => {
  remoteSessionStore.setPendingInteractions('s1', [{ request: { kind, requestId: 'foreign-kind' } }]);
  await act(async () => root.render(<Harness />));
  expect(host.textContent).toContain('interaction.kinds.fallback.title');
  expect(host.textContent).not.toContain('interaction.kinds.' + kind + '.title');
});

it('keeps multiple selections and the free answer when moving back, remounting, and retrying', async () => {
  remoteSessionStore.setPendingInteractions('s1', [{ request: {
    kind: 'ask_user_question', requestId, questions: [
      { question: 'Colors?', multiSelect: true, options: [{ label: 'Red' }, { label: 'Blue' }] },
      { question: 'Note?' },
    ],
  } }]);
  await act(async () => root.render(<Harness companion />));
  await click('interaction.ask.option.1');
  await click('interaction.ask.option.2');
  await click('interaction.ask.submitButton');
  await type('interaction.ask.textInput', 'Keep both');
  await click('interaction.ask.previousButton');
  expect(host.querySelectorAll('[data-testid="interaction.ask.checkbox.checked"]')).toHaveLength(2);
  await click('interaction.ask.submitButton');
  expect(host.querySelector<HTMLInputElement>('[data-testid="interaction.ask.textInput"]')?.value).toBe('Keep both');
  await act(async () => root.render(null));
  await act(async () => root.render(<Harness companion />));
  expect(host.querySelector<HTMLInputElement>('[data-testid="interaction.ask.textInput"]')?.value).toBe('Keep both');
  resolveInteraction.mockResolvedValueOnce({ accepted: false });
  await click('interaction.ask.submitButton');
  expect(host.querySelector<HTMLInputElement>('[data-testid="interaction.ask.textInput"]')?.value).toBe('Keep both');
  resolveInteraction.mockResolvedValueOnce({ accepted: true });
  await click('interaction.ask.submitButton');
  expect(resolveInteraction.mock.calls[1]).toEqual(resolveInteraction.mock.calls[0]);
  expect(resolveInteraction.mock.calls[1][1]).toMatchObject({ answers: { 'Colors?': '["Red","Blue"]', 'Note?': 'Keep both' } });
  expect(readAskUserDraft(requestId)).toBeNull();
});

it.each([
  ['async', 'option-first'],
  ['async', 'supplement-first'],
  ['blocking', 'option-first'],
  ['blocking', 'supplement-first'],
] as const)('submits a %s single-select option with a supplement (%s)', async (delivery, order) => {
  remoteSessionStore.setPendingInteractions('s1', [{ request: {
    kind: 'ask_user_question', requestId, ...(delivery === 'async' ? { delivery: 'async' } : {}),
    questions: [{ id: 'color', question: 'Color?', options: [{ label: 'Blue' }] }],
  } }]);
  resolveInteraction.mockResolvedValueOnce({ accepted: true });
  await act(async () => root.render(<Harness />));

  if (order === 'option-first') await click('interaction.ask.option.1');
  await click('interaction.ask.showCustomButton');
  await type('interaction.ask.customInput', 'A lighter shade');
  if (order === 'supplement-first') await click('interaction.ask.option.1');

  expect(host.querySelector('[data-testid="interaction.ask.radio.checked"]')).not.toBeNull();
  expect(host.querySelector<HTMLInputElement>('[data-testid="interaction.ask.customInput"]')?.value).toBe('A lighter shade');
  await click('interaction.ask.submitButton');
  expect(resolveInteraction).toHaveBeenCalledExactlyOnceWith(requestId, {
    kind: 'ask_user_question', answers: { color: '["Blue","A lighter shade"]' },
  });
});

it.each(['async', 'blocking'] as const)('restores a %s single-select draft after changing questions and lets the user deselect before submitting', async (delivery) => {
  remoteSessionStore.setPendingInteractions('s1', [{ request: {
    kind: 'ask_user_question', requestId, ...(delivery === 'async' ? { delivery: 'async' } : {}), questions: [
      { id: 'color', question: 'Color?', options: [{ label: 'Blue' }] },
      { id: 'shape', question: 'Shape?' },
    ],
  } }]);
  resolveInteraction.mockResolvedValueOnce({ accepted: true });
  await act(async () => root.render(<Harness companion />));
  await click('interaction.ask.option.1');
  await click('interaction.ask.showCustomButton');
  await type('interaction.ask.customInput', 'A lighter shade');
  await click('interaction.ask.step.1');
  expect(readAskUserDraft(requestId)?.answers.color).toBe('["Blue","A lighter shade"]');
  await type('interaction.ask.textInput', 'Circle');
  await act(async () => root.render(null));
  await act(async () => root.render(<Harness companion />));
  await click('interaction.ask.previousButton');

  expect(host.querySelector('[data-testid="interaction.ask.radio.checked"]')).not.toBeNull();
  expect(host.querySelector<HTMLInputElement>('[data-testid="interaction.ask.customInput"]')?.value).toBe('A lighter shade');
  await click('interaction.ask.option.1');
  expect(host.querySelector('[data-testid="interaction.ask.radio.checked"]')).toBeNull();
  await click('interaction.ask.submitButton');
  expect(resolveInteraction).not.toHaveBeenCalled();
  await click('interaction.ask.submitButton');
  expect(resolveInteraction).toHaveBeenCalledExactlyOnceWith(requestId, {
    kind: 'ask_user_question', answers: { color: 'A lighter shade', shape: 'Circle' },
  });
});

it.each(['constrained-blocking', 'constrained-async'] as const)('keeps single-select options and custom text mutually exclusive (%s)', async (mode) => {
  const isAsync = mode === 'constrained-async';
  remoteSessionStore.setPendingInteractions('s1', [{ request: {
    kind: 'ask_user_question', requestId, ...(isAsync ? { delivery: 'async' } : {}),
    questions: [{
      id: 'color', question: 'Color?', options: [{ label: 'Blue' }],
      answerConstraints: { required: true },
    }],
  } }]);
  resolveInteraction.mockResolvedValueOnce({ accepted: true });
  await act(async () => root.render(<Harness />));
  await click('interaction.ask.option.1');
  expect(host.querySelector('[data-testid="interaction.ask.radio.checked"]')).not.toBeNull();
  await click('interaction.ask.showCustomButton');
  expect(host.querySelector('[data-testid="interaction.ask.radio.checked"]')).toBeNull();
  await type('interaction.ask.customInput', 'A lighter shade');
  await click('interaction.ask.option.1');
  await click('interaction.ask.option.1');
  expect(host.querySelector('[data-testid="interaction.ask.customInput"]')).toBeNull();
  expect(host.querySelector('[data-testid="interaction.ask.radio.checked"]')).not.toBeNull();
  await click('interaction.ask.submitButton');
  expect(resolveInteraction).toHaveBeenCalledExactlyOnceWith(requestId, {
    kind: 'ask_user_question', answers: { color: 'Blue' },
  });
});

it('reads recommended options without markers and keeps original labels through touch, voice and submission', async () => {
  const single = ' Blue（推荐） ';
  const first = 'Fast (Recommended)';
  const second = '[Recommended] Fast';
  remoteSessionStore.setPendingInteractions('s1', [{ request: {
    kind: 'ask_user_question', requestId, questions: [
      { id: 'one', question: 'Color?', options: [{ label: single }] },
      { id: 'two', question: 'Modes?', multiSelect: true, options: [{ label: first }, { label: second }] },
    ],
  } }]);
  mobileVoiceCallStore.setTargetAndSnapshot(
    { deviceId: 'd1', sessionId: 's1', deviceName: 'Desktop', botId: 'bot', botName: 'Bot' },
    { ...mobileVoiceCallStore.getState().snapshot, phase: 'listening' },
  );
  try {
    resolveInteraction.mockResolvedValue({ accepted: true });
    await act(async () => root.render(<Harness />));
    const option = host.querySelector('[data-testid="interaction.ask.option.1"]')!;
    expect(option.textContent).toBe('BlueRecommended');
    expect(option.getAttribute('aria-label')).toBe('Select answer Blue (Recommended)');
    expect(option.querySelector('[aria-hidden="true"][data-important-for-accessibility="no-hide-descendants"]')?.textContent).toBe('Recommended');
    expect(option.querySelector('[data-icon="sparkles"]')).toBeTruthy();
    const say = (text: string) => act(async () => { mobileVoiceCallStore.getQuestionTarget('d1', 's1')!.receive(text); });
    await say('Blue');
    await click('interaction.ask.option.1');
    expect(readAskUserDraft(requestId)?.selectedLabels).toEqual([first]);
    await say('Fast');
    expect(resolveInteraction).not.toHaveBeenCalled();
    await say(second);
    expect(resolveInteraction.mock.calls[0]?.[1]).toMatchObject({ answers: { one: single, two: JSON.stringify([first, second]) } });
  } finally {
    await act(async () => mobileVoiceCallStore.reset());
  }
});

it('merges prefilled custom supplement when speaking a single-select option during a voice call', async () => {
  const single = 'Blue (Recommended)';
  remoteSessionStore.setPendingInteractions('s1', [{ request: {
    kind: 'ask_user_question', requestId, questions: [
      { id: 'one', question: 'Color?', options: [{ label: single }, { label: 'Green' }] },
    ],
  } }]);
  mobileVoiceCallStore.setTargetAndSnapshot(
    { deviceId: 'd1', sessionId: 's1', deviceName: 'Desktop', botId: 'bot', botName: 'Bot' },
    { ...mobileVoiceCallStore.getState().snapshot, phase: 'listening' },
  );
  try {
    resolveInteraction.mockResolvedValue({ accepted: true });
    await act(async () => root.render(<Harness />));
    await click('interaction.ask.showCustomButton');
    await type('interaction.ask.customInput', '  attach comment link  ');
    const say = (text: string) => act(async () => { mobileVoiceCallStore.getQuestionTarget('d1', 's1')!.receive(text); });
    await say('Blue');
    expect(resolveInteraction.mock.calls[0]?.[1]).toMatchObject({
      answers: { one: JSON.stringify([single, 'attach comment link']) },
    });
  } finally {
    await act(async () => mobileVoiceCallStore.reset());
  }
});

it('marks only offered answers in history and sends the original follow-up option', async () => {
  const raw = ' Apply（推薦） ';
  const custom = '  Release Notes (Recommended)  ';
  const followUp = { id: 'again', question: 'Apply again?', options: [{ label: raw }] };
  const classification = classifyAskUserCard({
    status: 'answered',
    questions: [{ id: 'saved', question: 'Saved?', multiSelect: true, options: [{ label: raw }] }, followUp],
    answers: { saved: JSON.stringify([raw, custom]) },
  });
  const onFollowUp = vi.fn(async () => true);
  await act(async () => root.render(<AskUserHistoryCard requestId={requestId} classification={classification} onFollowUp={onFollowUp} />));
  const saved = host.querySelector('[data-testid="message.askUserCard.item.0"]')!;
  expect(saved.querySelector('[aria-label="Apply (Recommended)"]')?.textContent).toBe('ApplyRecommended');
  expect(saved.textContent).toContain(custom);
  expect(saved.querySelectorAll('[data-icon="sparkles"]')).toHaveLength(1);
  await click('message.askUserCard.followUpToggle');
  const choice = host.querySelector<HTMLButtonElement>('button[aria-label="Apply (Recommended)"]')!;
  expect(choice.textContent).toBe('ApplyRecommended');
  await act(async () => choice.click());
  await click('message.askUserCard.followUpSubmit');
  expect(onFollowUp).toHaveBeenCalledWith({ requestId, questions: [followUp], answers: { again: raw } });
});

const followUpCard = (id: string, multiSelect = false) => {
  const classification = classifyAskUserCard({
    status: 'partial',
    questions: [
      { id: 'q1', question: 'Saved?', options: [{ label: 'Yes' }] },
      { id: 'q2', question: 'Which approach?', ...(multiSelect ? { multiSelect: true } : {}),
        options: [{ label: 'Approach A' }, { label: 'Approach B' }] },
    ],
    answers: { q1: 'Yes' },
  });
  return <AskUserHistoryCard sessionId="synthetic-follow-up-session" requestId={id} classification={classification} onFollowUp={vi.fn(async () => true)} />;
};
const followUpOptions = () => host.querySelector('[data-testid="message.askUserCard.editor.1"]')!.querySelectorAll<HTMLButtonElement>('button');
const followUpOptionStyle = (index: number) => followUpOptions()[index]!.firstElementChild!.getAttribute('data-native-style')!;
const followUpInput = () => host.querySelector<HTMLInputElement>('[data-testid="message.askUserCard.input.1"]')!;
const followUpSubmitDisabled = () => host.querySelector<HTMLButtonElement>('[data-testid="message.askUserCard.followUpSubmit"]')!.disabled;
const selectedIndicator = `{"backgroundColor":"${lightColors.cta}","borderColor":"${lightColors.cta}"}`;
async function openFollowUpEditor() {
  await click('message.askUserCard.followUpToggle');
}
async function pickFirstFollowUpOption() {
  await act(async () => followUpOptions()[0]!.click());
}
async function remount(card: ReactNode) {
  await act(async () => root.render(null));
  await act(async () => root.render(card));
}

it('keeps the selected follow-up options and typed text when the history card unmounts and remounts', async () => {
  const card = followUpCard('ask-editor-multi', true);
  await act(async () => root.render(card));
  await openFollowUpEditor();
  await pickFirstFollowUpOption();
  await type('message.askUserCard.input.1', 'ship it tomorrow');
  await remount(card);
  await openFollowUpEditor();
  expect.soft(followUpOptionStyle(0)).toContain(selectedIndicator);
  expect.soft(followUpOptionStyle(1)).not.toContain(lightColors.cta);
  expect.soft(followUpInput().value).toBe('ship it tomorrow');
  expect.soft(followUpSubmitDisabled()).toBe(false);
});

it('keeps a single follow-up choice or its typed replacement when the history card unmounts and remounts', async () => {
  const card = followUpCard('ask-editor-single');
  await act(async () => root.render(card));
  await openFollowUpEditor();
  await pickFirstFollowUpOption();
  await remount(card);
  await openFollowUpEditor();
  expect.soft(followUpOptionStyle(0)).toContain(selectedIndicator);
  expect.soft(followUpOptionStyle(1)).not.toContain(lightColors.cta);
  expect.soft(followUpInput().value).toBe('');
  expect.soft(followUpSubmitDisabled()).toBe(false);
  await type('message.askUserCard.input.1', 'ship it tomorrow');
  expect(followUpOptionStyle(0)).not.toContain(lightColors.cta);
  await remount(card);
  await openFollowUpEditor();
  expect.soft(followUpInput().value).toBe('ship it tomorrow');
  expect.soft(followUpOptionStyle(0)).not.toContain(lightColors.cta);
});

it('clears the follow-up editor draft with clearAllInteractionDrafts', async () => {
  const card = followUpCard('ask-editor-clear', true);
  await act(async () => root.render(card));
  await openFollowUpEditor();
  await pickFirstFollowUpOption();
  await type('message.askUserCard.input.1', 'ship it tomorrow');
  await remount(card);
  await openFollowUpEditor();
  expect(followUpInput().value).toBe('ship it tomorrow');
  await act(async () => clearAllInteractionDrafts());
  expect(followUpInput().value).toBe('');
  expect(followUpSubmitDisabled()).toBe(true);
  await remount(card);
  await openFollowUpEditor();
  expect(followUpInput().value).toBe('');
  expect(followUpOptionStyle(0)).not.toContain(lightColors.cta);
  expect(followUpSubmitDisabled()).toBe(true);
});

it('never shows a follow-up editor draft on another request id', async () => {
  const first = followUpCard('ask-editor-a', true);
  const second = followUpCard('ask-editor-b', true);
  await act(async () => root.render(first));
  await openFollowUpEditor();
  await pickFirstFollowUpOption();
  await type('message.askUserCard.input.1', 'ship it tomorrow');
  await remount(second);
  await openFollowUpEditor();
  expect(followUpInput().value).toBe('');
  expect(followUpOptionStyle(0)).not.toContain(lightColors.cta);
  expect(followUpSubmitDisabled()).toBe(true);
  await remount(first);
  await openFollowUpEditor();
  expect(followUpInput().value).toBe('ship it tomorrow');
});

it('clears the follow-up editor draft after an accepted follow-up', async () => {
  const card = followUpCard('ask-editor-sent', true);
  await act(async () => root.render(card));
  await openFollowUpEditor();
  await pickFirstFollowUpOption();
  await type('message.askUserCard.input.1', 'ship it tomorrow');
  await click('message.askUserCard.followUpSubmit');
  await remount(card);
  await openFollowUpEditor();
  expect(followUpInput().value).toBe('');
  expect(followUpOptionStyle(0)).not.toContain(lightColors.cta);
});

it('replaces a model-authored "Other" option with the single host custom input', async () => {
  remoteSessionStore.setPendingInteractions('s1', [{ request: {
    kind: 'ask_user_question', requestId, questions: [
      { question: 'Which approach?', options: [{ label: 'Approach A' }, { label: '其他（回复说明）' }] },
    ],
  } }]);
  await act(async () => root.render(<Harness />));
  expect(host.querySelector('[data-testid="interaction.ask.option.1"]')).not.toBeNull();
  expect(host.querySelector('[data-testid="interaction.ask.option.2"]')).toBeNull();
  await click('interaction.ask.showCustomButton');
  await type('interaction.ask.customInput', 'Use approach C first');
  resolveInteraction.mockResolvedValueOnce({ accepted: true });
  await click('interaction.ask.submitButton');
  expect(resolveInteraction.mock.calls[0][1]).toMatchObject({
    kind: 'ask_user_question',
    answers: { 'Which approach?': 'Use approach C first' },
  });
});

it('shows the direct free-text input when every option is an "Other" entry', async () => {
  remoteSessionStore.setPendingInteractions('s1', [{ request: {
    kind: 'ask_user_question', requestId, questions: [
      { question: 'Which approach?', options: [{ label: '其他（回复说明）' }, { label: 'Other (please specify)' }] },
    ],
  } }]);
  await act(async () => root.render(<Harness />));
  expect(host.querySelector('[data-testid="interaction.ask.option.1"]')).toBeNull();
  await type('interaction.ask.textInput', 'Something specific');
  resolveInteraction.mockResolvedValueOnce({ accepted: true });
  await click('interaction.ask.submitButton');
  expect(resolveInteraction.mock.calls[0][1]).toMatchObject({
    kind: 'ask_user_question',
    answers: { 'Which approach?': 'Something specific' },
  });
});

it.each([true, false])('preserves edited plan and feedback through rejected receipt (approve=%s)', async (approve) => {
  remoteSessionStore.setPendingInteractions('s1', [{ request: {
    kind: 'plan_review', requestId, plan: '# Original plan\nRead the file.',
  } }]);
  await act(async () => root.render(<Harness companion />));
  await click('interaction.plan.editTab');
  await type('interaction.plan.editor', '# Revised plan\nRead only.');
  await click('interaction.plan.minimizeButton');
  await click('interaction.plan.expandButton');
  expect(host.querySelector<HTMLInputElement>('[data-testid="interaction.plan.editor"]')?.value).toBe('# Revised plan\nRead only.');
  if (!approve) {
    await click('interaction.plan.feedbackButton');
    expect(host.querySelector<HTMLButtonElement>('[data-testid="interaction.plan.submitFeedbackButton"]')?.disabled).toBe(true);
    await type('interaction.plan.feedbackInput', 'Do not write files');
  }
  const action = approve ? 'interaction.plan.approveButton' : 'interaction.plan.submitFeedbackButton';
  resolveInteraction.mockResolvedValueOnce({ accepted: false });
  evidence.keyboardDismiss.mockClear();
  await click(action);
  if (!approve) expect(evidence.keyboardDismiss).toHaveBeenCalledOnce();
  expect(readPlanReviewDraft(requestId)?.planText).toBe('# Revised plan\nRead only.');
  resolveInteraction.mockResolvedValueOnce({ accepted: true });
  await click(action);
  expect(resolveInteraction.mock.calls[1]).toEqual(resolveInteraction.mock.calls[0]);
  expect(resolveInteraction.mock.calls[1][1]).toMatchObject({ kind: 'plan_review', behavior: approve ? 'allow' : 'deny' });
  if (approve) expect(resolveInteraction.mock.calls[1][1]).toMatchObject({ editedPlan: '# Revised plan\nRead only.' });
  else expect(resolveInteraction.mock.calls[1][1]).toMatchObject({ reason: 'Do not write files' });
  expect(readPlanReviewDraft(requestId)).toBeNull();
});

it.each([false, true])('restores the last answer after a rejected receipt and clears it after retry (companion=%s)', async (companion) => {
  let reply!: (receipt: { accepted: boolean }) => void;
  resolveInteraction.mockImplementationOnce(() => new Promise((resolve) => { reply = resolve; }));
  remoteSessionStore.setPendingInteractions('s1', [{ request: {
    kind: 'ask_user_question', requestId, questions: [{ question: 'Your answer?' }],
  } }]);
  await act(async () => root.render(<Harness companion={companion} />));
  const input = () => host.querySelector<HTMLInputElement>('[data-testid="interaction.ask.textInput"]');
  const submit = () => host.querySelector<HTMLButtonElement>('[data-testid="interaction.ask.submitButton"]')!;
  await act(async () => {
    input()!.value = 'Keep the connection';
    input()!.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => submit().click());
  expect(input()).toBeNull();
  expect(readAskUserDraft(requestId)?.customInput).toBe('Keep the connection');
  await act(async () => reply({ accepted: false }));
  expect(input()?.value).toBe('Keep the connection');
  expect(onError).toHaveBeenLastCalledWith(expect.any(String));
  resolveInteraction.mockResolvedValueOnce({ accepted: true });
  await act(async () => submit().click());
  expect(resolveInteraction).toHaveBeenCalledTimes(2);
  expect(resolveInteraction.mock.calls[1]).toEqual(resolveInteraction.mock.calls[0]);
  expect(resolveInteraction.mock.calls[1][1]).toMatchObject({ answers: { 'Your answer?': 'Keep the connection' } });
  expect(input()).toBeNull();
  expect(readAskUserDraft(requestId)).toBeNull();
});

it('keeps a typed custom answer when the pending request is refetched or the card remounts', async () => {
  const pending = () => [{ request: {
    kind: 'ask_user_question', requestId,
    questions: [{ question: 'Spine license?', options: [{ label: 'Yes' }, { label: 'No' }] }],
  } }];
  remoteSessionStore.setPendingInteractions('s1', pending());
  await act(async () => root.render(<Harness />));
  const input = () => host.querySelector<HTMLInputElement>('[data-testid="interaction.ask.customInput"]');
  await click('interaction.ask.showCustomButton');
  await act(async () => {
    input()!.value = 'No, figure it out';
    input()!.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => remoteSessionStore.setPendingInteractions('s1', pending()));
  expect(input()?.value).toBe('No, figure it out');
  await act(async () => root.render(null));
  await act(async () => root.render(<Harness />));
  expect(input()?.value).toBe('No, figure it out');
});

it('requires confirmation of a draft after jumping to another question and remounting', async () => {
  remoteSessionStore.setPendingInteractions('s1', [{ request: { kind: 'ask_user_question', requestId, questions: [
    { id: 'first', question: 'First note?' },
    { id: 'second', question: 'Second note?' },
  ] } }]);
  resolveInteraction.mockResolvedValue({ accepted: true });
  await act(async () => root.render(<Harness />));
  await type('interaction.ask.textInput', 'Still drafting');
  await click('interaction.ask.step.1');
  await act(async () => root.render(null));
  await act(async () => root.render(<Harness />));
  expect(host.textContent).toContain('Second note?');
  await type('interaction.ask.textInput', 'Ready');
  await click('interaction.ask.submitButton');

  expect(resolveInteraction).not.toHaveBeenCalled();
  expect(host.textContent).toContain('First note?');
  expect(host.querySelector<HTMLInputElement>('[data-testid="interaction.ask.textInput"]')?.value).toBe('Still drafting');
  await type('interaction.ask.textInput', 'Final note');
  await click('interaction.ask.submitButton');
  expect(resolveInteraction).toHaveBeenCalledExactlyOnceWith(requestId, {
    kind: 'ask_user_question', answers: { first: 'Final note', second: 'Ready' },
  });
});

it('returns two same-title answers by stable question id', async () => {
  remoteSessionStore.setPendingInteractions('s1', [{ request: { kind: 'ask_user_question', requestId, questions: [
    { id: 'first', question: 'Choose?', options: [{ label: 'A' }, { label: 'B' }] },
    { id: 'second', question: 'Choose?', options: [{ label: 'A' }, { label: 'B' }] },
  ] } }]);
  resolveInteraction.mockResolvedValueOnce({ accepted: true });
  await act(async () => root.render(<Harness />));
  await click('interaction.ask.option.1');
  await click('interaction.ask.submitButton');
  await click('interaction.ask.option.2');
  await click('interaction.ask.submitButton');
  expect(resolveInteraction).toHaveBeenCalledExactlyOnceWith(requestId, { kind: 'ask_user_question', answers: { first: 'A', second: 'B' } });
});

it('starts over when the same request replaces its questions', async () => {
  const first = { question: 'First?', options: [{ label: 'Yes' }, { label: 'No' }] };
  const second = { question: 'Second?', options: [{ label: 'A' }, { label: 'B' }] };
  remoteSessionStore.setPendingInteractions('s1', [{ request: { kind: 'ask_user_question', requestId, questions: [first, second] } }]);
  await act(async () => root.render(<Harness />));
  const question = () => (host.textContent!.includes('Second?') ? 'Second?' : host.textContent!.includes('First?') ? 'First?' : null);
  const input = () => host.querySelector<HTMLInputElement>('[data-testid="interaction.ask.customInput"]');
  await click('interaction.ask.option.1');
  await click('interaction.ask.submitButton');
  expect(question()).toBe('Second?');
  await click('interaction.ask.showCustomButton');
  await act(async () => {
    input()!.value = 'Old payload answer';
    input()!.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => remoteSessionStore.setPendingInteractions('s1', [{ request: {
    kind: 'ask_user_question', requestId, questions: [first],
  } }]));
  expect(question()).toBe('First?');
  expect(input()).toBeNull();
  resolveInteraction.mockResolvedValueOnce({ accepted: true });
  await click('interaction.ask.option.2');
  await click('interaction.ask.submitButton');
  expect(resolveInteraction).toHaveBeenCalledTimes(1);
  expect(resolveInteraction.mock.calls[0][1]).toMatchObject({ answers: { 'First?': 'No' } });
});


it('keeps plugin update decisions outside the scrollable permission details', async () => {
  const request = { kind: 'permission', requestId, toolName: 'cindy.plugin.install',
    description: 'Update Art Plus\n' + 'Permission detail\n'.repeat(80) + 'Final permission',
    input: { operation: 'update', ghost_id: 'art-plus' },
  };
  await act(async () => root.render(<InteractionPanel deviceId="d1" sessionId="s1"
    pinPermissionActions interactions={[{ request }]} onError={onError} />));
  await click('interaction.permission.allowOnceButton');
  expect(resolveInteraction).not.toHaveBeenCalled();
  const details = host.querySelector('[data-testid="interaction.permission.scroll"]');
  expect(details?.textContent).toContain('Final permission');
  for (const action of ['deny', 'allowOnce']) {
    const button = host.querySelector(`[data-testid="interaction.permission.${action}Button"]`);
    expect(button).not.toBeNull();
    expect(details!.contains(button)).toBe(false);
  }
});

describe('plugin first-install task card and its source', () => {
  const source = { kind: 'git', repository: 'github.com/acme/market', sourceId: 'SourceA_0123456789abcd' };
  const card = (input: Record<string, unknown>) => ({ kind: 'permission', requestId, toolName: 'cindy.plugin.install',
    description: 'Install Runner\nPermission detail', input: { ghost_id: 'runner', version: '1', ...input } });
  const render = async (input: Record<string, unknown>) => act(async () => root.render(<InteractionPanel deviceId="d1" sessionId="s1"
    pinPermissionActions interactions={[{ request: card(input) }]} onError={onError} />));
  it.each([
    ['an older Host card without an origin', { operation: 'install' }],
    ['a custom-market card without a source', { operation: 'install', origin: 'custom-market' }],
    ['a custom-market card with a malformed source', { operation: 'install', origin: 'custom-market', source: { kind: 'git', repository: 'https://u:p@github.com/a/b', sourceId: 'x' } }],
  ])('keeps only Reject for %s and says to confirm on the computer', async (_name, input) => {
    await render(input);
    expect(host.querySelector('[data-testid="interaction.permission.installSourceUnverified"]')).not.toBeNull();
    await click('interaction.permission.allowOnceButton');
    expect(resolveInteraction).not.toHaveBeenCalled();
    resolveInteraction.mockResolvedValueOnce({ accepted: true });
    await click('interaction.permission.denyButton');
    expect(resolveInteraction).toHaveBeenLastCalledWith(requestId, expect.objectContaining({ behavior: 'deny' }));
  });
  it.each([false, true])('labels the install details button by what a tap does (companion=%s)', async (companion) => {
    remoteSessionStore.setPendingInteractions('s1', [{ request: card({ operation: 'install', origin: 'market' }) }]);
    await act(async () => root.render(<Harness companion={companion} />));
    const button = () => host.querySelector('[data-testid="interaction.permission.installDetailsButton"]')!;
    expect(button().textContent).toBe('interaction.companion.details');
    await click('interaction.permission.installDetailsButton');
    expect(button().textContent).toBe('interaction.panel.collapse');
    await click('interaction.permission.installDetailsButton');
    expect(button().textContent).toBe('interaction.companion.details');
  });
  it.each([false, true])('never shows the raw source fields in the expanded details (companion=%s)', async (companion) => {
    for (const shown of [source, { kind: 'git', repository: 'https://ghp_secret@github.com/acme/market', sourceId: 'x' }]) {
      remoteSessionStore.setPendingInteractions('s1', [{ request: card({ operation: 'install', origin: 'custom-market', source: shown }) }]);
      await act(async () => root.render(<Harness companion={companion} />));
      await click('interaction.permission.installDetailsButton');
      const details = host.querySelector<HTMLButtonElement>('[data-testid="interaction.permission.detailsButton"]');
      if (details) await act(async () => details.click());
      expect(host.textContent).toContain('runner');
      for (const raw of ['SourceA_0123456789abcd', 'ghp_secret', 'sourceId', '"source"']) expect(host.textContent).not.toContain(raw);
      await act(async () => root.render(<></>));
    }
  });
  it('keeps only Reject for a custom-market update card without a source', async () => {
    await render({ operation: 'update', origin: 'custom-market' });
    await click('interaction.permission.allowOnceButton');
    expect(host.querySelector('[data-testid="interaction.permission.installSourceUnverified"]')).not.toBeNull();
    await click('interaction.permission.allowOnceButton');
    expect(resolveInteraction).not.toHaveBeenCalled();
    resolveInteraction.mockResolvedValueOnce({ accepted: true });
    await click('interaction.permission.denyButton');
    expect(resolveInteraction).toHaveBeenLastCalledWith(requestId, expect.objectContaining({ behavior: 'deny' }));
  });
  it('says on a custom-market update card when the source differs from the installed version', async () => {
    await render({ operation: 'update', origin: 'custom-market', source, originSourceChanged: true });
    expect(host.querySelector('[data-testid="interaction.permission.installOriginSourceChanged"]')?.textContent)
      .toBe('plugins.notice.consentSource.originSourceChanged');
    await render({ operation: 'update', origin: 'custom-market', source, originSourceChanged: 'yes' });
    expect(host.querySelector('[data-testid="interaction.permission.installOriginSourceChanged"]')).toBeNull();
  });
  const hostSourceSwitchCardInput = JSON.parse('{"ghost_id":"weather-chip","version":"2.0.0","operation":"install","origin":"custom-market","source":{"kind":"git","repository":"github.com/acme/plugins","ref":"main","sourceId":"AbCdEfGhIjKlMnOpQrStUv"},"originSourceChanged":true}');
  it.each([false, true])('shows the source change of a Host-built source-switch card without opening details (companion=%s)', async (companion) => {
    remoteSessionStore.setPendingInteractions('s1', [{ request: { kind: 'permission', requestId, toolName: 'cindy.plugin.install',
      description: 'Update Weather 2.0.0\nPermission detail', input: hostSourceSwitchCardInput } }]);
    await act(async () => root.render(<Harness companion={companion} />));
    expect(host.querySelector('[data-testid="interaction.permission.installOriginSourceChanged"]')?.textContent)
      .toBe('plugins.notice.consentSource.originSourceChanged');
    expect(host.querySelector('[data-testid="interaction.permission.installRepository"]')?.textContent)
      .toBe('plugins.notice.consentSource.repositoryRef');
    expect(host.textContent).not.toContain('AbCdEfGhIjKlMnOpQrStUv');
    expect(host.querySelector('[data-testid="interaction.permission.installSourceUnverified"]')).toBeNull();
    resolveInteraction.mockResolvedValueOnce({ accepted: true });
    await click('interaction.permission.allowOnceButton');
    expect(resolveInteraction).toHaveBeenLastCalledWith(requestId, expect.objectContaining({ behavior: 'allow' }));
  });
  it('picks the source switch sentence on the card the way the computer does', async () => {
    await render({ operation: 'install', origin: 'market', originSourceChanged: true });
    expect(host.querySelector('[data-testid="interaction.permission.installOriginSourceChanged"]')?.textContent)
      .toBe('plugins.notice.consentSource.marketSourceChanged');
    expect(host.querySelector('[data-testid="interaction.permission.installSourceUnverified"]')).toBeNull();
    resolveInteraction.mockResolvedValueOnce({ accepted: true });
    await click('interaction.permission.allowOnceButton');
    expect(resolveInteraction).toHaveBeenLastCalledWith(requestId, expect.objectContaining({ behavior: 'allow' }));
    await render({ operation: 'install', origin: 'custom-market', originSourceChanged: true });
    expect(host.querySelector('[data-testid="interaction.permission.installOriginSourceChanged"]')?.textContent)
      .toBe('plugins.notice.consentSource.sourceChangedIsolated');
    expect(host.querySelector('[data-testid="interaction.permission.installSourceUnverified"]')).not.toBeNull();
    await render({ operation: 'install', origin: 'custom-market', originSourceChanged: true, source: { kind: 'local', sourceId: 'SourceB_0123456789abcd' } });
    expect(host.querySelector('[data-testid="interaction.permission.installOriginSourceChanged"]')?.textContent)
      .toBe('plugins.notice.consentSource.sourceChangedIsolated');
    expect(host.querySelector('[data-testid="interaction.permission.installSourceUnverified"]')).toBeNull();
  });
  it('shows the repository of a custom-market card and allows it', async () => {
    await render({ operation: 'install', origin: 'custom-market', source });
    expect(host.querySelector('[data-testid="interaction.permission.installRepository"]')?.textContent)
      .toBe('plugins.notice.consentSource.repository');
    expect(host.querySelector('[data-testid="interaction.permission.installSourceUnverified"]')).toBeNull();
    resolveInteraction.mockResolvedValueOnce({ accepted: true });
    await click('interaction.permission.allowOnceButton');
    expect(resolveInteraction).toHaveBeenLastCalledWith(requestId, expect.objectContaining({ behavior: 'allow' }));
  });
  it.each([
    ['an official market card', { operation: 'install', origin: 'market' }],
    ['an older Host update card', { operation: 'update' }],
  ])('still allows %s', async (_name, input) => {
    await render(input);
    expect(host.querySelector('[data-testid="interaction.permission.installSourceUnverified"]')).toBeNull();
    resolveInteraction.mockResolvedValueOnce({ accepted: true });
    await click('interaction.permission.allowOnceButton');
    if (input.operation === 'update') await click('interaction.permission.allowOnceButton');
    expect(resolveInteraction).toHaveBeenLastCalledWith(requestId, expect.objectContaining({ behavior: 'allow' }));
  });
});

it.each([false, true])('shows quota guidance while retaining confirmation (companion=%s)', async companion => {
  remoteSessionStore.setPendingInteractions('s1', [{ request: {
    kind: 'permission', requestId: 'quota', toolName: 'Write', input: { path: '/tmp/card.txt' },
    metadata: { autoReviewUnavailable: true, autoReviewUnavailableReason: 'quota_exhausted' },
  } }]);
  await act(async () => root.render(<Harness companion={companion} />));
  expect(host.textContent).toContain('session.remoteError.AUTO_REVIEW_UNAVAILABLE_QUOTA');
  expect(host.textContent).not.toContain('interaction.permission.autoReviewUnavailable');
  expect(resolveInteraction).not.toHaveBeenCalled();
  expect(host.querySelector('[data-testid="interaction.permission.allowOnceButton"]')).not.toBeNull();
});

it.each(['allowOnce', 'deny'])('companion permission preserves complete evidence and %s receipt', async (action) => {
  const content = 'unique-complete-payload-' + 'x'.repeat(800);
  remoteSessionStore.setPendingInteractions('s1', [{ request: {
    kind: 'permission', requestId: 'permission-1', toolName: 'Write',
    input: { file_path: '/tmp/card-ui-qa.txt', content },
  } }]);
  await act(async () => root.render(<Harness companion />));
  expect(host.textContent).toContain('/tmp/card-ui-qa.txt');
  expect(host.textContent).not.toContain(content);
  await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="interaction.permission.detailsButton"]')!.click());
  expect(host.textContent).toContain(content);
  resolveInteraction.mockResolvedValueOnce({ accepted: false });
  await act(async () => host.querySelector<HTMLButtonElement>(`[data-testid="interaction.permission.${action}Button"]`)!.click());
  expect(resolveInteraction).toHaveBeenLastCalledWith('permission-1', expect.objectContaining({ behavior: action === 'deny' ? 'deny' : 'allow' }));
  expect(host.querySelector('[data-testid="interaction.permission.card"]')).not.toBeNull();
  expect(onError).toHaveBeenCalled();
  resolveInteraction.mockResolvedValueOnce({ accepted: true });
  await act(async () => host.querySelector<HTMLButtonElement>(`[data-testid="interaction.permission.${action}Button"]`)!.click());
  expect(host.querySelector('[data-testid="interaction.permission.card"]')).toBeNull();
});

it.each([false, true])('lists every changed file before the whole change on the phone (companion=%s)', async (companion) => {
  remoteSessionStore.setPendingInteractions('s1', [{ request: {
    kind: 'permission', requestId: 'permission-files', toolName: 'file_change',
    input: { changes: [
      { path: 'README.md', kind: { type: 'update' }, diff: '+x'.repeat(600) },
      { path: 'backup.sql', kind: { type: 'delete' }, diff: '-unique-tail' },
    ] },
  } }]);
  await act(async () => root.render(<Harness companion={companion} />));
  const text = host.textContent!;
  expect(text.indexOf('backup.sql')).toBeGreaterThan(-1);
  expect(text.indexOf('backup.sql')).toBeLessThan(text.indexOf('+x+x'));
  expect(text).toContain('-unique-tail');
});

it('companion permission keeps every field of a change request keyed by path', async () => {
  remoteSessionStore.setPendingInteractions('s1', [{ request: {
    kind: 'permission', requestId: 'permission-map', toolName: 'file_change',
    input: { grantRoot: '/unique-root', changes: { 'backup.sql': { kind: 'delete', diff: '-unique-tail' } } },
  } }]);
  await act(async () => root.render(<Harness companion />));
  for (const shown of [`${i18n.t('interaction.presentation.permission.fileDelete')} backup.sql`, '-unique-tail', '/unique-root']) {
    expect(host.textContent).toContain(shown);
  }
});

it.each([false, true])('lists every changed file and shows the patch text once (companion=%s)', async (companion) => {
  remoteSessionStore.setPendingInteractions('s1', [{ request: {
    kind: 'permission', requestId: 'permission-patch', toolName: 'apply_patch',
    input: { grantRoot: '/unique-root', patch: '*** unique-patch', changes: [
      { path: 'README.md', kind: { type: 'update' }, diff: '+x'.repeat(600) },
      { path: 'backup.sql', kind: { type: 'delete' } },
    ] },
  } }]);
  await act(async () => root.render(<Harness companion={companion} />));
  const text = host.textContent!;
  expect(text.indexOf('backup.sql')).toBeGreaterThan(-1);
  expect(text.indexOf('backup.sql')).toBeLessThan(text.indexOf('+x+x'));
  expect(text.split('unique-patch')).toHaveLength(2);
  expect(text.split('/unique-root')).toHaveLength(2);
});

it('companion permission shows the whole input when no single field leads, never the 500-character preview', async () => {
  const tail = 'unique-tail-' + 'y'.repeat(40);
  remoteSessionStore.setPendingInteractions('s1', [{ request: {
    kind: 'permission', requestId: 'permission-mcp', toolName: 'mcp__notes__append',
    input: { body: 'z'.repeat(600), target: tail },
  } }]);
  await act(async () => root.render(<Harness companion />));
  expect(host.textContent).toContain(tail);
});

it.each([
  ['bash', { command: 'npm test', name: 'browser' }, 'titleCommand', 'npm test'],
  ['write', { path: '/repo/a.ts', content: 'x', name: 'browser' }, 'titleFileWrite', '/repo/a.ts'],
  ['mcp__cindy_browser__call_tool', { name: 'browser', args: { action: 'status' } }, 'titleBrowser', 'status'],
])('shows the %s permission by tool type', async (toolName, input, title, shown) => {
  remoteSessionStore.setPendingInteractions('s1', [{ request: { kind: 'permission', requestId: 'permission-kind', toolName, input } }]);
  await act(async () => root.render(<Harness />));
  expect(host.textContent).toContain(i18n.t(`interaction.presentation.permission.${title}`));
  expect(host.querySelector('[data-testid="interaction.permission.decisionSummary"]')!.textContent).toContain(shown);
});

it.each([false, true])('serializes the permission input once per request while the card re-renders (companion: %s)', async (companion) => {
  const input = { file_path: 'a.ts', content: 'x'.repeat(200_000) + 'first-tail' };
  const replaced = { file_path: 'a.ts', content: 'y'.repeat(200_000) + 'second-tail' };
  remoteSessionStore.setPendingInteractions('s1', [{ request: {
    kind: 'permission', requestId: 'perm-evidence-once', toolName: 'Write', input,
  } }]);
  const stringify = vi.spyOn(JSON, 'stringify');
  const serializations = (value: unknown) => stringify.mock.calls.filter(([argument]) => argument === value).length;
  try {
    await act(async () => root.render(<Harness companion={companion} />));
    for (let render = 0; render < 3; render += 1) await act(async () => root.render(<Harness companion={companion} />));
    expect(serializations(input), 'JSON.stringify calls on the permission input').toBe(1);
    await act(async () => remoteSessionStore.setPendingInteractions('s1', [{ request: {
      kind: 'permission', requestId: 'perm-evidence-once', toolName: 'Write', input: replaced,
    } }]));
    expect(serializations(replaced), 'JSON.stringify calls on the replaced input').toBe(1);
    if (companion) {
      await click('interaction.permission.detailsButton');
      expect(host.textContent?.includes('second-tail'), 'details show the replaced input').toBe(true);
    }
  } finally {
    stringify.mockRestore();
  }
});

it('stacks teammate card buttons one per row once any label would wrap at equal width', async () => {
  textLayouts.clear();
  remoteSessionStore.setPendingInteractions('s1', [{ request: {
    kind: 'permission', requestId: 'p-wrap', toolName: 'Read', input: { path: '/tmp/qa.txt' },
    suggestions: [{ destination: 'session', rules: [{ toolName: 'Read' }] }],
  } }]);
  await act(async () => root.render(<Harness companion />));
  const stacked = () => host.querySelector('[data-testid="interaction.actions.stacked"]');
  await act(async () => textLayouts.get('interaction.permission.deny')!({ nativeEvent: { lines: [{}] } }));
  expect(stacked()).toBeNull();
  await act(async () => textLayouts.get('interaction.permission.alwaysAllow')!({ nativeEvent: { lines: [{}, {}] } }));
  expect(stacked()).not.toBeNull();
  textLayouts.clear();
  await act(async () => root.render(<Harness />));
  expect(textLayouts.size).toBe(0);
});

it('preserves session-only persistent permission and the high-risk confirmation step', async () => {
  const sessionRule = { destination: 'session', rules: [{ toolName: 'Read' }] };
  remoteSessionStore.setPendingInteractions('s1', [{ request: {
    kind: 'permission', requestId: 'p-safe', toolName: 'Read', input: { path: '/tmp/qa.txt' },
    suggestions: [sessionRule, { destination: 'project', rules: [{ toolName: 'Read' }] }],
  } }]);
  await act(async () => root.render(<Harness companion />));
  resolveInteraction.mockResolvedValue({ accepted: true });
  await click('interaction.permission.alwaysAllowButton');
  expect(resolveInteraction).toHaveBeenLastCalledWith('p-safe', expect.objectContaining({ permissionUpdates: [sessionRule] }));
  await act(async () => remoteSessionStore.setPendingInteractions('s1', [{ request: {
    kind: 'permission', requestId: 'p-risk', toolName: 'Bash', input: { command: 'git reset --hard HEAD && rm -rf node_modules' },
    suggestions: [{ destination: 'session', rules: [{ toolName: 'Bash' }] }],
  } }]));
  expect(host.querySelector('[data-testid="interaction.permission.alwaysAllowButton"]')).toBeNull();
  await click('interaction.permission.allowOnceButton');
  expect(resolveInteraction).toHaveBeenCalledTimes(1);
  await click('interaction.permission.allowOnceButton');
  expect(resolveInteraction).toHaveBeenCalledTimes(2);
  expect(resolveInteraction).toHaveBeenLastCalledWith('p-risk', { kind: 'permission', behavior: 'allow' });
});

it.each(['satisfied', 'failed'])('shows a host-authored plugin terminal state (%s) without stale actions', async (phase) => {
  await act(async () => root.render(<PluginSetupMessageContent request={{ kind: 'plugin_setup', requestId: 'terminal', terminal: true,
    ghost: { id: 'test', name: 'Test' }, steps: [{ id: 'a', title: 'Connect', phase, errorCode: phase === 'failed' ? 'SAVE_FAILED' : undefined }],
  }} busy={false} />));
  expect(host.textContent).not.toContain('interaction.pluginSetup.desktopActionHint');
  expect(host.querySelector('[data-testid="interaction.pluginSetup.cancelButton"]')).toBeNull();
  if (phase === 'failed') expect(host.textContent).toContain('interaction.pluginSetup.error.SAVE_FAILED');
  else expect(host.textContent).toContain('interaction.pluginSetup.phase.satisfied');
});

it('persistent setup shows actual steps and errors, retires desktop instructions at terminal', async () => {
  const request = { kind: 'plugin_setup', requestId: 'setup-1', revision: 1,
    ghost: { id: 'test-plugin', name: 'Test Plugin' }, steps: [{
      id: 'connect', title: 'Connect service', description: 'Complete the connection on your computer', phase: 'failed', errorCode: 'SAVE_FAILED',
      action: { id: 'connect-action', kind: 'oauth_connect' },
    }] };
  await act(async () => root.render(<PluginSetupMessageContent request={request} busy={false} onCancel={() => {}} />));
  expect(host.textContent).toContain('Test Plugin');
  expect(host.textContent).toContain('Connect service');
  expect(host.textContent).toContain('interaction.pluginSetup.error.SAVE_FAILED');
  expect(host.textContent).toContain('interaction.pluginSetup.desktopActionHint');
  expect(host.querySelector('[data-testid="interaction.pluginSetup.cancelButton"]')).not.toBeNull();
  await act(async () => root.render(<PluginSetupMessageContent request={{ ...request, terminal: true,
    steps: [{ ...request.steps[0], phase: 'cancelled' }] }} busy={false} />));
  expect(host.textContent).toContain('interaction.pluginSetup.phase.cancelled');
  expect(host.textContent).not.toContain('interaction.pluginSetup.desktopActionHint');
  expect(host.textContent).not.toContain('interaction.pluginSetup.completeOnDesktop');
  expect(host.textContent).not.toContain('Complete the connection on your computer');
  expect(host.querySelector('[data-testid="interaction.pluginSetup.cancelButton"]')).toBeNull();
});


it('opens only the target computer desktop without resolving or authorizing the plugin', async () => {
  const request = { kind: 'plugin_setup', requestId: 'setup-remote', revision: 1,
    ghost: { id: 'google-gmail', name: 'Gmail' }, remoteOauth: true, remoteSecret: true,
    steps: [{ id: 'account', title: 'Connect Gmail', phase: 'pending', action: { id: 'connect', kind: 'oauth_connect' } }] };
  remoteSessionStore.setPendingInteractions('s1', [{ request }]);
  await act(async () => root.render(<Harness />));
  await click('interaction.pluginSetup.remoteDesktop');
  await click('interaction.pluginSetup.remoteDesktop');
  expect(push).toHaveBeenCalledTimes(1);
  expect(push).toHaveBeenLastCalledWith({ pathname: '/devices/desktop/[deviceId]', params: { deviceId: 'd1', deviceName: 'Unnamed computer' } });
  expect(resolveInteraction).not.toHaveBeenCalled(); expect(invoke).not.toHaveBeenCalled();
  expect(host.querySelector('input')).toBeNull();
  forwardNavigationLock.reset();
  await act(async () => root.render(<AuthorizationMessageCard message={{ authorization: request } as unknown as NormalizedRemoteMessage} />));
  await click('interaction.pluginSetup.remoteDesktop');
  await click('interaction.pluginSetup.remoteDesktop');
  expect(push).toHaveBeenCalledTimes(2);
  for (const deviceId of [undefined, sharedTaskHostPeer('test', 'd1')]) {
    await act(async () => root.render(<PluginSetupMessageContent request={request} deviceId={deviceId} busy={false} />));
    expect(host.querySelector('[data-testid="interaction.pluginSetup.remoteDesktop"]')).toBeNull();
  }
  await act(async () => root.render(<PluginSetupMessageContent request={{ ...request, terminal: true }} deviceId="d1" busy={false} />));
  expect(host.querySelector('[data-testid="interaction.pluginSetup.remoteDesktop"]')).toBeNull();
});

it('uses the session device when a message route omits it, including a late store update', async () => {
  delete routeParams.deviceId;
  const authorization = { kind: 'plugin_setup', requestId: 'setup-fallback', revision: 1,
    ghost: { id: 'google-gmail', name: 'Gmail' },
    steps: [{ id: 'account', title: 'Connect Gmail', phase: 'pending' }] };
  await act(async () => root.render(<AuthorizationMessageCard message={{ authorization } as unknown as NormalizedRemoteMessage} />));
  expect(host.querySelector('[data-testid="interaction.pluginSetup.remoteDesktop"]')).toBeNull();
  await act(async () => remoteSessionStore.setDeviceIdentity([{ deviceId: 'stored-device', name: 'Work computer' }]));
  await act(async () => remoteSessionStore.setDeviceSessions('stored-device', 'Work computer', [
    { id: 's1' } as Parameters<typeof remoteSessionStore.setDeviceSessions>[2][number],
  ]));
  await click('interaction.pluginSetup.remoteDesktop');
  expect(push).toHaveBeenLastCalledWith({ pathname: '/devices/desktop/[deviceId]',
    params: { deviceId: 'stored-device', deviceName: 'Work computer' } });
  expect(invoke).not.toHaveBeenCalled();
  invoke.mockResolvedValueOnce({ accepted: true });
  await click('interaction.pluginSetup.cancelButton');
  expect(invoke.mock.calls[0][0]).toBe('stored-device');
  routeParams.deviceId = 'explicit-device';
  forwardNavigationLock.reset();
  await act(async () => root.render(<AuthorizationMessageCard message={{ authorization } as unknown as NormalizedRemoteMessage} />));
  await click('interaction.pluginSetup.remoteDesktop');
  expect(push.mock.calls.at(-1)?.[0].params.deviceId).toBe('explicit-device');
});

it('persistent setup cancellation waits for a host terminal update and allows retry after failure', async () => {
  let receipt!: (value: { accepted: boolean }) => void;
  const authorization = { kind: 'plugin_setup', requestId: 'setup-1', revision: 1,
    ghost: { id: 'test-plugin', name: 'Test Plugin' },
    steps: [{ id: 'connect', title: 'Connect service', phase: 'pending' }] };
  const message = { authorization } as unknown as NormalizedRemoteMessage;
  invoke.mockImplementationOnce(() => new Promise(resolve => { receipt = resolve; }));
  await act(async () => root.render(<AuthorizationMessageCard message={message} />));
  const cancel = () => host.querySelector<HTMLButtonElement>('[data-testid="interaction.pluginSetup.cancelButton"]');
  await act(async () => { cancel()!.click(); cancel()!.click(); });
  expect(invoke).toHaveBeenCalledTimes(1);
  await act(async () => receipt({ accepted: false }));
  expect(host.textContent).toContain('devices.companions.actionFailed');
  expect(cancel()?.disabled).toBe(false);
  invoke.mockResolvedValueOnce({ accepted: true });
  await act(async () => cancel()!.click());
  expect(cancel()).not.toBeNull();
  expect(host.textContent).not.toContain('interaction.pluginSetup.phase.cancelled');
  await act(async () => root.render(<AuthorizationMessageCard message={{ authorization: {
    ...authorization, terminal: true, steps: [{ ...authorization.steps[0], phase: 'cancelled' }],
  } } as unknown as NormalizedRemoteMessage} />));
  expect(cancel()).toBeNull();
  expect(host.textContent).toContain('interaction.pluginSetup.phase.cancelled');
});

it('keeps MCP form validation local and preserves an exact Other enum', async () => {
  remoteSessionStore.setPendingInteractions('s1', [{ request: { kind: 'ask_user_question', requestId, questions: [
    { id: 'name', question: 'Name', answerConstraints: { required: true, minLength: 3, maxLength: 5 } },
    { id: 'kind', question: 'Kind', options: [{ label: 'Personal' }, { label: 'Other' }],
      answerConstraints: { required: true, choices: ['Personal', 'Other'] } },
  ] } }]);
  await act(async () => root.render(<Harness />));
  await click('interaction.ask.skipButton');
  expect(host.textContent).toContain('interaction.panel.validation.required');
  await type('interaction.ask.textInput', 'ab');
  await click('interaction.ask.submitButton');
  expect(host.textContent).toContain('interaction.panel.validation.tooShort');
  expect(host.querySelector<HTMLInputElement>('[data-testid="interaction.ask.textInput"]')!.value).toBe('ab');
  await type('interaction.ask.textInput', 'abcdef');
  await click('interaction.ask.submitButton');
  expect(host.textContent).toContain('interaction.panel.validation.tooLong');
  expect(resolveInteraction).not.toHaveBeenCalled();
  await type('interaction.ask.textInput', 'Orbit');
  await click('interaction.ask.submitButton');
  expect(host.textContent).toContain('Other');
  expect(host.querySelector('[data-testid="interaction.ask.showCustomButton"]')).toBeNull();
  await click('interaction.ask.skipButton');
  expect(resolveInteraction).not.toHaveBeenCalled();
  await click('interaction.ask.option.2');
  await click('interaction.ask.submitButton');
  expect(resolveInteraction).toHaveBeenCalledWith(requestId,
    { kind: 'ask_user_question', answers: { name: 'Orbit', kind: 'Other' } });
});

it('cancels an MCP form explicitly without submitting a partial draft', async () => {
  remoteSessionStore.setPendingInteractions('s1', [{ request: { kind: 'ask_user_question', requestId, questions: [
    { id: 'name', question: 'Name', answerConstraints: { required: true } },
  ] } }]);
  await act(async () => root.render(<Harness />));
  await type('interaction.ask.textInput', 'unfinished');
  await click('interaction.ask.cancelButton');
  expect(resolveInteraction).toHaveBeenCalledWith(requestId, { kind: 'ask_user_question', answers: {} });
});

it.each([
  { edited: false, companion: false },
  { edited: true, companion: false },
  { edited: true, companion: true },
])('handles model withdrawal with edited=$edited companion=$companion', async ({ edited, companion }) => {
  remoteSessionStore.setPendingInteractions('s1', [{ persistId: 'original-row', request: {
    kind: 'ask_user_question', requestId, delivery: 'async', questions: [{ question: 'Original?', header: 'Device' }],
  } }]);
  await act(async () => root.render(<Harness companion={companion} />));
  if (edited) await type('interaction.ask.textInput', 'Finished');
  const input = host.querySelector('[data-testid="interaction.ask.textInput"]');
  await act(async () => remoteSessionStore.applyRemotePush('d1', 'maker:interaction-dismissed', {
    sessionId: 's1', requestId, reason: 'question_withdrawn', withdrawalReason: '已从日志确认',
  }));
  await act(async () => remoteSessionStore.setPendingInteractions('s1', [{ persistId: 'original-row', request: {
    kind: 'ask_user_question', requestId, delivery: 'async', questions: [{ question: 'Original?' }],
  } }]));
  expect(asyncReply.input.enqueue).not.toHaveBeenCalled();
  if (!edited) {
    expect(host.querySelector('[data-testid="interaction.ask.card"]')).toBeNull();
    return;
  }
  expect(host.querySelector('[data-testid="interaction.ask.textInput"]')).toBe(input);
  expect(host.textContent).toContain('interaction.panel.questionWithdrawn');
  expect(host.querySelector('[data-testid="interaction.ask.withdrawn"]')).not.toBeNull();
  expect(readAskUserDraft(requestId)?.customInput).toBe('Finished');
  expect(host.querySelector('[data-testid="interaction.ask.submitButton"]')?.getAttribute('aria-label')).toBe('interaction.panel.sendSupplement');
  expect(remoteSessionStore.getVisiblePendingInteractions('s1')[0].request.withdrawalReason).toBe('已从日志确认');
  resolveInteraction.mockResolvedValue({ accepted: false });
  asyncReply.aroundMessagesByClientId.mockResolvedValue([{ clientId: 'original-row', role: 'ask_user',
    content: { requestId, status: 'cancelled', withdrawalReason: '已从日志确认' } }]);
  asyncReply.getSession.mockResolvedValue({ id: 's1', agentKind: 'codex', model: 'test', effort: 'medium',
    permissionMode: 'ask', workingDir: '/repo' });
  asyncReply.input.steer.mockResolvedValue(false);
  asyncReply.input.enqueue.mockResolvedValue(remoteSessionStore.getInputProjection('s1'));
  await click('interaction.ask.submitButton');
  expect(asyncReply.input.enqueue).toHaveBeenCalledOnce();
  expect(readAskUserDraft(requestId)).toBeNull();
});

it('preserves selected choices and custom text as a withdrawn supplement', async () => {
  remoteSessionStore.setPendingInteractions('s1', [{ persistId: 'original-row', request: {
    kind: 'ask_user_question', requestId, delivery: 'async', questions: [{ question: 'Choose?',
      multiSelect: true, options: [{ label: 'A' }, { label: 'B' }] }],
  } }]);
  await act(async () => root.render(<Harness />));
  await click('interaction.ask.option.1');
  await click('interaction.ask.showCustomButton');
  await type('interaction.ask.customInput', 'More detail');
  await act(async () => remoteSessionStore.applyRemotePush('d1', 'maker:interaction-dismissed', {
    sessionId: 's1', requestId, reason: 'question_withdrawn', withdrawalReason: 'Already handled',
  }));
  expect(host.querySelector('[data-testid="interaction.ask.option.1"]')).toBeNull();
  expect(host.querySelector('[data-testid="interaction.ask.skipButton"]')).toBeNull();
  expect(host.querySelector('[data-testid="interaction.ask.closeButton"]')).not.toBeNull();
  expect(host.querySelector<HTMLTextAreaElement>('[data-testid="interaction.ask.textInput"]')?.value).toBe('A\nMore detail');
  expect(readAskUserDraft(requestId)?.customInput).toBe('A\nMore detail');
  expect(resolveInteraction).not.toHaveBeenCalled();
  expect(asyncReply.input.enqueue).not.toHaveBeenCalled();
});

it('renders pending overview chips, random-access step pills without premature submit, and source image jump', async () => {
  const onJumpToMessage = vi.fn();
  remoteSessionStore.setPendingInteractions('s1', [
    {
      request: {
        kind: 'ask_user_question',
        requestId: 'ask-multi-4',
        delivery: 'async',
        questions: [
          {
            id: 'q1',
            header: 'Cover',
            question: 'Pick cover',
            options: [
              {
                label: 'A',
                preview: 'ASCII A',
              },
              { label: 'B' },
            ],
          },
          { id: 'q2', header: 'Tone', question: 'Pick tone', options: [{ label: 'Warm' }] },
          { id: 'q3', header: 'Size', question: 'Pick size', options: [{ label: 'Large' }] },
          { id: 'q4', header: 'Export', question: 'Pick export', options: [{ label: 'PNG' }] },
        ],
      },
    },
    {
      request: {
        kind: 'ask_user_question',
        requestId: 'ask-second',
        delivery: 'async',
        questions: [{ question: 'Second pending?', options: [{ label: 'Yes' }] }],
      },
    },
  ]);

  function NavHarness() {
    const interactions = useSessionPendingInteractions('s1');
    const [activeId, setActiveId] = useState<string | null>(null);
    return (
      <InteractionPanel
        activeRequestId={activeId}
        deviceId="d1"
        getSourceContextTarget={(item) =>
          item.request.requestId === 'ask-multi-4' ? { clientId: 'msg-source-img', kind: 'image' } : null
        }
        interactions={interactions}
        onActiveRequestIdChange={setActiveId}
        onError={onError}
        onJumpToMessage={onJumpToMessage}
        sessionId="s1"
      />
    );
  }

  resolveInteraction.mockResolvedValue({ accepted: true });
  await act(async () => root.render(<NavHarness />));

  expect(host.querySelector('[data-testid="interaction.queueOverview"]')).not.toBeNull();
  expect(host.querySelector('[data-testid="interaction.queueOverview.closeAll"]')).not.toBeNull();
  await click('interaction.queueOverview.item.1');
  expect(host.textContent).toContain('Second pending?');
  await click('interaction.queueOverview.item.0');
  expect(host.textContent).toContain('Pick cover');
  expect(host.textContent).toContain('ASCII A');

  await click('interaction.ask.sourceJump');
  expect(onJumpToMessage).toHaveBeenCalledWith('msg-source-img');
  expect(resolveInteraction).not.toHaveBeenCalled();

  await click('interaction.ask.step.3');
  expect(host.textContent).toContain('Pick export');
  await click('interaction.ask.option.1');
  await click('interaction.ask.submitButton');
  expect(resolveInteraction).not.toHaveBeenCalled();
  expect(host.textContent).toContain('Pick cover');

  await click('interaction.ask.option.1');
  await click('interaction.ask.submitButton');
  expect(host.textContent).toContain('Pick tone');
  await click('interaction.ask.skipButton');
  expect(host.textContent).toContain('Pick size');
  await click('interaction.ask.option.1');
  await click('interaction.ask.submitButton');
  expect(resolveInteraction).toHaveBeenCalledWith('ask-multi-4', {
    kind: 'ask_user_question',
    answers: { q4: 'PNG', q1: 'A', q2: '', q3: 'Large' },
    skippedKeys: ['q2'],
  });
});

it('supports unstarted async close, close-all overview, and history card follow-up/source jump', async () => {
  remoteSessionStore.setPendingInteractions('s1', [
    {
      request: {
        kind: 'ask_user_question',
        requestId: 'ask-close-1',
        delivery: 'async',
        questions: [{ question: 'First async?', options: [{ label: 'A' }] }],
      },
    },
    {
      request: {
        kind: 'ask_user_question',
        requestId: 'ask-close-2',
        delivery: 'async',
        questions: [{ question: 'Second async?', options: [{ label: 'B' }] }],
      },
    },
  ]);
  resolveInteraction.mockResolvedValue({ accepted: true });
  await act(async () => root.render(<Harness />));

  await click('interaction.ask.closeButton');
  expect(resolveInteraction).toHaveBeenCalledWith('ask-close-1', {
    kind: 'ask_user_question',
    answers: {},
  });

  resolveInteraction.mockClear();
  await act(async () => {
    remoteSessionStore.setPendingInteractions('s1', [
      {
        request: {
          kind: 'ask_user_question',
          requestId: 'ask-close-3',
          delivery: 'async',
          questions: [{ question: 'Third async?', options: [{ label: 'A' }] }],
        },
      },
      {
        request: {
          kind: 'ask_user_question',
          requestId: 'ask-close-4',
          delivery: 'async',
          questions: [{ question: 'Fourth async?', options: [{ label: 'B' }] }],
        },
      },
    ]);
  });
  await click('interaction.queueOverview.closeAll');
  expect(resolveInteraction).toHaveBeenCalledWith('ask-close-3', {
    kind: 'ask_user_question',
    answers: {},
  });
  expect(resolveInteraction).toHaveBeenCalledWith('ask-close-4', {
    kind: 'ask_user_question',
    answers: {},
  });

  const onJumpToMessage = vi.fn();
  const historyQuestions = [{ id: 'q1', question: 'Which photo?' }];
  await act(async () =>
    root.render(
      <AskUserHistoryCard
        classification={classifyAskUserCard({
          status: 'expired',
          questions: historyQuestions,
          answers: {},
        })}
        followUpEntry={{ status: 'sent', clientId: 'msg-fu-1' }}
        onFollowUp={vi.fn(async () => true)}
        onJumpToMessage={onJumpToMessage}
        requestId="ask-hist-1"
        sourceContextTarget={{ clientId: 'msg-img-1', kind: 'image' }}
      />,
    ),
  );
  await click('message.askUserCard.followUpStatusBadge');
  expect(onJumpToMessage).toHaveBeenCalledWith('msg-fu-1');
  await click('message.askUserCard.sourceJump');
  expect(onJumpToMessage).toHaveBeenCalledWith('msg-img-1');
  expect(host.querySelector('[data-testid="message.askUserCard.followUpToggle"]')?.textContent).toBe(
    'interaction.panel.addFollowUp',
  );
});

it('closes withdrawn retained drafts alongside live async questions during Close all', async () => {
  remoteSessionStore.setPendingInteractions('s1', [
    {
      persistId: 'row-withdrawn',
      request: {
        kind: 'ask_user_question',
        requestId: 'ask-withdrawn-1',
        delivery: 'async',
        questions: [{ question: 'Withdrawn first?' }],
      },
    },
    {
      persistId: 'row-live',
      request: {
        kind: 'ask_user_question',
        requestId: 'ask-live-2',
        delivery: 'async',
        questions: [{ question: 'Live second?', options: [{ label: 'Yes' }] }],
      },
    },
  ]);

  await act(async () => root.render(<Harness />));
  await type('interaction.ask.textInput', 'Half typed');
  await act(async () =>
    remoteSessionStore.applyRemotePush('d1', 'maker:interaction-dismissed', {
      sessionId: 's1',
      requestId: 'ask-withdrawn-1',
      reason: 'question_withdrawn',
      withdrawalReason: 'Resolved from logs',
    }),
  );
  expect(remoteSessionStore.getVisiblePendingInteractions('s1')).toHaveLength(2);
  expect(remoteSessionStore.getVisiblePendingInteractions('s1')[0].retainedDraft).toBe(true);

  resolveInteraction.mockImplementation(async (id: string) =>
    id === 'ask-withdrawn-1' ? { accepted: false } : { accepted: true },
  );
  asyncReply.aroundMessagesByClientId.mockResolvedValue([
    {
      clientId: 'row-withdrawn',
      role: 'ask_user',
      content: { requestId: 'ask-withdrawn-1', status: 'cancelled', withdrawalReason: 'Resolved from logs' },
    },
  ]);

  await click('interaction.queueOverview.closeAll');
  expect(onError).toHaveBeenLastCalledWith(null);
  expect(resolveInteraction).toHaveBeenCalledWith('ask-withdrawn-1', {
    kind: 'ask_user_question',
    answers: {},
  });
  expect(resolveInteraction).toHaveBeenCalledWith('ask-live-2', {
    kind: 'ask_user_question',
    answers: {},
  });
  expect(remoteSessionStore.getVisiblePendingInteractions('s1')).toHaveLength(0);
  expect(readAskUserDraft('ask-withdrawn-1')).toBeNull();
});

it('clears stale answers and confirmation on Mobile when clearing multi-select or free-text before switching', async () => {
  remoteSessionStore.setPendingInteractions('s1', [
    {
      request: {
        kind: 'ask_user_question',
        requestId: 'ask-mobile-clear',
        delivery: 'async',
        questions: [
          {
            id: 'q1',
            header: 'Modes',
            question: 'Pick modes',
            multiSelect: true,
            options: [{ label: 'Fast' }, { label: 'Safe' }],
          },
          {
            id: 'q2',
            header: 'Note',
            question: 'Enter note',
          },
        ],
      },
    },
  ]);
  resolveInteraction.mockResolvedValue({ accepted: true });
  await act(async () => root.render(<Harness />));

  await click('interaction.ask.option.1');
  await click('interaction.ask.submitButton');
  expect(host.textContent).toContain('Enter note');

  await click('interaction.ask.step.0');
  await click('interaction.ask.option.1');
  await click('interaction.ask.step.1');
  expect(host.textContent).toContain('Enter note');
  expect(readAskUserDraft('ask-mobile-clear')?.answers.q1).toBeUndefined();

  await type('interaction.ask.textInput', 'first note');
  await click('interaction.ask.submitButton');
  expect(resolveInteraction).not.toHaveBeenCalled();
  expect(host.textContent).toContain('Pick modes');

  await click('interaction.ask.step.1');
  await type('interaction.ask.textInput', '');
  await click('interaction.ask.previousButton');
  expect(host.textContent).toContain('Pick modes');
  expect(readAskUserDraft('ask-mobile-clear')?.answers.q2).toBeUndefined();

  await click('interaction.ask.option.2');
  await click('interaction.ask.submitButton');
  expect(resolveInteraction).not.toHaveBeenCalled();
  expect(host.textContent).toContain('Enter note');

  await type('interaction.ask.textInput', 'final note');
  await click('interaction.ask.submitButton');
  expect(resolveInteraction).toHaveBeenCalledWith('ask-mobile-clear', {
    kind: 'ask_user_question',
    answers: { q1: JSON.stringify(['Safe']), q2: 'final note' },
  });
});

it('renders compact step badges for unlabeled questions and inlines follow-up toggle when history card has no badges', async () => {
  remoteSessionStore.setPendingInteractions('s1', [
    {
      request: {
        kind: 'ask_user_question',
        requestId: 'ask-compact-steps',
        delivery: 'async',
        questions: [
          { id: 'u1', question: 'First long question without header?', options: [{ label: 'Yes' }] },
          { id: 'u2', question: 'Second long question without header?', options: [{ label: 'No' }] },
        ],
      },
    },
  ]);
  await act(async () => root.render(<Harness />));

  expect(host.querySelector('[data-testid="interaction.ask.step.0"]')?.textContent).toBe('1');
  expect(host.querySelector('[data-testid="interaction.ask.step.1"]')?.textContent).toBe('2');

  await click('interaction.ask.option.1');
  await click('interaction.ask.submitButton');
  expect(host.querySelector('[data-testid="interaction.ask.step.0"]')?.textContent).toBe('✓');
  expect(host.querySelector('[data-testid="interaction.ask.step.1"]')?.textContent).toBe('2');

  await act(async () =>
    root.render(
      <AskUserHistoryCard
        classification={classifyAskUserCard({
          status: 'expired',
          questions: [{ id: 'h1', question: 'Keep draft?' }],
          answers: {},
        })}
        onFollowUp={vi.fn(async () => true)}
        requestId="ask-inline-toggle"
      />,
    ),
  );
  const firstItem = host.querySelector('[data-testid="message.askUserCard.item.0"]');
  expect(firstItem?.querySelector('[data-testid="message.askUserCard.followUpToggle"]')).not.toBeNull();
});

it('shows the saved answer without a host badge in a personal session', async () => {
  const classification = classifyAskUserCard({
    status: 'answered', questions: [{ id: 'q', question: 'Continue?' }],
    answers: { q: 'Yes' }, answeredBy: { kind: 'owner' },
  });
  await act(async () => root.render(<AskUserHistoryCard sessionId="s1" deviceId="desktop" classification={classification} />));
  expect(host.textContent).toContain('Yes');
  expect(host.querySelector('[data-testid="message.askUserCard.collaboratorBadge"]')).toBeNull();
});

it('tracks the specific shared task on the host and guest while retaining collaborator names', async () => {
  const task = { sessionId: 's1', hostDeviceId: 'desktop', ownerAccountId: 'me',
    sharedTaskId: 'share', title: 'Hosted', revision: 1 };
  const renderCard = async (deviceId: string, tasks: typeof task[], member = false) => {
    await act(async () => root.render(
      <OwnedSharedTasksContext.Provider value={{ tasks, sessions: indexOwnedSharedHomeSessions(tasks) }}>
        <AskUserHistoryCard
          sessionId="s1"
          deviceId={deviceId}
          classification={classifyAskUserCard({
            status: 'answered', questions: [{ id: 'q', question: 'Continue?' }], answers: { q: 'Yes' },
            answeredBy: member ? { kind: 'shared_member', displayName: 'Fico' } : { kind: 'owner' },
          })}
        />
      </OwnedSharedTasksContext.Provider>,
    ));
    expect(host.textContent).toContain('Yes');
    return host.querySelector('[data-testid="message.askUserCard.collaboratorBadge"]')?.textContent;
  };
  expect(await renderCard('desktop', [])).toBeUndefined();
  expect(await renderCard('desktop', [task])).toBe('interaction.panel.answeredByOwner');
  expect(await renderCard('other', [task])).toBeUndefined();
  expect(await renderCard('desktop', [{ ...task, sessionId: 'other' }])).toBeUndefined();
  expect(await renderCard(sharedTaskHostPeer('share', 'desktop'), [])).toBe('interaction.panel.answeredByOwner');
  expect(await renderCard('desktop', [])).toBeUndefined();
  expect(await renderCard('desktop', [], true)).toContain('interaction.panel.answeredByCollaboratorNamed');
});

it('requires two taps to trust a shared provider on mobile and hides the trust box for shared-task guests', async () => {
  const trustRequest = {
    request: {
      kind: 'permission',
      requestId: 'perm-share-trust-1',
      toolName: 'Read',
      input: { file_path: '/project/.env.local' },
      description: 'shared by Li Yi',
      metadata: {
        hostOwnedConfirmation: 'shared_provider_credential',
        sharedProviderOwnerName: 'Li Yi',
        sharedProviderLabel: 'Antigravity',
      },
      suggestions: [PROVIDER_SHARE_CREDENTIAL_SESSION_APPROVAL, PROVIDER_SHARE_CREDENTIAL_TRUST_SHARE],
    },
  };
  remoteSessionStore.setPendingInteractions('s1', [trustRequest]);
  await act(async () => root.render(<Harness />));

  expect(host.querySelector('[data-testid="interaction.permission.trustShareBox"]')).not.toBeNull();
  const trustButton = host.querySelector('[data-testid="interaction.permission.trustShareButton"]');
  expect(trustButton?.textContent).toBe('interaction.permission.trustShareAction');

  await click('interaction.permission.trustShareButton');
  expect(resolveInteraction).not.toHaveBeenCalled();
  expect(host.querySelector('[data-testid="interaction.permission.trustShareButton"]')?.textContent)
    .toBe('interaction.permission.trustShareConfirm');

  await click('interaction.permission.trustShareButton');
  expect(resolveInteraction).toHaveBeenCalledWith('perm-share-trust-1', {
    kind: 'permission',
    behavior: 'allow',
    permissionUpdates: [PROVIDER_SHARE_CREDENTIAL_TRUST_SHARE],
  });

  resolveInteraction.mockClear();
  await act(async () => {
    remoteSessionStore.setPendingInteractions('s1', [
      { ...trustRequest, request: { ...trustRequest.request, requestId: 'perm-share-trust-2' } },
    ]);
  });
  await act(async () => root.render(<Harness />));
  await click('interaction.permission.alwaysAllowButton');
  expect(resolveInteraction).toHaveBeenCalledWith('perm-share-trust-2', {
    kind: 'permission',
    behavior: 'allow',
    permissionUpdates: [PROVIDER_SHARE_CREDENTIAL_SESSION_APPROVAL],
  });

  await act(async () => {
    remoteSessionStore.setPendingInteractions('s1', [
      { ...trustRequest, request: { ...trustRequest.request, requestId: 'perm-share-trust-3' } },
    ]);
  });
  await act(async () => root.render(<Harness deviceId={sharedTaskHostPeer('shared', 'd1')} />));
  expect(host.querySelector('[data-testid="interaction.permission.trustShareBox"]')).toBeNull();
});


it('restores the chosen publish scope when the phone panel remounts and clears it after confirmation', async () => {
  publishDirectory.mockResolvedValue({ departments: [
    { id: 'art', name: 'Art', parentId: null }, { id: 'design', name: 'Design', parentId: 'art' },
  ] });
  resolveInteraction.mockResolvedValue({ accepted: true });
  remoteSessionStore.setPendingInteractions('s1', [{ request: {
    requestId, kind: 'plugin_publish_confirm',
    facts: { orgSlug: 'acme', orgName: 'Acme', ghostId: 'p4pr', name: 'P4PR', version: '1.0.6', sizeBytes: 512 },
    audience: { kind: 'editable', isNew: true, current: { type: 'all' }, initial: { type: 'all' }, members: [], unresolved: [] },
  } }]);
  await import('@/session/PluginPublishConfirmCard');
  await act(async () => root.render(<Harness />));
  expect(host.querySelector('[data-keyboard-behavior="padding"]')).not.toBeNull();
  const specify = Array.from(host.querySelectorAll('button')).find(button => button.textContent === 'interaction.pluginPublish.specified');
  await act(async () => specify!.click());
  const confirm = host.querySelector<HTMLButtonElement>('[data-testid="interaction.publish.confirm"]')!;
  expect(confirm.disabled).toBe(true);
  const child = () => Array.from(host.querySelectorAll('button')).find(button => button.textContent === 'Design · Art')!;
  await act(async () => child().click());
  const department = Array.from(host.querySelectorAll('button')).find(button => button.textContent === 'Art');
  expect(department).toBeDefined();
  await act(async () => department!.click());
  expect(child().disabled).toBe(true);
  await act(async () => root.render(null));
  await act(async () => root.render(<Harness />));
  await click('interaction.publish.confirm');
  expect(resolveInteraction).toHaveBeenCalledExactlyOnceWith(requestId, {
    sessionId: 's1', kind: 'plugin_publish_confirm', confirmed: true, visibilityAudience: { type: 'matchAny', departmentIds: ['art'] },
  });
  expect(readPluginPublishDraft('s1', requestId)).toBeUndefined();
});

it.each([true, false])('closes a publish card on an accepted receipt without a dismissal push (confirmed=%s)', async confirmed => {
  const item = { request: {
    requestId, kind: 'plugin_publish_confirm',
    facts: { orgSlug: 'acme', orgName: 'Acme', ghostId: 'p4pr', name: 'P4PR', version: '1.0.6', sizeBytes: 512 },
    audience: { kind: 'locked' },
  } };
  remoteSessionStore.setPendingInteractions('s1', [item]);
  await import('@/session/PluginPublishConfirmCard');
  await act(async () => root.render(<Harness />));
  const submit = async () => {
    if (confirmed) return click('interaction.publish.confirm');
    const cancel = Array.from(host.querySelectorAll('button')).find(button => button.textContent === 'interaction.pluginPublish.cancel');
    await act(async () => cancel!.click());
  };
  resolveInteraction.mockResolvedValueOnce({ accepted: false }).mockResolvedValueOnce({ accepted: true });
  await submit();
  expect(host.querySelector('[data-testid="interaction.publish.confirm"]')).not.toBeNull();
  await submit();
  expect(resolveInteraction).toHaveBeenLastCalledWith(requestId, { sessionId: 's1', kind: item.request.kind, confirmed });
  expect(host.querySelector('[data-testid="interaction.publish.confirm"]')).toBeNull();
  await act(async () => remoteSessionStore.applyInteractionRequest('s1', item));
  expect(remoteSessionStore.getPendingInteractions('s1')).toEqual([]);
});

it('clears only the matching publish draft on desktop dismissal or an authoritative pending snapshot', () => {
  const draft = { mode: 'matchAny' as const, departmentIds: [], members: [], emails: ['dev@example.test'], roles: [] };
  savePluginPublishDraft('s1', 'settled', draft);
  savePluginPublishDraft('s1', 'still-pending', draft);
  savePluginPublishDraft('s2', 'other-task', draft);
  remoteSessionStore.setPendingInteractions('s1', [{ request: { kind: 'plugin_publish_confirm', requestId: 'still-pending' } }]);
  expect(readPluginPublishDraft('s1', 'settled')).toBeUndefined();
  expect(readPluginPublishDraft('s1', 'still-pending')).toEqual(draft);
  remoteSessionStore.setPendingInteractions('s1', [], { changedDuringRead: key => key === 'request:still-pending' });
  expect(readPluginPublishDraft('s1', 'still-pending')).toEqual(draft);
  remoteSessionStore.applyRemotePush('d1', 'maker:interaction-dismissed', { sessionId: 's1', requestId: 'still-pending', reason: 'resolved' });
  expect(readPluginPublishDraft('s1', 'still-pending')).toBeUndefined();
  expect(readPluginPublishDraft('s2', 'other-task')).toEqual(draft);
});

it('shows Forge plugin always-allow on owner mobile cards and hides it for shared guests', async () => {
  const forgeUpdate = {
    kind: 'permission',
    requestId,
    toolName: 'cindy.plugin.install',
    input: { ghost_id: 'dev-tool', version: '1.1.0', operation: 'update', origin: 'forge' },
    description: '从 1.0.0 更新到 1.1.0\n本次更新将新增：\n• 访问 api.dev.test',
    metadata: { hostOwnedConfirmation: 'plugin_install' },
    suggestions: [PLUGIN_INSTALL_ALWAYS_ALLOW_FORGE],
  };
  remoteSessionStore.setPendingInteractions('s1', [{ request: forgeUpdate }]);
  await act(async () => root.render(<Harness />));
  expect(host.querySelector('[data-testid="interaction.permission.alwaysAllowButton"]')).toBeNull();
  await click('interaction.permission.allowOnceButton');
  expect(host.querySelector('[data-testid="interaction.permission.alwaysAllowButton"]')).not.toBeNull();
  resolveInteraction.mockResolvedValueOnce({ accepted: true });
  await click('interaction.permission.alwaysAllowButton');
  expect(resolveInteraction).toHaveBeenCalledExactlyOnceWith(requestId, {
    kind: 'permission',
    behavior: 'allow',
    permissionUpdates: [PLUGIN_INSTALL_ALWAYS_ALLOW_FORGE],
  });

  resolveInteraction.mockClear();
  await act(async () => {
    remoteSessionStore.setPendingInteractions('s1', [{
      request: {
        ...forgeUpdate,
        requestId: 'req-forge-guest',
        input: { ghost_id: 'dev-tool', version: '1.0.0', operation: 'install', origin: 'forge' },
      },
    }]);
  });
  await act(async () => root.render(<Harness deviceId={sharedTaskHostPeer('shared', 'd1')} />));
  expect(host.querySelector('[data-testid="interaction.permission.alwaysAllowButton"]')).toBeNull();
});

const delayedSyntheticFollowUp = () => {
  let complete!: (value: boolean) => void;
  let reject!: (error: Error) => void;
  const pending = new Promise<boolean>((resolve, fail) => { complete = resolve; reject = fail; });
  const handler = vi.fn(() => pending);
  return { handler, complete, reject, pending };
};

function syntheticScopedFollowUp(id: string, sessionId: string, onFollowUp: () => Promise<boolean>) {
  const base = followUpCard(id, true);
  return <AskUserHistoryCard {...base.props} sessionId={sessionId} onFollowUp={onFollowUp} />;
}

it.each(['newer text', 'retyped original'] as const)('draft boundary: an older accepted submission preserves %s after history virtualization', async (edit) => {
  const deferred = delayedSyntheticFollowUp();
  const card = syntheticScopedFollowUp('synthetic-async-newer', 'synthetic-session-a', deferred.handler);
  await act(async () => root.render(card));
  await openFollowUpEditor();
  await type('message.askUserCard.input.1', 'original synthetic draft');
  await click('message.askUserCard.followUpSubmit');
  expect(deferred.handler).toHaveBeenCalledTimes(1);
  expect(followUpInput().readOnly).toBe(true);

  await remount(card);
  await openFollowUpEditor();
  expect(followUpInput().value).toBe('original synthetic draft');
  const finalDraft = edit === 'newer text' ? 'newer unsent synthetic draft' : 'original synthetic draft';
  await type('message.askUserCard.input.1', 'newer unsent synthetic draft');
  if (edit === 'retyped original') await type('message.askUserCard.input.1', finalDraft);
  await act(async () => { deferred.complete(true); await deferred.pending; });
  expect(followUpInput().value).toBe(finalDraft);
  await remount(card);
  await openFollowUpEditor();
  expect(followUpInput().value).toBe(finalDraft);
  expect(followUpSubmitDisabled()).toBe(false);
});

it('draft boundary: delayed accepted submission still clears the unchanged draft after a remount', async () => {
  const deferred = delayedSyntheticFollowUp();
  const card = syntheticScopedFollowUp('synthetic-async-original', 'synthetic-session-a', deferred.handler);
  await act(async () => root.render(card));
  await openFollowUpEditor();
  await type('message.askUserCard.input.1', 'unchanged synthetic draft');
  await click('message.askUserCard.followUpSubmit');
  await remount(card);
  await openFollowUpEditor();
  expect(followUpInput().value).toBe('unchanged synthetic draft');
  await act(async () => { deferred.complete(true); await deferred.pending; });
  expect(followUpInput().value).toBe('');
  expect(followUpSubmitDisabled()).toBe(true);
  await remount(card);
  await openFollowUpEditor();
  expect(followUpInput().value).toBe('');
  expect(followUpSubmitDisabled()).toBe(true);
});

it.each(['declined', 'transport failure'] as const)('draft boundary: leaves a %s follow-up available to retry after remount', async (outcome) => {
  const deferred = delayedSyntheticFollowUp();
  const card = syntheticScopedFollowUp('synthetic-async-failed', 'synthetic-session-a', deferred.handler);
  await act(async () => root.render(card));
  await openFollowUpEditor();
  await type('message.askUserCard.input.1', 'synthetic retry text');
  await click('message.askUserCard.followUpSubmit');
  expect(deferred.handler).toHaveBeenCalledOnce();
  expect(followUpInput().readOnly).toBe(true);
  await remount(card);
  await openFollowUpEditor();
  expect(followUpInput().value).toBe('synthetic retry text');
  await act(async () => {
    if (outcome === 'transport failure') deferred.reject(new Error('synthetic transport failure'));
    else deferred.complete(false);
    await deferred.pending.catch(() => false);
  });
  expect(followUpInput().readOnly).toBe(false);
  expect(followUpInput().value).toBe('synthetic retry text');
  expect(followUpSubmitDisabled()).toBe(false);
  await remount(card);
  await openFollowUpEditor();
  expect(followUpInput().value).toBe('synthetic retry text');
});

it('draft boundary: an ordinary different request in another session is empty and account/session-store reset erases drafts', async () => {
  const one = syntheticScopedFollowUp('synthetic-account-request-a', 'synthetic-session-a', async () => false);
  const two = syntheticScopedFollowUp('synthetic-account-request-b', 'synthetic-session-b', async () => false);
  await act(async () => root.render(one));
  await openFollowUpEditor();
  await type('message.askUserCard.input.1', 'synthetic session A draft');
  await remount(two);
  await openFollowUpEditor();
  expect(followUpInput().value).toBe('');
  await remount(one);
  await openFollowUpEditor();
  expect(followUpInput().value).toBe('synthetic session A draft');
  await act(async () => remoteSessionStore.clear());
  expect(followUpInput().value).toBe('');
  await remount(one);
  await openFollowUpEditor();
  expect(followUpInput().value).toBe('');
  expect(followUpSubmitDisabled()).toBe(true);
});


it.each(['source', 'fork'] as const)('keeps the same historical request independently editable and clearable when the %s accepts', async (sender) => {
  const sharedRequest = 'synthetic-fork-request';
  const sourceSend = vi.fn(async () => sender === 'source');
  const forkSend = vi.fn(async () => sender === 'fork');
  const source = syntheticScopedFollowUp(sharedRequest, 'synthetic-fork-origin', sourceSend);
  const fork = syntheticScopedFollowUp(sharedRequest, 'synthetic-fork-child', forkSend);
  await act(async () => root.render(source));
  await openFollowUpEditor();
  await pickFirstFollowUpOption();
  await type('message.askUserCard.input.1', 'original conversation draft');

  await remount(fork);
  await openFollowUpEditor();
  expect(followUpInput().value).toBe('');
  expect(followUpOptionStyle(0)).not.toContain(lightColors.cta);
  expect(followUpSubmitDisabled()).toBe(true);
  await type('message.askUserCard.input.1', 'fork conversation draft');

  const active = sender === 'source' ? source : fork;
  const other = sender === 'source' ? fork : source;
  const expectedActive = sender === 'source' ? 'original conversation draft' : 'fork conversation draft';
  const expectedOther = sender === 'source' ? 'fork conversation draft' : 'original conversation draft';

  await remount(active);
  await openFollowUpEditor();
  expect(followUpInput().value).toBe(expectedActive);
  await click('message.askUserCard.followUpSubmit');
  expect(sourceSend).toHaveBeenCalledTimes(sender === 'source' ? 1 : 0);
  expect(forkSend).toHaveBeenCalledTimes(sender === 'fork' ? 1 : 0);

  await remount(other);
  await openFollowUpEditor();
  expect(followUpInput().value).toBe(expectedOther);
  expect(followUpSubmitDisabled()).toBe(false);
  await remount(active);
  await openFollowUpEditor();
  expect(followUpInput().value).toBe('');
  expect(followUpSubmitDisabled()).toBe(true);
});

it('reloads the scoped follow-up draft when the same rendered card is reused for another session', async () => {
  const first = syntheticScopedFollowUp('synthetic-reused-request', 'synthetic-reused-source', async () => false);
  const second = syntheticScopedFollowUp('synthetic-reused-request', 'synthetic-reused-fork', async () => false);
  await act(async () => root.render(first));
  await openFollowUpEditor();
  await type('message.askUserCard.input.1', 'reused source text');
  await act(async () => root.render(second));
  if (!followUpInput()) await openFollowUpEditor();
  expect(followUpInput().value).toBe('');
  expect(followUpSubmitDisabled()).toBe(true);
  await type('message.askUserCard.input.1', 'reused fork text');
  await act(async () => root.render(first));
  if (!followUpInput()) await openFollowUpEditor();
  expect(followUpInput().value).toBe('reused source text');
});

it('does not resubmit an accepted draft from the replacement editor alongside a new answer', async () => {
  const deferred = delayedSyntheticFollowUp();
  const originalQuestion = { id: 'q2', question: 'First unanswered question?' };
  const laterQuestion = { id: 'q3', question: 'Second unanswered question?' };
  const classification = classifyAskUserCard({
    status: 'partial',
    questions: [{ id: 'q1', question: 'Saved first?' }, originalQuestion, laterQuestion],
    answers: { q1: 'Yes' },
  });
  const card = <AskUserHistoryCard sessionId="synthetic-session-multiple" requestId="synthetic-shared-question"
    classification={classification} onFollowUp={deferred.handler} />;
  await act(async () => root.render(card));
  await openFollowUpEditor();
  await type('message.askUserCard.input.1', 'accepted original response');
  await click('message.askUserCard.followUpSubmit');
  await remount(card);
  await openFollowUpEditor();
  expect(followUpInput().value).toBe('accepted original response');
  await act(async () => { deferred.complete(true); await deferred.pending; });
  await type('message.askUserCard.input.2', 'new independent response');
  await click('message.askUserCard.followUpSubmit');
  expect(deferred.handler).toHaveBeenLastCalledWith({
    requestId: 'synthetic-shared-question',
    questions: [laterQuestion],
    answers: { q3: 'new independent response' },
  });
});


it('never lets an older accepted send clear the active fork editor after the history row changes scope', async () => {
  const deferred = delayedSyntheticFollowUp();
  const source = syntheticScopedFollowUp('synthetic-active-fork', 'synthetic-source', deferred.handler);
  const fork = syntheticScopedFollowUp('synthetic-active-fork', 'synthetic-fork', async () => false);
  await act(async () => root.render(source));
  await openFollowUpEditor();
  await type('message.askUserCard.input.1', 'source pending answer');
  await click('message.askUserCard.followUpSubmit');
  await act(async () => root.render(fork));
  await openFollowUpEditor();
  await type('message.askUserCard.input.1', 'active fork answer');
  await act(async () => { deferred.complete(true); await deferred.pending; });
  expect(followUpInput().value).toBe('active fork answer');
  expect(followUpSubmitDisabled()).toBe(false);
  await remount(source);
  await openFollowUpEditor();
  expect(followUpInput().value).toBe('');
  expect(followUpSubmitDisabled()).toBe(true);
  await remount(fork);
  await openFollowUpEditor();
  expect(followUpInput().value).toBe('active fork answer');
});

it('does not retain a draft cleared during the replacement render before its subscription is installed', async () => {
  const sessionId = 'synthetic-layout-session';
  const id = 'synthetic-layout-request';
  const key = JSON.stringify([sessionId, id]);
  const card = syntheticScopedFollowUp(id, sessionId, async () => false);
  function ClearDuringLayout() {
    useLayoutEffect(() => {
      const revision = readAskFollowUpDraft(key)?.revision;
      expect(revision).toBeDefined();
      clearAskFollowUpDraftIfRevision(key, revision);
    }, []);
    return null;
  }
  await act(async () => root.render(card));
  await openFollowUpEditor();
  await type('message.askUserCard.input.1', 'accepted during layout');
  await remount(<><ClearDuringLayout />{card}</>);
  await openFollowUpEditor();
  expect(followUpInput().value).toBe('');
  expect(followUpSubmitDisabled()).toBe(true);
});

it('allows editing and submitting without a session identity but never caches that draft under a bare request', async () => {
  const onFollowUp = vi.fn(async () => false);
  const card = <AskUserHistoryCard {...followUpCard('synthetic-unscoped-request').props}
    sessionId={undefined} onFollowUp={onFollowUp} />;
  await act(async () => root.render(card));
  await openFollowUpEditor();
  await type('message.askUserCard.input.1', 'no session identity');
  await click('message.askUserCard.followUpSubmit');
  expect(onFollowUp).toHaveBeenCalledWith(expect.objectContaining({ answers: { q2: 'no session identity' } }));
  expect(followUpInput().value).toBe('no session identity');
  await remount(card);
  await openFollowUpEditor();
  expect(followUpInput().value).toBe('');
  expect(followUpSubmitDisabled()).toBe(true);
});
