// @vitest-environment jsdom
import { act, useLayoutEffect, useState, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sharedTaskHostPeer } from '@cindy/device-link';
import { classifyAskUserCard } from '@cindy/maker-shared/interaction';
import { AuthorizationMessageCard } from '@/session/AuthorizationMessageCard';
import { AskUserHistoryCard } from '@/session/AskUserHistoryCard';
import type { NormalizedRemoteMessage } from '@/session/messageNormalize';
import { InteractionPanel, PluginSetupMessageContent } from '@/session/InteractionPanel';
import { mobileVoiceCallStore } from '@/voice-call/mobileVoiceCallStore';
import { remoteSessionStore, useSessionPendingInteractions } from '@/session/remoteSessionStore';
import { clearAllInteractionDrafts, readAskUserDraft, readPlanReviewDraft } from '@/session/interactionDraftStore';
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

// Markdown rendering/native media are exercised by the simulator; these tests cover decisions.
vi.mock('@/session/MessageRenderer', () => ({ MarkdownBody: ({ text }: { text: string }) => <span>{text}</span> }));

const voiceStarter = vi.hoisted(() => ({ start: vi.fn() }));
const theme = vi.hoisted(() => ({ mode: 'light' as 'light' | 'dark' }));
vi.mock('@/session/askCardVoiceStart', () => ({ startAskCardDictation: voiceStarter.start }));

const evidence = vi.hoisted(() => ({ openURL: vi.fn(), keyboardDismiss: vi.fn() }));
// As in LegendList, setters are inert outside a list item. The composer card
// needs ordinary React state to upgrade a reference after its remote stat.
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
// 代输入 card has its own tests; its native modules (clipboard, secure store) are out of scope here.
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
    'aria-hidden': accessibilityElementsHidden, 'data-important-for-accessibility': importantForAccessibility }, children);
  // Text keeps its onTextLayout so a test can report how many lines a label took.
  const Text = ({ children, onTextLayout, onPress, onLongPress, testID }: { children?: ReactNode; onTextLayout?: (event: { nativeEvent: { lines: unknown[] } }) => void; onPress?: () => void; onLongPress?: () => void; testID?: string }) => {
    if (onTextLayout) textLayouts.set(String(children), onTextLayout);
    return createElement('span', { onClick: onPress, onContextMenu: onLongPress, 'data-testid': testID }, children);
  };
  return { View: view('div'), Text, Pressable: view('button'), Linking: { openURL: evidence.openURL },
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
    t: (key: string, options?: { label?: string }) => key === 'interaction.panel.selectAnswer' || key === 'interaction.panel.recommendedOption' || key === 'interaction.panel.recommended'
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

// #6778, unit: render the real card/hook and start/stop dictation. Earlier tests
// only checked labels and clicks, missing the invisible inverse-colour mic.
// Preserve the unfilled control; distinguish startup, recording and processing.
// Minimal input: one question in each answer layout, in either theme.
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

// #6785, unit: real card + hook; only native/cloud startup is faked.
// Existing cases never submitted while listening. The final text arrives at stop.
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

// Unit: real answer card/hook, fake microphone. Earlier fixtures never returned
// the controller's caret with a transcript, so a second take inserted at the
// stale selection instead of following the previous sentence.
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

// Unit regression: the real card/hook disabled submit during recording. Existing
// voice coverage only exercised signed-out errors, never final text or failures.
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
      // PR #7017 review: listening can precede the ASR handshake. The previous
      // fixture always resolved startup immediately and missed lost recordings.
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

// PR #7017 review: no PCM has arrived yet, so the old hook left editing and
// navigation enabled while Send awaited startup. Exercise actual card actions,
// then resolve startup and verify the original answer/question is submitted.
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

// Unit regression for PR #6306 review: a signed-out microphone tap used to
// render hardcoded Chinese. Existing receipt tests never tapped this entry.
// Exercise the real card and hook in each supported locale, without auth.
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

// Unit regression: receipt tests never opened evidence in a question title.
// Minimal input: a bare HTML filename + URL. Real card + remote stat must open
// the controlled computer's file without resolving the question.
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

// Unit: a new question must not borrow the last file's verified state. The
// existing click test never changed the href at a retained span index. Inspect
// the first committed frame before passive effects can clear the stale verdict.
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

// Unit regression: previous coverage only tested auto-detected references.
// A missing authored file link must still reach the controlled device's preview
// (which reports read failures), without lighting up the same bare reference.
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

// #7303: an authored directory without a trailing slash can be tapped before
// background stat completes. Wait for its actual kind before choosing a route.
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
      // A snapshot requested before the answer may arrive after its push.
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
    // The note is for the model only: the message people see is the question and the answer.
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

it('submits the host-provided Codex session approval from the shared guest always-allow button', async () => {
  const suggestions = [{ type: 'codexSessionApproval', destination: 'session' }];
  remoteSessionStore.setPendingInteractions('s1', [{ request: {
    kind: 'permission', requestId, toolName: 'Shell', input: { command: 'git status' }, suggestions,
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

// Regression: mobile previously rendered feedback as an unsupported desktop-only card.
// Tier: UI unit; actual panel -> transport, including preview, collapse and public identity.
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
  await click('interaction.issue.edit');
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

// Bug #1493: collapse belongs to the caller and must survive a card being replaced.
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

// Remote kinds must not become i18next key paths. Observe the actual rendered title.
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

// P3-3: pending labels and voice aliases are presentation only. Existing receipt tests
// used different plain labels, so an alias collision or display-only draft passed. Tier: unit.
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

// P3-3: an expired question can contain both model options and literal user text
// with the same annotation. Exercise the real history card and its follow-up receipt. Tier: unit.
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

it('replaces a model-authored "Other" option with the single host custom input', async () => {
  remoteSessionStore.setPendingInteractions('s1', [{ request: {
    kind: 'ask_user_question', requestId, questions: [
      { question: 'Which approach?', options: [{ label: 'Approach A' }, { label: '其他（回复说明）' }] },
    ],
  } }]);
  await act(async () => root.render(<Harness />));
  // 模型选项被宿主入口取代:只剩 option.1 + 自定义入口,不再有 option.2。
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
  // 回到前台后重新拉取待处理请求:内容相同但对象引用全新。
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
  // 同一 requestId 的问题从两道变成一道:旧题号与输入都不能带进新内容。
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


// Regression: expanding a long plugin update used to scroll both decisions out of the dock.
it('keeps plugin update decisions outside the scrollable permission details', async () => {
  const request = { kind: 'permission', requestId, toolName: 'cindy.plugin.install',
    description: 'Update Art Plus\n' + 'Permission detail\n'.repeat(80) + 'Final permission',
    input: { operation: 'update', ghost_id: 'art-plus' },
  };
  await act(async () => root.render(<InteractionPanel deviceId="d1" sessionId="s1"
    pinPermissionActions interactions={[{ request }]} onError={onError} />));
  await click('interaction.permission.allowOnceButton'); // Open the update details.
  expect(resolveInteraction).not.toHaveBeenCalled();
  const details = host.querySelector('[data-testid="interaction.permission.scroll"]');
  expect(details?.textContent).toContain('Final permission');
  for (const action of ['deny', 'allowOnce']) {
    const button = host.querySelector(`[data-testid="interaction.permission.${action}Button"]`);
    expect(button).not.toBeNull();
    expect(details!.contains(button)).toBe(false);
  }
});

// Maintainer review 04:44 #2 (#12684): an Agent-initiated first install reaches the phone as a task card. The plugin
// management sheet's "no repository" block did not apply there; the card must use the Host's source identity too.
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
  // Android re-check of d81200da: after expanding, the button still said "Details". It now says what a tap does.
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
  // Maintainer review 05:55 #1: the expanded details handed the whole input to the generic previews (the companion
  // card serializes it), so a valid source's sourceId and a malformed source's credential URL appeared.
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
  // Maintainer review 05:55 #3: an update card that is explicitly from a custom market but carries no source is not
  // allowed here either. Its first press still opens the details; the decision itself stays unavailable.
  it('keeps only Reject for a custom-market update card without a source', async () => {
    await render({ operation: 'update', origin: 'custom-market' });
    await click('interaction.permission.allowOnceButton'); // Opens the update details.
    expect(host.querySelector('[data-testid="interaction.permission.installSourceUnverified"]')).not.toBeNull();
    await click('interaction.permission.allowOnceButton');
    expect(resolveInteraction).not.toHaveBeenCalled();
    resolveInteraction.mockResolvedValueOnce({ accepted: true });
    await click('interaction.permission.denyButton');
    expect(resolveInteraction).toHaveBeenLastCalledWith(requestId, expect.objectContaining({ behavior: 'deny' }));
  });
  // Contract V2.4b: an update card from another source than the installed version says so without opening details.
  it('says on a custom-market update card when the source differs from the installed version', async () => {
    await render({ operation: 'update', origin: 'custom-market', source, originSourceChanged: true });
    expect(host.querySelector('[data-testid="interaction.permission.installOriginSourceChanged"]')?.textContent)
      .toBe('plugins.notice.consentSource.originSourceChanged');
    // Only `true` counts.
    await render({ operation: 'update', origin: 'custom-market', source, originSourceChanged: 'yes' });
    expect(host.querySelector('[data-testid="interaction.permission.installOriginSourceChanged"]')).toBeNull();
  });
  // Maintainer review 08:15 #2: verify with a Host-built card, not a hand-made field. This is byte for byte the
  // input asserted for buildGhostInstallConsentInteraction in apps/desktop/src/main/cindy-brain/__tests__/
  // ghostInstallConsentInteraction.test.ts ("marks a custom-market update confirmed for a source change in the task
  // card input", SOURCE_SWITCH_CARD_INPUT_SAMPLE); the phone cannot import Desktop test code. A source switch is confirmed
  // like a first install (contract V2.4b), so the card's operation is 'install'.
  const hostSourceSwitchCardInput = JSON.parse('{"ghost_id":"weather-chip","version":"2.0.0","operation":"install","origin":"custom-market","source":{"kind":"git","repository":"github.com/acme/plugins","ref":"main","sourceId":"AbCdEfGhIjKlMnOpQrStUv"},"originSourceChanged":true}');
  it.each([false, true])('shows the source change of a Host-built source-switch card without opening details (companion=%s)', async (companion) => {
    remoteSessionStore.setPendingInteractions('s1', [{ request: { kind: 'permission', requestId, toolName: 'cindy.plugin.install',
      description: 'Update Weather 2.0.0\nPermission detail', input: hostSourceSwitchCardInput } }]);
    await act(async () => root.render(<Harness companion={companion} />));
    // Collapsed: no details opened.
    expect(host.querySelector('[data-testid="interaction.permission.installOriginSourceChanged"]')?.textContent)
      .toBe('plugins.notice.consentSource.originSourceChanged');
    expect(host.querySelector('[data-testid="interaction.permission.installRepository"]')?.textContent)
      .toBe('plugins.notice.consentSource.repositoryRef');
    expect(host.textContent).not.toContain('AbCdEfGhIjKlMnOpQrStUv');
    // It names its source, so it is not treated as a card without one: Allow works.
    expect(host.querySelector('[data-testid="interaction.permission.installSourceUnverified"]')).toBeNull();
    resolveInteraction.mockResolvedValueOnce({ accepted: true });
    await click('interaction.permission.allowOnceButton');
    expect(resolveInteraction).toHaveBeenLastCalledWith(requestId, expect.objectContaining({ behavior: 'allow' }));
  });
  // Contract V2.4b (#12731 00b3c1a6): a replacement with the plugin market's version is marked by originSourceChanged
  // alone (origin 'market', no source); the card shows the computer's sentence for it and stays allowable. A
  // custom-market switch card without a valid source stays rejectable only, with no switch sentence.
  it('picks the source switch sentence on the card the way the computer does', async () => {
    await render({ operation: 'install', origin: 'market', originSourceChanged: true });
    expect(host.querySelector('[data-testid="interaction.permission.installOriginSourceChanged"]')?.textContent)
      .toBe('plugins.notice.consentSource.marketSourceChanged');
    expect(host.querySelector('[data-testid="interaction.permission.installSourceUnverified"]')).toBeNull();
    resolveInteraction.mockResolvedValueOnce({ accepted: true });
    await click('interaction.permission.allowOnceButton');
    expect(resolveInteraction).toHaveBeenLastCalledWith(requestId, expect.objectContaining({ behavior: 'allow' }));
    // A custom-market switch card without a valid source names no repository: the sentence without it, and only Reject.
    await render({ operation: 'install', origin: 'custom-market', originSourceChanged: true });
    expect(host.querySelector('[data-testid="interaction.permission.installOriginSourceChanged"]')?.textContent)
      .toBe('plugins.notice.consentSource.sourceChangedIsolated');
    expect(host.querySelector('[data-testid="interaction.permission.installSourceUnverified"]')).not.toBeNull();
    // A local-folder source: the sentence without a repository too (#12731 e2fbe72a); it has a source, so Allow stays.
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
    // An update first opens its details; a first install allows directly.
    if (input.operation === 'update') await click('interaction.permission.allowOnceButton');
    expect(resolveInteraction).toHaveBeenLastCalledWith(requestId, expect.objectContaining({ behavior: 'allow' }));
  });
});

// #8706 unit: both actual confirmation layouts must use the safe quota translation.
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

it('companion permission shows the whole input when no single field leads, never the 500-character preview', async () => {
  const tail = 'unique-tail-' + 'y'.repeat(40);
  remoteSessionStore.setPendingInteractions('s1', [{ request: {
    kind: 'permission', requestId: 'permission-mcp', toolName: 'mcp__notes__append',
    input: { body: 'z'.repeat(600), target: tail },
  } }]);
  await act(async () => root.render(<Harness companion />));
  expect(host.textContent).toContain(tail);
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
  // A long label (English 「Always allow this session」 on a narrow card) takes two lines.
  await act(async () => textLayouts.get('interaction.permission.alwaysAllow')!({ nativeEvent: { lines: [{}, {}] } }));
  expect(stacked()).not.toBeNull();
  // Ordinary task cards keep their own layout.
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
  expect(push).toHaveBeenLastCalledWith({ pathname: '/devices/desktop/[deviceId]', params: { deviceId: 'd1', deviceName: 'another computer' } });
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

// PR #9271 review, unit: actual mobile form + transport boundary. Invalid input
// must leave both the card and previous field draft intact; enum Other is data.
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

// Regression: model withdrawal must not discard typing or send without a user gesture.
// Entry: remote push -> real store and interaction form. Tier: unit.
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
  // A snapshot requested before withdrawal must not bring the old card back.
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

// Withdrawal converts choices into editable text and removes obsolete controls without submitting.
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

// Regression: returning to a long task with multiple pending questions and a 4-question card
// requires random-access queue/step switching without premature submit and lightweight jump to source images.
// Entry: real InteractionPanel + remoteSessionStore; tier: unit.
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

  // Overview chip strip exposes both pending questions and switches directly to the second.
  expect(host.querySelector('[data-testid="interaction.queueOverview"]')).not.toBeNull();
  expect(host.querySelector('[data-testid="interaction.queueOverview.closeAll"]')).not.toBeNull();
  await click('interaction.queueOverview.item.1');
  expect(host.textContent).toContain('Second pending?');
  await click('interaction.queueOverview.item.0');
  expect(host.textContent).toContain('Pick cover');
  expect(host.textContent).toContain('ASCII A');

  // Tapping source jump soft-link locates the source image message without resolving the card.
  await click('interaction.ask.sourceJump');
  expect(onJumpToMessage).toHaveBeenCalledWith('msg-source-img');
  expect(resolveInteraction).not.toHaveBeenCalled();

  // Jumping straight to Q4 and answering must NOT submit early while Q1-Q3 are unanswered.
  await click('interaction.ask.step.3');
  expect(host.textContent).toContain('Pick export');
  await click('interaction.ask.option.1');
  await click('interaction.ask.submitButton');
  expect(resolveInteraction).not.toHaveBeenCalled();
  // Wraps to first unanswered question (Q1).
  expect(host.textContent).toContain('Pick cover');

  // Complete Q1, explicitly skip Q2, complete Q3 -> submits with skippedKeys.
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

// Regression: unstarted async cards and multi-card queues need direct Close / Close all (dismissed {}),
// and history cards must expose follow-up status jump badges and source image links.
// Entry: InteractionPanel + AskUserHistoryCard; tier: unit.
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

  // Unstarted single async card exposes Close and dismisses with empty answers {}.
  await click('interaction.ask.closeButton');
  expect(resolveInteraction).toHaveBeenCalledWith('ask-close-1', {
    kind: 'ask_user_question',
    answers: {},
  });

  // Queue two fresh async cards and test Close all from the multi-card overview header.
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

  // AskUserHistoryCard surfaces clickable follow-up badge, quiet addFollowUp label, and source image link.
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

// Regression (PR #14278 Codex review): bulk close-all must verify terminal status for a withdrawn
// retainedDraft (accepted: false + host ask_user row cancelled) and clean it up locally without
// failing or aborting the remaining queued async questions.
// Entry: remoteSessionStore + InteractionPanel close-all; tier: unit.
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
  // Start editing the first question so remoteSessionStore retains it when withdrawn.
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

// Regression (PR #14278 Codex review, Mobile symmetric half): clearing a confirmed multi-select
// or free-text answer before jumping steps or pressing Previous must clear answers/confirmedKeys
// (never persisting empty "[]" or keeping stale confirmation).
// Entry: InteractionPanel AskUserQuestionForm; tier: unit.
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

  // Confirm Q1 ("Fast") -> advances to Q2.
  await click('interaction.ask.option.1');
  await click('interaction.ask.submitButton');
  expect(host.textContent).toContain('Enter note');

  // Jump back to Q1, uncheck "Fast", jump to Q2 without confirming.
  await click('interaction.ask.step.0');
  await click('interaction.ask.option.1');
  await click('interaction.ask.step.1');
  expect(host.textContent).toContain('Enter note');
  expect(readAskUserDraft('ask-mobile-clear')?.answers.q1).toBeUndefined();

  // Submitting Q2 must NOT submit cleared Q1 ("Fast" or "[]"); it wraps back to Q1.
  await type('interaction.ask.textInput', 'first note');
  await click('interaction.ask.submitButton');
  expect(resolveInteraction).not.toHaveBeenCalled();
  expect(host.textContent).toContain('Pick modes');

  // Jump to Q2, clear free-text, press Previous -> Q2 confirmation is cleared too.
  await click('interaction.ask.step.1');
  await type('interaction.ask.textInput', '');
  await click('interaction.ask.previousButton');
  expect(host.textContent).toContain('Pick modes');
  expect(readAskUserDraft('ask-mobile-clear')?.answers.q2).toBeUndefined();

  // Confirm Q1 ("Safe") -> advances to Q2 instead of submitting stale "first note".
  await click('interaction.ask.option.2');
  await click('interaction.ask.submitButton');
  expect(resolveInteraction).not.toHaveBeenCalled();
  expect(host.textContent).toContain('Enter note');

  // Enter final Q2 and submit -> emits only fresh confirmed answers.
  await type('interaction.ask.textInput', 'final note');
  await click('interaction.ask.submitButton');
  expect(resolveInteraction).toHaveBeenCalledWith('ask-mobile-clear', {
    kind: 'ask_user_question',
    answers: { q1: JSON.stringify(['Safe']), q2: 'final note' },
  });
});

// Regression (ask-user layout polish): unlabeled multi-question step pills stay compact (numeric/check)
// instead of duplicating the full question sentence, and badge-less history cards place the follow-up
// toggle inline with the first question row rather than an empty header row.
// Entry: InteractionPanel + AskUserHistoryCard; tier: unit.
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
