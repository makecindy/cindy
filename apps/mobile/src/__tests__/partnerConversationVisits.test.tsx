// @vitest-environment jsdom
import { act, createElement as el, useMemo } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { hasUnacknowledgedPartnerTaskDone } from '@cindy/maker-shared/teammate-status';

const h = vi.hoisted(() => ({ disk: new Map<string, string>() }));

vi.mock('@react-native-async-storage/async-storage', () => ({ default: {
  getItem: vi.fn(async (key: string) => h.disk.get(key) ?? null),
  setItem: vi.fn(async (key: string, value: string) => { h.disk.set(key, value); }),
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
const summaryOf = (done: string[]) => ({
  sidebarTasks: done.map(() => ({})), inbox: [], working: [], snoozed: [], archived: [], allTasks: [],
  inboxCount: done.length, workingCount: 0, snoozedCount: 0, archivedCount: 0,
  awaitingCount: 0, errorCount: 0, unreadDoneCount: done.length, unreadDoneKeys: done,
}) as any;

function Conversation({ deviceId = 'mac', userId = USER }: { deviceId?: string; userId?: string }) {
  usePartnerConversationVisit({ enabled: true, userId, deviceId, botId: 'helper' });
  return null;
}
function Home({ summary }: { summary: ReturnType<typeof summaryOf> }) {
  useMobilePartnerTaskDoneAckMap(USER);
  const summaries = useMemo(() => new Map([[PARTNER_KEY, summary]]), [summary]);
  usePartnerConversationVisitAcknowledgements({ userId: USER, rows, summaries, keyForRow });
  return null;
}

let home: Root; let chat: Root;
const at = (ms: number) => vi.setSystemTime(ms);
const showHome = (summary: ReturnType<typeof summaryOf>) => act(async () => home.render(el(Home, { summary })));
const openChat = (deviceId?: string, userId?: string) => act(async () => chat.render(el(Conversation, { deviceId, userId })));
const leaveChat = () => act(async () => chat.render(null));
const dotShown = (summary: ReturnType<typeof summaryOf>) => hasUnacknowledgedPartnerTaskDone(summary, {
  partnerKey: PARTNER_KEY, acknowledgements: getMobilePartnerTaskDoneAckMap(USER),
});

const restartApp = async () => {
  await act(async () => { home.unmount(); chat.unmount(); });
  resetMobilePartnerTaskDoneAckForTests();
  resetPartnerConversationVisitsForTests();
  home = createRoot(document.createElement('div'));
  chat = createRoot(document.createElement('div'));
};

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.mocked(AsyncStorage.getItem).mockImplementation(async (key: string) => h.disk.get(key) ?? null);
  vi.useFakeTimers({ toFake: ['Date'] });
  h.disk.clear();
  resetMobilePartnerTaskDoneAckForTests();
  resetPartnerConversationVisitsForTests();
  home = createRoot(document.createElement('div'));
  chat = createRoot(document.createElement('div'));
});
afterEach(async () => {
  await act(async () => { home.unmount(); chat.unmount(); });
  vi.useRealTimers();
});

it('clears the partner dot when the conversation is opened from any entry, not only the home list', async () => {
  at(5_000);
  const finished = summaryOf([completionKey('report', 2_000)]);
  await showHome(finished);
  expect(dotShown(finished)).toBe(true);

  await openChat();
  expect(dotShown(finished)).toBe(false);
});

it('clears results that finished before a cold-start visit once the home list loads them', async () => {
  at(5_000);
  await openChat();
  at(6_000);
  await leaveChat();

  const loadedLater = summaryOf([completionKey('report', 2_000)]);
  await showHome(loadedLater);
  expect(dotShown(loadedLater)).toBe(false);
});

it('counts a result that finished while the conversation was open even if the home list catches up later', async () => {
  at(1_000);
  await showHome(summaryOf([]));
  await openChat();
  at(3_000);
  await leaveChat();

  const caughtUp = summaryOf([completionKey('report', 2_000)]);
  await showHome(caughtUp);
  expect(dotShown(caughtUp)).toBe(false);
});

it('lights the dot when a task finishes after the user read its progress and left', async () => {
  at(1_000);
  await showHome(summaryOf([]));
  await openChat();
  at(2_000);
  await leaveChat();

  at(3_000);
  const finished = summaryOf([completionKey('report', 3_000)]);
  await showHome(finished);
  expect(dotShown(finished)).toBe(true);

  at(4_000);
  await openChat();
  expect(dotShown(finished)).toBe(false);
});

it('leaves the same partner on another computer alone', async () => {
  at(5_000);
  const finished = summaryOf([completionKey('report', 2_000)]);
  await showHome(finished);
  await openChat('other-mac');
  expect(dotShown(finished)).toBe(true);
});

it('does not let a visit by another signed-in account clear this account\'s dot', async () => {
  at(5_000);
  await openChat('mac', 'previous-account');
  at(6_000);
  await leaveChat();

  const finished = summaryOf([completionKey('report', 2_000)]);
  await showHome(finished);
  expect(dotShown(finished)).toBe(true);
});

it('keeps a cold-start read after the app is closed before returning home', async () => {
  at(5_000);
  await openChat();
  at(6_000);
  await leaveChat();
  await restartApp();

  const finished = summaryOf([completionKey('report', 2_000)]);
  await showHome(finished);
  expect(dotShown(finished)).toBe(false);
});

it('saves the read as soon as the conversation is shown, before the user leaves', async () => {
  at(5_000);
  await openChat();
  const saved = [...h.disk.values()].join('');
  expect(saved).toContain('conversation-seen');
  expect(saved).toContain(':5000');
});

it('lights the dot after a restart for results that finished after the saved read', async () => {
  at(5_000);
  await openChat();
  at(6_000);
  await leaveChat();
  await restartApp();

  const finishedLater = summaryOf([completionKey('report', 7_000)]);
  await showHome(finishedLater);
  expect(dotShown(finishedLater)).toBe(true);
});

it('does not read the previous account\'s saved read after switching accounts', async () => {
  at(5_000);
  await openChat('mac', 'previous-account');
  at(6_000);
  await leaveChat();
  await restartApp();

  const finished = summaryOf([completionKey('report', 2_000)]);
  await showHome(finished);
  expect(dotShown(finished)).toBe(true);
});

it('keeps the dot when the saved read cannot be loaded', async () => {
  at(5_000);
  await openChat();
  at(6_000);
  await leaveChat();
  await restartApp();
  vi.mocked(AsyncStorage.getItem).mockRejectedValue(new Error('disk unavailable'));

  const finished = summaryOf([completionKey('report', 2_000)]);
  await showHome(finished);
  expect(dotShown(finished)).toBe(true);
});

it('writes at most once per home update when completions exceed the saved read mark limit', async () => {
  at(50_000);
  const crowded = summaryOf(Array.from({ length: 600 }, (_, index) => completionKey(`task-${index}`, 10_000 + index)));
  await showHome(crowded);
  await openChat();
  const writes = vi.mocked(AsyncStorage.setItem).mock.calls.length;
  await showHome(summaryOf([...crowded.unreadDoneKeys]));
  expect(vi.mocked(AsyncStorage.setItem).mock.calls.length).toBeLessThanOrEqual(writes + 1);
  const settled = vi.mocked(AsyncStorage.setItem).mock.calls.length;
  await openChat();
  expect(vi.mocked(AsyncStorage.setItem).mock.calls.length).toBe(settled);
});
