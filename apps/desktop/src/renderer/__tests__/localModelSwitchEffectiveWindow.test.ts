import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readProviderShareGroupSize } from '@cindy/device-link';
import { remoteInvocationModels } from '@cindy/model-providers';

import { assessModelSwitchContext, MODEL_WINDOW_SWITCH_FORCE_REBUILD_PCT,
  shouldBlockLegacyRemotePiModelWindowSwitch } from '../../shared/modelSwitchAssessment';
import { isProviderShareAgentDeviceId } from '../../shared/providerShare';
import { resolveRemoteContextWindow } from '../../shared/sessionContextWindow';
import { normalizeContextWindowBudget } from '../../shared/sessionContextWindowBudget';
import { isAgentSwitchEchoConfigConsistent, resolveAgentSwitchAckAction } from '../components/new-chat/agentSwitchConfirmation';
import { resolveProviderModelContextWindow } from '../lib/providerModels';

const source = ts.createSourceFile('ChatInput.tsx', readFileSync(resolve(__dirname,
  '../components/new-chat/ChatInput.tsx'), 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const callbacks = new Map<string, string>();
function visit(node: ts.Node) {
  if (ts.isVariableDeclaration(node) && node.initializer && ts.isCallExpression(node.initializer) &&
      ['confirmModelSwitchContextGuard', 'performAgentSwitch'].includes(node.name.getText(source))) {
    callbacks.set(node.name.getText(source), node.initializer.arguments[0].getText(source));
  }
  ts.forEachChild(node, visit);
}
visit(source);

const unverifiedPlaceholder = {
  id: 'custom-model', name: 'Custom Model', contextWindow: 500_000,
  contextWindowVerified: false, efforts: [], defaultEffort: null,
};
const explicit500k = {
  id: 'custom-model', name: 'Custom Model', contextWindow: 500_000,
  contextWindowVerified: true, contextWindowExplicit: true, efforts: [], defaultEffort: null,
};
const verifiedSmall = {
  id: 'small-model', name: 'Small Model', contextWindow: 200_000,
  contextWindowVerified: true, efforts: [], defaultEffort: null,
};
const verifiedDefault = {
  id: 'custom-model', name: 'Custom Model', contextWindow: 200_000, contextWindowMax: 1_000_000,
  contextWindowVerified: true, efforts: [], defaultEffort: null,
};
const verified400kMax1m = {
  id: 'custom-model', name: 'Custom Model', contextWindow: 400_000, contextWindowMax: 1_000_000,
  contextWindowVerified: true, efforts: [], defaultEffort: null,
};
const unverifiedOverride = {
  id: 'custom-model', name: 'Custom Model', contextWindow: 500_000, contextWindowOverride: 300_000,
  contextWindowVerified: false, efforts: [], defaultEffort: null,
};
const verifiedOverrideUp = {
  id: 'custom-model', name: 'Custom Model', contextWindow: 200_000, contextWindowMax: 1_000_000,
  contextWindowOverride: 400_000, contextWindowVerified: true, efforts: [], defaultEffort: null,
};
const verifiedOverrideDown = {
  id: 'custom-model', name: 'Custom Model', contextWindow: 400_000, contextWindowMax: 1_000_000,
  contextWindowOverride: 200_000, contextWindowVerified: true, efforts: [], defaultEffort: null,
};
const provider = (models: unknown[], overrides: Record<string, unknown> = {}) => ({
  id: 'custom-source', name: 'Custom Source', connected: true, remoteInvocationEnabled: true,
  agents: ['claude-code'], routing: { 'claude-code': {} }, models: { 'claude-code': models }, ...overrides,
});
const piProvider = (models: unknown[]) => ({
  id: 'custom-source', name: 'Custom Source', connected: true, remoteInvocationEnabled: true,
  agents: ['pi'], routing: { pi: {} }, models: { pi: models },
});

function boundsFor(overrides: Record<string, unknown> = {}) {
  return {
    providerId: 'custom-source', defaultWindow: 500_000, maxWindow: null, modelLimit: null,
    budget: null, budgetCustomized: false, defaultEffectiveWindow: null,
    maxEffectiveWindow: null, effectiveWindowsReported: true,
    ...overrides,
  };
}

function setup(options: {
  providers: unknown[];
  used?: number;
  current?: number;
  runtimeAgentKind?: string;
  currentModelAgentKind?: string;
  effectiveSourceId?: string;
  remoteHostId?: string | null;
  orcaRole?: string | null;
  agentDeviceId?: string | null;
} = { providers: [provider([unverifiedPlaceholder])] }) {
  const toast = { error: vi.fn(), warning: vi.fn(), success: vi.fn() };
  const context = { contextTokens: options.used ?? 600_000, contextWindow: options.current ?? 1_000_000, isRunning: false };
  const switchSessionAgent = vi.fn(async () => ({ deferred: true, switched: false }));
  const bindings = {
    sessionId: 's1',
    remoteHostId: options.remoteHostId ?? null,
    sessionOrcaRole: options.orcaRole ?? null,
    settingsLocked: false,
    runtimeAgentKind: options.runtimeAgentKind ?? 'claude-code',
    currentModelAgentKind: options.currentModelAgentKind ?? 'claude-code',
    activeModel: 'old-model',
    effectiveSourceId: options.effectiveSourceId ?? 'old-provider',
    activeEffort: 'high',
    deviceLinkDeviceId: undefined,
    hostSupportsRemoteModelWindowRebuild: false,
    agentLocationAware: options.agentDeviceId != null,
    agentDeviceId: options.agentDeviceId ?? null,
    effectiveAgentDeviceId: options.agentDeviceId ?? null,
    currentSessionIdRef: { current: 's1' },
    providers: options.providers,
    remoteProviders: { providers: [] },
    piCaps: { capabilities: {} },
    ccCaps: { capabilities: {} },
    codexCaps: { capabilities: {} },
    modelMemory: null,
    makerChatStore: {
      getSnapshot: () => ({ agentStatus: context }),
      getAgentSwitchIntent: (): unknown => null,
      getAgentSwitchIntentRev: () => 0,
      noteAgentSwitchIntent: vi.fn(),
      noteAgentSwitched: vi.fn(),
      clearAgentSwitchIntent: vi.fn(),
    },
    getSessionDeviceId: () => undefined,
    effectiveSourceIdForModel: (list: unknown, id: string | null | undefined) =>
      id ?? (list as Array<{ id: string }>)[0]?.id ?? null,
    resolveProviderModelContextWindow,
    resolveRemoteContextWindow,
    remoteInvocationModels,
    readProviderShareGroupSize,
    normalizeContextWindowBudget,
    isProviderShareAgentDeviceId,
    getModelById: () => undefined,
    assessModelSwitchContext,
    MODEL_WINDOW_SWITCH_FORCE_REBUILD_PCT,
    shouldBlockLegacyRemotePiModelWindowSwitch,
    resolveModelEfforts: () => ({ efforts: ['high'], defaultEffort: 'high' }),
    resolveRequestedEffort: () => 'high',
    getRememberedEffort: () => undefined,
    resolveFastSupported: () => false,
    hasPendingAgentSendDispatch: () => false,
    nextAgentSwitchWriteSeq: () => 1,
    getAgentSwitchWriteSeq: () => 1,
    beginAgentSwitchOperation: () => vi.fn(),
    reserveAgentSwitchExclusive: () => ({ ready: Promise.resolve(), release: vi.fn() }),
    isSessionScopeCurrent: (a: string, b: string) => a === b,
    makerApiFor: () => ({ switchSessionAgent }),
    makerApiForDevice: () => ({ switchSessionAgent }),
    resolveAgentSwitchAckAction,
    isAgentSwitchEchoConfigConsistent,
    syncSessionDraftModelPrefs: vi.fn(),
    syncRelocatedModelPrefs: vi.fn(),
    rememberCatalogModelPrefs: vi.fn(),
    taskComputerModelMemory: null,
    cancelUnsupportedSlashInitialSubmit: vi.fn(),
    storageKeyForDraftRef: { current: 's1' },
    mapIpcErrorToI18nKey: (error: unknown) => {
      throw error;
    },
    t: (key: string) => key,
    toast,
  };
  const compiled = ts.transpileModule(`const confirmModelSwitchContextGuard = ${callbacks.get('confirmModelSwitchContextGuard')};
    return { guard: confirmModelSwitchContextGuard,
      performAgentSwitch: ${callbacks.get('performAgentSwitch')} };`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const picked = new Function(...Object.keys(bindings), compiled)(...Object.values(bindings)) as {
    guard: (
      modelId: string,
      sourceRemoteDeviceId?: string,
      targetProviderId?: string | null,
      verifiedTargetContextWindow?: number,
      verifiedContextTokens?: number,
      requireDestructiveConfirmation?: boolean,
      stagingSameAgentSelection?: boolean,
    ) => Promise<boolean | number>;
    performAgentSwitch: (
      targetAgentKind: 'claude-code' | 'codex' | 'pi',
      newModelId: string,
      providerId?: string | null,
    ) => Promise<boolean>;
  };
  return {
    guard: picked.guard,
    performAgentSwitch: picked.performAgentSwitch,
    switchSessionAgent,
    bindings,
    toast,
  };
}

async function withBoundsLookup<T>(
  lookup: () => Promise<Record<string, unknown> | null | undefined>,
  run: (getBounds: ReturnType<typeof vi.fn>, getLimit: ReturnType<typeof vi.fn>) => Promise<T>,
  options: { shareLimit?: number | null; getLimit?: () => Promise<unknown> } = {},
): Promise<T> {
  const getBounds = vi.fn(lookup);
  const getLimit = vi.fn(options.getLimit ?? (async () => ({
    limit: options.shareLimit ?? null,
    isCustomized: options.shareLimit != null,
  })));
  const original = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = {
    electronAPI: { maker: { getSessionContextWindowBounds: getBounds, getModelContextLimit: getLimit } },
  };
  try {
    return await run(getBounds, getLimit);
  } finally {
    if (original === undefined) delete (globalThis as { window?: unknown }).window;
    else (globalThis as { window?: unknown }).window = original;
  }
}

async function withBounds<T>(
  bounds: Record<string, unknown> | null,
  run: (getBounds: ReturnType<typeof vi.fn>, getLimit: ReturnType<typeof vi.fn>) => Promise<T>,
  options: { shareLimit?: number | null; getLimit?: () => Promise<unknown> } = {},
): Promise<T> {
  return withBoundsLookup(async () => bounds, run, options);
}

afterEach(() => {
  const global = globalThis as { window?: unknown };
  if (global.window === undefined) delete global.window;
});

describe('local non-Pi model switch confirmation window', () => {
  it('does not pre-confirm the unverified 500K placeholder on a manual local switch', async () => {
    const h = setup({ providers: [provider([unverifiedPlaceholder])], used: 600_000 });
    await withBounds(boundsFor(), async (getBounds) => {
      await expect(h.guard('custom-model', undefined, 'custom-source')).resolves.toBe(true);
      expect(getBounds).toHaveBeenCalledWith('s1', {
        agent: 'claude-code', providerId: 'custom-source', model: 'custom-model',
      });
    });
  });

  it('lets the main process decide when the effective target window cannot be determined yet', async () => {
    const h = setup({ providers: [provider([unverifiedPlaceholder])], used: 600_000 });
    await withBounds(boundsFor(), async () => {
      await expect(
        h.guard('custom-model', undefined, 'custom-source', undefined, undefined, false, true),
      ).resolves.toBe(true);
    });
  });

  it('uses the session budget window for a same-engine staged local switch', async () => {
    const h = setup({ providers: [provider([unverifiedPlaceholder])], used: 600_000 });
    await withBounds(boundsFor({
      defaultWindow: 500_000, budget: 1_000_000, budgetCustomized: true,
    }), async (getBounds) => {
      await expect(
        h.guard('custom-model', undefined, 'custom-source', undefined, undefined, false, true),
      ).resolves.toBe(1_000_000);
      expect(getBounds).toHaveBeenCalledWith('s1', {
        agent: 'claude-code', providerId: 'custom-source', model: 'custom-model',
      });
    });
  });

  it('uses the effective session budget window for an Orca same-engine preselect', async () => {
    const h = setup({
      providers: [provider([verifiedDefault])], used: 600_000, current: 1_000_000, orcaRole: 'worker',
    });
    await withBounds(boundsFor({
      defaultWindow: 200_000, maxWindow: 1_000_000, defaultEffectiveWindow: 200_000,
      maxEffectiveWindow: 1_000_000, budget: 1_000_000, budgetCustomized: true,
    }), async () => {
      await expect(
        h.performAgentSwitch('claude-code', 'custom-model', 'custom-source'),
      ).resolves.toBe(true);
    });
    expect(h.switchSessionAgent).toHaveBeenCalledWith(
      's1', 'claude-code', 'custom-model', 'custom-source', 'high', false,
      { confirmedContextWindow: 1_000_000 }, undefined,
    );
  });

  it('does not pre-confirm a verified default window when bounds lookup rejects', async () => {
    const h = setup({ providers: [provider([verifiedDefault])], used: 600_000 });
    await withBoundsLookup(async () => {
      throw new Error('bounds unavailable');
    }, async (getBounds) => {
      await expect(
        h.guard('custom-model', undefined, 'custom-source', undefined, undefined, false, true),
      ).resolves.toBe(true);
      expect(getBounds).toHaveBeenCalledOnce();
    });
  });

  it('does not pre-confirm a verified default window when bounds lookup returns null', async () => {
    const h = setup({ providers: [provider([verifiedDefault])], used: 600_000 });
    await withBounds(null, async () => {
      await expect(
        h.guard('custom-model', undefined, 'custom-source', undefined, undefined, false, true),
      ).resolves.toBe(true);
    });
  });

  it('does not pre-confirm an unverified model override when bounds lookup fails', async () => {
    const h = setup({ providers: [provider([unverifiedOverride])], used: 150_000 });
    await withBoundsLookup(async () => {
      throw new Error('bounds unavailable');
    }, async () => {
      await expect(
        h.guard('custom-model', undefined, 'custom-source', undefined, undefined, false, true),
      ).resolves.toBe(true);
    });
  });

  it('uses the smaller session budget for an unverified model override when bounds are available', async () => {
    const h = setup({ providers: [provider([unverifiedOverride])], used: 150_000 });
    await withBounds(boundsFor({
      defaultWindow: 500_000, modelLimit: 300_000, budget: 200_000, budgetCustomized: true,
    }), async () => {
      await expect(
        h.guard('custom-model', undefined, 'custom-source', undefined, undefined, false, true),
      ).resolves.toBe(200_000);
    });
  });

  it('keeps an explicit verified 500K window', async () => {
    const h = setup({ providers: [provider([explicit500k])], used: 600_000 });
    await withBounds(boundsFor({
      defaultWindow: 500_000, maxWindow: 500_000, defaultEffectiveWindow: 500_000,
      maxEffectiveWindow: 500_000, budget: 1_000_000, budgetCustomized: true,
    }), async () => {
      await expect(
        h.guard('custom-model', undefined, 'custom-source'),
      ).resolves.toBe(500_000);
    });
  });

  it('still confirms a smaller verified window', async () => {
    const h = setup({ providers: [provider([verifiedSmall])], used: 240_000 });
    await withBounds(boundsFor({
      defaultWindow: 200_000, maxWindow: 200_000, defaultEffectiveWindow: 200_000,
      maxEffectiveWindow: 200_000, budget: 1_000_000, budgetCustomized: true,
    }), async () => {
      await expect(
        h.guard('small-model', undefined, 'custom-source', undefined, undefined, false, true),
      ).resolves.toBe(200_000);
    });
    expect(h.toast.warning).toHaveBeenCalledWith(
      'newChat.chatInput.modelSwitchContextGuard.condensedToast', { duration: 4000 },
    );
  });

  it('uses the remote default window instead of the controller session budget for an Orca switch on another computer', async () => {
    const h = setup({
      providers: [provider([verifiedDefault])],
      used: 240_000,
      current: 1_000_000,
      orcaRole: 'worker',
      agentDeviceId: 'executor',
    });
    await withBounds(boundsFor({
      defaultWindow: 200_000, maxWindow: 1_000_000,
      defaultEffectiveWindow: 200_000, maxEffectiveWindow: 1_000_000,
      budget: 1_000_000, budgetCustomized: true,
    }), async () => {
      await expect(
        h.performAgentSwitch('claude-code', 'custom-model', 'custom-source'),
      ).resolves.toBe(true);
    });
    expect(h.switchSessionAgent).toHaveBeenCalledWith(
      's1', 'claude-code', 'custom-model', 'custom-source', 'high', false,
      { confirmedContextWindow: 200_000 }, undefined,
    );
    expect(h.toast.warning).toHaveBeenCalledWith(
      'newChat.chatInput.modelSwitchContextGuard.condensedToast', { duration: 4000 },
    );
  });

  it('ignores a controller-scoped model limit when preflighting an Orca switch on another computer', async () => {
    const h = setup({
      providers: [provider([verified400kMax1m])],
      used: 380_000,
      current: 1_000_000,
      orcaRole: 'worker',
      agentDeviceId: 'executor',
    });
    await withBounds(boundsFor({
      defaultWindow: 400_000, maxWindow: 1_000_000,
      defaultEffectiveWindow: 400_000, maxEffectiveWindow: 1_000_000,
      modelLimit: 200_000,
    }), async () => {
      await expect(
        h.performAgentSwitch('claude-code', 'custom-model', 'custom-source'),
      ).resolves.toBe(true);
    });
    expect(h.switchSessionAgent).toHaveBeenCalledWith(
      's1', 'claude-code', 'custom-model', 'custom-source', 'high', false,
      { confirmedContextWindow: 400_000 }, undefined,
    );
    expect(h.toast.warning).toHaveBeenCalledWith(
      'newChat.chatInput.modelSwitchContextGuard.condensedToast', { duration: 4000 },
    );
  });

  it('uses the share-scoped model limit when preflighting an Orca switch on a shared task', async () => {
    const h = setup({
      providers: [provider([verifiedDefault])],
      used: 240_000,
      current: 1_000_000,
      orcaRole: 'worker',
      agentDeviceId: 'share:team',
    });
    let limitLookup = vi.fn();
    await withBounds(boundsFor({
      defaultWindow: 200_000, maxWindow: 1_000_000,
      defaultEffectiveWindow: 200_000, maxEffectiveWindow: 1_000_000,
      modelLimit: 100_000, budget: null,
    }), async (_getBounds, getLimit) => {
      limitLookup = getLimit;
      await expect(
        h.performAgentSwitch('claude-code', 'custom-model', 'custom-source'),
      ).resolves.toBe(true);
    }, { shareLimit: 500_000 });
    expect(h.switchSessionAgent).toHaveBeenCalledWith(
      's1', 'claude-code', 'custom-model', 'custom-source', 'high', false,
      { confirmedContextWindow: 500_000 }, undefined,
    );
    expect(limitLookup).toHaveBeenCalledWith({
      agent: 'claude-code', providerId: 'custom-source', modelId: 'custom-model',
      agentDeviceId: 'share:team',
    });
  });

  it('uses the effective override window from the execution computer for a remote Orca switch', async () => {
    const h = setup({
      providers: [provider([verifiedOverrideUp])],
      used: 240_000,
      current: 1_000_000,
      orcaRole: 'worker',
      agentDeviceId: 'executor',
    });
    await withBounds(boundsFor({
      defaultWindow: 200_000, maxWindow: 1_000_000,
      defaultEffectiveWindow: 200_000, maxEffectiveWindow: 1_000_000,
      budget: 1_000_000, budgetCustomized: true,
    }), async () => {
      await expect(
        h.performAgentSwitch('claude-code', 'custom-model', 'custom-source'),
      ).resolves.toBe(true);
    });
    expect(h.switchSessionAgent).toHaveBeenCalledWith(
      's1', 'claude-code', 'custom-model', 'custom-source', 'high', false,
      { confirmedContextWindow: 400_000 }, undefined,
    );
    expect(h.toast.warning).not.toHaveBeenCalled();
  });

  it('uses a lowered override window from the execution computer for a remote Orca switch', async () => {
    const h = setup({
      providers: [provider([verifiedOverrideDown])],
      used: 190_000,
      current: 1_000_000,
      orcaRole: 'worker',
      agentDeviceId: 'executor',
    });
    await withBounds(boundsFor(), async () => {
      await expect(
        h.performAgentSwitch('claude-code', 'custom-model', 'custom-source'),
      ).resolves.toBe(true);
    });
    expect(h.switchSessionAgent).toHaveBeenCalledWith(
      's1', 'claude-code', 'custom-model', 'custom-source', 'high', false,
      { confirmedContextWindow: 200_000 }, undefined,
    );
    expect(h.toast.warning).toHaveBeenCalledWith(
      'newChat.chatInput.modelSwitchContextGuard.condensedToast', { duration: 4000 },
    );
  });

  it('uses the folded override window on a shared task without a budget or share limit', async () => {
    const h = setup({
      providers: [provider([verifiedOverrideUp])],
      used: 240_000,
      current: 1_000_000,
      orcaRole: 'worker',
      agentDeviceId: 'share:team',
    });
    await withBounds(boundsFor({
      defaultWindow: 200_000, maxWindow: 1_000_000,
      defaultEffectiveWindow: 200_000, maxEffectiveWindow: 1_000_000,
      budget: null,
    }), async () => {
      await expect(
        h.performAgentSwitch('claude-code', 'custom-model', 'custom-source'),
      ).resolves.toBe(true);
    }, { shareLimit: null });
    expect(h.switchSessionAgent).toHaveBeenCalledWith(
      's1', 'claude-code', 'custom-model', 'custom-source', 'high', false,
      { confirmedContextWindow: 400_000 }, undefined,
    );
  });

  it('uses the execution-computer window for a remote Orca Pi switch', async () => {
    const h = setup({
      providers: [piProvider([verifiedOverrideDown])],
      used: 190_000,
      current: 1_000_000,
      runtimeAgentKind: 'pi',
      currentModelAgentKind: 'pi',
      orcaRole: 'worker',
      agentDeviceId: 'executor',
    });
    await withBounds(boundsFor(), async () => {
      await expect(
        h.performAgentSwitch('pi', 'custom-model', 'custom-source'),
      ).resolves.toBe(true);
    });
    expect(h.switchSessionAgent).toHaveBeenCalledWith(
      's1', 'pi', 'custom-model', 'custom-source', 'high', false,
      { confirmedContextWindow: 200_000 }, undefined,
    );
    expect(h.toast.warning).toHaveBeenCalledWith(
      'newChat.chatInput.modelSwitchContextGuard.condensedToast', { duration: 4000 },
    );
  });

  it('honors a custom user provider override above declared max on peer Orca switches while capping provider shares', async () => {
    const customRow = {
      id: 'Qwen3.8-FN-NVFP4-DQ6_K',
      name: 'Qwen3.8',
      contextWindow: 262_144,
      contextWindowMax: 262_144,
      contextWindowOverride: 524_288,
      contextWindowVerified: true,
      efforts: [],
      defaultEffort: null,
    };
    const basalt = {
      id: 'basalt',
      name: 'Basalt',
      source: 'user',
      auth: { method: 'apiKey' },
      connected: true,
      remoteInvocationEnabled: true,
      agents: ['pi'],
      routing: { pi: {} },
      models: { pi: [customRow] },
    };
    const peer = setup({
      providers: [basalt],
      used: 250_000,
      current: 524_288,
      runtimeAgentKind: 'pi',
      currentModelAgentKind: 'pi',
      orcaRole: 'worker',
      agentDeviceId: 'executor',
    });
    await withBounds(boundsFor(), async () => {
      await expect(
        peer.performAgentSwitch('pi', customRow.id, 'basalt'),
      ).resolves.toBe(true);
    });
    expect(peer.switchSessionAgent).toHaveBeenCalledWith(
      's1', 'pi', customRow.id, 'basalt', 'high', false,
      { confirmedContextWindow: 524_288 }, undefined,
    );
    expect(peer.toast.warning).not.toHaveBeenCalled();

    const share = setup({
      providers: [basalt],
      used: 250_000,
      current: 524_288,
      runtimeAgentKind: 'pi',
      currentModelAgentKind: 'pi',
      orcaRole: 'worker',
      agentDeviceId: 'share:team',
    });
    await withBounds(boundsFor({ budget: null }), async () => {
      await expect(
        share.performAgentSwitch('pi', customRow.id, 'basalt'),
      ).resolves.toBe(true);
    }, { shareLimit: null });
    expect(share.switchSessionAgent).toHaveBeenCalledWith(
      's1', 'pi', customRow.id, 'basalt', 'high', false,
      { confirmedContextWindow: 262_144 }, undefined,
    );
    expect(share.toast.warning).toHaveBeenCalledWith(
      'newChat.chatInput.modelSwitchContextGuard.condensedToast', { duration: 4000 },
    );
  });

  it('only considers remote-invocable providers when confirming a remote Orca switch', async () => {
    const localOnly = provider([{
      id: 'custom-model', name: 'Custom Model', contextWindow: 500_000,
      contextWindowVerified: true, efforts: [], defaultEffort: null,
    }], { id: 'local-only', remoteInvocationEnabled: false });
    const h = setup({
      providers: [localOnly, provider([verifiedDefault])],
      used: 240_000,
      current: 1_000_000,
      orcaRole: 'worker',
      agentDeviceId: 'executor',
    });
    await withBounds(boundsFor(), async () => {
      await expect(
        h.performAgentSwitch('claude-code', 'custom-model', null),
      ).resolves.toBe(true);
    });
    expect(h.switchSessionAgent).toHaveBeenCalledWith(
      's1', 'claude-code', 'custom-model', null, 'high', false,
      { confirmedContextWindow: 200_000 }, undefined,
    );
    expect(h.toast.warning).toHaveBeenCalledWith(
      'newChat.chatInput.modelSwitchContextGuard.condensedToast', { duration: 4000 },
    );
  });

  it('leaves a shared group provider window for the main process to decide', async () => {
    const h = setup({
      providers: [provider([verifiedDefault], { groupSize: 2 })],
      used: 240_000,
      current: 1_000_000,
      orcaRole: 'worker',
      agentDeviceId: 'share:team',
    });
    await withBounds(boundsFor({ budget: null }), async () => {
      await expect(
        h.performAgentSwitch('claude-code', 'custom-model', 'custom-source'),
      ).resolves.toBe(true);
    }, { shareLimit: null });
    expect(h.switchSessionAgent).toHaveBeenCalledWith(
      's1', 'claude-code', 'custom-model', 'custom-source', 'high', false,
      undefined, undefined,
    );
    expect(h.toast.warning).not.toHaveBeenCalled();
  });

  it.each([null, undefined])('does not pre-confirm a shared task window when bounds lookup returns %s', async (bounds) => {
    const h = setup({
      providers: [provider([verifiedDefault])],
      used: 240_000,
      current: 1_000_000,
      orcaRole: 'worker',
      agentDeviceId: 'share:team',
    });
    let limitLookup = vi.fn();
    await withBoundsLookup(async () => bounds, async (_getBounds, getLimit) => {
      limitLookup = getLimit;
      await expect(
        h.performAgentSwitch('claude-code', 'custom-model', 'custom-source'),
      ).resolves.toBe(true);
    }, { shareLimit: 500_000 });
    expect(limitLookup).not.toHaveBeenCalled();
    expect(h.switchSessionAgent).toHaveBeenCalledWith(
      's1', 'claude-code', 'custom-model', 'custom-source', 'high', false,
      undefined, undefined,
    );
  });

  it.each(['not-a-number', 0, -1, Number.NaN])('does not pre-confirm a shared task window when the stored budget is %s', async (budget) => {
    const h = setup({
      providers: [provider([verifiedDefault])],
      used: 240_000,
      current: 1_000_000,
      orcaRole: 'worker',
      agentDeviceId: 'share:team',
    });
    let limitLookup = vi.fn();
    await withBounds(boundsFor({ budget }), async (_getBounds, getLimit) => {
      limitLookup = getLimit;
      await expect(
        h.performAgentSwitch('claude-code', 'custom-model', 'custom-source'),
      ).resolves.toBe(true);
    }, { shareLimit: 500_000 });
    expect(limitLookup).not.toHaveBeenCalled();
    expect(h.switchSessionAgent).toHaveBeenCalledWith(
      's1', 'claude-code', 'custom-model', 'custom-source', 'high', false,
      undefined, undefined,
    );
  });

  it.each([
    ['null', async () => null],
    ['undefined', async () => undefined],
    ['a zero limit', async () => ({ limit: 0 })],
    ['a non-numeric limit', async () => ({ limit: 'not-a-number' })],
    ['a missing limit', async () => ({ isCustomized: false })],
  ])('does not pre-confirm a shared task window when the share limit lookup returns %s', async (_label, getLimit) => {
    const h = setup({
      providers: [provider([verifiedDefault])],
      used: 240_000,
      current: 1_000_000,
      orcaRole: 'worker',
      agentDeviceId: 'share:team',
    });
    await withBounds(boundsFor({ budget: null }), async () => {
      await expect(
        h.performAgentSwitch('claude-code', 'custom-model', 'custom-source'),
      ).resolves.toBe(true);
    }, { getLimit });
    expect(h.switchSessionAgent).toHaveBeenCalledWith(
      's1', 'claude-code', 'custom-model', 'custom-source', 'high', false,
      undefined, undefined,
    );
    expect(h.toast.warning).not.toHaveBeenCalled();
  });

  it('confirms the default window on a shared task when no budget or share limit is set', async () => {
    const h = setup({
      providers: [provider([verifiedDefault])],
      used: 240_000,
      current: 1_000_000,
      orcaRole: 'worker',
      agentDeviceId: 'share:team',
    });
    await withBounds(boundsFor({ budget: null }), async () => {
      await expect(
        h.performAgentSwitch('claude-code', 'custom-model', 'custom-source'),
      ).resolves.toBe(true);
    }, { getLimit: async () => ({ limit: null, isCustomized: false }) });
    expect(h.switchSessionAgent).toHaveBeenCalledWith(
      's1', 'claude-code', 'custom-model', 'custom-source', 'high', false,
      { confirmedContextWindow: 200_000 }, undefined,
    );
    expect(h.toast.warning).toHaveBeenCalledWith(
      'newChat.chatInput.modelSwitchContextGuard.condensedToast', { duration: 4000 },
    );
  });

  it('keeps protecting remote tasks whose target window is unknown and explains why', async () => {
    const h = setup({
      providers: [],
      used: 240_000,
      remoteHostId: 'ssh-host',
    });
    await expect(
      h.guard('custom-model', undefined, 'custom-source'),
    ).resolves.toBe(false);
    expect(h.toast.error).toHaveBeenCalledWith('ipcError.MODEL_WINDOW_TARGET_CONTEXT_UNKNOWN', { duration: 5000 });
  });

  it('explains why final window confirmation is rejected when usage is unknown', async () => {
    const h = setup({ providers: [provider([verifiedSmall])], used: 100_000 });
    await expect(
      h.guard('small-model', undefined, 'custom-source', 200_000, undefined, true, true),
    ).resolves.toBe(false);
    expect(h.toast.error).toHaveBeenCalledWith('ipcError.MODEL_CONTEXT_USAGE_UNKNOWN', { duration: 5000 });
  });

  it('resolves the catalog current window for SSH Claude Code tasks before runtime usage reports a window, while still blocking overflow', async () => {
    const currentModel = {
      id: 'old-model', name: 'Old Model', contextWindow: 200_000,
      contextWindowVerified: true, efforts: [], defaultEffort: null,
    };
    const sameWindowTarget = {
      id: 'next-model', name: 'Next Model', contextWindow: 200_000,
      contextWindowVerified: true, efforts: [], defaultEffort: null,
    };
    const largerCurrent = {
      id: 'old-model', name: 'Old Model', contextWindow: 500_000,
      contextWindowVerified: true, efforts: [], defaultEffort: null,
    };
    const okHost = setup({
      providers: [provider([currentModel, sameWindowTarget])],
      used: 0,
      current: 0,
      effectiveSourceId: 'custom-source',
      remoteHostId: 'ssh-host',
    });
    await expect(
      okHost.guard('next-model', undefined, 'custom-source'),
    ).resolves.toBe(true);

    const overflowHost = setup({
      providers: [provider([largerCurrent, verifiedSmall])],
      used: 190_000,
      current: 0,
      effectiveSourceId: 'custom-source',
      remoteHostId: 'ssh-host',
    });
    await expect(
      overflowHost.guard('small-model', undefined, 'custom-source'),
    ).resolves.toBe(false);
    expect(overflowHost.toast.error).toHaveBeenCalledWith(
      'newChat.chatInput.modelSwitchContextGuard.overflowDescriptionRemote',
      { duration: 5000 },
    );
  });
});
