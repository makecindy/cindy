import { describe, expect, it, vi } from 'vitest';
import type { SessionContextWindowBounds } from '../../../shared/sessionContextWindowBounds.js';
import { createSessionControlService, type SessionControlServiceDeps } from '../sessionControlService.js';
import {
  projectSessionContextWindow,
  resolveSessionContextWindowBudget,
  type SessionContextWindowSource,
} from '../sessionContextWindowControl.js';

function bounds(defaultWindow: number, maxWindow: number | null, extra: Partial<SessionContextWindowBounds> = {}): SessionContextWindowBounds {
  return {
    providerId: 'anthropic',
    defaultWindow,
    maxWindow,
    modelLimit: null,
    budget: null,
    budgetCustomized: false,
    defaultEffectiveWindow: defaultWindow,
    maxEffectiveWindow: maxWindow,
    effectiveWindowsReported: true,
    ...extra,
  };
}

function source(b: SessionContextWindowBounds | null, agent: 'claude-code' | 'codex' | 'pi' = 'claude-code'): SessionContextWindowSource {
  return { agent, providerId: b?.providerId ?? null, modelId: 'model-1', bounds: b, compactionPercent: 80 };
}

describe('projectSessionContextWindow', () => {
  it('offers the same presets as the context ring for a Claude 1M route', () => {
    const view = projectSessionContextWindow(source(bounds(400_000, 1_000_000)));
    expect(view).toMatchObject({ available: true, currentWindow: 400_000, defaultWindow: 400_000, maxWindow: 1_000_000, customized: false, compactionPercent: 80 });
    expect(view.options).toEqual([
      { tokens: 400_000, kind: 'default', percent: 40 },
      { tokens: 700_000, kind: 'percent', percent: 70 },
      { tokens: 1_000_000, kind: 'percent', percent: 100 },
    ]);
  });

  it('offers 272K / 525K / 1.05M for a GPT route', () => {
    const view = projectSessionContextWindow(source(bounds(272_000, 1_050_000, { providerId: 'openai' }), 'codex'));
    expect(view.options.map((option) => option.tokens)).toEqual([272_000, 525_000, 1_050_000]);
  });

  it('reports a saved budget as the current window and clamps it to the ceiling', () => {
    const view = projectSessionContextWindow(source(bounds(400_000, 1_000_000, { budget: 1_200_000, budgetCustomized: true })));
    expect(view.currentWindow).toBe(1_000_000);
    expect(view.customized).toBe(true);
  });

  it('keeps an older host that does not report effective windows on tighten-only presets', () => {
    const view = projectSessionContextWindow(source(bounds(400_000, null, {
      effectiveWindowsReported: false, defaultEffectiveWindow: null, maxEffectiveWindow: null,
    })));
    expect(view.maxWindow).toBe(400_000);
    expect(view.options.every((option) => option.tokens <= 400_000)).toBe(true);
  });

  it('is unavailable without bounds', () => {
    expect(projectSessionContextWindow(source(null))).toMatchObject({ available: false, options: [], currentWindow: null });
  });
});

describe('resolveSessionContextWindowBudget', () => {
  const view = projectSessionContextWindow(source(bounds(400_000, 1_000_000)));

  it('maps default and the default-sized value to null, like choosing 模型默认 in the ring', () => {
    expect(resolveSessionContextWindowBudget(view, 'default')).toEqual({ ok: true, budget: null });
    expect(resolveSessionContextWindowBudget(view, 400_000)).toEqual({ ok: true, budget: null });
  });

  it('maps max to the ceiling and accepts values inside it', () => {
    expect(resolveSessionContextWindowBudget(view, 'max')).toEqual({ ok: true, budget: 1_000_000 });
    expect(resolveSessionContextWindowBudget(view, 700_000)).toEqual({ ok: true, budget: 700_000 });
    expect(resolveSessionContextWindowBudget(view, 200_000)).toEqual({ ok: true, budget: 200_000 });
  });

  it('rejects values above the ceiling or outside the valid range instead of clamping', () => {
    expect(resolveSessionContextWindowBudget(view, 1_500_000).ok).toBe(false);
    expect(resolveSessionContextWindowBudget(view, 999).ok).toBe(false);
    expect(resolveSessionContextWindowBudget(view, 1234.5).ok).toBe(false);
  });

  it('only allows restoring the default when the route has no reliable bounds', () => {
    const unknown = projectSessionContextWindow(source(null));
    expect(resolveSessionContextWindowBudget(unknown, 'default')).toEqual({ ok: true, budget: null });
    expect(resolveSessionContextWindowBudget(unknown, 500_000).ok).toBe(false);
  });
});

function service(overrides: Partial<SessionControlServiceDeps> = {}) {
  let stored: SessionContextWindowBounds = bounds(400_000, 1_000_000);
  const commit = vi.fn(async ({ budget, beforeMutation }: { sessionId: string; budget: number | null; beforeMutation: () => Promise<void> }) => {
    await beforeMutation();
    stored = { ...stored, budget, budgetCustomized: budget !== null };
  });
  const detach = vi.fn(async () => true);
  let generation = 3;
  const profile = { agentKind: 'claude-code' as const, model: 'model-1', providerId: 'anthropic', effort: null, fastMode: false };
  const deps = {
    sessionExists: async (id: string) => id !== 'missing',
    isPluginEngineTask: async (id: string) => id === 'acp',
    getLiveSession: () => null,
    getSessionRuntimeDetails: async () => ({ runtimeGeneration: generation, effectiveProfile: profile, baselineProfile: profile, pendingMutation: null }),
    readSessionContextWindow: async () => source(stored),
    commitSessionContextWindowBudget: commit,
    detachSessionModelGroup: detach,
    ...overrides,
  } as unknown as SessionControlServiceDeps;
  return { svc: createSessionControlService(deps), commit, detach, bump: () => { generation += 1; } };
}

describe('session control service: context window', () => {
  it('writes through the shared commit path and returns the refreshed view', async () => {
    const { svc, commit } = service();
    const result = await svc.setSessionContextWindow({ targetSessionId: 't', window: 'max' });
    expect(commit).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 't', budget: 1_000_000 }));
    expect(result).toMatchObject({ ok: true, changed: true, effectiveBoundary: 'next_send', contextWindow: { currentWindow: 1_000_000, customized: true } });
  });

  it('does not write when the requested window is already in effect', async () => {
    const { svc, commit } = service();
    const result = await svc.setSessionContextWindow({ targetSessionId: 't', window: 'default' });
    expect(commit).not.toHaveBeenCalled();
    expect(result).toMatchObject({ ok: true, changed: false });
  });

  it('runs the caller guard before writing and stops when it fails', async () => {
    const { svc, commit } = service();
    const beforeMutation = vi.fn(async () => { throw new Error('revoked'); });
    await expect(svc.setSessionContextWindow({ targetSessionId: 't', window: 700_000, beforeMutation })).rejects.toThrow('revoked');
    expect(commit).not.toHaveBeenCalled();
  });

  it('rejects out-of-range values, plugin-engine tasks, missing tasks and routes without a window', async () => {
    const { svc } = service();
    expect(await svc.setSessionContextWindow({ targetSessionId: 't', window: 5_000_000 })).toMatchObject({ ok: false, errorCode: 'INVALID_ARGS' });
    expect(await svc.getSessionContextWindow({ targetSessionId: 'acp' })).toMatchObject({ ok: false, errorCode: 'UNSUPPORTED_CAPABILITY' });
    expect(await svc.getSessionContextWindow({ targetSessionId: 'missing' })).toMatchObject({ ok: false, errorCode: 'NOT_FOUND' });
    const unresolved = service({ readSessionContextWindow: async () => null }).svc;
    expect(await unresolved.getSessionContextWindow({ targetSessionId: 't' })).toMatchObject({ ok: false, errorCode: 'UNSUPPORTED_CAPABILITY' });
  });
});

describe('session control service: leaving smart routing (model_group=null)', () => {
  it('detaches through the shared unbind path and reports the runtime', async () => {
    const { svc, detach } = service();
    const result = await svc.setSessionRuntime({ targetSessionId: 't', expectedGeneration: 3, patch: { modelGroup: null } });
    expect(detach).toHaveBeenCalledWith('t');
    expect(result).toMatchObject({ ok: true, status: 'applied', generation: 3, detached: true });
  });

  it('must be sent alone and honors the generation check', async () => {
    const { svc, detach, bump } = service();
    expect(await svc.setSessionRuntime({ targetSessionId: 't', expectedGeneration: 3, patch: { modelGroup: null, effort: 'high' } }))
      .toMatchObject({ ok: false, errorCode: 'INVALID_ARGS' });
    bump();
    expect(await svc.setSessionRuntime({ targetSessionId: 't', expectedGeneration: 3, patch: { modelGroup: null } }))
      .toMatchObject({ ok: false, errorCode: 'CONFLICT' });
    expect(detach).not.toHaveBeenCalled();
  });
});
