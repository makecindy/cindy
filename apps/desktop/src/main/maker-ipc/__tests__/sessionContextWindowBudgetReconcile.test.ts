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

  it('compares against the buddy default when no task-level value was ever saved', async () => {
    const contextWindowBudgetChangesEffectiveWindow = vi.fn(() => true);
    h.applyRuntimeSetModelChange.mockResolvedValue({ status: 'applied' });
    const { sessionContextWindowBudgetApplier: applier } = reconcileWith({
      contextWindowBudgetChangesEffectiveWindow,
      readBotContextWindowBudget: async () => 50_000,
      readStoredSessionContextWindowBudget: async () => 200_000,
    });

    await applier('task-1', { previous: null, next: 200_000 });
    expect(contextWindowBudgetChangesEffectiveWindow).toHaveBeenCalledWith(expect.objectContaining({ previous: 50_000, next: 200_000 }));
  });

  it('forces a rebuild when a buddy default is set for the first time', async () => {
    const contextWindowBudgetChangesEffectiveWindow = vi.fn(() => true);
    h.applyRuntimeSetModelChange.mockResolvedValue({ status: 'applied' });
    const { sessionContextWindowBudgetApplier: applier } = reconcileWith({
      contextWindowBudgetChangesEffectiveWindow,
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
    if (intentPending) registerPending('task-1', { previous: null, source: 'session' });

    h.applyRuntimeSetModelChange.mockImplementation(async () => ({ status: 'applied' as const }));
    const { replayPendingSessionContextWindowBudgetUnderLock: replay } = reconcileWith({});

    const before = vi.fn();
    await replay('task-1', before);
    expect(h.applyRuntimeSetModelChange).toHaveBeenCalledTimes(expectedReconciles);
    expect(before).toHaveBeenCalledTimes(expectedReconciles);
  });

  it('replays with the intent\u2019s own previous value, not the buddy value saved since', async () => {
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
