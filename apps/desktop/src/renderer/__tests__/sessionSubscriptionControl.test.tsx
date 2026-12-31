// @vitest-environment jsdom
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SessionSubscriptionAccountProvider, useSessionSubscriptionAccount } from '../components/new-chat/SessionSubscriptionAccount';
import { getDataOwnerGeneration, setDataOwnerGeneration } from '../contexts/dataOwnerGeneration';

vi.mock('@/contexts/AuthContext', () => ({ useOptionalDataOwnerGeneration: () => getDataOwnerGeneration().generation }));
vi.mock('@/hooks/useWindowVisible', () => ({ useDocumentVisible: () => true }));

const PRIMARY = 'maker:subscription-accounts';
const OLDER = 'maker:usage:account';
const EVENTS = ['onPresenceChanged', 'onStatusChanged', 'onPeerLinkReset', 'onPeerLinkReopened', 'onControlTargetChanged'];
type Request = { id: string; channel: string; resolve(value: unknown): void; reject(error: Error): void };
let listeners: Record<string, Set<(event: unknown) => void>>;
let disabled: Set<string>;
let requests: Request[];
let reply: ((id: string, channel: string) => unknown) | null;
let localReads: number;
let getState: () => Promise<unknown>;
let serial = 0;

const bound = (identity: string) => ({ providerId: 'openai', state: 'bound',
  account: { isDefault: false, number: 1, identity, paused: false, status: 'ready' } });
const failure = (code: string) => new Error(`[${code}] test failure`);
const nextOwner = () => setDataOwnerGeneration(`owner-20318-${++serial}`, serial);
const advance = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const settle = (run: () => void) => act(async () => { run(); });
const emit = (name: string, event: unknown) => { for (const listener of [...listeners[name]!]) listener(event); };
const setEnabled = (id: string, enabled: boolean) => {
  if (enabled) disabled.delete(id); else disabled.add(id);
  emit('onControlTargetChanged', { deviceId: id, enabled, disabledControlDeviceIds: [...disabled] });
};
const channels = (id = 'peer') => requests.filter(request => request.id === id).map(request => request.channel);

function Account({ id }: { id: string | null }) {
  return <div role="status" aria-label="account">{JSON.stringify(useSessionSubscriptionAccount('openai', id))}</div>;
}
const tree = (id: string | null = 'peer', refreshKey?: string) => (
  <SessionSubscriptionAccountProvider providerId="openai" routeProviderId="openai" deviceId={id}
    sessionId="task" nativeSessionId="native" refreshKey={refreshKey}><Account id={id} /></SessionSubscriptionAccountProvider>
);

beforeEach(() => {
  vi.useFakeTimers();
  listeners = Object.fromEntries(EVENTS.map(name => [name, new Set()]));
  disabled = new Set();
  requests = [];
  reply = null;
  localReads = 0;
  getState = async () => ({ linkStatus: 'online', disabledControlDeviceIds: [...disabled] });
  nextOwner();
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: {
    subscriptionAccounts: { sessionAccount: async () => { localReads++; return bound('local'); }, onChanged: () => () => {} },
    deviceLink: {
      ...Object.fromEntries(EVENTS.map(name => [name, (listener: (event: unknown) => void) => {
        listeners[name]!.add(listener);
        return () => listeners[name]!.delete(listener);
      }])),
      getState: () => getState(),
      invoke: (id: string, channel: string) => new Promise((resolve, reject) => {
        requests.push({ id, channel, resolve, reject });
        if (disabled.has(id)) reject(failure('DEVICE_LINK_CONTROL_DISABLED'));
        else if (reply) {
          const value = reply(id, channel);
          if (value instanceof Error) reject(value); else resolve(value);
        }
      }),
    },
  } });
});
afterEach(() => {
  cleanup();
  setDataOwnerGeneration(null);
  vi.useRealTimers();
});

it('stops reading while control is off, keeps the shown account and reads once when enabled', async () => {
  const page = render(tree());
  await advance();
  await settle(() => requests[0]!.resolve(bound('shown')));
  const shown = page.container.innerHTML;
  await advance(60_000);
  expect(channels()).toEqual([PRIMARY, PRIMARY]);
  act(() => setEnabled('peer', false));
  await settle(() => requests[1]!.resolve(bound('late')));
  page.rerender(tree('peer', 'turn-finished'));
  act(() => {
    emit('onPeerLinkReset', { deviceId: 'peer' });
    emit('onPeerLinkReopened', { deviceId: 'peer' });
    window.dispatchEvent(new Event('focus'));
  });
  await advance(180_000);
  expect(channels()).toHaveLength(2);
  expect(page.container.innerHTML).toBe(shown);

  requests = [];
  reply = () => bound('updated');
  act(() => setEnabled('peer', true));
  act(() => setEnabled('peer', true));
  await advance(59_999);
  expect(channels()).toEqual([PRIMARY]);
  expect(page.container.textContent).toContain('updated');
  await advance(1);
  expect(channels()).toHaveLength(2);
});

it.each(['success', 'failure'])('leaves an interrupted first read in the existing failure state (%s)', async outcome => {
  const failed = render(tree());
  await advance();
  await settle(() => requests[0]!.reject(failure('DEVICE_LINK_TIMEOUT')));
  await settle(() => requests[1]!.reject(failure('DEVICE_LINK_TIMEOUT')));
  const expected = failed.container.innerHTML;
  failed.unmount();
  nextOwner();
  requests = [];

  const page = render(tree());
  await advance();
  act(() => setEnabled('peer', false));
  await settle(() => outcome === 'success' ? requests[0]!.resolve(bound('late')) : requests[0]!.reject(failure('DEVICE_LINK_LINK_NOT_OPEN')));
  await advance(120_000);
  expect(channels()).toEqual([PRIMARY]);
  expect(page.container.innerHTML).toBe(expected);
  reply = () => bound('recovered');
  act(() => setEnabled('peer', true));
  await advance();
  expect(channels()).toEqual([PRIMARY, PRIMARY]);
  expect(page.container.textContent).toContain('recovered');
});

it.each([false, true])('does not start the older read for an interrupted request (enabled again=%s)', async enabledAgain => {
  render(tree());
  await advance();
  await settle(() => {
    setEnabled('peer', false);
    if (!enabledAgain) requests[0]!.reject(failure('DEVICE_LINK_LINK_NOT_OPEN'));
  });
  if (enabledAgain) {
    act(() => setEnabled('peer', true));
    await settle(() => requests[0]!.reject(failure('DEVICE_LINK_LINK_NOT_OPEN')));
  }
  expect(channels()).toEqual(enabledAgain ? [PRIMARY, PRIMARY] : [PRIMARY]);
});

it.each([PRIMARY, OLDER])('stops after a local refusal of %s even before the control event', async refused => {
  render(tree());
  await advance();
  await settle(() => requests[0]!.resolve(bound('shown')));
  requests = [];
  await advance(60_000);
  if (refused === OLDER) await settle(() => requests[0]!.reject(failure('DEVICE_LINK_TIMEOUT')));
  disabled.add('peer');
  await settle(() => requests.at(-1)!.reject(failure('DEVICE_LINK_CONTROL_DISABLED')));
  await advance(180_000);
  expect(channels()).toEqual(refused === PRIMARY ? [PRIMARY] : [PRIMARY, OLDER]);
  requests = [];
  reply = () => bound('recovered');
  act(() => setEnabled('peer', true));
  await advance();
  expect(channels()).toEqual([PRIMARY]);
});

it.each(['pending', 'failed', 'on', 'off'])('treats only a loaded off setting as off (%s)', async setting => {
  reply = () => bound('shown');
  if (setting === 'pending') getState = () => new Promise(() => {});
  if (setting === 'failed') getState = async () => { throw new Error('unavailable'); };
  if (setting === 'off') disabled.add('peer');
  render(tree());
  await advance(120_000);
  expect(channels()).toHaveLength(setting === 'off' ? 1 : 3);
});

it('ignores an old refusal after control is enabled again before settings load', async () => {
  getState = () => new Promise(() => {});
  render(tree());
  await advance();
  act(() => setEnabled('peer', false));
  act(() => setEnabled('peer', true));
  await settle(() => requests[0]!.reject(failure('DEVICE_LINK_CONTROL_DISABLED')));
  await settle(() => requests[1]!.resolve(bound('shown')));
  await advance(60_000);
  expect(channels()).toEqual([PRIMARY, PRIMARY, PRIMARY]);
});

it.each(['REMOTE_DISABLED', 'PERMISSION_DENIED', 'ACCESS_REVOKED'])('keeps the existing cadence after a host refusal (%s)', async code => {
  reply = () => failure(`DEVICE_LINK_${code}`);
  render(tree());
  await advance(120_000);
  expect(channels()).toEqual([PRIMARY, OLDER, PRIMARY, OLDER, PRIMARY, OLDER]);
});

it('does not carry the retained account to another computer or owner', async () => {
  reply = id => bound(`${id}-first`);
  const page = render(tree());
  await advance();
  act(() => setEnabled('peer', false));
  page.rerender(tree('near'));
  expect(page.container.textContent).not.toContain('peer-first');
  await advance();
  expect(page.container.textContent).toContain('near-first');
  page.rerender(tree());
  expect(page.container.textContent).toContain('peer-first');
  nextOwner();
  page.rerender(tree());
  await advance(120_000);
  expect(page.container.textContent).not.toContain('-first');
  reply = () => bound('second-owner');
  act(() => setEnabled('peer', true));
  await advance();
  expect(page.container.textContent).toContain('second-owner');
});

it('leaves local and neighboring reads running and cleans up on exit', async () => {
  reply = id => bound(id);
  const page = render(<>{tree(null)}{tree('near')}{tree()}</>);
  await advance();
  act(() => setEnabled('peer', false));
  requests = [];
  localReads = 0;
  await advance(180_000);
  expect([localReads, channels('near').length, channels().length]).toEqual([3, 3, 0]);
  page.unmount();
  act(() => { window.dispatchEvent(new Event('focus')); });
  expect(Object.values(listeners).every(set => set.size === 0)).toBe(true);
  expect(vi.getTimerCount()).toBe(0);
  expect(channels('near')).toHaveLength(3);
});
