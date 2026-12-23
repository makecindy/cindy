// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { beforeEach, expect, it, vi } from 'vitest';

vi.mock('react-native', () => ({
  Platform: { OS: 'ios' },
  AppState: { currentState: 'active', addEventListener: () => ({ remove: () => undefined }) },
}));
vi.mock('@react-native-async-storage/async-storage', () => ({
  default: { getItem: async () => null, setItem: async () => undefined, removeItem: async () => undefined },
}));

import {
  remoteSessionStore,
  useRemoteHomeStatusVersion,
  useRemoteRunningStepVersion,
  useRemoteSessionRunningStep,
} from '@/session/remoteSessionStore';
import { buildRemoteSessionCardPreview, type RemoteSessionListItem } from '@/session/sessionList';
import type { RemoteSession } from '@/session/types';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const row = (id: string): RemoteSession => ({
  id, userId: 'owner', title: id, workingDir: '/repo', workspaceKind: 'project', model: 'model', effort: 'medium',
  permissionMode: 'default', fastMode: false, agentKind: 'cc', status: 'active', userSendAt: null,
  createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
});

beforeEach(() => {
  vi.useFakeTimers();
  remoteSessionStore.clear();
  remoteSessionStore.setDeviceSessions('mac', 'Mac', [row('a'), row('b')]);
  return () => {
    remoteSessionStore.clear();
    vi.useRealTimers();
  };
});

async function step(sessionId: string, compactDetail: string) {
  await act(async () => {
    remoteSessionStore.applyRemotePush('mac', 'local-db:sessions:activity', { sessionId, phase: 'running', compactDetail });
    vi.advanceTimersByTime(200);
  });
}

it('re-renders only the row that shows the new step', async () => {
  const renders = { list: 0, a: 0, b: 0, hidden: 0 };
  const shown: Record<string, string | undefined> = {};
  function List() { useRemoteHomeStatusVersion(); renders.list += 1; return null; }
  function Row({ id, name, enabled }: { id: string; name: 'a' | 'b' | 'hidden'; enabled: boolean }) {
    shown[name] = useRemoteSessionRunningStep(id, enabled);
    renders[name] += 1;
    return null;
  }
  await step('a', 'Reading');
  await step('b', 'Waiting on tests');
  const root = createRoot(document.createElement('div'));
  await act(async () => root.render([
    createElement(List, { key: 'list' }),
    createElement(Row, { key: 'a', id: 'a', name: 'a', enabled: true }),
    createElement(Row, { key: 'b', id: 'b', name: 'b', enabled: true }),
    createElement(Row, { key: 'hidden', id: 'a', name: 'hidden', enabled: false }),
  ]));
  expect(shown).toEqual({ a: 'Reading', b: 'Waiting on tests', hidden: undefined });
  const before = { ...renders };

  await step('a', 'Editing');
  expect(shown).toEqual({ a: 'Editing', b: 'Waiting on tests', hidden: undefined });
  expect(renders).toEqual({ ...before, a: before.a + 1 });
  await act(async () => root.unmount());
});

it('keeps search results following the step text only while a search is active', async () => {
  const versions: Record<string, number> = {};
  function Probe({ name, enabled }: { name: string; enabled: boolean }) {
    versions[name] = useRemoteRunningStepVersion(enabled);
    return null;
  }
  await step('a', 'Reading');
  const root = createRoot(document.createElement('div'));
  await act(async () => root.render([
    createElement(Probe, { key: 'on', name: 'on', enabled: true }),
    createElement(Probe, { key: 'off', name: 'off', enabled: false }),
  ]));
  const before = versions.on!;
  await step('a', 'Editing');
  expect(versions).toEqual({ on: before + 1, off: 0 });
  await act(async () => root.unmount());
});

it('previews the latest step while running and ignores it once the task is waiting', () => {
  const item = (phase: 'running' | 'needs-interaction') => ({
    session: row('a'), title: 'a', messagePreview: 'last message', pendingInteractionCount: 0,
    liveActivity: { sessionId: 'a', phase, compactDetail: 'Reading', attention: false },
  } as unknown as RemoteSessionListItem);
  expect(buildRemoteSessionCardPreview(item('running'), { running: true })).toBe('Reading');
  expect(buildRemoteSessionCardPreview(item('running'), { running: true, runningStep: 'Editing' })).toBe('Editing');
  expect(buildRemoteSessionCardPreview(item('needs-interaction'), { running: true, runningStep: 'Editing' })).not.toBe('Editing');
});
