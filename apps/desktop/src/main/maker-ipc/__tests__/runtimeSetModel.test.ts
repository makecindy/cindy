import { rehydrateCloseSuppression } from '../../maker-host/rehydrateCloseSuppression.js';
import { BUNDLED_CATALOG } from '@cindy/model-providers';
import { setCustomProviders } from '../../maker-host/active-catalog.js';
import { bindPoolExecutionRoute } from '../../subscription-accounts/session.js';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron-store', () => ({
  default: class {
    private readonly values = new Map<string, unknown>();
    get(key: string): unknown { return this.values.get(key); }
    set(key: string, value: unknown): void { this.values.set(key, value); }
    delete(key: string): void { this.values.delete(key); }
  },
}));
import { acceptSessionRuntimeMutation, getPendingSessionRuntimeMutation, clearSessionRuntimeControlState } from '../sessionRuntimeControl.js';
import { createPendingAgentSwitchRegistry } from '../sessionAgentSwitchHandler.js';
import { PendingCredentialSwitchService } from '../pendingCredentialSwitch.js';
import { withSendToSessionLock } from '../sendToSessionLock.js';

import {
  clearSessionProvider,
  getSessionProvider,
  setSessionProvider,
} from '../../maker-host/session-provider-store.js';
import {
  registerCodexScopedCustomProviderRoutes,
  setCodexAppliedCustomProviderRoutes,
  type CodexCustomProviderRoute,
} from '../../maker-host/codex-custom-provider-route.js';
import {
  applyRuntimeSetModelChange,
  refreshActiveModelContextSettings,
  closeRejectedRuntimeAndRestoreControlStores,
  isRemoteModelSwitchRouteChangeError,
  type RuntimeSetModelMaker,
} from '../runtimeSetModel.js';

const sessionProviderWriteObserver = vi.hoisted(() => ({
  current: null as ((sessionId: string, providerId: string | null) => void) | null,
}));

vi.mock('../../maker-host/session-provider-store.js', async (importOriginal) => {
  const actual = await importOriginal<
    typeof import('../../maker-host/session-provider-store.js')
  >();
  return {
    ...actual,
    setSessionProvider: (sessionId: string, providerId: string | null) => {
      actual.setSessionProvider(sessionId, providerId);
      sessionProviderWriteObserver.current?.(sessionId, providerId);
    },
  };
});

const touchedSessions = new Set<string>();

afterEach(() => {
  setCustomProviders([]);
  sessionProviderWriteObserver.current = null;
  setCodexAppliedCustomProviderRoutes([]);
  for (const sessionId of touchedSessions) {
    clearSessionProvider(sessionId);
  }
  touchedSessions.clear();
});

function rememberSession(sessionId: string): string {
  touchedSessions.add(sessionId);
  return sessionId;
}

const imageGenerationRoutes: readonly CodexCustomProviderRoute[] = [
  {
    providerId: 'provider-a',
    routeId: 'a'.repeat(20),
    modelProviderId: `cindy_custom_${'a'.repeat(20)}`,
    capabilities: { imageGeneration: true },
    responseModels: ['shared-model', 'a-alt-model'],
    routing: {
      upstream: 'https://a.invalid/v1',
      wireProtocol: 'openai-responses',
      authStrategy: 'none',
    },
    responseRoutingByModel: {},
    responseEffortsByModel: {},
    credentialRevision: 1,
  },
  {
    providerId: 'provider-b',
    routeId: 'b'.repeat(20),
    modelProviderId: `cindy_custom_${'b'.repeat(20)}`,
    capabilities: { imageGeneration: true },
    responseModels: ['shared-model'],
    routing: {
      upstream: 'https://b.invalid/v1',
      wireProtocol: 'openai-responses',
      authStrategy: 'none',
    },
    responseRoutingByModel: {},
    responseEffortsByModel: {},
    credentialRevision: 1,
  },
];

describe('isRemoteModelSwitchRouteChangeError', () => {
  it('recognizes both IPC codes and remote daemon message markers', () => {
    expect(
      isRemoteModelSwitchRouteChangeError({ code: 'REMOTE_MODEL_SWITCH_ROUTE_CHANGE' }),
    ).toBe(true);
    expect(
      isRemoteModelSwitchRouteChangeError(
        new Error('[REMOTE_MODEL_SWITCH_ROUTE_CHANGE] close and recreate'),
      ),
    ).toBe(true);
    expect(isRemoteModelSwitchRouteChangeError(new Error('ordinary set-model failure'))).toBe(
      false,
    );
  });
});

describe('closeRejectedRuntimeAndRestoreControlStores', () => {
  it('restores the old control route and rejects when runtime close leaves the handle alive', async () => {
    const closeError = new Error('close transport rejected');
    const retainedRuntimeError = new Error('rejected runtime is still live');
    const closeRuntime = vi.fn(async () => {
      throw closeError;
    });
    const controlStores = {
      providerId: 'target-provider',
      effort: 'max',
      fastMode: true,
    };
    const persistedRoute = {
      model: 'old-model',
      providerId: 'old-provider',
      effort: 'low',
      fastMode: false,
    } as const;
    const restoreControlStores = vi.fn(() => {
      controlStores.providerId = persistedRoute.providerId;
      controlStores.effort = persistedRoute.effort;
      controlStores.fastMode = persistedRoute.fastMode;
    });
    const reportCloseError = vi.fn();
    const assertRuntimeClosed = vi.fn(() => {
      expect(controlStores).toEqual({
        providerId: persistedRoute.providerId,
        effort: persistedRoute.effort,
        fastMode: persistedRoute.fastMode,
      });
      throw retainedRuntimeError;
    });

    await expect(
      closeRejectedRuntimeAndRestoreControlStores({
        closeRuntime,
        restoreControlStores,
        reportCloseError,
        assertRuntimeClosed,
      }),
    ).rejects.toBe(retainedRuntimeError);

    expect(closeRuntime).toHaveBeenCalledOnce();
    expect(reportCloseError).toHaveBeenCalledWith(closeError);
    expect(restoreControlStores).toHaveBeenCalledOnce();
    expect(assertRuntimeClosed).toHaveBeenCalledOnce();
    expect(controlStores).toEqual({
      providerId: persistedRoute.providerId,
      effort: persistedRoute.effort,
      fastMode: persistedRoute.fastMode,
    });
    expect(persistedRoute.model).toBe('old-model');
  });
});

describe('applyRuntimeSetModelChange', () => {
  async function applyImageGenerationRouteChange(input: {
    testId: string;
    currentThreadModelProviderId: string;
    currentProviderId: string;
    currentModel: string;
    nextProviderId: string;
    nextModel: string;
    requiresModelSwitchRebuild?: (
      model: string,
      opts?: { providerId?: string | null },
    ) => boolean | Promise<boolean>;
  }) {
    setCodexAppliedCustomProviderRoutes(imageGenerationRoutes);
    const sessionId = rememberSession(input.testId);
    setSessionProvider(sessionId, input.currentProviderId);
    const setModel = vi.fn(async () => {});
    const closeSession = vi.fn(async () => {});
    const maker: RuntimeSetModelMaker = {
      getSession: () => ({
        agentKind: 'codex',
        remoteHostId: null,
        codexProxyActive: true,
        codexThreadModelProviderId: input.currentThreadModelProviderId,
        model: input.currentModel,
        setModel,
        ...(input.requiresModelSwitchRebuild
          ? { requiresModelSwitchRebuild: input.requiresModelSwitchRebuild }
          : {}),
      }),
      listActiveSessions: () => [
        { id: sessionId, agentKind: 'codex', remoteHostId: null, isTurnRunning: () => false },
      ],
      closeSession,
    };

    const result = await applyRuntimeSetModelChange({
      maker,
      sessionId,
      model: input.nextModel,
      providerId: input.nextProviderId,
    });
    return { result, sessionId, setModel, closeSession };
  }

  it('keeps one dynamic identity across eligible Responses models of the same Provider', async () => {
    const routeA = imageGenerationRoutes[0]!;
    const result = await applyImageGenerationRouteChange({
      testId: 'imagegen-same-provider',
      currentThreadModelProviderId: routeA.modelProviderId,
      currentProviderId: routeA.providerId,
      currentModel: 'shared-model',
      nextProviderId: routeA.providerId,
      nextModel: 'a-alt-model',
    });

    expect(result.closeSession).not.toHaveBeenCalled();
    expect(result.setModel).toHaveBeenCalledWith('a-alt-model', { providerId: 'provider-a' });
  });

  it('keeps one scoped-only dynamic identity across eligible Responses models without closing the session', async () => {
    const routeA = imageGenerationRoutes[0]!;
    const release = registerCodexScopedCustomProviderRoutes('scoped-proxy:1', imageGenerationRoutes);
    try {
      setCodexAppliedCustomProviderRoutes([]);
      const sessionId = rememberSession('imagegen-scoped-same-provider');
      setSessionProvider(sessionId, routeA.providerId);
      const setModel = vi.fn(async () => {});
      const closeSession = vi.fn(async () => {});
      const maker: RuntimeSetModelMaker = {
        getSession: () => ({
          agentKind: 'codex',
          remoteHostId: null,
          codexProxyActive: true,
          codexThreadModelProviderId: routeA.modelProviderId,
          model: 'shared-model',
          setModel,
        }),
        listActiveSessions: () => [
          { id: sessionId, agentKind: 'codex', remoteHostId: null, isTurnRunning: () => false },
        ],
        closeSession,
      };

      const result = await applyRuntimeSetModelChange({
        maker,
        sessionId,
        model: 'a-alt-model',
        providerId: routeA.providerId,
      });

      expect(result).toMatchObject({ status: 'applied' });
      expect(closeSession).not.toHaveBeenCalled();
      expect(setModel).toHaveBeenCalledWith('a-alt-model', { providerId: routeA.providerId });
    } finally {
      release();
    }
  });

  it('prioritizes a dynamic Provider identity rebuild over context-host preflight', async () => {
    const [routeA, routeB] = imageGenerationRoutes;
    const requiresModelSwitchRebuild = vi.fn(async () => true);
    const result = await applyImageGenerationRouteChange({
      testId: 'imagegen-cross-before-context-host',
      currentThreadModelProviderId: routeA!.modelProviderId,
      currentProviderId: routeA!.providerId,
      currentModel: 'shared-model',
      nextProviderId: routeB!.providerId,
      nextModel: 'shared-model',
      requiresModelSwitchRebuild,
    });

    expect(requiresModelSwitchRebuild).not.toHaveBeenCalled();
    expect(result.closeSession).toHaveBeenCalledWith(result.sessionId, 'runtime-refresh');
    expect(result.setModel).not.toHaveBeenCalled();
  });

  it('still rebuilds a context Host inside one dynamic Provider identity', async () => {
    const routeA = imageGenerationRoutes[0]!;
    const requiresModelSwitchRebuild = vi.fn(async () => true);
    const result = await applyImageGenerationRouteChange({
      testId: 'imagegen-same-provider-context-host',
      currentThreadModelProviderId: routeA.modelProviderId,
      currentProviderId: routeA.providerId,
      currentModel: 'shared-model',
      nextProviderId: routeA.providerId,
      nextModel: 'a-alt-model',
      requiresModelSwitchRebuild,
    });

    expect(requiresModelSwitchRebuild).toHaveBeenCalledWith('a-alt-model', {
      providerId: routeA.providerId,
    });
    expect(result.closeSession).toHaveBeenCalledWith(result.sessionId, 'runtime-refresh');
    expect(result.setModel).not.toHaveBeenCalled();
  });

  it.each([
    {
      name: 'dynamic to non-Responses',
      currentIdentity: imageGenerationRoutes[0]!.modelProviderId,
      currentProvider: 'provider-a',
      targetProvider: 'provider-a',
      targetModel: 'chat-model',
    },
    {
      name: 'ordinary to dynamic',
      currentIdentity: 'cindy_gateway',
      currentProvider: 'ordinary-provider',
      targetProvider: 'provider-a',
      targetModel: 'shared-model',
    },
    {
      name: 'dynamic Provider A to Provider B with the same model id',
      currentIdentity: imageGenerationRoutes[0]!.modelProviderId,
      currentProvider: 'provider-a',
      targetProvider: 'provider-b',
      targetModel: 'shared-model',
    },
  ])('closes the live thread when crossing $name', async (testCase) => {
    const result = await applyImageGenerationRouteChange({
      testId: `imagegen-cross-${testCase.name}`,
      currentThreadModelProviderId: testCase.currentIdentity,
      currentProviderId: testCase.currentProvider,
      currentModel: 'shared-model',
      nextProviderId: testCase.targetProvider,
      nextModel: testCase.targetModel,
    });

    expect(result.closeSession).toHaveBeenCalledWith(result.sessionId, 'runtime-refresh');
    expect(result.setModel).not.toHaveBeenCalled();
    expect(getSessionProvider(result.sessionId)).toBe(testCase.targetProvider);
  });

  it('does not rebuild an unrelated ordinary Codex route', async () => {
    const result = await applyImageGenerationRouteChange({
      testId: 'imagegen-ordinary-control',
      currentThreadModelProviderId: 'cindy_gateway',
      currentProviderId: 'ordinary-provider',
      currentModel: 'ordinary-model',
      nextProviderId: 'ordinary-provider',
      nextModel: 'ordinary-model-next',
    });

    expect(result.closeSession).not.toHaveBeenCalled();
    expect(result.setModel).toHaveBeenCalledWith('ordinary-model-next', {
      providerId: 'ordinary-provider',
    });
  });

  it.each(['same-pool', 'invalid-reservation', 'independent-source'] as const)(
    'preserves only a valid mixed-pool model switch (%s)', async mode => {
      const sessionId = rememberSession(`mixed-pool-${mode}`);
      setSessionProvider(sessionId, 'openai');
      let valid = true;
      const unbind = bindPoolExecutionRoute(sessionId, {
        providerId: 'openai', connectionId: 'openai-api',
        assertCurrent: () => { if (!valid) throw new Error('pool reservation unavailable'); },
        captureTurnRejection: () => undefined,
      });
      const setModel = vi.fn(async () => {});
      const closeSession = vi.fn(async () => {});
      const maker: RuntimeSetModelMaker = {
        getSession: () => ({ agentKind: 'codex', remoteHostId: null,
          model: 'gpt-6', codexProxyActive: true,
          codexThreadModelProviderId: 'cindy_gateway', setModel }),
        listActiveSessions: () => [{ id: sessionId, agentKind: 'codex', isTurnRunning: () => false }],
        closeSession,
      };
      const providerId = mode === 'independent-source' ? 'xd' : 'openai';
      valid = mode !== 'invalid-reservation';
      try {
        await applyRuntimeSetModelChange({ maker, sessionId, model: 'gpt-6-astra', providerId });
        if (mode === 'same-pool') {
          expect(closeSession).not.toHaveBeenCalled();
          expect(setModel).toHaveBeenCalledExactlyOnceWith('gpt-6-astra', { providerId: 'openai' });
        } else {
          expect(closeSession).toHaveBeenCalledExactlyOnceWith(sessionId, 'runtime-refresh');
          expect(setModel).not.toHaveBeenCalled();
        }
        expect(getSessionProvider(sessionId)).toBe(providerId);
      } finally { unbind(); }
    },
  );

  it('rolls back provider route when live setModel rejects', async () => {
    const sessionId = rememberSession('runtime-set-model-rollback');
    setSessionProvider(sessionId, 'xd');
    const setModel = vi.fn(async () => {
      throw new Error('transport rejected');
    });
    const maker: RuntimeSetModelMaker = {
      getSession: () => ({
        agentKind: 'codex',
        remoteHostId: null,
        model: 'codex/gpt-5.5',
        setModel,
      }),
      listActiveSessions: () => [],
      closeSession: vi.fn(async () => {}),
    };

    await expect(
      applyRuntimeSetModelChange({
        maker,
        sessionId,
        model: 'codex/gpt-5.5',
        providerId: null,
      }),
    ).rejects.toThrow('transport rejected');

    expect(setModel).toHaveBeenCalledWith('codex/gpt-5.5', { providerId: null });
    expect(getSessionProvider(sessionId)).toBe('xd');
  });

  it('keeps a successful provider route change after live setModel succeeds', async () => {
    const sessionId = rememberSession('runtime-set-model-success');
    const setModel = vi.fn(async () => {});
    const maker: RuntimeSetModelMaker = {
      getSession: () => ({
        agentKind: 'codex',
        remoteHostId: null,
        model: 'codex/gpt-5.5',
        setModel,
      }),
      listActiveSessions: () => [],
      closeSession: vi.fn(async () => {}),
    };

    await applyRuntimeSetModelChange({
      maker,
      sessionId,
      model: 'codex/gpt-5.5',
      providerId: 'xd',
    });

    expect(setModel).toHaveBeenCalledWith('codex/gpt-5.5', { providerId: 'xd' });
    expect(getSessionProvider(sessionId)).toBe('xd');
  });

  it('model-only 且未 hydrate 时不把 providerId:null 传进 runtime', async () => {
    const sessionId = rememberSession('runtime-set-model-unhydrated-model-only');
    const setModel = vi.fn(async () => {});
    const maker: RuntimeSetModelMaker = {
      getSession: () => ({
        agentKind: 'claude-code',
        remoteHostId: null,
        model: 'grok-4.6',
        setModel,
      }),
      listActiveSessions: () => [],
      closeSession: vi.fn(async () => {}),
    };

    await applyRuntimeSetModelChange({
      maker,
      sessionId,
      model: 'grok-4.6',
    });

    expect(setModel).toHaveBeenCalledWith('grok-4.6', {});
    expect(getSessionProvider(sessionId)).toBeNull();
  });

  it('forwards the atomic effort to live setModel for preflight validation', async () => {
    const sessionId = rememberSession('runtime-set-model-effort-preflight');
    setSessionProvider(sessionId, 'native-a');
    const setModel = vi.fn(async () => {});
    const maker: RuntimeSetModelMaker = {
      getSession: () => ({
        agentKind: 'pi',
        remoteHostId: null,
        model: 'local-model',
        setModel,
        previewModelSwitch: vi.fn(async () => ({ action: 'hot' as const,
          targetContextWindow: 100_000, windowVerified: true })),
      }),
      listActiveSessions: () => [],
      closeSession: vi.fn(async () => {}),
    };

    await applyRuntimeSetModelChange({
      maker,
      sessionId,
      model: 'target-model',
      providerId: 'native-a',
      effort: 'high',
    });

    expect(setModel).toHaveBeenCalledWith('target-model', {
      providerId: 'native-a',
      effort: 'high',
    });
  });

  it('forwards the Pi thinking intent to live setModel', async () => {
    const sessionId = rememberSession('runtime-set-model-thinking-intent');
    setSessionProvider(sessionId, 'native-a');
    const setModel = vi.fn(async () => {});
    const maker: RuntimeSetModelMaker = {
      getSession: () => ({
        agentKind: 'pi',
        remoteHostId: null,
        model: 'local-model',
        setModel,
        previewModelSwitch: vi.fn(async () => ({
          action: 'hot' as const,
          targetContextWindow: null,
          windowVerified: false,
        })),
      }),
      listActiveSessions: () => [],
      closeSession: vi.fn(async () => {}),
    };

    await applyRuntimeSetModelChange({
      maker,
      sessionId,
      model: 'target-model',
      providerId: 'native-a',
      thinkingEnabled: false,
    });

    expect(setModel).toHaveBeenCalledWith('target-model', {
      providerId: 'native-a',
      thinkingEnabled: false,
    });
  });

  it('omits the thinking intent when the caller has none', async () => {
    const sessionId = rememberSession('runtime-set-model-no-thinking-intent');
    setSessionProvider(sessionId, 'native-a');
    const setModel = vi.fn(async () => {});
    const maker: RuntimeSetModelMaker = {
      getSession: () => ({
        agentKind: 'pi',
        remoteHostId: null,
        model: 'local-model',
        setModel,
        previewModelSwitch: vi.fn(async () => ({
          action: 'hot' as const,
          targetContextWindow: null,
          windowVerified: false,
        })),
      }),
      listActiveSessions: () => [],
      closeSession: vi.fn(async () => {}),
    };

    await applyRuntimeSetModelChange({
      maker,
      sessionId,
      model: 'target-model',
      providerId: 'native-a',
    });

    expect(setModel).toHaveBeenCalledWith('target-model', { providerId: 'native-a' });
  });

  it('hot-applies a same-provider Claude model change while the turn is running',
    async () => {
      const sessionId = rememberSession('runtime-set-model-claude-hot-in-turn');
      setSessionProvider(sessionId, 'cindy');
      const setModel = vi.fn(async () => {});
      const closeSession = vi.fn(async () => {});
      const registerPendingCredentialSwitch = vi.fn();
      const maker: RuntimeSetModelMaker = {
        getSession: () => ({
          agentKind: 'claude-code',
          remoteHostId: null,
          model: 'claude-opus-5',
          setModel,
        }),
        listActiveSessions: () => [
          {
            id: sessionId,
            agentKind: 'claude-code',
            remoteHostId: null,
            isTurnRunning: () => true,
          },
        ],
        closeSession,
      };

      const result = await applyRuntimeSetModelChange({
        maker,
        sessionId,
        model: 'claude-fable-5',
        providerId: 'cindy',
        effort: 'high',
        registerPendingCredentialSwitch,
      });

      expect(result).toEqual({ status: 'applied' });
      expect(setModel).toHaveBeenCalledWith('claude-fable-5', {
        providerId: 'cindy',
        effort: 'high',
      });
      expect(closeSession).not.toHaveBeenCalled();
      expect(registerPendingCredentialSwitch).not.toHaveBeenCalled();
      expect(getSessionProvider(sessionId)).toBe('cindy');
    },
  );

  it('normalizes a whitespace provider before route and busy-session decisions', async () => {
    const sessionId = rememberSession('runtime-set-model-normalize-provider');
    const setModel = vi.fn(async () => {});
    const registerPendingCredentialSwitch = vi.fn();
    const clearPendingCredentialSwitch = vi.fn();
    const maker: RuntimeSetModelMaker = {
      getSession: () => ({
        agentKind: 'codex',
        remoteHostId: null,
        model: 'gpt-5.4',
        setModel,
      }),
      listActiveSessions: () => [
        {
          id: sessionId,
          agentKind: 'codex',
          remoteHostId: null,
          isTurnRunning: () => true,
        },
      ],
      closeSession: vi.fn(async () => {}),
    };

    const result = await applyRuntimeSetModelChange({
      maker,
      sessionId,
      model: 'gpt-5.4',
      providerId: '   ',
      registerPendingCredentialSwitch,
      clearPendingCredentialSwitch,
    });

    expect(result).toEqual({ status: 'applied' });
    expect(registerPendingCredentialSwitch).not.toHaveBeenCalled();
    expect(clearPendingCredentialSwitch).toHaveBeenCalledWith(sessionId);
    expect(setModel).toHaveBeenCalledWith('gpt-5.4', { providerId: null });
    expect(getSessionProvider(sessionId)).toBeNull();
  });

  it('soft-closes local Codex sessions instead of reusing a host across credential families', async () => {
    const sessionId = rememberSession('runtime-set-model-close-codex');
    setSessionProvider(sessionId, 'openai');
    const setModel = vi.fn(async () => {});
    const closeSession = vi.fn(async () => {});
    const maker: RuntimeSetModelMaker = {
      getSession: () => ({
        agentKind: 'codex',
        remoteHostId: null,
        model: 'gpt-5.4',
        setModel,
      }),
      listActiveSessions: () => [
        {
          id: sessionId,
          agentKind: 'codex',
          remoteHostId: null,
          isTurnRunning: () => false,
        },
      ],
      closeSession,
    };

    await applyRuntimeSetModelChange({
      maker,
      sessionId,
      model: 'codex/gpt-5.5',
      providerId: 'xd',
    });

    expect(closeSession).toHaveBeenCalledWith(sessionId, 'runtime-refresh');
    expect(setModel).not.toHaveBeenCalled();
    expect(getSessionProvider(sessionId)).toBe('xd');
  });

  it('keeps an idle Cindy Codex thread local when its independent subagent is incompatible', async () => {
    const sessionId = rememberSession('runtime-set-model-cindy-local-compaction');
    setSessionProvider(sessionId, 'xd');
    const setModel = vi.fn(async () => {});
    const closeSession = vi.fn(async () => {});
    const maker: RuntimeSetModelMaker = {
      getSession: () => ({
        agentKind: 'codex',
        remoteHostId: null,
        codexProxyActive: true,
        codexThreadModelProviderId: 'cindy_gateway',
        codexCindyRemoteCompactionCompatible: false,
        model: 'codex/gpt-5.5',
        setModel,
      }),
      listActiveSessions: () => [{
        id: sessionId,
        agentKind: 'codex',
        remoteHostId: null,
        isTurnRunning: () => false,
      }],
      closeSession,
    };

    const result = await applyRuntimeSetModelChange({
      maker,
      sessionId,
      model: 'codex/gpt-5.6-sol',
      providerId: 'xd',
    });

    expect(result).toEqual({ status: 'applied' });
    expect(closeSession).not.toHaveBeenCalled();
    expect(setModel).toHaveBeenCalledWith('codex/gpt-5.6-sol', { providerId: 'xd' });
    expect(getSessionProvider(sessionId)).toBe('xd');
  });

  it('soft-closes a local Codex session before switching into xAI provider OAuth routing', async () => {
    const sessionId = rememberSession('runtime-set-model-close-codex-xai');
    setSessionProvider(sessionId, 'xd');
    const setModel = vi.fn(async () => {});
    const closeSession = vi.fn(async () => {});
    const maker: RuntimeSetModelMaker = {
      getSession: () => ({
        agentKind: 'codex',
        remoteHostId: null,
        model: 'gpt-5.4',
        setModel,
      }),
      listActiveSessions: () => [
        {
          id: sessionId,
          agentKind: 'codex',
          remoteHostId: null,
          isTurnRunning: () => false,
        },
      ],
      closeSession,
    };

    await applyRuntimeSetModelChange({
      maker,
      sessionId,
      model: 'xai/grok-4.3',
      providerId: 'xai',
    });

    expect(closeSession).toHaveBeenCalledWith(sessionId, 'runtime-refresh');
    expect(setModel).not.toHaveBeenCalled();
    expect(getSessionProvider(sessionId)).toBe('xai');
  });

  it('hot-reuses a proxy-active local Codex session when switching into xAI provider OAuth routing', async () => {
    const sessionId = rememberSession('runtime-set-model-hot-xai');
    setSessionProvider(sessionId, 'xd');
    const setModel = vi.fn(async () => {});
    const closeSession = vi.fn(async () => {});
    const maker: RuntimeSetModelMaker = {
      getSession: () => ({
        agentKind: 'codex',
        remoteHostId: null,
        codexProxyActive: true,
        model: 'gpt-5.4',
        setModel,
      }),
      listActiveSessions: () => [
        {
          id: sessionId,
          agentKind: 'codex',
          remoteHostId: null,
          isTurnRunning: () => false,
        },
      ],
      closeSession,
    };

    await applyRuntimeSetModelChange({
      maker,
      sessionId,
      model: 'xai/grok-4.3',
      providerId: 'xai',
    });

    expect(closeSession).not.toHaveBeenCalled();
    expect(setModel).toHaveBeenCalledWith('xai/grok-4.3', { providerId: 'xai' });
    expect(getSessionProvider(sessionId)).toBe('xai');
  });

  it('defers a running proxy-active Codex provider switch until the turn boundary', async () => {
    const sessionId = rememberSession('runtime-set-model-oauth-to-xd-superset');
    setSessionProvider(sessionId, 'openai');
    const setModel = vi.fn(async () => {});
    const closeSession = vi.fn(async () => {});
    const registerPendingCredentialSwitch = vi.fn();
    const maker: RuntimeSetModelMaker = {
      getSession: () => ({
        agentKind: 'codex', remoteHostId: null, codexProxyActive: true,
        model: 'gpt-5.4', setModel,
      }),
      listActiveSessions: () => [{
        id: sessionId, agentKind: 'codex', remoteHostId: null,
        isTurnRunning: () => true,
      }],
      closeSession,
    };

    const result = await applyRuntimeSetModelChange({
      maker,
      sessionId,
      model: 'codex/gpt-5.5',
      providerId: 'xd',
      registerPendingCredentialSwitch,
    });

    expect(result).toEqual({ status: 'deferred' });
    expect(registerPendingCredentialSwitch).toHaveBeenCalledWith(sessionId, {
      model: 'codex/gpt-5.5',
      providerId: 'xd',
      forceSessionRebuild: true,
    });
    expect(closeSession).not.toHaveBeenCalled();
    expect(setModel).not.toHaveBeenCalled();
    expect(getSessionProvider(sessionId)).toBe('openai');
  });

  it('closes an idle proxy-active Codex session when switching from subscription to XD (远端压缩身份边界)', async () => {
    const sessionId = rememberSession('runtime-set-model-idle-oauth-to-xd-superset');
    setSessionProvider(sessionId, 'openai');
    const setModel = vi.fn(async () => {});
    const closeSession = vi.fn(async () => {});
    const registerPendingCredentialSwitch = vi.fn();
    const maker: RuntimeSetModelMaker = {
      getSession: () => ({
        agentKind: 'codex', remoteHostId: null, codexProxyActive: true,
        model: 'gpt-5.4', setModel,
      }),
      listActiveSessions: () => [{
        id: sessionId, agentKind: 'codex', remoteHostId: null,
        isTurnRunning: () => false,
      }],
      closeSession,
    };

    const result = await applyRuntimeSetModelChange({
      maker,
      sessionId,
      model: 'codex/gpt-5.5',
      providerId: 'xd',
      registerPendingCredentialSwitch,
      codexAuthInjection: 'oauth-bearer',
    });

    expect(result).toEqual({ status: 'applied', retiredRuntime: true });
    expect(registerPendingCredentialSwitch).not.toHaveBeenCalled();
    expect(closeSession).toHaveBeenCalledWith(sessionId, 'runtime-refresh');
    expect(setModel).not.toHaveBeenCalled();
    expect(getSessionProvider(sessionId)).toBe('xd');
  });

  it('closes an idle OpenAI thread when the provider store was already overwritten with DeepSeek', async () => {
    const sessionId = rememberSession('runtime-set-model-stale-openai-thread-to-deepseek');
    setSessionProvider(sessionId, 'deepseek');
    const setModel = vi.fn(async () => {});
    const closeSession = vi.fn(async () => {});
    const maker: RuntimeSetModelMaker = {
      getSession: () => ({
        agentKind: 'codex',
        remoteHostId: null,
        codexProxyActive: true,
        codexThreadModelProviderId: 'cindy_openai',
        model: 'deepseek/deepseek-v4-pro',
        setModel,
      }),
      listActiveSessions: () => [{
        id: sessionId,
        agentKind: 'codex',
        remoteHostId: null,
        isTurnRunning: () => false,
      }],
      closeSession,
    };

    const result = await applyRuntimeSetModelChange({
      maker,
      sessionId,
      model: 'deepseek/deepseek-v4-pro',
      providerId: 'deepseek',
    });

    expect(result).toEqual({ status: 'applied', retiredRuntime: true });
    expect(closeSession).toHaveBeenCalledWith(sessionId, 'runtime-refresh');
    expect(setModel).not.toHaveBeenCalled();
    expect(getSessionProvider(sessionId)).toBe('deepseek');
  });

  it('defers a busy subscription-to-XD Codex switch to the turn boundary (远端压缩身份边界)', async () => {
    const sessionId = rememberSession('runtime-set-model-busy-superset-no-channel');
    setSessionProvider(sessionId, 'openai');
    const setModel = vi.fn(async () => {});
    const registerPendingCredentialSwitch = vi.fn();
    const maker: RuntimeSetModelMaker = {
      getSession: () => ({
        agentKind: 'codex', remoteHostId: null, codexProxyActive: true,
        model: 'gpt-5.4', setModel,
      }),
      listActiveSessions: () => [{
        id: sessionId, agentKind: 'codex', remoteHostId: null,
        isTurnRunning: () => true,
      }],
      closeSession: vi.fn(async () => {}),
    };

    const result = await applyRuntimeSetModelChange({
      maker,
      sessionId,
      model: 'codex/gpt-5.5',
      providerId: 'xd',
      registerPendingCredentialSwitch,
      codexAuthInjection: 'oauth-bearer',
    });

    expect(result).toEqual({ status: 'deferred' });
    expect(registerPendingCredentialSwitch).toHaveBeenCalledWith(sessionId, {
      model: 'codex/gpt-5.5',
      providerId: 'xd',
      forceSessionRebuild: true,
    });
    expect(setModel).not.toHaveBeenCalled();
    expect(getSessionProvider(sessionId)).toBe('openai');
  });

  it('fails closed on a busy subscription-to-XD Codex switch without a pending channel', async () => {
    const sessionId = rememberSession('runtime-set-model-busy-boundary-no-channel');
    setSessionProvider(sessionId, 'openai');
    const setModel = vi.fn(async () => {});
    const maker: RuntimeSetModelMaker = {
      getSession: () => ({
        agentKind: 'codex', remoteHostId: null, codexProxyActive: true,
        model: 'gpt-5.4', setModel,
      }),
      listActiveSessions: () => [{
        id: sessionId, agentKind: 'codex', remoteHostId: null,
        isTurnRunning: () => true,
      }],
      closeSession: vi.fn(async () => {}),
    };

    await expect(applyRuntimeSetModelChange({
      maker,
      sessionId,
      model: 'codex/gpt-5.5',
      providerId: 'xd',
      codexAuthInjection: 'oauth-bearer',
    })).rejects.toThrow(/busy/i);

    expect(setModel).not.toHaveBeenCalled();
    expect(getSessionProvider(sessionId)).toBe('openai');
  });

  it('keeps remote Codex provider switches outside the local turn-boundary gate', async () => {
    const sessionId = rememberSession('runtime-set-model-remote-provider-switch');
    setSessionProvider(sessionId, 'openai');
    const setModel = vi.fn(async () => {});
    const registerPendingCredentialSwitch = vi.fn();
    const maker: RuntimeSetModelMaker = {
      getSession: () => ({
        agentKind: 'codex', remoteHostId: 'remote-1', codexProxyActive: false,
        model: 'gpt-5.4', setModel,
      }),
      listActiveSessions: () => [{
        id: sessionId, agentKind: 'codex', remoteHostId: 'remote-1',
        isTurnRunning: () => true,
      }],
      closeSession: vi.fn(async () => {}),
    };

    const result = await applyRuntimeSetModelChange({
      maker,
      sessionId,
      model: 'codex/gpt-5.5',
      providerId: 'xd',
      registerPendingCredentialSwitch,
    });

    expect(result).toEqual({ status: 'applied' });
    expect(registerPendingCredentialSwitch).not.toHaveBeenCalled();
    expect(setModel).toHaveBeenCalledWith('codex/gpt-5.5', { providerId: 'xd' });
    expect(getSessionProvider(sessionId)).toBe('xd');
  });

  it('hot-reuses a proxy-active env-key default-source Codex session when switching into xAI provider OAuth routing', async () => {
    const sessionId = rememberSession('runtime-set-model-hot-default-xai');
    const setModel = vi.fn(async () => {});
    const closeSession = vi.fn(async () => {});
    const maker: RuntimeSetModelMaker = {
      getSession: () => ({
        agentKind: 'codex',
        remoteHostId: null,
        codexProxyActive: true,
        model: 'gpt-5.4',
        setModel,
      }),
      listActiveSessions: () => [
        {
          id: sessionId,
          agentKind: 'codex',
          remoteHostId: null,
          isTurnRunning: () => false,
        },
      ],
      closeSession,
    };

    expect(getSessionProvider(sessionId)).toBeNull();

    await applyRuntimeSetModelChange({
      maker,
      sessionId,
      model: 'xai/grok-4.3',
      providerId: 'xai',
      codexAuthInjection: 'env-key',
    });

    expect(closeSession).not.toHaveBeenCalled();
    expect(setModel).toHaveBeenCalledWith('xai/grok-4.3', { providerId: 'xai' });
    expect(getSessionProvider(sessionId)).toBe('xai');
  });

  it('closes a proxy-active oauth default-source Codex session when switching into xAI provider OAuth routing', async () => {
    const sessionId = rememberSession('runtime-set-model-close-oauth-default-xai');
    const setModel = vi.fn(async () => {});
    const closeSession = vi.fn(async () => {});
    const maker: RuntimeSetModelMaker = {
      getSession: () => ({
        agentKind: 'codex',
        remoteHostId: null,
        codexProxyActive: true,
        model: 'gpt-5.4',
        setModel,
      }),
      listActiveSessions: () => [
        {
          id: sessionId,
          agentKind: 'codex',
          remoteHostId: null,
          isTurnRunning: () => false,
        },
      ],
      closeSession,
    };

    await applyRuntimeSetModelChange({
      maker,
      sessionId,
      model: 'xai/grok-4.3',
      providerId: 'xai',
      codexAuthInjection: 'oauth-bearer',
    });

    expect(closeSession).toHaveBeenCalledWith(sessionId, 'runtime-refresh');
    expect(setModel).not.toHaveBeenCalled();
    expect(getSessionProvider(sessionId)).toBe('xai');
  });

  it('closes only the switching session; other local Codex sessions keep running', async () => {
    const sessionId = rememberSession('runtime-set-model-close-self-only');
    setSessionProvider(sessionId, 'openai');
    const closeSession = vi.fn(async () => {});
    const maker: RuntimeSetModelMaker = {
      getSession: () => ({
        agentKind: 'codex',
        remoteHostId: null,
        model: 'gpt-5.4',
        setModel: vi.fn(async () => {}),
      }),
      listActiveSessions: () => [
        { id: sessionId, agentKind: 'codex', remoteHostId: null, isTurnRunning: () => false },
        { id: 'other-idle-codex', agentKind: 'codex', remoteHostId: null, isTurnRunning: () => false },
        { id: 'other-busy-codex', agentKind: 'codex', remoteHostId: null, isTurnRunning: () => true },
      ],
      closeSession,
    };

    const result = await applyRuntimeSetModelChange({
      maker,
      sessionId,
      model: 'codex/gpt-5.5',
      providerId: 'xd',
      registerPendingCredentialSwitch: vi.fn(),
    });

    expect(result).toEqual({ status: 'applied', retiredRuntime: true });
    expect(closeSession).toHaveBeenCalledTimes(1);
    expect(closeSession).toHaveBeenCalledWith(sessionId, 'runtime-refresh');
    expect(getSessionProvider(sessionId)).toBe('xd');
  });

  it('defers the credential switch when the session itself is running a turn', async () => {
    const sessionId = rememberSession('runtime-set-model-defer');
    setSessionProvider(sessionId, 'openai');
    const closeSession = vi.fn(async () => {});
    const registerPendingCredentialSwitch = vi.fn();
    const maker: RuntimeSetModelMaker = {
      getSession: () => ({
        agentKind: 'codex',
        remoteHostId: null,
        model: 'gpt-5.5',
        setModel: vi.fn(async () => {}),
      }),
      listActiveSessions: () => [
        { id: sessionId, agentKind: 'codex', remoteHostId: null, isTurnRunning: () => true },
      ],
      closeSession,
    };

    const result = await applyRuntimeSetModelChange({
      maker,
      sessionId,
      model: 'gpt-5.5',
      providerId: 'xd',
      registerPendingCredentialSwitch,
    });

    expect(result).toEqual({ status: 'deferred' });
    expect(registerPendingCredentialSwitch).toHaveBeenCalledWith(sessionId, {
      model: 'gpt-5.5',
      providerId: 'xd',
      forceSessionRebuild: true,
    });
    expect(closeSession).not.toHaveBeenCalled();
    expect(getSessionProvider(sessionId)).toBe('openai');
  });

  it('clears a stale pending switch when an explicit same-family provider lands without a switch', async () => {
    const sessionId = rememberSession('runtime-set-model-clear-pending');
    setSessionProvider(sessionId, 'openai');
    const clearPendingCredentialSwitch = vi.fn();
    const maker: RuntimeSetModelMaker = {
      getSession: () => ({
        agentKind: 'codex',
        remoteHostId: null,
        model: 'gpt-5.5',
        setModel: vi.fn(async () => {}),
      }),
      listActiveSessions: () => [
        { id: sessionId, agentKind: 'codex', remoteHostId: null, isTurnRunning: () => true },
      ],
      closeSession: vi.fn(async () => {}),
    };

    const result = await applyRuntimeSetModelChange({
      maker,
      sessionId,
      model: 'gpt-5.5',
      providerId: 'openai',
      registerPendingCredentialSwitch: vi.fn(),
      clearPendingCredentialSwitch,
    });

    expect(result).toEqual({ status: 'applied' });
    expect(clearPendingCredentialSwitch).toHaveBeenCalledWith(sessionId);
  });

  it('cancels a stale pending switch when a model-only change no longer crosses families', async () => {
    const sessionId = rememberSession('runtime-set-model-cancel-pending-model-only');
    setSessionProvider(sessionId, null);
    const clearPendingCredentialSwitch = vi.fn();
    const registerPendingCredentialSwitch = vi.fn();
    const setModel = vi.fn(async () => {});
    const maker: RuntimeSetModelMaker = {
      getSession: () => ({
        agentKind: 'codex',
        remoteHostId: null,
        model: 'gpt-5.5',
        setModel,
      }),
      listActiveSessions: () => [
        { id: sessionId, agentKind: 'codex', remoteHostId: null, isTurnRunning: () => true },
      ],
      closeSession: vi.fn(async () => {}),
    };

    const result = await applyRuntimeSetModelChange({
      maker,
      sessionId,
      model: 'gpt-5.5',
      registerPendingCredentialSwitch,
      clearPendingCredentialSwitch,
      getPendingCredentialSwitch: () => ({ model: 'codex/gpt-5.5', providerId: null }),
    });

    expect(result).toEqual({ status: 'applied' });
    expect(clearPendingCredentialSwitch).toHaveBeenCalledWith(sessionId);
    expect(registerPendingCredentialSwitch).not.toHaveBeenCalled();
    expect(setModel).toHaveBeenCalledWith('gpt-5.5', { providerId: null });
  });

  it('updates the pending model and keeps its provider on a model-only change under a deferred source', async () => {
    const sessionId = rememberSession('runtime-set-model-update-pending-model-only');
    setSessionProvider(sessionId, 'openai');
    const registerPendingCredentialSwitch = vi.fn();
    const maker: RuntimeSetModelMaker = {
      getSession: () => ({
        agentKind: 'codex',
        remoteHostId: null,
        model: 'gpt-5.5',
        setModel: vi.fn(async () => {}),
      }),
      listActiveSessions: () => [
        { id: sessionId, agentKind: 'codex', remoteHostId: null, isTurnRunning: () => true },
      ],
      closeSession: vi.fn(async () => {}),
    };

    const result = await applyRuntimeSetModelChange({
      maker,
      sessionId,
      model: 'gpt-5.4',
      registerPendingCredentialSwitch,
      getPendingCredentialSwitch: () => ({ model: 'gpt-5.5', providerId: 'xd' }),
    });

    expect(result).toEqual({ status: 'deferred' });
    expect(registerPendingCredentialSwitch).toHaveBeenCalledWith(sessionId, {
      model: 'gpt-5.4',
      providerId: 'xd',
      forceSessionRebuild: true,
    });
    expect(getSessionProvider(sessionId)).toBe('openai');
  });

  it('clears a stale pending before closing the session on an idle explicit switch', async () => {
    const sessionId = rememberSession('runtime-set-model-clear-before-close');
    setSessionProvider(sessionId, 'openai');
    const order: string[] = [];
    const clearPendingCredentialSwitch = vi.fn((_sid: string, opts?: { wake?: boolean }) => {
      order.push(opts?.wake === false ? 'clear-no-wake' : 'clear');
    });
    const wakeSessionInputQueue = vi.fn(() => { order.push('wake'); });
    const closeSession = vi.fn(async () => { order.push('close'); });
    const maker: RuntimeSetModelMaker = {
      getSession: () => ({
        agentKind: 'codex',
        remoteHostId: null,
        model: 'gpt-5.5',
        setModel: vi.fn(async () => {}),
      }),
      listActiveSessions: () => [
        { id: sessionId, agentKind: 'codex', remoteHostId: null, isTurnRunning: () => false },
      ],
      closeSession,
    };

    const result = await applyRuntimeSetModelChange({
      maker,
      sessionId,
      model: 'gpt-5.5',
      providerId: 'xd',
      registerPendingCredentialSwitch: vi.fn(),
      clearPendingCredentialSwitch,
      wakeSessionInputQueue,
    });

    expect(result).toEqual({ status: 'applied', retiredRuntime: true });
    expect(order).toEqual(['clear-no-wake', 'close', 'wake']);
    expect(getSessionProvider(sessionId)).toBe('xd');
  });

  it.each(['hot', 'refresh', 'rebuild', 'unavailable'] as const)(
    'checks the live Pi configuration before a same-route effort change (%s)', async action => {
      const sessionId = rememberSession('pi-same-route');
      setSessionProvider(sessionId, 'xd');
      const model = 'gpt-6.3-astra';
      const previewModelSwitch = vi.fn(async () => ({
        action, targetContextWindow: 272_000, windowVerified: false, reason: 'native settings unavailable',
      }));
      const setModel = vi.fn();
      const closeSession = vi.fn();
      const wakeSessionInputQueue = vi.fn();
      const registerPendingCredentialSwitch = vi.fn();
      let busy = true;
      const live = { id: sessionId, agentKind: 'pi' as const, model, previewModelSwitch, setModel,
        isTurnRunning: () => busy };
      const input = { maker: { getSession: () => live, listActiveSessions: () => [live], closeSession },
        sessionId, model, providerId: 'xd', effort: 'high' as const, wakeSessionInputQueue, registerPendingCredentialSwitch };

      if (action === 'unavailable') {
        await expect(applyRuntimeSetModelChange(input)).rejects.toThrow('native settings unavailable');
        expect(setModel).not.toHaveBeenCalled();
      } else if (action === 'rebuild') {
        await expect(applyRuntimeSetModelChange(input)).resolves.toEqual({ status: 'deferred' });
        expect(registerPendingCredentialSwitch).toHaveBeenCalledExactlyOnceWith(sessionId, {
          model, providerId: 'xd', forceSessionRebuild: true,
        });
        expect(closeSession).not.toHaveBeenCalled();
        expect(wakeSessionInputQueue).not.toHaveBeenCalled();
        busy = false;
        await expect(applyRuntimeSetModelChange({ ...input, forceSessionRebuild: true }))
          .resolves.toEqual({ status: 'applied', retiredRuntime: true });
        expect(closeSession).toHaveBeenCalledExactlyOnceWith(sessionId, 'runtime-refresh');
        expect(wakeSessionInputQueue).toHaveBeenCalledExactlyOnceWith(sessionId);
        expect(setModel).not.toHaveBeenCalled();
      } else {
        await expect(applyRuntimeSetModelChange(input)).resolves.toEqual({ status: 'applied' });
        expect(setModel).toHaveBeenCalledExactlyOnceWith(model, { providerId: 'xd', effort: 'high' });
      }
      expect(previewModelSwitch).toHaveBeenCalledExactlyOnceWith(model, { providerId: 'xd' });
      if (action !== 'rebuild') {
        expect(closeSession).not.toHaveBeenCalled();
        expect(wakeSessionInputQueue).not.toHaveBeenCalled();
        expect(registerPendingCredentialSwitch).not.toHaveBeenCalled();
      }
    },
  );

  it('reloads Pi once before resuming queued input on an effort-only change with stale compaction settings', async () => {
    const sessionId = rememberSession('pi-effort-compaction');
    setSessionProvider(sessionId, 'xd');
    const model = 'gpt-6.3-astra';
    const reason = 'Pi must load the changed native compaction settings before selecting this model';
    const setModel = vi.fn(async () => { throw new Error(reason); });
    const order: string[] = [];
    const maker: RuntimeSetModelMaker = {
      getSession: () => ({
        agentKind: 'pi', model, remoteHostId: null, setModel,
        previewModelSwitch: async () => ({
          action: 'rebuild', targetContextWindow: 272_000, windowVerified: false, reason,
        }),
      }),
      listActiveSessions: () => [
        { id: sessionId, agentKind: 'pi', remoteHostId: null, isTurnRunning: () => false },
      ],
      closeSession: async () => { order.push('close'); },
    };

    await expect(applyRuntimeSetModelChange({
      maker, sessionId, model, providerId: 'xd', effort: 'high',
      wakeSessionInputQueue: () => { order.push('wake'); },
    })).resolves.toEqual({ status: 'applied', retiredRuntime: true });

    expect(setModel).not.toHaveBeenCalled();
    expect(getSessionProvider(sessionId)).toBe('xd');
    expect(order).toEqual(['close', 'wake']);
  });

  it('retires only a Pi runtime whose preview proves a rebuild is required', async () => {
    const sessionId = rememberSession('runtime-set-model-pi-stop-switch');
    setSessionProvider(sessionId, 'openai');
    const order: string[] = [];
    const closeSession = vi.fn(async () => {
      order.push('close');
      expect(getSessionProvider(sessionId)).toBe('openai');
    });
    sessionProviderWriteObserver.current = (writtenSessionId, providerId) => {
      if (writtenSessionId === sessionId && providerId === 'xd') order.push('route');
    };
    const wakeSessionInputQueue = vi.fn(() => {
      order.push('wake');
      expect(getSessionProvider(sessionId)).toBe('xd');
    });
    const maker: RuntimeSetModelMaker = {
      getSession: () => ({
        agentKind: 'pi',
        remoteHostId: null,
        model: 'chatgpt/gpt-5.5',
        setModel: vi.fn(async () => {}),
        previewModelSwitch: vi.fn(async () => ({ action: 'rebuild' as const,
          targetContextWindow: 100_000, windowVerified: false, reason: 'missing spawn input' })),
      }),
      listActiveSessions: () => [
        { id: sessionId, agentKind: 'pi', remoteHostId: null, isTurnRunning: () => false },
      ],
      closeSession,
    };

    await expect(applyRuntimeSetModelChange({
      maker,
      sessionId,
      model: 'gpt-5.5',
      providerId: 'xd',
      clearPendingCredentialSwitch: vi.fn((_sid, opts) => {
        expect(opts).toEqual({ wake: false });
      }),
      wakeSessionInputQueue,
    })).resolves.toEqual({ status: 'applied', retiredRuntime: true });

    expect(order).toEqual(['close', 'route', 'wake']);
    expect(closeSession).toHaveBeenCalledOnce();
    expect(wakeSessionInputQueue).toHaveBeenCalledOnce();
  });

  it('lets the Pi guard reject an incompatible runtime replacement before route side effects', async () => {
    const sessionId = rememberSession('runtime-set-model-pi-replacement-guard');
    setSessionProvider(sessionId, 'openai');
    const closeSession = vi.fn(async () => {});
    const clearPendingCredentialSwitch = vi.fn();
    const wakeSessionInputQueue = vi.fn();
    const maker: RuntimeSetModelMaker = {
      getSession: () => ({
        agentKind: 'pi',
        remoteHostId: null,
        model: 'chatgpt/gpt-5.5',
        setModel: vi.fn(async () => {}),
        previewModelSwitch: vi.fn(async () => ({ action: 'rebuild' as const,
          targetContextWindow: 100_000, windowVerified: false, reason: 'missing spawn input' })),
      }),
      listActiveSessions: () => [
        { id: sessionId, agentKind: 'pi', remoteHostId: null, isTurnRunning: () => false },
      ],
      closeSession,
    };

    await expect(applyRuntimeSetModelChange({
      maker,
      sessionId,
      model: 'gpt-5.5',
      providerId: 'xd',
      assertSessionCloseSupported: () => { throw new Error('replacement unsupported'); },
      clearPendingCredentialSwitch,
      wakeSessionInputQueue,
    })).rejects.toThrow('replacement unsupported');

    expect(closeSession).not.toHaveBeenCalled();
    expect(clearPendingCredentialSwitch).not.toHaveBeenCalled();
    expect(wakeSessionInputQueue).not.toHaveBeenCalled();
    expect(getSessionProvider(sessionId)).toBe('openai');
  });

  it.each([
    { fromProvider: 'xai', fromModel: 'grok-4.6', toProvider: 'openai', toModel: 'gpt-5.6-sol' },
    { fromProvider: 'openai', fromModel: 'gpt-5.6-sol', toProvider: 'xai', toModel: 'grok-4.6' },
    { fromProvider: 'xai', fromModel: 'grok-4.6', toProvider: 'xd', toModel: 'gpt-5.6-sol' },
    { fromProvider: 'xd', fromModel: 'gpt-5.6-sol', toProvider: 'xai', toModel: 'grok-4.6' },
  ] as const)(
    'hot-switches idle Pi from $fromProvider to $toProvider when the native preview allows it',
    async ({ fromProvider, fromModel, toProvider, toModel }) => {
      const sessionId = rememberSession(`runtime-set-model-pi-${fromProvider}-to-${toProvider}`);
      setSessionProvider(sessionId, fromProvider);
      const setModel = vi.fn(async () => {});
      const closeSession = vi.fn(async () => {
        expect(getSessionProvider(sessionId)).toBe(fromProvider);
      });
      const maker: RuntimeSetModelMaker = {
        getSession: () => ({
          agentKind: 'pi',
          remoteHostId: null,
          model: fromModel,
          setModel,
          previewModelSwitch: vi.fn(async () => ({ action: 'hot' as const,
            targetContextWindow: 100_000, windowVerified: true })),
        }),
        listActiveSessions: () => [
          { id: sessionId, agentKind: 'pi', remoteHostId: null, isTurnRunning: () => false },
        ],
        closeSession,
      };

      await expect(applyRuntimeSetModelChange({
        maker,
        sessionId,
        model: toModel,
        providerId: toProvider,
        clearPendingCredentialSwitch: vi.fn(),
        wakeSessionInputQueue: vi.fn(),
      })).resolves.toEqual({ status: 'applied' });

      expect(closeSession).not.toHaveBeenCalled();
      expect(setModel).toHaveBeenCalledWith(toModel, { providerId: toProvider });
      expect(getSessionProvider(sessionId)).toBe(toProvider);
    },
  );

  it.each([
    { model: 'grok-4.5', budget: 500_000 },
    { model: 'grok-4.6', budget: null },
  ])('keeps Pi preview and apply in sync for $model with budget $budget', async ({ model, budget }) => {
    const sessionId = rememberSession('runtime-set-model-pi-preview-budget');
    setSessionProvider(sessionId, 'xai');
    const previewModelSwitch = vi.fn(async () => ({ action: 'hot' as const,
      targetContextWindow: 1_000_000, windowVerified: true }));
    const setModel = vi.fn(async () => {});
    const maker: RuntimeSetModelMaker = {
      getSession: () => ({
        agentKind: 'pi',
        remoteHostId: null,
        model: 'grok-4.6',
        setModel,
        previewModelSwitch,
      }),
      listActiveSessions: () => [
        { id: sessionId, agentKind: 'pi', remoteHostId: null, isTurnRunning: () => false },
      ],
      closeSession: vi.fn(async () => {}),
    };

    await applyRuntimeSetModelChange({
      maker,
      sessionId,
      model,
      providerId: 'xai',
      contextWindowBudget: budget,
    });

    expect(previewModelSwitch).toHaveBeenCalledWith(model, {
      providerId: 'xai',
      contextWindowBudget: budget,
    });
    expect(setModel).toHaveBeenCalledWith(model, {
      providerId: 'xai',
      contextWindowBudget: budget,
    });
  });

  it.each(['claude-code', 'codex'] as const)('rebuilds %s when the remote probe sees the replacement budget', async (agentKind) => {
    const sessionId = rememberSession('runtime-set-model-remote-window');
    const liveBudget = 800_000;
    const requiresModelSwitchRebuild = vi.fn((_model: string, opts?: { contextWindowBudget?: number | null }) =>
      (opts?.contextWindowBudget ?? liveBudget) !== liveBudget);
    const setModel = vi.fn(async () => { throw new Error('the executor cannot hot-switch this window'); });
    const closeSession = vi.fn(async () => {});
    const maker: RuntimeSetModelMaker = {
      getSession: () => ({ agentKind, model: 'large-model', setModel, requiresModelSwitchRebuild }),
      listActiveSessions: () => [{ id: sessionId, agentKind, isTurnRunning: () => false }],
      closeSession,
    };

    await expect(applyRuntimeSetModelChange({ maker, sessionId, model: 'small-model', contextWindowBudget: 200_000 }))
      .resolves.toEqual({ status: 'applied', retiredRuntime: true });
    expect(requiresModelSwitchRebuild).toHaveBeenCalledWith('small-model', { contextWindowBudget: 200_000 });
    expect(closeSession).toHaveBeenCalledWith(sessionId, 'runtime-refresh');
    expect(setModel).not.toHaveBeenCalled();
  });

  it('hot-switches idle Pi inside the same proxy identity without closing', async () => {
    const sessionId = rememberSession('runtime-set-model-pi-same-xai');
    setSessionProvider(sessionId, 'xai');
    const setModel = vi.fn(async () => {});
    const closeSession = vi.fn(async () => {});
    const maker: RuntimeSetModelMaker = {
      getSession: () => ({
        agentKind: 'pi',
        remoteHostId: null,
        model: 'grok-4.6',
        setModel,
        previewModelSwitch: vi.fn(async () => ({ action: 'hot' as const,
          targetContextWindow: 100_000, windowVerified: true })),
      }),
      listActiveSessions: () => [
        { id: sessionId, agentKind: 'pi', remoteHostId: null, isTurnRunning: () => false },
      ],
      closeSession,
    };

    await expect(applyRuntimeSetModelChange({
      maker,
      sessionId,
      model: 'grok-4.5',
      providerId: 'xai',
    })).resolves.toEqual({ status: 'applied' });

    expect(closeSession).not.toHaveBeenCalled();
    expect(setModel).toHaveBeenCalledWith('grok-4.5', { providerId: 'xai' });
    expect(getSessionProvider(sessionId)).toBe('xai');
  });

  it('defers a forced Pi rebuild while the session is compacting', async () => {
    const sessionId = rememberSession('runtime-set-model-pi-compacting');
    setSessionProvider(sessionId, 'xd');
    const setModel = vi.fn(async () => {});
    const closeSession = vi.fn(async () => {});
    const registerPendingCredentialSwitch = vi.fn();
    const live = {
      id: sessionId, agentKind: 'pi' as const, remoteHostId: null, model: 'gpt-6.3-astra',
      isTurnRunning: () => false, isCompacting: () => true,
      setModel,
      previewModelSwitch: vi.fn(async () => ({ action: 'hot' as const,
        targetContextWindow: 272_000, windowVerified: true })),
    };
    const maker: RuntimeSetModelMaker = {
      getSession: () => live,
      listActiveSessions: () => [live],
      closeSession,
    };

    await expect(applyRuntimeSetModelChange({
      maker,
      sessionId,
      model: 'gpt-6.3-astra',
      providerId: 'xd',
      forceSessionRebuild: true,
      registerPendingCredentialSwitch,
    })).resolves.toEqual({ status: 'deferred' });

    expect(closeSession).not.toHaveBeenCalled();
    expect(setModel).not.toHaveBeenCalled();
    expect(registerPendingCredentialSwitch).toHaveBeenCalledWith(sessionId, {
      model: 'gpt-6.3-astra',
      providerId: 'xd',
      forceSessionRebuild: true,
    });
  });

  it('defers a busy Pi proxy-identity switch until the turn boundary', async () => {
    const sessionId = rememberSession('runtime-set-model-pi-busy-xai-to-openai');
    setSessionProvider(sessionId, 'xai');
    const setModel = vi.fn(async () => {});
    const closeSession = vi.fn(async () => {});
    const registerPendingCredentialSwitch = vi.fn();
    const maker: RuntimeSetModelMaker = {
      getSession: () => ({
        agentKind: 'pi',
        remoteHostId: null,
        model: 'grok-4.6',
        setModel,
        previewModelSwitch: vi.fn(async () => ({ action: 'hot' as const,
          targetContextWindow: 100_000, windowVerified: true })),
      }),
      listActiveSessions: () => [
        { id: sessionId, agentKind: 'pi', remoteHostId: null, isTurnRunning: () => true },
      ],
      closeSession,
    };

    await expect(applyRuntimeSetModelChange({
      maker,
      sessionId,
      model: 'gpt-5.6-sol',
      providerId: 'openai',
      registerPendingCredentialSwitch,
    })).resolves.toEqual({ status: 'deferred' });

    expect(registerPendingCredentialSwitch).toHaveBeenCalledWith(sessionId, {
      model: 'gpt-5.6-sol',
      providerId: 'openai',
    });
    expect(closeSession).not.toHaveBeenCalled();
    expect(setModel).not.toHaveBeenCalled();
    expect(getSessionProvider(sessionId)).toBe('xai');
  });

  it.each((['claude-code', 'codex', 'pi'] as const).flatMap(agentKind => [null, 'ssh-host'].map(remoteHostId => ({ agentKind, remoteHostId }))))('reloads $agentKind context on $remoteHostId after the turn without cleanup', async ({ agentKind, remoteHostId }) => {
    const sessionId = rememberSession(`context-reload-${agentKind}`);
    setSessionProvider(sessionId, 'xd');
    let busy = true;
    const cleanup = vi.fn(async () => {});
    const closeSession = vi.fn(async () => {
      await rehydrateCloseSuppression.runOnCloseSideEffects(sessionId, cleanup);
    });
    const setModel = vi.fn(async () => {});
    const registerPendingCredentialSwitch = vi.fn();
    const maker: RuntimeSetModelMaker = {
      getSession: () => ({ agentKind, remoteHostId, model: 'same-model', setModel }),
      listActiveSessions: () => [{ id: sessionId, agentKind, remoteHostId, isTurnRunning: () => busy }],
      closeSession,
    };
    const input = { maker, sessionId, model: 'same-model', providerId: 'xd',
      forceSessionRebuild: true, registerPendingCredentialSwitch };
    await expect(applyRuntimeSetModelChange(input)).resolves.toEqual({ status: 'deferred' });
    expect(closeSession).not.toHaveBeenCalled();
    expect(registerPendingCredentialSwitch).toHaveBeenCalledWith(sessionId, { model: 'same-model', providerId: 'xd', forceSessionRebuild: true });
    busy = false;
    await expect(applyRuntimeSetModelChange(input)).resolves.toEqual({ status: 'applied', retiredRuntime: true });
    expect(closeSession).toHaveBeenCalledExactlyOnceWith(sessionId, 'runtime-refresh');
    expect(setModel).not.toHaveBeenCalled();
    expect(getSessionProvider(sessionId)).toBe('xd');
    expect(cleanup).not.toHaveBeenCalled();
    await rehydrateCloseSuppression.runOnCloseSideEffects(sessionId, cleanup);
    expect(cleanup).toHaveBeenCalledOnce();
  });

  it('rebuilds an idle Orca Worker instead of hot-switching its live model', async () => {
    const sessionId = rememberSession('runtime-set-model-orca-worker-rebuild');
    setSessionProvider(sessionId, 'xd');
    const setModel = vi.fn(async () => {});
    const closeSession = vi.fn(async () => {});
    const maker: RuntimeSetModelMaker = {
      getSession: () => ({
        agentKind: 'codex',
        remoteHostId: null,
        model: 'gpt-5.5',
        setModel,
      }),
      listActiveSessions: () => [
        { id: sessionId, agentKind: 'codex', remoteHostId: null, isTurnRunning: () => false },
      ],
      closeSession,
    };

    await expect(applyRuntimeSetModelChange({
      maker,
      sessionId,
      model: 'gpt-5.4',
      providerId: 'xd',
      forceSessionRebuild: true,
      clearPendingCredentialSwitch: vi.fn(),
    })).resolves.toEqual({ status: 'applied', retiredRuntime: true });

    expect(closeSession).toHaveBeenCalledWith(sessionId, 'runtime-refresh');
    expect(setModel).not.toHaveBeenCalled();
  });

  it('rebuilds an idle Codex Session when its handle reports a context-host boundary', async () => {
    const sessionId = rememberSession('runtime-set-model-context-host-rebuild');
    setSessionProvider(sessionId, 'mygpt');
    const setModel = vi.fn(async () => {});
    const requiresModelSwitchRebuild = vi.fn(async () => true);
    const closeSession = vi.fn(async () => {});
    const maker: RuntimeSetModelMaker = {
      getSession: () => ({
        agentKind: 'codex',
        remoteHostId: null,
        model: 'gpt-5.4',
        setModel,
        requiresModelSwitchRebuild,
      }),
      listActiveSessions: () => [
        { id: sessionId, agentKind: 'codex', remoteHostId: null, isTurnRunning: () => false },
      ],
      closeSession,
    };

    await expect(applyRuntimeSetModelChange({
      maker,
      sessionId,
      model: 'gpt-5.6-sol',
      providerId: 'mygpt',
      clearPendingCredentialSwitch: vi.fn(),
    })).resolves.toEqual({ status: 'applied', retiredRuntime: true });

    expect(requiresModelSwitchRebuild).toHaveBeenCalledWith('gpt-5.6-sol', {
      providerId: 'mygpt',
    });
    expect(closeSession).toHaveBeenCalledWith(sessionId, 'runtime-refresh');
    expect(setModel).not.toHaveBeenCalled();
  });

  it('prioritizes a provider thread relink over context-host rebuild preflight', async () => {
    const sessionId = rememberSession('runtime-set-model-relink-before-context-host');
    setSessionProvider(sessionId, 'mygpt');
    const order: string[] = [];
    const requiresModelSwitchRebuild = vi.fn(async () => true);
    const setModel = vi.fn(async () => {});
    const relinkCodexThread = vi.fn(async () => {
      order.push('relink');
    });
    const maker: RuntimeSetModelMaker = {
      getSession: () => ({
        agentKind: 'codex',
        remoteHostId: null,
        model: 'gpt-5.6-sol',
        setModel,
        requiresModelSwitchRebuild,
      }),
      listActiveSessions: () => [
        { id: sessionId, agentKind: 'codex', remoteHostId: null, isTurnRunning: () => false },
      ],
      closeSession: vi.fn(async () => {
        order.push('close');
      }),
    };

    await expect(applyRuntimeSetModelChange({
      maker,
      sessionId,
      model: 'gpt-5.6-sol',
      providerId: 'mygpt',
      requiresCodexThreadRelink: true,
      relinkCodexThread,
    })).resolves.toEqual({ status: 'applied', persistedRoute: true, retiredRuntime: true });

    expect(order).toEqual(['close', 'relink']);
    expect(requiresModelSwitchRebuild).not.toHaveBeenCalled();
    expect(setModel).not.toHaveBeenCalled();
  });

  it('defers a busy Codex context-host rebuild to the turn boundary', async () => {
    const sessionId = rememberSession('runtime-set-model-context-host-defer');
    setSessionProvider(sessionId, 'mygpt');
    const registerPendingCredentialSwitch = vi.fn();
    const setModel = vi.fn(async () => {});
    const maker: RuntimeSetModelMaker = {
      getSession: () => ({
        agentKind: 'codex',
        remoteHostId: null,
        model: 'gpt-5.4',
        setModel,
        requiresModelSwitchRebuild: async () => true,
      }),
      listActiveSessions: () => [
        { id: sessionId, agentKind: 'codex', remoteHostId: null, isTurnRunning: () => true },
      ],
      closeSession: vi.fn(async () => {}),
    };

    await expect(applyRuntimeSetModelChange({
      maker,
      sessionId,
      model: 'gpt-5.6-sol',
      providerId: 'mygpt',
      registerPendingCredentialSwitch,
    })).resolves.toEqual({ status: 'deferred' });

    expect(registerPendingCredentialSwitch).toHaveBeenCalledWith(sessionId, {
      forceSessionRebuild: true,
      model: 'gpt-5.6-sol',
      providerId: 'mygpt',
    });
    expect(setModel).not.toHaveBeenCalled();
  });

  it('defers a busy Orca Worker rebuild to the turn boundary', async () => {
    const sessionId = rememberSession('runtime-set-model-orca-worker-defer');
    setSessionProvider(sessionId, 'xd');
    const registerPendingCredentialSwitch = vi.fn();
    const setModel = vi.fn(async () => {});
    const maker: RuntimeSetModelMaker = {
      getSession: () => ({
        agentKind: 'codex',
        remoteHostId: null,
        model: 'gpt-5.5',
        setModel,
      }),
      listActiveSessions: () => [
        { id: sessionId, agentKind: 'codex', remoteHostId: null, isTurnRunning: () => true },
      ],
      closeSession: vi.fn(async () => {}),
    };

    await expect(applyRuntimeSetModelChange({
      maker,
      sessionId,
      model: 'gpt-5.4',
      providerId: 'xd',
      forceSessionRebuild: true,
      registerPendingCredentialSwitch,
    })).resolves.toEqual({ status: 'deferred' });

    expect(registerPendingCredentialSwitch).toHaveBeenCalledWith(sessionId, {
      forceSessionRebuild: true,
      model: 'gpt-5.4',
      providerId: 'xd',
    });
    expect(setModel).not.toHaveBeenCalled();
  });

  it('falls back to the busy throw when no pending channel is injected', async () => {
    const sessionId = rememberSession('runtime-set-model-defer-no-channel');
    setSessionProvider(sessionId, 'openai');
    const maker: RuntimeSetModelMaker = {
      getSession: () => ({
        agentKind: 'codex',
        remoteHostId: null,
        model: 'gpt-5.5',
        setModel: vi.fn(async () => {}),
      }),
      listActiveSessions: () => [
        { id: sessionId, agentKind: 'codex', remoteHostId: null, isTurnRunning: () => true },
      ],
      closeSession: vi.fn(async () => {}),
    };

    await expect(
      applyRuntimeSetModelChange({
        maker,
        sessionId,
        model: 'gpt-5.5',
        providerId: 'xd',
      }),
    ).rejects.toThrow(/busy/);
    expect(getSessionProvider(sessionId)).toBe('openai');
  });
});

describe('context configuration refresh across live routes', () => {
  it('rejects a Pi catalog refresh without the host window transaction', async () => {
    const id = rememberSession('pi-refresh-no-window-host');
    const session = { id, agentKind: 'pi' as const, model: 'model',
      setModel: vi.fn(), requiresModelSwitchRebuild: vi.fn(() => true),
      previewModelSwitch: vi.fn(async () => ({ action: 'refresh' as const, targetContextWindow: 32_000, windowVerified: false })) };
    const closeSession = vi.fn();
    await expect(refreshActiveModelContextSettings({
      runtime: { maker: { getSession: () => session, listActiveSessions: () => [session], closeSession } },
      inferProviderId: () => 'xd', assertCurrent: () => {}, hasPendingSelection: () => false,
      withSessionLock: withSendToSessionLock,
    })).rejects.toThrow('model-window host transaction');
    expect(session.setModel).not.toHaveBeenCalled();
    expect(closeSession).not.toHaveBeenCalled();
  });
  it.each([false, true])('refreshes an ambiguous implicit source only when its actual runtime budget changed (%s)', async (changed) => {
    const id = rememberSession('implicit-context-refresh');
    const closeSession = vi.fn();
    const session = { id, agentKind: 'claude-code' as const, model: 'shared', setModel: vi.fn(),
      requiresModelSwitchRebuild: vi.fn(() => changed) };
    await refreshActiveModelContextSettings({
      runtime: { maker: { getSession: () => session, listActiveSessions: () => [session], closeSession } },
      targets: [{ agent: 'claude-code', providerId: 'xd', modelId: 'shared' }],
      inferProviderId: () => null, assertCurrent: () => {}, hasPendingSelection: () => false,
      withSessionLock: withSendToSessionLock,
    });
    expect(session.requiresModelSwitchRebuild).toHaveBeenCalled();
    expect(closeSession).toHaveBeenCalledTimes(changed ? 1 : 0);
    expect(getSessionProvider(id)).toBeNull();
  });

  it.each(['explicit', 'default'] as const)('preserves accepted runtime and harness selections during a %s refresh', async (kind) => {
    const switches = createPendingAgentSwitchRegistry();
    const ids = ['remote-pending-route', 'pending-harness'];
    const sessions = ids.map((id) => ({ id: rememberSession(id), agentKind: 'codex' as const,
      model: 'old-model', setModel: vi.fn(), isTurnRunning: () => true,
      requiresModelSwitchRebuild: vi.fn(() => true) }));
    const next = { agentKind: 'codex' as const, model: 'next-model', providerId: 'next-provider', effort: null, fastMode: false };
    acceptSessionRuntimeMutation({ sessionId: ids[0]!, source: 'agent', deferred: true, profile: next });
    switches.set(ids[1]!, { targetAgentKind: 'pi', model: 'pi-model', providerId: 'pi-provider' });
    const registerPendingCredentialSwitch = vi.fn();
    const closeSession = vi.fn();
    try {
      await refreshActiveModelContextSettings({
        runtime: { maker: { getSession: (id) => sessions.find((s) => s.id === id), listActiveSessions: () => sessions, closeSession },
          isSessionInTurn: () => true, registerPendingCredentialSwitch },
        ...(kind === 'explicit' ? { targets: [{ agent: 'codex' as const, providerId: 'old-provider', modelId: 'old-model' }] } : {}),
        inferProviderId: () => 'old-provider', assertCurrent: () => {}, withSessionLock: withSendToSessionLock,
        hasPendingSelection: (id) => !!getPendingSessionRuntimeMutation(id) || !!switches.get(id),
      });
      expect(closeSession).not.toHaveBeenCalled();
      expect(registerPendingCredentialSwitch).not.toHaveBeenCalled();
      expect(getPendingSessionRuntimeMutation(ids[0]!)?.profile).toEqual(next);
      expect(switches.get(ids[1]!)?.model).toBe('pi-model');
    } finally { clearSessionRuntimeControlState(ids[0]!); }
  });

  it('rechecks accepted selections after asynchronous context preflight', async () => {
    const id = rememberSession('context-preflight-selection');
    let pending = false;
    const closeSession = vi.fn();
    const registerPendingCredentialSwitch = vi.fn();
    const session = { id, agentKind: 'pi' as const, model: 'old', setModel: vi.fn(),
      requiresModelSwitchRebuild: async () => { pending = true; return true; } };
    await refreshActiveModelContextSettings({
      runtime: { maker: { getSession: () => session, listActiveSessions: () => [session], closeSession }, registerPendingCredentialSwitch },
      inferProviderId: () => 'xd', assertCurrent: () => {}, hasPendingSelection: () => pending,
      withSessionLock: withSendToSessionLock,
      applyPiRefresh: vi.fn(),
    });
    expect(closeSession).not.toHaveBeenCalled();
    expect(registerPendingCredentialSwitch).not.toHaveBeenCalled();
  });

  it('marks a busy Pi catalog refresh as automatic before its pending boundary', async () => {
    const id = rememberSession('pi-busy-catalog-refresh');
    const session = { id, agentKind: 'pi' as const, model: 'same-model',
      setModel: vi.fn(),
      isTurnRunning: () => true,
      requiresModelSwitchRebuild: vi.fn(async () => true),
      previewModelSwitch: vi.fn(async () => ({ action: 'refresh' as const, targetContextWindow: 32_000, windowVerified: false })),
    };
    const registerPendingCredentialSwitch = vi.fn();
    await refreshActiveModelContextSettings({
      runtime: { maker: { getSession: () => session, listActiveSessions: () => [session], closeSession: vi.fn() },
        isSessionInTurn: () => true, registerPendingCredentialSwitch },
      inferProviderId: () => 'xd', assertCurrent: () => {}, hasPendingSelection: () => false,
      withSessionLock: withSendToSessionLock, applyPiRefresh: vi.fn(),
    });
    expect(registerPendingCredentialSwitch).toHaveBeenCalledExactlyOnceWith(id, {
      model: 'same-model', providerId: null, selectionSource: 'agent',
    });
  });

  it.each(['explicit', 'default'] as const)('refreshes all three engines for a %s edit while preserving other routes and pending choices', async (kind) => {
    const ids = ['claude-code', 'codex', 'pi', 'other-route', 'pending'] as const;
    const sessions = ids.map((id) => {
      rememberSession(id);
      setSessionProvider(id, id === 'other-route' ? 'other' : 'xd');
      return { id, agentKind: id === 'other-route' || id === 'pending' ? 'pi' as const : id,
        model: 'shared-model', setModel: vi.fn(async () => {}),
        previewModelSwitch: vi.fn(async () => ({ action: (id === 'other-route' ? 'hot' : 'refresh') as 'hot' | 'refresh', targetContextWindow: 64_000, windowVerified: false })),
        requiresModelSwitchRebuild: vi.fn(() => id !== 'other-route'), isTurnRunning: () => false };
    });
    const closeSession = vi.fn(async (_sessionId: string) => {});
    const applyPiRefresh = vi.fn(async () => {});
    await refreshActiveModelContextSettings({
      runtime: { maker: { getSession: (id) => sessions.find((s) => s.id === id), listActiveSessions: () => sessions, closeSession },
        getPendingCredentialSwitch: (id) => id === 'pending' ? { model: 'next-model', providerId: 'xd' } : undefined },
      ...(kind === 'explicit' ? { targets: sessions.slice(0, 3).map((s) => ({ agent: s.agentKind, providerId: 'xd', modelId: s.model })) } : {}),
      hasPendingSelection: () => false, withSessionLock: async (_id, run) => run(),
      applyPiRefresh,
      inferProviderId: () => null, assertCurrent: () => {},
    });
    expect(closeSession.mock.calls.map(([id]) => id)).toEqual(['claude-code', 'codex']);
    expect(applyPiRefresh).toHaveBeenCalledExactlyOnceWith('pi', 'shared-model', 'xd');
    expect(sessions[4]!.requiresModelSwitchRebuild).not.toHaveBeenCalled();
  });

  it.each(['claude-code', 'codex'] as const)('retains a failed %s catalog reload and continues later tasks', async (agentKind) => {
    const sessions = ['failed', 'later'].map(suffix => ({
      id: rememberSession(`catalog-${agentKind}-${suffix}`), agentKind, remoteHostId: 'ssh-host',
      model: 'model', setModel: vi.fn(), requiresModelSwitchRebuild: () => true,
    }));
    const registerPendingCredentialSwitch = vi.fn();
    const closeSession = vi.fn(async () => {}).mockRejectedValueOnce(new Error('temporary transport failure'));
    await refreshActiveModelContextSettings({
      runtime: { maker: { listActiveSessions: () => sessions, getSession: id => sessions.find(s => s.id === id), closeSession },
        registerPendingCredentialSwitch },
      hasPendingSelection: () => false, withSessionLock: withSendToSessionLock,
      inferProviderId: () => 'xd', assertCurrent: () => {},
    });
    expect(closeSession.mock.calls).toEqual([[sessions[0]!.id, 'runtime-refresh'], [sessions[1]!.id, 'runtime-refresh']]);
    expect(registerPendingCredentialSwitch).toHaveBeenCalledExactlyOnceWith(sessions[0]!.id, {
      model: 'model', providerId: null, forceSessionRebuild: true,
    });
  });

  it('reports a failed Pi refresh and continues to the next task without retiring either runtime', async () => {
    const sessions = ['failed', 'later'].map(suffix => ({
      id: rememberSession(`catalog-pi-${suffix}`), agentKind: 'pi' as const,
      model: 'model', setModel: vi.fn(), requiresModelSwitchRebuild: () => true,
      previewModelSwitch: vi.fn(async () => ({ action: 'refresh' as const, targetContextWindow: 64_000, windowVerified: false })),
    }));
    const closeSession = vi.fn();
    const applyPiRefresh = vi.fn(async (id: string) => {
      if (id === sessions[0]!.id) throw new Error('native refresh failed');
    });
    await refreshActiveModelContextSettings({
      runtime: { maker: { listActiveSessions: () => sessions, getSession: id => sessions.find(s => s.id === id), closeSession } },
      applyPiRefresh, hasPendingSelection: () => false, withSessionLock: withSendToSessionLock,
      inferProviderId: () => 'xd', assertCurrent: () => {},
    });
    expect(closeSession).not.toHaveBeenCalled();
    expect(applyPiRefresh).toHaveBeenCalledTimes(2);
  });

  it.each(['selection', 'account'] as const)('preserves a newer %s change while a catalog close fails', async (change) => {
    const id = rememberSession(`catalog-close-${change}`);
    let changed = false;
    const session = { id, agentKind: 'pi' as const, remoteHostId: 'ssh-host', model: 'model',
      setModel: vi.fn(), requiresModelSwitchRebuild: () => true,
      previewModelSwitch: vi.fn(async () => ({ action: 'refresh' as const, targetContextWindow: 64_000, windowVerified: false })) };
    const registerPendingCredentialSwitch = vi.fn();
    const run = refreshActiveModelContextSettings({
      runtime: { maker: { listActiveSessions: () => [session], getSession: () => session,
        closeSession: async () => { changed = true; throw new Error('close failed'); } }, registerPendingCredentialSwitch },
      applyPiRefresh: async () => { changed = true; throw new Error('native refresh failed'); },
      hasPendingSelection: () => changed && change === 'selection', withSessionLock: withSendToSessionLock,
      inferProviderId: () => 'xd', assertCurrent: () => { if (changed && change === 'account') throw new Error('owner changed'); },
    });
    if (change === 'account') await expect(run).rejects.toThrow('owner changed');
    else await expect(run).resolves.toBeUndefined();
    expect(registerPendingCredentialSwitch).not.toHaveBeenCalled();
  });

  it('stops a default refresh if the account changes during native preflight', async () => {
    const sessionId = rememberSession('owner-context-refresh');
    let current = true;
    const closeSession = vi.fn(async (_sessionId: string) => {});
    const session = { id: sessionId, agentKind: 'claude-code' as const, model: 'model', setModel: vi.fn(async () => {}),
      requiresModelSwitchRebuild: async () => { current = false; return true; } };
    await expect(refreshActiveModelContextSettings({
      runtime: { maker: { getSession: () => session, listActiveSessions: () => [session], closeSession } },
      hasPendingSelection: () => false, withSessionLock: async (_id, run) => run(),
      inferProviderId: () => 'xd', assertCurrent: () => { if (!current) throw new Error('owner changed'); },
    })).rejects.toThrow('owner changed');
    expect(closeSession).not.toHaveBeenCalled();
  });
});

describe('Claude native account switching', () => {
  it.each([
    ['claude-a', 'claude-b'], ['claude-b', 'claude-a'],
    ['anthropic', 'claude-a'], ['claude-a', 'anthropic'],
    ['xd', 'claude-a'], ['claude-a', 'xd'],
  ].flatMap(([from, to]) => ([false, true, 'race'] as const).map(busy => ({ from, to, busy }))))(
    'rebuilds $from to $to at the safe boundary (busy=$busy)', async ({ from, to, busy }) => {
      const original = BUNDLED_CATALOG.providers.find(p => p.id === 'anthropic')!;
      setCustomProviders(['claude-a', 'claude-b'].map(id => ({ ...original, id,
        auth: { method: 'oauth' as const, native: 'claude' as const }, source: 'user' as const })));
      const sessionId = rememberSession(`claude-accounts-${from}-${to}-${busy}`);
      setSessionProvider(sessionId, from);
      let running = busy !== false;
      const isTurnRunning = vi.fn(() => running);
      if (busy === 'race') isTurnRunning.mockReturnValueOnce(false);
      const setModel = vi.fn(async () => {});
      const cleanup = vi.fn(async () => {});
      const closeSession = vi.fn(async (id: string) => {
        expect(getSessionProvider(id)).toBe(from);
        await rehydrateCloseSuppression.runOnCloseSideEffects(id, cleanup);
      });
      const maker: RuntimeSetModelMaker = {
        getSession: () => ({ agentKind: 'claude-code', model: 'claude-opus-5', setModel }),
        listActiveSessions: () => [
          { id: sessionId, agentKind: 'claude-code', isTurnRunning },
          { id: 'other-task', agentKind: 'claude-code', isTurnRunning: () => true },
        ], closeSession,
      };
      const pending = new PendingCredentialSwitchService({ maker });
      try {
        const result = await applyRuntimeSetModelChange({ maker, sessionId, model: 'claude-opus-5', providerId: to,
          registerPendingCredentialSwitch: (id, target) => pending.register(id, target) });
        if (busy) {
          expect(result.status).toBe('deferred');
          expect(getSessionProvider(sessionId)).toBe(from);
          expect(closeSession).not.toHaveBeenCalled();
          await pending.onTurnSettled(sessionId);
          expect(closeSession).not.toHaveBeenCalled();
          running = false;
          closeSession.mockRejectedValueOnce(new Error('process still alive'));
          await pending.onTurnSettled(sessionId);
          expect(getSessionProvider(sessionId)).toBe(from);
          expect(pending.has(sessionId)).toBe(true);
          await pending.onTurnSettled(sessionId);
          expect(pending.has(sessionId)).toBe(false);
        } else {
          expect(result.status).toBe('applied');
        }
        expect(getSessionProvider(sessionId)).toBe(to);
        expect(closeSession).toHaveBeenLastCalledWith(sessionId, 'runtime-refresh');
        expect(setModel).not.toHaveBeenCalled();
        expect(cleanup).not.toHaveBeenCalled();
      } finally { pending.clear(sessionId); }
    },
  );
  it('keeps the same native account process for model-only changes', async () => {
    const original = BUNDLED_CATALOG.providers.find(p => p.id === 'anthropic')!;
    setCustomProviders([{ ...original, id: 'claude-a', auth: { method: 'oauth', native: 'claude' }, source: 'user' }]);
    const sessionId = rememberSession('claude-same-account');
    setSessionProvider(sessionId, 'claude-a');
    const setModel = vi.fn(async () => {}), closeSession = vi.fn(async () => {});
    await applyRuntimeSetModelChange({ sessionId, model: 'claude-fable-5',
      maker: { getSession: () => ({ agentKind: 'claude-code', model: 'claude-opus-5', setModel }),
        listActiveSessions: () => [{ id: sessionId, agentKind: 'claude-code', isTurnRunning: () => true }], closeSession } });
    expect(setModel).toHaveBeenCalled();
    expect(closeSession).not.toHaveBeenCalled();
  });
});

describe('Pi native OpenAI account switching', () => {
  it.each([
    ['openai', 'account-b'], ['account-b', 'openai'], ['account-b', 'account-c'],
  ])('hot switches %s to %s without closing native history', async (from, to) => {
    const original = BUNDLED_CATALOG.providers.find(p => p.id === 'openai')!;
    setCustomProviders(['account-b', 'account-c'].map(id => ({ ...original, id,
      auth: { method: 'oauth' as const, native: 'codex' as const }, source: 'user' as const })));
    const sessionId = rememberSession(`pi-accounts-${from}-${to}`);
    setSessionProvider(sessionId, from);
    const setModel = vi.fn(async () => {});
    const closeSession = vi.fn(async () => {});
    const maker: RuntimeSetModelMaker = {
      getSession: () => ({ agentKind: 'pi', remoteHostId: null, model: 'chatgpt/gpt-5.6-luna', setModel,
        previewModelSwitch: vi.fn(async () => ({ action: 'hot' as const,
          targetContextWindow: 100_000, windowVerified: true })) }),
      listActiveSessions: () => [{ id: sessionId, agentKind: 'pi', isTurnRunning: () => false }], closeSession,
    };
    await applyRuntimeSetModelChange({ maker, sessionId, model: 'chatgpt/gpt-5.6-luna', providerId: to,
      assertSessionCloseSupported: () => { throw new Error('must not close'); } });
    expect(closeSession).not.toHaveBeenCalled();
    expect(setModel).toHaveBeenCalledWith('chatgpt/gpt-5.6-luna', { providerId: to });
    expect(getSessionProvider(sessionId)).toBe(to);
    setModel.mockRejectedValueOnce(new Error('target not in startup snapshot'));
    await expect(applyRuntimeSetModelChange({ maker, sessionId, model: 'missing', providerId: from }))
      .rejects.toThrow('target not in startup snapshot');
    expect(getSessionProvider(sessionId)).toBe(to);
    expect(closeSession).not.toHaveBeenCalled();
  });
  it('defers a native account switch until the current Pi turn finishes', async () => {
    const original = BUNDLED_CATALOG.providers.find(p => p.id === 'openai')!;
    setCustomProviders([{ ...original, id: 'account-b', auth: { method: 'oauth', native: 'codex' }, source: 'user' }]);
    const sessionId = rememberSession('pi-account-busy');
    setSessionProvider(sessionId, 'openai');
    const setModel = vi.fn(async () => {}), closeSession = vi.fn(async () => {});
    const registerPendingCredentialSwitch = vi.fn();
    const result = await applyRuntimeSetModelChange({
      sessionId, model: 'chatgpt/gpt-5.6-luna', providerId: 'account-b', registerPendingCredentialSwitch,
      maker: { getSession: () => ({ agentKind: 'pi', model: 'chatgpt/gpt-5.6-luna', setModel,
        previewModelSwitch: vi.fn(async () => ({ action: 'hot' as const,
          targetContextWindow: 100_000, windowVerified: true })) }),
        listActiveSessions: () => [{ id: sessionId, agentKind: 'pi', isTurnRunning: () => true }], closeSession },
    });
    expect(result.status).toBe('deferred');
    expect(registerPendingCredentialSwitch).toHaveBeenCalledWith(sessionId, { model: 'chatgpt/gpt-5.6-luna', providerId: 'account-b' });
    expect(getSessionProvider(sessionId)).toBe('openai');
    expect(setModel).not.toHaveBeenCalled();
    expect(closeSession).not.toHaveBeenCalled();
  });
});
