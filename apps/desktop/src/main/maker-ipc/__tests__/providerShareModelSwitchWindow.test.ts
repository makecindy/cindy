import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProviderView } from '@cindy/model-providers';

const storageState = vi.hoisted(() => ({ dir: '' }));
vi.mock('../../appSessionState.js', async () => {
  const nodePath = await import('node:path');
  return {
    getDataOwnerLifetime: () => 0,
    ownerScopedUserDataPath: (...parts: string[]): string => nodePath.join(storageState.dir, ...parts),
    activeOwnerScopeKey: (): string => 'test-owner',
    getActiveAppSession: () => ({ dataOwnerId: 'test-owner', generation: 1 }),
    dataOwnerStorageKey: (ownerId: string): string => ownerId,
  };
});

import { writeModelContextLimit } from '../../maker-host/model-context-limit-store';
import { clearSessionProvider } from '../../maker-host/session-provider-store';
import { configureOwnerContext } from '../../ownerContext';
import { resolveDeviceHandoffWindow, type DeviceProviderCatalogRead } from '../../remote-agent/controller/deviceCatalog';
import { createAgentDeviceRuntimeSelection } from '../agentDeviceRuntimeSelection';
import { createContextOverflowRollover } from '../contextOverflowRollover';
import { createPendingAgentSwitchRegistry } from '../sessionAgentSwitchHandler';
import { clearSessionRuntimeControlState } from '../sessionRuntimeControl';

const SHARE_DEVICE_ID = 'share:test-share';
const PROVIDER_ID = 'anthropic';

beforeEach(() => {
  storageState.dir = mkdtempSync(path.join(os.tmpdir(), 'cindy-share-switch-window-'));
  configureOwnerContext({
    read: () => ({ dataOwnerId: null, generation: 1, boundaryPending: false }),
    fallbackBaseDir: () => storageState.dir,
  });
  clearSessionProvider('s1');
  clearSessionRuntimeControlState('s1');
});

afterEach(() => {
  if (storageState.dir) rmSync(storageState.dir, { recursive: true, force: true });
  storageState.dir = '';
});

function createHarness(options: {
  catalogWindow: number;
  catalogMax?: number;
  historyTokens: number;
  verifyExecutionRouteOnApply: boolean;
  startSelectedDeviceRuntime?: boolean;
}) {
  const row = {
    source: null,
    status: 'active',
    orcaRole: null,
    agentKind: 'cc' as const,
    model: 'claude-sonnet-4-6',
    providerId: PROVIDER_ID,
    agentDeviceId: SHARE_DEVICE_ID,
    effort: null,
    fastMode: false,
    remoteHostId: null,
    sdkSessionId: 'native-cc',
    clearedAt: null,
  };
  const runtime = {
    isTurnRunning: () => false,
    getUsageSnapshot: () => ({ contextTokens: options.historyTokens, contextWindow: 400_000 }),
    setModel: vi.fn(async () => {}),
    setFastMode: vi.fn(async () => {}),
    requiresModelSwitchRebuild: vi.fn(async () => false),
  };
  let live: typeof runtime | undefined = runtime;
  const close = vi.fn(async () => { live = undefined; });
  const commitRebuild = vi.fn(async () => {});
  const startSelectedDeviceRuntime = options.startSelectedDeviceRuntime
    ? vi.fn(async () => { live = runtime; })
    : undefined;
  const catalogRead: DeviceProviderCatalogRead = {
    stale: false,
    views: [{
      id: PROVIDER_ID,
      connected: true,
      suspended: false,
      source: 'user',
      agents: ['claude-code'],
      routing: { 'claude-code': {} },
      models: {
        'claude-code': [
          {
            id: 'claude-sonnet-4-6',
            name: 'Claude Sonnet 4.6',
            efforts: [],
            contextWindow: 400_000,
            contextWindowMax: 400_000,
            contextWindowVerified: true,
          },
          {
            id: 'claude-opus-4-7',
            name: 'Claude Opus 4.7',
            efforts: [],
            contextWindow: options.catalogWindow,
            contextWindowMax: options.catalogMax ?? options.catalogWindow,
            contextWindowVerified: true,
          },
        ],
      },
    } as unknown as ProviderView],
  };
  const log = { info: vi.fn(), warn: vi.fn(), debug: vi.fn() };
  const rollover = createContextOverflowRollover({
    getSessionRow: async () => ({ ...row, contextTokens: options.historyTokens, contextWindow: 400_000 }),
    getLiveSession: () => live,
    drainPersistQueue: vi.fn(async () => {}),
    closeSession: close,
    commitRebuild,
    listMessages: async () => [{ role: 'user', content: 'history', clientId: 'u1', createdAt: 1 }],
    findLatestRebuildMeta: async () => null,
    setPendingHandoff: vi.fn(),
    replayUserMessage: async () => ({ accepted: true }),
    withCloseSuppressed: async (_id, run) => run(),
    log,
  });
  const prepareSpy = vi.spyOn(rollover, 'prepareModelWindowSwitch');
  const resolveHandoffWindow = vi.fn(async (_sessionId: string, route: {
    agentKind: string; model: string | null | undefined; providerId: string | null; agentDeviceId?: string | null;
  }) => {
    if (!route.agentDeviceId || !route.model || route.agentKind === 'acp') return null;
    const { resolveProviderShareClientBudget } = await import('../../maker-host/sessionContextBudgetCore');
    const shareBudget = resolveProviderShareClientBudget({
      agentDeviceId: route.agentDeviceId,
      agentKind: 'claude-code',
      providerId: route.providerId,
      model: route.model,
    });
    return resolveDeviceHandoffWindow(catalogRead, route.agentDeviceId, 'claude-code', route.model, route.providerId, shareBudget);
  });
  const applyRemote = createAgentDeviceRuntimeSelection(() => ({
    maker: { getSession: () => live, closeSession: close, closeSessionIfCurrent: close } as never,
    agentSwitchPending: createPendingAgentSwitchRegistry(),
    assertAgentDeviceRouteUsable: vi.fn(async () => null),
    readUsableAgentDeviceCatalog: vi.fn(async () => catalogRead),
    agentSwitchDeps: { onPendingSwitchChanged: vi.fn(), clearProviderGroupBinding: vi.fn(async () => {}) } as never,
    wakeSessionInputAfterCredentialSwitch: vi.fn(),
    markRemoteSettingPersistedInsideHandler: vi.fn(),
    isSessionInTurn: () => false,
    contextOverflowRolloverHolder: rollover,
    resolveHandoffWindow: resolveHandoffWindow as never,
    persistSessionFields: vi.fn(async () => {}),
    updateScheduledPreference: vi.fn(async () => {}),
    reconcileBotModelRoute: { acceptTaskChoice: vi.fn(async () => {}) } as never,
    broadcastSessionPatched: vi.fn(),
    broadcastSessionRuntimeProjection: async () => {},
    log: log as never,
    verifyExecutionRouteOnApply: options.verifyExecutionRouteOnApply,
    ...(startSelectedDeviceRuntime ? { startSelectedDeviceRuntime } : {}),
  }));

  return {
    row,
    runtime,
    commitRebuild,
    prepareSpy,
    resolveHandoffWindow,
    startSelectedDeviceRuntime,
    applySwitch: (confirmedContextWindow?: number) => applyRemote({
      sessionId: 's1',
      model: 'claude-opus-4-7',
      providerId: PROVIDER_ID,
      atomicSelection: { effort: null, fastMode: false },
      internalOptions: { source: 'user', applyingUserSelectionOnSend: true },
      runtimeStatus: row,
      ...(confirmedContextWindow !== undefined ? { confirmedContextWindow } : {}),
      assertRuntimeOwnerCurrent: () => {},
      assertSharedTaskCurrent: { admit: () => {} },
      supersededByOwnerBoundary: () => false,
    }),
  };
}

describe('provider-share model-switch window pressure consistency', () => {
  it('triggers required handoff on Host-backed switch when client share default is smaller than remote catalog window', async () => {
    writeModelContextLimit('claude-code', PROVIDER_ID, 'claude-opus-4-7', 100_000, SHARE_DEVICE_ID);
    const h = createHarness({
      catalogWindow: 400_000,
      catalogMax: 400_000,
      historyTokens: 200_000,
      verifyExecutionRouteOnApply: true,
      startSelectedDeviceRuntime: true,
    });

    await h.applySwitch();

    expect(h.prepareSpy).toHaveBeenCalledWith('s1', expect.objectContaining({
      contextWindow: 100_000,
      verifiedHandoffWindow: 100_000,
    }));
    expect(h.commitRebuild).toHaveBeenCalledOnce();
    expect(h.startSelectedDeviceRuntime).toHaveBeenCalledOnce();
    expect(h.runtime.setModel).not.toHaveBeenCalled();
  });

  it('clamps an oversized client share budget to remote catalog max before pressure assessment and setModel', async () => {
    writeModelContextLimit('claude-code', PROVIDER_ID, 'claude-opus-4-7', 1_000_000, SHARE_DEVICE_ID);
    const highPressure = createHarness({
      catalogWindow: 200_000,
      catalogMax: 400_000,
      historyTokens: 380_000,
      verifyExecutionRouteOnApply: true,
      startSelectedDeviceRuntime: true,
    });

    await highPressure.applySwitch();

    expect(highPressure.prepareSpy).toHaveBeenCalledWith('s1', expect.objectContaining({
      contextWindow: 400_000,
      verifiedHandoffWindow: 400_000,
    }));
    expect(highPressure.commitRebuild).toHaveBeenCalledOnce();

    const lowPressure = createHarness({
      catalogWindow: 200_000,
      catalogMax: 400_000,
      historyTokens: 50_000,
      verifyExecutionRouteOnApply: true,
      startSelectedDeviceRuntime: true,
    });

    await lowPressure.applySwitch();

    expect(lowPressure.prepareSpy).toHaveBeenCalledWith('s1', expect.objectContaining({
      contextWindow: 400_000,
      verifiedHandoffWindow: 400_000,
    }));
    expect(lowPressure.commitRebuild).not.toHaveBeenCalled();
    expect(lowPressure.runtime.setModel).toHaveBeenCalledWith('claude-opus-4-7', expect.objectContaining({
      contextWindowBudget: 400_000,
    }));
  });

  it('uses a raised client share default within remote catalog max to avoid false handoff and passes the same window to setModel', async () => {
    writeModelContextLimit('claude-code', PROVIDER_ID, 'claude-opus-4-7', 500_000, SHARE_DEVICE_ID);
    const h = createHarness({
      catalogWindow: 200_000,
      catalogMax: 1_000_000,
      historyTokens: 250_000,
      verifyExecutionRouteOnApply: true,
      startSelectedDeviceRuntime: true,
    });

    await h.applySwitch();

    expect(h.prepareSpy).toHaveBeenCalledWith('s1', expect.objectContaining({
      contextWindow: 500_000,
      verifiedHandoffWindow: 500_000,
    }));
    expect(h.commitRebuild).not.toHaveBeenCalled();
    expect(h.runtime.setModel).toHaveBeenCalledWith('claude-opus-4-7', expect.objectContaining({
      contextWindowBudget: 500_000,
    }));
  });

  it('applies the client share default before pressure assessment on the non-recheck desktop path too', async () => {
    writeModelContextLimit('claude-code', PROVIDER_ID, 'claude-opus-4-7', 100_000, SHARE_DEVICE_ID);
    const h = createHarness({
      catalogWindow: 400_000,
      catalogMax: 400_000,
      historyTokens: 200_000,
      verifyExecutionRouteOnApply: false,
      startSelectedDeviceRuntime: false,
    });

    await h.applySwitch(400_000);

    expect(h.resolveHandoffWindow).toHaveBeenCalledOnce();
    expect(h.prepareSpy).toHaveBeenCalledWith('s1', expect.objectContaining({
      contextWindow: 100_000,
      verifiedHandoffWindow: 100_000,
    }));
    expect(h.commitRebuild).toHaveBeenCalledOnce();
    expect(h.runtime.setModel).not.toHaveBeenCalled();
  });

  it('sends an explicit null contextWindowBudget reset when switching to an uncustomized shared model', async () => {
    writeModelContextLimit('claude-code', PROVIDER_ID, 'claude-sonnet-4-6', 100_000, SHARE_DEVICE_ID);
    const h = createHarness({
      catalogWindow: 400_000,
      catalogMax: 400_000,
      historyTokens: 20_000,
      verifyExecutionRouteOnApply: true,
      startSelectedDeviceRuntime: true,
    });

    await h.applySwitch();

    expect(h.runtime.requiresModelSwitchRebuild).toHaveBeenCalledWith('claude-opus-4-7', expect.objectContaining({
      contextWindowBudget: null,
      compactionPolicy: { mode: 'native' },
    }));
    expect(h.runtime.setModel).toHaveBeenCalledWith('claude-opus-4-7', expect.objectContaining({
      contextWindowBudget: null,
      compactionPolicy: { mode: 'native' },
    }));
  });
});
