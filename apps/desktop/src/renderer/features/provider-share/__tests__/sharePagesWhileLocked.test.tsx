// @vitest-environment jsdom
import type { ReactElement, ReactNode } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProviderShareReceived } from '@cindy/device-link';

import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { installHiddenAnimationGate } from '@/lib/hiddenAnimationGate';
import { ProviderShareInsightsSection } from '../ProviderShareInsightsSection';
import { ProviderShareManagePage } from '../ProviderShareManagePage';
import { ProviderShareVisibilitySection } from '../ProviderShareVisibilitySection';
import { SharedProviderGroupStatus } from '../SharedProviderGroupStatus';
import { useOwnedProviderShares } from '../useOwnedProviderShares';
import { ProviderShareQuotaViewingContext, useProviderShareWeeklyQuota } from '../useProviderShareWeeklyQuota';

const HOUR_MS = 60 * 60_000;

const share: ProviderShareReceived = {
  shareId: 'one', memberId: 'member', providerId: 'openai', providerLabel: 'OpenAI', hostDeviceId: 'host',
  deviceName: 'Host', owner: { displayName: 'Alice', avatarUrl: null, region: 'global' },
  status: 'active', hostOnline: true, hostCapable: true,
};

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => undefined },
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}));
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));
vi.mock('@/contexts/AuthContext', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/contexts/AuthContext')>()),
  useOptionalAuthUser: () => null,
}));
vi.mock('../providerShareStore', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../providerShareStore')>()),
  useProviderShareReceived: () => ({ received: [share], loaded: true }),
}));
vi.mock('../ShareAccountStrategySection', () => ({ ShareAccountStrategySection: () => null }));
vi.mock('@/features/device-link/useDeviceLinkDeviceList', () => ({ useDeviceLinkDeviceList: () => [] }));
vi.mock('@/hooks/useProviders', () => ({ useProviders: () => ({ providers: [] }) }));
vi.mock('@/hooks/useDeviceProviders', () => ({
  useDeviceProviders: () => ({ providers: [], loading: false, error: null }),
}));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({ useConfirmDialog: () => ({ confirm: vi.fn() }) }));
vi.mock('@/components/ui/dropdown-menu', () => ({
  DropdownMenu: ({ children }: { children: ReactNode }) => <>{children}</>,
  DropdownMenuTrigger: ({ children }: { children: ReactNode }) => <>{children}</>,
  DropdownMenuContent: () => null,
  DropdownMenuItem: () => null,
}));

const reads: string[] = [];
let ownedChanged: (() => void) | undefined;
let emitLocked: (locked: boolean) => void;
let emitHidden: (hidden: boolean, physicalHidden?: boolean) => void;
let disposeGate: () => void;
let remaining = 73.2;
let weekRemaining: number | null = null;
let groupState = 'available';
let holdInsights: Promise<void> | null = null;
const count = (read: string) => reads.filter((entry) => entry === read).length;
const countAll = (names: string[]) => Object.fromEntries(names.map((name) => [name, count(name)]));

async function answer(device: string, action: string, includeUsage = false): Promise<unknown> {
  reads.push(`${device}:${action}`);
  switch (action) {
    case 'owned': return { ready: true, shares: [] };
    case 'usage-history':
      return { providerId: 'xd', todayKey: '2026-12-31', coverageStart: null, self: { lastUsedAt: null, days: [] }, relays: [], members: [] };
    case 'get-visibility': return { quota: false, usage: false };
    case 'get-run-limits':
      return {
        value: { perDevice: 16, total: 64 }, defaults: { perDevice: 16, total: 64 },
        isCustomized: false, customizedKeys: [], usage: { total: 0, devices: 0, largestDevice: 0 },
      };
    case 'get-model-access': return { version: 1, models: null, providerModels: null, availableModels: [] };
    case 'shared-provider-ids': return { ready: true, providerIds: ['xd'] };
    case 'insights': {
      const view = {
        version: 1, capabilities: { quota: true, usage: true },
        status: { quota: 'ready', usage: includeUsage ? 'ready' : 'not-requested' },
        quota: { group: false, partial: false, accounts: [weekRemaining === null ? {
          state: 'ready', updatedAt: null, windows: [],
          balance: { remaining, total: 100, currency: 'USD', resetsAt: null, pools: [{ kind: 'plan', remaining, total: 100 }] },
        } : {
          state: 'ready', updatedAt: null, balance: null,
          windows: [{ kind: 'week', label: null, remainingPercent: weekRemaining, resetsAt: null, windowMinutes: 10_080 }],
        }] },
        usage: includeUsage ? { todayKey: '2026-12-31', coverageStart: null, parties: [{
          key: 'bob', displayName: 'Bob the member', avatarUrl: null, isYou: false, isOwner: false, isRelay: false,
          lastUsedAt: null, days: [],
        }] } : null,
      };
      await holdInsights;
      return view;
    }
    case 'maker:provider:list': return { providers: [{ id: 'openai', groupSize: 1, groupStatus: [groupState] }] };
    default: throw new Error(`unexpected ${action}`);
  }
}

function WeeklyQuota({ name = 'quota' }: { name?: string }) {
  const quota = useProviderShareWeeklyQuota('share:one');
  return <output data-testid={name}>{quota ? 'shown' : 'empty'}</output>;
}
const weeklyQuota = (viewing = true, name?: string) => (
  <ProviderShareQuotaViewingContext.Provider value={viewing}><WeeklyQuota name={name} /></ProviderShareQuotaViewingContext.Provider>
);
function OwnedShares() {
  useOwnedProviderShares(['studio']);
  return null;
}
const groupStatus = () => <SharedProviderGroupStatus deviceId="share:one" providerId="openai" initialSize={1} />;
const INSIGHTS = 'this:insights';
const GROUP = 'share:one:maker:provider:list';
const refreshButton = () => screen.getByRole<HTMLButtonElement>('button', { name: 'providerShare.received.groupStatus.refresh' });

const readers: Array<[string, () => ReactElement, Record<string, number>]> = [
  ['share management of another computer', () => (
    <ProviderShareManagePage providerId="xd" providerName="Cindy AI" providerIcon={null} gate="on"
      deviceId="studio" deviceName="Studio" onBack={() => undefined} />
  ), { 'studio:owned': 720, 'studio:usage-history': 60, 'studio:get-visibility': 720, 'studio:get-run-limits': 720 }],
  ['received quota and usage', () => <ProviderShareInsightsSection share={share} />, { [INSIGHTS]: 240 }],
  ['received group status', groupStatus, { [GROUP]: 240 }],
  ['model picker quota', () => weeklyQuota(), { [INSIGHTS]: 720 }],
  ['shared provider markers', () => <OwnedShares />, { 'this:shared-provider-ids': 120, 'studio:shared-provider-ids': 120 }],
];
const each = (names: string[], value: number) => Object.fromEntries(names.map((name) => [name, value]));

const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
async function setLocked(locked: boolean): Promise<void> {
  await act(async () => {
    emitHidden(locked, locked ? false : undefined);
    emitLocked(locked);
    await vi.advanceTimersByTimeAsync(0);
  });
}
async function setCovered(covered: boolean): Promise<void> {
  await act(async () => {
    emitHidden(covered, covered ? false : undefined);
    await vi.advanceTimersByTimeAsync(0);
  });
}
async function setDocument(state: DocumentVisibilityState): Promise<void> {
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue(state);
  await act(async () => {
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(0);
  });
}
function expectAbout(actual: Record<string, number>, expected: Record<string, number>, slack: number): void {
  for (const [name, value] of Object.entries(expected)) {
    expect(Math.abs(actual[name]! - value), `${name} ${actual[name]}`).toBeLessThanOrEqual(slack);
  }
}

beforeEach(() => {
  vi.useFakeTimers();
  setDataOwnerGeneration('locked-owner');
  reads.length = 0;
  remaining = 73.2;
  weekRemaining = null;
  groupState = 'available';
  holdInsights = null;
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
      providerShare: {
        command: (command: { action: string; includeUsage?: boolean }) => answer('this', command.action, command.includeUsage),
        onOwnedChanged: (listener: () => void) => {
          ownedChanged = listener;
          return () => undefined;
        },
        onReceivedChanged: () => () => undefined,
      },
      providerGroup: {
        command: (command: { action: string; deviceId?: string; request?: { command?: { action: string } } }) =>
          answer(command.deviceId ?? 'this', command.request?.command?.action ?? command.action),
        onChanged: () => () => undefined,
      },
      deviceLink: { invoke: (device: string, channel: string) => answer(device, channel) },
    },
  });
  disposeGate = installHiddenAnimationGate();
});

afterEach(() => {
  cleanup();
  emitHidden(false);
  disposeGate();
  vi.restoreAllMocks();
  setDataOwnerGeneration(null);
  vi.useRealTimers();
});

describe('share pages left open while the system is locked', () => {
  it.each(readers)('%s stops its timers, catches up right after unlock and keeps going', async (_name, element, hourly) => {
    const names = Object.keys(hourly);
    render(element());
    await pass(0);
    reads.length = 0;
    await pass(HOUR_MS);
    expectAbout(countAll(names), hourly, 2);

    await setLocked(true);
    reads.length = 0;
    await pass(HOUR_MS);
    expect(countAll(names)).toEqual(each(names, 0));

    await setLocked(false);
    expect(countAll(names)).toEqual(each(names, 1));
    reads.length = 0;
    await pass(HOUR_MS);
    expectAbout(countAll(names), hourly, 2);
  });

  it.each(readers)('%s only loads once when it opens during a lock', async (_name, element, hourly) => {
    await setLocked(true);
    render(element());
    await pass(HOUR_MS);
    expect(countAll(Object.keys(hourly))).toEqual(each(Object.keys(hourly), 1));
  });

  it.each(readers)('%s adds no read for a lock shorter than its interval', async (_name, element, hourly) => {
    render(element());
    await pass(0);
    reads.length = 0;
    await setLocked(true);
    await pass(1_000);
    await setLocked(false);
    expect(countAll(Object.keys(hourly))).toEqual(each(Object.keys(hourly), 0));
  });

  it('still applies a sharing change that arrives during a lock', async () => {
    render(<ProviderShareVisibilitySection providerId="xd" />);
    await pass(0);
    await setLocked(true);
    reads.length = 0;
    ownedChanged?.();
    await pass(HOUR_MS);
    expect(count('this:get-visibility')).toBe(1);
  });

  it('still catches up on other computers after a local change during the lock', async () => {
    render(<OwnedShares />);
    await pass(0);
    await setLocked(true);
    await pass(60_000);
    reads.length = 0;
    ownedChanged?.();
    await pass(0);
    expect(countAll(['this:shared-provider-ids', 'studio:shared-provider-ids']))
      .toEqual({ 'this:shared-provider-ids': 1, 'studio:shared-provider-ids': 0 });
    await setLocked(false);
    expect(count('studio:shared-provider-ids')).toBe(1);
  });

  it('keeps the balance shown while locked and replaces it after unlock', async () => {
    const view = render(<ProviderShareInsightsSection share={share} />);
    await pass(0);
    expect(view.container.textContent).toContain('73.20');
    await setLocked(true);
    remaining = 41.5;
    await pass(HOUR_MS);
    expect(view.container.textContent).toContain('73.20');
    await setLocked(false);
    expect(view.container.textContent).toContain('41.50');
    expect(view.container.textContent).not.toContain('73.20');
  });

  it('recovers a quota that another view cleared during the lock', async () => {
    weekRemaining = 60;
    const views = (secondViewing: boolean) => <>{weeklyQuota(true, 'first')}{weeklyQuota(secondViewing, 'second')}</>;
    const view = render(views(true));
    await pass(0);
    expect(screen.getByTestId('first').textContent).toBe('shown');
    await setLocked(true);
    reads.length = 0;
    await pass(60_000);
    view.rerender(views(false));
    await pass(60_000);
    expect(count(INSIGHTS)).toBe(0);
    expect(screen.getByTestId('first').textContent).toBe('empty');
    await setLocked(false);
    expect(count(INSIGHTS)).toBe(1);
    expect(screen.getByTestId('first').textContent).toBe('shown');
  });

  it.each([
    ['received group status', groupStatus, GROUP, 15_000],
    ['model picker quota', () => weeklyQuota(), INSIGHTS, 5_000],
  ] as const)('%s keeps its rhythm whichever of unlock and window comes back first', async (_name, element, name, interval) => {
    const view = render(element());
    await pass(0);
    for (const unlockFirst of [true, false]) {
      await setLocked(true);
      await pass(60_000);
      await setDocument('hidden');
      reads.length = 0;
      if (unlockFirst) await setLocked(false);
      await setDocument('visible');
      await setLocked(false);
      await pass(interval);
      expect(count(name)).toBeGreaterThanOrEqual(1);
      reads.length = 0;
      await pass(interval * 10);
      expect(Math.abs(count(name) - 10)).toBeLessThanOrEqual(1);
    }
    await setLocked(true);
    await pass(60_000);
    view.unmount();
    reads.length = 0;
    await setLocked(false);
    await pass(60_000);
    expect(count(name)).toBe(0);
  });
});

describe('share pages under the away cover, where someone may be working remotely', () => {
  it.each(readers)('%s keeps refreshing as usual', async (_name, element, hourly) => {
    await setCovered(true);
    render(element());
    await pass(0);
    reads.length = 0;
    await pass(120_000);
    const expected = Object.fromEntries(Object.entries(hourly).map(([name, value]) => [name, value / 30]));
    expectAbout(countAll(Object.keys(hourly)), expected, 1);
  });

  it('loads the group status that appeared in a hidden window once the window returns', async () => {
    await setCovered(true);
    await setDocument('hidden');
    render(groupStatus());
    await pass(60_000);
    expect(count(GROUP)).toBe(0);
    await setDocument('visible');
    expect(screen.getByText('providerShare.received.groupStatus.state.available')).toBeTruthy();
    expect(refreshButton().disabled).toBe(false);
    groupState = 'paused';
    await act(async () => { fireEvent.click(refreshButton()); });
    await pass(0);
    expect(screen.getByText('providerShare.received.groupStatus.state.paused')).toBeTruthy();
  });

  it('brings the quota back after a read was discarded by hiding and restoring the window', async () => {
    const view = render(<ProviderShareInsightsSection share={share} />);
    await pass(0);
    await setCovered(true);
    let release!: () => void;
    holdInsights = new Promise((resolve) => { release = resolve; });
    await pass(15_000);
    await setDocument('hidden');
    await setDocument('visible');
    holdInsights = null;
    release();
    await pass(0);
    expect(view.container.textContent).not.toContain('73.20');
    await pass(15_000);
    expect(view.container.textContent).toContain('73.20');
  });

  it('opens usage details with their content', async () => {
    render(<ProviderShareInsightsSection share={share} />);
    await pass(0);
    await setCovered(true);
    expect(screen.queryByText('Bob the member')).toBeNull();
    const trigger = screen.getByRole('button', { name: 'providerShare.insights.usageTitle' });
    await act(async () => { fireEvent.click(trigger); });
    await pass(0);
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByText('Bob the member')).toBeTruthy();
  });
});
