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
import { __testing as authOwnerTesting, setMobileAuthOwner } from '../auth/authOwnerGeneration';
import { partnerTaskDoneAckKey } from '@cindy/maker-shared/teammate-status';

const USER = 'user-1';
const PARTNER_KEY = JSON.stringify(['mac', 'helper']);
const rowOf = (deviceId = 'mac') => ({ key: `${deviceId}:helper`, host: { deviceId, deviceName: deviceId }, item: {
  ref: { collectionId: 'teammates', kind: 'bot', id: 'helper' }, revision: '1', links: [], display: { title: 'Helper' } } } as any);
const row = rowOf('mac');
const rows = [row];
const keyForRow = (r: { host: { deviceId: string } }) => JSON.stringify([r.host.deviceId, 'helper']);

const completionKey = (taskId: string, endedAt: number, deviceId = 'mac') => JSON.stringify([deviceId, taskId, endedAt]);
const summaryOf = (done: string[]) => ({
  sidebarTasks: done.map(() => ({})), inbox: [], working: [], snoozed: [], archived: [], allTasks: [],
  inboxCount: done.length, workingCount: 0, snoozedCount: 0, archivedCount: 0,
  awaitingCount: 0, errorCount: 0, unreadDoneCount: done.length, unreadDoneKeys: done,
}) as any;

function Conversation({ deviceId = 'mac', userId = USER }: { deviceId?: string; userId?: string }) {
  usePartnerConversationVisit({ enabled: true, userId, deviceId, botId: 'helper' });
  return null;
}
function Home({
  summary,
  homeRows = rows,
  partnerKey = PARTNER_KEY,
}: {
  summary: ReturnType<typeof summaryOf>;
  homeRows?: typeof rows;
  partnerKey?: string;
}) {
  useMobilePartnerTaskDoneAckMap(USER);
  const summaries = useMemo(() => new Map([[partnerKey, summary]]), [partnerKey, summary]);
  usePartnerConversationVisitAcknowledgements({ userId: USER, rows: homeRows, summaries, keyForRow });
  return null;
}

let home: Root; let chat: Root;
const at = (ms: number) => vi.setSystemTime(ms);
const showHome = (
  summary: ReturnType<typeof summaryOf>,
  homeRows = rows,
  partnerKey = PARTNER_KEY,
) => act(async () => home.render(el(Home, { summary, homeRows, partnerKey })));
const openChat = (deviceId?: string, userId?: string) => act(async () => chat.render(el(Conversation, { deviceId, userId })));
const leaveChat = () => act(async () => chat.render(null));
const dotShown = (summary: ReturnType<typeof summaryOf>, partnerKey = PARTNER_KEY) => hasUnacknowledgedPartnerTaskDone(summary, {
  partnerKey, acknowledgements: getMobilePartnerTaskDoneAckMap(USER),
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
  authOwnerTesting.reset();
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

  at(10_000);
  const loadedLater = summaryOf([completionKey('report', 2_000)]);
  await showHome(loadedLater);
  expect(dotShown(loadedLater)).toBe(false);
});

it('clears a result that finishes while the conversation stays open', async () => {
  at(1_000);
  await showHome(summaryOf([]));
  await openChat();

  at(2_000);
  const finishedWhileOpen = summaryOf([completionKey('report', 2_000)]);
  await showHome(finishedWhileOpen);
  expect(dotShown(finishedWhileOpen)).toBe(false);
});

it('keeps the dot when home only catches up after leaving so late updates do not depend on phone clock', async () => {
  at(1_000);
  await showHome(summaryOf([]));
  await openChat();
  at(3_000);
  await leaveChat();

  const caughtUp = summaryOf([completionKey('report', 2_000)]);
  await showHome(caughtUp);
  expect(dotShown(caughtUp)).toBe(true);

  await openChat();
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

it('lights the dot after leaving even when the phone clock is 120 seconds ahead of the computer', async () => {
  at(121_000);
  await showHome(summaryOf([]));
  await openChat();
  at(122_000);
  await leaveChat();

  at(158_000);
  const finishedOnSlowerComputer = summaryOf([completionKey('report', 38_000)]);
  await showHome(finishedOnSlowerComputer);
  expect(dotShown(finishedOnSlowerComputer)).toBe(true);

  at(160_000);
  await openChat();
  expect(dotShown(finishedOnSlowerComputer)).toBe(false);
});

it('clears the dot even when the phone clock is 120 seconds behind the computer', async () => {
  at(1_000);
  const finishedOnFasterComputer = summaryOf([completionKey('report', 120_000)]);
  await showHome(finishedOnFasterComputer);
  expect(dotShown(finishedOnFasterComputer)).toBe(true);

  await openChat();
  expect(dotShown(finishedOnFasterComputer)).toBe(false);
  await leaveChat();

  const secondOnFasterComputer = summaryOf([completionKey('report-2', 125_000)]);
  await act(async () => { home.unmount(); });
  home = createRoot(document.createElement('div'));
  at(2_000);
  await openChat();
  at(3_000);
  await leaveChat();
  at(10_000);
  await showHome(secondOnFasterComputer);
  expect(dotShown(secondOnFasterComputer)).toBe(false);
});

it('expires an unsettled cold-start visit after 30 seconds on the phone clock', async () => {
  at(5_000);
  await openChat();
  at(6_000);
  await leaveChat();

  at(36_001);
  const arrivedLate = summaryOf([completionKey('late-report', 2_000)]);
  await showHome(arrivedLate);
  expect(dotShown(arrivedLate)).toBe(true);

  await act(async () => { home.unmount(); });
  home = createRoot(document.createElement('div'));
  at(50_000);
  await openChat();
  at(51_000);
  await leaveChat();

  at(81_000);
  const withinWindow = summaryOf([completionKey('on-time-report', 2_000)]);
  await showHome(withinWindow);
  expect(dotShown(withinWindow)).toBe(false);
});

it('clears an unsettled cold-start visit when the account or partner device changes', async () => {
  at(5_000);
  await openChat();
  at(6_000);
  await leaveChat();
  setMobileAuthOwner('user-2');

  at(10_000);
  const afterAccountSwitch = summaryOf([completionKey('report-a', 2_000)]);
  await showHome(afterAccountSwitch);
  expect(dotShown(afterAccountSwitch)).toBe(true);

  await act(async () => { home.unmount(); });
  home = createRoot(document.createElement('div'));
  at(15_000);
  await openChat('mac');
  at(16_000);
  await leaveChat();

  at(20_000);
  const movedPartnerKey = JSON.stringify(['other-mac', 'helper']);
  const onOtherComputer = summaryOf([completionKey('report-b', 2_000, 'other-mac')]);
  await showHome(onOtherComputer, [rowOf('other-mac')], movedPartnerKey);
  expect(dotShown(onOtherComputer, movedPartnerKey)).toBe(true);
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

it('keeps the dot after a restart if a cold-start visit closed before home ever loaded', async () => {
  at(5_000);
  await openChat();
  at(6_000);
  await leaveChat();
  await restartApp();

  const finished = summaryOf([completionKey('report', 2_000)]);
  await showHome(finished);
  expect(dotShown(finished)).toBe(true);

  await openChat();
  expect(dotShown(finished)).toBe(false);
});

it('keeps acknowledged completions cleared across an app restart and lights a newer one', async () => {
  at(5_000);
  const first = summaryOf([completionKey('report-1', 2_000)]);
  await showHome(first);
  await openChat();
  expect(dotShown(first)).toBe(false);
  await leaveChat();

  await restartApp();
  await showHome(first);
  expect(dotShown(first)).toBe(false);

  const second = summaryOf([completionKey('report-1', 2_000), completionKey('report-2', 7_000)]);
  await showHome(second);
  expect(dotShown(second)).toBe(true);
});

it('persists acknowledged completions as soon as the conversation is shown without writing phone timestamps', async () => {
  at(5_000);
  const finished = summaryOf([completionKey('report', 2_000)]);
  await showHome(finished);
  await openChat();
  const saved = [...h.disk.values()].join('');
  expect(saved).toContain('report');
  expect(saved).not.toContain('conversation-seen');
});

it('cleans legacy conversation-seen timestamps on upgrade without relighting previously acknowledged dots', async () => {
  const oldDone = completionKey('old-report', 1_000);
  const newDone = completionKey('new-report', 50_000);
  h.disk.set(`cindy.partnerTaskDoneAck.v2.${USER}`, JSON.stringify({
    [partnerTaskDoneAckKey(PARTNER_KEY, oldDone)]: 4_000,
    [JSON.stringify(['conversation-seen', 'mac', 'helper'])]: 999_999,
  }));

  at(100_000);
  const oldSummary = summaryOf([oldDone]);
  await showHome(oldSummary);
  expect(dotShown(oldSummary)).toBe(false);

  const withNewDone = summaryOf([oldDone, newDone]);
  await showHome(withNewDone);
  expect(dotShown(withNewDone)).toBe(true);
  expect([...h.disk.values()].join('')).not.toContain('conversation-seen');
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
  const finished = summaryOf([completionKey('report', 2_000)]);
  await showHome(finished);
  await openChat();
  await leaveChat();
  await restartApp();
  vi.mocked(AsyncStorage.getItem).mockRejectedValue(new Error('disk unavailable'));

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
