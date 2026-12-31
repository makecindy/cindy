import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProviderView } from '@cindy/model-providers';
import { modelGroupCandidateKey, type ModelGroupsConfig } from '../../../shared/modelGroups.js';
import type { PluginEngineView } from '../../../shared/pluginEngines.js';
import type { SupportedLocale } from '../../../shared/locale.js';
import { createMainI18n } from '../../i18n.js';
import { describeModelGroupTurnSwitchCause, runModelGroupBeforeSend } from '../applyTurnRouting.js';
import { createModelGroupRuntime } from '../runtimeCore.js';
import { recordRouteSourceFailure, resetRouteSourceCooldownsForTests } from '../sourceCooldown.js';
import { recordModelGroupStartFailure } from '../startRetry.js';

const state = vi.hoisted(() => ({ binding: null as unknown, config: null as unknown }));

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
const SCOPE = 'synthetic-owner';
const PRIVATE_LABEL = 'synthetic-account@example.test';
const AGY = { agentKind: 'acp', providerId: 'acp-plugin:agy:agy', model: 'gemini-neon' } as const;
const BACKUP = { agentKind: 'codex', providerId: 'synthetic-backup', model: 'backup-model' } as const;

interface Scenario {
  autoSwitch?: boolean;
  preferredAvailable?: boolean;
  preferredExhausted?: boolean;
  backupAvailable?: boolean;
  locale?: SupportedLocale;
}

async function send(scenario: Scenario = {}) {
  const engine: PluginEngineView = {
    key: 'agy:agy', providerId: AGY.providerId, ghostId: 'agy', harnessId: 'agy', name: PRIVATE_LABEL,
    availability: { state: scenario.preferredAvailable === false ? 'unavailable' : 'available' },
    models: [{ id: AGY.model, displayName: 'Gemini Neon' }], permissionModes: [], defaultPermissionMode: 'ask',
  };
  const backup = {
    id: BACKUP.providerId, name: 'Codex', source: 'user', type: 'openai',
    connected: scenario.backupAvailable !== false, agents: ['codex'],
    routing: { codex: { authStrategy: 'api-key-header' } },
    models: { codex: [{ id: BACKUP.model, name: 'Backup', mode: 'chat' }] },
  } as unknown as ProviderView;
  state.config = {
    routes: [{
      id: 'smart', name: 'Smart', strategy: 'order', candidates: [AGY, BACKUP],
      ...(scenario.autoSwitch === false ? { autoSwitch: false as const } : {}),
    }],
  } satisfies ModelGroupsConfig;
  state.binding = { selection: { type: 'route', id: 'smart' }, pickedKey: modelGroupCandidateKey(AGY), at: NOW - 10_000 };
  const runtime = createModelGroupRuntime({
    scope: () => SCOPE,
    localViews: async () => [backup],
    pluginEngines: () => [engine],
    localAgents: () => ['codex'],
    localSubscriptionQuota: () => null,
    harnessInstalled: async () => true,
    quotaWindows: async () => new Map(scenario.preferredExhausted
      ? [[AGY.providerId, [{ usedPercent: 100, resetAtMs: NOW + 3_600_000, windowMs: 3_600_000 }]]]
      : []),
    runningSessions: () => [],
    readSession: async () => null,
    isShared: () => false,
    hasGoal: async () => false,
  });
  const i18n = createMainI18n(() => [scenario.locale ?? 'zh-CN']);
  const notes: { reason?: string; modelName: string }[] = [];
  const result = await runModelGroupBeforeSend({
    readSession: async () => ({
      source: 'user', ...AGY, lastTurnEndedAt: Date.now() - 1_000,
    }),
    evaluateTurnRouting: runtime.evaluateTurnRouting,
    hasPendingCredentialSwitch: () => false,
    applySameEngineRoute: async () => ({}),
    performCrossSwitch: async () => ({ switched: true }),
    commitRoutePick: () => {},
    writeSwitchNote: async (_sessionId, note) => { notes.push(note); },
    describeCause: (cause, detail) => describeModelGroupTurnSwitchCause(
      (key) => i18n.t(key as never) as string, cause, detail,
    ),
  }, 'second-session');
  return { result, notes };
}

const failFirstSession = () => recordModelGroupStartFailure(SCOPE, { ...AGY, agentDeviceId: null }, { accountUnavailable: true });

describe('pre-send switch note for a shared source cooldown', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    resetRouteSourceCooldownsForTests();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([
    ['zh-CN', 'Gemini Neon → 连接失败 · 供应商范围 · 近期失败后暂时跳过，冷却在任务间共享；选择时距可重试约 42 秒。'],
    ['en', 'Gemini Neon → Connection failure · Provider · Temporarily skipped after a recent failure; shared across sessions. At selection, about 42 seconds remained before retry.'],
  ] as const)('writes type, scope and remaining time without source labels or internal ids (%s)', async (locale, reason) => {
    failFirstSession();
    vi.setSystemTime(NOW + 78_000);
    const { result, notes } = await send({ locale });
    expect(result.switched).toBe(true);
    expect(notes).toHaveLength(1);
    expect(notes[0].reason).toBe(reason);
    expect(notes[0].modelName).toBe('Backup · Codex');
    vi.setSystemTime(NOW + 108_000);
    expect(notes[0].reason).toBe(reason);
  });

  it('reads the kind and scope from the cooldown that was actually recorded', async () => {
    recordRouteSourceFailure(SCOPE, AGY, 'model', { now: NOW });
    vi.setSystemTime(NOW + 78_000);
    const { notes } = await send();
    expect(notes[0].reason).toContain('模型失败 · 模型范围');
    expect(notes[0].reason).toContain('102 秒');
  });

  it('stays on the preferred source once the cooldown has just expired', async () => {
    failFirstSession();
    vi.setSystemTime(NOW + 120_000);
    const { result, notes } = await send();
    expect(result.switched).toBe(false);
    expect(notes).toEqual([]);
  });

  it.each([
    ['no healthy alternative', { backupAvailable: false }],
    ['automatic switching off', { autoSwitch: false }],
  ] as const)('writes no switch note with %s', async (_name, scenario) => {
    failFirstSession();
    vi.setSystemTime(NOW + 78_000);
    const { result, notes } = await send(scenario);
    expect(result.switched).toBe(false);
    expect(notes).toEqual([]);
  });

  it.each([
    ['unavailable without a cooldown', { preferredAvailable: false }, false],
    ['unavailable while cooling', { preferredAvailable: false }, true],
    ['out of quota while cooling', { preferredExhausted: true }, true],
  ] as const)('keeps the generic explanation when the source is %s', async (_name, scenario, cooling) => {
    if (cooling) failFirstSession();
    vi.setSystemTime(NOW + 78_000);
    const { result, notes } = await send(scenario);
    expect(result.switched).toBe(true);
    expect(notes[0].reason).toBe(`Gemini Neon · ${PRIVATE_LABEL} → 当前来源暂不可用或配额已满，发前自动切换`);
  });
});
