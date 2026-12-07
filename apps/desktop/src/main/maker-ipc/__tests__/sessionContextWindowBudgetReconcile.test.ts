/**
 * The context window budget reconcile, applier and replay (sessionContextWindowBudgetReconcile.ts,
 * moved verbatim out of register.ts; the desktop and the Node Host bind the same factory).
 * - Rule: a budget is recorded as applied only once a rebuild reached the live runtime; an intent stays
 *   until it is applied, already applied, or the runtime is gone; a budget merged into a pending route
 *   switch keeps its intent; the send boundary replays only an owed intent.
 * - Moved here from makerEventHotPathOrdering.test.ts, which ran the same cases on a slice of
 *   register.ts's text; they now run the factory itself. Each case keeps its assertions.
 * - Tier: unit; the database read, the route store, the catalog and the runtime rebuild are faked.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  applyRuntimeSetModelChange: vi.fn(),
  sessionRow: { agentKind: 'cc' as string, model: 'grok-4.6', providerId: 'xd' } as {
    agentKind: string; model: string; providerId: string; agentDeviceId?: string | null; remoteHostId?: string | null;
  },
}));
vi.mock('../../localDb/client/current.js', () => ({
  getDbClient: () => ({
    drizzle: {
      select: () => ({
        from: () => ({ where: () => ({ limit: async () => [h.sessionRow] }) }),
      }),
    },
  }),
}));
vi.mock('../../maker-host/session-provider-store.js', () => ({ getSessionProvider: () => 'xd' }));
vi.mock('../../maker-host/active-catalog.js', () => ({ getActiveCatalog: () => ({}) }));
vi.mock('../runtimeSetModel.js', () => ({ applyRuntimeSetModelChange: h.applyRuntimeSetModelChange }));

import { createSessionContextWindowBudgetReconcile, type SessionContextWindowBudgetReconcilePorts } from '../sessionContextWindowBudgetReconcile.js';
import {
  pendingSessionContextWindowBudgetIntents,
  pendingSessionContextWindowBudgetReconciles,
  registerPendingSessionContextWindowBudget,
} from '../sessionContextWindowBudgetState.js';
import {
  appliedContextWindowBudgets as applied,
  pendingSessionContextWindowBudgetIntents as pendingIntents,
  pendingSessionContextWindowBudgetReconciles as pending,
  registerPendingSessionContextWindowBudget as registerPending,
} from '../sessionContextWindowBudgetState.js';

afterEach(() => {
  applied.clear();
  pending.clear();
  pendingIntents.clear();
  h.applyRuntimeSetModelChange.mockReset();
  h.sessionRow = { agentKind: 'cc', model: 'grok-4.6', providerId: 'xd' };
});

const reconcileWith = (overrides: Partial<SessionContextWindowBudgetReconcilePorts>) => createSessionContextWindowBudgetReconcile({
  getMakerIfReady: () => ({ getSession: () => ({ model: 'grok-4.6' }) }) as never,
  readStoredSessionContextWindowBudget: async () => 300_000,
  contextWindowBudgetChangesEffectiveWindow: () => true,
  getPendingCredentialSwitchTarget: () => undefined,
  registerPendingCredentialSwitchForSession: vi.fn(async () => {}),
  runtimeMutationDeps: () => ({}) as never,
  log: { debug: vi.fn(), info: vi.fn() },
  ...overrides,
});

describe('session context window budget reconciler', () => {
  // #15984: the route of an engine on another computer may exist only in that computer's catalog,
  // so the effective-window check must know the executor settles the saved value.
  it.each([
    ['another computer', { agentDeviceId: 'device-b' }, true],
    ['this computer', {}, false],
    ['an SSH host', { agentDeviceId: 'device-b', remoteHostId: 'ssh-1' }, false],
  ] as const)('tells the effective-window check whether an engine on %s settles the budget', async (_label, row, settledElsewhere) => {
    h.sessionRow = { ...h.sessionRow, ...row };
    h.applyRuntimeSetModelChange.mockImplementation(async () => ({ status: 'applied' as const }));
    const contextWindowBudgetChangesEffectiveWindow = vi.fn(() => true);
    const { sessionContextWindowBudgetApplier } = reconcileWith({ contextWindowBudgetChangesEffectiveWindow });

    await sessionContextWindowBudgetApplier('task-1', { previous: 400_000, next: 300_000 });
    expect(contextWindowBudgetChangesEffectiveWindow).toHaveBeenCalledWith(expect.objectContaining({
      previous: 400_000, next: 300_000, settledElsewhere,
    }));
    expect(h.applyRuntimeSetModelChange).toHaveBeenCalledOnce();
  });

  it.each([
    ['applied', true],
    ['deferred', false],
  ] as const)('records the applied budget only after %s reaches the live session', async (status, recorded) => {
    // 回合中登记的重建会返回 deferred（只挂了 pending）。这时若就记 dedup，之后的同值
    // 对账全被挡掉；而 pending 又可能被「重选当前模型」清掉（SET_MODEL 成功路径会
    // agentSwitchPending.clear），预算就永久不生效（Greptile P1，2026-10-24）。
    h.applyRuntimeSetModelChange.mockImplementation(async () => ({ status }));
    const { sessionContextWindowBudgetApplier } = reconcileWith({});

    await sessionContextWindowBudgetApplier('task-1', { previous: null, next: 300_000 });
    expect(h.applyRuntimeSetModelChange).toHaveBeenCalledOnce();
    if (recorded) expect(applied.get('task-1')).toBe(300_000);
    else expect(applied.has('task-1')).toBe(false);
    // 意图集合才是重放的唯一开关：deferred 留下，applied 清掉。
    if (recorded) expect(pending.has('task-1')).toBe(false);
    else expect(pending.has('task-1')).toBe(true);
  });

  it('keeps a pending rebuild intent when a later save collapses to the same window', async () => {
    // 实例 300K、模型级上限 500K：回合中先存 500K（有效窗口 300K→500K），再存 600K
    // （两个保存值都收敛到 500K，判为「没变」）。此时**不能**清意图：实例还是 300K，
    // 一旦 pending 被取消就永久不生效（Greptile P1，2026-10-24）。
    const { sessionContextWindowBudgetApplier: applier } = reconcileWith({
      readStoredSessionContextWindowBudget: async () => 600_000,
      // 第一次：300K→500K 变了；第二次：500K→500K 没变。
      contextWindowBudgetChangesEffectiveWindow: vi.fn()
        .mockReturnValueOnce(true)
        .mockReturnValueOnce(false),
      getPendingCredentialSwitchTarget: () => ({ model: 'grok-4.6', providerId: 'xd' }),
    });

    await applier('task-1', { previous: null, next: 600_000 });
    expect(pending.has('task-1')).toBe(true);
    await applier('task-1', { previous: 500_000, next: 600_000 });
    expect(pending.has('task-1')).toBe(true);
    expect(applied.has('task-1')).toBe(false);
  });

  it('keeps the budget intent when it merges into an already pending route switch', async () => {
    // 已有待处理的模型/来源切换时，改预算只补 forceSessionRebuild 后返回。用户随后重选
    // 当前模型 → SET_MODEL 清掉那条 pending → 没人再应用预算（Greptile P1，2026-10-24）。
    const registerPendingCredentialSwitchForSession = vi.fn(async () => {});
    const { sessionContextWindowBudgetApplier: applier } = reconcileWith({
      getPendingCredentialSwitchTarget: () => ({ model: 'grok-4.6', providerId: 'xd' }),
      registerPendingCredentialSwitchForSession,
    });

    await applier('task-1', { previous: null, next: 300_000 });
    // 合并不重建：不记 dedup，但意图必须留下，等发送边界重放。
    expect(registerPendingCredentialSwitchForSession).toHaveBeenCalledOnce();
    expect(applied.has('task-1')).toBe(false);
    expect(pending.has('task-1')).toBe(true);
  });

  it('compares against the buddy default when no task-level value was ever saved', async () => {
    // 伙伴默认 50K（活实例就是 50K），用户在任务里存了 200K —— 而模型默认窗口也是 200K。
    // 拿 previous=null 去比较会把两者都当成「模型默认」，判为没变 → 保存后永不生效。
    const contextWindowBudgetChangesEffectiveWindow = vi.fn(() => true);
    h.applyRuntimeSetModelChange.mockResolvedValue({ status: 'applied' });
    const { sessionContextWindowBudgetApplier: applier } = reconcileWith({
      contextWindowBudgetChangesEffectiveWindow,
      readBotContextWindowBudget: async () => 50_000,
      // 对账用的是偏好文件里的当下值，不是入参里的 next。
      readStoredSessionContextWindowBudget: async () => 200_000,
    });

    await applier('task-1', { previous: null, next: 200_000 });
    expect(contextWindowBudgetChangesEffectiveWindow).toHaveBeenCalledWith(expect.objectContaining({ previous: 50_000, next: 200_000 }));
  });

  it('forces a rebuild when a buddy default is set for the first time', async () => {
    // 伙伴首次设 50K：previous 是旧伙伴值（null），活实例之所以会变正是因为它就要从
    // 模型默认 200K 换成 50K。若把它也替换成「当下伙伴默认」，两边都成了 50K，
    // 判成没变 → 不重建、不登记意图，delegation 任务永远停在旧窗口（Greptile P1）。
    const contextWindowBudgetChangesEffectiveWindow = vi.fn(() => true);
    h.applyRuntimeSetModelChange.mockResolvedValue({ status: 'applied' });
    const { sessionContextWindowBudgetApplier: applier } = reconcileWith({
      contextWindowBudgetChangesEffectiveWindow,
      // 落库后的当下伙伴默认就是 50K（有效读取器在这里返回它）。
      readBotContextWindowBudget: async () => 50_000,
      readStoredSessionContextWindowBudget: async () => 50_000,
    });

    await applier('task-1', { previous: null, next: 50_000, source: 'bot' });
    expect(contextWindowBudgetChangesEffectiveWindow).toHaveBeenCalledWith(
      expect.objectContaining({ previous: null, next: 50_000 }),
    );
  });

  it.each([
    ['replays at the send boundary when an intent is pending', true, 1],
  ] as const)('replay gate: %s', async (_label, intentPending, expectedReconciles) => {
    // 任务启动时 create opts 已带上偏好预算（applySessionContextWindowBudgetToCreateOpts），
    // 此时 dedup 还没有条目 —— 若按「dedup 缺失」重放，首条直发会把刚配置好的实例再关一次
    // （Greptile P2，2026-10-24）。执行真实的 replay 函数，而不是断言源码文本。
    if (intentPending) registerPending('task-1', { previous: null, source: 'session' });
    h.applyRuntimeSetModelChange.mockImplementation(async () => ({ status: 'applied' as const }));
    const { replayPendingSessionContextWindowBudgetUnderLock: replay } = reconcileWith({});

    const before = vi.fn();
    await replay('task-1', before);
    expect(h.applyRuntimeSetModelChange).toHaveBeenCalledTimes(expectedReconciles);
    expect(before).toHaveBeenCalledTimes(expectedReconciles);
  });

  it('replays with the intent\u2019s own previous value, not the buddy value saved since', async () => {
    // 回合中登记了意图（旧任务级 300K），之后伙伴默认被改成 50K 并落库。
    // 发送边界重放若用当下伙伴值当 previous，两边都成 50K → 判「没变」→ 跳过重建，
    // 活实例永远停在旧窗口（Greptile P1）。
    const contextWindowBudgetChangesEffectiveWindow = vi.fn(() => true);
    h.applyRuntimeSetModelChange.mockResolvedValue({ status: 'applied' });
    const { replayPendingSessionContextWindowBudgetUnderLock: replay } = reconcileWith({
      contextWindowBudgetChangesEffectiveWindow,
      readBotContextWindowBudget: async () => 50_000,
      readStoredSessionContextWindowBudget: async () => 50_000,
    });
    registerPending('task-1', { previous: 300_000, source: 'session' });

    await replay('task-1');
    expect(contextWindowBudgetChangesEffectiveWindow).toHaveBeenCalledWith(
      expect.objectContaining({ previous: 300_000, next: 50_000 }),
    );
  });

  it('deleting the owed session also clears its intent (Greptile P2, 2026-12-01)', () => {
    registerPendingSessionContextWindowBudget('task-closed', { previous: 100_000, source: 'bot' });
    expect(pendingSessionContextWindowBudgetIntents.get('task-closed')).toBeDefined();

    pendingSessionContextWindowBudgetReconciles.delete('task-closed');

    expect(pendingSessionContextWindowBudgetIntents.get('task-closed')).toBeUndefined();
  });

  it('skips plugin-engine tasks without coercing them into claude-code', async () => {
    h.sessionRow = { agentKind: 'acp', model: 'gemini-4-neon', providerId: 'acp-plugin:antigravity:agy' };
    const checkEffectiveWindow = vi.fn(() => true);
    const { sessionContextWindowBudgetApplier } = reconcileWith({
      contextWindowBudgetChangesEffectiveWindow: checkEffectiveWindow,
    });

    await sessionContextWindowBudgetApplier('task-acp', { previous: null, next: 300_000 });
    expect(checkEffectiveWindow).not.toHaveBeenCalled();
    expect(h.applyRuntimeSetModelChange).not.toHaveBeenCalled();
  });
});
