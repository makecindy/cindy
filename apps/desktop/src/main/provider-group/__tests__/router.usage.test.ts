import type { ProviderShareReceived } from '@cindy/device-link';
import type { ProviderView } from '@cindy/model-providers';
import { describe, expect, it, vi } from 'vitest';
import type { ClaudeSubscriptionUsageSnapshot } from '../../../shared/claudeSubscriptionUsage';
import { normalizeProviderGroupConfig, type ProviderGroupMember } from '../../../shared/providerGroup';
import { ROUTE_STRATEGIES } from '../../../shared/routeStrategy';
import { createProviderGroupDirectory } from '../directory';
import { createProviderGroupRouter, type ProviderGroupRouterDeps } from '../router';
import { createProviderGroupUsageReader, providerGroupCodexUsageSnapshot, providerGroupShareQuotaFromInsights, providerGroupUsageSnapshot } from '../usage';

const NOW = 1_000_000;
const OPUS = 'claude-opus-5-5';
const SONNET = 'claude-sonnet-5';
const view = (id: string): ProviderView => ({
  id, name: id, agents: ['claude-code'], connected: true, auth: { method: 'oauth', native: 'claude' },
  models: { 'claude-code': [OPUS, SONNET].map((id) => ({ id, name: id, efforts: [], defaultEffort: null })) },
  routing: { 'claude-code': {} },
}) as unknown as ProviderView;
const snapshot = (fiveHour: number, sevenDay: number): ClaudeSubscriptionUsageSnapshot => ({
  updatedAt: NOW, fiveHour: { utilization: fiveHour, resetsAt: 3_000 }, sevenDay: { utilization: sevenDay, resetsAt: 80_000 },
});

describe('OpenAI subscription group routing', () => {
  const GPT = 'gpt-5.3-codex';
  const SPARK = 'gpt-5.3-codex-spark';
  const quota = (fiveHour: number, weekly: number, weeklyReset = NOW + 3 * 86_400_000) => ({
    updatedAt: NOW, primary: { usedPercent: fiveHour, windowMinutes: 300, resetsAt: (NOW + 2 * 3_600_000) / 1000 },
    secondary: { usedPercent: weekly, windowMinutes: 10_080, resetsAt: weeklyReset / 1000 },
  });
  function openaiHarness(extraDeps?: Partial<ProviderGroupRouterDeps>) {
    const config = normalizeProviderGroupConfig({ strategy: 'order', members: [
      { kind: 'local' }, { kind: 'device', agentDeviceId: 'mini', providerId: 'openai-second' },
    ] }, 'openai')!;
    const usage = new Map<string, unknown>();
    const provider = (id: string): ProviderView => ({
      id, name: 'OpenAI', agents: ['codex', 'pi'], connected: true, auth: { method: 'oauth', native: 'codex' },
      models: Object.fromEntries(['codex', 'pi'].map((agent) => [agent, [GPT, SPARK].map((id) => ({ id, name: id, efforts: [], defaultEffort: null }))])),
      routing: { codex: {}, pi: {} },
    }) as unknown as ProviderView;
    const readCodexUsage = vi.fn(async (member: ProviderGroupMember) => providerGroupCodexUsageSnapshot(usage.get(member.key)));
    const directory = createProviderGroupDirectory({
      listLocalProviders: async () => [provider('openai')], localDeviceName: () => 'local',
      listDevices: async () => [{ deviceId: 'mini', name: 'mini', online: true, remoteControlEnabled: true, controlEnabled: true,
        isSelf: false, platform: 'darwin', appVersion: null, lastSeenAt: null, busy: false }],
      readDeviceProviders: async () => [provider('openai-second')], listReceivedShares: () => [],
      isMobilePlatform: () => false, readCodexUsage, now: () => NOW,
    });
    const writeCooling = vi.fn();
    const router = createProviderGroupRouter({ directory, readGroup: () => config, listBindings: () => ({}),
      isTurnRunning: () => false, now: () => NOW, ...extraDeps,
      coolingStore: { read: () => ({}), write: writeCooling } });
    const pick = (model = GPT, agentKind: 'codex' | 'pi' = 'codex') => router.pick({ providerId: 'openai', agentKind, model });
    return { config, usage, router, pick, writeCooling, remote: config.members[1].key };
  }

  it.each(ROUTE_STRATEGIES)('excludes exhausted windows for the %s strategy', async (strategy) => {
    const h = openaiHarness();
    h.config.strategy = strategy;
    h.usage.set(h.remote, quota(40, 60));
    for (const [short, week] of [[100, 10], [10, 100]]) {
      h.usage.set('local', quota(short, week));
      expect(await h.pick()).toMatchObject({ member: { key: h.remote } });
      expect((await h.router.view('openai')).members[0]).toMatchObject({
        state: 'cooling', usageLimit: { resetAtMs: short === 100 ? NOW + 2 * 3_600_000 : NOW + 3 * 86_400_000 },
      });
    }
  });

  it('does not stale-skip a Codex member when staleQuotaAction is skip', async () => {
    const refreshMemberUsage = vi.fn(async () => {});
    const h = openaiHarness({ refreshMemberUsage });
    h.config.strategy = 'order';
    h.config.staleQuotaAction = 'skip';
    h.usage.set('local', { ...quota(10, 20), updatedAt: NOW - 11 * 60_000 });
    h.usage.set(h.remote, quota(10, 20));
    expect(await h.pick()).toMatchObject({ member: { key: 'local' } });
    expect(refreshMemberUsage).not.toHaveBeenCalled();
  });

  it('does not stale-skip an OpenAI share member when staleQuotaAction is skip', async () => {
    const refreshMemberUsage = vi.fn(async () => {});
    const config = normalizeProviderGroupConfig({ strategy: 'order', members: [
      { kind: 'local' },
      { kind: 'share', agentDeviceId: 'share:s1', providerId: 'openai' },
    ] }, 'openai')!;
    const shared = config.members[1].key;
    const provider = (id: string): ProviderView => ({
      id, name: 'OpenAI', agents: ['codex', 'pi'], connected: true, auth: { method: 'oauth', native: 'codex' },
      models: Object.fromEntries(['codex', 'pi'].map((agent) => [agent, [GPT, SPARK].map((id) => ({ id, name: id, efforts: [], defaultEffort: null }))])),
      routing: { codex: {}, pi: {} },
    }) as unknown as ProviderView;
    const staleInsights = { version: 1, capabilities: { quota: true, usage: false },
      status: { quota: 'ready', usage: 'disabled' },
      quota: { group: false, partial: false, accounts: [{ state: 'ready', updatedAt: NOW - 11 * 60_000, balance: null, windows: [
        { kind: 'session', label: null, remainingPercent: 90, resetsAt: NOW + 2 * 3_600_000, windowMinutes: 300 },
        { kind: 'week', label: null, remainingPercent: 80, resetsAt: NOW + 3 * 86_400_000, windowMinutes: 10_080 },
      ] }] }, usage: null };
    const directory = createProviderGroupDirectory({
      listLocalProviders: async () => [provider('openai')], localDeviceName: () => 'local',
      listDevices: async () => [], readDeviceProviders: async () => [provider('openai')],
      listReceivedShares: () => [{ shareId: 's1', memberId: 'm-s1', providerId: 'openai', providerLabel: 'OpenAI',
        hostDeviceId: 'host-s1', deviceName: 'David PC', owner: { displayName: 'David', avatarUrl: null, region: 'cn' },
        status: 'active', hostOnline: true, hostCapable: true } as ProviderShareReceived],
      isMobilePlatform: () => false, now: () => NOW,
      readCodexUsage: async () => providerGroupCodexUsageSnapshot(quota(10, 20)),
      readShareQuota: async () => providerGroupShareQuotaFromInsights(staleInsights, NOW, { providerKind: 'openai' }),
    });
    const router = createProviderGroupRouter({ directory, readGroup: () => config, listBindings: () => ({}),
      isTurnRunning: () => false, now: () => NOW, refreshMemberUsage,
      coolingStore: { read: () => ({}), write: vi.fn() } });
    config.staleQuotaAction = 'skip';
    config.members[0].paused = true;
    expect(await router.pick({ providerId: 'openai', agentKind: 'codex', model: GPT }))
      .toMatchObject({ member: { key: shared } });
    expect(refreshMemberUsage).not.toHaveBeenCalled();
  });

  it('prefers the most urgent weekly quota when picking by expiring quota', async () => {
    const h = openaiHarness();
    h.config.strategy = 'expiring';
    h.usage.set('local', quota(10, 20));
    h.usage.set(h.remote, quota(40, 70, NOW + 3 * 3_600_000));
    expect(await h.pick()).toMatchObject({ member: { key: h.remote } });
    h.usage.set('local', quota(80, 20));
    h.usage.set(h.remote, quota(20, 30));
    expect(await h.pick()).toMatchObject({ member: { key: 'local' } });
    expect(h.writeCooling).not.toHaveBeenCalled();
  });

  it('isolates model/harness quotas and keeps generic status independent of a dedicated model', async () => {
    const h = openaiHarness();
    h.usage.set('local', { appServerBuckets: {
      codex: quota(10, 20), spark: { ...quota(100, 10), limitName: SPARK },
    }, webSnapshot: quota(100, 20) });
    expect(await h.pick()).toMatchObject({ member: { key: 'local' } });
    expect(await h.pick(SPARK)).toMatchObject({ member: { key: h.remote } });
    expect(await h.pick(GPT, 'pi')).toMatchObject({ member: { key: h.remote } });
    expect((await h.router.view('openai')).members[0]).not.toHaveProperty('usageLimit');
    expect((await h.router.view('openai')).members[0].state).toBe('available');
    expect((await h.router.view('openai', SPARK)).members[0].state).toBe('cooling');
    expect((await h.router.view('openai', { model: GPT, agentKind: 'pi' })).members[0].state).toBe('cooling');
  });

  it('falls back to group order for unknown/stale quotas and reports unavailable only when both accounts are exhausted', async () => {
    const h = openaiHarness();
    h.usage.set('local', { ...quota(100, 100), updatedAt: NOW - 600_001 });
    expect(await h.pick()).toMatchObject({ member: { key: 'local' } });
    h.usage.set('local', quota(100, 20));
    h.usage.set(h.remote, quota(20, 100));
    expect(await h.pick()).toMatchObject({ kind: 'unavailable' });
    h.usage.set('local', { ...quota(100, 20), primary: { usedPercent: 100, resetsAt: NOW / 1000 } });
    expect(await h.pick()).toMatchObject({ member: { key: 'local' } });
  });

  it('routes full-window native pools to upstream but retains real model cooldowns', async () => {
    const h = openaiHarness();
    const pooled = { nativeAccountPool: true, appServerBuckets: { codex: quota(100, 100) } };
    h.usage.set('local', pooled);
    h.usage.set(h.remote, pooled);
    expect(await h.pick()).toMatchObject({ member: { key: 'local' } });
    expect((await h.router.view('openai')).members[0].state).toBe('available');
    h.router.markCooling('openai', 'local', NOW + 100_000, GPT);
    expect(await h.pick()).toMatchObject({ member: { key: h.remote } });
    expect(h.router.coolingUntil('openai', 'local', GPT)).toBe(NOW + 100_000);
  });

  it('puts a computer whose native plan window is spent after one with plan quota left, without excluding it', async () => {
    const h = openaiHarness();
    h.usage.set('local', { nativeAccountPool: true, appServerBuckets: { codex: quota(100, 100) } });
    h.usage.set(h.remote, { nativeAccountPool: true, appServerBuckets: { codex: quota(20, 20) } });
    expect(await h.pick()).toMatchObject({ member: { key: h.remote } });
    h.usage.set(h.remote, { nativeAccountPool: true, appServerBuckets: { codex: quota(100, 100) } });
    expect(await h.pick()).toMatchObject({ member: { key: 'local' } });
  });
});

function harness(readPoolModelAvailability?: ProviderGroupRouterDeps['readPoolModelAvailability'],
  extraDeps?: Partial<ProviderGroupRouterDeps>) {
  let now = NOW;
  const config = normalizeProviderGroupConfig({
    strategy: 'expiring', members: [{ kind: 'local' }, { kind: 'device', agentDeviceId: 'mini', providerId: 'anthropic' }],
  }, 'anthropic')!;
  const usage = new Map<string, ClaudeSubscriptionUsageSnapshot | null>();
  const readUsage = vi.fn(async (member: ProviderGroupMember) => usage.get(member.key) ?? null);
  const directory = createProviderGroupDirectory({
    listLocalProviders: async () => [view('anthropic')], localDeviceName: () => 'local',
    listDevices: async () => [{ deviceId: 'mini', name: 'mini', online: true, remoteControlEnabled: true, controlEnabled: true,
      isSelf: false, platform: 'darwin', appVersion: null, lastSeenAt: null, busy: false }],
    readDeviceProviders: async () => [view('anthropic')], listReceivedShares: () => [],
    isMobilePlatform: () => false, readClaudeUsage: readUsage, now: () => now,
  });
  const writeCooling = vi.fn();
  const router = createProviderGroupRouter({
    directory, readGroup: () => config, listBindings: () => ({}), isTurnRunning: () => false,
    readPoolModelAvailability, ...extraDeps,
    coolingStore: { read: () => ({}), write: writeCooling }, now: () => now,
  });
  const pick = (model = OPUS, reserveFor?: string) => router.pick({ providerId: 'anthropic', agentKind: 'claude-code', model, reserveFor });
  return { config, usage, router, pick, writeCooling, readUsage, advance: (ms: number) => { now += ms; } };
}

describe('provider-group quota routing', () => {
  it.each([
    [0, true, 'member'], [0, undefined, 'unavailable'], [1, true, 'unavailable'],
  ] as const)('uses the execution context for member %s with localTask=%s', async (index, localTask, kind) => {
    const h = harness(async (_member, _model, options) => options?.remote !== true);
    const member = h.config.members[index];
    const exclude = new Set([h.config.members[1 - index].key]);
    h.router.markCooling('anthropic', member.key, NOW + 100_000, OPUS);
    expect(await h.router.pick({ providerId: 'anthropic', agentKind: 'claude-code', model: OPUS, localTask, exclude }))
      .toMatchObject({ kind });
    expect(h.router.coolingUntil('anthropic', member.key, OPUS))
      .toBe(kind === 'member' ? null : NOW + 100_000);
  });

  it('probes the local pool with the own-computer grant only for same-account picks', async () => {
    const h = harness(async (_member, _model, options) => options?.ownComputer === true);
    const exclude = new Set([h.config.members[1].key]);
    h.router.markCooling('anthropic', 'local', NOW + 100_000, OPUS);
    expect(await h.router.pick({ providerId: 'anthropic', agentKind: 'claude-code', model: OPUS, exclude }))
      .toMatchObject({ kind: 'unavailable' });
    expect(await h.router.pick({ providerId: 'anthropic', agentKind: 'claude-code', model: OPUS, ownComputer: true, exclude }))
      .toMatchObject({ kind: 'member', member: { key: 'local' } });
  });

  it('previews a cooled member its pool can still serve without clearing the cooling, then dispatches to it', async () => {
    const h = harness(async () => true);
    h.config.members[1].paused = true;
    h.router.markCooling('anthropic', 'local', NOW + 100_000, OPUS);
    const writes = h.writeCooling.mock.calls.length;
    expect(await h.router.pick({ providerId: 'anthropic', agentKind: 'claude-code', model: OPUS, preview: true }))
      .toMatchObject({ kind: 'member', member: { key: 'local' } });
    expect(h.router.coolingUntil('anthropic', 'local', OPUS)).toBe(NOW + 100_000);
    expect(h.writeCooling.mock.calls.length).toBe(writes);
    expect(await h.pick(OPUS)).toMatchObject({ kind: 'member', member: { key: 'local' } });
    expect(h.router.coolingUntil('anthropic', 'local', OPUS)).toBeNull();
  });

  it('ignores a late pool confirmation in a preview once a newer cooling was recorded during the probe', async () => {
    let finish!: (available: boolean) => void;
    const h = harness(() => new Promise<boolean>((resolve) => { finish = resolve; }));
    h.config.members[1].paused = true;
    h.router.markCooling('anthropic', 'local', NOW + 100_000, OPUS);
    const preview = h.router.pick({ providerId: 'anthropic', agentKind: 'claude-code', model: OPUS, preview: true });
    for (let i = 0; i < 30; i++) await Promise.resolve();
    h.router.markCooling('anthropic', 'local', NOW + 300_000, OPUS);
    finish(true);
    expect(await preview).toMatchObject({ kind: 'unavailable' });
    expect(h.router.coolingUntil('anthropic', 'local', OPUS)).toBe(NOW + 300_000);
  });

  it('recovers only the confirmed model and retains newer failures while sharing an in-flight read', async () => {
    let finish!: (available: boolean) => void;
    const read = vi.fn(() => new Promise<boolean>((resolve) => { finish = resolve; }));
    const h = harness(read);
    h.config.members[1].paused = true;
    h.router.markCooling('anthropic', 'local', NOW + 100_000, OPUS);
    h.router.markCooling('anthropic', 'local', NOW + 200_000, SONNET);
    const first = h.pick(OPUS);
    const second = h.pick(OPUS);
    for (let i = 0; i < 30; i++) await Promise.resolve();
    expect(read).toHaveBeenCalledTimes(1);
    h.router.markCooling('anthropic', 'local', NOW + 300_000, OPUS);
    const afterFailure = h.pick(OPUS);
    for (let i = 0; i < 30; i++) await Promise.resolve();
    expect(read).toHaveBeenCalledTimes(1);
    finish(true);
    expect((await first).kind).toBe('unavailable');
    expect((await second).kind).toBe('unavailable');
    expect((await afterFailure).kind).toBe('unavailable');
    expect(h.router.coolingUntil('anthropic', 'local', OPUS)).toBe(NOW + 300_000);
    expect(h.writeCooling).toHaveBeenLastCalledWith({ anthropic: { local: {
      'claude:opus': NOW + 300_000, 'claude:sonnet': NOW + 200_000,
    } } });
    read.mockImplementation(async () => true);
    h.router.markCooling('anthropic', 'local', NOW + 120_000);
    expect((await h.pick(OPUS)).kind).toBe('unavailable');
    expect(h.router.coolingUntil('anthropic', 'local', SONNET)).toBe(NOW + 200_000);
    h.advance(120_001);
    expect(await h.pick(OPUS)).toMatchObject({ member: { key: 'local' } });
    expect(h.router.coolingUntil('anthropic', 'local', SONNET)).toBe(NOW + 200_000);
  });

  it('bounds a pool read and applies a late healthy result to subsequent picks', async () => {
    vi.useFakeTimers();
    try {
      let finish!: (available: boolean) => void;
      const read = vi.fn(() => new Promise<boolean>((resolve) => { finish = resolve; }));
      const h = harness(read);
      h.config.members[1].paused = true;
      h.router.markCooling('anthropic', 'local', NOW + 100_000, OPUS);
      const pick = h.pick(OPUS);
      await vi.advanceTimersByTimeAsync(1500);
      expect((await pick).kind).toBe('unavailable');
      finish(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(h.router.coolingUntil('anthropic', 'local', OPUS)).toBeNull();
      expect(await h.pick(OPUS)).toMatchObject({ member: { key: 'local' } });
      expect(read).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('reports model quota exhaustion and the earliest usable reset without counting paused members', async () => {
    const h = harness();
    h.config.members[1].paused = true;
    h.usage.set('local', { ...snapshot(4, 66), scoped: [{ modelDisplayName: 'Opus', utilization: 100, resetsAt: 80_000 }] });
    expect(await h.pick()).toMatchObject({ kind: 'unavailable', usageLimit: { resetAtMs: 80_000_000 } });
    expect(await h.pick(SONNET)).toMatchObject({ kind: 'member' });
    h.config.members[1].paused = false;
    h.usage.set(h.config.members[1].key, snapshot(100, 20));
    h.advance(15_001);
    expect(await h.pick()).toMatchObject({ kind: 'unavailable', usageLimit: { resetAtMs: 3_000_000 } });
  });

  it('keeps unknown resets unknown and does not call a paused or unsupported pool quota-limited', async () => {
    const h = harness();
    h.config.members[1].paused = true;
    h.usage.set('local', { ...snapshot(4, 66), scoped: [{ modelDisplayName: 'Opus', utilization: 100, resetsAt: null }] });
    expect(await h.pick()).toMatchObject({ kind: 'unavailable', usageLimit: { resetAtMs: null } });
    expect(await h.pick('missing-model')).not.toHaveProperty('usageLimit');
    h.config.members[0].paused = true;
    expect(await h.pick()).not.toHaveProperty('usageLimit');
  });

  it.each([undefined, OPUS])('waits for both quota reset and the existing cooldown (%s)', async (scope) => {
    const h = harness();
    const remote = h.config.members[1].key;
    h.usage.set('local', { ...snapshot(100, 20), fiveHour: { utilization: 100, resetsAt: (NOW + 300_000) / 1000 } });
    h.usage.set(remote, { ...snapshot(100, 20), fiveHour: { utilization: 100, resetsAt: (NOW + 600_000) / 1000 } });
    h.router.markCooling('anthropic', 'local', NOW + 1_800_000, scope);
    expect((await h.router.view('anthropic', OPUS)).members[0])
      .toMatchObject({ coolingUntil: NOW + 1_800_000, usageLimit: { resetAtMs: NOW + 300_000 } });
    expect(await h.pick()).toMatchObject({ kind: 'unavailable', usageLimit: { resetAtMs: NOW + 600_000 } });
    h.config.members[1].paused = true;
    expect(await h.pick()).toMatchObject({ kind: 'unavailable', usageLimit: { resetAtMs: NOW + 1_800_000 } });
    h.usage.set('local', { ...snapshot(100, 20), fiveHour: { utilization: 100, resetsAt: null } });
    expect(await h.pick()).toMatchObject({ kind: 'unavailable', usageLimit: { resetAtMs: null } });
  });

  it('reports model cooling with the earliest cooldown end without claiming quota exhaustion', async () => {
    const h = harness();
    const remote = h.config.members[1].key;
    h.router.markCooling('anthropic', 'local', NOW + 1_800_000, OPUS);
    h.router.markCooling('anthropic', remote, NOW + 600_000, OPUS);
    const earliest = await h.pick(OPUS);
    expect(earliest).toMatchObject({ kind: 'unavailable', cooling: { model: OPUS, resetAtMs: NOW + 600_000 } });
    expect(earliest).not.toHaveProperty('usageLimit');

    h.config.members[1].paused = true;
    const localOnly = await h.pick(OPUS);
    expect(localOnly).toMatchObject({ kind: 'unavailable', cooling: { model: OPUS, resetAtMs: NOW + 1_800_000 } });
    expect(localOnly).not.toHaveProperty('usageLimit');

    expect(await h.pick('missing-model')).not.toHaveProperty('cooling');
    h.config.members[0].paused = true;
    expect(await h.pick(OPUS)).not.toHaveProperty('cooling');
  });

  it('isolates error cooldowns by model while total quota and account failures still block all models', async () => {
    const h = harness();
    h.config.strategy = 'order';
    const remote = h.config.members[1].key;
    h.router.markCooling('anthropic', 'local', NOW + 86_400_000, OPUS);
    expect(await h.pick(OPUS)).toMatchObject({ member: { key: remote } });
    expect(await h.pick(SONNET)).toMatchObject({ member: { key: 'local' } });
    expect((await h.router.view('anthropic')).members[0].state).toBe('available');
    expect((await h.router.view('anthropic', OPUS)).members[0].state).toBe('cooling');
    expect((await h.router.view('anthropic', OPUS)).members[0]).not.toHaveProperty('usageLimit');
    h.usage.set('local', snapshot(0, 100));
    expect(await h.pick(SONNET)).toMatchObject({ member: { key: remote } });
    expect((await h.router.view('anthropic')).members[0].state).toBe('cooling');
    h.usage.set('local', snapshot(0, 20));
    h.router.markCooling('anthropic', 'local', NOW + 60_000);
    expect(await h.pick(SONNET)).toMatchObject({ member: { key: remote } });
    h.advance(60_001);
    expect(await h.pick(SONNET)).toMatchObject({ member: { key: 'local' } });
    expect(await h.pick(OPUS)).toMatchObject({ member: { key: remote } });
  });
  it.each(ROUTE_STRATEGIES)('gives own tasks the same %s choice as incoming tasks, apart from the external pause', async (strategy) => {
    const remote = harness().config.members[1].key;
    const choose = async (localTask: boolean, paused: boolean, localUsage: [number, number]) => {
      const h = harness();
      h.config.strategy = strategy;
      h.config.members[0].paused = paused;
      h.usage.set('local', snapshot(...localUsage));
      h.usage.set(remote, snapshot(12, 22));
      const pick = await h.router.pick({
        providerId: 'anthropic', agentKind: 'claude-code', model: OPUS, ...(localTask ? { localTask: true as const } : {}),
      });
      return pick.kind === 'member' ? pick.member.key : pick.kind;
    };
    const byQuota = strategy === 'expiring' || strategy === 'headroom';
    expect(await choose(true, false, [85, 90])).toBe(byQuota ? remote : 'local');
    expect(await choose(false, false, [85, 90])).toBe(byQuota ? remote : 'local');
    expect(await choose(true, false, [10, 20])).toBe('local');
    expect(await choose(false, false, [10, 20])).toBe('local');
    expect(await choose(true, true, [10, 20])).toBe('local');
    expect(await choose(false, true, [10, 20])).toBe(remote);
  });

  it('applies this computer’s concurrency limit to own tasks', async () => {
    const h = harness();
    h.config.strategy = 'order';
    h.config.members[0].limit = 1;
    const input = { providerId: 'anthropic', agentKind: 'claude-code' as const, model: OPUS, localTask: true as const };
    expect(await h.router.pick({ ...input, reserveFor: 's1' })).toMatchObject({ kind: 'member', member: { key: 'local' } });
    expect(await h.router.pick({ ...input, reserveFor: 's2' }))
      .toMatchObject({ kind: 'member', member: { key: h.config.members[1].key } });
  });

  it.each([false, true])('uses the quota that most needs using before it resets (own task=%s)', async (own) => {
    const h = harness();
    const remote = h.config.members[1].key;
    const HOUR = 3_600_000;
    const week = (utilization: number, inMs: number) => ({
      updatedAt: NOW, fiveHour: { utilization: 10, resetsAt: (NOW + HOUR) / 1000 }, sevenDay: { utilization, resetsAt: (NOW + inMs) / 1000 },
    });
    const pick = async () => {
      const result = await h.router.pick({
        providerId: 'anthropic', agentKind: 'claude-code', model: OPUS, ...(own ? { localTask: true as const } : {}),
      });
      return result.kind === 'member' ? result.member.key : result.kind;
    };
    h.usage.set('local', week(30, 84 * HOUR));
    h.usage.set(remote, week(50, 24 * HOUR));
    expect(await pick()).toBe(remote);
    h.usage.set('local', week(40, 84 * HOUR));
    h.usage.set(remote, week(97, 3 * HOUR));
    expect(await pick()).toBe(remote);
    h.usage.set(remote, week(0, 168 * HOUR));
    expect(await pick()).toBe('local');
  });

  it.each([[3 * 3_600_000, 'remote'], [30 * 60_000, 'local']] as const)(
    'avoids a nearly full 5-hour window unless it resets soon (resets in %i ms → %s)', async (fiveHourResetInMs, expected) => {
      const h = harness();
      const remote = h.config.members[1].key;
      const DAY = 86_400_000;
      h.usage.set('local', { updatedAt: NOW, fiveHour: { utilization: 90, resetsAt: (NOW + fiveHourResetInMs) / 1000 },
        sevenDay: { utilization: 50, resetsAt: (NOW + DAY) / 1000 } });
      h.usage.set(remote, { updatedAt: NOW, fiveHour: { utilization: 10, resetsAt: (NOW + 3_600_000) / 1000 },
        sevenDay: { utilization: 20, resetsAt: (NOW + 3.5 * DAY) / 1000 } });
      const result = await h.pick();
      expect(result.kind === 'member' ? result.member.key : result.kind).toBe(expected === 'remote' ? remote : 'local');
    },
  );

  it('shows each account the weekly window it is ranked by, and nothing when unknown', async () => {
    const h = harness();
    const remote = h.config.members[1].key;
    const sevenDay = { utilization: 30, resetsAt: 80_000 };
    h.usage.set('local', { updatedAt: NOW, fiveHour: { utilization: 90, resetsAt: 3_000 }, sevenDay,
      scoped: [{ modelDisplayName: 'Opus', utilization: 95, resetsAt: 80_000 }] });
    const weekly = (usedPercent: number) => ({ usedPercent, resetAtMs: 80_000_000, windowMs: 7 * 86_400_000 });
    expect((await h.router.view('anthropic')).members.map((m) => m.quota)).toEqual([weekly(30), undefined]);
    expect((await h.router.view('anthropic', OPUS)).members[0].quota).toEqual(weekly(95));
    h.usage.set(remote, snapshot(10, 20));
    expect((await h.router.view('anthropic')).members[1].quota).toEqual(weekly(20));
  });

  it('skips a stale Claude snapshot member when staleQuotaAction is skip and restores it once fresh', async () => {
    const h = harness();
    const remote = h.config.members[1].key;
    h.config.strategy = 'order';
    h.config.staleQuotaAction = 'skip';
    h.usage.set('local', snapshot(10, 10));
    h.usage.set(remote, snapshot(10, 10));
    expect(await h.pick()).toMatchObject({ member: { key: 'local' } });

    h.advance(11 * 60_000);
    h.usage.set(remote, { ...snapshot(10, 10), updatedAt: NOW + 11 * 60_000 });
    expect(await h.pick()).toMatchObject({ member: { key: remote } });

    h.usage.set('local', { ...snapshot(10, 10), updatedAt: NOW + 11 * 60_000 });
    expect(await h.pick()).toMatchObject({ member: { key: 'local' } });
  });

  it('still allows a stale Claude snapshot when staleQuotaAction is unset or allow', async () => {
    const h = harness();
    const remote = h.config.members[1].key;
    h.config.strategy = 'order';
    h.usage.set('local', snapshot(10, 10));
    h.usage.set(remote, snapshot(10, 10));
    h.advance(11 * 60_000);
    h.usage.set(remote, { ...snapshot(10, 10), updatedAt: NOW + 11 * 60_000 });
    expect(await h.pick()).toMatchObject({ member: { key: 'local' } });
    h.config.staleQuotaAction = 'allow';
    expect(await h.pick()).toMatchObject({ member: { key: 'local' } });
  });

  it('treats a snapshot exactly 10 minutes old as fresh when staleQuotaAction is skip', async () => {
    const h = harness();
    const remote = h.config.members[1].key;
    h.config.strategy = 'order';
    h.config.staleQuotaAction = 'skip';
    h.usage.set('local', snapshot(10, 10));
    h.usage.set(remote, { ...snapshot(10, 10), updatedAt: NOW + 600_000 });
    h.advance(600_000);
    expect(await h.pick()).toMatchObject({ member: { key: 'local' } });
    h.advance(1);
    expect(await h.pick()).toMatchObject({ member: { key: remote } });
  });

  it('skips a Claude member with no snapshot at all when staleQuotaAction is skip', async () => {
    const h = harness();
    const remote = h.config.members[1].key;
    h.config.strategy = 'order';
    h.config.staleQuotaAction = 'skip';
    h.usage.set(remote, snapshot(10, 10));
    expect(await h.pick()).toMatchObject({ member: { key: remote } });
    h.usage.delete(remote);
    expect(await h.pick()).toMatchObject({ kind: 'unavailable' });
  });

  it('triggers one deduplicated background refresh for a stale member and picks it again once fresh', async () => {
    let finishRefresh!: () => void;
    const refreshMemberUsage = vi.fn((_member: ProviderGroupMember) => new Promise<void>((resolve) => { finishRefresh = resolve; }));
    const h = harness(undefined, { refreshMemberUsage });
    const remote = h.config.members[1].key;
    h.config.strategy = 'order';
    h.config.staleQuotaAction = 'skip';
    h.usage.set('local', snapshot(10, 10));
    h.usage.set(remote, snapshot(10, 10));
    h.advance(11 * 60_000);
    h.usage.set(remote, { ...snapshot(10, 10), updatedAt: NOW + 11 * 60_000 });
    expect(await h.pick()).toMatchObject({ member: { key: remote } });
    expect(refreshMemberUsage).toHaveBeenCalledTimes(1);
    expect(refreshMemberUsage.mock.calls[0][0]).toMatchObject({ key: 'local' });
    expect(await h.pick()).toMatchObject({ member: { key: remote } });
    expect(refreshMemberUsage).toHaveBeenCalledTimes(1);
    h.usage.set('local', { ...snapshot(10, 10), updatedAt: NOW + 11 * 60_000 });
    finishRefresh();
    for (let i = 0; i < 5; i++) await Promise.resolve();
    expect(await h.pick()).toMatchObject({ member: { key: 'local' } });
  });

  it('does not refresh or skip when staleQuotaAction is unset', async () => {
    const refreshMemberUsage = vi.fn(async () => {});
    const h = harness(undefined, { refreshMemberUsage });
    h.config.strategy = 'order';
    h.usage.set('local', snapshot(10, 10));
    h.usage.set(h.config.members[1].key, snapshot(10, 10));
    h.advance(11 * 60_000);
    expect(await h.pick()).toMatchObject({ member: { key: 'local' } });
    expect(refreshMemberUsage).not.toHaveBeenCalled();
  });

  it('does not stale-skip or refresh a member that has pool scheduling', async () => {
    const refreshMemberUsage = vi.fn(async () => {});
    const summary = { version: 1 as const, accounts: 1, running: 0, totalRunning: 0, full: false, urgency: null, fiveHourTight: false };
    const h = harness(undefined, {
      refreshMemberUsage,
      readPoolScheduling: async (m) => m.kind === 'local' ? summary : null,
    });
    const remote = h.config.members[1].key;
    h.config.strategy = 'order';
    h.config.staleQuotaAction = 'skip';
    h.usage.set('local', snapshot(10, 10));
    h.usage.set(remote, snapshot(10, 10));
    h.advance(11 * 60_000);
    h.usage.set(remote, { ...snapshot(10, 10), updatedAt: NOW + 11 * 60_000 });
    expect(await h.pick()).toMatchObject({ member: { key: 'local' } });
    expect(refreshMemberUsage).not.toHaveBeenCalled();
  });

  it('recovers a skipped idle member through the real reader forced refresh without it being selected first', async () => {
    let now = NOW;
    let sourceUpdatedAt = NOW;
    const readLocal = vi.fn(async (_providerId: string, options?: { fresh?: boolean }) => {
      if (options?.fresh) sourceUpdatedAt = now;
      return { updatedAt: sourceUpdatedAt, fiveHour: { utilization: 10, resetsAt: 3_000 }, sevenDay: { utilization: 10, resetsAt: 80_000 } };
    });
    const reader = createProviderGroupUsageReader({
      readLocal, readRemote: async () => null, parseSnapshot: providerGroupUsageSnapshot, cacheLocal: true,
      now: () => now, isCurrent: () => true,
    });
    const config = normalizeProviderGroupConfig({
      strategy: 'order', staleQuotaAction: 'skip',
      members: [{ kind: 'local' }, { kind: 'device', agentDeviceId: 'mini', providerId: 'anthropic' }],
    }, 'anthropic')!;
    const remote = config.members[1].key;
    const directory = createProviderGroupDirectory({
      listLocalProviders: async () => [view('anthropic')], localDeviceName: () => 'local',
      listDevices: async () => [{ deviceId: 'mini', name: 'mini', online: true, remoteControlEnabled: true, controlEnabled: true,
        isSelf: false, platform: 'darwin', appVersion: null, lastSeenAt: null, busy: false }],
      readDeviceProviders: async () => [view('anthropic')], listReceivedShares: () => [],
      isMobilePlatform: () => false, now: () => now,
      readClaudeUsage: async (m) => m.kind === 'local' ? reader.read(m) : { ...snapshot(10, 10), updatedAt: now },
    });
    const router = createProviderGroupRouter({
      directory, readGroup: () => config, listBindings: () => ({}), isTurnRunning: () => false,
      refreshMemberUsage: (m) => reader.refresh(m),
      coolingStore: { read: () => ({}), write: vi.fn() }, now: () => now,
    });
    const pick = () => router.pick({ providerId: 'anthropic', agentKind: 'claude-code', model: OPUS });
    now += 11 * 60_000;
    expect(await pick()).toMatchObject({ member: { key: remote } });
    await vi.waitFor(() => expect(sourceUpdatedAt).toBe(now));
    expect(readLocal).toHaveBeenCalledWith('anthropic', { fresh: true });
    expect(await pick()).toMatchObject({ member: { key: 'local' } });
  });

  it('does not stale-skip a native Claude member that has no snapshot reader', async () => {
    const refreshMemberUsage = vi.fn(async () => {});
    const config = normalizeProviderGroupConfig({
      strategy: 'order', staleQuotaAction: 'skip',
      members: [{ kind: 'local' }, { kind: 'device', agentDeviceId: 'mini', providerId: 'anthropic-sub-x' }],
    }, 'anthropic-sub-x')!;
    const directory = createProviderGroupDirectory({
      listLocalProviders: async () => [view('anthropic-sub-x')], localDeviceName: () => 'local',
      listDevices: async () => [{ deviceId: 'mini', name: 'mini', online: true, remoteControlEnabled: true, controlEnabled: true,
        isSelf: false, platform: 'darwin', appVersion: null, lastSeenAt: null, busy: false }],
      readDeviceProviders: async () => [view('anthropic-sub-x')], listReceivedShares: () => [],
      isMobilePlatform: () => false, now: () => NOW,
      readClaudeUsage: async (m) => m.kind === 'local' ? null : snapshot(10, 10),
    });
    const router = createProviderGroupRouter({
      directory, readGroup: () => config, listBindings: () => ({}), isTurnRunning: () => false, refreshMemberUsage,
      coolingStore: { read: () => ({}), write: vi.fn() }, now: () => NOW,
    });
    expect(await router.pick({ providerId: 'anthropic-sub-x', agentKind: 'claude-code', model: OPUS }))
      .toMatchObject({ member: { key: 'local' } });
    expect(refreshMemberUsage).not.toHaveBeenCalled();
  });

  it('marks stale-skipped members in the view only when staleQuotaAction is skip', async () => {
    const h = harness();
    const remote = h.config.members[1].key;
    h.usage.set('local', snapshot(10, 10));
    h.usage.set(remote, snapshot(10, 10));
    h.advance(11 * 60_000);
    expect((await h.router.view('anthropic', OPUS)).members[0]).not.toHaveProperty('quotaSnapshotStale');
    h.config.staleQuotaAction = 'skip';
    const members = (await h.router.view('anthropic', OPUS)).members;
    expect(members[0]).toMatchObject({ quotaSnapshotStale: true });
    h.usage.set(remote, { ...snapshot(10, 10), updatedAt: NOW + 11 * 60_000 });
    expect((await h.router.view('anthropic', OPUS)).members[1]).not.toHaveProperty('quotaSnapshotStale');
  });

  it('does not mark a pool-scheduled member as quotaSnapshotStale in the view', async () => {
    const summary = { version: 1 as const, accounts: 2, running: 0, totalRunning: 0, full: false, urgency: null, fiveHourTight: false };
    const readPoolScheduling = vi.fn(async (m: ProviderGroupMember) => m.kind === 'local' ? summary : null);
    const h = harness(undefined, { readPoolScheduling });
    const remote = h.config.members[1].key;
    h.usage.set('local', snapshot(10, 10));
    h.usage.set(remote, snapshot(10, 10));
    h.config.staleQuotaAction = 'skip';
    h.advance(11 * 60_000);
    const members = (await h.router.view('anthropic', OPUS)).members;
    expect(readPoolScheduling).toHaveBeenCalled();
    expect(members[0]).not.toHaveProperty('quotaSnapshotStale');
    expect(members[1]).toMatchObject({ quotaSnapshotStale: true });
  });

  it.each(ROUTE_STRATEGIES)('applies quota prefiltering to own tasks with the %s strategy', async (strategy) => {
    const context = harness();
    context.config.strategy = strategy;
    context.config.members[0].paused = true;
    const remote = context.config.members[1].key;
    context.usage.set(remote, snapshot(40, 60));
    const input = { providerId: 'anthropic', agentKind: 'claude-code' as const, model: OPUS, localTask: true as const };
    context.usage.set('local', snapshot(100, 5));
    expect(await context.router.pick(input)).toMatchObject({ kind: 'member', member: { key: remote } });
    context.usage.set('local', snapshot(5, 100));
    expect(await context.router.pick(input)).toMatchObject({ kind: 'member', member: { key: remote } });
    context.usage.set('local', { ...snapshot(10, 20), scoped: [{ modelDisplayName: 'Opus', utilization: 100, resetsAt: 80_000 }] });
    expect(await context.router.pick(input)).toMatchObject({ kind: 'member', member: { key: remote } });
    expect(await context.router.pick({ ...input, model: SONNET }))
      .toMatchObject({ kind: 'member', member: { key: strategy === 'drain' ? remote : 'local' } });
  });

  it.each(ROUTE_STRATEGIES)('excludes an exhausted account for the %s strategy', async (strategy) => {
    const h = harness();
    h.config.strategy = strategy;
    const remote = h.config.members[1].key;
    h.usage.set('local', snapshot(100, 5));
    h.usage.set(remote, snapshot(40, 60));
    expect(await h.pick()).toMatchObject({ kind: 'member', member: { key: remote } });
    expect((await h.router.view('anthropic')).members[0]).toMatchObject({
      state: 'cooling', coolingUntil: 3_000_000, usageLimit: { resetAtMs: 3_000_000 },
    });
    expect(h.writeCooling).not.toHaveBeenCalled();
    h.usage.set('local', snapshot(5, 100));
    expect(await h.pick()).toMatchObject({ kind: 'member', member: { key: remote } });
    h.usage.set(remote, snapshot(100, 5));
    expect(await h.pick()).toMatchObject({ kind: 'unavailable' });
  });

  it('balances eligible accounts by usage, reserving simultaneous assignments immediately', async () => {
    const h = harness();
    const remote = h.config.members[1].key;
    h.usage.set('local', snapshot(20, 85));
    h.usage.set(remote, snapshot(55, 40));
    expect(await h.pick()).toMatchObject({ kind: 'member', member: { key: remote } });
    h.usage.set('local', snapshot(20, 40));
    h.usage.set(remote, snapshot(25, 43));
    const assignments = await Promise.all([h.pick(OPUS, 's1'), h.pick(OPUS, 's2')]);
    expect(assignments.map((p) => p.kind === 'member' ? p.member.key : p.kind)).toEqual(['local', remote]);
  });

  it('keeps model-specific limits out of the group-wide availability state', async () => {
    const h = harness();
    const remote = h.config.members[1].key;
    h.usage.set('local', { ...snapshot(10, 20), scoped: [{ modelDisplayName: 'Opus', utilization: 100, resetsAt: 80_000 }] });
    h.usage.set(remote, snapshot(40, 60));
    expect(await h.pick(OPUS)).toMatchObject({ kind: 'member', member: { key: remote } });
    expect(await h.pick(SONNET)).toMatchObject({ kind: 'member', member: { key: 'local' } });
    expect((await h.router.view('anthropic')).members[0].state).toBe('available');
    expect((await h.router.view('anthropic', OPUS)).members[0].state).toBe('cooling');
    expect((await h.router.view('anthropic', SONNET)).members[0].state).toBe('available');
    expect(h.router.coolingUntil('anthropic', 'local')).toBeNull();
  });

  it('does not promise an earlier recovery time when an exhausted window has no reset', async () => {
    const h = harness();
    h.usage.set('local', { ...snapshot(100, 20), fiveHour: { utilization: 100, resetsAt: null } });
    h.router.markCooling('anthropic', 'local', NOW + 60_000);
    const status = (await h.router.view('anthropic')).members[0];
    expect(status.state).toBe('cooling');
    expect(status.coolingUntil).toBeUndefined();
    expect(status.usageLimit).toEqual({ resetAtMs: null });
  });

  it('falls back for missing/failed data and releases old quota blocks after reset', async () => {
    const h = harness();
    h.usage.set('local', snapshot(100, 10));
    const remote = h.config.members[1].key;
    expect(await h.pick()).toMatchObject({ kind: 'member', member: { key: remote } });
    h.advance(2_000_000);
    expect(await h.pick()).toMatchObject({ kind: 'member', member: { key: 'local' } });
    h.readUsage.mockRejectedValue(new Error('unreachable'));
    expect(await h.pick()).toMatchObject({ kind: 'member', member: { key: remote } });
  });
});

describe('received share computers in a provider group', () => {
  const HOUR = 3_600_000;
  const WEEK = 7 * 24 * HOUR;
  const insights = (weekRemaining: number, weekResetAt: number) => ({
    version: 1,
    capabilities: { quota: true, usage: false },
    status: { quota: 'ready', usage: 'disabled' },
    quota: { group: false, partial: false, accounts: [{ state: 'ready', updatedAt: NOW, balance: null, windows: [
      { kind: 'session', label: null, remainingPercent: 90, resetsAt: NOW + 2 * HOUR, windowMinutes: 300 },
      { kind: 'week', label: null, remainingPercent: weekRemaining, resetsAt: weekResetAt, windowMinutes: 10_080 },
    ] }] },
    usage: null,
  });
  function shareHarness(strategy: 'expiring' | 'order') {
    const config = normalizeProviderGroupConfig({ strategy, members: [
      { kind: 'local' },
      { kind: 'device', agentDeviceId: 'mini', providerId: 'anthropic' },
      { kind: 'share', agentDeviceId: 'share:s1', providerId: 'anthropic' },
    ] }, 'anthropic')!;
    const [local, mini, shared] = config.members.map((member) => member.key);
    const usage = new Map<string, ClaudeSubscriptionUsageSnapshot>([[local, snapshot(10, 50)], [mini, snapshot(10, 50)]]);
    let shareInsights: unknown = null;
    const readShareQuota = vi.fn(async () => providerGroupShareQuotaFromInsights(shareInsights, NOW));
    const directory = createProviderGroupDirectory({
      listLocalProviders: async () => [view('anthropic')], localDeviceName: () => 'local',
      listDevices: async () => [{ deviceId: 'mini', name: 'mini', online: true, remoteControlEnabled: true, controlEnabled: true,
        isSelf: false, platform: 'darwin', appVersion: null, lastSeenAt: null, busy: false }],
      readDeviceProviders: async () => [view('anthropic')],
      listReceivedShares: () => [{ shareId: 's1', memberId: 'm-s1', providerId: 'anthropic', providerLabel: 'Anthropic',
        hostDeviceId: 'host-s1', deviceName: 'David PC', owner: { displayName: 'David', avatarUrl: null, region: 'cn' },
        status: 'active', hostOnline: true, hostCapable: true } as ProviderShareReceived],
      isMobilePlatform: () => false, now: () => NOW,
      readClaudeUsage: async (member) => usage.get(member.key) ?? null,
      readShareQuota,
    });
    const bindings = Object.fromEntries([...Array(3)].map((_, i) => [`dp${i}`, { providerId: 'anthropic', memberKey: local }])
      .concat([...Array(2)].map((_, i) => [`dhl${i}`, { providerId: 'anthropic', memberKey: mini }])));
    const router = createProviderGroupRouter({ directory, readGroup: () => config,
      listBindings: () => bindings as unknown as ReturnType<ProviderGroupRouterDeps['listBindings']>,
      isTurnRunning: () => true, now: () => NOW,
      coolingStore: { read: () => ({}), write: vi.fn() } });
    const pick = () => router.pick({ providerId: 'anthropic', agentKind: 'claude-code', model: OPUS });
    return { router, pick, local, shared, readShareQuota, setShare: (raw: unknown) => { shareInsights = raw; } };
  }

  it('assigns an idle share computer whose quota is not shared even when the group’s own computers report quota', async () => {
    const h = shareHarness('expiring');
    expect(await h.pick()).toMatchObject({ kind: 'member', member: { key: h.shared } });
    expect(h.readShareQuota).toHaveBeenCalled();
  });

  it('ranks a share computer by the quota its sharer opened, blocks exhausted Claude shares, and never exposes quota', async () => {
    const h = shareHarness('expiring');
    h.setShare(insights(50, NOW + HOUR));
    expect(await h.pick()).toMatchObject({ member: { key: h.shared } });
    h.setShare(insights(5, NOW + WEEK - HOUR));
    expect(await h.pick()).not.toMatchObject({ member: { key: h.shared } });
    h.setShare(insights(0, NOW + 2 * HOUR));
    const shareRow = (await h.router.view('anthropic', OPUS)).members.find((member) => member.key === h.shared);
    expect(shareRow).toMatchObject({ state: 'cooling' });
    expect(shareRow).not.toHaveProperty('quota');
    h.setShare(insights(50, NOW + HOUR));
    const resolved = (await h.pick() as { resolved: Parameters<typeof h.router.rebalanceCandidates>[1] }).resolved;
    expect(h.router.rebalanceCandidates({ providerId: 'anthropic', agentKind: 'claude-code', model: OPUS, exclude: new Set() }, resolved)
      .map((candidate) => candidate.key)).not.toContain(h.shared);
  });
});
