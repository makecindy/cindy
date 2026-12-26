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
import { RemoteSessionStoreSubscriptionGate, remoteSessionStore, useRemoteHomeSessions } from '../session/remoteSessionStore';

const KEY = JSON.stringify(['mac', 'helper']);
const rowOf = (botId: string) => ({
  key: `mac:${botId}`,
  host: { deviceId: 'mac', deviceName: 'Mac' },
  item: { ref: { collectionId: 'teammates', kind: 'bot', id: botId }, revision: '1', links: [], display: { title: botId } },
}) as any;
const rows = [rowOf('helper')];
const keyForRow = (entry: { host: { deviceId: string }; item: { ref: { id: string } } }) =>
  JSON.stringify([entry.host.deviceId, entry.item.ref.id]);
const session = (id: string, title: string) => ({
  id, userId: 'owner', title, status: 'active', workingDir: '/repo', workspaceKind: 'project',
  model: 'm', agentKind: 'codex', effort: '', permissionMode: 'default', fastMode: false,
  userSendAt: null, createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
  companion: { id: 'helper' },
}) as any;

let shown = false;
function HomeList() {
  const sessions = useRemoteHomeSessions();
  const acks = useMobilePartnerTaskDoneAckMap('u');
  const summaries = useMemo(() => {
    const byKey = new Map<string, { unreadDoneCount: number; unreadDoneKeys: string[] }>();
    for (const s of sessions) {
      const botId = s.companion?.id ?? 'helper';
      const partnerKey = JSON.stringify(['mac', botId]);
      const entry = byKey.get(partnerKey) ?? { unreadDoneCount: 0, unreadDoneKeys: [] as string[] };
      if (s.title.startsWith('done:')) {
        entry.unreadDoneCount += 1;
        entry.unreadDoneKeys.push(JSON.stringify(['mac', s.id, Number(s.title.slice(5))]));
      }
      byKey.set(partnerKey, entry);
    }
    return byKey as any;
  }, [sessions]);
  usePartnerConversationVisitAcknowledgements({ userId: 'u', rows, summaries, keyForRow });
  shown = hasUnacknowledgedPartnerTaskDone(summaries.get(KEY), { partnerKey: KEY, acknowledgements: acks });
  return null;
}
function Chat({ focused, botId = 'helper' }: { focused: boolean; botId?: string }) {
  usePartnerConversationVisit({ enabled: focused, userId: 'u', deviceId: 'mac', botId });
  return null;
}
function App({ homeMounted, chatMounted, focused, gateEnabled }: { homeMounted: boolean; chatMounted: boolean; focused: boolean; gateEnabled: boolean }) {
  return el(Fragment, null,
    homeMounted ? el(RemoteSessionStoreSubscriptionGate, { enabled: gateEnabled, children: el(HomeList) }) : null,
    chatMounted ? el(Chat, { focused }) : null);
}
let root: Root;
const show = (props: { homeMounted: boolean; chatMounted: boolean; focused: boolean; gateEnabled: boolean }) =>
  act(() => root.render(el(App, props)));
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

it('clears a completion seen during a cold-start visit after the debounced home list loads', () => {
  show({ homeMounted: false, chatMounted: true, focused: true, gateEnabled: true });
  vi.setSystemTime(6_000);
  show({ homeMounted: true, chatMounted: false, focused: false, gateEnabled: true });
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
  show({ homeMounted: true, chatMounted: false, focused: false, gateEnabled: true });
  show({ homeMounted: true, chatMounted: true, focused: true, gateEnabled: false });
  vi.setSystemTime(7_000);
  act(() => {
    remoteSessionStore.applyRemotePush('mac', 'local-db:sessions:patched', { sessionId: 'a', patch: { title: 'done:7000' } });
  });
  show({ homeMounted: true, chatMounted: false, focused: false, gateEnabled: true });
  act(() => { vi.advanceTimersByTime(1_000); });
  expect(shown).toBe(false);
});

it('clears a completion finished while covered before the throttled patch emit publishes the home list', () => {
  remoteSessionStore.setDeviceSessions('mac', 'Mac', [session('a', 'running')]);
  show({ homeMounted: true, chatMounted: false, focused: false, gateEnabled: true });
  show({ homeMounted: true, chatMounted: true, focused: true, gateEnabled: false });
  vi.setSystemTime(7_000);
  act(() => {
    remoteSessionStore.applyRemotePush('mac', 'local-db:sessions:patched', { sessionId: 'a', patch: { totalTokenUsage: 120 } });
    remoteSessionStore.applyRemotePush('mac', 'local-db:sessions:patched', { sessionId: 'a', patch: { title: 'done:7000' } });
  });
  show({ homeMounted: true, chatMounted: false, focused: false, gateEnabled: true });
  act(() => { vi.advanceTimersByTime(1_000); });
  expect(shown).toBe(false);
});
