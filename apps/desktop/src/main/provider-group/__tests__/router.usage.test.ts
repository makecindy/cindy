import type { ProviderShareReceived } from '@cindy/device-link';
import type { ProviderView } from '@cindy/model-providers';
import { describe, expect, it, vi } from 'vitest';
import type { ClaudeSubscriptionUsageSnapshot } from '../../../shared/claudeSubscriptionUsage';
import { normalizeProviderGroupConfig, type ProviderGroupMember } from '../../../shared/providerGroup';
import { ROUTE_STRATEGIES } from '../../../shared/routeStrategy';
import { createProviderGroupDirectory } from '../directory';
import { createProviderGroupRouter, PROVIDER_GROUP_DEFAULT_COOLDOWN_MS, type ProviderGroupPersistedCooling, type ProviderGroupRouterDeps } from '../router';
import { createProviderGroupUsageReader, providerGroupCodexUsageSnapshot, providerGroupShareQuotaFromInsights, providerGroupShareQuotaSnapshot } from '../usage';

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
  function openaiHarness() {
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
      isTurnRunning: () => false, now: () => NOW,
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

function harness(readPoolModelAvailability?: ProviderGroupRouterDeps['readPoolModelAvailability']) {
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
    readPoolModelAvailability,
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
    } } }, undefined);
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
  function shareHarness(strategy: 'expiring' | 'order', readShare = async () => [view('anthropic')], options: { restored?: boolean; cached?: boolean } = {}) {
    let now = NOW;
    const config = normalizeProviderGroupConfig({ strategy, members: [
      { kind: 'local' },
      { kind: 'device', agentDeviceId: 'mini', providerId: 'anthropic' },
      { kind: 'share', agentDeviceId: 'share:s1', providerId: 'anthropic' },
    ] }, 'anthropic')!;
    const [local, mini, shared] = config.members.map((member) => member.key);
    const usage = new Map<string, ClaudeSubscriptionUsageSnapshot>([[local, snapshot(10, 50)], [mini, snapshot(10, 50)]]);
    let shareInsights: unknown = null;
    const readShareQuota = vi.fn(async () => providerGroupShareQuotaSnapshot(
      providerGroupShareQuotaFromInsights(shareInsights, now, { providerKind: 'claude' }), now));
    const reader = createProviderGroupUsageReader({ readShares: true, readLocal: async () => null, readRemote: readShareQuota,
      parseSnapshot: providerGroupShareQuotaSnapshot, now: () => now, isCurrent: () => true });
    const invalidateUsage = vi.fn(reader.invalidate);
    const directory = createProviderGroupDirectory({
      listLocalProviders: async () => [view('anthropic')], localDeviceName: () => 'local',
      listDevices: async () => [{ deviceId: 'mini', name: 'mini', online: true, remoteControlEnabled: true, controlEnabled: true,
        isSelf: false, platform: 'darwin', appVersion: null, lastSeenAt: null, busy: false }],
      readDeviceProviders: async (id) => id === 'share:s1' ? readShare() : [view('anthropic')],
      listReceivedShares: () => [{ shareId: 's1', memberId: 'm-s1', providerId: 'anthropic', providerLabel: 'Anthropic',
        hostDeviceId: 'host-s1', deviceName: 'David PC', owner: { displayName: 'David', avatarUrl: null, region: 'cn' },
        status: 'active', hostOnline: true, hostCapable: true } as ProviderShareReceived],
      isMobilePlatform: () => false, now: () => now,
      readClaudeUsage: async (member) => usage.get(member.key) ?? null,
      readShareQuota: options.cached ? reader.read : readShareQuota, invalidateUsage,
    });
    const bindings = Object.fromEntries([...Array(3)].map((_, i) => [`dp${i}`, { providerId: 'anthropic', memberKey: local }])
      .concat([...Array(2)].map((_, i) => [`dhl${i}`, { providerId: 'anthropic', memberKey: mini }])));
    const writeCooling = vi.fn();
    const router = createProviderGroupRouter({ directory, readGroup: () => config,
      listBindings: () => bindings as unknown as ReturnType<ProviderGroupRouterDeps['listBindings']>,
      isTurnRunning: () => true, now: () => now,
      coolingStore: { read: (): ProviderGroupPersistedCooling => options.restored ? { anthropic: { [shared]: { 'claude:opus': NOW + 83 * HOUR } } } : {}, write: writeCooling } });
    const pick = () => router.pick({ providerId: 'anthropic', agentKind: 'claude-code', model: OPUS });
    return { router, pick, config, local, mini, usage, shared, readShareQuota, invalidateUsage, writeCooling, advance: (ms: number) => { now += ms; },
      setShare: (raw: unknown) => { shareInsights = raw; } };
  }

  it.each(['new', 'resume'])('rechecks a temporarily unreachable share before reporting group exhaustion on %s', async mode => {
    const readShare = vi.fn(async () => [view('anthropic')]).mockRejectedValueOnce(new Error('offline'));
    const h = shareHarness('expiring', readShare);
    h.usage.set(h.local, snapshot(0, 100));
    h.usage.set(h.mini, snapshot(0, 100));
    h.setShare(insights(19, NOW + 65 * HOUR));
    const onPicked = vi.fn();
    const pick = await h.router.pick({ providerId: 'anthropic', agentKind: 'claude-code', model: OPUS,
      ownComputer: true, onPicked, ...(mode === 'resume' ? { fresh: true, exclude: new Set([h.local]) } : {}) });
    expect(pick).toMatchObject({ kind: 'member', member: { key: h.shared } });
    expect(onPicked).toHaveBeenCalledExactlyOnceWith(h.shared);
    expect(readShare).toHaveBeenCalledTimes(2);
  });

  it('uses a restored model catalog without substituting the requested model', async () => {
    const read = vi.fn(async () => [view('anthropic')])
      .mockResolvedValueOnce([{ ...view('anthropic'), models: { 'claude-code': [] } }]);
    const h = shareHarness('expiring', read);
    h.usage.set(h.local, snapshot(0, 100));
    h.usage.set(h.mini, snapshot(0, 100));
    expect(await h.pick()).toMatchObject({ kind: 'member', member: { key: h.shared } });
    expect(read).toHaveBeenCalledTimes(2);
  });

  it.each(['excluded', 'paused', 'exhausted', 'reserve', 'offline', 'missing-model', 'preview'])(
    'does not force a shared route when it is blocked (%s)', async reason => {
      const read = vi.fn(async () => {
        if (reason === 'offline') throw new Error('offline');
        return [view('anthropic')];
      }).mockRejectedValueOnce(new Error('offline'));
      const h = shareHarness('expiring', read);
      h.usage.set(h.local, snapshot(0, 100));
      h.usage.set(h.mini, snapshot(0, 100));
      h.setShare(insights(reason === 'exhausted' ? 0 : 19, NOW + 65 * HOUR));
      if (reason === 'paused') h.config.members[2].paused = true;
      const pick = await h.router.pick({ providerId: 'anthropic', agentKind: 'claude-code',
        model: reason === 'missing-model' ? 'missing' : OPUS,
        ...(reason === 'excluded' ? { exclude: new Set([h.shared]) } : {}),
        ...(reason === 'reserve' ? { reservePercent: 20 } : {}),
        ...(reason === 'preview' ? { preview: true as const } : {}) });
      expect(pick.kind).toBe('unavailable');
      expect(read).toHaveBeenCalledTimes(reason === 'excluded' ? 0 : ['paused', 'preview'].includes(reason) ? 1 : 2);
    });

  it.each(['weekly', 'five-hour', 'scoped', 'reserve'])('uses the second Claude account when the first cannot serve the model (%s)', async reason => {
    const h = shareHarness('expiring');
    h.usage.set(h.local, snapshot(0, 100));
    h.usage.set(h.mini, snapshot(0, 100));
    const quota = insights(19, NOW + 65 * HOUR);
    const first = insights(reason === 'weekly' ? 0 : 90, NOW + 70 * HOUR).quota.accounts[0];
    if (reason === 'five-hour' || reason === 'reserve') first.windows[0].remainingPercent = reason === 'reserve' ? 2 : 0;
    h.setShare({ ...quota, quota: { ...quota.quota, accounts: [
      reason === 'scoped' ? { ...first, windows: [...first.windows, { kind: 'scoped', label: 'Opus',
        remainingPercent: 0, resetsAt: NOW + 70 * HOUR, windowMinutes: 10_080 }] } : first,
      ...quota.quota.accounts,
    ] } });
    const pick = await h.router.pick({ providerId: 'anthropic', agentKind: 'claude-code', model: OPUS,
      ownComputer: true, reservePercent: 10 });
    expect(pick).toMatchObject({ kind: 'member', member: { key: h.shared } });
  });

  it.each(['replacement', 'old', 'other-reset', 'global', 'all-limited', 'single'])(
    'uses any fresh account with quota without matching the old reset (%s)', async reason => {
      const h = shareHarness('expiring');
      h.usage.set(h.local, snapshot(0, 100));
      h.usage.set(h.mini, snapshot(0, 100));
      const until = NOW + 60 * HOUR;
      h.router.markCooling('anthropic', h.shared, until, reason === 'global' ? undefined : OPUS);
      h.advance(180_000);
      const used = insights(0, reason === 'other-reset' ? until + HOUR : until);
      const other = insights(reason === 'all-limited' ? 0 : 19, NOW + 65 * HOUR);
      const accounts = [...(reason === 'single' ? [] : used.quota.accounts), ...other.quota.accounts]
        .map(account => ({ ...account, updatedAt: reason === 'old' ? NOW : NOW + 180_000 }));
      h.setShare({ ...other, quota: { ...other.quota, accounts } });
      const preview = await h.router.pick({ providerId: 'anthropic', agentKind: 'claude-code', model: OPUS, preview: true });
      const available = ['replacement', 'other-reset', 'single'].includes(reason);
      expect(preview.kind).toBe(available ? 'member' : 'unavailable');
      expect(h.router.coolingUntil('anthropic', h.shared, OPUS)).toBe(until);
      const pick = await h.pick();
      if (available) {
        expect(pick).toMatchObject({ kind: 'member', member: { key: h.shared } });
        expect(h.router.coolingUntil('anthropic', h.shared, OPUS)).toBeNull();
      } else {
        expect(pick.kind).toBe('unavailable');
        expect(h.router.coolingUntil('anthropic', h.shared, OPUS)).toBe(until);
      }
    });

  it.each(['fresh', 'restored'])('reuses a single Claude share after its quota cycle changes (%s)', async mode => {
    const h = shareHarness('expiring', undefined, { restored: mode === 'restored' });
    h.usage.set(h.local, snapshot(0, 100));
    h.usage.set(h.mini, snapshot(0, 100));
    const until = NOW + 83 * HOUR;
    if (mode === 'fresh') h.router.markCooling('anthropic', h.shared, until, OPUS);
    h.router.markCooling('anthropic', h.shared, until, SONNET);
    h.advance(180_000);
    const quota = insights(74, NOW + 156 * HOUR);
    const first = quota.quota.accounts[0];
    first.updatedAt = NOW + 180_000;
    first.windows[0].remainingPercent = 97;
    const fable = { kind: 'scoped', label: 'Fable', remainingPercent: 98, resetsAt: NOW + 156 * HOUR, windowMinutes: 10_080 };
    h.setShare({ ...quota, quota: { ...quota.quota, accounts: [{ ...first, windows: [...first.windows, fable] }] } });
    const selected = { kind: 'member', member: { key: h.shared } };
    const status = await h.router.view('anthropic', OPUS);
    expect(status.members.find(row => row.key === h.shared)?.state).toBe('available');
    expect(await h.router.pick({ providerId: 'anthropic', agentKind: 'claude-code', model: OPUS, preview: true }))
      .toMatchObject(selected);
    expect(h.router.coolingUntil('anthropic', h.shared, OPUS)).toBe(until);
    expect(await h.pick()).toMatchObject(selected);
    expect(h.router.coolingUntil('anthropic', h.shared, OPUS)).toBeNull();
    expect(h.router.coolingUntil('anthropic', h.shared, SONNET)).toBe(until);
    h.router.markCooling('anthropic', h.shared, until, OPUS);
    expect(await h.pick()).toMatchObject({ kind: 'unavailable' });
  });

  it.each(['partial', 'group', 'offline-peer', 'same-reset', 'idle-session', 'unknown-reset', 'retry', 'other-model'])(
    'recovers a single usable shared account during the default quota cooldown (%s)', async reason => {
      const h = shareHarness('expiring');
      h.usage.set(h.local, snapshot(0, 100));
      h.usage.set(h.mini, snapshot(0, 100));
      const until = NOW + PROVIDER_GROUP_DEFAULT_COOLDOWN_MS;
      h.router.markCooling('anthropic', h.shared, until, OPUS);
      h.advance(60_000);
      const quota = insights(71, reason === 'same-reset' ? until : NOW + 129 * HOUR);
      const first = quota.quota.accounts[0];
      const session = { ...first.windows[0], remainingPercent: reason === 'idle-session' ? 100 : 97,
        resetsAt: reason === 'idle-session' || reason === 'unknown-reset' ? null : NOW + 4 * HOUR };
      const account = { ...first, updatedAt: NOW + 60_000, windows: [session, first.windows[1]] };
      const others = reason === 'offline-peer' ? [{ ...account, state: 'offline' }] : [];
      h.setShare({ ...quota, quota: { group: reason === 'group', partial: reason === 'partial', accounts: [account, ...others] } });
      if (reason === 'other-model') {
        h.advance(1_000);
        h.router.markCooling('anthropic', h.shared, until, SONNET);
      }
      if (reason === 'retry') h.readShareQuota.mockResolvedValueOnce(null);
      const input = { providerId: 'anthropic', agentKind: 'claude-code' as const, model: OPUS, ownComputer: true as const };
      const selected = { kind: 'member', member: { key: h.shared } };
      if (reason !== 'retry') {
        expect((await h.router.view('anthropic', OPUS)).members.find(m => m.key === h.shared)?.state).toBe('available');
        expect(await h.router.pick({ ...input, preview: true })).toMatchObject(selected);
        expect(h.router.coolingUntil('anthropic', h.shared, OPUS)).toBe(until);
      }
      expect(await h.router.pick(input)).toMatchObject(selected);
      if (reason === 'retry') expect(h.readShareQuota).toHaveBeenCalledTimes(2);
      expect(h.router.coolingUntil('anthropic', h.shared, OPUS)).toBeNull();
      expect(h.writeCooling).toHaveBeenLastCalledWith(
        reason === 'other-model' ? { anthropic: { [h.shared]: { 'claude:sonnet': until } } } : {},
        { providerId: 'anthropic', memberKey: h.shared, scope: 'claude:opus', until },
      );
      if (reason === 'other-model') expect(h.router.coolingUntil('anthropic', h.shared, SONNET)).toBe(until);
      h.router.markCooling('anthropic', h.shared, until, OPUS);
      expect(await h.router.pick(input)).toMatchObject({ kind: 'unavailable', cooling: { resetAtMs: until } });
    });

  it.each(['usage-limit', 'overload'] as const)('distinguishes short %s cooldowns with the same deadline', async cause => {
    const h = shareHarness('expiring');
    h.usage.set(h.local, snapshot(0, 100));
    h.usage.set(h.mini, snapshot(0, 100));
    const until = NOW + 90_000;
    h.router.markCooling('anthropic', h.shared, until, OPUS, cause);
    h.advance(60_000);
    const quota = insights(71, NOW + 129 * HOUR);
    quota.quota.accounts[0].updatedAt = NOW + 60_000;
    h.setShare(quota);
    expect(await h.pick()).toMatchObject(cause === 'usage-limit'
      ? { kind: 'member', member: { key: h.shared } }
      : { kind: 'unavailable', cooling: { resetAtMs: until } });
    expect(h.router.coolingUntil('anthropic', h.shared, OPUS)).toBe(cause === 'usage-limit' ? null : until);
  });

  it('does not combine the available windows of two individually exhausted accounts', async () => {
    const h = shareHarness('expiring');
    h.usage.set(h.local, snapshot(0, 100));
    h.usage.set(h.mini, snapshot(0, 100));
    const until = NOW + PROVIDER_GROUP_DEFAULT_COOLDOWN_MS;
    h.router.markCooling('anthropic', h.shared, until, OPUS);
    h.advance(60_000);
    const quota = insights(71, NOW + 129 * HOUR);
    quota.quota.accounts[0].windows[0].remainingPercent = 0;
    quota.quota.accounts.push(insights(0, NOW + 90 * HOUR).quota.accounts[0]);
    for (const account of quota.quota.accounts) account.updatedAt = NOW + 60_000;
    h.setShare(quota);
    expect(await h.pick()).toMatchObject({ kind: 'unavailable' });
    expect(h.router.coolingUntil('anthropic', h.shared, OPUS)).toBe(until);
  });

  it.each(['older', 'missing', 'incomplete'])('keeps exhausted share evidence across repeated picks after an %s refresh', async reason => {
    const h = shareHarness('expiring', undefined, { cached: true });
    h.usage.set(h.local, snapshot(0, 100));
    h.usage.set(h.mini, snapshot(0, 100));
    h.advance(60_000);
    h.readShareQuota.mockResolvedValueOnce(providerGroupShareQuotaFromInsights(
      insights(0, NOW + 129 * HOUR), NOW, { providerKind: 'claude' }));
    const quota = insights(72, NOW + 129 * HOUR);
    quota.quota.accounts[0].updatedAt = reason === 'older' ? NOW - 1 : NOW + 60_000;
    if (reason === 'incomplete') quota.quota.accounts[0].windows.pop();
    h.setShare(reason === 'missing' ? null : quota);
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(await h.pick()).toMatchObject({ kind: 'unavailable', usageLimit: expect.any(Object) });
    }
    const recovered = insights(70, NOW + 129 * HOUR);
    recovered.quota.accounts[0].updatedAt = NOW + 60_000;
    h.setShare(recovered);
    expect(await h.pick()).toMatchObject({ kind: 'member', member: { key: h.shared } });
    expect(h.readShareQuota).toHaveBeenCalledTimes(4);
  });

  it.each(['recovered', 'older', 'missing', 'exhausted'])(
    'rechecks cached exhaustion before giving up even without a recorded cooldown (%s)', async reason => {
      const h = shareHarness('expiring');
      h.usage.set(h.local, snapshot(0, 100));
      h.usage.set(h.mini, snapshot(0, 100));
      h.advance(60_000);
      h.readShareQuota.mockResolvedValueOnce(providerGroupShareQuotaFromInsights(
        insights(0, NOW + 129 * HOUR), NOW, { providerKind: 'claude' }));
      const quota = insights(reason === 'exhausted' ? 0 : 71, NOW + 129 * HOUR);
      quota.quota.accounts[0].updatedAt = reason === 'older' ? NOW - 1 : NOW + 60_000;
      h.setShare(reason === 'missing' ? null : quota);
      expect(await h.pick()).toMatchObject(reason === 'recovered'
        ? { kind: 'member', member: { key: h.shared } }
        : { kind: 'unavailable', usageLimit: expect.any(Object) });
      expect(h.readShareQuota).toHaveBeenCalledTimes(2);
      expect(h.writeCooling).not.toHaveBeenCalled();
    });

  it('requires a new quota reading after each failure of the same model family', async () => {
    const h = shareHarness('expiring');
    h.usage.set(h.local, snapshot(0, 100));
    h.usage.set(h.mini, snapshot(0, 100));
    const until = NOW + 3 * HOUR;
    h.router.markCooling('anthropic', h.shared, until, OPUS);
    h.advance(180_000);
    h.router.markCooling('anthropic', h.shared, NOW + PROVIDER_GROUP_DEFAULT_COOLDOWN_MS, 'claude-opus-5-6');
    h.advance(1_000);
    const quota = insights(74, NOW + 156 * HOUR);
    quota.quota.accounts[0].updatedAt = NOW + 179_999;
    h.setShare(quota);
    expect(await h.pick()).toMatchObject({ kind: 'unavailable', cooling: { resetAtMs: until } });
    expect(h.router.coolingUntil('anthropic', h.shared, OPUS)).toBe(until);
    quota.quota.accounts[0].updatedAt = NOW + 181_000;
    expect(await h.pick()).toMatchObject({ kind: 'member', member: { key: h.shared } });
    expect(h.router.coolingUntil('anthropic', h.shared, OPUS)).toBeNull();
  });

  it.each(['old', 'future', 'missing-week', 'expired-session', 'session-limit',
    'week-limit', 'opus-limit', 'global', 'overload'])(
    'keeps a single shared account cooling without reliable recovery evidence (%s)', async reason => {
      const h = shareHarness('expiring');
      h.usage.set(h.local, snapshot(0, 100));
      h.usage.set(h.mini, snapshot(0, 100));
      const until = NOW + 83 * HOUR;
      h.router.markCooling('anthropic', h.shared, until, reason === 'global' ? undefined : OPUS);
      h.advance(180_000);
      if (reason === 'overload') h.router.markCooling('anthropic', h.shared, NOW + 300_000, OPUS);
      h.advance(1_000);
      const quota = insights(reason === 'week-limit' ? 0 : 74, NOW + 156 * HOUR);
      const account = quota.quota.accounts[0];
      account.updatedAt = NOW + (reason === 'old' ? 0 : reason === 'future' ? 182_000 : 181_000);
      if (reason === 'missing-week') account.windows.pop();
      if (reason === 'expired-session') account.windows[0].resetsAt = NOW;
      if (reason === 'session-limit') account.windows[0].remainingPercent = 0;
      const opus = { kind: 'scoped', label: 'Opus', remainingPercent: 0, resetsAt: until, windowMinutes: 10_080 };
      const windows = reason === 'opus-limit' ? [...account.windows, opus] : account.windows;
      h.setShare({ ...quota, quota: { ...quota.quota, accounts: [{ ...account, windows }] } });
      expect(await h.pick()).toMatchObject({ kind: 'unavailable' });
      expect(h.router.coolingUntil('anthropic', h.shared, OPUS)).toBe(until);
    });

  it('refreshes a restored share cooldown after an empty first quota read', async () => {
    const h = shareHarness('order', undefined, { restored: true });
    h.usage.set(h.local, snapshot(0, 100));
    h.usage.set(h.mini, snapshot(0, 100));
    h.advance(2000);
    const quota = insights(13, NOW + 57 * HOUR);
    const accounts = [13, 86].map(left => ({ ...insights(left, NOW + 57 * HOUR).quota.accounts[0], updatedAt: NOW + 1000 }));
    h.setShare({ ...quota, quota: { ...quota.quota, accounts } });
    h.readShareQuota.mockResolvedValueOnce(null);
    expect(await h.pick()).toMatchObject({ kind: 'member', member: { key: h.shared } });
    expect(h.invalidateUsage).toHaveBeenCalledWith({ agentDeviceId: 'share:s1', providerIds: ['anthropic'], preservePending: true });
    expect(h.readShareQuota).toHaveBeenCalledTimes(2);
    expect(h.router.coolingUntil('anthropic', h.shared, OPUS)).toBeNull();
  });

  it.each(['new', 'failover'])('reuses a cooled Claude share with two fresh usable accounts on %s', async mode => {
    const h = shareHarness('expiring');
    h.usage.set(h.local, snapshot(0, 100));
    h.router.markCooling('anthropic', h.mini, NOW + 41 * HOUR, OPUS);
    const until = NOW + 83 * HOUR;
    h.router.markCooling('anthropic', h.shared, until, SONNET);
    h.router.markCooling('anthropic', h.shared, until, OPUS);
    h.advance(60_000);
    const quota = insights(13, NOW + 57 * HOUR);
    quota.quota.accounts[0].windows[0].resetsAt = NOW + HOUR / 2;
    const accounts = [...quota.quota.accounts, ...insights(86, NOW + 156 * HOUR).quota.accounts]
      .map(account => ({ ...account, updatedAt: NOW + 60_000 }));
    h.setShare({ ...quota, quota: { ...quota.quota, accounts } });
    const input = { providerId: 'anthropic', agentKind: 'claude-code' as const, model: OPUS, ownComputer: true as const,
      ...(mode === 'failover' ? { fresh: true, exclude: new Set([h.local]) } : {}) };
    const selected = { kind: 'member', member: { key: h.shared } };
    expect(await h.router.pick({ ...input, preview: true })).toMatchObject(selected);
    const view = await h.router.view('anthropic', OPUS);
    expect(view.members.find(row => row.key === h.shared)).toMatchObject({ state: 'available' });
    expect(h.router.coolingUntil('anthropic', h.shared, OPUS)).toBe(until);
    expect(await h.router.pick(input)).toMatchObject(selected);
    expect(h.router.coolingUntil('anthropic', h.shared, OPUS)).toBeNull();
    expect(h.router.coolingUntil('anthropic', h.shared, SONNET)).toBe(until);
  });

  it.each(['healthy', 'matching-reset'])('honors a newer overload on top of a shared quota cooldown (%s)', async evidence => {
    const h = shareHarness('expiring');
    h.usage.set(h.local, snapshot(0, 100));
    h.usage.set(h.mini, snapshot(0, 100));
    const until = NOW + 83 * HOUR;
    h.router.markCooling('anthropic', h.shared, until, OPUS);
    h.advance(60_000);
    h.router.markCooling('anthropic', h.shared, NOW + 180_000, OPUS);
    h.router.markCooling('anthropic', h.shared, NOW + 90 * HOUR, SONNET);
    h.advance(119_999);
    const quota = insights(86, NOW + 156 * HOUR);
    const other = evidence === 'healthy' ? insights(13, NOW + 57 * HOUR) : insights(0, until);
    const accounts = [...quota.quota.accounts, ...other.quota.accounts]
      .map(account => ({ ...account, updatedAt: NOW + 120_000 }));
    h.setShare({ ...quota, quota: { ...quota.quota, accounts } });
    const status = async () => (await h.router.view('anthropic', OPUS)).members.find(row => row.key === h.shared)?.state;
    expect(await status()).toBe('cooling');
    expect(await h.router.pick({ providerId: 'anthropic', agentKind: 'claude-code', model: OPUS, preview: true }))
      .toMatchObject({ kind: 'unavailable' });
    expect(await h.pick()).toMatchObject({ kind: 'unavailable' });
    expect(h.router.coolingUntil('anthropic', h.shared, OPUS)).toBe(until);
    h.advance(1);
    expect(await status()).toBe('available');
    expect(await h.pick()).toMatchObject({ kind: 'member', member: { key: h.shared } });
  });

  it.each(['Opus', 'Sonnet'])('accepts available quota even when only %s has a separate window', async label => {
    const h = shareHarness('expiring');
    h.usage.set(h.local, snapshot(0, 100));
    h.usage.set(h.mini, snapshot(0, 100));
    h.router.markCooling('anthropic', h.shared, NOW + 83 * HOUR, OPUS);
    h.advance(60_000);
    const quota = insights(13, NOW + 57 * HOUR);
    const first = quota.quota.accounts[0];
    const scoped = { kind: 'scoped', label, remainingPercent: 10, resetsAt: NOW + 57 * HOUR, windowMinutes: 10_080 };
    h.setShare({ ...quota, quota: { ...quota.quota, accounts: [
      { ...first, windows: [...first.windows, scoped], updatedAt: NOW + 60_000 },
      { ...insights(0, NOW + 156 * HOUR).quota.accounts[0], updatedAt: NOW + 60_000 },
    ] } });
    expect(await h.pick()).toMatchObject({ kind: 'member', member: { key: h.shared } });
  });

  it.each(['old', 'future', 'missing-week', 'expired-session', 'opus-limit', 'overload', 'global'])(
    'uses a healthy second account unless the computer is backing off (%s)', async reason => {
      const h = shareHarness('expiring');
      h.usage.set(h.local, snapshot(0, 100));
      h.usage.set(h.mini, snapshot(0, 100));
      const until = NOW + (reason === 'overload' ? 120_000 : 83 * HOUR);
      h.router.markCooling('anthropic', h.shared, until, reason === 'global' ? undefined : OPUS);
      h.advance(60_000);
      const quota = insights(13, NOW + 57 * HOUR);
      const first = quota.quota.accounts[0];
      first.updatedAt = NOW + (reason === 'old' ? 0 : reason === 'future' ? 61_000 : 60_000);
      if (reason === 'missing-week') first.windows.pop();
      if (reason === 'expired-session') first.windows[0].resetsAt = NOW;
      const windows = reason === 'opus-limit' ? [...first.windows, { kind: 'scoped', label: 'Opus',
        remainingPercent: 0, resetsAt: NOW + 57 * HOUR, windowMinutes: 10_080 }] : first.windows;
      const second = { ...insights(86, NOW + 156 * HOUR).quota.accounts[0], updatedAt: NOW + 60_000 };
      h.setShare({ ...quota, quota: { ...quota.quota, accounts: [{ ...first, windows }, second] } });
      const blocked = reason === 'global' || reason === 'overload';
      expect(await h.pick()).toMatchObject(blocked ? { kind: 'unavailable' } : { kind: 'member', member: { key: h.shared } });
      expect(h.router.coolingUntil('anthropic', h.shared, OPUS)).toBe(blocked ? until : null);
    });

  it('reports an earlier shared model cooldown instead of waiting for another computer’s weekly reset', async () => {
    const h = shareHarness('expiring');
    h.usage.set(h.local, snapshot(0, 100));
    h.usage.set(h.mini, snapshot(0, 100));
    h.setShare(insights(19, NOW + 65 * HOUR));
    h.router.markCooling('anthropic', h.shared, NOW + 120_000, OPUS);
    const pick = await h.pick();
    expect(pick).toMatchObject({ kind: 'unavailable', cooling: { model: OPUS, resetAtMs: NOW + 120_000 } });
    expect(pick).not.toHaveProperty('usageLimit');
  });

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
