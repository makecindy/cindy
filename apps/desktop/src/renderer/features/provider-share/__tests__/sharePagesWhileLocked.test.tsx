// @vitest-environment jsdom
import type { ReactElement, ReactNode } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProviderShareReceived } from '@cindy/device-link';

import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { HIDDEN_ANIMATION_ATTR } from '@/lib/hiddenAnimationGate';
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
let remaining = 73.2;
let groupState = 'available';
const count = (action: string) => reads.filter((read) => read === action).length;

function answer(action: string, includeUsage = false): unknown {
  reads.push(action);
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
    case 'insights':
      return {
        version: 1, capabilities: { quota: true, usage: true },
        status: { quota: 'ready', usage: includeUsage ? 'ready' : 'not-requested' },
        quota: { group: false, partial: false, accounts: [{
          state: 'ready', updatedAt: null, windows: [],
          balance: { remaining, total: 100, currency: 'USD', resetsAt: null, pools: [{ kind: 'plan', remaining, total: 100 }] },
        }] },
        usage: includeUsage ? { todayKey: '2026-12-31', coverageStart: null, parties: [] } : null,
      };
    case 'maker:provider:list': return { providers: [{ id: 'openai', groupSize: 1, groupStatus: [groupState] }] };
    default: throw new Error(`unexpected ${action}`);
  }
}

function WeeklyQuota() {
  useProviderShareWeeklyQuota('share:one');
  return null;
}
function OwnedShares() {
  useOwnedProviderShares(['studio']);
  return null;
}

const readers: Array<[string, () => ReactElement, Record<string, number>, number]> = [
  ['share management of another computer', () => (
    <ProviderShareManagePage providerId="xd" providerName="Cindy AI" providerIcon={null} gate="on"
      deviceId="studio" deviceName="Studio" onBack={() => undefined} />
  ), { owned: 720, 'usage-history': 60, 'get-visibility': 720, 'get-run-limits': 720 }, 1],
  ['received quota and usage', () => <ProviderShareInsightsSection share={share} />, { insights: 240 }, 1],
  ['received group status', () => (
    <SharedProviderGroupStatus deviceId="share:one" providerId="openai" initialSize={1} />
  ), { 'maker:provider:list': 240 }, 1],
  ['model picker quota', () => (
    <ProviderShareQuotaViewingContext.Provider value><WeeklyQuota /></ProviderShareQuotaViewingContext.Provider>
  ), { insights: 720 }, 1],
  ['shared provider markers', () => <OwnedShares />, { 'shared-provider-ids': 240 }, 2],
];

async function setLocked(locked: boolean): Promise<void> {
  await act(async () => {
    if (locked) document.documentElement.setAttribute(HIDDEN_ANIMATION_ATTR, 'true');
    else document.documentElement.removeAttribute(HIDDEN_ANIMATION_ATTR);
    await vi.advanceTimersByTimeAsync(0);
  });
}
const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

beforeEach(() => {
  vi.useFakeTimers();
  setDataOwnerGeneration('locked-owner');
  reads.length = 0;
  remaining = 73.2;
  groupState = 'available';
  Object.assign(window, {
    electronAPI: {
      providerShare: {
        command: async (command: { action: string; includeUsage?: boolean }) => answer(command.action, command.includeUsage),
        onOwnedChanged: (listener: () => void) => {
          ownedChanged = listener;
          return () => undefined;
        },
        onReceivedChanged: () => () => undefined,
      },
      providerGroup: {
        command: async (command: { action: string; request?: { command?: { action: string } } }) =>
          answer(command.request?.command?.action ?? command.action),
        onChanged: () => () => undefined,
      },
      deviceLink: { invoke: async (_device: string, channel: string) => answer(channel) },
    },
  });
});

afterEach(() => {
  cleanup();
  document.documentElement.removeAttribute(HIDDEN_ANIMATION_ATTR);
  setDataOwnerGeneration(null);
  vi.useRealTimers();
});

describe('share pages left open while the screen is locked', () => {
  it.each(readers)('%s stops reading and catches up right after unlock', async (_name, element, hourly, catchUp) => {
    render(element());
    await pass(0);
    const actions = Object.keys(hourly);

    reads.length = 0;
    await pass(HOUR_MS);
    const visible = Object.fromEntries(actions.map((action) => [action, count(action)]));
    for (const action of actions) {
      expect(Math.abs(visible[action]! - hourly[action]!), `${action} ${visible[action]}`).toBeLessThanOrEqual(2);
    }

    await setLocked(true);
    reads.length = 0;
    await pass(HOUR_MS);
    expect(Object.fromEntries(actions.map((action) => [action, count(action)])))
      .toEqual(Object.fromEntries(actions.map((action) => [action, 0])));

    await setLocked(false);
    expect(Object.fromEntries(actions.map((action) => [action, count(action)])))
      .toEqual(Object.fromEntries(actions.map((action) => [action, catchUp])));

    await pass(60_000);
    for (const action of actions) expect(count(action)).toBeGreaterThan(catchUp);
  });

  it('keeps the quota shown while locked and replaces it after unlock', async () => {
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

  it('still opens usage details for someone using the covered screen remotely, without resuming the timer', async () => {
    render(<ProviderShareInsightsSection share={share} />);
    await pass(0);
    await setLocked(true);
    reads.length = 0;

    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'providerShare.insights.usageTitle' })); });
    await pass(0);
    expect(count('insights')).toBe(1);
    expect(screen.queryByText('providerShare.manage.loading')).toBeNull();

    await pass(HOUR_MS);
    expect(count('insights')).toBe(1);
  });

  it('still refreshes the group status on request while covered, without resuming the timer', async () => {
    render(<SharedProviderGroupStatus deviceId="share:one" providerId="openai" initialSize={1} />);
    await pass(0);
    await setLocked(true);
    reads.length = 0;
    groupState = 'paused';

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'providerShare.received.groupStatus.refresh' }));
    });
    await pass(0);
    expect(screen.getByText('providerShare.received.groupStatus.state.paused')).toBeTruthy();
    await pass(HOUR_MS);
    expect(count('maker:provider:list')).toBe(1);
  });

  it.each(readers)('%s loads once when opened while covered', async (_name, element, hourly, once) => {
    await setLocked(true);
    render(element());
    await pass(HOUR_MS);
    expect(Object.fromEntries(Object.keys(hourly).map((action) => [action, count(action)])))
      .toEqual(Object.fromEntries(Object.keys(hourly).map((action) => [action, once])));
  });

  it('applies a sharing change that arrives while locked', async () => {
    render(<ProviderShareVisibilitySection providerId="xd" />);
    await pass(0);
    await setLocked(true);
    reads.length = 0;
    ownedChanged?.();
    await pass(HOUR_MS);
    expect(count('get-visibility')).toBe(1);
  });
});
