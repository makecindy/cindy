import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  normalizeSessionContextWindowBounds,
  type SessionContextWindowBounds,
} from '../../../shared/sessionContextWindowBounds.js';
import { resolveContextWindowBudgetTiers } from '../../../shared/sessionContextWindowBudget.js';
import { createSessionContextBudget } from '../../maker-host/sessionContextBudgetCore.js';
import { __testing, resetModelContextLimits, writeModelCompactionWithRefresh, writeModelContextLimit } from '../../maker-host/model-context-limit-store.js';
import { configureOwnerContext } from '../../ownerContext.js';
import { createSessionControlService, type SessionControlServiceDeps } from '../sessionControlService.js';
import { createModelGroupHandlers } from '../../model-groups/handlersCore.js';
import {
  projectSessionContextWindow,
  resolveRemoteSessionContextWindowBounds,
  resolveRequestedSessionContextWindowProviderId,
  resolveSessionContextWindowBoundsAcrossCatalogs,
  resolveSessionContextWindowBudget,
  resolveSessionContextWindowCompactionPercent,
  type SessionContextWindowSource,
} from '../sessionContextWindowControl.js';

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-context-window-control-'));

beforeEach(() => {
  configureOwnerContext({
    read: () => ({ dataOwnerId: null, generation: 1, boundaryPending: false }),
    fallbackBaseDir: () => tempRoot,
  });
  __testing.invalidate();
  resetModelContextLimits();
});

afterAll(() => {
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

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

  it('reports the running window when this computer cannot resolve the route', () => {
    const remote: SessionContextWindowBounds = {
      providerId: null, defaultWindow: null, maxWindow: null, modelLimit: null, budget: 1_000_000, budgetCustomized: true,
      defaultEffectiveWindow: null, maxEffectiveWindow: null, effectiveWindowsReported: true,
    };
    expect(projectSessionContextWindow({ ...source(remote), runtimeWindow: 800_000 }))
      .toMatchObject({ available: false, currentWindow: 800_000, budget: 1_000_000, customized: true });
    expect(projectSessionContextWindow(source(remote)).currentWindow).toBe(1_000_000);
    expect(projectSessionContextWindow({ ...source(remote), runtimeWindow: 0 }).currentWindow).toBe(1_000_000);
  });

  it('keeps the selected tier when this computer resolves the route', () => {
    const view = projectSessionContextWindow({
      ...source(bounds(400_000, 1_000_000, { budget: 700_000, budgetCustomized: true })), runtimeWindow: 400_000,
    });
    expect(view.currentWindow).toBe(700_000);
  });
});

describe('resolveSessionContextWindowBudget', () => {
  const view = projectSessionContextWindow(source(bounds(400_000, 1_000_000)));

  it('maps default and the default-sized value to null, like choosing 模型默认 in the ring', () => {
    expect(resolveSessionContextWindowBudget(view, 'default')).toEqual({ ok: true, budget: null });
    expect(resolveSessionContextWindowBudget(view, 400_000)).toEqual({ ok: true, budget: null });
  });

  it('accepts a model default above the ceiling without writing an oversized explicit budget', () => {
    const limited = projectSessionContextWindow(source(bounds(1_000_000, 200_000)));
    expect(limited).toMatchObject({ defaultWindow: 1_000_000, maxWindow: 200_000 });
    expect(resolveSessionContextWindowBudget(limited, 1_000_000)).toEqual({ ok: true, budget: null });
    expect(resolveSessionContextWindowBudget(limited, 900_000).ok).toBe(false);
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
  const afterGuard = vi.fn();
  const detach = vi.fn(async (_sessionId: string, guard: () => Promise<void>) => {
    await guard();
    afterGuard();
    return true;
  });
  let generation = 3;
  const profile = { agentKind: 'claude-code' as const, model: 'model-1', providerId: 'anthropic', effort: null, fastMode: false };
  const setSessionRuntime = vi.fn(async ({ targetSessionId, patch }: { targetSessionId: string; patch: { model?: string } }) => ({
    ok: true as const,
    status: 'applied' as const,
    generation,
    effectiveProfile: {
      ...profile,
      agentKind: targetSessionId === 'acp' ? ('acp' as const) : profile.agentKind,
      model: patch.model ?? profile.model,
    },
    pendingMutation: null,
  }));
  const deps = {
    sessionExists: async (id: string) => id !== 'missing',
    isPluginEngineTask: async (id: string) => id === 'acp',
    getLiveSession: () => null,
    readQueueBlock: async () => undefined,
    getSessionRuntimeDetails: async (id: string) => {
      const effective = id === 'acp' ? { ...profile, agentKind: 'acp', providerId: 'plugin-engine:fixture' } : profile;
      return { runtimeGeneration: generation, effectiveProfile: effective, baselineProfile: effective, pendingMutation: null };
    },
    setSessionRuntime,
    readSessionContextWindow: async () => source(stored),
    commitSessionContextWindowBudget: commit,
    detachSessionModelGroup: detach,
    ...overrides,
  } as unknown as SessionControlServiceDeps;
  return { svc: createSessionControlService(deps), commit, detach, setSessionRuntime, afterGuard, bump: () => { generation += 1; } };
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

  it('reads the live engine window for the view', async () => {
    const remote: SessionContextWindowBounds = {
      providerId: null, defaultWindow: null, maxWindow: null, modelLimit: null, budget: 1_000_000, budgetCustomized: true,
      defaultEffectiveWindow: null, maxEffectiveWindow: null, effectiveWindowsReported: true,
    };
    const { svc } = service({
      readSessionContextWindow: async () => source(remote),
      getLiveSession: (() => ({ getUsageSnapshot: () => ({ contextWindow: 1_000_000 }) })) as never,
    });
    expect(await svc.getSessionContextWindow({ targetSessionId: 't' }))
      .toMatchObject({ ok: true, contextWindow: { available: false, currentWindow: 1_000_000 } });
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
    expect(detach).toHaveBeenCalledWith('t', expect.any(Function));
    expect(result).toMatchObject({ ok: true, status: 'applied', generation: 3, detached: true });
  });

  it('must be sent alone and honors the generation check', async () => {
    const { svc, afterGuard, bump } = service();
    expect(await svc.setSessionRuntime({ targetSessionId: 't', expectedGeneration: 3, patch: { modelGroup: null, effort: 'high' } }))
      .toMatchObject({ ok: false, errorCode: 'INVALID_ARGS' });
    bump();
    expect(await svc.setSessionRuntime({ targetSessionId: 't', expectedGeneration: 3, patch: { modelGroup: null } }))
      .toMatchObject({ ok: false, errorCode: 'CONFLICT' });
    expect(afterGuard).not.toHaveBeenCalled();
  });

  it('detaches an ACP task, delegates ordinary runtime changes, and keeps builtinSourceOnly blocked', async () => {
    const { svc, detach, setSessionRuntime } = service();
    const targetSessionId = 'acp';
    expect(await svc.setSessionRuntime({ targetSessionId, expectedGeneration: 3, patch: { modelGroup: null } }))
      .toMatchObject({ ok: true, detached: true, effectiveProfile: { agentKind: 'acp', model: 'model-1', providerId: 'plugin-engine:fixture' } });
    expect(await svc.setSessionRuntime({ targetSessionId, expectedGeneration: 3, builtinSourceOnly: true, patch: { model: 'different' } }))
      .toMatchObject({ ok: false, errorCode: 'UNSUPPORTED_CAPABILITY' });
    expect(setSessionRuntime).not.toHaveBeenCalled();
    expect(await svc.setSessionRuntime({ targetSessionId, expectedGeneration: 3, patch: { model: 'different' } }))
      .toMatchObject({ ok: true, status: 'applied', effectiveProfile: { agentKind: 'acp', model: 'different' } });
    expect(setSessionRuntime).toHaveBeenCalledTimes(1);
    expect(detach).toHaveBeenCalledTimes(1);
  });

  it('rechecks authority inside the selection lock before clearing the saved route', async () => {
    let authorized = true;
    const clear = vi.fn();
    const handlers = createModelGroupHandlers({
      readTaskAccount: () => undefined,
      runtime: () => { throw new Error('unexpected route lookup'); },
      routeNotePorts: {} as Parameters<typeof createModelGroupHandlers>[0]['routeNotePorts'],
      isDeviceLink: () => false,
      deviceLinkOrigin: () => undefined,
      readSessionTarget: async () => null,
      withSelectionLock: async (_sessionId, work) => {
        authorized = false;
        return work(() => {});
      },
      cancelDeferredRouteChoice: async (_sessionId, guard) => {
        await guard?.();
        clear();
        return true;
      },
    });
    const { svc } = service({ detachSessionModelGroup: async (sessionId, guard) =>
      (await handlers.unbindSession({ sessionId }, undefined, guard)).unbound });
    await expect(svc.setSessionRuntime({ targetSessionId: 't', expectedGeneration: 3, patch: { modelGroup: null },
      beforeMutation: async () => { if (!authorized) throw new Error('revoked'); },
    })).rejects.toThrow('revoked');
    expect(clear).not.toHaveBeenCalled();
  });
});

describe('resolveSessionContextWindowCompactionPercent', () => {
  const localCatalog = {
    providers: [{
      id: 'local-provider',
      models: { 'claude-code': [{ id: 'local-model' }] },
      routing: { 'claude-code': {} },
    } as never],
  };

  it('reads share-scoped compaction overrides for share sessions and ignores remote device prefs', async () => {
    await writeModelCompactionWithRefresh(
      [{ providerId: 'remote-provider', modelId: 'claude-1m', agentDeviceId: 'share:sh-1' }],
      80,
      async () => {},
      async () => {},
    );
    await writeModelCompactionWithRefresh(
      [{ providerId: 'local-provider', modelId: 'local-model' }],
      70,
      async () => {},
      async () => {},
    );
    expect(resolveSessionContextWindowCompactionPercent({
      agentDeviceId: 'share:sh-1',
      agent: 'claude-code',
      providerId: 'remote-provider',
      modelId: 'claude-1m',
      catalog: { providers: [] },
      settledElsewhere: true,
    })).toBe(80);
    expect(resolveSessionContextWindowCompactionPercent({
      agentDeviceId: 'dev-remote-1',
      agent: 'claude-code',
      providerId: 'remote-provider',
      modelId: 'claude-1m',
      catalog: localCatalog,
      settledElsewhere: true,
    })).toBeNull();
    expect(resolveSessionContextWindowCompactionPercent({
      agentDeviceId: null,
      agent: 'claude-code',
      providerId: 'local-provider',
      modelId: 'local-model',
      catalog: localCatalog,
      settledElsewhere: false,
    })).toBe(70);
    expect(resolveSessionContextWindowCompactionPercent({
      agentDeviceId: null,
      agent: 'claude-code',
      providerId: 'local-provider',
      modelId: 'local-model',
      catalog: { providers: [] },
      settledElsewhere: false,
    })).toBeNull();
  });
});

describe('resolveRemoteSessionContextWindowBounds', () => {
  const remoteProvider = {
    id: 'remote-provider',
    name: 'Remote',
    agents: ['claude-code'] as const,
    connected: true,
    routing: { 'claude-code': {} },
    models: {
      'claude-code': [
        {
          id: 'claude-1m',
          name: 'Claude 1M',
          contextWindow: 400_000,
          contextWindowMax: 1_000_000,
          contextWindowVerified: true,
          efforts: [],
          defaultEffort: null,
        },
      ],
    },
  };

  it('resolves remote/share catalog bounds with chip semantics and persists max budget', async () => {
    for (const agentDeviceId of ['dev-remote-1', 'share:sh-1']) {
      const readCatalog = vi.fn(async () => ({ views: [remoteProvider as never] }));
      let savedBudget: number | null = null;
      const readSource = async (): Promise<SessionContextWindowSource> => {
        const remoteBounds = await resolveRemoteSessionContextWindowBounds({
          agentDeviceId,
          agent: 'claude-code',
          providerId: 'remote-provider',
          modelId: 'claude-1m',
          budget: savedBudget,
          budgetCustomized: savedBudget !== null,
          readCatalog,
        });
        return {
          agent: 'claude-code',
          providerId: 'remote-provider',
          modelId: 'claude-1m',
          bounds: remoteBounds,
          compactionPercent: null,
        };
      };
      const commit = vi.fn(async ({ budget, beforeMutation }: { sessionId: string; budget: number | null; beforeMutation: () => Promise<void> }) => {
        await beforeMutation();
        savedBudget = budget;
      });
      const { svc } = service({
        readSessionContextWindow: readSource,
        commitSessionContextWindowBudget: commit,
      });

      const initial = await svc.getSessionContextWindow({ targetSessionId: 't' });
      expect(readCatalog).toHaveBeenCalledWith(agentDeviceId);
      expect(initial).toMatchObject({
        ok: true,
        contextWindow: {
          available: true,
          defaultWindow: 400_000,
          maxWindow: 1_000_000,
          modelLimit: null,
          compactionPercent: null,
        },
      });
      if (initial.ok) {
        expect(initial.contextWindow.options.map((o) => o.tokens)).toEqual([400_000, 700_000, 1_000_000]);
      }

      const updated = await svc.setSessionContextWindow({ targetSessionId: 't', window: 'max' });
      expect(commit).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 't', budget: 1_000_000 }));
      expect(updated).toMatchObject({
        ok: true,
        changed: true,
        contextWindow: { currentWindow: 1_000_000, budget: 1_000_000, customized: true },
      });
    }
  });

  it('folds share-scoped client model limit into the default window like the context chip', async () => {
    writeModelContextLimit('claude-code', 'remote-provider', 'claude-1m', 600_000, 'share:sh-1');
    const shareBounds = await resolveRemoteSessionContextWindowBounds({
      agentDeviceId: 'share:sh-1',
      agent: 'claude-code',
      providerId: 'remote-provider',
      modelId: 'claude-1m',
      budget: null,
      budgetCustomized: false,
      readCatalog: async () => ({ views: [remoteProvider as never] }),
    });
    const view = projectSessionContextWindow({
      agent: 'claude-code',
      providerId: 'remote-provider',
      modelId: 'claude-1m',
      bounds: shareBounds,
      compactionPercent: null,
    });
    expect(view).toMatchObject({
      available: true,
      defaultWindow: 600_000,
      currentWindow: 600_000,
      maxWindow: 1_000_000,
    });
    expect(view.options.map((option) => ({ tokens: option.tokens, kind: option.kind }))).toEqual([
      { tokens: 600_000, kind: 'default' },
      { tokens: 1_000_000, kind: 'percent' },
    ]);

    for (const agentDeviceId of ['dev-remote-1', 'share:other-1']) {
      const bounds = await resolveRemoteSessionContextWindowBounds({
        agentDeviceId,
        agent: 'claude-code',
        providerId: 'remote-provider',
        modelId: 'claude-1m',
        budget: null,
        budgetCustomized: false,
        readCatalog: async () => ({ views: [remoteProvider as never] }),
      });
      expect(bounds?.defaultWindow).toBe(400_000);
    }
  });

  it('caps a share-scoped default and saved budget at the catalog maximum', async () => {
    writeModelContextLimit('claude-code', 'remote-provider', 'claude-1m', 1_200_000, 'share:sh-1');
    for (const budget of [null, 1_300_000]) {
      const resolved = await resolveRemoteSessionContextWindowBounds({
        agentDeviceId: 'share:sh-1', agent: 'claude-code', providerId: 'remote-provider',
        modelId: 'claude-1m', budget, budgetCustomized: budget !== null,
        readCatalog: async () => ({ views: [remoteProvider as never] }),
      });
      const view = projectSessionContextWindow(source(resolved));
      expect(view).toMatchObject({ defaultWindow: 1_000_000, currentWindow: 1_000_000, maxWindow: 1_000_000 });
      expect(view.options.every((option) => option.tokens <= 1_000_000)).toBe(true);
      expect(resolveSessionContextWindowBudget(view, 'default')).toEqual({ ok: true, budget: null });
      expect(resolveSessionContextWindowBudget(view, 'max')).toEqual({ ok: true, budget: null });
      expect(resolveSessionContextWindowBudget(view, 1_200_000).ok).toBe(false);
    }
  });

  it('respects remote contextWindowOverride using remote mode semantics', async () => {
    const resolved = await resolveRemoteSessionContextWindowBounds({
      agentDeviceId: 'dev-remote-1',
      agent: 'claude-code',
      providerId: 'remote-provider',
      modelId: 'claude-1m',
      budget: null,
      budgetCustomized: false,
      readCatalog: async () => ({
        views: [{
          ...remoteProvider,
          models: {
            'claude-code': [{ ...remoteProvider.models['claude-code'][0], contextWindowOverride: 600_000 }],
          },
        } as never],
      }),
    });
    expect(resolved).toMatchObject({
      providerId: 'remote-provider',
      defaultWindow: 600_000,
      maxWindow: 600_000,
      effectiveWindowsReported: false,
      modelLimit: null,
      defaultEffectiveWindow: null,
      maxEffectiveWindow: null,
    });
  });

  it('fails closed when remote catalog throws or has no unique match and keeps runtimeWindow fallback', async () => {
    const onError = vi.fn();
    const throwingBounds = await resolveRemoteSessionContextWindowBounds({
      agentDeviceId: 'share:sh-offline',
      agent: 'claude-code',
      providerId: 'remote-provider',
      modelId: 'claude-1m',
      budget: 700_000,
      budgetCustomized: true,
      readCatalog: async () => { throw new Error('offline'); },
      onError,
    });
    expect(throwingBounds).toBeNull();
    expect(onError).toHaveBeenCalledTimes(1);

    const unmatchedBounds = await resolveRemoteSessionContextWindowBounds({
      agentDeviceId: 'dev-remote-1',
      agent: 'claude-code',
      providerId: 'remote-provider',
      modelId: 'missing-model',
      budget: null,
      budgetCustomized: false,
      readCatalog: async () => ({ views: [remoteProvider as never] }),
    });
    expect(unmatchedBounds).toBeNull();

    const { svc } = service({
      readSessionContextWindow: async () => ({
        agent: 'claude-code',
        providerId: 'remote-provider',
        modelId: 'claude-1m',
        bounds: throwingBounds,
        compactionPercent: null,
      }),
      getLiveSession: (() => ({ getUsageSnapshot: () => ({ contextWindow: 512_000 }) })) as never,
    });
    const read = await svc.getSessionContextWindow({ targetSessionId: 't' });
    expect(read).toMatchObject({
      ok: true,
      contextWindow: {
        available: false,
        currentWindow: 512_000,
        defaultWindow: null,
        maxWindow: null,
        options: [],
        compactionPercent: null,
      },
    });
    expect(await svc.setSessionContextWindow({ targetSessionId: 't', window: 'max' }))
      .toMatchObject({ ok: false, errorCode: 'INVALID_ARGS' });
  });

  it('preserves stored budget when remote bounds are unavailable so resetting to default commits', async () => {
    let savedBudget: number | null = 700_000;
    const commit = vi.fn(async ({ budget, beforeMutation }: { sessionId: string; budget: number | null; beforeMutation: () => Promise<void> }) => {
      await beforeMutation();
      savedBudget = budget;
    });
    const { svc } = service({
      readSessionContextWindow: async () => {
        const remoteBounds = await resolveRemoteSessionContextWindowBounds({
          agentDeviceId: 'share:sh-offline',
          agent: 'claude-code',
          providerId: 'remote-provider',
          modelId: 'claude-1m',
          budget: savedBudget,
          budgetCustomized: savedBudget !== null,
          readCatalog: async () => { throw new Error('offline'); },
        });
        expect(remoteBounds).toBeNull();
        return {
          agent: 'claude-code',
          providerId: 'remote-provider',
          modelId: 'claude-1m',
          bounds: remoteBounds,
          storedBudget: savedBudget,
          storedBudgetCustomized: savedBudget !== null,
          compactionPercent: null,
        };
      },
      commitSessionContextWindowBudget: commit,
      getLiveSession: (() => ({ getUsageSnapshot: () => ({ contextWindow: 512_000 }) })) as never,
    });

    const before = await svc.getSessionContextWindow({ targetSessionId: 't' });
    expect(before).toMatchObject({
      ok: true,
      contextWindow: {
        available: false,
        currentWindow: 512_000,
        budget: 700_000,
        customized: true,
      },
    });

    const reset = await svc.setSessionContextWindow({ targetSessionId: 't', window: 'default' });
    expect(commit).toHaveBeenCalledTimes(1);
    expect(commit).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 't', budget: null }));
    expect(reset).toMatchObject({
      ok: true,
      changed: true,
      contextWindow: {
        available: false,
        currentWindow: 512_000,
        budget: null,
        customized: false,
      },
    });

    const secondReset = await svc.setSessionContextWindow({ targetSessionId: 't', window: 'default' });
    expect(commit).toHaveBeenCalledTimes(1);
    expect(secondReset).toMatchObject({ ok: true, changed: false });
  });
});

describe('resolveRequestedSessionContextWindowProviderId', () => {
  it('preserves the task live provider when requestedRoute omits providerId for the same saved route', () => {
    expect(resolveRequestedSessionContextWindowProviderId({
      requestedRoute: { agent: 'codex', providerId: null, model: 'gpt-6.3-astra' },
      savedAgent: 'codex',
      savedModel: 'gpt-6.3-astra',
      liveProviderId: 'openai-sub-12345678',
      savedProviderId: null,
    })).toBe('openai-sub-12345678');

    expect(resolveRequestedSessionContextWindowProviderId({
      requestedRoute: { agent: 'codex', providerId: 'xd', model: 'gpt-6.3-astra' },
      savedAgent: 'codex',
      savedModel: 'gpt-6.3-astra',
      liveProviderId: 'openai',
      savedProviderId: 'openai',
    })).toBe('xd');

    expect(resolveRequestedSessionContextWindowProviderId({
      requestedRoute: { agent: 'codex', providerId: null, model: 'other-model' },
      savedAgent: 'codex',
      savedModel: 'gpt-6.3-astra',
      liveProviderId: 'openai',
      savedProviderId: 'openai',
    })).toBeNull();

    expect(resolveRequestedSessionContextWindowProviderId({
      requestedRoute: null,
      savedAgent: 'codex',
      savedModel: 'gpt-6.3-astra',
      liveProviderId: null,
      savedProviderId: 'openai',
    })).toBe('openai');
  });
});

describe('resolveSessionContextWindowBoundsAcrossCatalogs', () => {
  it('resolves subscription-pool OpenAI Codex bounds so the chip matches get_session_context_window at 436K', () => {
    writeModelContextLimit('codex', 'openai', 'gpt-6.3-astra', 436_000);
    const budgetCore = createSessionContextBudget({
      resolveContextProviderId: (_catalog, _agent, providerId) => providerId ?? null,
      readSessionContextWindowBudget: () => 436_000,
      isSubscriptionAccountPoolProvider: (providerId) => providerId === 'openai',
      logger: { warn: vi.fn() },
    });
    const emptyActiveCatalog = {
      providers: [{
        id: 'openai',
        name: 'OpenAI',
        source: 'builtin',
        auth: { method: 'oauth' },
        routing: { codex: {} },
        models: { codex: [] },
      } as never],
    };
    const projectedPoolCatalog = {
      providers: [{
        id: 'openai',
        name: 'OpenAI',
        source: 'builtin',
        auth: { method: 'oauth' },
        routing: { codex: {} },
        models: {
          codex: [{
            id: 'gpt-6.3-astra',
            name: 'GPT-6.3 Astra',
            contextWindow: 272_000,
            contextWindowMax: 1_050_000,
            contextWindowVerified: true,
            efforts: [],
            defaultEffort: null,
          }],
        },
      } as never],
    };

    const rawFromEmptyActive = budgetCore.resolveSessionContextWindowBounds({
      catalog: emptyActiveCatalog,
      agent: 'codex',
      providerId: 'openai',
      modelId: 'gpt-6.3-astra',
      budget: 436_000,
      budgetCustomized: true,
    });
    expect(normalizeSessionContextWindowBounds(rawFromEmptyActive)).toBeNull();

    const fallbackSpy = vi.fn(() => projectedPoolCatalog);
    const resolved = resolveSessionContextWindowBoundsAcrossCatalogs({
      catalogs: [() => emptyActiveCatalog, fallbackSpy],
      resolve: (catalog) => budgetCore.resolveSessionContextWindowBounds({
        catalog,
        agent: 'codex',
        providerId: 'openai',
        modelId: 'gpt-6.3-astra',
        budget: 436_000,
        budgetCustomized: true,
      }),
    });
    expect(fallbackSpy).toHaveBeenCalledOnce();
    const normalized = normalizeSessionContextWindowBounds(resolved);
    expect(normalized).toMatchObject({
      providerId: 'openai',
      defaultWindow: 272_000,
      maxWindow: 1_050_000,
      defaultEffectiveWindow: 436_000,
      maxEffectiveWindow: 1_050_000,
      effectiveWindowsReported: true,
      modelLimit: 436_000,
      budget: 436_000,
      budgetCustomized: true,
    });
    const chipTiers = resolveContextWindowBudgetTiers({
      defaultWindow: normalized!.defaultWindow,
      maxWindow: normalized!.maxWindow,
      modelLimit: normalized!.modelLimit,
      effectiveWindowsReported: normalized!.effectiveWindowsReported,
      maxEffectiveWindow: normalized!.maxEffectiveWindow,
      defaultEffectiveWindow: normalized!.defaultEffectiveWindow,
      storedBudget: normalized!.budget,
    });
    const controlView = projectSessionContextWindow({
      agent: 'codex',
      providerId: 'openai',
      modelId: 'gpt-6.3-astra',
      bounds: resolved,
      compactionPercent: null,
    });
    expect(chipTiers.defaultTokens).toBe(436_000);
    expect(chipTiers.selectedTokens).toBe(436_000);
    expect(chipTiers.options.map((option) => option.tokens)).toEqual([218_000, 436_000]);
    expect(controlView.defaultWindow).toBe(chipTiers.defaultTokens);
    expect(controlView.currentWindow).toBe(chipTiers.selectedTokens);
    expect(controlView.options.map((option) => option.tokens)).toEqual([218_000, 436_000]);

    const skippedFallback = vi.fn(() => emptyActiveCatalog);
    resolveSessionContextWindowBoundsAcrossCatalogs({
      catalogs: [() => projectedPoolCatalog, skippedFallback],
      resolve: (catalog) => budgetCore.resolveSessionContextWindowBounds({
        catalog,
        agent: 'codex',
        providerId: 'openai',
        modelId: 'gpt-6.3-astra',
        budget: 436_000,
        budgetCustomized: true,
      }),
    });
    expect(skippedFallback).not.toHaveBeenCalled();
  });
});
