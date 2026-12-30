// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { InteractionPanel } from '@/session/InteractionPanel';
import { remoteSessionStore, useSessionPendingInteractions } from '@/session/remoteSessionStore';
import {
  clearAllInteractionDrafts,
  readAskUserDraft,
} from '@/session/interactionDraftStore';
import {
  clearComposerDrafts,
  readComposerDraftSync,
  saveComposerDocumentDraft,
  saveComposerDraft,
} from '@/session/composerDraftStore';
import { textComposerDocument } from '@/session/composerDocument';
import {
  clearRemoteHistoryViews,
  getRemoteHistoryView,
  mountRemoteHistoryView,
} from '@/session/remoteHistoryViews';
import { rehydrateDeviceLinkPeer } from '@/device-link/rehydrate';
import type { PendingInteraction, RemoteMessage } from '@/session/types';

vi.mock('@/platform/haptics', () => ({ playHaptic: vi.fn() }));
vi.mock('@/session/MessageRenderer', () => ({ MarkdownBody: ({ text }: { text: string }) => <span>{text}</span> }));
vi.mock('@/auth/AuthContext', () => ({ useAuth: () => ({ apiFetch: vi.fn() }) }));
vi.mock('@/session/SheetModal', () => ({
  SheetModal: ({ visible, children }: { visible: boolean; children: ReactNode }) => (visible ? <div>{children}</div> : null),
}));
vi.mock('@/session/askCardVoiceStart', () => ({ startAskCardDictation: vi.fn() }));
vi.mock('@/inputHandoff/InputHandoffCard', () => ({ InputHandoffCard: () => null }));
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }) }));
vi.mock('@/components/PaperPlaneIcon', () => ({ PaperPlaneIcon: () => null }));
vi.mock('expo-router', async () => {
  const { useEffect } = await import('react');
  return {
    useLocalSearchParams: () => ({}),
    useRouter: () => ({ push: vi.fn() }),
    useNavigation: () => ({ isFocused: () => true, addListener: () => () => {} }),
    useFocusEffect: useEffect,
  };
});
vi.mock('@/device-link/DeviceLinkContext', () => ({ useDeviceLink: () => ({ invoke: vi.fn() }) }));

const makerMocks = vi.hoisted(() => ({
  resolveInteraction: vi.fn(),
  getPendingInteractions: vi.fn(),
  getSession: vi.fn(),
  aroundMessagesByClientId: vi.fn(),
  input: { steer: vi.fn(), enqueue: vi.fn(), resume: vi.fn() },
}));
vi.mock('@/device-link/useMobileMakerTransport', () => ({
  useMobileMakerTransport: () => makerMocks,
}));

vi.mock('react-native', async () => {
  const window = { width: 390, height: 844, scale: 3, fontScale: 1 };
  const { createElement } = await import('react');
  const view = (tag: string) => ({ children, onPress, disabled, testID, accessibilityLabel }: {
    children?: ReactNode;
    onPress?: () => void;
    disabled?: boolean;
    testID?: string;
    accessibilityLabel?: string;
  }) => createElement(tag, { onClick: onPress, disabled, 'data-testid': testID, 'aria-label': accessibilityLabel }, children);
  return {
    Platform: { OS: 'ios' },
    View: view('div'),
    Text: ({ children, testID }: { children?: ReactNode; testID?: string }) => createElement('span', { 'data-testid': testID }, children),
    Pressable: view('button'),
    Linking: { openURL: vi.fn() },
    Keyboard: { dismiss: vi.fn() },
    ScrollView: view('div'),
    Image: () => null,
    ActivityIndicator: () => null,
    useWindowDimensions: () => window,
    Dimensions: { get: () => window, addEventListener: () => ({ remove() {} }) },
    StyleSheet: { create: (s: unknown) => s, hairlineWidth: 1 },
  };
});

vi.mock('@/components/AppText', async () => {
  const { createElement } = await import('react');
  return {
    Text: (await import('react-native')).Text,
    TextInput: ({ value, onChangeText, testID, multiline, editable }: {
      value: string;
      onChangeText: (value: string) => void;
      testID: string;
      multiline?: boolean;
      editable?: boolean;
    }) => createElement(multiline ? 'textarea' : 'input', {
      value,
      'data-testid': testID,
      onInput: (event: { currentTarget: HTMLInputElement }) => onChangeText(event.currentTarget.value),
      readOnly: editable === false,
    }),
  };
});

vi.mock('lucide-react-native', () => ({
  Sparkles: () => null,
  ArrowUpRight: () => null,
  Globe2: () => null,
  ShieldCheck: () => null,
  MessageCircle: () => null,
  ChevronDown: () => null,
  ChevronUp: () => null,
  Check: () => null,
  CornerDownLeft: () => null,
  Maximize2: () => null,
  Minimize2: () => null,
  Minus: () => null,
  Mic: () => null,
  Square: () => null,
  Pencil: () => null,
  Plus: () => null,
}));

vi.mock('react-i18next', async (importOriginal) => ({
  ...await importOriginal<typeof import('react-i18next')>(),
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: 'en' },
  }),
}));

vi.mock('@/theme', async () => {
  const tokens = await import('@/theme/tokens');
  return {
    ...tokens,
    monoFont: 'monospace',
    useTheme: () => ({ colors: tokens.lightColors }),
    useThemedStyles: (make: (colors: typeof tokens.lightColors) => unknown) => make(tokens.lightColors),
  };
});

const DEVICE_ID = 'desktop-1';
const SESSION_ID = 'session-1';
const REQUEST_ID = 'ask-async-1';
const PERSIST_ID = 'ask-row-1';

function makeAsyncQuestion(overrides: Partial<PendingInteraction> = {}): PendingInteraction {
  return {
    persistId: PERSIST_ID,
    request: {
      kind: 'ask_user_question',
      requestId: REQUEST_ID,
      delivery: 'async',
      questions: [{ id: 'q1', question: 'Deploy to staging?' }],
    },
    ...overrides,
  };
}

function makeAskMessage(
  status: 'pending' | 'answered' | 'cancelled',
  extra: Record<string, unknown> = {},
): RemoteMessage {
  return {
    id: 'msg-ask-1',
    sessionId: SESSION_ID,
    clientId: PERSIST_ID,
    role: 'ask_user',
    content: {
      requestId: REQUEST_ID,
      questions: [{ id: 'q1', question: 'Deploy to staging?' }],
      status,
      ...extra,
    },
    toolUseId: null,
    agentMeta: null,
    createdAt: '2026-12-27T08:00:00.000Z',
  };
}

let root: Root;
let host: HTMLDivElement;
const onError = vi.fn();

function Harness({ deviceId = DEVICE_ID, activeRequestId }: { deviceId?: string; activeRequestId?: string }) {
  const interactions = useSessionPendingInteractions(SESSION_ID);
  return (
    <InteractionPanel
      deviceId={deviceId}
      activeRequestId={activeRequestId}
      sessionId={SESSION_ID}
      interactions={interactions}
      onError={onError}
    />
  );
}

async function typeInto(testId: string, value: string) {
  const input = host.querySelector<HTMLInputElement | HTMLTextAreaElement>(`[data-testid="${testId}"]`);
  expect(input).not.toBeNull();
  const proto = input instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  await act(async () => {
    setter?.call(input, value);
    input!.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

async function click(testId: string) {
  const el = host.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
  expect(el).not.toBeNull();
  await act(async () => {
    el!.click();
  });
}

beforeEach(async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.resetAllMocks();
  setMobileAuthOwner('test-owner');
  remoteSessionStore.clear();
  clearAllInteractionDrafts();
  clearRemoteHistoryViews();
  await clearComposerDrafts();
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  if (root) await act(async () => root.unmount());
  host?.remove();
  setMobileAuthOwner(null);
  remoteSessionStore.clear();
  clearAllInteractionDrafts();
  clearRemoteHistoryViews();
  await clearComposerDrafts();
});

const questions = [{ id: 'q1', question: 'Pick', options: [{ label: 'Alpha' }, { label: 'Beta' }] }];
function regularQuestion(requestId = REQUEST_ID, persistId = PERSIST_ID): PendingInteraction {
  return { persistId, request: { kind: 'ask_user_question', requestId, questions } };
}

async function openRegularQuestion() {
  remoteSessionStore.setMessages(SESSION_ID, [makeAskMessage('pending', { questions })]);
  remoteSessionStore.setPendingInteractions(SESSION_ID, [regularQuestion()], { deviceId: DEVICE_ID });
  await act(async () => root.render(<Harness />));
  await click('interaction.ask.option.2');
}

function pushDesktopAnswer() {
  remoteSessionStore.applyRemotePushPayload(DEVICE_ID, 'maker:interaction-dismissed', {
    sessionId: SESSION_ID,
    requestId: REQUEST_ID,
    reason: 'resolved',
    decision: { answers: { q1: 'Alpha' } },
  });
}

const currentAnswer = () => remoteSessionStore.getMessages(SESSION_ID).find((m) => m.clientId === PERSIST_ID)?.content;

it.each(['timeout', 'rejected', 'error'])('keeps the desktop answer after a regular question submission ends in %s', async outcome => {
  await openRegularQuestion();
  let beforePush: unknown;
  let afterPush: unknown;
  if (outcome === 'error') makerMocks.getPendingInteractions.mockRejectedValueOnce(new Error('offline'));
  else makerMocks.getPendingInteractions.mockResolvedValue([]);
  makerMocks.resolveInteraction.mockImplementationOnce(async () => {
    beforePush = currentAnswer();
    pushDesktopAnswer();
    afterPush = currentAnswer();
    if (outcome === 'rejected') return { accepted: false };
    throw new Error(outcome === 'error' ? 'decision is invalid' : 'invoke timeout');
  });

  await click('interaction.ask.submitButton');

  expect(beforePush).toMatchObject({ status: 'answered', answers: { q1: 'Beta' } });
  expect(afterPush).toMatchObject({ status: 'answered', answers: { q1: 'Alpha' } });
  expect(makerMocks.getPendingInteractions).toHaveBeenCalledTimes(outcome === 'rejected' ? 0 : 1);
  if (outcome === 'error') expect(onError).toHaveBeenLastCalledWith(expect.any(String));
  expect.soft(remoteSessionStore.getVisiblePendingInteractions(SESSION_ID)).toEqual([]);
  expect(currentAnswer()).toMatchObject({ status: 'answered', answers: { q1: 'Alpha' } });
});

it('allows a rejected phone answer to be retried when no desktop answer arrived', async () => {
  await openRegularQuestion();
  makerMocks.resolveInteraction.mockResolvedValueOnce({ accepted: false }).mockResolvedValueOnce({ accepted: true });
  await click('interaction.ask.submitButton');
  expect(currentAnswer()).toMatchObject({ status: 'pending' });
  expect(remoteSessionStore.getVisiblePendingInteractions(SESSION_ID)).toHaveLength(1);
  expect(readAskUserDraft(REQUEST_ID)?.selectedLabels).toEqual(['Beta']);
  await click('interaction.ask.submitButton');
  expect(makerMocks.resolveInteraction).toHaveBeenCalledTimes(2);
  expect(remoteSessionStore.getVisiblePendingInteractions(SESSION_ID)).toEqual([]);
  expect(currentAnswer()).toMatchObject({ status: 'answered', answers: { q1: 'Beta' } });
});

it.each(['other question', 'other session'])('restores only the unanswered card after rejection in the %s', scope => {
  const otherSession = scope === 'other session' ? 'session-2' : SESSION_ID;
  const otherRequest = scope === 'other session' ? REQUEST_ID : 'ask-2';
  const first = regularQuestion();
  const other = regularQuestion(otherRequest, 'ask-row-2');
  const pending = makeAskMessage('pending', { questions });
  const second = { ...makeAskMessage('pending', { questions, requestId: otherRequest }),
    sessionId: otherSession, id: 'msg-ask-2', clientId: other.persistId! };
  remoteSessionStore.setMessages(SESSION_ID, [pending]);
  remoteSessionStore.setMessages(otherSession, otherSession === SESSION_ID ? [pending, second] : [second]);
  const decision = { answers: { q1: 'Beta' } };
  remoteSessionStore.beginOptimisticInteractionDismiss(SESSION_ID, REQUEST_ID, { item: first, decision });
  remoteSessionStore.beginOptimisticInteractionDismiss(otherSession, otherRequest, { item: other, decision });
  pushDesktopAnswer();
  remoteSessionStore.settleOptimisticInteractionDismiss(SESSION_ID, REQUEST_ID, { kind: 'restore', item: first });
  remoteSessionStore.settleOptimisticInteractionDismiss(otherSession, otherRequest, { kind: 'restore', item: other });
  expect(remoteSessionStore.getMessages(otherSession).find(m => m.id === second.id)?.content).toMatchObject({ status: 'pending' });
  expect(remoteSessionStore.getVisiblePendingInteractions(otherSession)).toEqual([other]);
  expect(remoteSessionStore.getVisiblePendingInteractions(SESSION_ID)).not.toContainEqual(first);
  expect(currentAnswer()).toMatchObject({ status: 'answered', answers: { q1: 'Alpha' } });
});

describe('protected async question reconciliation on reconnect', () => {
  it('collapses stale card on reconnect after disconnect when desktop answered and shows desktop answer', async () => {
    remoteSessionStore.setMessages(SESSION_ID, [makeAskMessage('pending')]);
    remoteSessionStore.setPendingInteractions(SESSION_ID, [makeAsyncQuestion()], { deviceId: DEVICE_ID });
    await act(async () => root.render(<Harness />));
    await typeInto('interaction.ask.textInput', 'Half-typed mobile reply');

    await act(async () => {
      remoteSessionStore.markDeviceOffline(DEVICE_ID);
      remoteSessionStore.setLatestMessageWindow(SESSION_ID, [
        makeAskMessage('answered', { answers: { q1: 'Yes, deploy now from desktop' } }),
      ]);
      remoteSessionStore.setPendingInteractions(SESSION_ID, [], { deviceId: DEVICE_ID });
    });

    expect(remoteSessionStore.getVisiblePendingInteractions(SESSION_ID)).toEqual([]);
    expect(readAskUserDraft(REQUEST_ID)).toBeNull();
    const askRow = remoteSessionStore.getMessages(SESSION_ID).find((m) => m.clientId === PERSIST_ID);
    expect(askRow?.content).toMatchObject({
      requestId: REQUEST_ID,
      status: 'answered',
      answers: { q1: 'Yes, deploy now from desktop' },
    });
  });

  it('reconciles stale card on foreground rehydrate when active HistoryViewController owns history', async () => {
    const item = makeAsyncQuestion();
    remoteSessionStore.setPendingInteractions(SESSION_ID, [item], { deviceId: DEVICE_ID });
    await act(async () => root.render(<Harness />));
    await typeInto('interaction.ask.textInput', 'Draft while backgrounded');

    let serverAnswered = false;
    const reader = {
      readHistoryView: vi.fn(async () => ({
        version: 1 as const,
        items: [{
          type: 'messages' as const,
          key: 'chunk-1',
          messages: [
            serverAnswered
              ? makeAskMessage('answered', { answers: { q1: 'Desktop foreground answer' } })
              : makeAskMessage('pending'),
          ],
        }],
        hasMore: false,
        nextCursor: null,
      })),
      readWorkDetails: vi.fn(async () => ({ version: 1 as const, messages: [], hasMore: false, nextCursor: null })),
      setHistoryExpanded: vi.fn(async () => undefined),
    };
    const entry = getRemoteHistoryView(DEVICE_ID, SESSION_ID, reader);
    const unmountView = mountRemoteHistoryView(entry, reader, true);

    try {
      await act(async () => {
        await entry.view.refresh(false, 'before-bg');
      });
      expect(remoteSessionStore.getVisiblePendingInteractions(SESSION_ID)).toHaveLength(1);

      entry.view.setActive(false);
      serverAnswered = true;

      entry.view.setActive(true);
      await act(async () => {
        await rehydrateDeviceLinkPeer(
          { deviceId: DEVICE_ID, openLink: false, topics: [`session:${SESSION_ID}`] },
          {
            createDeviceSendCohort: () => 1,
            capturePresenceEpoch: () => 1,
            captureResponseEvidenceEpoch: () => 1,
            isPresenceEpochCurrent: () => true,
            isResponseEvidenceEpochCurrent: () => true,
            openLink: () => ({ capturedPresenceEpoch: 1, capturedResponseEvidenceEpoch: 1, request: Promise.resolve() }),
            subscribe: async () => undefined,
            requestSessionsReseed: () => undefined,
            rebuildSessionSnapshot: async (deviceId, sessionId) => {
              await Promise.all([
                entry.view.refresh(false, 'after-fg'),
                Promise.resolve().then(() => {
                  remoteSessionStore.setPendingInteractions(sessionId, [], { deviceId });
                }),
              ]);
            },
          },
        );
      });

      expect(remoteSessionStore.getVisiblePendingInteractions(SESSION_ID)).toEqual([]);
      expect(readAskUserDraft(REQUEST_ID)).toBeNull();
      expect(readComposerDraftSync(SESSION_ID)).toBeNull();
    } finally {
      unmountView();
    }
  });

  const session = {
    id: SESSION_ID, userId: 'user-1', title: 'Task', workingDir: '/repo', workspaceKind: 'project',
    model: 'claude', effort: 'medium', permissionMode: 'default', fastMode: false, status: 'active',
    agentKind: 'cc', userSendAt: null, createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
  } as const;

  it.each(['rejected', 'error', 'inserted', 'desktop answer', 'new history', 'other device', 'new attempt'] as const)(
    'keeps the card closed without confirming a phone answer on session_closed (%s)', async scenario => {
      const store = remoteSessionStore;
      store.setDeviceSessions(DEVICE_ID, 'Computer', [session]);
      const ask = regularQuestion();
      if (scenario !== 'inserted') store.setMessages(SESSION_ID, [makeAskMessage('pending', { questions })]);
      store.setPendingInteractions(SESSION_ID, [ask], { deviceId: DEVICE_ID });
      const result = Promise.withResolvers<{ accepted: boolean }>();
      makerMocks.resolveInteraction.mockReturnValueOnce(result.promise);
      await act(async () => root.render(<Harness />));
      await click('interaction.ask.option.2');
      await click('interaction.ask.submitButton');
      expect(currentAnswer()).toMatchObject({ status: 'answered', answers: { q1: 'Beta' } });
      await act(async () => {
        if (scenario === 'desktop answer') pushDesktopAnswer();
        if (scenario === 'new history') store.setMessages(SESSION_ID, [makeAskMessage('answered', { answers: { q1: 'Alpha' } })]);
        store.applyRemotePushPayload(scenario === 'other device' ? 'other' : DEVICE_ID, 'maker:interaction-dismissed', {
          sessionId: SESSION_ID, requestId: REQUEST_ID, reason: 'session_closed', resolvedAs: 'deny',
        });
      });
      if (scenario === 'new attempt') {
        await act(async () => {
          store.markDeviceOffline(DEVICE_ID);
          store.setDeviceSessions(DEVICE_ID, 'Computer', [session]);
          store.setPendingInteractions(SESSION_ID, [ask], { deviceId: DEVICE_ID });
        });
        makerMocks.resolveInteraction.mockResolvedValueOnce({ accepted: true });
        await click('interaction.ask.option.1');
        await click('interaction.ask.submitButton');
        expect(makerMocks.resolveInteraction).toHaveBeenCalledTimes(2);
      }
      await act(async () => {
        if (scenario === 'error') result.reject(new Error('disconnected'));
        else result.resolve({ accepted: scenario === 'other device' });
      });
      expect(store.getVisiblePendingInteractions(SESSION_ID)).toEqual([]);
      if (scenario === 'inserted') expect(currentAnswer()).toBeUndefined();
      else if (scenario === 'other device') expect(currentAnswer()).toMatchObject({ answers: { q1: 'Beta' } });
      else if (scenario === 'rejected' || scenario === 'error') {
        expect(currentAnswer()).toEqual(makeAskMessage('cancelled', { questions, answers: {} }).content);
      } else expect(currentAnswer()).toMatchObject({ status: 'answered', answers: { q1: 'Alpha' } });
    },
  );

  it.each(['rejected', 'error', 'inserted', 'return', 'confirmed', 'new history', 'new approval'] as const)(
    'clears only the pending plan approval on a device switch (%s)', async scenario => {
      const store = remoteSessionStore;
      const plan = { kind: 'plan_review', requestId: REQUEST_ID, plan: 'Read the file' };
      const item = { request: plan, persistId: PERSIST_ID };
      const row: RemoteMessage = { ...makeAskMessage('pending'), role: 'plan_review', content: { ...plan, status: 'pending' } };
      store.setDeviceSessions(DEVICE_ID, 'Computer', [session]);
      if (scenario !== 'inserted') store.setMessages(SESSION_ID, [row]);
      store.setPendingInteractions(SESSION_ID, [item], { deviceId: DEVICE_ID });
      const result = Promise.withResolvers<{ accepted: boolean }>();
      makerMocks.resolveInteraction.mockReturnValueOnce(result.promise);
      await act(async () => root.render(<Harness />));
      await click('interaction.plan.approveButton');
      expect(currentAnswer()).toMatchObject({ status: 'approved' });
      expect(makerMocks.resolveInteraction).toHaveBeenCalledOnce();
      await act(async () => {
        if (scenario === 'confirmed') result.resolve({ accepted: true });
        if (scenario === 'new history') store.setMessages(SESSION_ID, [{ ...row, content: { ...plan, status: 'revised' } }]);
      });
      await act(async () => {
        store.setDeviceSessions(DEVICE_ID, 'Computer', []);
        store.setDeviceSessions('other', 'Other', [session]);
        if (scenario === 'return' || scenario === 'new approval') {
          store.setDeviceSessions('other', 'Other', []);
          store.setDeviceSessions(DEVICE_ID, 'Computer', [session]);
        }
      });
      if (scenario === 'new approval') {
        await act(async () => store.setPendingInteractions(SESSION_ID, [item], { deviceId: DEVICE_ID }));
        makerMocks.resolveInteraction.mockResolvedValueOnce({ accepted: true });
        await click('interaction.plan.approveButton');
        expect(makerMocks.resolveInteraction).toHaveBeenCalledTimes(2);
      }
      await act(async () => {
        if (scenario === 'error') result.reject(new Error('disconnected'));
        else result.resolve({ accepted: false });
      });
      expect(store.getVisiblePendingInteractions(SESSION_ID)).toEqual([]);
      if (scenario === 'inserted') expect(currentAnswer()).toBeUndefined();
      else if (scenario === 'confirmed' || scenario === 'new approval') expect(currentAnswer()).toMatchObject({ status: 'approved' });
      else if (scenario === 'new history') expect(currentAnswer()).toMatchObject({ status: 'revised' });
      else expect(currentAnswer()).toEqual(row.content);
    },
  );

  it.each([
    'regular-reject', 'regular-error', 'close-reject', 'close-synthetic', 'answer-synthetic',
    'desktop answer', 'updated page', 'old device page', 'updated row', 'updated insert', 'archived', 'device changed', 'other device',
  ] as const)('cleans up only this phone preview on disconnect (%s)', async scenario => {
    const store = remoteSessionStore;
    store.setDeviceSessions(DEVICE_ID, 'Computer', [session]);
    const otherSession = 'unrelated';
    const other = { ...makeAskMessage('answered', { answers: { q1: 'Other' } }), sessionId: otherSession };
    store.setMessages(otherSession, [other]);
    const inserted = scenario.endsWith('-synthetic') || scenario === 'updated insert';
    const closing = scenario.startsWith('close-');
    const question = closing ? makeAsyncQuestion() : regularQuestion();
    const pending = makeAskMessage('pending', closing ? {} : { questions });
    if (!inserted) store.setMessages(SESSION_ID, [pending]);
    store.setPendingInteractions(SESSION_ID, [question], { deviceId: DEVICE_ID });
    const result = Promise.withResolvers<{ accepted: boolean }>();
    makerMocks.resolveInteraction.mockReturnValueOnce(result.promise);
    makerMocks.getPendingInteractions.mockRejectedValueOnce(new Error('offline'));
    await act(async () => root.render(<Harness />));
    if (!closing) await click('interaction.ask.option.2');
    await click(closing ? 'interaction.ask.closeButton' : 'interaction.ask.submitButton');
    expect(currentAnswer()).toMatchObject(closing ? { status: 'cancelled' } : { status: 'answered', answers: { q1: 'Beta' } });
    const revised = makeAskMessage('pending', { questions, revision: 4 });
    await act(async () => {
      if (scenario === 'desktop answer') pushDesktopAnswer();
      if (scenario === 'updated page' || scenario === 'old device page') {
        const deviceId = scenario === 'old device page' ? 'old' : DEVICE_ID;
        store.setLatestMessageWindow(SESSION_ID, [{ ...revised, rowid: 4 }], { moreBeyondWindow: false, deviceId });
      } else if (scenario.startsWith('updated')) store.setMessages(SESSION_ID, [revised]);
      if (scenario === 'archived') store.applySessionPatch(DEVICE_ID, SESSION_ID, { status: 'archived' });
      else if (scenario === 'device changed') {
        store.setDeviceSessions(DEVICE_ID, 'Computer', []);
        store.setDeviceSessions('other', 'Other', [session]);
      } else store.markDeviceOffline(scenario === 'other device' ? 'other' : DEVICE_ID);
    });
    expect(store.getVisiblePendingInteractions(SESSION_ID)).toEqual([]);
    if (scenario === 'other device') expect(currentAnswer()).toMatchObject({ answers: { q1: 'Beta' } });
    else if (scenario === 'desktop answer') expect(currentAnswer()).toMatchObject({ answers: { q1: 'Alpha' } });
    else if (scenario.startsWith('updated')) expect(currentAnswer()).toEqual(revised.content);
    else if (scenario === 'archived' || inserted) expect(currentAnswer()).toBeUndefined();
    else expect(currentAnswer()).toEqual(pending.content);
    const reconnect = scenario.endsWith('-reject') || scenario.endsWith('-synthetic') || scenario === 'regular-error';
    const replacement = makeAskMessage('answered', { answers: { q1: 'New computer' } });
    await act(async () => {
      if (reconnect) {
        store.setDeviceSessions(DEVICE_ID, 'Computer', [session]);
        store.setPendingInteractions(SESSION_ID, [question], { deviceId: DEVICE_ID });
      } else if (scenario === 'device changed') {
        store.setMessages(SESSION_ID, [replacement]);
        store.setPendingInteractions(SESSION_ID, [question], { deviceId: 'other' });
      }
      if (scenario === 'regular-error') result.reject(new Error('device disconnected'));
      else result.resolve({ accepted: scenario === 'other device' });
    });
    if (reconnect) {
      expect(store.getVisiblePendingInteractions(SESSION_ID)).toEqual([question]);
      expect(currentAnswer()).toEqual(inserted ? undefined : pending.content);
    }
    if (scenario === 'device changed') expect(currentAnswer()).toEqual(replacement.content);
    expect(store.getMessages(otherSession)).toEqual([other]);
    expect(makerMocks.resolveInteraction).toHaveBeenCalledOnce();
    expect(makerMocks.getPendingInteractions).not.toHaveBeenCalled();
  });

  it.each(['missing', 'answered', 'late old answer'])('uses only the current computer page to confirm a question (%s)', async result => {
    const previous = 'desktop-old';
    remoteSessionStore.setDeviceSessions(previous, 'Previous computer', [session]);
    const authority = remoteSessionStore.enterSessionMessageDetail(SESSION_ID);
    const oldAnswer = makeAskMessage('answered', { answers: { q1: 'Previous answer' } });
    const page = Array.from({ length: 80 }, (_, i): RemoteMessage => ({
      id: `msg-${i}`, clientId: `client-${i}`, sessionId: SESSION_ID,
      role: 'user', content: 'Later message', toolUseId: null, agentMeta: null,
      createdAt: new Date(Date.parse(oldAnswer.createdAt) + i + 1).toISOString(),
    }));
    remoteSessionStore.setMessages(SESSION_ID, [oldAnswer, ...page]);
    remoteSessionStore.setDeviceSessions(previous, 'Previous computer', []);
    remoteSessionStore.setDeviceSessions(DEVICE_ID, 'Current computer', [session]);
    const question = makeAsyncQuestion();
    remoteSessionStore.setPendingInteractions(SESSION_ID, [question], { deviceId: DEVICE_ID });
    await act(async () => root.render(<Harness />));
    await typeInto('interaction.ask.textInput', 'Current draft');
    expect(readAskUserDraft(REQUEST_ID)?.customInput).toBe('Current draft');

    await act(async () => {
      const fromPrevious = result === 'late old answer';
      const answer = fromPrevious ? oldAnswer : makeAskMessage('answered', { answers: { q1: 'Current answer' } });
      const rows = result === 'missing' ? page : [answer, ...page];
      const deviceId = fromPrevious ? previous : DEVICE_ID;
      expect(remoteSessionStore.setLatestMessageWindow(SESSION_ID, rows, { moreBeyondWindow: true, authority, deviceId })).toBe(true);
      remoteSessionStore.setPendingInteractions(SESSION_ID, [question], { deviceId: DEVICE_ID });
    });

    if (result === 'answered') {
      expect(remoteSessionStore.getVisiblePendingInteractions(SESSION_ID)).toEqual([]);
      expect(readAskUserDraft(REQUEST_ID)).toBeNull();
      expect(currentAnswer()).toMatchObject({ answers: { q1: 'Current answer' } });
    } else {
      expect(currentAnswer()).toMatchObject({ answers: { q1: 'Previous answer' } });
      expect.soft(remoteSessionStore.getVisiblePendingInteractions(SESSION_ID)).toEqual([
        { ...question, retainedDraft: true },
      ]);
      expect(readAskUserDraft(REQUEST_ID)?.customInput).toBe('Current draft');
    }
  });

  it.each(['accepted', 'rejected', 'no receipt'])('uses the current computer reply over a cached answer (%s)', async result => {
    remoteSessionStore.setDeviceSessions('desktop-old', 'Previous computer', [session]);
    remoteSessionStore.enterSessionMessageDetail(SESSION_ID);
    remoteSessionStore.setMessages(SESSION_ID, [makeAskMessage('answered', { answers: { q1: 'Old answer' } })]);
    remoteSessionStore.setDeviceSessions('desktop-old', 'Previous computer', []);
    remoteSessionStore.setDeviceSessions(DEVICE_ID, 'Current computer', [session]);
    remoteSessionStore.setPendingInteractions(SESSION_ID, [makeAsyncQuestion()], { deviceId: DEVICE_ID });
    await act(async () => root.render(<Harness />));
    await typeInto('interaction.ask.textInput', 'New answer');
    expect(currentAnswer()).toMatchObject({ answers: { q1: 'Old answer' } });
    expect(readAskUserDraft(REQUEST_ID)?.customInput).toBe('New answer');

    if (result === 'no receipt') makerMocks.resolveInteraction.mockRejectedValueOnce(new Error('lost receipt'));
    else makerMocks.resolveInteraction.mockResolvedValueOnce({ accepted: result === 'accepted' });
    makerMocks.aroundMessagesByClientId.mockResolvedValueOnce([
      makeAskMessage('answered', { answers: { q1: 'Computer answer' } }),
    ]);
    await click('interaction.ask.submitButton');

    expect(makerMocks.resolveInteraction).toHaveBeenCalledTimes(1);
    expect(makerMocks.aroundMessagesByClientId).toHaveBeenCalledTimes(result === 'accepted' ? 0 : 1);
    expect(remoteSessionStore.getVisiblePendingInteractions(SESSION_ID)).toEqual([]);
    expect(readAskUserDraft(REQUEST_ID)).toBeNull();
    expect(currentAnswer()).toMatchObject({
      status: 'answered', answers: { q1: result === 'accepted' ? 'New answer' : 'Computer answer' },
    });
  });

  it('does not treat a cached history prefix as a fresh answer', async () => {
    remoteSessionStore.setDeviceSessions(DEVICE_ID, 'Computer', [session]);
    const answer = { type: 'messages' as const, key: 'answer', messages: [
      makeAskMessage('answered', { answers: { q1: 'Cached answer' } }),
    ] };
    const tail = { type: 'messages' as const, key: 'tail', messages: [{
      ...makeAskMessage('pending'), role: 'user' as const, id: 'later', clientId: 'later', content: 'Later',
      createdAt: '2026-12-27T08:01:00.000Z',
    }] };
    let includeAnswer = false;
    const reader = {
      readHistoryView: vi.fn(async () => ({
        version: 1 as const, hasMore: !includeAnswer, nextCursor: includeAnswer ? null : 'before',
        items: includeAnswer ? [answer, tail] : [tail],
      })),
      readWorkDetails: vi.fn(async () => ({ version: 1 as const, messages: [], hasMore: false, nextCursor: null })),
      setHistoryExpanded: vi.fn(async () => undefined),
    };
    const entry = getRemoteHistoryView(DEVICE_ID, SESSION_ID, reader);
    await entry.view.restoreCachedView(async () => ({
      ...entry.view.getSnapshot(), ready: true, items: [answer, tail],
    }));
    const unmountView = mountRemoteHistoryView(entry, reader, true);
    try {
      remoteSessionStore.setPendingInteractions(SESSION_ID, [makeAsyncQuestion()], { deviceId: DEVICE_ID });
      await act(async () => root.render(<Harness />));
      await typeInto('interaction.ask.textInput', 'Current draft');
      await act(async () => { await entry.view.refresh(false, 'tail-only'); });
      expect(entry.view.getSnapshot().items).toHaveLength(2);
      expect.soft(remoteSessionStore.getVisiblePendingInteractions(SESSION_ID)).toHaveLength(1);
      expect(readAskUserDraft(REQUEST_ID)?.customInput).toBe('Current draft');
      includeAnswer = true;
      await act(async () => { await entry.view.refresh(false, 'with-answer'); });
      expect(remoteSessionStore.getVisiblePendingInteractions(SESSION_ID)).toEqual([]);
      expect(readAskUserDraft(REQUEST_ID)).toBeNull();
    } finally {
      unmountView();
    }
  });

  it.each(['send', 'close all'])('keeps protected drafts when the previous computer replies to %s', async action => {
    remoteSessionStore.setDeviceSessions(DEVICE_ID, 'Computer', [session]);
    const question = makeAsyncQuestion();
    remoteSessionStore.setPendingInteractions(SESSION_ID, [question], { deviceId: DEVICE_ID });
    await act(async () => root.render(<Harness />));
    await typeInto('interaction.ask.textInput', 'Current draft');
    if (action === 'close all') {
      await act(async () => remoteSessionStore.protectAsyncQuestion(SESSION_ID, makeAsyncQuestion({
        persistId: 'ask-row-2', request: { ...question.request, requestId: 'ask-2' },
      })));
    }
    makerMocks.resolveInteraction.mockImplementationOnce(async () => {
      remoteSessionStore.setDeviceSessions(DEVICE_ID, 'Computer', []);
      remoteSessionStore.setDeviceSessions('desktop-new', 'Current computer', [session]);
      remoteSessionStore.setPendingInteractions(SESSION_ID, [question], { deviceId: 'desktop-new' });
      return { accepted: true };
    });
    await click(action === 'send' ? 'interaction.ask.submitButton' : 'interaction.queueOverview.closeAll');
    expect.soft(makerMocks.resolveInteraction).toHaveBeenCalledTimes(1);
    expect.soft(remoteSessionStore.getVisiblePendingInteractions(SESSION_ID)[0]?.request.requestId).toBe(REQUEST_ID);
    expect(readAskUserDraft(REQUEST_ID)?.customInput).toBe('Current draft');
  });

  async function startBulkClose(revision?: number) {
    const second = (): PendingInteraction => ({
      persistId: 'row-b',
      request: {
        kind: 'ask_user_question', delivery: 'async', requestId: 'ask-b',
        ...(revision === undefined ? {} : { revision }),
        questions: [{ id: 'b', question: 'Second question?' }],
      },
    });
    const added = makeAsyncQuestion({ persistId: 'row-c', request: { ...second().request, requestId: 'ask-c' } });
    const visible = () => remoteSessionStore.getVisiblePendingInteractions(SESSION_ID);
    const submitted = () => makerMocks.resolveInteraction.mock.calls.map(([id]) => id);
    remoteSessionStore.setDeviceSessions(DEVICE_ID, 'Computer', [session]);
    remoteSessionStore.setPendingInteractions(SESSION_ID, [makeAsyncQuestion(), second()], { deviceId: DEVICE_ID });
    await act(async () => root.render(<Harness />));
    const original = visible()[1];
    let complete!: (outcome: { accepted: boolean } | Error) => void;
    const first = new Promise<{ accepted: boolean }>((resolve, reject) => {
      complete = outcome => { if (outcome instanceof Error) reject(outcome); else resolve(outcome); };
    });
    makerMocks.resolveInteraction.mockReturnValueOnce(first).mockResolvedValue({ accepted: true });
    await click('interaction.queueOverview.closeAll');
    expect(submitted()).toEqual([REQUEST_ID]);
    expect(visible()).toEqual([original]);
    const refresh = async (items: PendingInteraction[]) => {
      await act(async () => remoteSessionStore.setPendingInteractions(SESSION_ID, [...items, added], { deviceId: DEVICE_ID }));
    };
    return {
      original, second, added, visible, submitted, refresh,
      settle: async (outcome: { accepted: boolean } | Error) => act(async () => complete(outcome)),
      finish: async () => act(async () => complete({ accepted: true })),
    };
  }

  it.each([
    ['rebuilt', 'revision'], ['rebuilt', 'resolved'],
    ['original', 'revision'], ['original', 'resolved'],
    ['single', 'revision'], ['single', 'resolved'],
    ['single', 'unchanged'], ['single', 'reconnect'], ['single', 'closed'],
    ['single', 'device'], ['single', 'accepted'], ['single', 'snapshot'],
  ] as const)('settles a %s question after %s while closing', async (path, event) => {
    const single = path === 'single';
    const requestId = single ? REQUEST_ID : 'ask-b';
    const visible = () => remoteSessionStore.getVisiblePendingInteractions(SESSION_ID)
      .find(item => item.request.requestId === requestId);
    const batch = single ? undefined : await startBulkClose(3);
    if (batch) {
      if (path === 'rebuilt') await batch.refresh([batch.second()]);
      expect(visible() === batch.original).toBe(path === 'original');
    } else {
      remoteSessionStore.setDeviceSessions(DEVICE_ID, 'Computer', [session]);
      const item = makeAsyncQuestion();
      item.request.revision = 3;
      remoteSessionStore.setPendingInteractions(SESSION_ID, [item], { deviceId: DEVICE_ID });
      await act(async () => root.render(<Harness />));
    }
    const original = visible()!;
    const updated = { ...original, request: { ...original.request, revision: 4,
      questions: [{ id: 'new', question: 'Revised question?' }] } };
    let finish!: () => void;
    makerMocks.resolveInteraction.mockReturnValueOnce(new Promise(resolve => {
      finish = () => resolve({ accepted: event === 'accepted' });
    }));
    if (batch) await batch.finish();
    else await click('interaction.ask.closeButton');
    expect(makerMocks.resolveInteraction.mock.calls.map(([id]) => id)).toEqual(single ? [requestId] : [REQUEST_ID, requestId]);
    expect(visible()).toBeUndefined();
    await act(async () => {
      if (event === 'resolved') {
        remoteSessionStore.applyRemotePushPayload(DEVICE_ID, 'maker:interaction-dismissed', {
          sessionId: SESSION_ID, requestId, reason: 'resolved',
        });
      } else if (event === 'snapshot') {
        remoteSessionStore.setPendingInteractions(SESSION_ID, [updated], { deviceId: DEVICE_ID });
      } else if (event !== 'unchanged') {
        remoteSessionStore.applyRemotePushPayload(DEVICE_ID, 'maker:interaction-request', {
          sessionId: SESSION_ID, ...updated,
        });
        remoteSessionStore.setPendingInteractions(SESSION_ID, [original], { deviceId: DEVICE_ID });
      }
    });
    expect(visible()).toBeUndefined();
    await act(async () => {
      if (event === 'reconnect') {
        remoteSessionStore.markDeviceOffline(DEVICE_ID);
        remoteSessionStore.setDeviceSessions(DEVICE_ID, 'Computer', [session]);
        remoteSessionStore.setPendingInteractions(SESSION_ID, [], { deviceId: DEVICE_ID });
      } else if (event === 'closed') {
        remoteSessionStore.applySessionPatch(DEVICE_ID, SESSION_ID, { status: 'archived' });
      } else if (event === 'device') {
        remoteSessionStore.setDeviceSessions(DEVICE_ID, 'Computer', []);
        remoteSessionStore.setDeviceSessions('other', 'Other', [session]);
        remoteSessionStore.setPendingInteractions(SESSION_ID, [], { deviceId: 'other' });
      }
      finish();
    });
    if (event === 'revision' || event === 'snapshot') expect(visible()).toEqual(updated);
    else if (event === 'unchanged') expect(visible()).toBe(original);
    else expect(visible()).toBeUndefined();
    expect(makerMocks.getPendingInteractions).not.toHaveBeenCalled();
  });

  it.each(['no revision', 'same revision', 'reordered keys', 'rejected'])(
    'closes a rebuilt ordinary question in the original batch (%s)', async scenario => {
      const batch = await startBulkClose(scenario === 'no revision' ? undefined : 7);
      const rebuilt = batch.second();
      if (scenario === 'reordered keys') rebuilt.request = Object.fromEntries(Object.entries(rebuilt.request).reverse());
      await batch.refresh([rebuilt]);
      expect(batch.visible()[0]).toBe(rebuilt);
      expect(rebuilt).not.toBe(batch.original);
      expect(rebuilt).toStrictEqual(batch.original);
      if (scenario === 'rejected') makerMocks.resolveInteraction.mockResolvedValueOnce({ accepted: false });
      await batch.finish();
      expect(batch.submitted()).toEqual([REQUEST_ID, 'ask-b']);
      if (scenario === 'rejected') {
        expect(batch.visible().find(item => item.request.requestId === 'ask-b')).toBe(rebuilt);
        expect(onError).toHaveBeenLastCalledWith(expect.any(String));
      } else {
        expect(batch.visible()).toEqual([batch.added]);
        expect(onError.mock.calls).toEqual([[null]]);
      }
    },
  );

  it.each(['content', 'revision', 'row', 'editing', 'handled', 'device'])(
    'leaves a replacement out of the original batch (%s)', async scenario => {
      const batch = await startBulkClose(7);
      const replacement = batch.second();
      if (scenario === 'content') replacement.request.questions = [{ id: 'b', question: 'Changed question?' }];
      if (scenario === 'revision') replacement.request.revision = 8;
      if (scenario === 'row') replacement.persistId = 'another-row';
      if (scenario === 'device') {
        await act(async () => {
          remoteSessionStore.setDeviceSessions(DEVICE_ID, 'Computer', []);
          remoteSessionStore.setDeviceSessions('desktop-new', 'New computer', [session]);
          remoteSessionStore.setPendingInteractions(SESSION_ID, [replacement], { deviceId: 'desktop-new' });
        });
      } else {
        await batch.refresh(scenario === 'handled' ? [] : [replacement]);
      }
      if (scenario === 'editing') await typeInto('interaction.ask.textInput', 'Keep my answer');
      const before = batch.visible();
      if (scenario === 'handled') expect(before).toEqual([batch.added]);
      else if (scenario === 'editing') expect(before[0].retainedDraft).toBe(true);
      else expect(before[0]).toBe(replacement);
      await batch.finish();
      expect(batch.submitted()).toEqual([REQUEST_ID]);
      expect(batch.visible()).toEqual(before);
      expect(onError.mock.calls).toEqual([[null]]);
      if (scenario === 'editing') expect(readAskUserDraft('ask-b')?.customInput).toBe('Keep my answer');
    },
  );

  it.each([
    'before second', 'before second untouched', 'second accepted', 'second rejected', 'second disconnected',
    'same device', 'same device rejected',
  ])(
    'closes a mixed queue only on the original computer (%s)', async timing => {
      const first = makeAsyncQuestion();
      const second = makeAsyncQuestion({
        persistId: 'ask-row-2', request: { ...first.request, requestId: 'ask-2' },
      });
      const cards = () => remoteSessionStore.getVisiblePendingInteractions(SESSION_ID);
      remoteSessionStore.setDeviceSessions(DEVICE_ID, 'Computer', [session]);
      remoteSessionStore.setPendingInteractions(SESSION_ID, [first, second], { deviceId: DEVICE_ID });
      await act(async () => root.render(<Harness />));
      await typeInto('interaction.ask.textInput', 'First draft');
      expect(cards().map(item => !!item.retainedDraft)).toEqual([true, false]);

      let release!: (receipt: { accepted: boolean }) => void;
      const pending = new Promise<{ accepted: boolean }>(resolve => { release = resolve; });
      const firstPending = timing.startsWith('before second');
      const changedDevice = !timing.startsWith('same device');
      const editSecond = changedDevice && timing !== 'before second untouched';
      makerMocks.resolveInteraction
        .mockResolvedValueOnce(firstPending ? pending : { accepted: true })
        .mockImplementationOnce(async () => {
          if (firstPending) return { accepted: true };
          const receipt = await pending;
          if (timing === 'second disconnected') throw new Error('NOT_CONNECTED');
          return receipt;
        });
      await click('interaction.queueOverview.closeAll');
      const sent = firstPending ? 1 : 2;
      expect(makerMocks.resolveInteraction).toHaveBeenCalledTimes(sent);
      if (changedDevice) {
        await act(async () => {
          remoteSessionStore.setDeviceSessions(DEVICE_ID, 'Computer', []);
          remoteSessionStore.setDeviceSessions('desktop-new', 'Current computer', [session]);
          remoteSessionStore.setPendingInteractions(SESSION_ID, [first, second], { deviceId: 'desktop-new' });
          root.render(<Harness key="new" deviceId="desktop-new" activeRequestId="ask-2" />);
        });
        expect(cards().map(item => item.request.requestId)).toEqual([REQUEST_ID, 'ask-2']);
        if (editSecond) {
          await typeInto('interaction.ask.textInput', 'Draft on new computer');
          expect(readAskUserDraft('ask-2')?.customInput).toBe('Draft on new computer');
        }
      }
      vi.useFakeTimers();
      try {
        await act(async () => {
          release({ accepted: !timing.endsWith('rejected') });
          await vi.advanceTimersByTimeAsync(3_000);
        });
      } finally {
        vi.useRealTimers();
      }
      expect.soft(makerMocks.resolveInteraction).toHaveBeenCalledTimes(sent);
      if (!changedDevice) {
        expect(cards()).toEqual(timing === 'same device' ? [] : [second]);
        return;
      }
      if (editSecond) expect.soft(readAskUserDraft('ask-2')?.customInput).toBe('Draft on new computer');
      expect(cards().map(item => item.request.requestId)).toContain('ask-2');
      expect(makerMocks.getPendingInteractions).not.toHaveBeenCalled();
      expect(onError).not.toHaveBeenCalledWith(expect.any(String));
    },
  );

  it.each(['previous', 'current'])('handles a late answered history page from the %s computer', async source => {
    const deviceId = source === 'previous' ? 'desktop-old' : DEVICE_ID;
    remoteSessionStore.setDeviceSessions(deviceId, 'Computer', [session]);
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    const reader = {
      readHistoryView: vi.fn(async () => {
        await pending;
        return {
          version: 1 as const, hasMore: false, nextCursor: null,
          items: [{ type: 'messages' as const, key: 'chunk-1',
            messages: [makeAskMessage('answered', { answers: { q1: 'Desktop answer' } })] }],
        };
      }),
      readWorkDetails: vi.fn(async () => ({ version: 1 as const, messages: [], hasMore: false, nextCursor: null })),
      setHistoryExpanded: vi.fn(async () => undefined),
    };
    const entry = getRemoteHistoryView(deviceId, SESSION_ID, reader);
    const unmountView = mountRemoteHistoryView(entry, reader, true);
    try {
      const reading = entry.view.refresh(false, 'before-edit');
      await vi.waitFor(() => expect(reader.readHistoryView).toHaveBeenCalled());
      if (deviceId !== DEVICE_ID) {
        remoteSessionStore.setDeviceSessions(deviceId, 'Computer', []);
        remoteSessionStore.setDeviceSessions(DEVICE_ID, 'Current computer', [session]);
      }
      expect(remoteSessionStore.getSessionDeviceId(SESSION_ID)).toBe(DEVICE_ID);
      remoteSessionStore.setPendingInteractions(SESSION_ID, [makeAsyncQuestion()], { deviceId: DEVICE_ID });
      await act(async () => root.render(<Harness />));
      await typeInto('interaction.ask.textInput', 'Current draft');
      await act(async () => remoteSessionStore.setPendingInteractions(SESSION_ID, [], { deviceId: DEVICE_ID }));
      expect(remoteSessionStore.getVisiblePendingInteractions(SESSION_ID)).toHaveLength(1);
      expect(readAskUserDraft(REQUEST_ID)?.customInput).toBe('Current draft');

      await act(async () => { release(); await reading; });
      expect(entry.view.getSnapshot().ready).toBe(true);
      const cards = remoteSessionStore.getVisiblePendingInteractions(SESSION_ID);
      if (source === 'previous') {
        expect.soft(cards).toHaveLength(1);
        expect(readAskUserDraft(REQUEST_ID)?.customInput).toBe('Current draft');
      } else {
        expect(cards).toEqual([]);
        expect(readAskUserDraft(REQUEST_ID)).toBeNull();
      }
    } finally {
      release();
      unmountView();
    }
  });

  it('does not overwrite desktop answer when closing a stale retained card', async () => {
    const desktopAnsweredRow = makeAskMessage('answered', {
      answers: { q1: 'Desktop authoritative answer' },
    });
    remoteSessionStore.setMessages(SESSION_ID, [makeAskMessage('pending')]);
    remoteSessionStore.setPendingInteractions(SESSION_ID, [makeAsyncQuestion()], { deviceId: DEVICE_ID });
    await act(async () => root.render(<Harness />));
    await typeInto('interaction.ask.textInput', 'Stale draft');
    await act(async () => {
      remoteSessionStore.setPendingInteractions(SESSION_ID, [], { deviceId: DEVICE_ID });
    });

    makerMocks.resolveInteraction.mockResolvedValueOnce({ accepted: false });
    makerMocks.aroundMessagesByClientId.mockResolvedValueOnce([desktopAnsweredRow]);

    await click('interaction.ask.closeButton');

    expect(remoteSessionStore.getVisiblePendingInteractions(SESSION_ID)).toEqual([]);
    const askRow = remoteSessionStore.getMessages(SESSION_ID).find((m) => m.clientId === PERSIST_ID);
    expect(askRow?.content).toMatchObject({
      requestId: REQUEST_ID,
      status: 'answered',
      answers: { q1: 'Desktop authoritative answer' },
    });
  });

  it('does not overwrite desktop answer when submitting a stale retained card', async () => {
    const desktopAnsweredRow = makeAskMessage('answered', {
      answers: { q1: 'Desktop answer A' },
    });
    remoteSessionStore.setMessages(SESSION_ID, [makeAskMessage('pending')]);
    remoteSessionStore.setPendingInteractions(SESSION_ID, [makeAsyncQuestion()], { deviceId: DEVICE_ID });
    await act(async () => root.render(<Harness />));
    await typeInto('interaction.ask.textInput', 'Mobile answer B');
    await act(async () => {
      remoteSessionStore.setPendingInteractions(SESSION_ID, [], { deviceId: DEVICE_ID });
    });

    makerMocks.resolveInteraction.mockResolvedValueOnce({ accepted: false });
    makerMocks.aroundMessagesByClientId.mockResolvedValueOnce([desktopAnsweredRow]);

    await click('interaction.ask.submitButton');

    expect(remoteSessionStore.getVisiblePendingInteractions(SESSION_ID)).toEqual([]);
    const askRow = remoteSessionStore.getMessages(SESSION_ID).find((m) => m.clientId === PERSIST_ID);
    expect(askRow?.content).toMatchObject({
      requestId: REQUEST_ID,
      status: 'answered',
      answers: { q1: 'Desktop answer A' },
    });
  });

  it('still allows normal submit after reconnect when desktop did not answer', async () => {
    remoteSessionStore.setMessages(SESSION_ID, [makeAskMessage('pending')]);
    remoteSessionStore.setPendingInteractions(SESSION_ID, [makeAsyncQuestion()], { deviceId: DEVICE_ID });
    await act(async () => root.render(<Harness />));
    await typeInto('interaction.ask.textInput', 'Mobile real answer');

    await act(async () => {
      remoteSessionStore.markDeviceOffline(DEVICE_ID);
      remoteSessionStore.setLatestMessageWindow(SESSION_ID, [makeAskMessage('pending')]);
      remoteSessionStore.setPendingInteractions(SESSION_ID, [makeAsyncQuestion()], { deviceId: DEVICE_ID });
    });

    expect(remoteSessionStore.getVisiblePendingInteractions(SESSION_ID)).toHaveLength(1);
    makerMocks.resolveInteraction.mockResolvedValueOnce({ accepted: true });

    await click('interaction.ask.submitButton');

    expect(makerMocks.resolveInteraction).toHaveBeenCalledWith(REQUEST_ID, {
      kind: 'ask_user_question',
      answers: { q1: 'Mobile real answer' },
    });
    expect(remoteSessionStore.getVisiblePendingInteractions(SESSION_ID)).toEqual([]);
    const askRow = remoteSessionStore.getMessages(SESSION_ID).find((m) => m.clientId === PERSIST_ID);
    expect(askRow?.content).toMatchObject({
      requestId: REQUEST_ID,
      status: 'answered',
      answers: { q1: 'Mobile real answer' },
    });
  });

  it('closes all stale retained async questions without overwriting desktop answers', async () => {
    const answeredItem = makeAsyncQuestion();
    const secondItem: PendingInteraction = {
      persistId: 'ask-row-2',
      request: {
        kind: 'ask_user_question',
        requestId: 'ask-async-2',
        delivery: 'async',
        questions: [{ id: 'q2', question: 'Second question?' }],
      },
    };
    const desktopAnsweredRow = makeAskMessage('answered', { answers: { q1: 'Desktop kept answer' } });
    remoteSessionStore.setMessages(SESSION_ID, [desktopAnsweredRow]);
    remoteSessionStore.protectAsyncQuestion(SESSION_ID, answeredItem);
    remoteSessionStore.protectAsyncQuestion(SESSION_ID, secondItem);
    await act(async () => root.render(<Harness />));

    makerMocks.resolveInteraction
      .mockResolvedValueOnce({ accepted: false })
      .mockResolvedValueOnce({ accepted: true });
    makerMocks.aroundMessagesByClientId.mockResolvedValueOnce([desktopAnsweredRow]);

    await click('interaction.queueOverview.closeAll');

    expect(onError).toHaveBeenLastCalledWith(null);
    expect(remoteSessionStore.getVisiblePendingInteractions(SESSION_ID)).toEqual([]);
    const askRow = remoteSessionStore.getMessages(SESSION_ID).find((m) => m.clientId === PERSIST_ID);
    expect(askRow?.content).toMatchObject({
      requestId: REQUEST_ID,
      status: 'answered',
      answers: { q1: 'Desktop kept answer' },
    });
  });

  it('never overwrites an answered ask_user row optimistically', () => {
    const item = makeAsyncQuestion();
    const answeredRow = makeAskMessage('answered', { answers: { q1: 'Desktop final' } });
    remoteSessionStore.setMessages(SESSION_ID, [answeredRow]);

    remoteSessionStore.applyOptimisticInteractionResolution(SESSION_ID, REQUEST_ID, item, {
      kind: 'ask_user_question',
      answers: {},
    });
    remoteSessionStore.applyOptimisticInteractionResolution(SESSION_ID, REQUEST_ID, item, {
      kind: 'ask_user_question',
      answers: { q1: 'Stale override' },
    });
    const askRow = remoteSessionStore.getMessages(SESSION_ID).find((m) => m.clientId === PERSIST_ID);
    expect(askRow?.content).toMatchObject({
      requestId: REQUEST_ID,
      status: 'answered',
      answers: { q1: 'Desktop final' },
    });
  });

  it('does not leak discarded draft into composer when closing a card with push arriving before receipt', async () => {
    remoteSessionStore.setMessages(SESSION_ID, [makeAskMessage('pending')]);
    remoteSessionStore.setPendingInteractions(SESSION_ID, [makeAsyncQuestion()], { deviceId: DEVICE_ID });
    await act(async () => root.render(<Harness />));
    await typeInto('interaction.ask.textInput', 'Thrown away on close');

    makerMocks.resolveInteraction.mockImplementationOnce(async (_id: string, decision: unknown) => {
      remoteSessionStore.applyRemotePushPayload(DEVICE_ID, 'maker:interaction-dismissed', {
        sessionId: SESSION_ID,
        requestId: REQUEST_ID,
        reason: 'resolved',
        decision,
      });
      return { accepted: true };
    });

    await click('interaction.ask.closeButton');

    expect(remoteSessionStore.getVisiblePendingInteractions(SESSION_ID)).toEqual([]);
    expect(readAskUserDraft(REQUEST_ID)).toBeNull();
    expect(readComposerDraftSync(SESSION_ID)).toBeNull();
  });

  it('does not duplicate reverse-tapped multi-select answer into composer after lost receipt and reconnect', async () => {
    const multiItem = makeAsyncQuestion({
      request: {
        kind: 'ask_user_question',
        requestId: REQUEST_ID,
        delivery: 'async',
        questions: [{
          id: 'q1',
          question: 'Pick environments',
          multiSelect: true,
          options: [{ label: 'Alpha' }, { label: 'Beta' }],
        }],
      },
    });
    remoteSessionStore.setMessages(SESSION_ID, [makeAskMessage('pending')]);
    remoteSessionStore.setPendingInteractions(SESSION_ID, [multiItem], { deviceId: DEVICE_ID });
    await act(async () => root.render(<Harness />));

    await click('interaction.ask.option.2');
    await click('interaction.ask.option.1');

    let submittedAnswers: Record<string, string> = {};
    makerMocks.resolveInteraction.mockImplementationOnce(async (_id: string, decision: { answers: Record<string, string> }) => {
      submittedAnswers = decision.answers;
      throw new Error('receipt lost');
    });
    makerMocks.aroundMessagesByClientId.mockRejectedValueOnce(new Error('offline'));

    await click('interaction.ask.submitButton');
    expect(submittedAnswers).toEqual({ q1: JSON.stringify(['Alpha', 'Beta']) });

    await act(async () => {
      remoteSessionStore.setLatestMessageWindow(SESSION_ID, [
        makeAskMessage('answered', { answers: submittedAnswers }),
      ]);
      remoteSessionStore.setPendingInteractions(SESSION_ID, [], { deviceId: DEVICE_ID });
    });

    expect(remoteSessionStore.getVisiblePendingInteractions(SESSION_ID)).toEqual([]);
    expect(readAskUserDraft(REQUEST_ID)).toBeNull();
    expect(readComposerDraftSync(SESSION_ID)).toBeNull();
  });

  it('leaves existing composer draft untouched when reconciling a desktop-answered question', async () => {
    saveComposerDraft(SESSION_ID, 'Existing composer draft');
    saveComposerDocumentDraft(SESSION_ID, textComposerDocument('Existing composer draft'));
    remoteSessionStore.setMessages(SESSION_ID, [makeAskMessage('pending')]);
    remoteSessionStore.setPendingInteractions(SESSION_ID, [makeAsyncQuestion()], { deviceId: DEVICE_ID });
    await act(async () => root.render(<Harness />));
    await typeInto('interaction.ask.textInput', 'Card draft');

    await act(async () => {
      remoteSessionStore.setLatestMessageWindow(SESSION_ID, [
        makeAskMessage('answered', { answers: { q1: 'Desktop answered' } }),
      ]);
      remoteSessionStore.setPendingInteractions(SESSION_ID, [], { deviceId: DEVICE_ID });
    });

    expect(remoteSessionStore.getVisiblePendingInteractions(SESSION_ID)).toEqual([]);
    expect(readComposerDraftSync(SESSION_ID)).toBe('Existing composer draft');
  });
  it.each(['timeout', 'accepted:false'] as const)(
    'continues closing after a withdrawn question ends with %s', async outcome => {
      const batch = await startBulkClose();
      makerMocks.getPendingInteractions.mockResolvedValue([]);
      await act(async () => {
        remoteSessionStore.applyRemotePushPayload(DEVICE_ID, 'maker:interaction-dismissed', {
          sessionId: SESSION_ID, requestId: REQUEST_ID, reason: 'question_withdrawn', withdrawalReason: 'Withdrawn on computer',
        });
      });
      await batch.settle(outcome === 'timeout' ? new Error('invoke timeout') : { accepted: false });
      expect(batch.submitted()).toEqual([REQUEST_ID, 'ask-b']);
      expect(batch.visible()).toEqual([]);
      expect(onError.mock.calls).toEqual([[null]]);
      expect(makerMocks.getPendingInteractions).not.toHaveBeenCalled();
    },
  );

  it.each(['switch', 'disconnect'] as const)(
    'stops the batch without closing the next question when the source changes (%s)', async mode => {
      const batch = await startBulkClose();
      makerMocks.getPendingInteractions.mockResolvedValue([]);
      if (mode === 'switch') {
        await act(async () => {
          remoteSessionStore.setDeviceSessions(DEVICE_ID, 'Computer', []);
          remoteSessionStore.setDeviceSessions('desktop-new', 'Current computer', [session]);
          remoteSessionStore.setPendingInteractions(SESSION_ID, [makeAsyncQuestion(), batch.second()], { deviceId: 'desktop-new' });
          root.render(<Harness key="new" deviceId="desktop-new" activeRequestId="ask-b" />);
        });
      } else {
        await act(async () => { remoteSessionStore.markDeviceOffline(DEVICE_ID); });
      }
      await batch.settle(mode === 'switch' ? { accepted: true } : new Error('invoke timeout'));
      expect(batch.submitted()).toEqual([REQUEST_ID]);
      expect(onError).not.toHaveBeenCalledWith(expect.any(String));
      if (mode === 'switch') {
        expect(remoteSessionStore.getVisiblePendingInteractions(SESSION_ID, 'desktop-new').map(item => item.request.requestId))
          .toEqual([REQUEST_ID, 'ask-b']);
      } else {
        expect(batch.visible()).toEqual([]);
      }
    },
  );

  it('does not resume an old batch after a withdrawn question goes offline and reconnects', async () => {
    const batch = await startBulkClose();
    makerMocks.getPendingInteractions.mockResolvedValue([]);
    await act(async () => {
      remoteSessionStore.applyRemotePushPayload(DEVICE_ID, 'maker:interaction-dismissed', {
        sessionId: SESSION_ID, requestId: REQUEST_ID, reason: 'question_withdrawn', withdrawalReason: 'Withdrawn on computer',
      });
    });
    await act(async () => { remoteSessionStore.markDeviceOffline(DEVICE_ID); });
    await act(async () => {
      remoteSessionStore.setDeviceSessions(DEVICE_ID, 'Computer', [session]);
      remoteSessionStore.setPendingInteractions(SESSION_ID, [makeAsyncQuestion(), batch.second()], { deviceId: DEVICE_ID });
    });
    expect(remoteSessionStore.getVisiblePendingInteractions(SESSION_ID).map(item => item.request.requestId)).toContain('ask-b');
    await batch.settle(new Error('invoke timeout'));
    expect(batch.submitted()).toEqual([REQUEST_ID]);
    expect(remoteSessionStore.getVisiblePendingInteractions(SESSION_ID).map(item => item.request.requestId)).toContain('ask-b');
    expect(onError).not.toHaveBeenCalledWith(expect.any(String));
  });

  it('keeps closing the batch when another device goes offline', async () => {
    const batch = await startBulkClose();
    makerMocks.getPendingInteractions.mockResolvedValue([]);
    await act(async () => { remoteSessionStore.markDeviceOffline('desktop-other'); });
    await batch.finish();
    expect(batch.submitted()).toEqual([REQUEST_ID, 'ask-b']);
    expect(batch.visible()).toEqual([]);
    expect(onError.mock.calls).toEqual([[null]]);
  });

  it.each(['rejected', 'revised-timeout'] as const)(
    'restores the latest question and stops the batch when closing fails (%s)', async outcome => {
      const batch = await startBulkClose();
      const revised = makeAsyncQuestion({
        request: {
          ...makeAsyncQuestion().request,
          revision: 4,
          questions: [{ id: 'q1', question: 'Revised deploy question?' }],
        },
      });
      makerMocks.getPendingInteractions.mockResolvedValue([revised]);
      await act(async () => {
        remoteSessionStore.applyRemotePushPayload(DEVICE_ID, 'maker:interaction-request', {
          sessionId: SESSION_ID, ...revised,
        });
      });
      await batch.settle(outcome === 'rejected' ? { accepted: false } : new Error('invoke timeout'));
      expect(batch.submitted()).toEqual([REQUEST_ID]);
      expect(onError).toHaveBeenLastCalledWith(expect.any(String));
      const cards = batch.visible();
      expect(cards.map(item => item.request.requestId)).toContain('ask-b');
      const restored = cards.find(item => item.request.requestId === REQUEST_ID);
      expect(restored?.request.revision).toBe(4);
      expect(restored?.request.questions).toEqual([{ id: 'q1', question: 'Revised deploy question?' }]);
    },
  );

  it.each(['accepted', 'rejected', 'no-receipt-empty-pending', 'legacy-undefined', 'switched-device', 'bulk-close-accepted'] as const)(
    'applies ordinary question resolution over a cached answer from a previous computer only when positively accepted (%s)',
    async scenario => {
      const store = remoteSessionStore;
      store.setDeviceSessions('desktop-old', 'Previous computer', [session]);
      store.enterSessionMessageDetail(SESSION_ID);
      store.setMessages(SESSION_ID, [makeAskMessage('answered', { questions, answers: { q1: 'Alpha' } })]);
      store.setDeviceSessions('desktop-old', 'Previous computer', []);
      store.setDeviceSessions(DEVICE_ID, 'Current computer', [session]);

      if (scenario === 'bulk-close-accepted') {
        const asyncQuestion = makeAsyncQuestion();
        const secondQuestion = makeAsyncQuestion({
          persistId: 'ask-row-2',
          request: { ...asyncQuestion.request, requestId: 'ask-async-2' },
        });
        store.setPendingInteractions(SESSION_ID, [asyncQuestion, secondQuestion], { deviceId: DEVICE_ID });
        await act(async () => root.render(<Harness />));
        makerMocks.resolveInteraction
          .mockResolvedValueOnce({ accepted: true })
          .mockResolvedValueOnce({ accepted: true });
        await click('interaction.queueOverview.closeAll');
        expect(store.getVisiblePendingInteractions(SESSION_ID)).toEqual([]);
        expect(currentAnswer()).toMatchObject({ status: 'cancelled', answers: {} });
        return;
      }

      store.setPendingInteractions(SESSION_ID, [regularQuestion()], { deviceId: DEVICE_ID });
      await act(async () => root.render(<Harness />));
      await click('interaction.ask.option.2');

      if (scenario === 'switched-device') {
        const deferred = Promise.withResolvers<{ accepted: boolean }>();
        makerMocks.resolveInteraction.mockReturnValueOnce(deferred.promise);
        await click('interaction.ask.submitButton');
        expect(currentAnswer()).toMatchObject({ status: 'answered', answers: { q1: 'Alpha' } });
        await act(async () => {
          store.setDeviceSessions(DEVICE_ID, 'Current computer', []);
          store.setDeviceSessions('desktop-third', 'Third computer', [session]);
        });
        await act(async () => { deferred.resolve({ accepted: true }); });
        expect(currentAnswer()).toMatchObject({ status: 'answered', answers: { q1: 'Alpha' } });
        return;
      }

      if (scenario === 'accepted') makerMocks.resolveInteraction.mockResolvedValueOnce({ accepted: true });
      else if (scenario === 'rejected') makerMocks.resolveInteraction.mockResolvedValueOnce({ accepted: false });
      else if (scenario === 'legacy-undefined') makerMocks.resolveInteraction.mockResolvedValueOnce(undefined);
      else {
        makerMocks.resolveInteraction.mockRejectedValueOnce(new Error('lost receipt'));
        makerMocks.getPendingInteractions.mockResolvedValueOnce([]);
      }

      await click('interaction.ask.submitButton');
      expect(makerMocks.resolveInteraction).toHaveBeenCalledTimes(1);
      if (scenario === 'accepted') {
        expect(store.getVisiblePendingInteractions(SESSION_ID)).toEqual([]);
        expect(currentAnswer()).toMatchObject({ status: 'answered', answers: { q1: 'Beta' } });
      } else if (scenario === 'rejected') {
        expect(store.getVisiblePendingInteractions(SESSION_ID)).toHaveLength(1);
        expect(currentAnswer()).toMatchObject({ status: 'answered', answers: { q1: 'Alpha' } });
      } else {
        expect(store.getVisiblePendingInteractions(SESSION_ID)).toEqual([]);
        expect(currentAnswer()).toMatchObject({ status: 'answered', answers: { q1: 'Alpha' } });
      }
    },
  );

  it.each(['rejected', 'error', 'error-empty-pending', 'inserted', 'desktop answer', 'new history', 'other device', 'new attempt'] as const)(
    'keeps the card closed without confirming a phone answer on superseded (%s)',
    async scenario => {
      const store = remoteSessionStore;
      store.setDeviceSessions(DEVICE_ID, 'Computer', [session]);
      const ask = regularQuestion();
      if (scenario !== 'inserted') store.setMessages(SESSION_ID, [makeAskMessage('pending', { questions })]);
      store.setPendingInteractions(SESSION_ID, [ask], { deviceId: DEVICE_ID });
      const result = Promise.withResolvers<{ accepted: boolean }>();
      makerMocks.resolveInteraction.mockReturnValueOnce(result.promise);
      if (scenario === 'error-empty-pending') makerMocks.getPendingInteractions.mockResolvedValueOnce([]);
      else if (scenario === 'error') makerMocks.getPendingInteractions.mockRejectedValueOnce(new Error('offline'));
      await act(async () => root.render(<Harness />));
      await click('interaction.ask.option.2');
      await click('interaction.ask.submitButton');
      expect(currentAnswer()).toMatchObject({ status: 'answered', answers: { q1: 'Beta' } });
      await act(async () => {
        if (scenario === 'desktop answer') pushDesktopAnswer();
        if (scenario === 'new history') store.setMessages(SESSION_ID, [makeAskMessage('answered', { answers: { q1: 'Alpha' } })]);
        store.applyRemotePushPayload(scenario === 'other device' ? 'other' : DEVICE_ID, 'maker:interaction-dismissed', {
          sessionId: SESSION_ID, requestId: REQUEST_ID, reason: 'superseded', resolvedAs: 'deny',
        });
      });
      if (scenario === 'new attempt') {
        await act(async () => {
          store.markDeviceOffline(DEVICE_ID);
          store.setDeviceSessions(DEVICE_ID, 'Computer', [session]);
          store.setPendingInteractions(SESSION_ID, [ask], { deviceId: DEVICE_ID });
        });
        makerMocks.resolveInteraction.mockResolvedValueOnce({ accepted: true });
        await click('interaction.ask.option.1');
        await click('interaction.ask.submitButton');
        expect(makerMocks.resolveInteraction).toHaveBeenCalledTimes(2);
      }
      await act(async () => {
        if (scenario === 'error' || scenario === 'error-empty-pending') result.reject(new Error('disconnected'));
        else result.resolve({ accepted: scenario === 'other device' });
      });
      expect(store.getVisiblePendingInteractions(SESSION_ID)).toEqual([]);
      if (scenario === 'inserted') expect(currentAnswer()).toBeUndefined();
      else if (scenario === 'other device') expect(currentAnswer()).toMatchObject({ answers: { q1: 'Beta' } });
      else if (scenario === 'rejected' || scenario === 'error' || scenario === 'error-empty-pending') {
        expect(currentAnswer()).toEqual(makeAskMessage('cancelled', { questions, answers: {} }).content);
      } else expect(currentAnswer()).toMatchObject({ status: 'answered', answers: { q1: 'Alpha' } });
    },
  );
});
