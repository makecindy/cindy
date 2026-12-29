// @vitest-environment jsdom
import { act, createElement, useState, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { PresenceSnapshot } from '@cindy/device-link';

vi.mock('react-native', () => ({ Alert: { alert: vi.fn() } }));
vi.mock('react-i18next', () => {
  const translation = { t: (key: string) => key, i18n: { language: 'en' } };
  return { useTranslation: () => translation };
});
vi.mock('@/auth/AuthContext', () => ({ useAuth: () => ({ accountGeneration: 1 }) }));
vi.mock('@/auth/authOwnerGeneration', () => ({ getMobileAuthOwner: () => ({}), isMobileAuthOwnerCurrent: () => true }));
vi.mock('@/session/remoteSessionStore', () => ({ remoteSessionStore: { applySessionPatch: vi.fn() } }));
vi.mock('@/session/projectArchive', () => ({
  applyRemoteProjectArchive: vi.fn(), classifyProjectArchiveApplyOutcome: vi.fn(), previewRemoteProjectArchive: vi.fn(),
}));
vi.mock('@/device-link/DeviceLinkContext', () => ({
  useDeviceLink: () => { throw new Error('subscribed to the whole device link'); },
}));

import { DeviceLinkActionsContext, type DeviceLinkActionsValue } from '@/device-link/deviceLinkActions';
import { createDeviceLinkStateStore, DeviceLinkStateStoreContext, type DeviceLinkStateSnapshot } from '@/device-link/deviceLinkStateStore';
import { stackGestureOptions } from '@/platform/stackScreenOptions';
import { useCompanionGenerationCopy } from '@/session/useCompanionGenerationCopy';
import { useProjectArchiveAction } from '@/session/useProjectArchiveAction';

let host: HTMLDivElement;
let root: Root;
const invoke = vi.fn(async () => ({ blocks: [] }));
const actions = { invoke } as unknown as DeviceLinkActionsValue;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  invoke.mockClear();
  host = document.createElement('div');
  root = createRoot(host);
});
afterEach(() => act(async () => root.unmount()));

function snapshot(connectionEpoch: number, presence: number): DeviceLinkStateSnapshot {
  const peer = { deviceId: 'pc', busy: presence % 2 === 0, lastSeenAt: presence } as unknown as PresenceSnapshot;
  return {
    status: 'online', connectionEpoch, availabilityVersion: 0, presenceVersion: presence, rosterVersion: 0,
    lastPresenceSnapshot: peer, lastPresenceBatch: [peer],
    getConnectionState: () => ({ status: 'online', connectionEpoch, connectionIssue: null }),
    getPresenceAvailability: () => true,
  };
}

it('keeps the companion caption idle while computers report busy changes and re-reads it after a reconnect', async () => {
  const store = createDeviceLinkStateStore(snapshot(1, 0));
  let renders = 0;
  function Page() {
    renders += 1;
    useCompanionGenerationCopy({ deviceId: 'pc', botId: 'bot', phase: 'reading-memory', active: true, turnId: 'turn' });
    return null;
  }
  const wrap = (children: ReactNode) => createElement(DeviceLinkActionsContext.Provider, { value: actions },
    createElement(DeviceLinkStateStoreContext.Provider, { value: store }, children));
  await act(async () => root.render(wrap(createElement(Page))));
  expect(invoke).toHaveBeenCalledTimes(1);
  const mounted = renders;
  for (let presence = 1; presence <= 5; presence += 1) await act(async () => store.publish(snapshot(1, presence)));
  expect(renders).toBe(mounted);
  expect(invoke).toHaveBeenCalledTimes(1);
  await act(async () => store.publish(snapshot(2, 6)));
  expect(renders).toBe(mounted + 1);
  expect(invoke).toHaveBeenCalledTimes(2);
});

it('hands the same archive action to home rows on every home render', async () => {
  const seen = new Set<unknown>();
  let rerender: (value: number) => void = () => {};
  function Home() {
    rerender = useState(0)[1];
    seen.add(useProjectArchiveAction());
    return null;
  }
  await act(async () => root.render(createElement(DeviceLinkActionsContext.Provider, { value: actions }, createElement(Home))));
  for (let index = 1; index <= 3; index += 1) await act(async () => rerender(index));
  expect(seen.size).toBe(1);
});

it('reuses navigator options until the gesture state changes', () => {
  expect(stackGestureOptions(true)).toBe(stackGestureOptions(true));
  expect(stackGestureOptions(false)).not.toBe(stackGestureOptions(true));
});
