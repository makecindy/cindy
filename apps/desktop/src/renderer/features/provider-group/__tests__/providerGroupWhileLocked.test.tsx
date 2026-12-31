// @vitest-environment jsdom
import { act, cleanup, render, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { installHiddenAnimationGate } from '@/lib/hiddenAnimationGate';
import type { ProviderGroupConfig, ProviderGroupMember } from '../../../../shared/providerGroup';
import { useGroupMemberAccounts } from '../GroupMemberAccounts';
import { RemoteProviderGroupMembers } from '../RemoteProviderGroupMembers';
import { __testing as groupTesting, useProviderGroup } from '../useProviderGroup';

const HOUR_MS = 60 * 60_000;
const INTERVAL_MS = 15_000;

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => undefined },
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}));
vi.mock('@/contexts/AuthContext', () => ({ useOptionalAuthDeviceId: () => 'self' }));
vi.mock('../../provider-share/providerShareNames', () => ({
  providerShareComputerName: () => 'share',
  useProviderShareOwnerNameOf: () => () => null,
}));
vi.mock('../GroupMemberQuota', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../GroupMemberQuota')>()),
  GroupMemberQuota: () => null,
}));
vi.mock('@/hooks/useProviders', () => ({ useProviders: () => ({ providers: [] }) }));
vi.mock('@/hooks/useDevicesProviders', () => ({ useDevicesProviders: () => new Map() }));

const member: ProviderGroupMember = {
  key: 'device:vm:anthropic', kind: 'device', agentDeviceId: 'vm', providerId: 'anthropic', label: 'VM',
  limit: 4, weight: 1, paused: false,
};
const config: ProviderGroupConfig = { strategy: 'expiring', autoSwitch: true, members: [member] };

const reads: string[] = [];
let running = 1;
let remainingMs: number | null = null;
let hold: Promise<void> | null = null;
let fail = false;
let groupChanged: (() => void) | undefined;
let emitLocked: (locked: boolean) => void;
let emitHidden: (hidden: boolean, physicalHidden?: boolean) => void;
let disposeGate: () => void;
const count = (read: string) => reads.filter((entry) => entry === read).length;

async function answerGroup(read: string): Promise<unknown> {
  reads.push(read);
  const view = { providerId: 'anthropic', config, members: [{ ...member, state: 'available', running }],
    ...(remainingMs === null ? {} : { providerContinuity: { stale: false, remainingMs } }) };
  const failing = fail;
  await hold;
  if (failing) throw new Error('offline');
  return view;
}

const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
async function setCovered(covered: boolean): Promise<void> {
  await act(async () => {
    emitHidden(covered, covered ? false : undefined);
    await vi.advanceTimersByTimeAsync(0);
  });
}
async function setMinimized(minimized: boolean): Promise<void> {
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue(minimized ? 'hidden' : 'visible');
  await act(async () => {
    document.dispatchEvent(new Event('visibilitychange'));
    emitHidden(minimized);
    await vi.advanceTimersByTimeAsync(0);
  });
}
async function setLocked(locked: boolean): Promise<void> {
  await act(async () => {
    emitHidden(locked, locked ? false : undefined);
    emitLocked(locked);
    await vi.advanceTimersByTimeAsync(0);
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  setDataOwnerGeneration('locked-group-owner');
  groupTesting.reset();
  reads.length = 0;
  running = 1;
  remainingMs = null;
  hold = null;
  fail = false;
  let locked = false;
  const lockListeners = new Set<(value: boolean) => void>();
  const hiddenListeners = new Set<(hidden: boolean, physicalHidden?: boolean) => void>();
  emitLocked = (value) => { locked = value; for (const listener of lockListeners) listener(value); };
  emitHidden = (...state) => { for (const listener of hiddenListeners) listener(...state); };
  Object.assign(window, {
    electronAPI: {
      onScreenLockedChange: (listener: (value: boolean) => void) => {
        lockListeners.add(listener);
        listener(locked);
        return () => lockListeners.delete(listener);
      },
      onWindowHiddenChange: (listener: (hidden: boolean, physicalHidden?: boolean) => void) => {
        hiddenListeners.add(listener);
        return () => hiddenListeners.delete(listener);
      },
      providerGroup: {
        command: (command: { action: string; deviceId?: string; display?: unknown }) => answerGroup(
          `${command.deviceId ?? 'this'}:${command.action}${command.display && command.display !== 'roster' ? ':member' : ''}`,
        ),
        onChanged: (listener: (event: { providerId: string }) => void) => {
          groupChanged = () => listener({ providerId: 'anthropic' });
          return () => { groupChanged = undefined; };
        },
      },
      subscriptionAccounts: {
        command: async () => { reads.push('this:accounts'); return { providerId: 'anthropic', accounts: [] }; },
        onChanged: () => () => undefined,
      },
      deviceLink: {
        invoke: async (device: string) => { reads.push(`${device}:accounts`); return { providerId: 'anthropic', accounts: [] }; },
        listDevices: async () => ({ devices: [] }),
        onPresenceChanged: () => () => undefined,
        onStatusChanged: () => () => undefined,
      },
    },
  });
  disposeGate = installHiddenAnimationGate();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  emitHidden(false);
  disposeGate();
  groupTesting.reset();
  setDataOwnerGeneration(null);
  vi.useRealTimers();
});

describe.each([
  ['this computer', undefined, 'this:get'],
  ['another computer', 'studio', 'studio:remote-manage'],
] as const)('group settings of %s left open while the system is locked', (_name, deviceId, read) => {
  const open = () => renderHook(() => useProviderGroup('anthropic', { live: true, deviceId }));
  const shownRunning = (view: ReturnType<typeof open>) => view.result.current.view?.members[0]?.running;

  it('stops the timer, keeps what was shown, catches up once after unlock and keeps going', async () => {
    const view = open();
    await pass(0);
    reads.length = 0;
    await pass(HOUR_MS);
    expect(count(read)).toBe(240);

    await setLocked(true);
    running = 7;
    reads.length = 0;
    await pass(HOUR_MS);
    expect(count(read)).toBe(0);
    expect(shownRunning(view)).toBe(1);

    await setLocked(false);
    expect(count(read)).toBe(1);
    expect(shownRunning(view)).toBe(7);
    reads.length = 0;
    await pass(HOUR_MS);
    expect(count(read)).toBe(240);
  });

  it('adds no read for a lock shorter than the interval', async () => {
    open();
    await pass(0);
    reads.length = 0;
    await setLocked(true);
    await pass(1_000);
    await setLocked(false);
    expect(count(read)).toBe(0);
  });

  it('finishes a read that was under way when the lock began', async () => {
    const view = open();
    await pass(0);
    let release!: () => void;
    hold = new Promise((resolve) => { release = resolve; });
    running = 3;
    await pass(INTERVAL_MS);
    await setLocked(true);
    hold = null;
    release();
    await pass(0);
    expect(shownRunning(view)).toBe(3);
    reads.length = 0;
    await pass(HOUR_MS);
    expect(count(read)).toBe(0);
    await setLocked(false);
    expect(count(read)).toBe(1);
  });

  it('recovers after unlock from a read that failed during the lock', async () => {
    const view = open();
    await pass(0);
    fail = true;
    await setLocked(true);
    await act(async () => { await view.result.current.reload(); });
    expect(view.result.current.failed).toBe(true);
    fail = false;
    await pass(HOUR_MS);
    expect(view.result.current.failed).toBe(true);
    await setLocked(false);
    expect(view.result.current.failed).toBe(false);
  });

  it('still loads when opened, on request and on a change during the lock', async () => {
    await setLocked(true);
    const view = open();
    await pass(HOUR_MS);
    expect(count(read)).toBe(1);
    await act(async () => { await view.result.current.reload(); });
    expect(count(read)).toBe(2);
    groupChanged?.();
    await pass(HOUR_MS);
    expect(count(read)).toBe(3);
  });

  it('reads nothing after it closes with a read owed', async () => {
    const view = open();
    await pass(0);
    await setLocked(true);
    await pass(HOUR_MS);
    view.unmount();
    reads.length = 0;
    await setLocked(false);
    await pass(HOUR_MS);
    expect(count(read)).toBe(0);
  });

  it('lets the view expire during the lock and restores it with the read after unlock', async () => {
    remainingMs = 60_000;
    const view = open();
    await pass(HOUR_MS);
    expect(view.result.current.expired).toBe(false);
    await setLocked(true);
    await pass(60_000 - INTERVAL_MS);
    expect(view.result.current.expired).toBe(false);
    await pass(INTERVAL_MS);
    expect(view.result.current.expired).toBe(true);
    expect(view.result.current.view?.config).toEqual(config);
    reads.length = 0;
    await setLocked(false);
    expect(count(read)).toBe(1);
    expect(view.result.current.expired).toBe(false);
    await pass(HOUR_MS);
    expect(view.result.current.expired).toBe(false);
  });

  it.each([['under the away cover', setCovered], ['while minimized', setMinimized]] as const)('keeps refreshing %s', async (_state, enter) => {
    open();
    await pass(0);
    await enter(true);
    reads.length = 0;
    await pass(HOUR_MS);
    expect(count(read)).toBe(240);
  });

  it('keeps refreshing in a browser client', async () => {
    Object.assign(window.electronAPI, { hostConnection: { client: 'browser' } });
    open();
    await pass(0);
    await setLocked(true);
    reads.length = 0;
    await pass(HOUR_MS);
    expect(count(read)).toBe(240);
  });
});

describe('group areas that already stop with the hidden window', () => {
  it.each([
    ['remote group members', () => render(<RemoteProviderGroupMembers deviceId="mini" providerId="anthropic" config={config} />),
      'mini:remote-view', 240],
    ['member accounts on this computer', () => renderHook(() => useGroupMemberAccounts('anthropic', null, true)), 'this:accounts', 60],
    ['member accounts on another computer', () => renderHook(() => useGroupMemberAccounts('anthropic', 'studio', true)), 'studio:accounts', 60],
  ] as const)('%s', async (_name, open, read, hourly) => {
    open();
    await pass(0);
    reads.length = 0;
    await pass(HOUR_MS);
    expect(count(read)).toBe(hourly);
    await setLocked(true);
    reads.length = 0;
    await pass(HOUR_MS);
    expect(count(read)).toBe(0);
    await setLocked(false);
    expect(count(read)).toBe(1);
  });
});
