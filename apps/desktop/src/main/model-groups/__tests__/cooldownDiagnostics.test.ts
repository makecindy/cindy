import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProviderView } from '@cindy/model-providers';
import { modelGroupCandidateKey, type ModelGroupsConfig } from '../../../shared/modelGroups.js';
import type { PluginEngineView } from '../../../shared/pluginEngines.js';
import {
  modelGroupCooldownTrigger,
  modelGroupFailureCooldown,
  recordModelGroupCandidateFailure,
} from '../../maker-ipc/botCandidateRecovery.js';
import { runModelGroupBeforeSend } from '../applyTurnRouting.js';
import { createModelGroupRuntime } from '../runtimeCore.js';
import { createModelGroupSessionStart } from '../sessionStart.js';
import {
  clearRouteSourceFailure,
  recordRouteSourceFailure,
  resetRouteSourceCooldownsForTests,
} from '../sourceCooldown.js';
import { recordModelGroupStartFailure } from '../startRetry.js';

const state = vi.hoisted(() => ({
  binding: null as unknown,
  config: null as unknown,
  records: [] as { message: string; meta: Record<string, unknown> }[],
  loggerThrows: false,
}));

vi.mock('../../logger.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../logger.js')>();
  return {
    ...original,
    createLogger: (scope: string) => {
      const real = original.createLogger(scope);
      if (scope !== 'model-groups:cooldown') return real;
      return {
        ...real,
        info: (message: string, meta: Record<string, unknown>) => {
          if (state.loggerThrows) throw new Error('synthetic logger failure');
          state.records.push({ message, meta });
        },
      };
    },
  };
});
vi.mock('../sessionBindings.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../sessionBindings.js')>(),
  bindModelGroupSession: vi.fn(() => true),
  readModelGroupBindingForDispatch: vi.fn(async () => state.binding),
  readModelGroupSessionBinding: vi.fn(() => state.binding),
  isModelGroupSessionDetachedForDispatch: vi.fn(async () => false),
}));
vi.mock('../store.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../store.js')>(),
  readModelGroupsConfigForSelected: () => state.config,
  setModelGroupSourceCatalog: vi.fn(),
}));
vi.mock(import('../../scheduler-host/billingHolds.js'), async (original) => ({
  ...await original(),
  scheduledBillingHold: () => null,
}));
vi.mock('../decisionLog.js', () => ({ recordModelGroupDecision: vi.fn() }));

const NOW = 1_800_000_000_000;
const SCOPE = 'bait-owner@example.test';
const AGY = { agentKind: 'acp', providerId: 'acp-plugin:bait:bait', model: 'bait-model' } as const;
const BACKUP = { agentKind: 'codex', providerId: 'bait-backup-provider', model: 'bait-backup-model' } as const;
const BACKUP_OTHER = { agentKind: 'codex', providerId: 'bait-other-provider', model: 'bait-other-model' } as const;
const WRITTEN = 'model group cooldown written';
const SKIPPED = 'model group cooldown skipped a candidate';

interface Scenario {
  autoSwitch?: boolean;
  preferredAvailable?: boolean;
  backupAvailable?: boolean;
  switchFails?: boolean;
}

function fixture(scenario: Scenario = {}) {
  const engine: PluginEngineView = {
    key: 'bait:bait', providerId: AGY.providerId, ghostId: 'bait', harnessId: 'bait', name: 'bait-account@example.test',
    availability: { state: scenario.preferredAvailable === false ? 'unavailable' : 'available' },
    models: [{ id: AGY.model, displayName: 'Bait Model Name' }], permissionModes: [], defaultPermissionMode: 'ask',
  };
  const backup = {
    id: BACKUP.providerId, name: 'Bait Backup Name', source: 'user', type: 'openai',
    connected: scenario.backupAvailable !== false, agents: ['codex'],
    routing: { codex: { authStrategy: 'api-key-header' } },
    models: { codex: [{ id: BACKUP.model, name: 'Bait Backup', mode: 'chat' }] },
  } as unknown as ProviderView;
  state.config = {
    routes: [{
      id: 'bait-route', name: 'Bait Route', strategy: 'order', candidates: [AGY, BACKUP],
      ...(scenario.autoSwitch === false ? { autoSwitch: false as const } : {}),
    }],
  } satisfies ModelGroupsConfig;
  state.binding = { selection: { type: 'route', id: 'bait-route' }, pickedKey: modelGroupCandidateKey(AGY), at: NOW - 10_000 };
  const runtime = createModelGroupRuntime({
    scope: () => SCOPE,
    localViews: async () => [backup],
    pluginEngines: () => [engine],
    localAgents: () => ['codex'],
    localSubscriptionQuota: () => null,
    harnessInstalled: async () => true,
    quotaWindows: async () => new Map(),
    runningSessions: () => [],
    readSession: async () => null,
    isShared: () => false,
    hasGoal: async () => false,
  });
  const send = () => runModelGroupBeforeSend({
    hasPendingCredentialSwitch: () => false,
    readSession: async () => ({ source: 'user', ...AGY, lastTurnEndedAt: Date.now() - 1_000 }),
    evaluateTurnRouting: runtime.evaluateTurnRouting,
    applySameEngineRoute: async () => ({}),
    performCrossSwitch: async () => ({ switched: !scenario.switchFails }),
    commitRoutePick: () => {},
    writeSwitchNote: async () => {},
  }, 'bait-session-id');
  return { runtime, send };
}

const failFirstSession = () => recordModelGroupStartFailure(SCOPE, { ...AGY, agentDeviceId: null }, { accountUnavailable: true });
const skips = () => state.records.filter(record => record.message === SKIPPED);

describe('shared source cooldown diagnostics', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    resetRouteSourceCooldownsForTests();
    state.records = [];
    state.loggerThrows = false;
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('links the recorded cooldown to the second session skipping it, using only fixed values and times', async () => {
    failFirstSession();
    vi.setSystemTime(NOW + 78_000);
    const result = await fixture().send();
    expect(result.switched).toBe(true);
    expect(state.records).toEqual([
      {
        message: WRITTEN,
        meta: {
          origin: 'start-retry', trigger: 'account-unavailable', kind: 'connection', scope: 'provider',
          strikes: 1, durationMs: 120_000, untilMs: NOW + 120_000,
        },
      },
      {
        message: SKIPPED,
        meta: {
          stage: 'before-send', origin: 'start-retry', trigger: 'account-unavailable',
          kind: 'connection', scope: 'provider', untilMs: NOW + 120_000, remainingSeconds: 42,
        },
      },
    ]);
    expect(JSON.stringify(state.records)).not.toContain('bait');
  });

  it('records the same authorization failure as different cooldown kinds depending on the write path', () => {
    const signals = { reason: 'acp-auth-required', message: 'bait-raw-error token=bait-secret /Users/bait/.config' };
    expect(modelGroupCooldownTrigger(signals)).toBe('auth');
    const candidate = modelGroupFailureCooldown(signals)!;
    recordRouteSourceFailure(SCOPE, AGY, candidate.kind, {
      diagnostic: { origin: 'recovery-candidate', trigger: modelGroupCooldownTrigger(signals) },
    });
    expect(state.records.map(record => record.meta)).toEqual([{
      origin: 'recovery-candidate', trigger: 'auth', kind: 'billing', scope: 'provider',
      strikes: 1, durationMs: 300_000, untilMs: NOW + 300_000,
    }]);
    expect(JSON.stringify(state.records)).not.toContain('bait');
  });

  it('replaces any value outside the fixed lists', () => {
    recordRouteSourceFailure(SCOPE, { ...AGY, accountId: 'bait-account@example.test', agentDeviceId: 'bait-device' }, 'model', {
      diagnostic: { origin: 'bait-origin' as never, trigger: 'bait free text https://bait.example.test' },
    });
    expect(state.records[0]?.meta).toMatchObject({ origin: 'unspecified', trigger: 'unspecified', scope: 'model' });
    expect(JSON.stringify(state.records)).not.toContain('bait');
  });

  it('reports repeated writes with their escalated duration and matches the skip to the latest one', async () => {
    failFirstSession();
    vi.setSystemTime(NOW + 1_000);
    failFirstSession();
    vi.setSystemTime(NOW + 150_000);
    await fixture().send();
    expect(state.records[1]?.meta).toMatchObject({ strikes: 2, durationMs: 240_000, untilMs: NOW + 241_000 });
    expect(skips()[0]?.meta).toMatchObject({ untilMs: NOW + 241_000, remainingSeconds: 91 });
  });

  it('reports the longest of overlapping cooldowns, which is the one routing acted on', async () => {
    failFirstSession();
    recordRouteSourceFailure(SCOPE, AGY, 'model');
    vi.setSystemTime(NOW + 78_000);
    await fixture().send();
    expect(skips().map(record => record.meta)).toEqual([expect.objectContaining({
      kind: 'model', scope: 'model', untilMs: NOW + 180_000,
    })]);
  });

  it.each([
    ['the cooldown has just expired', {}, true, 120_000],
    ['the source is unavailable while cooling', { preferredAvailable: false }, true, 78_000],
    ['the source is unavailable without any record', { preferredAvailable: false }, false, 78_000],
    ['automatic switching is off', { autoSwitch: false }, true, 78_000],
    ['no healthy alternative exists', { backupAvailable: false }, true, 78_000],
    ['the switch was not applied', { switchFails: true }, true, 78_000],
  ] as const)('reports no cooldown skip when %s', async (_name, scenario, cooling, elapsed) => {
    if (cooling) failFirstSession();
    vi.setSystemTime(NOW + elapsed);
    await fixture(scenario).send();
    expect(skips()).toEqual([]);
  });

  it('stays silent for route previews and repeated reads', async () => {
    failFirstSession();
    const { runtime } = fixture();
    for (let index = 0; index < 3; index += 1) {
      await runtime.resolver.resolve({ selection: { type: 'route', id: 'bait-route' }, dryRun: true });
    }
    expect(state.records).toHaveLength(1);
  });

  it('reports a new task once, when it is actually dispatched', async () => {
    failFirstSession();
    vi.setSystemTime(NOW + 78_000);
    const { runtime } = fixture();
    const start = createModelGroupSessionStart({
      resolve: request => runtime.resolver.resolve(request),
      commit: () => {},
      bind: () => {},
      writeNote: () => {},
      t: key => key,
      locale: () => 'en',
      locationName: () => 'bait-device-name',
      now: () => Date.now(),
      createToken: () => 'token',
    });
    const prepared = await start.prepare('bait-route', { keptModelName: 'bait-kept' });
    start.attach('bait-session-id', prepared!.token);
    expect(skips()).toEqual([]);
    start.dispatched('bait-session-id', 'bait-message');
    start.dispatched('bait-session-id', 'bait-message');
    expect(skips().map(record => record.meta)).toEqual([
      {
        stage: 'task-start', origin: 'start-retry', trigger: 'account-unavailable',
        kind: 'connection', scope: 'provider', untilMs: NOW + 120_000, remainingSeconds: 42,
      },
    ]);
    expect(JSON.stringify(state.records)).not.toContain('bait');
  });

  const AUTH_ERROR = { reason: 'acp-auth-required' };
  const BALANCE_ERROR = { errorStatus: 402, message: 'bait-balance-error' };
  const candidateFails = (target: { agentKind: 'acp' | 'codex'; providerId: string; model: string }, error: typeof AUTH_ERROR | typeof BALANCE_ERROR) =>
    recordModelGroupCandidateFailure(SCOPE, target, error);
  const skipAfter = async (elapsed = 78_000) => {
    vi.setSystemTime(NOW + elapsed);
    await fixture().send();
    return skips()[0]?.meta;
  };

  it.each([
    ['authorization first', [[AGY, AUTH_ERROR], [BACKUP_OTHER, BALANCE_ERROR]], 'auth'],
    ['balance first', [[BACKUP_OTHER, AUTH_ERROR], [AGY, BALANCE_ERROR]], 'usage-limit'],
  ] as const)('names the skipped source\'s own failure when two sources cool in the same millisecond, %s', async (_name, failures, trigger) => {
    for (const [target, error] of failures) candidateFails(target, error);
    expect(state.records.map(record => [record.meta.kind, record.meta.scope, record.meta.untilMs])).toEqual([
      ['billing', 'provider', NOW + 300_000], ['billing', 'provider', NOW + 300_000],
    ]);
    expect(await skipAfter()).toMatchObject({ origin: 'recovery-candidate', trigger, kind: 'billing', untilMs: NOW + 300_000 });
  });

  it('keeps the attribution when the same kind of failure repeats', async () => {
    candidateFails(AGY, AUTH_ERROR);
    vi.setSystemTime(NOW + 1_000);
    candidateFails(AGY, AUTH_ERROR);
    expect(await skipAfter()).toMatchObject({ trigger: 'auth', untilMs: NOW + 601_000 });
  });

  it.each([
    ['a different failure lands in the same millisecond', 0, BALANCE_ERROR],
    ['a different failure extends a live cooldown', 1_000, BALANCE_ERROR],
  ] as const)('reports the attribution as unknown when %s', async (_name, delay, error) => {
    candidateFails(AGY, AUTH_ERROR);
    vi.setSystemTime(NOW + delay);
    candidateFails(AGY, error);
    expect(await skipAfter()).toMatchObject({ origin: 'unspecified', trigger: 'unspecified' });
  });

  it('reports unknown when an older, longer cooldown still sets the deadline', async () => {
    candidateFails(AGY, AUTH_ERROR);
    recordModelGroupStartFailure(SCOPE, { ...AGY, agentDeviceId: null }, { accountUnavailable: true });
    expect(await skipAfter()).toMatchObject({
      origin: 'unspecified', trigger: 'unspecified', kind: 'connection', untilMs: NOW + 300_000,
    });
  });

  it('reports unknown when two different keys of one source end together', async () => {
    recordRouteSourceFailure(SCOPE, AGY, 'billing', { diagnostic: { origin: 'recovery', trigger: 'auth' } });
    vi.setSystemTime(NOW + 120_000);
    recordRouteSourceFailure(SCOPE, AGY, 'model', { diagnostic: { origin: 'recovery', trigger: 'unavailable' } });
    expect(state.records.map(record => record.meta.untilMs)).toEqual([NOW + 300_000, NOW + 300_000]);
    expect(await skipAfter(150_000)).toMatchObject({ origin: 'unspecified', trigger: 'unspecified' });
  });

  it.each([
    ['the earlier cooldown expired', () => { vi.setSystemTime(NOW + 300_000); }, 300_000],
    ['the earlier cooldown was cleared', () => { clearRouteSourceFailure(SCOPE, AGY); }, 0],
  ] as const)('attributes only the new failure after %s', async (_name, end, elapsed) => {
    candidateFails(AGY, AUTH_ERROR);
    end();
    candidateFails(AGY, BALANCE_ERROR);
    expect(await skipAfter(elapsed + 1_000)).toMatchObject({ trigger: 'usage-limit', untilMs: NOW + elapsed + 300_000 });
  });

  it('reports unknown for a cooldown written without a classification', async () => {
    recordRouteSourceFailure(SCOPE, AGY, 'billing');
    expect(await skipAfter()).toMatchObject({ origin: 'unspecified', trigger: 'unspecified' });
  });

  it('keeps the attribution out of anything that can be serialized', async () => {
    candidateFails(AGY, AUTH_ERROR);
    const { runtime } = fixture();
    const result = await runtime.resolver.resolve({ selection: { type: 'route', id: 'bait-route' }, dryRun: true });
    for (const copy of [JSON.parse(JSON.stringify(result)), structuredClone(result)]) {
      expect(JSON.stringify(copy)).not.toMatch(/recovery-candidate|"trigger"|"origin"/);
      expect(Object.getOwnPropertySymbols(copy.trace[0])).toEqual([]);
    }
  });

  const dispatchStart = async (strategy: 'cheapest' | 'order', prices: number[]) => {
    const sources = prices.map((_price, index) => ({
      agentKind: 'codex' as const, providerId: `bait-source-${index}`, model: 'bait-priced-model',
    }));
    const views = sources.map(source => ({
      id: source.providerId, name: 'Bait Source', source: 'user', type: 'openai', connected: true, agents: ['codex'],
      routing: { codex: { authStrategy: 'api-key-header' } },
      models: { codex: [{ id: source.model, name: 'Bait Priced', mode: 'chat' }] },
    }) as unknown as ProviderView);
    state.config = { routes: [{ id: 'bait-route', name: 'Bait Route', strategy, candidates: sources }] } satisfies ModelGroupsConfig;
    const runtime = createModelGroupRuntime({
      scope: () => SCOPE,
      localViews: async () => views,
      pluginEngines: () => [],
      localAgents: () => ['codex'],
      localSubscriptionQuota: () => null,
      harnessInstalled: async () => true,
      quotaWindows: async () => new Map(),
      runningSessions: () => [],
      readSession: async () => null,
      isShared: () => false,
      hasGoal: async () => false,
      pricing: async () => ({
        gateway: null,
        reference: Object.fromEntries(sources.map((source, index) => [
          source.providerId, { [source.model]: { outputPerMtok: prices[index], currency: 'USD' } },
        ])) as never,
      }),
    });
    const start = createModelGroupSessionStart({
      resolve: request => runtime.resolver.resolve(request),
      commit: () => {},
      bind: () => {},
      writeNote: () => {},
      t: key => key,
      locale: () => 'en',
      locationName: () => 'bait-device-name',
      now: () => Date.now(),
      createToken: () => 'token',
    });
    const cool = (index: number, trigger: 'auth' | 'unavailable' = 'auth') => recordRouteSourceFailure(
      SCOPE, sources[index]!, 'model', { diagnostic: { origin: 'recovery', trigger } },
    );
    return {
      cool,
      dispatch: async () => {
        const prepared = await start.prepare('bait-route', { keptModelName: 'bait-kept' });
        start.attach('bait-session-id', prepared!.token);
        start.dispatched('bait-session-id', 'bait-message');
        start.dispatched('bait-session-id', 'bait-message');
        return { picked: prepared!.route?.providerId, skipped: skips().map(record => record.meta.trigger) };
      },
    };
  };

  it.each([
    ['a cheaper source listed after the picked one', 'cheapest', [15, 3], [[1, 'auth']], 'bait-source-0', ['auth']],
    ['cheaper sources listed before and after the picked one', 'cheapest', [1, 15, 2], [[0, 'auth'], [2, 'unavailable']], 'bait-source-1', ['auth', 'unavailable']],
    ['identical cooldowns on both sides of the picked one', 'cheapest', [1, 15, 2], [[0, 'auth'], [2, 'auth']], 'bait-source-1', ['auth']],
    ['no cooldown', 'cheapest', [15, 3], [], 'bait-source-1', []],
    ['list order with the cooling source first', 'order', [15, 3], [[0, 'auth']], 'bait-source-1', ['auth']],
    ['list order with a cooling source after the picked one', 'order', [15, 3], [[1, 'auth']], 'bait-source-0', ['auth']],
  ] as const)('reports every cooldown the new task trace marks as skipped: %s', async (_name, strategy, prices, cooled, picked, skipped) => {
    const task = await dispatchStart(strategy, [...prices]);
    for (const [index, trigger] of cooled) task.cool(index, trigger);
    expect(await task.dispatch()).toEqual({ picked, skipped });
    expect(JSON.stringify(state.records)).not.toContain('bait');
  });

  it('keeps recording and routing when the logger fails', async () => {
    state.loggerThrows = true;
    expect(failFirstSession).not.toThrow();
    vi.setSystemTime(NOW + 78_000);
    await expect(fixture().send()).resolves.toMatchObject({ switched: true });
  });
});
