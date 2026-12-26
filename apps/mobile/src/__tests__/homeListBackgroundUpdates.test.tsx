// @vitest-environment jsdom
import { act, createElement, useMemo, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { collectHomeListSnapshot, HOME_SCHEDULE_INDEX_KEY } from '@/session/homeListSnapshot';
import { getHomeViewSession } from '@/session/homeViewSession';
import { buildMobileHomePresentation } from '@/session/mobileHome';
import { remoteSessionStore, useRemoteHomeSessions, useRemoteHomeStatusVersion } from '@/session/remoteSessionStore';
import type { RemoteSession } from '@/session/types';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const COMPUTERS = ['mac', 'studio', 'cloud'];
let root: Root;
let container: HTMLDivElement;
let rebuilds = 0;
let setFollowed: (update: (current: string[]) => string[]) => void;

function row(id: string, patch: Partial<RemoteSession> = {}): RemoteSession {
  return {
    id, userId: 'owner', title: id, status: 'active', workingDir: '', workspaceKind: 'dialogue',
    model: 'model', agentKind: 'codex', effort: '', permissionMode: 'default', fastMode: false,
    userSendAt: null, createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z', ...patch,
  };
}

function TaskList() {
  const sessions = useRemoteHomeSessions();
  const statusVersion = useRemoteHomeStatusVersion();
  const [followed, updateFollowed] = useState<string[]>([]);
  setFollowed = updateFollowed;
  const home = useMemo(() => {
    void statusVersion;
    rebuilds += 1;
    return buildMobileHomePresentation({ sessions });
  }, [sessions, statusVersion, followed]);
  const titles = [...home.pinned, ...home.chats].map(item => (item.session.pinnedAt ? '*' : '') + item.session.title).sort();
  return `${titles.join(',')}|${followed.join(',')}`;
}

const patchFromComputer = (deviceId: string, sessionId: string, patch: Partial<RemoteSession>) =>
  act(() => remoteSessionStore.applyRemotePush(deviceId, 'local-db:sessions:patched', { sessionId, patch }));

beforeEach(() => {
  vi.useFakeTimers();
  remoteSessionStore.clear();
  for (const deviceId of COMPUTERS) remoteSessionStore.setDeviceSessions(deviceId, deviceId, [row(`${deviceId}-1`), row(`${deviceId}-2`)]);
  container = document.createElement('div');
  root = createRoot(container);
  act(() => root.render(createElement(TaskList)));
  rebuilds = 0;
});

afterEach(() => {
  act(() => root.unmount());
  remoteSessionStore.clear();
  vi.useRealTimers();
});

it('rebuilds the list once for a burst of updates from several computers', () => {
  for (let round = 1; round <= 5; round += 1) {
    for (const deviceId of COMPUTERS) {
      patchFromComputer(deviceId, `${deviceId}-1`, { title: `${deviceId} round ${round}` });
      act(() => remoteSessionStore.updateWithHomeList(() => setFollowed(() => [`${deviceId}-${round}`])));
    }
  }
  expect(rebuilds).toBe(0);
  act(() => { vi.advanceTimersByTime(200); });
  expect(container.textContent).toBe('cloud round 5,cloud-2,mac round 5,mac-2,studio round 5,studio-2|cloud-5');
  expect(rebuilds).toBe(1);
});

it.each([
  ['archive', () => remoteSessionStore.applySessionPatch('mac', 'mac-1', { status: 'archived' }), 'cloud-1,cloud-2,mac-2,studio renamed,studio-2|'],
  ['pin', () => remoteSessionStore.applySessionPatch('mac', 'mac-1', { pinnedAt: '2026-01-02T00:00:00Z' }), '*mac-1,cloud-1,cloud-2,mac-2,studio renamed,studio-2|'],
  ['rename', () => remoteSessionStore.applySessionPatch('mac', 'mac-1', { title: 'mine' }), 'cloud-1,cloud-2,mac-2,mine,studio renamed,studio-2|'],
])('shows my own %s at once while other updates are still being gathered', (_action, act1, expected) => {
  patchFromComputer('studio', 'studio-1', { title: 'studio renamed' });
  expect(container.textContent).not.toContain('studio renamed');
  act(act1);
  expect(container.textContent).toBe(expected);
  expect(rebuilds).toBe(1);
  act(() => { vi.advanceTimersByTime(1_000); });
  expect(rebuilds).toBe(1);
});

it('gathers updates for longer just after returning to the app, then goes back to the usual pace', () => {
  remoteSessionStore.settleHomeListAfterResume();
  for (const deviceId of COMPUTERS) {
    patchFromComputer(deviceId, `${deviceId}-1`, { title: `${deviceId} caught up` });
    act(() => { vi.advanceTimersByTime(250); });
  }
  expect(rebuilds).toBe(0);
  act(() => { vi.advanceTimersByTime(50); });
  expect(container.textContent).toBe('cloud caught up,cloud-2,mac caught up,mac-2,studio caught up,studio-2|');
  expect(rebuilds).toBe(1);
  act(() => { vi.advanceTimersByTime(4_000); });
  patchFromComputer('mac', 'mac-1', { title: 'later' });
  act(() => { vi.advanceTimersByTime(200); });
  expect(container.textContent).toContain('later');
  expect(rebuilds).toBe(2);
});

it('drops gathered updates when the account is cleared', () => {
  act(() => remoteSessionStore.updateWithHomeList(() => setFollowed(() => ['previous account'])));
  act(() => {
    remoteSessionStore.clear();
    vi.advanceTimersByTime(1_000);
  });
  expect(container.textContent).toBe('|');
});

it('saves a snapshot that already includes background updates still waiting to publish', () => {
  const marker = new Map([['mac-1', { hasActiveFollowUp: true }]]);
  remoteSessionStore.updateWithHomeList(() => getHomeViewSession().write(HOME_SCHEDULE_INDEX_KEY, marker));
  expect(getHomeViewSession().read(HOME_SCHEDULE_INDEX_KEY, () => new Map())).not.toBe(marker);
  expect(collectHomeListSnapshot().scheduleIndex?.get('mac-1')).toEqual({ hasActiveFollowUp: true });
});
