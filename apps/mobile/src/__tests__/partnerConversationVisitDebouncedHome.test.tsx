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
import { RemoteSessionStoreSubscriptionGate, remoteSessionStore, useRemoteHomeSessions, useRemoteHomeStatusVersion } from '../session/remoteSessionStore';

const KEY = JSON.stringify(['mac', 'helper']);
const row = {
  key: 'mac:helper',
  host: { deviceId: 'mac', deviceName: 'Mac' },
  item: { ref: { collectionId: 'teammates', kind: 'bot', id: 'helper' }, revision: '1', links: [], display: { title: 'helper' } },
} as any;
const rows = [row];
const keyForRow = (entry: { host: { deviceId: string }; item: { ref: { id: string } } }) =>
  JSON.stringify([entry.host.deviceId, entry.item.ref.id]);
const session = (id: string, title: string) => ({
  id, userId: 'owner', title, status: 'active', workingDir: '/repo', workspaceKind: 'project',
  model: 'm', agentKind: 'codex', effort: '', permissionMode: 'default', fastMode: false,
  userSendAt: null, createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
  companion: { id: 'helper' },
}) as any;

let shown = false;
function HomeList({ userId = 'u', homeRows = rows }: { userId?: string; homeRows?: readonly any[] }) {
  const sessions = useRemoteHomeSessions();
  const statusVersion = useRemoteHomeStatusVersion();
  const acks = useMobilePartnerTaskDoneAckMap(userId);
  const summaries = useMemo(() => {
    void statusVersion;
    const byKey = new Map<string, { unreadDoneCount: number; unreadDoneKeys: string[] }>();
    if (sessions.length === 0) return byKey as any;
    const entry = { unreadDoneCount: 0, unreadDoneKeys: [] as string[] };
    for (const s of sessions) {
      if (s.title.startsWith('done:')) {
        entry.unreadDoneCount += 1;
        entry.unreadDoneKeys.push(JSON.stringify(['mac', s.id, Number(s.title.slice(5))]));
      }
      const activity = remoteSessionStore.getSessionLiveActivity(s.id, 'mac');
      if (activity?.phase === 'completed' && activity.attention === true) {
        entry.unreadDoneCount += 1;
        entry.unreadDoneKeys.push(JSON.stringify(['mac', `${s.id}-live`, 1]));
      }
    }
    byKey.set(KEY, entry);
    return byKey as any;
  }, [sessions, statusVersion]);
  usePartnerConversationVisitAcknowledgements({ userId, rows: homeRows, summaries, keyForRow });
  shown = hasUnacknowledgedPartnerTaskDone(summaries.get(KEY), { partnerKey: KEY, acknowledgements: acks });
  return null;
}
function Chat({ userId = 'u', deviceId = 'mac' }: { userId?: string; deviceId?: string }) {
  usePartnerConversationVisit({ enabled: true, userId, deviceId, botId: 'helper' });
  return null;
}
function App({
  homeMounted,
  chatMounted,
  gateEnabled,
  userId = 'u',
  chatUserId = userId,
  chatDeviceId = 'mac',
  homeRows = rows,
}: {
  homeMounted: boolean;
  chatMounted: boolean;
  gateEnabled: boolean;
  userId?: string;
  chatUserId?: string;
  chatDeviceId?: string;
  homeRows?: readonly any[];
}) {
  return el(Fragment, null,
    homeMounted ? el(RemoteSessionStoreSubscriptionGate, { enabled: gateEnabled, children: el(HomeList, { userId, homeRows }) }) : null,
    chatMounted ? el(Chat, { userId: chatUserId, deviceId: chatDeviceId }) : null);
}
let root: Root;
const show = (props: Parameters<typeof App>[0]) => act(() => root.render(el(App, props)));
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(5_000);
  h.disk.clear();
  remoteSessionStore.clear();
  resetMobilePartnerTaskDoneAckForTests();
  resetPartnerConversationVisitsForTests();
  root = createRoot(document.createElement('div'));
});
afterEach(() => {
  act(() => root.unmount());
  remoteSessionStore.clear();
  vi.useRealTimers();
});

it('clears a completion seen in a cold-start visit after the debounced first home list load', () => {
  show({ homeMounted: false, chatMounted: true, gateEnabled: true });
  vi.setSystemTime(6_000);
  show({ homeMounted: true, chatMounted: false, gateEnabled: true });
  act(() => {
    remoteSessionStore.updateInBackground(() => remoteSessionStore.batch(() => {
      remoteSessionStore.setDeviceSessions('mac', 'Mac', [session('a', 'done:2000')]);
    }));
  });
  act(() => { vi.advanceTimersByTime(1_000); });
  expect(shown).toBe(false);
});

it('clears a completion finished while covered even when the home list publishes after returning home', () => {
  remoteSessionStore.setDeviceSessions('mac', 'Mac', [session('a', 'running')]);
  show({ homeMounted: true, chatMounted: false, gateEnabled: true });
  show({ homeMounted: true, chatMounted: true, gateEnabled: false });
  vi.setSystemTime(3_000);
  act(() => {
    remoteSessionStore.applyRemotePush('mac', 'local-db:sessions:patched', { sessionId: 'a', patch: { title: 'done:3000' } });
  });
  show({ homeMounted: true, chatMounted: false, gateEnabled: true });
  act(() => { vi.advanceTimersByTime(1_000); });
  expect(shown).toBe(false);
});

it('clears a completion held in the session patch emit window after the home list timer already fired', () => {
  vi.setSystemTime(10_000);
  remoteSessionStore.setDeviceSessions('mac', 'Mac', [session('a', 'running')]);
  show({ homeMounted: true, chatMounted: false, gateEnabled: true });
  show({ homeMounted: true, chatMounted: true, gateEnabled: false });
  act(() => {
    remoteSessionStore.applyRemotePush('mac', 'local-db:sessions:patched', { sessionId: 'a', patch: { title: 'progress-1' } });
  });
  act(() => { vi.advanceTimersByTime(180); });
  act(() => {
    remoteSessionStore.applyRemotePush('mac', 'local-db:sessions:patched', { sessionId: 'a', patch: { title: 'progress-2' } });
  });
  act(() => { vi.advanceTimersByTime(40); });
  act(() => {
    remoteSessionStore.applyRemotePush('mac', 'local-db:sessions:patched', { sessionId: 'a', patch: { title: 'done:2200' } });
  });
  act(() => { vi.advanceTimersByTime(10); });
  show({ homeMounted: true, chatMounted: false, gateEnabled: true });
  act(() => { vi.advanceTimersByTime(1_000); });
  expect(shown).toBe(false);
});

it('clears a completion held in the terminal activity emit window after returning home', () => {
  vi.setSystemTime(10_000);
  remoteSessionStore.setDeviceSessions('mac', 'Mac', [session('a', 'running'), session('b', 'running')]);
  show({ homeMounted: true, chatMounted: false, gateEnabled: true });
  const activity = (sessionId: string, completionToken: string) => act(() => {
    remoteSessionStore.applySessionActivity('mac', { sessionId, phase: 'completed', attention: true, completionToken });
  });
  activity('a', 'a-1');
  act(() => { vi.advanceTimersByTime(10); });
  activity('a', 'a-2');
  act(() => { vi.advanceTimersByTime(10); });
  show({ homeMounted: true, chatMounted: true, gateEnabled: false });
  activity('a', 'a-3');
  act(() => { vi.advanceTimersByTime(10); });
  activity('b', 'b-1');
  act(() => { vi.advanceTimersByTime(10); });
  show({ homeMounted: true, chatMounted: false, gateEnabled: true });
  act(() => { vi.advanceTimersByTime(1_000); });
  expect(shown).toBe(false);
});

it('does not flush the home list during the resume merge window for a visit left by another account', () => {
  vi.setSystemTime(10_000);
  remoteSessionStore.setDeviceSessions('mac', 'Mac', [session('a', 'running')]);
  show({ homeMounted: true, chatMounted: false, gateEnabled: true, userId: 'u1' });
  show({ homeMounted: true, chatMounted: true, gateEnabled: false, userId: 'u1' });
  show({ homeMounted: true, chatMounted: false, gateEnabled: false, userId: 'u1' });
  show({ homeMounted: true, chatMounted: false, gateEnabled: false, userId: 'u2' });
  vi.setSystemTime(20_000);
  act(() => { remoteSessionStore.settleHomeListAfterResume(); });
  act(() => {
    remoteSessionStore.applyRemotePush('mac', 'local-db:sessions:patched', { sessionId: 'a', patch: { title: 'done:20000' } });
  });
  show({ homeMounted: true, chatMounted: false, gateEnabled: true, userId: 'u2' });
  expect(shown).toBe(false);
  act(() => { vi.advanceTimersByTime(800); });
  expect(shown).toBe(true);
});

it('does not flush the home list during the resume merge window for a visit to a device that has not loaded', () => {
  vi.setSystemTime(10_000);
  const otherRow = {
    key: 'other:helper',
    host: { deviceId: 'other', deviceName: 'Other' },
    item: { ref: { collectionId: 'teammates', kind: 'bot', id: 'helper' }, revision: '1', links: [], display: { title: 'helper' } },
  } as any;
  remoteSessionStore.setDeviceSessions('mac', 'Mac', [session('a', 'running')]);
  show({ homeMounted: true, chatMounted: true, gateEnabled: false, chatDeviceId: 'other' });
  show({ homeMounted: true, chatMounted: false, gateEnabled: false, homeRows: [row, otherRow] });
  vi.setSystemTime(20_000);
  act(() => { remoteSessionStore.settleHomeListAfterResume(); });
  act(() => {
    remoteSessionStore.applyRemotePush('mac', 'local-db:sessions:patched', { sessionId: 'a', patch: { title: 'done:20000' } });
  });
  show({ homeMounted: true, chatMounted: false, gateEnabled: true, homeRows: [row, otherRow] });
  expect(shown).toBe(false);
  act(() => { vi.advanceTimersByTime(800); });
  expect(shown).toBe(true);
});
