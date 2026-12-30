import { afterEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  applyRuntimeSetModelChange: vi.fn(),
  accessCatalog: { providers: [{ id: 'openai', models: { codex: [{ id: 'gpt-6.3-astra' }] } }] },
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
vi.mock('../../maker-host/active-catalog.js', () => ({ getActiveCatalog: () => ({ providers: [] }) }));
vi.mock('../../maker-host/subscriptionPoolCatalog.desktop.js', () => ({
  getDesktopProviderModelAccessCatalog: () => h.accessCatalog,
}));
vi.mock('../runtimeSetModel.js', () => ({ applyRuntimeSetModelChange: h.applyRuntimeSetModelChange }));

import { createSessionContextWindowBudgetReconcile, type SessionContextWindowBudgetReconcilePorts } from '../sessionContextWindowBudgetReconcile.js';
import { appliedContextWindowBudgets as applied, pendingSessionContextWindowBudgetReconciles as pending } from '../sessionContextWindowBudgetState.js';

afterEach(() => {
  applied.clear();
  pending.clear();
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
    h.applyRuntimeSetModelChange.mockImplementation(async () => ({ status }));
    const { sessionContextWindowBudgetApplier } = reconcileWith({});

    await sessionContextWindowBudgetApplier('task-1', { previous: null, next: 300_000 });
    expect(h.applyRuntimeSetModelChange).toHaveBeenCalledOnce();
    if (recorded) expect(applied.get('task-1')).toBe(300_000);
    else expect(applied.has('task-1')).toBe(false);
    if (recorded) expect(pending.has('task-1')).toBe(false);
    else expect(pending.has('task-1')).toBe(true);
  });

  it('keeps a pending rebuild intent when a later save collapses to the same window', async () => {
    const { sessionContextWindowBudgetApplier: applier } = reconcileWith({
      readStoredSessionContextWindowBudget: async () => 600_000,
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
    const registerPendingCredentialSwitchForSession = vi.fn(async () => {});
    const { sessionContextWindowBudgetApplier: applier } = reconcileWith({
      getPendingCredentialSwitchTarget: () => ({ model: 'grok-4.6', providerId: 'xd' }),
      registerPendingCredentialSwitchForSession,
    });

    await applier('task-1', { previous: null, next: 300_000 });
    expect(registerPendingCredentialSwitchForSession).toHaveBeenCalledOnce();
    expect(applied.has('task-1')).toBe(false);
    expect(pending.has('task-1')).toBe(true);
  });

  it.each([
    ['no boundary replay without a pending intent', false, 0],
    ['replays at the send boundary when an intent is pending', true, 1],
  ] as const)('replay gate: %s', async (_label, intentPending, expectedReconciles) => {
    if (intentPending) pending.add('task-1');
    h.applyRuntimeSetModelChange.mockImplementation(async () => ({ status: 'applied' as const }));
    const { replayPendingSessionContextWindowBudgetUnderLock: replay } = reconcileWith({});

    const before = vi.fn();
    await replay('task-1', before);
    expect(h.applyRuntimeSetModelChange).toHaveBeenCalledTimes(expectedReconciles);
    expect(before).toHaveBeenCalledTimes(expectedReconciles);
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

  it('passes the subscription-pool-projected access catalog to the effective-window check', async () => {
    h.sessionRow = { agentKind: 'codex', model: 'gpt-6.3-astra', providerId: 'openai' };
    h.applyRuntimeSetModelChange.mockImplementation(async () => ({ status: 'applied' as const }));
    const checkEffectiveWindow = vi.fn(() => true);
    const { sessionContextWindowBudgetApplier } = reconcileWith({
      contextWindowBudgetChangesEffectiveWindow: checkEffectiveWindow,
    });

    await sessionContextWindowBudgetApplier('task-pool', { previous: 436_000, next: 218_000 });
    expect(checkEffectiveWindow).toHaveBeenCalledWith(expect.objectContaining({
      catalog: h.accessCatalog,
      agent: 'codex',
      modelId: 'gpt-6.3-astra',
    }));
  });
});
