// @vitest-environment jsdom
import { act, createElement as el, Fragment, useMemo } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { hasUnacknowledgedPartnerTaskDone } from '@cindy/maker-shared/teammate-status';

const h = vi.hoisted(() => ({ disk: new Map<string, string>() }));
vi.mock('@react-native-async-storage/async-storage', () => ({ default: {
  getItem: vi.fn(async (key: string) => h.disk.get(key) ?? null),
  setItem: vi.fn(async (key: string, value: string) => { h.disk.set(key, value); }),
} }));

import { usePartnerConversationVisit, usePartnerConversationVisitAcknowledgements, resetPartnerConversationVisitsForTests } from '../session/partnerConversationVisits';
import { resetMobilePartnerTaskDoneAckForTests, useMobilePartnerTaskDoneAckMap } from '../session/partnerTaskDoneAckStore';
import { RemoteSessionStoreSubscriptionGate, remoteSessionStore, useRemoteSessions } from '../session/remoteSessionStore';

const KEY = JSON.stringify(['mac', 'helper']);
const KEY_B = JSON.stringify(['mac', 'coder']);
const KEY_C = JSON.stringify(['mac', 'reviewer']);
const rowOf = (botId: string) => ({
  key: `mac:${botId}`,
  host: { deviceId: 'mac', deviceName: 'Mac' },
  item: { ref: { collectionId: 'teammates', kind: 'bot', id: botId }, revision: '1', links: [], display: { title: botId } },
}) as any;
const defaultRows = [rowOf('helper')];
const keyForRow = (row: { host: { deviceId: string }; item: { ref: { id: string } } }) =>
  JSON.stringify([row.host.deviceId, row.item.ref.id]);
const session = (id: string, title: string, botId = 'helper') => ({
  id, userId: 'owner', title, status: 'active', workingDir: '/repo', workspaceKind: 'project',
  model: 'm', agentKind: 'codex', effort: '', permissionMode: 'default', fastMode: false,
  userSendAt: null, createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
  companion: { id: botId },
}) as any;

let shown: boolean;
const shownByKey = new Map<string, boolean>();
function HomeList({ rows = defaultRows }: { rows?: readonly any[] }) {
  const sessions = useRemoteSessions();
  const acks = useMobilePartnerTaskDoneAckMap('u');
  const summaries = useMemo(() => {
    const byKey = new Map<string, { unreadDoneCount: number; unreadDoneKeys: string[] }>();
    for (const s of sessions) {
      const botId = s.companion?.id ?? 'helper';
      const partnerKey = JSON.stringify(['mac', botId]);
      const entry = byKey.get(partnerKey) ?? { unreadDoneCount: 0, unreadDoneKeys: [] };
      if (s.title.startsWith('done:')) {
        entry.unreadDoneCount += 1;
        entry.unreadDoneKeys.push(JSON.stringify(['mac', s.id, Number(s.title.slice(5))]));
      }
      byKey.set(partnerKey, entry);
    }
    return byKey as any;
  }, [sessions]);
  usePartnerConversationVisitAcknowledgements({ userId: 'u', rows, summaries, keyForRow });
  shownByKey.clear();
  for (const row of rows) {
    const k = keyForRow(row);
    shownByKey.set(k, hasUnacknowledgedPartnerTaskDone(summaries.get(k), { partnerKey: k, acknowledgements: acks }));
  }
  shown = shownByKey.get(KEY) ?? false;
  return null;
}
function Chat({ focused, botId = 'helper' }: { focused: boolean; botId?: string }) {
  usePartnerConversationVisit({ enabled: focused, userId: 'u', deviceId: 'mac', botId });
  return null;
}
function App({
  screen,
  chatMounted,
  wide = false,
  botId = 'helper',
  rows = defaultRows,
}: {
  screen: 'home' | 'chat' | 'other';
  chatMounted: boolean;
  wide?: boolean;
  botId?: string;
  rows?: readonly any[];
}) {
  return el(Fragment, null,
    el(RemoteSessionStoreSubscriptionGate, { enabled: wide || screen === 'home', children: el(HomeList, { rows }) }),
    chatMounted ? el(Chat, { focused: screen === 'chat', botId }) : null);
}
let root: Root;
const show = (
  screen: 'home' | 'chat' | 'other',
  chatMounted = screen === 'chat',
  wide = false,
  botId = 'helper',
  rows = defaultRows,
) => act(async () => root.render(el(App, { screen, chatMounted, wide, botId, rows })));
const finish = (id: string, at: number) => act(async () => { remoteSessionStore.applySessionPatch('mac', id, { title: `done:${at}` }); });
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(1_000);
  h.disk.clear();
  remoteSessionStore.clear();
  resetMobilePartnerTaskDoneAckForTests();
  resetPartnerConversationVisitsForTests();
  root = createRoot(document.createElement('div'));
});
afterEach(() => { act(() => root.unmount()); remoteSessionStore.clear(); vi.useRealTimers(); });

it.each([true, false])('clears a result that finished while the conversation covered home (screen still mounted: %s)', async (mounted) => {
  remoteSessionStore.setDeviceSessions('mac', 'Mac', [session('a', 'running')]);
  await show('home'); await show('chat');
  vi.setSystemTime(60_000);
  await finish('a', 60_000);
  vi.setSystemTime(300_000);
  await show('home', mounted);
  expect(shown).toBe(false);
});
it('lights a result that finishes after returning home', async () => {
  remoteSessionStore.setDeviceSessions('mac', 'Mac', [session('a', 'running')]);
  await show('home'); await show('chat'); await show('home', false);
  vi.setSystemTime(5_000);
  await finish('a', 5_000);
  expect(shown).toBe(true);
});
it('does not consume the visit from the paused list while another screen is open', async () => {
  remoteSessionStore.setDeviceSessions('mac', 'Mac', [session('a', 'running')]);
  await show('home'); await show('chat');
  await finish('a', 900);
  await show('other', false);
  vi.setSystemTime(5_000);
  await show('home', false);
  expect(shown).toBe(false);
});
it('clears live on a wide layout and lights later results', async () => {
  remoteSessionStore.setDeviceSessions('mac', 'Mac', [session('a', 'running'), session('b', 'running')]);
  await show('home', false, true); await show('chat', true, true);
  await finish('a', 2_000);
  expect(shown).toBe(false);
  await show('home', false, true);
  await finish('b', 3_000);
  expect(shown).toBe(true);
});
it('clears the first ever task that finishes while covered', async () => {
  await show('home'); await show('chat');
  await act(async () => { remoteSessionStore.setDeviceSessions('mac', 'Mac', [session('a', 'done:900')]); });
  await show('home', false);
  expect(shown).toBe(false);
});
it('two open conversations count as one visit until both close', async () => {
  remoteSessionStore.setDeviceSessions('mac', 'Mac', [session('a', 'running'), session('b', 'running')]);
  const Two = ({ n }: { n: number }) => el(Fragment, null, el(RemoteSessionStoreSubscriptionGate, { enabled: true, children: el(HomeList) }), ...Array.from({ length: n }, (_, i) => el(Chat, { key: i, focused: true })));
  await act(async () => root.render(el(Two, { n: 2 })));
  await act(async () => root.render(el(Two, { n: 1 })));
  await finish('a', 2_000);
  expect(shown).toBe(false);
  await act(async () => root.render(el(Two, { n: 0 })));
  await finish('b', 3_000);
  expect(shown).toBe(true);
});

it.each([false, true])('lights the first unseen task after leaving a 0-task partner (wide layout: %s)', async (wide) => {
  remoteSessionStore.setDeviceSessions('mac', 'Mac', []);
  await show('home', false, wide);
  await show('chat', true, wide);
  await show('home', false, wide);
  vi.setSystemTime(10_000);
  await act(async () => { remoteSessionStore.setDeviceSessions('mac', 'Mac', [session('first', 'done:10000')]); });
  expect(shown).toBe(true);
});

it('consumes the pending visit on resume even when no session changed while covered', async () => {
  remoteSessionStore.setDeviceSessions('mac', 'Mac', [session('a', 'running')]);
  await show('home');
  await show('chat');
  await show('other', false);
  vi.setSystemTime(3_000);
  await show('home', false);
  vi.setSystemTime(10_000);
  await finish('a', 10_000);
  expect(shown).toBe(true);
});

it('retires a cold-start pending visit once the host loads with 0 tasks so later completions light up', async () => {
  await show('chat', true);
  await show('home', false);
  vi.setSystemTime(2_000);
  await act(async () => { remoteSessionStore.setDeviceSessions('mac', 'Mac', []); });
  vi.setSystemTime(10_000);
  await act(async () => { remoteSessionStore.setDeviceSessions('mac', 'Mac', [session('late', 'done:10000')]); });
  expect(shown).toBe(true);
});

it('isolates visits across multiple partners when switching directly between them while covered', async () => {
  const multiRows = [rowOf('helper'), rowOf('coder'), rowOf('reviewer')];
  remoteSessionStore.setDeviceSessions('mac', 'Mac', [
    session('t-helper', 'running', 'helper'),
    session('t-coder', 'running', 'coder'),
    session('t-reviewer', 'running', 'reviewer'),
  ]);
  await show('home', false, false, 'helper', multiRows);
  await show('chat', true, false, 'helper', multiRows);
  await finish('t-helper', 2_000);
  await finish('t-reviewer', 2_100);
  await show('chat', true, false, 'coder', multiRows);
  await finish('t-coder', 3_000);
  await show('home', false, false, 'coder', multiRows);
  expect(shownByKey.get(KEY)).toBe(false);
  expect(shownByKey.get(KEY_B)).toBe(false);
  expect(shownByKey.get(KEY_C)).toBe(true);
});

it('handles rapid enter and leave cycles before home resumes without swallowing later completions', async () => {
  remoteSessionStore.setDeviceSessions('mac', 'Mac', [session('a', 'running'), session('b', 'running')]);
  await show('home');
  await show('chat');
  await show('other', false);
  await show('chat');
  await finish('a', 2_000);
  await show('home', false);
  expect(shown).toBe(false);
  vi.setSystemTime(5_000);
  await finish('b', 5_000);
  expect(shown).toBe(true);
});
