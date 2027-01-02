// @vitest-environment jsdom
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { notifySessionsSubscriptionOutcome, type SessionsSubscriptionOutcome } from '@/device-link/sessionsSubscriptionOutcome';
import type { HomeDeviceConnectionState } from '@/session/homeDeviceSync';
import { useHomeDeviceConnectionUpdates } from '@/session/useHomeDeviceConnectionUpdates';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const targets = { current: new Set<string>() };
let root: Root;
let states: Record<string, HomeDeviceConnectionState>;
let update: (deviceId: string, state: HomeDeviceConnectionState) => void;

function Home() {
  const [current, setCurrent] = useState<Record<string, HomeDeviceConnectionState>>({});
  states = current;
  update = useHomeDeviceConnectionUpdates(setCurrent, targets);
  return null;
}
const set = (deviceId: string, state: HomeDeviceConnectionState) => act(async () => update(deviceId, state));
const answer = (deviceId: string, outcome: SessionsSubscriptionOutcome) =>
  act(async () => notifySessionsSubscriptionOutcome(deviceId, outcome));

beforeEach(async () => {
  targets.current = new Set(['studio']);
  root = createRoot(document.createElement('div'));
  await act(async () => root.render(<Home />));
});
afterEach(() => act(async () => root.unmount()));

it('records a computer whose Cindy closes after the list synced, and withdraws it once the computer confirms', async () => {
  await set('studio', 'syncing');
  await set('studio', 'idle');
  await answer('studio', 'appNotRunning');
  expect(states.studio).toBe('appNotRunning');
  await answer('studio', 'acknowledged');
  expect(states.studio).toBe('failed');
  await answer('studio', 'appNotRunning');
  expect(states.studio).toBe('appNotRunning');
});

it('leaves a sync in progress to report its own result', async () => {
  await set('studio', 'syncing');
  await answer('studio', 'appNotRunning');
  expect(states.studio).toBe('syncing');
  await answer('studio', 'acknowledged');
  expect(states.studio).toBe('syncing');
});

it('ignores computers the list does not sync', async () => {
  await answer('mini', 'appNotRunning');
  expect(states).toEqual({});
});
