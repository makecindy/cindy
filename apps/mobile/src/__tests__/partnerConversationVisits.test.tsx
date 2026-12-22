// @vitest-environment jsdom
import { act, createElement as el, useMemo } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { hasUnacknowledgedPartnerTaskDone, partnerTaskRelayReadKey } from '@cindy/maker-shared/teammate-status';

const h = vi.hoisted(() => ({
  disk: new Map<string, string>(),
  sessions: [] as Array<Record<string, unknown>>,
  live: new Map<string, { phase: string; attention?: boolean }>(),
  homeStatus: new Set<() => void>(),
}));

vi.mock('@react-native-async-storage/async-storage', () => ({ default: {
  getItem: vi.fn(async (key: string) => h.disk.get(key) ?? null),
  setItem: vi.fn(async (key: string, value: string) => { h.disk.set(key, value); }),
} }));
vi.mock('@/session/remoteSessionStore', () => ({ remoteSessionStore: {
  getSessions: () => h.sessions,
  getSessionLiveActivity: (sessionId: string) => h.live.get(sessionId) ?? null,
  subscribeHomeStatus: (listener: () => void) => { h.homeStatus.add(listener); return () => { h.homeStatus.delete(listener); }; },
} }));

import {
  usePartnerConversationVisit,
  usePartnerConversationVisitAcknowledgements,
  resetPartnerConversationVisitsForTests,
} from '../session/partnerConversationVisits';
import { getMobilePartnerTaskDoneAckMap, resetMobilePartnerTaskDoneAckForTests, useMobilePartnerTaskDoneAckMap } from '../session/partnerTaskDoneAckStore';

const USER = 'user-1';
const PARTNER_KEY = JSON.stringify(['mac', 'helper']);
const row = { key: 'mac:helper', host: { deviceId: 'mac', deviceName: 'Mac' }, item: {
  ref: { collectionId: 'teammates', kind: 'bot', id: 'helper' }, revision: '1', links: [], display: { title: 'Helper' } } } as any;
const rows = [row];
const keyForRow = () => PARTNER_KEY;

const completionKey = (taskId: string, endedAt: number) => JSON.stringify(['mac', taskId, endedAt]);
const runningTask = (id: string, turnStartedAt: number) => ({ id, status: 'active', deviceLinkDeviceId: 'mac', activeTurnStartedAt: turnStartedAt });
const finishedTask = (id: string, endedAt: number) => ({ id, status: 'active', deviceLinkDeviceId: 'mac', lastTurnEndedAt: endedAt, activeTurnStartedAt: null });
const relay = (taskId: string, createdAt: number) => ({
  id: `relay-${taskId}-${createdAt}`, clientId: `relay-${taskId}-${createdAt}`, sessionId: 'helper-chat', role: 'user',
  content: 'Result is ready', toolUseId: null, createdAt: new Date(createdAt).toISOString(),
  agentMeta: { origin: { kind: 'session', senderSessionId: taskId } },
});
const summaryOf = (input: { working?: Array<Record<string, unknown>>; done?: string[] }) => ({
  sidebarTasks: [...(input.working ?? []), ...(input.done ?? [])].map(() => ({})),
  inbox: [], working: (input.working ?? []).map(session => ({ session })), snoozed: [], archived: [], allTasks: [],
  inboxCount: input.done?.length ?? 0, workingCount: input.working?.length ?? 0, snoozedCount: 0, archivedCount: 0,
  awaitingCount: 0, errorCount: 0, unreadDoneCount: input.done?.length ?? 0, unreadDoneKeys: input.done ?? [],
}) as any;

function Conversation({ messages }: { messages?: any[] }) {
  usePartnerConversationVisit({ enabled: true, userId: USER, deviceId: 'mac', botId: 'helper', messages });
  return null;
}
function Home({ summary }: { summary: ReturnType<typeof summaryOf> }) {
  useMobilePartnerTaskDoneAckMap(USER);
  const summaries = useMemo(() => new Map([[PARTNER_KEY, summary]]), [summary]);
  usePartnerConversationVisitAcknowledgements({ userId: USER, rows, summaries, keyForRow });
  return null;
}

let home: Root; let chat: Root;
const showHome = (summary: ReturnType<typeof summaryOf>) => act(async () => home.render(el(Home, { summary })));
const openChat = (messages?: any[]) => act(async () => chat.render(el(Conversation, { messages })));
const leaveChat = () => act(async () => chat.render(null));
const homeStatusChanged = () => act(async () => { for (const listener of [...h.homeStatus]) listener(); });
const dotShown = (summary: ReturnType<typeof summaryOf>) => hasUnacknowledgedPartnerTaskDone(summary, {
  partnerKey: PARTNER_KEY, acknowledgements: getMobilePartnerTaskDoneAckMap(USER),
});

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  h.disk.clear(); h.sessions = []; h.live.clear(); h.homeStatus.clear();
  resetMobilePartnerTaskDoneAckForTests();
  resetPartnerConversationVisitsForTests();
  home = createRoot(document.createElement('div'));
  chat = createRoot(document.createElement('div'));
});
afterEach(async () => { await act(async () => { home.unmount(); chat.unmount(); }); });

it('clears the partner dot when the conversation is opened from any entry, not only the home list', async () => {
  h.sessions = [finishedTask('report', 2_000)];
  h.live.set('report', { phase: 'completed', attention: true });
  const summary = summaryOf({ done: [completionKey('report', 2_000)] });
  await showHome(summary);
  expect(dotShown(summary)).toBe(true);

  await openChat();
  expect(dotShown(summary)).toBe(false);
});

it('clears the dot for a conversation opened before the home list mounted', async () => {
  h.sessions = [finishedTask('report', 2_000)];
  h.live.set('report', { phase: 'completed', attention: true });
  await openChat();
  await leaveChat();
  const summary = summaryOf({ done: [completionKey('report', 2_000)] });
  await showHome(summary);
  expect(dotShown(summary)).toBe(false);
});

it('does not light the dot when the task result was already read in the partner conversation', async () => {
  h.sessions = [runningTask('report', 1_000)];
  await showHome(summaryOf({ working: [runningTask('report', 1_000)] }));
  await openChat([relay('report', 1_500)]);
  await leaveChat();

  h.sessions = [finishedTask('report', 3_000)];
  h.live.set('report', { phase: 'completed', attention: true });
  const finished = summaryOf({ done: [completionKey('report', 3_000)] });
  await showHome(finished);
  expect(dotShown(finished)).toBe(false);
});

it('marks a relay read when the task record arrives after the conversation already shows it', async () => {
  await openChat([relay('report', 1_500)]);
  h.sessions = [runningTask('report', 1_000)];
  await homeStatusChanged();
  await leaveChat();
  const finished = summaryOf({ done: [completionKey('report', 3_000)] });
  await showHome(finished);
  expect(dotShown(finished)).toBe(false);
});

it('still lights the dot for results the user has not seen', async () => {
  h.sessions = [runningTask('quiet', 1_000)];
  await openChat([relay('quiet', 500)]);
  await leaveChat();
  const quiet = summaryOf({ done: [completionKey('quiet', 3_000)] });
  await showHome(quiet);
  expect(dotShown(quiet)).toBe(true);

  h.sessions = [runningTask('report', 1_000)];
  await openChat([relay('report', 1_500)]);
  await leaveChat();
  await showHome(summaryOf({ working: [runningTask('report', 5_000)] }));
  const followUp = summaryOf({ done: [completionKey('report', 6_000)] });
  await showHome(followUp);
  expect(dotShown(followUp)).toBe(true);
});

it('keeps the dot for completions that arrive after leaving the conversation without a relay', async () => {
  h.sessions = [finishedTask('report', 2_000)];
  h.live.set('report', { phase: 'completed', attention: true });
  await openChat();
  await leaveChat();
  const later = summaryOf({ done: [completionKey('report', 2_000), completionKey('other', 4_000)] });
  await showHome(later);
  expect(dotShown(later)).toBe(true);
  expect(dotShown(summaryOf({ done: [completionKey('report', 2_000)] }))).toBe(false);
});

it('keeps a result seen in the conversation until a stale home list catches up', async () => {
  h.sessions = [runningTask('report', 1_000)];
  await showHome(summaryOf({ working: [runningTask('report', 1_000)] }));
  await openChat();
  h.sessions = [finishedTask('report', 2_000)];
  h.live.set('report', { phase: 'completed', attention: true });
  await homeStatusChanged();
  await leaveChat();

  const caughtUp = summaryOf({ done: [completionKey('report', 2_000)] });
  await showHome(caughtUp);
  expect(dotShown(caughtUp)).toBe(false);
});

it('still lights the dot for a new turn that was running when saved read marks finished loading', async () => {
  h.disk.set(`cindy.partnerTaskDoneAck.v2.${USER}`, JSON.stringify({ [partnerTaskRelayReadKey('mac', 'report')]: 1_000 }));
  await showHome(summaryOf({ working: [runningTask('report', 5_000)] }));
  const followUp = summaryOf({ done: [completionKey('report', 6_000)] });
  await showHome(followUp);
  expect(dotShown(followUp)).toBe(true);
});

it('settles after acknowledging more completions than the saved read marks can hold', async () => {
  const ids = Array.from({ length: 600 }, (_, index) => `task-${index}`);
  h.sessions = ids.map((taskId, index) => finishedTask(taskId, 10_000 + index));
  for (const taskId of ids) h.live.set(taskId, { phase: 'completed', attention: true });
  const crowded = summaryOf({ done: ids.map((taskId, index) => completionKey(taskId, 10_000 + index)) });
  await showHome(crowded);
  await openChat();
  const writes = vi.mocked(AsyncStorage.setItem).mock.calls.length;
  await showHome(summaryOf({ done: [...crowded.unreadDoneKeys] }));
  await homeStatusChanged();
  expect(vi.mocked(AsyncStorage.setItem).mock.calls.length).toBe(writes);
});
