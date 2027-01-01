// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Session } from '@/lib/ccAgent.types';
import type { BotWorkspaceTaskItem } from '../useBotWorkspaceData';
import { makerChatStore } from '@/lib/makerChatStore';
import { resetRemoteDataOwnerPushFence } from '@/lib/remoteDataOwnerPushFence';

vi.mock('@/lib/messageService', () => ({
  list: vi.fn(async () => []),
  around: vi.fn(async () => []),
  create: vi.fn(async () => ({})),
  updateContent: vi.fn(async () => ({})),
}));
vi.mock('@/lib/sessionService', () => ({
  get: vi.fn(async () => { throw new Error('[NOT_FOUND] synthetic topic'); }),
  update: vi.fn(async () => ({})),
  touchUserSend: vi.fn(async () => ({})),
}));
vi.mock('@/lib/sessionsBus', () => ({ emitPatch: vi.fn() }));
vi.mock('@/lib/userPromptStore', () => ({ getUserPrompt: () => '', getUserPromptRevision: () => undefined }));
vi.mock('@/lib/imageRef', () => ({
  parseUserContent: vi.fn((text: string) => ({ text, images: [], files: [] })),
  stringifyUserContent: vi.fn((text: string) => text),
}));
vi.mock('@/lib/composerDraftStore', () => ({
  saveDraft: vi.fn(),
  setRemoteOptimisticAttachmentUrls: vi.fn(),
}));

vi.mock('react-router-dom', () => ({ useNavigate: () => vi.fn() }));
vi.mock('react-i18next', async (importOriginal) => {
  const t = (key: string, args?: {count?: number}) => args?.count === undefined ? key : [key, args.count].join(':');
  return { ...await importOriginal<typeof import('react-i18next')>(), useTranslation: () => ({ t }) };
});
vi.mock('@/hooks/useReducedMotion', () => ({ useReducedMotion: () => true }));
vi.mock('@/features/device-link/useDeviceLinkDeviceList', () => ({ useDeviceLinkDeviceList: () => null }));
vi.mock('@/components/chat/AskUserQuestionBubble', () => ({ toAskQuestionContextMessages: () => [] }));
vi.mock('@/state/agentIslandActivity', () => ({ useAgentIslandActivitiesFor: () => new Map() }));
vi.mock('../botStore', () => ({ useBotProfiles: () => [], canonicalBotSessionId: () => null }));
vi.mock('../cindyDeviceRoster', () => ({ taskCreatorFilterKey: (bot: {id: string}) => bot.id }));
vi.mock('../companionCloudStore', () => ({ useCompanionCloud: () => ({}) }));
vi.mock('../teammateRosterStatus', () => ({ localBotActivitySessionIds: () => [] }));
vi.mock('../localSessionWaits', () => ({ useWaitingSessionIds: () => new Set() }));
vi.mock('../companionWorkerWaits', () => ({ listAttentionWorkers: () => [], subscribeAttentionWorkers: () => () => {} }));
vi.mock('../useRemoteBots', () => ({ useRemoteBots: () => [], useRemoteCindyIds: () => new Set() }));

import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { remoteProjectsStore as projects } from '@/features/device-link/remoteProjectsStore';
import { clearRemoteSessionActivity } from '@/features/device-link/remoteSessionActivityStore';
import { CompanionDecisionReminder } from '../CompanionDecisionPanel';
import { answerDecisionPermission } from '../companionDecisionActions';
import { beginDecisionSubmission, finishDecisionSubmission, getDecisionSubmission, resetCompanionDecisionStoreForTests } from '../companionDecisionStore';
import type { CompanionDecision } from '../companionDecisions';
import { useCompanionDecisions } from '../useCompanionDecisions';

const taskA = task('pc-a', 'session-a');
const taskB = task('pc-b', 'session-b');
const permission = (requestId: string) => ({
  requestId, kind: 'permission', toolName: 'Bash', input: { command: 'echo synthetic-only' },
});

function task(device: string, id: string): BotWorkspaceTaskItem {
  return {
    session: { id, title: id, deviceLinkDeviceId: device, deviceLinkDeviceName: device } as Session,
    status: 'awaiting', bucket: null, inboxSection: null, attention: null, unreadDone: false, isRunning: false,
    automatic: false, activityAt: 0, workingPhase: null, compactDetail: null, startedAtMs: null,
  };
}
function register(t: BotWorkspaceTaskItem) {
  const id = t.session.deviceLinkDeviceId!;
  projects.setDeviceSessions(id, id, [t.session]);
}
function reconnect(t = taskA) {
  projects.markDeviceDisconnected(t.session.deviceLinkDeviceId!);
  register(t);
}
let decisions: readonly CompanionDecision[] = [];
function Harness({ partner, tasks }: { partner: string; tasks: BotWorkspaceTaskItem[] }) {
  const state = useCompanionDecisions({ id: partner }, { inbox: tasks, working: [] }, 'main');
  decisions = state.decisions;
  return <CompanionDecisionReminder name={partner} mainSessionId="main" {...state} />;
}
const view = (partner: string, ...tasks: BotWorkspaceTaskItem[]) => <Harness key={partner} partner={partner} tasks={tasks} />;
const reminder = () => document.querySelector<HTMLButtonElement>('[data-companion-decision-reminder]');
const allow = () => screen.queryByRole('button', { name: 'bots.decisions.allowOnce' });

const ownerStamp = { dataOwnerId: 'qa-synthetic-owner', ownerGeneration: 100 };
type Push = { deviceId: string; ownerStamp: typeof ownerStamp; channel: string; payload: unknown };
type PendingSnapshot = { request: ReturnType<typeof permission> }[];
let receive: ((push: Push) => void) | undefined;
const remote = new Map<string, PendingSnapshot>();
const snapshotReplies = new Map<string, Promise<PendingSnapshot>>();
const receiptReplies = new Map<string, Promise<{ accepted: boolean }>>();
const localAnswer = vi.fn();
const invoke = vi.fn(async (_device: string, channel: string, args: unknown[]) => {
  if (channel === 'maker:get-pending-interactions') {
    const sessionId = String(args[0]);
    const reply = snapshotReplies.get(sessionId);
    snapshotReplies.delete(sessionId);
    return reply ?? remote.get(sessionId) ?? [];
  }
  if (channel === 'maker:resolve-interaction') {
    const requestId = String(args[0]);
    const reply = receiptReplies.get(requestId);
    receiptReplies.delete(requestId);
    if (reply) return reply;
    if (requestId.startsWith('stale-')) throw new Error('synthetic receipt unavailable');
    remote.delete(taskB.session.id);
    return { accepted: true };
  }
  return null;
});
let testRun: { stop: AbortController; acting: Promise<void> };
async function actInTest(work: (stop: AbortSignal) => Promise<void>) {
  const { signal } = testRun.stop;
  signal.throwIfAborted();
  const acting = Promise.resolve(act(() => work(signal)));
  testRun.acting = acting;
  await acting;
  signal.throwIfAborted();
}
const flush = (ms = 1) => actInTest(async () => { await vi.advanceTimersByTimeAsync(ms); });
const receivedAnswers = () => invoke.mock.calls.filter(([, channel]) => channel === 'maker:resolve-interaction');
function setRemote(t: BotWorkspaceTaskItem, requests: ReturnType<typeof permission>[]) {
  remote.set(t.session.id, requests.map(request => ({ request })));
}
function input(t: BotWorkspaceTaskItem, requestId: string) {
  const taskDecision = decisions.find(
    (d): d is Extract<CompanionDecision, {kind: 'permission'}> =>
      d.kind === 'permission' && d.contentSessionId === t.session.id && d.requestId === requestId,
  );
  expect(taskDecision).toBeDefined();
  return answerDecisionPermission(taskDecision!, true);
}

beforeEach(() => {
  testRun = { stop: new AbortController(), acting: Promise.resolve() };
  decisions = [];
  vi.useFakeTimers();
  remote.clear();
  snapshotReplies.clear();
  receiptReplies.clear();
  invoke.mockClear();
  localAnswer.mockReset();
  resetCompanionDecisionStoreForTests();
  setDataOwnerGeneration(ownerStamp.dataOwnerId, ownerStamp.ownerGeneration);
  projects.clear();
  clearRemoteSessionActivity();
  register(taskA);
  register(taskB);
  const off = () => () => {};
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: {
    maker: {
      onEvent: off, onStatusChanged: off, onInputProjection: off, onInteractionRequest: off,
      onInteractionDismissed: off, resolveInteraction: localAnswer, getPendingInteractions: vi.fn(async () => []),
      input: { getProjection: vi.fn(async () => null) },
    },
    localDb: { messages: { onCreated: off } },
    onUsageMessageTurnCost: off,
    deviceLink: {
      invoke, onStatusChanged: off, onPresenceChanged: off,
      onRemotePush: (callback: typeof receive) => {
        receive = callback;
        return () => { receive = undefined; };
      },
    },
  } });
  makerChatStore.initGlobalListeners();
});
afterEach(async () => {
  testRun.stop.abort();
  await testRun.acting.catch(() => undefined);
  cleanup();
  makerChatStore.__teardownGlobalListeners();
  makerChatStore.purgeSession(taskA.session.id);
  makerChatStore.purgeSession(taskB.session.id);
  resetRemoteDataOwnerPushFence();
  projects.clear();
  setDataOwnerGeneration(null);
  vi.useRealTimers();
  Reflect.deleteProperty(window, 'electronAPI');
});

async function saturate(source = taskA) {
  const stale = Array.from({ length: 256 }, (_, i) => permission('stale-' + i));
  setRemote(source, stale);
  setRemote(taskB, [permission('fresh')]);
  const mounted = render(view('partner-a', source));
  await flush();
  expect(decisions).toHaveLength(stale.length);

  await actInTest(async (stop) => {
    for (const item of stale) {
      stop.throwIfAborted();
      expect(input(source, item.requestId)).toBe(true);
      await vi.advanceTimersByTimeAsync(0);
    }
  });
  expect(receivedAnswers()).toHaveLength(256);
  const sourceKey = [source.session.deviceLinkDeviceId, source.session.id].join(':');
  expect(stale.every(({ requestId }) => getDecisionSubmission(`${sourceKey}:${requestId}`)?.status === 'retry')).toBe(true);
  expect(localAnswer).not.toHaveBeenCalled();
  mounted.rerender(view('partner-b', taskB));
  await flush();
  return { stale, mounted, sourceKey };
}

function dismissRequests(source: BotWorkspaceTaskItem, requests: { requestId: string }[]) {
  for (const { requestId } of requests) {
    receive!({
      deviceId: source.session.deviceLinkDeviceId!, ownerStamp, channel: 'maker:interaction-dismissed',
      payload: { sessionId: source.session.id, requestId, reason: 'session_closed' },
    });
  }
}

function publishStatus(source: BotWorkspaceTaskItem, status: 'archived' | 'deleted', props: Partial<Pick<Push, 'deviceId' | 'ownerStamp'>> = {}) {
  receive!({
    deviceId: source.session.deviceLinkDeviceId!, ownerStamp, channel: 'local-db:sessions:patched',
    payload: { sessionId: source.session.id, patch: { status } }, ...props,
  });
}

async function expectCapacityReleased(mounted: ReturnType<typeof render>, sourceKey: string) {
  mounted.rerender(view('partner-a', taskB));
  await flush();
  act(() => window.dispatchEvent(new Event('focus')));
  await flush();
  fireEvent.click(reminder()!);
  await flush(500);
  expect(reminder()?.textContent).toBe('bots.decisions.waiting:1');
  expect(receivedAnswers()).toHaveLength(256);
  expect.soft(allow()).not.toBeNull();
  expect.soft(getDecisionSubmission(`${sourceKey}:stale-0`)).toBeUndefined();
  act(() => { input(taskB, 'fresh'); });
  await flush();
  expect(receivedAnswers()).toHaveLength(257);
  expect(localAnswer).not.toHaveBeenCalled();
}

it.each(['dismissal pushes', 'a pending snapshot'] as const)('releases capacity for a healthy companion when %s confirm cancellations', async (evidence) => {
  const { stale, mounted, sourceKey } = await saturate();
  act(() => {
    reconnect();
    setRemote(taskA, []);
    if (evidence === 'dismissal pushes') dismissRequests(taskA, stale);
  });
  await flush();
  if (evidence === 'a pending snapshot') {
    await actInTest(async () => { expect(await makerChatStore.refreshPendingInteractions(taskA.session.id)).toBe(true); });
  }
  const emptied = makerChatStore.peekPendingInteractions(taskA.session.id);
  expect(emptied?.pendingPermission).toBeNull();
  expect(emptied?.pendingPermissionQueue).toEqual([]);
  await expectCapacityReleased(mounted, sourceKey);
});

it.each(['deletion', 'dismissals'] as const)('releases capacity after a remote task ends with %s first', async (firstEvent) => {
  const source = task('pc-a', `deleted-source-${firstEvent}`);
  register(source);
  const { stale, mounted, sourceKey } = await saturate(source);
  act(() => {
    setRemote(source, []);
    if (firstEvent === 'deletion') publishStatus(source, 'deleted');
    dismissRequests(source, stale);
    if (firstEvent === 'dismissals') publishStatus(source, 'deleted');
  });
  await flush();
  expect(makerChatStore.peekPendingInteractions(source.session.id)).toBeNull();
  expect(await makerChatStore.refreshPendingInteractions(source.session.id)).toBe(false);
  await expectCapacityReleased(mounted, sourceKey);
});

it.each(['archive', 'another device', 'another data owner'] as const)('keeps detached retries after %s', async (event) => {
  const source = task('pc-a', `retained-source-${event}`);
  register(source);
  const requestId = 'stale-retained';
  const key = `pc-a:${source.session.id}:${requestId}`;
  setRemote(source, [permission(requestId)]);
  const mounted = render(view('partner-a', source));
  await flush();
  act(() => { expect(input(source, requestId)).toBe(true); });
  await flush();
  expect(getDecisionSubmission(key)?.status).toBe('retry');
  mounted.unmount();

  act(() => {
    if (event === 'archive') publishStatus(source, 'archived');
    if (event === 'another device') publishStatus(source, 'deleted', { deviceId: 'pc-b' });
    if (event === 'another data owner') {
      publishStatus(source, 'deleted', { ownerStamp: { ...ownerStamp, dataOwnerId: 'other-synthetic-owner' } });
    }
  });
  await flush();
  expect(getDecisionSubmission(key)?.status).toBe('retry');
  expect(receivedAnswers()).toHaveLength(1);
  makerChatStore.purgeSession(source.session.id);
});

it('releases a deleted task while its late receipt cannot change another source with the same request ID', async () => {
  const source = task('pc-a', 'deleted-with-late-receipt');
  register(source);
  const requestId = 'shared-request';
  const originalKey = `pc-a:${source.session.id}:${requestId}`;
  const nextKey = `pc-b:${taskB.session.id}:${requestId}`;
  setRemote(source, [permission(requestId)]);
  setRemote(taskB, [permission(requestId)]);
  const mounted = render(view('partner-a', source));
  await flush();
  const oldReceipt = Promise.withResolvers<{ accepted: boolean }>();
  receiptReplies.set(requestId, oldReceipt.promise);
  act(() => { expect(input(source, requestId)).toBe(true); });
  await flush();
  expect(getDecisionSubmission(originalKey)?.status).toBe('submitting');

  mounted.rerender(view('partner-b', taskB));
  await flush();
  const nextReceipt = Promise.withResolvers<{ accepted: boolean }>();
  receiptReplies.set(requestId, nextReceipt.promise);
  act(() => { expect(input(taskB, requestId)).toBe(true); });
  await flush();
  act(() => publishStatus(source, 'deleted'));
  expect(getDecisionSubmission(originalKey)).toBeUndefined();
  oldReceipt.resolve({ accepted: true });
  await flush();
  expect(getDecisionSubmission(originalKey)).toBeUndefined();
  expect(getDecisionSubmission(nextKey)?.status).toBe('submitting');
  expect(receivedAnswers()).toHaveLength(2);
  nextReceipt.resolve({ accepted: true });
  await flush();
});

const detachedRequest = { key: 'pc-a:session-a:stale-one', deviceId: 'pc-a', contentSessionId: taskA.session.id, requestId: 'stale-one' };

async function mountRetry() {
  setRemote(taskA, [permission(detachedRequest.requestId)]);
  const mounted = render(view('partner-a', taskA));
  await flush();
  act(() => { expect(input(taskA, detachedRequest.requestId)).toBe(true); });
  await flush();
  expect(getDecisionSubmission(detachedRequest.key)?.status).toBe('retry');
  return mounted;
}

async function retainAndUnmount() {
  (await mountRetry()).unmount();
}

it('settles a visible retry when its own device dismisses it', async () => {
  await mountRetry();
  fireEvent.click(reminder()!);
  await flush(500);
  act(() => {
    setRemote(taskA, []);
    receive!({
      deviceId: 'pc-a', ownerStamp, channel: 'maker:interaction-dismissed',
      payload: { sessionId: taskA.session.id, requestId: detachedRequest.requestId, reason: 'session_closed' },
    });
  });
  await flush();
  expect(screen.getByRole('status').textContent).toBe('bots.decisions.noLongerPending');
  expect(allow()).toBeNull();
  expect(receivedAnswers()).toHaveLength(1);
});

it('keeps a detached retry when a different device dismisses the same request ID', async () => {
  await retainAndUnmount();
  act(() => {
    receive!({
      deviceId: 'pc-b', ownerStamp, channel: 'maker:interaction-dismissed',
      payload: { sessionId: taskA.session.id, requestId: detachedRequest.requestId, reason: 'session_closed' },
    });
  });
  await flush();
  expect(getDecisionSubmission(detachedRequest.key)?.status).toBe('retry');
  expect(receivedAnswers()).toHaveLength(1);
});

it('keeps an unchecked retry when the source cache is missing and the detached read fails', async () => {
  await retainAndUnmount();
  makerChatStore.purgeSession(taskA.session.id);
  expect(makerChatStore.peekPendingInteractions(taskA.session.id)).toBeNull();
  reconnect();
  const reply = Promise.withResolvers<PendingSnapshot>();
  snapshotReplies.set(taskA.session.id, reply.promise);
  const reading = makerChatStore.refreshPendingInteractions(taskA.session.id);
  await flush();
  expect(getDecisionSubmission(detachedRequest.key)?.status).toBe('unconfirmed');
  expect(beginDecisionSubmission(detachedRequest, { kind: 'allow' })).toBe(false);
  reply.reject(new Error('synthetic snapshot failure'));
  expect(await reading).toBe(false);
  expect(getDecisionSubmission(detachedRequest.key)?.status).toBe('unconfirmed');
  expect(receivedAnswers()).toHaveLength(1);
});

it.each(['connection', 'owner', 'attempt'] as const)('does not recycle newer state after an empty reply from an earlier %s', async (changed) => {
  await retainAndUnmount();
  const reply = Promise.withResolvers<PendingSnapshot>();
  snapshotReplies.set(taskA.session.id, reply.promise);
  const reading = makerChatStore.refreshPendingInteractions(taskA.session.id);
  await flush();
  if (changed === 'connection') reconnect();
  if (changed === 'owner') setDataOwnerGeneration('next-synthetic-owner', ownerStamp.ownerGeneration + 1);
  if (changed !== 'connection') {
    expect(beginDecisionSubmission(detachedRequest, { kind: 'deny' })).toBe(true);
    finishDecisionSubmission(detachedRequest.key, 'retry');
  }
  reply.resolve([]);
  await reading;

  expect(getDecisionSubmission(detachedRequest.key)).toMatchObject(changed === 'connection'
    ? { status: 'unconfirmed', answer: { kind: 'allow' } } : { status: 'retry', answer: { kind: 'deny' } });
  expect(receivedAnswers()).toHaveLength(1);
});
