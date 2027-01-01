// @vitest-environment jsdom
import React from 'react';
import { render, renderHook, screen, fireEvent, cleanup, act } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { modelAccountQuotaStatus, modelQuotaWarning } from '@/components/new-chat/modelAccountQuotaStatus';
import { ModelPickerAccountProvider, useModelPickerAccount } from '@/components/new-chat/ModelPickerAccount';
import { SessionSubscriptionAccountProvider } from '@/components/new-chat/SessionSubscriptionAccount';
import { ModelPoolQuotaSummary, useModelPoolQuota } from '@/components/new-chat/ModelPoolQuota';
import { MixedBalanceLookupProvider } from '@/components/new-chat/MixedBalance';
import { sharedTaskHostPeer, type ProviderShareReceived } from '@cindy/device-link';
import type { ProviderShareInsights } from '../../shared/providerShareInsights';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { ProviderShareQuotaViewingContext, useProviderShareQuotaViewing } from '@/features/provider-share/useProviderShareWeeklyQuota';
import type { ProviderView } from '@cindy/model-providers';
import { providerPresetOAuth } from '@cindy/model-providers';
import type { MobileCodexRateLimitsResult } from '@cindy/maker-shared/device-link-contract';

vi.mock('@/contexts/AuthContext', () => ({ useOptionalAuthUser: () => null, useOptionalAuthDeviceId: () => 'self-a', useOptionalDataOwnerGeneration: () => 0 }));

const sharing = vi.hoisted(() => ({ received: [] as ProviderShareReceived[] }));
vi.mock('@/features/provider-share/providerShareStore', () => ({
  useProviderShareReceived: () => ({ received: sharing.received, loaded: true }),
}));

const reads = vi.hoisted(() => ({
  codex: vi.fn(),
  claude: vi.fn(),
  xai: vi.fn(),
  remoteCodex: vi.fn(),
  remoteClaude: vi.fn(),
  remoteXai: vi.fn(),
}));
vi.mock('@/hooks/useCodexRateLimits', () => ({ useCodexRateLimits: reads.codex }));
vi.mock('@/hooks/useClaudeSubscriptionUsage', () => ({ useClaudeSubscriptionUsage: reads.claude }));
vi.mock('@/hooks/useXaiSubscriptionUsage', () => ({ useXaiSubscriptionUsage: reads.xai }));
vi.mock('@/hooks/useRemoteDeviceUsage', () => ({
  useRemoteCodexAccountUsage: reads.remoteCodex,
  useRemoteXaiSubscriptionUsage: reads.remoteXai,
}));
vi.mock('@/hooks/useRemoteClaudeSubscriptionUsage', () => ({
  useRemoteClaudeSubscriptionUsage: reads.remoteClaude,
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, args?: { percent?: number; duration?: string }) =>
      key === 'quotaCard.remainingPercent'
        ? `剩余 ${args?.percent}%`
        : key === 'quotaCard.resetIn'
          ? `${args?.duration} 后重置`
          : key === 'quotaCard.weeklyLabel'
            ? '每周'
            : key === 'todaySpend.unit.hour'
              ? '小时'
              : key === 'quotaCard.monthlyLabel'
                ? '月度配额'
              : key,
    i18n: { language: 'en' },
  }),
}));
import { UnifiedModelRail } from '@/components/new-chat/UnifiedModelRail';
import { ModelSourceDetails, ModelSourceUsageProvider } from '@/components/new-chat/ModelSourceDetails';
import {
  codexWeeklyQuota,
  localCodexQuotaView,
  remoteCodexQuotaView,
  weeklyQuota,
  providerUsageReaderSource,
  providerWeeklyQuotaSource,
  useProviderWeeklyQuota,
  useWeeklyQuotaFromSnapshots,
} from '@/components/new-chat/useProviderWeeklyQuota';

const provider = (id: string, extra: Partial<ProviderView> = {}): ProviderView => ({
  id,
  name: id,
  source: 'builtin',
  auth: { method: 'oauth' },
  access: { kind: 'subscription', product: 'test' },
  connected: true,
  agents: [],
  routing: {},
  models: {},
  ...extra,
});
const snapshot = (used: number): MobileCodexRateLimitsResult => ({
  account: { email: null, accountId: null, planType: null },
  rateLimits: {
    primary: { usedPercent: 10, windowMinutes: 300 },
    secondary: { usedPercent: used, windowMinutes: 10080 },
  },
  rateLimitsByLimitId: null,
  rateLimitResetCredits: null,
  resetOffer: null,
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('provider weekly quota identity and windows', () => {
  it('does not attribute Copilot quota to a provider rail with a proxy route', async () => {
    reads.codex.mockReturnValue({ snapshot: null });
    const copilot = provider('copilot-mixed-rail', { source: 'user', access: { kind: 'api' },
      auth: { method: 'oauth', oauth: providerPresetOAuth('github-copilot')! },
      routing: { pi: { upstream: 'https://api.business.githubcopilot.com', authStrategy: 'oauth-token' },
        codex: { upstream: 'https://proxy.example.invalid', authStrategy: 'oauth-token' } } });
    const fetchProviderAccountUsage = vi.fn().mockResolvedValue({ status: 'ready', stale: false, snapshot: {
      kind: 'copilot-quota', plan: 'business', state: 'personal', unit: 'credits', hasQuota: true,
      used: 30, remaining: 70, percentRemaining: 70, resetsAt: null, fetchedAt: Date.now(),
    } });
    vi.stubGlobal('electronAPI', { maker: { fetchProviderAccountUsage } });
    try {
      const view = render(<UnifiedModelRail items={[{ kind: 'provider', providerId: copilot.id }]} active={{ kind: 'all' }}
        providers={[copilot]} providerLabel={() => 'Copilot'} onSelect={() => {}} providerUsage={{ deviceId: 'self-a' }} />);
      await act(async () => {});
      expect(fetchProviderAccountUsage).toHaveBeenCalled();
      expect(view.container.querySelector('[data-weekly-remaining="70"]')).toBeNull();
      const official = { ...copilot, routing: { pi: copilot.routing.pi } };
      view.rerender(<UnifiedModelRail items={[{ kind: 'provider', providerId: official.id }]} active={{ kind: 'all' }}
        providers={[official]} providerLabel={() => 'Copilot'} onSelect={() => {}} providerUsage={{ deviceId: 'self-a' }} />);
      await act(async () => {});
      expect(view.container.querySelector('[data-weekly-remaining="70"]')).not.toBeNull();
    } finally { vi.unstubAllGlobals(); }
  });

  it('shows the limiting monthly Coding Plan window in the model rail', async () => {
    const now = Date.now();
    reads.codex.mockReturnValue({ snapshot: null });
    const coding = provider('bailian-coding-picker', {
      source: 'user', auth: { method: 'apiKey' }, access: { kind: 'api' },
      routing: { codex: {
        upstream: 'https://coding.dashscope.aliyuncs.com/v1',
        authStrategy: 'api-key-header', catalogPresetId: 'aliyun-bailian-coding',
      } },
    });
    const fetchProviderAccountUsage = vi.fn().mockResolvedValue({
      status: 'ready', stale: false,
      snapshot: { kind: 'bailian-coding-quota', level: 'pro', fetchedAt: now, windows: [
        { id: 'per5Hour', remaining: 60, total: 100, resetsAt: now + 3_600_000 },
        { id: 'perWeek', remaining: 800, total: 1000, resetsAt: null },
        { id: 'perBillMonth', remaining: 30, total: 1000, resetsAt: null },
      ] },
    });
    vi.stubGlobal('electronAPI', { maker: { fetchProviderAccountUsage } });
    try {
      const view = render(<UnifiedModelRail items={[{ kind: 'provider', providerId: coding.id }]} active={{ kind: 'all' }}
        providers={[coding]} providerLabel={() => 'Bailian'} onSelect={() => {}} providerUsage={{ deviceId: 'self-a' }} />);
      await act(async () => {});
      expect(view.container.querySelector('[data-weekly-remaining="3"]')).not.toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('shows Bailian Personal monthly quota in the source details and rail only while current and local', async () => {
    vi.useFakeTimers();
    const now = Date.UTC(2026, 11, 6);
    vi.setSystemTime(now);
    reads.codex.mockReturnValue({ snapshot: null });
    const preset = 'aliyun-bailian-token-plan-cn';
    const personal = provider('bailian-picker-test', {
      source: 'user', auth: { method: 'apiKey' }, access: { kind: 'api' },
      routing: { codex: {
        upstream: 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
        authStrategy: 'api-key-header', catalogPresetId: preset, usagePresetId: preset,
      } },
    });
    const fetchProviderAccountUsage = vi.fn().mockResolvedValue({
      status: 'ready', stale: false,
      snapshot: { kind: 'bailian-personal-quota', usedPercent: 23, resetsAt: now + 2 * 3_600_000, fetchedAt: now },
    });
    vi.stubGlobal('electronAPI', { maker: { fetchProviderAccountUsage } });
    const picker = (p: ProviderView, deviceId: string | null) => (
      <ModelSourceUsageProvider providers={[p]} scope={{ deviceId }}>
        <UnifiedModelRail items={[{ kind: 'provider', providerId: p.id }]} active={{ kind: 'all' }}
          providers={[p]} providerLabel={() => 'Bailian'} onSelect={() => {}} providerUsage={{ deviceId }} />
        <ModelSourceDetails providerId={p.id} label="Bailian" modelId="qwen" />
      </ModelSourceUsageProvider>
    );
    try {
      const view = render(picker(personal, 'self-a'));
      await act(async () => {});
      expect(fetchProviderAccountUsage.mock.calls).toEqual(Array(2).fill([{
        providerId: personal.id, forceRefresh: false,
      }]));
      const details = () => view.container.querySelector('[data-model-source-details]');
      const rail = () => view.container.querySelector('[data-rail-item="provider:bailian-picker-test"]');
      expect(details()?.textContent).toBe('Bailian·2小时 77%');
      expect(rail()?.querySelector('[data-weekly-remaining="77"]')).not.toBeNull();
      expect(rail()?.getAttribute('aria-description')).toBe('月度配额 · 剩余 77%');

      vi.setSystemTime(now + 2 * 3_600_000);
      await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
      expect(details()?.textContent).toBe('Bailian');
      expect(rail()?.querySelector('[data-weekly-remaining]')).toBeNull();

      fetchProviderAccountUsage.mockClear();
      view.rerender(picker(personal, 'remote-peer'));
      await act(async () => {});
      expect(fetchProviderAccountUsage).not.toHaveBeenCalled();
      expect(details()?.textContent).toBe('Bailian');
      expect(rail()?.querySelector('[data-weekly-remaining]')).toBeNull();

      const team = 'aliyun-bailian-token-plan-team-cn';
      view.rerender(picker({ ...personal, routing: { codex: {
        ...personal.routing.codex!, catalogPresetId: team, usagePresetId: team,
      } } }, null));
      await act(async () => {});
      expect(fetchProviderAccountUsage).not.toHaveBeenCalled();
      expect(rail()?.querySelector('[data-weekly-remaining]')).toBeNull();

      view.unmount();
      const routeId = 'sroute:auto:bailian-picker-test';
      const route = render(<UnifiedModelRail
        items={[{ kind: 'provider', providerId: routeId }]} active={{ kind: 'all' }}
        providers={[{ ...personal, id: routeId }]}
        providerLabel={() => 'Automatic route'} onSelect={() => {}} providerUsage={{ deviceId: null }}
        routeUsageMember={() => ({ provider: personal, agentDeviceId: null })}
      />);
      await act(async () => {});
      expect(fetchProviderAccountUsage).not.toHaveBeenCalled();
      expect(route.container.querySelector('[data-weekly-remaining]')).toBeNull();
    } finally {
      cleanup();
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it.each([
    { kind: 'openai', poolField: 'subscriptionPool', deviceId: null },
    { kind: 'openai', poolField: 'subscriptionAccountPool', deviceId: 'other-device' },
    { kind: 'anthropic', poolField: 'subscriptionPool', deviceId: 'other-device' },
    { kind: 'anthropic', poolField: 'subscriptionAccountPool', deviceId: null },
  ] as const)('shows $kind quota for a $poolField provider on $deviceId', async ({ kind, poolField, deviceId }) => {
    reads.codex.mockReturnValue({ snapshot: null });
    reads.claude.mockReturnValue(null);
    const providerId = 'created-subscription';
    const account = (id: string, used: number) => ({
      id, identity: `${id}@example.test`, paused: false, status: 'ready', running: 0, limit: 4,
      usage: kind === 'openai'
        ? { codex: { buckets: { codex: { secondary: { windowMinutes: 10080, usedPercent: used } } } } }
        : { claude: { sevenDay: { utilization: used } } },
    });
    const pool = { providerId, kind, configured: true, accounts: [account('a', 99)] };
    const command = vi.fn().mockResolvedValue(pool);
    const invoke = vi.fn().mockResolvedValue(pool);
    let refresh!: () => void;
    Object.assign(window, { electronAPI: {
      subscriptionAccounts: { command, onChanged: (listener: (event: { providerId: string }) => void) => {
        refresh = () => listener({ providerId: kind });
        return () => {};
      } },
      deviceLink: { invoke, onRemotePush: () => () => {} },
    } });
    const providers = [provider(providerId, {
      auth: { method: 'oauth', native: kind === 'openai' ? 'codex' : 'claude' },
      [poolField]: kind,
    })];
    const view = render(<ModelSourceUsageProvider providers={providers} scope={{ deviceId }}>
      <UnifiedModelRail items={[{ kind: 'provider', providerId }]} active={{ kind: 'all' }}
        providers={providers} providerLabel={() => 'Provider'} onSelect={() => {}} providerUsage={{ deviceId }} />
      <ModelPoolQuotaSummary providerId={providerId} />
    </ModelSourceUsageProvider>);
    await act(async () => {});
    const rail = screen.getByRole('button', { name: 'Provider · a@example.test' });
    expect(rail.querySelector('[data-weekly-remaining="1"]')).not.toBeNull();
    expect(view.container.querySelector('[data-pool-quota-summary]')?.textContent).toBe('1%');

    const updated = { ...pool, accounts: [account('a', 99), account('b', 23)] };
    command.mockResolvedValue(updated);
    invoke.mockResolvedValue(updated);
    act(() => { if (deviceId) window.dispatchEvent(new Event('focus')); else refresh(); });
    await act(async () => {});
    expect(rail.querySelector('[data-weekly-remaining="39"]')).not.toBeNull();
    expect(rail.getAttribute('aria-description')).toContain('b@example.test · 每周 · 剩余 77%');
    expect(view.container.querySelector('[data-pool-quota-summary]')?.textContent).toBe('39%');
  });

  it.each(['anthropic', 'openai', 'openai-sub-account'] as const)('shows each %s account quota before allocation in both rail and model row', async providerId => {
    reads.codex.mockReturnValue({ snapshot: null });
    reads.claude.mockReturnValue(null);
    const account = (id: string, used: number, paused = false) => ({
      id, identity: `${id}@example.test`, paused, status: 'ready', running: id === 'a' ? 4 : 0, limit: 4,
      plan: 'pro', planDisplayName: providerId === 'anthropic' ? (id === 'a' ? 'Ultra' : 'Pro') : undefined,
      usage: { claude: { sevenDay: { utilization: used } }, codex: { buckets: { codex: { secondary: { windowMinutes: 10080, usedPercent: used } } } } },
    });
    const average = providerId === 'anthropic' ? '38' : '57';
    const pool = { providerId, kind: providerId === 'anthropic' ? 'anthropic' : 'openai', configured: true,
      accounts: [account('a', 66), account('b', 20), account('paused', 1, true)] };
    const command = vi.fn().mockResolvedValue(pool);
    let changed!: (event: { providerId: string }) => void;
    Object.assign(window, { electronAPI: { subscriptionAccounts: { command,
      onChanged: (listener: typeof changed) => { changed = listener; return () => {}; },
    } } });
    const providers = [provider(providerId, { subscriptionAccountPool: providerId === 'anthropic' ? 'anthropic' : 'openai', auth: { method: 'oauth', native: providerId === 'anthropic' ? 'claude' : 'codex' } })];
    const view = render(<ModelSourceUsageProvider providers={providers} scope={{ deviceId: null }}>
      <UnifiedModelRail items={[{ kind: 'provider', providerId }]} active={{ kind: 'all' }}
        providers={providers} providerLabel={() => 'Provider'} onSelect={() => {}} providerUsage={{ deviceId: null }} />
      <ModelPoolQuotaSummary providerId={providerId}/>
      <ModelSourceDetails providerId={providerId} label="Provider" modelId={providerId === 'anthropic' ? 'claude-sonnet' : 'chatgpt/gpt-5.6'} />
    </ModelSourceUsageProvider>);
    await act(async () => {});
    const button = screen.getByRole('button', {name:'Provider · providerGroup.member.accountCount'});
    expect(screen.getByRole('button',{name:'subscriptionAccounts.quotaAverage'})).toBeTruthy();
    expect(button.getAttribute('aria-description')).toContain('a@example.test · 每周 · 剩余 34%');
    expect(button.getAttribute('aria-description')).toContain('b@example.test · 每周 · 剩余 80%');
    expect(button.getAttribute('aria-description')).not.toContain('paused@example.test');
    expect(button.querySelector(`[data-weekly-remaining="${average}"]`)).not.toBeNull();
    expect(view.container.textContent).not.toContain('34% / 80%');
    expect(view.container.querySelector('[data-model-source-details]')?.getAttribute('title')).toContain('a@example.test');
    expect(view.container.querySelector('[data-model-source-details]')?.getAttribute('title')).toContain('b@example.test');
    if (providerId === 'anthropic') {
      const title = view.container.querySelector('[data-model-source-details]')?.getAttribute('title');
      expect(title).toContain('a@example.test · Ultra');
      expect(title).toContain('b@example.test · Pro');
    }
    expect(view.container.querySelector('[data-model-source-details]')?.getAttribute('title')).toContain('34%');

    let resolve!: (value: typeof pool) => void;
    command.mockImplementation(({ action }) => action === 'preview' ? Promise.resolve(pool)
      : new Promise<typeof pool>(done => { resolve = done; }));
    act(() => changed({ providerId }));
    await act(async () => {});
    expect(screen.getByRole('button', { name: 'subscriptionAccounts.quotaAverage' }).textContent).toBe(`${average}%`);
    expect(button.querySelector(`[data-weekly-remaining="${average}"]`)).not.toBeNull();
    const calls = command.mock.calls.length;
    act(() => { changed({ providerId }); changed({ providerId }); });
    expect(command).toHaveBeenCalledTimes(calls);
    await act(async () => resolve({ ...pool, accounts: [account('a', 100), account('b', 100)] }));
    expect(screen.getByRole('button', { name: 'subscriptionAccounts.quotaAverage' }).textContent).toBe(`${average}%`);
    await act(async () => resolve({ ...pool, accounts: [account('a', 70), account('b', 30)] }));
    const settledAverage = providerId === 'anthropic' ? '34' : '50';
    expect(screen.getByRole('button', { name: 'subscriptionAccounts.quotaAverage' }).textContent).toBe(`${settledAverage}%`);
    expect(button.querySelector(`[data-weekly-remaining="${settledAverage}"]`)).not.toBeNull();
  });
  it.each([false, true])('counts a verified login once without hiding slots (one login: %s)', async (oneLogin) => {
    const account = (id: string, accountKey: string, utilization: number) => ({
      id, accountKey, identity: 'Same label', paused: false, status: 'ready', running: 0, limit: 4,
      usage: { claude: {
        fiveHour: { utilization: 75, resetsAt: Date.now() / 1000 + 3600 },
        sevenDay: { utilization, resetsAt: Date.now() / 1000 + 6 * 86400 },
      } },
    });
    const accounts = [account('first', 'verified-a', 0), account('duplicate', 'verified-a', 0),
      ...(oneLogin ? [] : [account('second', 'verified-b', 100)])];
    const command = vi.fn().mockResolvedValue({ providerId: 'anthropic', configured: true, accounts });
    Object.assign(window, { electronAPI: { subscriptionAccounts: { command, onChanged: () => () => {} } } });
    const { result } = renderHook(() => useModelPoolQuota('anthropic'), {
      wrapper: ({ children }) => <ModelPickerAccountProvider enabled providerIds={['anthropic']} deviceId={null}>{children}</ModelPickerAccountProvider>,
    });
    await act(async () => {});
    expect(result.current?.weightedPool).toMatchObject({ measuredMemberCount: oneLogin ? 1 : 2, usableNowPercent: oneLogin ? 100 : 50 });
    expect(result.current?.members.map((member) => member.remaining)).toEqual(oneLogin ? [100, 100] : [100, 100, 0]);
  });

  it('keeps a shared-task host account unassigned without asking the host or this computer', async () => {
    const command = vi.fn().mockResolvedValue({ providerId: 'anthropic', configured: true, accounts: [] });
    const invoke = vi.fn().mockResolvedValue({ providerId: 'anthropic', configured: true, accounts: [] });
    let push: ((value: { deviceId: string; channel: string }, stamp?: unknown) => void) | undefined;
    Object.assign(window, { electronAPI: {
      subscriptionAccounts: { command, onChanged: () => () => {} },
      deviceLink: { invoke, onRemotePush: (listener: typeof push) => { push = listener; return () => {}; } },
    } });
    const peer = sharedTaskHostPeer('shared-task', 'host-device');
    function Account() {
      const account = useModelPickerAccount('anthropic');
      return <span>{account ? `${account.identity ?? 'unassigned'}` : 'none'}</span>;
    }
    const tree = (deviceId: string) =>
      <ModelPickerAccountProvider enabled providerIds={['anthropic']} deviceId={deviceId} taskId="task-1"><Account /></ModelPickerAccountProvider>;
    const view = render(tree(peer));
    await act(async () => {});
    act(() => window.dispatchEvent(new Event('focus')));
    await act(async () => {});
    expect(push).toBeUndefined();
    expect(view.container.textContent).toBe('unassigned');
    expect(invoke).not.toHaveBeenCalled();
    expect(command).not.toHaveBeenCalled();
    view.rerender(tree('another-device'));
    await act(async () => {});
    expect(invoke).toHaveBeenCalledWith('another-device', 'maker:subscription-accounts', [{ action: 'preview', providerId: 'anthropic' }]);
  });

  it.each(['device', 'task', 'owner'] as const)('hides retained quota after a %s change and rejects the old reply', async change => {
    const pool = { providerId: 'anthropic', configured: true, accounts: [
      { id: 'a', identity: 'a@example.test', paused: false, status: 'ready', running: 0, limit: 4,
        plan: 'pro', planDisplayName: 'Ultra',
        usage: { claude: { sevenDay: { utilization: 22 } } } },
    ] };
    const command = vi.fn().mockResolvedValue(pool);
    let resolveRemote: ((value: typeof pool) => void) | undefined;
    Object.assign(window, { electronAPI: {
      subscriptionAccounts: { command, onChanged: () => () => {} },
      deviceLink: { invoke: vi.fn(() => new Promise<typeof pool>(done => { resolveRemote = done; })), onRemotePush: () => () => {} },
    } });
    function Account() {
      const account = useModelPickerAccount('anthropic');
      return <span>{account?.identity ? `${account.identity} · ${account.planDisplayName}` : 'unknown'}</span>;
    }
    const tree = (deviceId: string | null = null, taskId?: string) =>
      <ModelPickerAccountProvider enabled providerIds={['anthropic']} deviceId={deviceId} taskId={taskId}>
        <Account />
      </ModelPickerAccountProvider>;
    const view = render(tree());
    await act(async () => {});
    expect(view.container.textContent).toBe('a@example.test · Ultra');
    let resolve!: (value: typeof pool) => void;
    command.mockImplementation(() => new Promise<typeof pool>(done => { resolve = done; }));
    act(() => window.dispatchEvent(new Event('focus')));
    expect(view.container.textContent).toBe('a@example.test · Ultra');
    const oldReply = resolve;
    if (change === 'owner') setDataOwnerGeneration('quota-new-owner');
    view.rerender(tree(change === 'device' ? 'other-device' : null, change === 'task' ? 'other-task' : undefined));
    expect(view.container.textContent).toBe('unknown');
    command.mockResolvedValue(pool);
    await act(async () => oldReply(pool));
    expect(view.container.textContent).toBe('unknown');
    view.unmount();
    await act(async () => { resolve(pool); resolveRemote?.({ ...pool, configured: false }); });
  });

  it.each([
    { name: 'single low', used: [92], expected: '78%', cycle: null, warning: 'quotaFiveHourRemaining', railDot: true, limited: false },
    { name: 'legacy single low', used: [92], expected: '78%', cycle: null, warning: 'quotaFiveHourRemaining', legacy: true, railDot: true, limited: false },
    { name: 'single exhausted', used: [100], expected: '0%', cycle: '78', warning: 'quotaRecoverIn', railDot: false, limited: true },
    { name: 'partial pool', used: [100, 20], expected: '78%', cycle: null, warning: null, railDot: false, limited: false },
    { name: 'all exhausted', used: [100, 100], expected: '0%', cycle: '78', warning: 'quotaRecoverIn', railDot: false, limited: true },
    { name: 'unknown member', used: [100, NaN], expected: '78%', cycle: null, warning: null, railDot: false, limited: false },
    { name: 'expired limit', used: [100], expected: '78%', cycle: null, warning: 'resetPending', expired: true, railDot: false, limited: true },
    { name: 'unknown reset', used: [100], expected: '0%', cycle: '78', warning: 'quotaExhausted', unknown: true, railDot: false, limited: true },
  ])('$name', async ({ used, expected, cycle, warning, expired, unknown, legacy, railDot, limited }) => {
    const providerId = 'anthropic';
    const accounts = used.map((utilization, index) => ({
      id: String(index), identity: `account-${index}`, paused: false, status: 'ready', running: 0, limit: 4,
      usage: { claude: {
        fiveHour: { utilization, resetsAt: unknown ? null : Date.now() / 1000 + (expired ? -1 : 1920) },
        sevenDay: { utilization: 22, resetsAt: Date.now() / 1000 + 86400 * 6 },
      } },
    }));
    if (legacy) reads.claude.mockReturnValue(accounts[0].usage.claude);
    const command = vi.fn().mockResolvedValue({ providerId, configured: !legacy, accounts });
    Object.assign(window, { electronAPI: { subscriptionAccounts: { command, onChanged: () => () => {} } } });
    const providers = [provider(providerId, { auth: { method: 'oauth', native: 'claude' } })];
    const view = render(<ModelSourceUsageProvider providers={providers} scope={{ deviceId: null }}>
      <UnifiedModelRail items={[{ kind: 'provider', providerId }]} active={{ kind: 'all' }}
        providers={providers} providerLabel={() => 'Provider'} onSelect={() => {}} providerUsage={{ deviceId: null }} />
      <ModelPoolQuotaSummary providerId={providerId} />
    </ModelSourceUsageProvider>);
    await act(async () => {});
    const summary = view.container.querySelector('[data-pool-quota-summary]')!;
    expect(summary.textContent).toContain(expected);
    const railBar = view.container.querySelector('[data-rail-item] [data-weekly-remaining]');
    expect(railBar?.getAttribute('data-cycle-remaining') ?? null).toBe(cycle);
    const indicator = summary.querySelector('[data-quota-warning]');
    if (warning) {
      expect(indicator?.textContent).toContain(warning);
      if (limited) {
        expect(indicator?.className).not.toContain('quota-bar-crit');
      }
    } else {
      expect(indicator).toBeNull();
    }
    if (railDot) {
      expect(view.container.querySelector('[data-rail-item] [data-quota-warning="low"]')).not.toBeNull();
    } else {
      expect(view.container.querySelector('[data-rail-item] [data-quota-warning]')).toBeNull();
    }
  });

  it('renders sourceName before quota in both pool and mixed balance summaries only when supplied', async () => {
    const providerId = 'anthropic';
    const accounts = [{
      id: '0', identity: 'a@example.test', paused: false, status: 'ready', running: 0, limit: 4,
      usage: { claude: {
        fiveHour: { utilization: 10, resetsAt: Date.now() / 1000 + 3600 },
        sevenDay: { utilization: 59, resetsAt: Date.now() / 1000 + 86400 * 6 },
      } },
    }];
    const command = vi.fn().mockResolvedValue({ providerId, configured: true, accounts });
    Object.assign(window, { electronAPI: { subscriptionAccounts: { command, onChanged: () => () => {} } } });
    const providers = [provider(providerId, { auth: { method: 'oauth', native: 'claude' } })];

    const plain = render(
      <ModelSourceUsageProvider providers={providers} scope={{ deviceId: null }}>
        <ModelPoolQuotaSummary providerId={providerId} sourceName="Anthropic" />
      </ModelSourceUsageProvider>,
    );
    await act(async () => {});
    expect(plain.container.querySelector('[data-quota-source-name]')?.textContent).toBe('Anthropic');
    expect(plain.container.querySelector('[data-pool-quota-summary]')?.textContent).toContain('Anthropic41%');
    plain.unmount();

    const mixedLookup = () => ({
      name: 'Anthropic',
      left: 41,
      resetSoon: [],
      usageCard: { windows: [] },
    });
    const mixedWithSource = render(
      <MixedBalanceLookupProvider lookup={mixedLookup}>
        <ModelSourceUsageProvider providers={providers} scope={{ deviceId: null }}>
          <ModelPoolQuotaSummary providerId="sroute:auto:anthropic" sourceName="Anthropic · 路由" />
        </ModelSourceUsageProvider>
      </MixedBalanceLookupProvider>,
    );
    expect(mixedWithSource.container.querySelector('[data-quota-source-name]')?.textContent).toBe('Anthropic');
    expect(mixedWithSource.container.querySelector('[data-mixed-balance-summary]')?.getAttribute('aria-label')).toContain('Anthropic');
    mixedWithSource.unmount();

    const mixedWithoutSource = render(
      <MixedBalanceLookupProvider lookup={mixedLookup}>
        <ModelSourceUsageProvider providers={providers} scope={{ deviceId: null }}>
          <ModelPoolQuotaSummary providerId="sroute:auto:anthropic" />
        </ModelSourceUsageProvider>
      </MixedBalanceLookupProvider>,
    );
    expect(mixedWithoutSource.container.querySelector('[data-quota-source-name]')).toBeNull();
    mixedWithoutSource.unmount();
  });

  it.each([
    { weeklyResetHours: 6 * 24, soon: false },
    { weeklyResetHours: 3, soon: true },
  ])('judges "use freely" on the weekly reset in $weeklyResetHours h, not on the 5h countdown', async ({ weeklyResetHours, soon }) => {
    const providerId = 'anthropic';
    const accounts = [{
      id: '0', identity: 'a@example.test', paused: false, status: 'ready', running: 0, limit: 4,
      usage: { claude: {
        fiveHour: { utilization: 95, resetsAt: Date.now() / 1000 + 3600 },
        sevenDay: { utilization: 40, resetsAt: Date.now() / 1000 + weeklyResetHours * 3600 },
      } },
    }];
    const command = vi.fn().mockResolvedValue({ providerId, configured: true, accounts });
    Object.assign(window, { electronAPI: { subscriptionAccounts: { command, onChanged: () => () => {} } } });
    const providers = [provider(providerId, { auth: { method: 'oauth', native: 'claude' } })];
    const view = render(
      <ModelSourceUsageProvider providers={providers} scope={{ deviceId: null }}>
        <ModelPoolQuotaSummary providerId={providerId} />
      </ModelSourceUsageProvider>,
    );
    await act(async () => {});
    const label = view.container.querySelector('[data-pool-quota-summary]')?.getAttribute('aria-label') ?? '';
    expect(label).toContain('60%');
    expect(label.includes('subscriptionAccounts.quotaResetSoon')).toBe(soon);
  });

  it('waits for every exhausted window on an account, then chooses the earliest recoverable account', () => {
    const now = 1_800_000_000_000;
    const status = (short: number, weekly: number) => modelAccountQuotaStatus('anthropic', { claude: {
      fiveHour: { utilization: 100, resetsAt: now / 1000 + short },
      sevenDay: { utilization: 100, resetsAt: now / 1000 + weekly },
    } }, now);
    expect(modelQuotaWarning([status(60, 3600), status(120, 1800)])).toMatchObject({ reset: now / 1000 + 1800 });
    const codex = modelAccountQuotaStatus('openai', { codex: { credits: null, buckets: { codex: {
      limitId: 'codex', limitName: null, updatedAt: now,
      primary: { usedPercent: 92, windowMinutes: 300, resetsAt: now / 1000 + 60 }, secondary: null,
    } } } }, now);
    expect(modelQuotaWarning([codex])).toEqual({ kind: 'low', remaining: 8 });
  });

  it.each(['anthropic', 'openai'] as const)('shares %s candidate identity and quota across rail and rows without a per-entry opt-in', async (providerId) => {
    reads.codex.mockReturnValue({ snapshot: null });
    reads.claude.mockImplementation(enabled => enabled ? { sevenDay: { utilization: 93 }, subscriptionType: 'pro' } : null);
    const command = vi.fn().mockResolvedValue({ providerId, configured: true, accounts: [
      { id: 'default', identity: 'a@example.test', paused: true, status: 'ready', running: 0, limit: 4 },
      { id: 'b', identity: 'b@example.test', plan: 'pro', planTier: 'pro',
        planDisplayName: providerId === 'anthropic' ? 'Ultra' : undefined, paused: false, status: 'ready', running: 0, limit: 4,
        usage: { claude: { sevenDay: { utilization: 0 } }, codex: { buckets: { codex: { secondary: { windowMinutes: 10080, usedPercent: 0 } } } } } },
    ] });
    Object.assign(window, { electronAPI: { subscriptionAccounts: { command, onChanged: () => () => {} } } });
    const providers = [provider(providerId, { auth: { method: 'oauth', native: providerId === 'anthropic' ? 'claude' : 'codex' }, subscriptionAccount: { source: 'oauth', identity: 'a@example.test' } })];
    const scope = { deviceId: null };
    const view = render(
      <ModelSourceUsageProvider providers={providers} scope={scope}>
        <UnifiedModelRail items={[{ kind: 'provider', providerId }]} active={{ kind: 'all' }}
          providers={providers} providerLabel={() => 'Claude'} onSelect={() => {}} providerUsage={scope} />
        <ModelSourceUsageProvider providers={providers} scope={scope}>
          <ModelSourceDetails providerId={providerId} label="Claude" accountIdentity="a@example.test" modelId={providerId === 'anthropic' ? 'claude-sonnet' : 'gpt-5.6'} />
        </ModelSourceUsageProvider>
      </ModelSourceUsageProvider>,
    );
    await act(async () => {});
    const button = screen.getByRole('button', { name: 'Claude · b@example.test' });
    expect(button.querySelector('[data-weekly-remaining="100"]')).not.toBeNull();
    expect(view.container.textContent).toContain(providerId === 'anthropic' ? 'b@example.test · Ultra' : 'b@example.test · Pro');
    expect(view.container.textContent).not.toContain('a@example.test');
    expect(command.mock.calls).toEqual(providerId === 'openai' ? [
      [{ action: 'read', providerId, configuredOnly: true }],
    ] : [
      [{ action: 'preview', providerId }],
      [{ action: 'read', providerId }],
    ]);
  });

  it('refreshes local OpenAI pool membership without previewing the CLI login', async () => {
    const providerId = 'openai';
    let changed!: (event: { providerId: string }) => void;
    const pool = (id: string, configured = true) => ({
      providerId, configured, accounts: [{ id, identity: id, status: 'ready', paused: false, running: 0, limit: 1 }],
    });
    const command = vi.fn().mockResolvedValueOnce(pool('implicit', false))
      .mockResolvedValueOnce(pool('first')).mockResolvedValueOnce(pool('second')).mockResolvedValueOnce(pool('implicit', false));
    Object.assign(window, { electronAPI: { subscriptionAccounts: {
      command, onChanged: (listener: typeof changed) => { changed = listener; return () => {}; },
    } } });
    const { result } = renderHook(() => useModelPickerAccount(providerId), {
      wrapper: ({ children }) => <ModelPickerAccountProvider enabled deviceId={null} providerIds={[providerId]} taskId="existing">
        {children}
      </ModelPickerAccountProvider>,
    });
    await act(async () => {});
    expect(result.current).toBeNull();
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    expect(result.current?.identity).toBe('first');
    await act(async () => changed({ providerId }));
    expect(result.current?.identity).toBe('second');
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    expect(result.current).toBeNull();
    expect(command.mock.calls).toEqual(Array(4).fill([{ action: 'read', providerId, configuredOnly: true }]));
  });

  it.each([null, 'other-device'])('keeps the OpenAI preview contract for Host and remote reads on %s', async deviceId => {
    const providerId = 'openai';
    const pool = { providerId, configured: true, accounts: [] };
    const command = vi.fn().mockResolvedValue(pool);
    const invoke = vi.fn().mockResolvedValue(pool);
    Object.assign(window, { electronAPI: {
      hostClientMode: deviceId === null, subscriptionAccounts: { command }, deviceLink: { invoke },
    } });
    render(<ModelPickerAccountProvider enabled deviceId={deviceId} providerIds={[providerId]}>
      <span />
    </ModelPickerAccountProvider>);
    await act(async () => {});
    const calls = [[{ action: 'preview', providerId }], [{ action: 'read', providerId }]];
    expect(command.mock.calls).toEqual(deviceId ? [] : calls);
    expect(invoke.mock.calls).toEqual(deviceId ? calls.map(args => [deviceId, 'maker:subscription-accounts', args]) : []);
  });

  it('previews each local Codex source after the task account is split out', async () => {
    reads.codex.mockReturnValue({ snapshot: null });
    const independent = 'openai-sub-split';
    const account = (id: string, usedPercent: number) => ({
      id, identity: `${id}@example.test`, paused: false, status: 'ready', running: 0, limit: 4,
      usage: { codex: { credits: null, buckets: { codex: {
        secondary: { usedPercent, windowMinutes: 10080 },
      } } } },
    });
    const moved = account('a', 37);
    const remaining = account('b', 23);
    const command = vi.fn(async ({ providerId, taskId }) => {
      const bound = providerId === independent || !!taskId;
      return {
        providerId, kind: 'openai', configured: true, boundAccountId: bound ? moved.id : null,
        accounts: providerId === independent ? [moved] : bound ? [remaining, moved] : [remaining],
      };
    });
    const sessionAccount = vi.fn().mockResolvedValue({
      providerId: 'openai', routeProviderId: 'openai', state: 'bound',
      account: { ...moved, isDefault: false, number: 1, ownerProviderId: independent },
    });
    Object.assign(window, { electronAPI: { subscriptionAccounts: { command, sessionAccount } } });
    const providers = ['openai', independent].map(id => provider(id, {
      subscriptionAccountPool: 'openai', auth: { method: 'oauth', native: 'codex' },
    }));
    const scope = { deviceId: null, taskId: 'codex-split-picker' };
    render(<SessionSubscriptionAccountProvider providerId="openai" routeProviderId="openai" deviceId={null}
      sessionId={scope.taskId} nativeSessionId="native-a">
      <ModelSourceUsageProvider providers={providers} scope={scope}>
        <UnifiedModelRail items={providers.map(({ id }) => ({ kind: 'provider', providerId: id }))}
          active={{ kind: 'all' }} providers={providers} providerUsage={scope} onSelect={() => {}}
          providerLabel={id => id === 'openai' ? 'Built-in OpenAI' : 'Independent OpenAI'} />
      </ModelSourceUsageProvider>
    </SessionSubscriptionAccountProvider>);
    await act(async () => {});
    const remainingQuota = (label: string) => screen.getByRole('button', { name: new RegExp(label) })
      .querySelector('[data-weekly-remaining]')?.getAttribute('data-weekly-remaining');
    expect(remainingQuota('Built-in OpenAI')).toBe('77');
    expect(remainingQuota('Independent OpenAI')).toBe('63');
  });

  it('keeps the bound Claude display name with its task through the picker projection', async () => {
    const command = vi.fn().mockResolvedValue({ providerId: 'anthropic', configured: true, accounts: [
      { id: 'default', identity: 'default@example.test', plan: 'pro', planDisplayName: 'Preview Plan',
        paused: false, status: 'ready', running: 0, limit: 4 },
    ] });
    const sessionAccount = vi.fn().mockImplementation(({ sessionId }) => Promise.resolve({
      providerId: 'anthropic', state: 'bound', account: {
        isDefault: false, number: 2, identity: `${sessionId}@example.test`, paused: false, status: 'ready',
        plan: 'pro', planTier: 'pro', ...(sessionId === 'ultra-task' ? { planDisplayName: 'Ultra' } : {}),
      },
    }));
    Object.assign(window, { electronAPI: { subscriptionAccounts: { command, sessionAccount, onChanged: () => () => {} } } });
    function Account() {
      const account = useModelPickerAccount('anthropic');
      return <span>{account?.identity ? `${account.identity} · ${account.planDisplayName ?? account.plan}` : 'unknown'}</span>;
    }
    const tree = (sessionId: string) => <ModelPickerAccountProvider enabled providerIds={['anthropic']} deviceId={null}>
      <SessionSubscriptionAccountProvider providerId="anthropic" deviceId={null} sessionId={sessionId} nativeSessionId={null}>
        <Account />
      </SessionSubscriptionAccountProvider>
    </ModelPickerAccountProvider>;
    const view = render(tree('ultra-task'));
    await act(async () => {});
    expect(view.container.textContent).toBe('ultra-task@example.test · Ultra');
    view.rerender(tree('legacy-task'));
    expect(view.container.textContent).toBe('unknown');
    await act(async () => {});
    expect(view.container.textContent).toBe('legacy-task@example.test · pro');
    expect(view.container.textContent).not.toContain('Preview Plan');
  });

  it('reads controller-owned Kimi quota locally and keeps other computers remote', async () => {
    reads.codex.mockReturnValue({ snapshot: null });
    const value = (usedPercent: number) => ({ status: 'ready', stale: false,
      snapshot: { kind: 'kimi-coding-quota', fetchedAt: Date.now(),
        windows: [{ id: 'limit_7d', usedPercent, resetsAt: null }] } });
    const local = vi.fn().mockResolvedValue(value(30));
    const remote = vi.fn().mockResolvedValue(value(60));
    vi.stubGlobal('electronAPI', { maker: { fetchProviderAccountUsage: local }, deviceLink: { invoke: remote } });
    const kimi = provider('kimi-self', { auth: { method: 'apiKey' },
      routing: { pi: { upstream: 'https://api.kimi.com/coding/v1', authStrategy: 'api-key-header' } } });
    const hook = renderHook(({ deviceId }) => useProviderWeeklyQuota(kimi, { deviceId }),
      { initialProps: { deviceId: 'self-a' } });
    try {
      await act(async () => {});
      expect(hook.result.current?.usedPercent).toBe(30);
      expect(local).toHaveBeenCalledExactlyOnceWith({ providerId: 'kimi-self', forceRefresh: false });
      expect(remote).not.toHaveBeenCalled();
      hook.rerender({ deviceId: 'other-b' });
      await act(async () => {});
      expect(hook.result.current?.usedPercent).toBe(60);
      expect(remote).toHaveBeenCalledExactlyOnceWith('other-b', 'maker:usage:kimi-coding', [{ providerId: 'kimi-self', forceRefresh: false }]);
      expect(local).toHaveBeenCalledTimes(1);
    } finally { hook.unmount(); vi.unstubAllGlobals(); }
  });

  it('uses tighter monthly caps for OpenCode Go and Kimi while preserving 5h short throttling', () => {
    const now = Date.now();
    const hour = 3_600_000;
    const monthReset = now + 16 * hour;
    const weekReset = now + 70 * hour;
    const shortReset = now + 2 * hour;

    const opencodeExhaustedMonth = renderHook(() => useWeeklyQuotaFromSnapshots({
      source: 'opencode-go',
      codex: null,
      claude: null,
      xai: null,
      opencodeGo: {
        kind: 'opencode-go-quota',
        fetchedAt: now,
        windows: [
          { id: 'rolling', usedPercent: 1, limited: false, resetsAt: shortReset },
          { id: 'weekly', usedPercent: 78, limited: false, resetsAt: weekReset },
          { id: 'monthly', usedPercent: 100, limited: true, resetsAt: monthReset },
        ],
      },
    }));
    expect(opencodeExhaustedMonth.result.current).toEqual({
      usedPercent: 100,
      resetsAt: monthReset / 1000,
      monthly: true,
      labelKey: 'providerAccountUsage.kimi.limit_month_total',
    });
    opencodeExhaustedMonth.unmount();

    const opencodeTightMonth = renderHook(() => useWeeklyQuotaFromSnapshots({
      source: 'opencode-go',
      codex: null,
      claude: null,
      xai: null,
      opencodeGo: {
        kind: 'opencode-go-quota',
        fetchedAt: now,
        windows: [
          { id: 'rolling', usedPercent: 100, limited: true, resetsAt: shortReset },
          { id: 'weekly', usedPercent: 20, limited: false, resetsAt: weekReset },
          { id: 'monthly', usedPercent: 85, limited: false, resetsAt: monthReset },
        ],
      },
    }));
    expect(opencodeTightMonth.result.current).toEqual({
      usedPercent: 100,
      resetsAt: shortReset / 1000,
      monthly: true,
      labelKey: 'providerAccountUsage.kimi.limit_month_total',
      cycleRemaining: 15,
      shortThrottled: true,
    });
    opencodeTightMonth.unmount();

    const kimiExhaustedMonth = renderHook(() => useWeeklyQuotaFromSnapshots({
      source: 'kimi',
      codex: null,
      claude: null,
      xai: null,
      kimi: {
        kind: 'kimi-coding-quota',
        fetchedAt: now,
        windows: [
          { id: 'limit_5h', usedPercent: 10, resetsAt: shortReset },
          { id: 'limit_7d', usedPercent: 40, resetsAt: weekReset },
          { id: 'limit_month_total', usedPercent: 100, resetsAt: monthReset },
        ],
      },
    }));
    expect(kimiExhaustedMonth.result.current).toEqual({
      usedPercent: 100,
      resetsAt: monthReset / 1000,
      monthly: true,
      labelKey: 'providerAccountUsage.kimi.limit_month_total',
    });
    kimiExhaustedMonth.unmount();
  });
  it('selects only the weekly generic bucket, not the latest promotion or short window', () => {
    const data = snapshot(79);
    expect(codexWeeklyQuota(localCodexQuotaView(data), Date.now())?.usedPercent).toBe(79);
    data.rateLimitsByLimitId = {
      promo: { limitId: 'promo', secondary: { usedPercent: 0, windowMinutes: 10080 } },
      codex: data.rateLimits,
    };
    expect(codexWeeklyQuota(localCodexQuotaView(data), Date.now())?.usedPercent).toBe(79);
    delete data.rateLimitsByLimitId.codex;
    expect(codexWeeklyQuota(localCodexQuotaView(data), Date.now())).toBeNull();
    data.rateLimitsByLimitId = {};
    expect(codexWeeklyQuota(localCodexQuotaView(data), Date.now())).toBeNull();
    data.rateLimitsByLimitId = null;
    data.rateLimits.secondary!.windowMinutes = 1440;
    expect(codexWeeklyQuota(localCodexQuotaView(data), Date.now())).toBeNull();
    data.rateLimits.primary = { usedPercent: 32, windowMinutes: 10080 };
    expect(codexWeeklyQuota(localCodexQuotaView(data), Date.now())?.usedPercent).toBe(32);
  });
  it('reads the same weekly generic bucket from a remote account payload', () => {
    const weekly = (used: number) => ({ usedPercent: used, windowMinutes: 10080 });
    expect(codexWeeklyQuota(remoteCodexQuotaView(null), Date.now())).toBeNull();
    expect(
      codexWeeklyQuota(
        remoteCodexQuotaView({
          limitId: 'promo',
          secondary: weekly(1),
          webSnapshot: { source: 'openai-web', secondary: weekly(2) },
          appServerBuckets: {
            promo: { limitId: 'promo', secondary: weekly(1) },
            codex: { limitId: 'codex', secondary: weekly(44) },
          },
        }),
        Date.now(),
      )?.usedPercent,
    ).toBe(44);
    expect(
      codexWeeklyQuota(
        remoteCodexQuotaView({ limitId: 'codex', secondary: weekly(12), webSnapshot: null }),
        Date.now(),
      )?.usedPercent,
    ).toBe(12);
    expect(
      codexWeeklyQuota(
        remoteCodexQuotaView({ limitId: 'promo', secondary: weekly(12), webSnapshot: null }),
        Date.now(),
      ),
    ).toBeNull();
  });
  it('does not turn missing, invalid or expired values into full quota', () => {
    for (const used of [null, undefined, NaN, Infinity, '20'])
      expect(weeklyQuota(used, null, 10000)).toBeNull();
    expect(weeklyQuota(0, 10, 10000)).toBeNull();
    expect(weeklyQuota(150, 11, 10000)?.usedPercent).toBe(100);
    expect(weeklyQuota(-10, 11, 10000)?.usedPercent).toBe(0);
  });
  it('scopes native account usage to eligible connections, never same-brand API duplicates', () => {
    expect(providerWeeklyQuotaSource(provider('openai'))).toBe('codex');
    expect(
      providerWeeklyQuotaSource(
        provider('account-b', { source: 'user', auth: { method: 'oauth', native: 'codex' } }),
      ),
    ).toBe('codex');
    expect(providerWeeklyQuotaSource(provider('anthropic'))).toBe('claude');
    expect(providerWeeklyQuotaSource(provider('anthropic-sub-0000abcd', { subscriptionPool: 'anthropic' }))).toBe('claude');
    expect(providerWeeklyQuotaSource(provider('openai-sub-0000abcd', { subscriptionPool: 'openai' }))).toBe('codex');
    expect(providerWeeklyQuotaSource(provider('xai'))).toBe('xai');
    expect(providerWeeklyQuotaSource(provider('opencode-go', {
      source: 'user',
      auth: { method: 'apiKey' },
      access: { kind: 'api' },
      routing: { pi: { upstream: 'https://opencode.ai/zen/go/v1', authStrategy: 'api-key-header' } },
    }))).toBe('opencode-go');
    for (const p of [
      provider('openai', { connected: false }),
      provider('openai', { suspended: true }),
      provider('openai', { auth: { method: 'apiKey' } }),
      provider('openai', { openAiAccount: { source: 'local', reconnectRequired: true } }),
      provider('custom-xai'),
      provider('custom-anthropic'),
    ])
      expect(providerWeeklyQuotaSource(p)).toBeNull();
  });
});

describe('provider rail weekly remaining bars', () => {
  it.each([true, false])('keeps the GLM tier after the short window resets (weekly window: %s)', async hasWeekly => {
    vi.useFakeTimers();
    const now = Date.UTC(2026, 8, 12);
    vi.setSystemTime(now);
    const glm = provider('zhipu-coding-plan-cn', {
      auth: { method: 'apiKey' },
      access: { kind: 'api' },
      routing: { 'claude-code': { upstream: 'https://open.bigmodel.cn/api/anthropic', authStrategy: 'api-key-header' } },
    });
    const fetchProviderAccountUsage = vi.fn(async () => ({
      status: 'ready', stale: false, snapshot: {
        kind: 'zhipu-coding-plan-quota', level: 'max', noPlan: false, fetchedAt: now,
        fiveHour: { usedPercent: 100, resetsAt: now + 2_000 },
        weekly: hasWeekly ? { usedPercent: 30, resetsAt: null } : null,
      },
    }));
    vi.stubGlobal('electronAPI', { maker: { fetchProviderAccountUsage } });
    try {
      const { container } = render(
        <UnifiedModelRail
          items={[{ kind: 'provider', providerId: glm.id }]}
          active={{ kind: 'all' }}
          providers={[glm]}
          providerLabel={() => 'GLM'}
          onSelect={() => {}}
          providerUsage={{ deviceId: null }}
        />,
      );
      await act(async () => {});
      const button = screen.getByRole('button', { name: 'GLM' });
      const bar = () => container.querySelector('[data-weekly-remaining]');
      expect(bar()?.getAttribute('data-weekly-remaining')).toBe('0');
      expect(bar()?.getAttribute('data-cycle-remaining')).toBe(hasWeekly ? '70' : null);
      expect(button.getAttribute('aria-description')).toContain('MAX');
      expect(button.getAttribute('aria-description')).toContain('剩余 0% · 2todaySpend.unit.second');
      if (hasWeekly) expect(button.getAttribute('aria-description')).toContain('每周 · 剩余 70%');
      await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
      if (hasWeekly) {
        expect(bar()?.getAttribute('data-weekly-remaining')).toBe('70');
        expect(bar()?.hasAttribute('data-cycle-remaining')).toBe(false);
      } else {
        expect(bar()).toBeNull();
      }
      expect(button.getAttribute('aria-description')).toContain('MAX');
      expect(button.getAttribute('aria-description')).not.toContain('剩余 0%');
    } finally {
      cleanup();
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it.each(['openai', 'anthropic', 'xai', 'independent'])(
    'shows %s account identity without quota and updates it with the directory',
    async (id) => {
      const account = { source: 'local' as const, identity: 'first@example.test' };
      const providers = [
        provider(
          id,
          id === 'openai' ? { openAiAccount: account } : { subscriptionAccount: account },
        ),
      ];
      const props = {
        items: [{ kind: 'provider' as const, providerId: id }],
        active: { kind: 'all' as const },
        providers,
        providerLabel: () => 'My provider',
        onSelect: () => {},
        providerUsage: null,
      };
      const { rerender } = render(<UnifiedModelRail {...props} />);
      const button = screen.getByRole('button', { name: 'My provider · first@example.test' });
      fireEvent.focus(button);
      expect((await screen.findByRole('tooltip')).textContent).toBe(
        'My provider · first@example.test',
      );
      account.identity = 'second@example.test';
      rerender(<UnifiedModelRail {...props} />);
      expect(screen.queryByRole('button', { name: /first@example/ })).toBeNull();
      expect(
        screen.getByRole('button', { name: 'My provider · second@example.test' }),
      ).toBeTruthy();
      expect(reads.codex).not.toHaveBeenCalled();
      expect(reads.claude).not.toHaveBeenCalled();
      expect(reads.xai).not.toHaveBeenCalled();
    },
  );
  it.each([
    ['OpenAI · user@example.test', 'user@example.test'],
    ['OpenAI · user@example.test (2)', 'user@example.test'],
    ['Anthropic · user@example.test', 'user@example.test'],
    ['xAI · user@example.test', 'user@example.test'],
    ['user@example.test', 'user@example.test'],
    [
      'OpenAI · very-long-account-name-for-display@example.test'.slice(0, 50),
      'very-long-account-name-for-display@example.test',
    ],
    [
      'OpenAI · very-long-account-name-for-display@example.test'.slice(0, 50) + ' (2)',
      'very-long-account-name-for-display@example.test',
    ],
  ])(
    'preserves existing account connection name %s without repeating identity',
    async (name, identity) => {
      render(
        <UnifiedModelRail
          items={[{ kind: 'provider', providerId: 'independent' }]}
          active={{ kind: 'all' }}
          providers={[
            provider('independent', { name, openAiAccount: { source: 'oauth', identity } }),
          ]}
          providerLabel={() => name}
          onSelect={() => {}}
        />,
      );
      fireEvent.focus(screen.getByRole('button', { name }));
      expect((await screen.findByRole('tooltip')).textContent).toBe(name);
    },
  );
  it('keeps two OpenAI accounts separate, preserves selection and updates remaining including zero', () => {
    let usedB = 79;
    reads.codex.mockImplementation((enabled, id) => ({
      snapshot: enabled ? snapshot(id === 'openai' ? 32 : usedB) : null,
    }));
    reads.claude.mockReturnValue(null);
    reads.xai.mockReturnValue(null);
    const providers = [
      provider('openai'),
      provider('second', { source: 'user', auth: { method: 'oauth', native: 'codex' } }),
    ];
    const onSelect = vi.fn();
    const props = {
      items: providers.map((p) => ({ kind: 'provider' as const, providerId: p.id })),
      active: { kind: 'all' as const },
      providers,
      providerLabel: (id: string) => `OpenAI ${id}`,
      onSelect,
      providerUsage: { deviceId: null },
    };
    const { container, rerender } = render(<UnifiedModelRail {...props} />);
    expect(
      [...container.querySelectorAll('[data-weekly-remaining]')].map((el) =>
        el.getAttribute('data-weekly-remaining'),
      ),
    ).toEqual(['68', '21']);
    const second = screen.getByRole('button', { name: 'OpenAI second' });
    expect(second.getAttribute('aria-description')).toContain('剩余 21%');
    fireEvent.click(second);
    expect(onSelect).toHaveBeenCalledWith({ kind: 'provider', providerId: 'second' });
    usedB = 100;
    rerender(<UnifiedModelRail {...props} />);
    expect(second.querySelector('[data-weekly-remaining="0"] span')?.getAttribute('style')).toBe(
      'width: 0%;',
    );
    expect(reads.codex).toHaveBeenCalledWith(true, 'second', { live: true });
  });
  it('uses Claude account weekly quota and hides expired xAI quota', () => {
    reads.codex.mockReturnValue({ snapshot: null });
    let fiveHourUsed = 95;
    reads.claude.mockImplementation((enabled) =>
      enabled ? { fiveHour: { utilization: fiveHourUsed }, sevenDay: { utilization: 40 } } : null,
    );
    let expired = false;
    reads.xai.mockImplementation((enabled) =>
      enabled
        ? {
            creditUsagePercent: 96,
            updatedAt: Date.now(),
            resetsAt: Date.now() / 1000 + (expired ? -1 : 100),
          }
        : null,
    );
    const providers = [provider('anthropic'), provider('xai')];
    const props = {
      items: providers.map((p) => ({ kind: 'provider' as const, providerId: p.id })),
      active: { kind: 'all' as const },
      providers,
      providerLabel: (id: string) => id,
      onSelect: () => {},
      providerUsage: { deviceId: null },
    };
    const { container, rerender } = render(<UnifiedModelRail {...props} />);
    expect(
      [...container.querySelectorAll('[data-weekly-remaining]')].map((el) =>
        el.getAttribute('data-weekly-remaining'),
      ),
    ).toEqual(['60', '4']);
    expect(
      container.querySelector('[data-weekly-remaining="60"]')?.getAttribute('data-cycle-remaining'),
    ).toBeNull();
    fiveHourUsed = 100;
    rerender(<UnifiedModelRail {...props} />);
    expect(
      container.querySelector('[data-weekly-remaining="0"]')?.getAttribute('data-cycle-remaining'),
    ).toBe('60');
    expired = true;
    rerender(<UnifiedModelRail {...props} />);
    expect(container.querySelectorAll('[data-weekly-remaining]')).toHaveLength(1);
  });
  it('reads remote directories from the device mirrors, never local quotas', () => {
    reads.codex.mockReturnValue({ snapshot: null });
    reads.remoteCodex.mockImplementation((deviceId, id) =>
      deviceId === 'device-1' && id === 'openai'
        ? {
            webSnapshot: null,
            appServerBuckets: {
              codex: { limitId: 'codex', secondary: { usedPercent: 25, windowMinutes: 10080 } },
            },
          }
        : null,
    );
    reads.remoteClaude.mockImplementation((deviceId) =>
      deviceId ? { sevenDay: { utilization: 70 } } : null,
    );
    reads.remoteXai.mockReturnValue(null);
    const providers = [provider('openai'), provider('anthropic'), provider('xai')];
    const { container } = render(
      <UnifiedModelRail
        items={providers.map((p) => ({ kind: 'provider' as const, providerId: p.id }))}
        active={{ kind: 'all' }}
        providers={providers}
        providerLabel={(id) => id}
        onSelect={() => {}}
        providerUsage={{ deviceId: 'device-1' }}
      />,
    );
    expect(
      [...container.querySelectorAll('[data-weekly-remaining]')].map((el) =>
        el.getAttribute('data-weekly-remaining'),
      ),
    ).toEqual(['75', '30']);
    expect(reads.remoteCodex).toHaveBeenCalledWith('device-1', 'openai', { live: true, web: false });
    expect(reads.remoteClaude).toHaveBeenCalledWith('device-1', 'anthropic');
    expect(reads.remoteXai).toHaveBeenCalledWith('device-1', 'xai');
    for (const read of [reads.codex, reads.claude, reads.xai])
      expect(read.mock.calls.some(([enabled]) => enabled)).toBe(false);
  });
  it.each([
    { id: 'anthropic', deviceId: null },
    { id: 'anthropic', deviceId: 'device-1' },
    { id: 'openai', deviceId: null },
    { id: 'openai', deviceId: 'device-1' },
  ])('preserves the $id single-account reset countdown on $deviceId', async ({ id, deviceId }) => {
    const resetsAt = Date.now() / 1000 + 3600;
    const claude = { sevenDay: { utilization: 40, resetsAt } };
    const codex = snapshot(40);
    codex.rateLimits.secondary!.resetsAt = resetsAt;
    reads.codex.mockImplementation(enabled => ({ snapshot: enabled ? codex : null }));
    reads.claude.mockImplementation(enabled => enabled ? claude : null);
    reads.xai.mockReturnValue(null);
    reads.remoteCodex.mockImplementation(device => device
      ? { webSnapshot: null, appServerBuckets: { codex: codex.rateLimits } } : null);
    reads.remoteClaude.mockImplementation(device => device ? claude : null);
    reads.remoteXai.mockReturnValue(null);
    render(
      <UnifiedModelRail
        items={[{ kind: 'provider', providerId: id }]}
        active={{ kind: 'all' }}
        providers={[provider(id)]}
        providerLabel={() => id}
        onSelect={() => {}}
        providerUsage={{ deviceId }}
      />,
    );
    fireEvent.focus(screen.getByRole('button', { name: id }));
    const tooltip = await screen.findByRole('tooltip');
    expect(tooltip.textContent).toContain('每周 · 剩余 60%');
    expect(tooltip.textContent).toContain('1小时 后重置');
  });
  it('shows no quota when the directory may not show account usage', () => {
    render(
      <UnifiedModelRail
        items={[{ kind: 'provider', providerId: 'openai' }]}
        active={{ kind: 'all' }}
        providers={[provider('openai')]}
        providerLabel={(id) => id}
        onSelect={() => {}}
        providerUsage={null}
      />,
    );
    expect(reads.codex).not.toHaveBeenCalled();
    expect(reads.remoteCodex).not.toHaveBeenCalled();
  });

  it.each(['openai', 'anthropic', 'xai', 'account-b'])(
    'keeps %s quotas with the task host while browsing another device and switching hosts',
    (id) => {
      const usedOn = (deviceId: string | null) =>
        deviceId === 'host' ? 25 : deviceId === 'other' ? 80 : 10;
      const claude = (used: number) => ({ sevenDay: { utilization: used } });
      const xai = (used: number) => ({
        creditUsagePercent: used,
        updatedAt: Date.now(),
        resetsAt: Date.now() / 1000 + 3600,
      });
      reads.codex.mockImplementation((enabled) => ({ snapshot: enabled ? snapshot(10) : null }));
      reads.claude.mockImplementation((enabled) => (enabled ? claude(10) : null));
      reads.xai.mockImplementation((enabled) => (enabled ? xai(10) : null));
      reads.remoteCodex.mockImplementation((deviceId) =>
        deviceId ? { secondary: { usedPercent: usedOn(deviceId), windowMinutes: 10080 } } : null,
      );
      reads.remoteClaude.mockImplementation((deviceId) =>
        deviceId ? claude(usedOn(deviceId)) : null,
      );
      reads.remoteXai.mockImplementation((deviceId) => (deviceId ? xai(usedOn(deviceId)) : null));
      const providers = [
        provider(
          id,
          id === 'account-b' ? { source: 'user', auth: { method: 'oauth', native: 'codex' } } : {},
        ),
      ];
      const props = {
        items: [
          { kind: 'provider' as const, providerId: id },
          { kind: 'remote-provider' as const, deviceId: 'other', providerId: id },
        ],
        active: { kind: 'remote-provider' as const, deviceId: 'other', providerId: id },
        providers,
        providerLabel: () => 'Browsing other',
        providerUsage: { deviceId: 'other' },
        onSelect: vi.fn(),
        remoteSources: {
          localProviders: providers,
          localUsageDeviceId: 'host' as string | null,
          localProviderLabel: () => 'Task host',
          providersOf: () => providers,
          labelOf: () => 'Other device',
        },
      };
      const { rerender } = render(<UnifiedModelRail {...props} />);
      const remaining = (name: string) =>
        screen
          .getByRole('button', { name })
          .querySelector('[data-weekly-remaining]')
          ?.getAttribute('data-weekly-remaining');
      expect(remaining('Task host')).toBe('75');
      expect(remaining('Other device')).toBe('20');
      for (const read of [reads.codex, reads.claude, reads.xai])
        expect(read.mock.calls.some(([enabled]) => enabled)).toBe(false);

      rerender(
        <UnifiedModelRail
          {...props}
          remoteSources={{ ...props.remoteSources, localUsageDeviceId: null }}
        />,
      );
      expect(remaining('Task host')).toBe('90');
      expect(remaining('Other device')).toBe('20');
    },
  );
});

describe('shared provider rail weekly quota', () => {
  const command = vi.fn();
  const listeners = new Set<(shares: ProviderShareReceived[]) => void>();
  const share: ProviderShareReceived = {
    shareId: 'shared',
    memberId: 'member',
    providerId: 'openai',
    providerLabel: 'OpenAI',
    hostDeviceId: 'host',
    deviceName: 'Private host',
    owner: { displayName: 'Alice', avatarUrl: null, region: 'global' },
    status: 'active',
    hostOnline: true,
    hostCapable: true,
  };
  const insight = (): ProviderShareInsights => ({
    version: 1,
    capabilities: { quota: true, usage: true },
    status: { quota: 'ready', usage: 'not-requested' },
    usage: null,
    quota: {
      group: false,
      partial: false,
      accounts: [
        {
          state: 'ready',
          updatedAt: Date.now(),
          balance: null,
          windows: [
            {
              kind: 'week',
              label: null,
              remainingPercent: 21,
              resetsAt: Date.now() + 3_600_000,
              windowMinutes: null,
            },
          ],
        },
      ],
    },
  });
  function Rail({ open = true }: { open?: boolean }) {
    return (
      <ProviderShareQuotaViewingContext.Provider value={open}>
        <UnifiedModelRail
          items={[
            { kind: 'all' },
            { kind: 'remote-provider', deviceId: 'share:shared', providerId: 'openai' },
          ]}
          active={{ kind: 'all' }}
          providers={[]}
          providerLabel={(id) => id}
          providerUsage={{ deviceId: null }}
          onSelect={() => {}}
          remoteSources={{
            localProviders: [],
            localProviderLabel: (id) => id,
            providersOf: () => [provider('openai')],
            labelOf: () => 'OpenAI · 来自 Alice 的分享',
          }}
        />
      </ProviderShareQuotaViewingContext.Provider>
    );
  }
  const bar = () => document.querySelector('[data-weekly-remaining]');
  const tick = async () => {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
  };
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-10-22T00:00:00Z'));
    setDataOwnerGeneration('owner-a');
    sharing.received = [share];
    listeners.clear();
    command.mockReset().mockResolvedValue(insight());
    Object.assign(window, {
      electronAPI: {
        providerShare: {
          command,
          onReceivedChanged: (listener: (shares: ProviderShareReceived[]) => void) => {
            listeners.add(listener);
            return () => listeners.delete(listener);
          },
        },
      },
    });
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
  });
  afterEach(() => {
    vi.useRealTimers();
    setDataOwnerGeneration(null);
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
  });

  it('shows remaining and reset tooltip, using only quota insights instead of device mirrors', async () => {
    await act(async () => {
      render(<Rail />);
    });
    expect(bar()?.getAttribute('data-weekly-remaining')).toBe('21');
    expect(bar()?.firstElementChild?.getAttribute('style')).toBe('width: 21%;');
    const button = screen.getByRole('button', { name: 'OpenAI · 来自 Alice 的分享' });
    expect(button.getAttribute('aria-description')).toBe('每周 · 剩余 21%');
    fireEvent.focus(button);
    expect(screen.getByRole('tooltip').textContent).toContain('1小时 后重置');
    expect(command).toHaveBeenCalledExactlyOnceWith({
      action: 'insights',
      shareId: 'shared',
      includeUsage: false,
    });
    for (const read of Object.values(reads)) expect(read).not.toHaveBeenCalled();

    const next = insight();
    next.quota!.accounts[0].windows.unshift({
      kind: 'scoped',
      label: 'Fable',
      remainingPercent: 0,
      resetsAt: null,
      windowMinutes: 10_080,
    });
    command.mockResolvedValue(next);
    await tick();
    expect(bar()?.getAttribute('data-weekly-remaining')).toBe('21');
    next.quota!.accounts[0].windows[1].remainingPercent = 0;
    await tick();
    expect(bar()?.getAttribute('data-weekly-remaining')).toBe('0');
    expect(bar()?.firstElementChild?.getAttribute('style')).toBe('width: 0%;');
    next.quota!.accounts[0].windows.pop();
    await tick();
    expect(bar()).toBeNull();
  });

  it.each([
    { first: 'short', shortMs: 10_000, weeklyMs: 20_000, afterFirst: '80' },
    { first: 'weekly', shortMs: 20_000, weeklyMs: 10_000, afterFirst: undefined },
  ])('preserves both share windows when the $first window resets first', async ({ shortMs, weeklyMs, afterFirst }) => {
    const now = Date.now();
    const view = insight();
    const windows = view.quota!.accounts[0].windows;
    windows[0] = { ...windows[0], remainingPercent: 80, resetsAt: now + weeklyMs };
    windows.push({ kind: 'session', label: null, remainingPercent: 0, resetsAt: now + shortMs, windowMinutes: 300 });
    command.mockResolvedValue(view);
    const rail = render(<Rail />);
    await act(async () => {});
    expect(bar()?.getAttribute('data-weekly-remaining')).toBe('0');
    expect(bar()?.getAttribute('data-cycle-remaining')).toBe('80');
    expect(screen.getByRole('button', { name: 'OpenAI · 来自 Alice 的分享' }).getAttribute('aria-description')).not.toContain('每周');

    vi.setSystemTime(now + 10_000);
    rail.rerender(<Rail />);
    expect(bar()?.getAttribute('data-weekly-remaining')).toBe(afterFirst);
    expect(bar()?.getAttribute('data-cycle-remaining') ?? null).toBeNull();

    vi.setSystemTime(now + 20_000);
    rail.rerender(<Rail />);
    expect(bar()).toBeNull();
    expect(command).toHaveBeenCalledTimes(1);
  });

  it('hides revoked, grouped, multiple, unavailable, balance-only and non-weekly quotas', async () => {
    await act(async () => {
      render(<Rail />);
    });
    expect(bar()).not.toBeNull();
    const cases: Array<(view: ProviderShareInsights) => void> = [
      (view) => {
        view.capabilities.quota = false;
      },
      (view) => {
        view.quota!.group = true;
      },
      (view) => {
        view.quota!.accounts.push(view.quota!.accounts[0]);
      },
      (view) => {
        view.status.quota = 'unavailable';
      },
      (view) => {
        view.quota!.accounts[0].state = 'unsupported';
      },
      (view) => {
        view.quota!.accounts[0].windows = [];
        view.quota!.accounts[0].balance = {
          remaining: 10,
          total: 20,
          currency: 'USD',
          resetsAt: null,
          pools: [],
        };
      },
      (view) => {
        view.quota!.accounts[0].windows[0].kind = 'session';
      },
      (view) => {
        view.quota!.accounts[0].windows[0].resetsAt = Date.now() - 1;
      },
    ];
    for (const change of cases) {
      const view = insight();
      change(view);
      command.mockResolvedValue(view);
      await tick();
      expect(bar()).toBeNull();
    }
    expect(command.mock.calls.every(([cmd]) => cmd.includeUsage === false)).toBe(true);
  });

  it('reuses quota across directory remounts and shares in-flight reads', async () => {
    let finishFirst!: (value: ProviderShareInsights) => void;
    command.mockImplementationOnce(() => new Promise<ProviderShareInsights>((done) => { finishFirst = done; }));
    const first = render(<Rail />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
      finishFirst(insight());
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(1200); });
    first.unmount();
    const second = render(<Rail />);
    expect(bar()?.getAttribute('data-weekly-remaining')).toBe('21');
    await act(async () => {});
    expect(command).toHaveBeenCalledTimes(1);
    let resolve!: (value: ProviderShareInsights) => void;
    command.mockImplementation(() => new Promise<ProviderShareInsights>((done) => { resolve = done; }));
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(command).toHaveBeenCalledTimes(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(2800); });
    expect(command).toHaveBeenCalledTimes(2);
    second.unmount();
    render(<><Rail /><Rail /></>);
    await act(async () => {});
    expect(command).toHaveBeenCalledTimes(2);
    await act(async () => { resolve(insight()); });
    expect(document.querySelectorAll('[data-weekly-remaining="21"]')).toHaveLength(2);
  });

  it('clears the shared result when the picker closes without retaining its rail', async () => {
    function Picker({ open }: { open: boolean }) {
      useProviderShareQuotaViewing(open);
      return open ? <Rail /> : null;
    }
    const view = render(<Picker open />);
    await act(async () => {});
    expect(bar()).not.toBeNull();
    view.rerender(<Picker open={false} />);
    await act(async () => {});
    view.rerender(<Picker open />);
    expect(bar()).toBeNull();
    expect(command).toHaveBeenCalledTimes(1);
    await tick();
    expect(bar()?.getAttribute('data-weekly-remaining')).toBe('21');
    expect(command).toHaveBeenCalledTimes(2);
  });

  it('does not query closed lists and discards late reads after closing or hiding', async () => {
    const view = render(<Rail open={false} />);
    await tick();
    expect(command).not.toHaveBeenCalled();
    await act(async () => {
      view.rerender(<Rail />);
    });
    expect(bar()).not.toBeNull();
    let resolve!: (value: ProviderShareInsights) => void;
    command.mockImplementation(
      () =>
        new Promise<ProviderShareInsights>((done) => {
          resolve = done;
        }),
    );
    await tick();
    view.rerender(<Rail open={false} />);
    expect(bar()).toBeNull();
    await act(async () => {
      resolve(insight());
    });
    await tick();
    expect(bar()).toBeNull();
    expect(command).toHaveBeenCalledTimes(2);

    await act(async () => {
      view.rerender(<Rail />);
    });
    act(() => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await act(async () => {
      resolve(insight());
    });
    await tick();
    expect(command).toHaveBeenCalledTimes(3);
    expect(bar()).toBeNull();
    command.mockResolvedValue(insight());
    await act(async () => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(bar()).not.toBeNull();
    view.unmount();
    await tick();
    expect(command).toHaveBeenCalledTimes(4);
    expect(listeners.size).toBe(0);
  });

  it('clears on membership and owner changes, rejecting stale replies and inactive shares', async () => {
    const view = render(<Rail />);
    await act(async () => {});
    expect(bar()).not.toBeNull();
    for (const patch of [
      { status: 'paused' as const },
      { hostCapable: false },
    ]) {
      const calls = command.mock.calls.length;
      sharing.received = [{ ...share, ...patch }];
      act(() => {
        for (const listener of listeners) listener(sharing.received);
      });
      view.rerender(<Rail />);
      await tick();
      expect(bar()).toBeNull();
      expect(command).toHaveBeenCalledTimes(calls);
    }
    sharing.received = [share];
    await act(async () => {
      view.rerender(<Rail />);
    });
    expect(bar()).not.toBeNull();
    let resolve!: (value: ProviderShareInsights) => void;
    command.mockImplementation(
      () =>
        new Promise<ProviderShareInsights>((done) => {
          resolve = done;
        }),
    );
    await tick();
    act(() => {
      for (const listener of listeners) listener([{ ...share, memberId: 'replacement' }]);
    });
    expect(bar()).toBeNull();
    await act(async () => {
      resolve(insight());
    });
    expect(bar()).toBeNull();
    await tick();
    act(() => {
      for (const listener of listeners) listener([share]);
    });
    const resolvePreviousOwner = resolve;
    const calls = command.mock.calls.length;
    setDataOwnerGeneration('owner-b');
    sharing.received = [];
    view.rerender(<Rail />);
    await act(async () => {
      resolvePreviousOwner(insight());
    });
    await tick();
    expect(bar()).toBeNull();
    expect(command).toHaveBeenCalledTimes(calls);
  });
  it('keeps live permission/quota checks on a signaling-offline share and clears the result when that actual read fails', async () => {
    sharing.received = [{ ...share, hostOnline: false }];
    render(<Rail />);
    await act(async () => {});
    expect(command).toHaveBeenCalledTimes(1);
    expect(bar()).not.toBeNull();
    command.mockRejectedValueOnce(new Error('[DEVICE_LINK_NOT_CONNECTED] no data path'));
    await tick();
    expect(command).toHaveBeenCalledTimes(2);
    expect(bar()).toBeNull();
  });

  it('staggers and coalesces the first quota refresh after the share host comes back online', async () => {
    const random = vi.spyOn(Math, 'random').mockReturnValue(0.5);
    try {
      sharing.received = [{ ...share, hostOnline: false }];
      command.mockRejectedValueOnce(new Error('[DEVICE_LINK_NOT_CONNECTED] no data path'));
      const view = render(<><Rail /><Rail /></>);
      await act(async () => {});
      expect(command).toHaveBeenCalledTimes(1);

      sharing.received = [share];
      view.rerender(<><Rail /><Rail /></>);
      await act(async () => { await vi.advanceTimersByTimeAsync(6_249); });
      expect(command).toHaveBeenCalledTimes(1);
      expect(bar()).toBeNull();

      await act(async () => { await vi.advanceTimersByTimeAsync(1); });
      expect(command).toHaveBeenCalledTimes(2);
      expect(bar()).not.toBeNull();
    } finally {
      random.mockRestore();
    }
  });

  it('scopes shared Antigravity weekly and short windows to Gemini without cross-pool throttling', async () => {
    const now = Date.now();
    const agyShare: ProviderShareReceived = {
      ...share,
      providerId: 'acp-plugin:cindy-antigravity-acp:agy',
      providerLabel: 'Google Gemini',
    };
    sharing.received = [agyShare];
    const agyInsight = (windows: NonNullable<ProviderShareInsights['quota']>['accounts'][number]['windows']): ProviderShareInsights => ({
      ...insight(),
      quota: {
        group: false,
        partial: false,
        accounts: [{ state: 'ready', updatedAt: now, balance: null, windows }],
      },
    });
    command.mockResolvedValue(agyInsight([
      { kind: 'week', label: 'Claude and GPT models · weekly', remainingPercent: 10, resetsAt: now + 5 * 86_400_000, windowMinutes: 10_080, models: ['claude-opus-4-6-thinking'] },
      { kind: 'session', label: 'Claude and GPT models · 5h', remainingPercent: 0, resetsAt: now + 3_600_000, windowMinutes: 300, models: ['claude-opus-4-6-thinking'] },
      { kind: 'week', label: 'Gemini Models · weekly', remainingPercent: 88, resetsAt: now + 6 * 86_400_000, windowMinutes: 10_080, models: ['gemini-4-neon'] },
      { kind: 'session', label: 'Gemini Models · 5h', remainingPercent: 75, resetsAt: now + 2 * 3_600_000, windowMinutes: 300, models: ['gemini-4-neon'] },
    ]));
    render(<Rail />);
    await act(async () => {});
    expect(bar()?.getAttribute('data-weekly-remaining')).toBe('88');
    expect(bar()?.getAttribute('data-cycle-remaining')).toBeNull();

    command.mockResolvedValue(agyInsight([
      { kind: 'week', label: 'Claude and GPT models · weekly', remainingPercent: 90, resetsAt: now + 5 * 86_400_000, windowMinutes: 10_080, models: ['claude-opus-4-6-thinking'] },
      { kind: 'session', label: 'Claude and GPT models · 5h', remainingPercent: 100, resetsAt: now + 3_600_000, windowMinutes: 300, models: ['claude-opus-4-6-thinking'] },
      { kind: 'week', label: 'Gemini Models · weekly', remainingPercent: 88, resetsAt: now + 6 * 86_400_000, windowMinutes: 10_080, models: ['gemini-4-neon'] },
      { kind: 'session', label: 'Gemini Models · 5h', remainingPercent: 0, resetsAt: now + 2 * 3_600_000, windowMinutes: 300, models: ['gemini-4-neon'] },
    ]));
    await tick();
    expect(bar()?.getAttribute('data-weekly-remaining')).toBe('0');
    expect(bar()?.getAttribute('data-cycle-remaining')).toBe('88');

    command.mockResolvedValue(agyInsight([
      { kind: 'week', label: 'Claude and GPT models · weekly', remainingPercent: 15, resetsAt: now + 5 * 86_400_000, windowMinutes: 10_080, models: ['claude-opus-4-6-thinking'] },
      { kind: 'session', label: 'Claude and GPT models · 5h', remainingPercent: 0, resetsAt: now + 3_600_000, windowMinutes: 300, models: ['claude-opus-4-6-thinking'] },
    ]));
    await tick();
    expect(bar()).toBeNull();
  });
});

describe('synthetic source-route rail guard', () => {
  it('excludes sroute: entries from quota source classification and rail fallback reads', () => {
    reads.codex.mockReturnValue({ snapshot: null });
    reads.remoteCodex.mockReturnValue(null);
    const virtualCodex = provider('sroute:auto:openai', {
      source: 'user',
      auth: { method: 'oauth', native: 'codex' },
    });
    expect(providerWeeklyQuotaSource(virtualCodex)).toBeNull();
    expect(providerUsageReaderSource(virtualCodex)).toBeNull();

    render(
      <UnifiedModelRail
        items={[{ kind: 'provider', providerId: virtualCodex.id }]}
        active={{ kind: 'all' }}
        providers={[virtualCodex]}
        providerLabel={() => 'OpenAI'}
        onSelect={() => {}}
        providerUsage={{ deviceId: null }}
        routeUsageMember={() => null}
      />,
    );
    expect(reads.codex.mock.calls.some(([enabled, id]) => enabled && id === virtualCodex.id)).toBe(false);
    expect(reads.remoteCodex).not.toHaveBeenCalledWith(expect.anything(), virtualCodex.id, expect.anything());
  });
});
