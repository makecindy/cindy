import { afterEach, describe, expect, it, vi } from 'vitest';
import { MODEL_REQUEST_CONTROL } from '@cindy/maker-core';
import type { EngineKind } from '@cindy/maker-core';
import type { RuntimePluginSettings } from '../../../shared/pluginRuntime.js';
import { createRuntimePluginControl } from '../../cindy-brain/runtimeControl.js';
import { clearAllSessionRuntimeControlStates } from '../sessionRuntimeControl.js';
import { clearAllSessionProviders } from '../../maker-host/session-provider-store.js';
import { clearAllSessionRuntimeAxes } from '../../maker-host/session-effort-store.js';
import { createPendingAgentSwitchRegistry, type PendingAgentSwitchIntent } from '../sessionAgentSwitchHandler.js';
import { createReadSessionRuntimeProfiles } from '../sessionRuntimeSelectionLanding.js';
import { createPrepareTaskRuntimePluginTurn } from '../runtimePluginTaskBindings.js';

const dbLimit = vi.hoisted(() => vi.fn(async () => [] as unknown[]));
const pluginSettings = vi.hoisted(() => ({ current: undefined as RuntimePluginSettings | undefined }));
vi.mock('../../localDb/client/current.js', () => ({
  getDbClient: () => ({
    drizzle: {
      select: () => ({
        from: () => ({
          where: () => ({
            limit: dbLimit,
          }),
        }),
      }),
    },
  }),
}));
vi.mock('../../maker-host/runtime-plugin-settings.js', () => ({
  readRuntimePluginSettings: () => pluginSettings.current,
  readTaskRuntimePluginSettings: () => undefined,
  hasCompanionPayloadPlugins: () => false,
  readCompanionPayloadGrants: () => [],
  setCompanionPayloadPlugin: vi.fn(),
  writeRuntimePluginSettings: vi.fn(),
}));

afterEach(() => {
  clearAllSessionRuntimeControlStates();
  clearAllSessionProviders();
  clearAllSessionRuntimeAxes();
  pluginSettings.current = undefined;
  dbLimit.mockReset();
  dbLimit.mockResolvedValue([]);
});

const currentMeta = (agentKind: EngineKind) => ({
  id: 's1',
  agentKind,
  model: 'current-model',
  providerId: 'current-provider',
  effort: null,
  fastMode: false,
});

const stagedIntent = (targetAgentKind: EngineKind): PendingAgentSwitchIntent => ({
  targetAgentKind,
  model: targetAgentKind + '-model',
  providerId: 'pending-provider',
  targetAgentDeviceId: null,
});

function harness(current: EngineKind, targetAgentKind: EngineKind | null) {
  const pending = createPendingAgentSwitchRegistry();
  const intent = targetAgentKind ? stagedIntent(targetAgentKind) : undefined;
  if (intent) pending.set('s1', intent);
  const meta = currentMeta(current);
  const readSessionRuntimeProfiles = createReadSessionRuntimeProfiles({
    maker: {
      getSessionMeta: async () => meta as never,
      getSession: () => undefined,
    },
    agentSwitchPending: pending,
    log: { debug: vi.fn() } as never,
  });
  const screen = vi.fn(async () => ({ action: 'allow' as const }));
  const settings: RuntimePluginSettings = {
    'will-start-turn': [{ pluginId: 'fold', onFailure: 'allow' }],
    'will-model-request': [{ pluginId: 'fold', onFailure: 'allow' }],
  };
  pluginSettings.current = settings;
  const managedAcpRequestSupported = vi.fn(async () => true);
  const prepare = createPrepareTaskRuntimePluginTurn({
    maker: { getSession: () => undefined },
    runtimePluginControl: createRuntimePluginControl({
      readSettings: () => settings,
      captureOwner: () => () => true,
      screen,
    }),
    readSessionRuntimeProfiles,
    readPendingSelection: sessionId => pending.get(sessionId),
    isPluginModelRouteAvailableNow: async () => true,
    applyRoute: vi.fn(),
    log: { info: vi.fn() } as never,
    managedAcpRequestSupported,
  });
  return { pending, prepare, screen, managedAcpRequestSupported };
}

describe('runtime plugin pending harness selection', () => {
  it.each([
    { current: 'claude-code' as const, target: 'pi' as const },
    { current: 'codex' as const, target: 'pi' as const },
    { current: 'pi' as const, target: 'pi' as const },
    { current: 'acp' as const, target: 'pi' as const },
  ])('attaches Pi request control when switching $current to $target', async ({ current, target }) => {
    const h = harness(current, target);
    const prepared = await h.prepare('s1', 'hello', undefined, undefined);
    expect(prepared).toMatchObject({ options: { [MODEL_REQUEST_CONTROL]: expect.any(Function) } });
    const control = (prepared as { options: Record<symbol, unknown> }).options[MODEL_REQUEST_CONTROL] as (input: unknown) => Promise<unknown>;
    await control({ phase: 'payload', providerId: 'pi-provider', model: 'pi-model', request: { model: 'pi-model', input: [] } });
    expect(h.screen).toHaveBeenCalledWith('will-model-request', expect.objectContaining({
      sessionId: 's1',
      phase: 'payload',
      route: { agentKind: 'pi', providerId: 'pi-provider', model: 'pi-model' },
    }), expect.anything(), expect.any(Number));
  });

  it.each([
    { current: 'claude-code' as const, target: 'codex' as const, route: 'codex' },
    { current: 'codex' as const, target: 'codex' as const, route: 'codex' },
    { current: 'pi' as const, target: 'codex' as const, route: 'codex' },
    { current: 'acp' as const, target: 'codex' as const, route: 'codex' },
    { current: 'claude-code' as const, target: 'claude-code' as const, route: 'cc' },
    { current: 'pi' as const, target: 'claude-code' as const, route: 'cc' },
    { current: 'acp' as const, target: 'claude-code' as const, route: 'cc' },
  ])('resolves the staged $target route when switching $current to $target without a Pi-only callback', async ({ current, target, route }) => {
    const h = harness(current, target);
    const prepared = await h.prepare('s1', 'hello', undefined, undefined);
    expect(prepared).not.toHaveProperty('failure');
    expect((prepared as { options?: Record<symbol, unknown> }).options?.[MODEL_REQUEST_CONTROL]).toBeUndefined();
    expect(h.screen).toHaveBeenCalledWith('will-start-turn', expect.objectContaining({
      sessionId: 's1',
      route: expect.objectContaining({ agentKind: route, model: target + '-model', providerId: 'pending-provider' }),
    }), expect.anything(), expect.any(Number));
  });

  it.each([
    { current: 'claude-code' as const, target: 'acp' as const },
    { current: 'codex' as const, target: 'acp' as const },
    { current: 'pi' as const, target: 'acp' as const },
  ])('keeps a required plugin usable through managed ACP when switching $current to $target', async ({ current, target }) => {
    const h = harness(current, target);
    const screen = h.screen;
    const pending = h.pending;
    const meta = currentMeta(current);
    const settings: RuntimePluginSettings = { 'will-model-request': [{ pluginId: 'fold', onFailure: 'block' }] };
    pluginSettings.current = settings;
    const readSessionRuntimeProfiles = createReadSessionRuntimeProfiles({
      maker: { getSessionMeta: async () => meta as never, getSession: () => undefined },
      agentSwitchPending: pending,
      log: { debug: vi.fn() } as never,
    });
    const prepare = createPrepareTaskRuntimePluginTurn({
      maker: { getSession: () => undefined },
      runtimePluginControl: createRuntimePluginControl({
        readSettings: () => settings,
        captureOwner: () => () => true,
        screen,
      }),
      readSessionRuntimeProfiles,
      readPendingSelection: sessionId => pending.get(sessionId),
      isPluginModelRouteAvailableNow: async () => true,
      applyRoute: vi.fn(),
      log: { info: vi.fn() } as never,
      managedAcpRequestSupported: h.managedAcpRequestSupported,
    });
    const prepared = await prepare('s1', 'hello', undefined, undefined);
    expect(prepared).not.toHaveProperty('failure');
    expect(h.managedAcpRequestSupported).toHaveBeenCalledWith('s1');
    expect(h.screen).not.toHaveBeenCalled();
  });

  it('exposes a user-staged target in runtime profiles while the stored session still reports the old harness', async () => {
    const pending = createPendingAgentSwitchRegistry();
    pending.set('s1', stagedIntent('pi'));
    const readProfiles = createReadSessionRuntimeProfiles({
      maker: { getSessionMeta: async () => currentMeta('codex') as never, getSession: () => undefined },
      agentSwitchPending: pending,
      log: { debug: vi.fn() } as never,
    });
    const profiles = await readProfiles('s1');
    expect(profiles?.effective.agentKind).toBe('codex');
    expect(profiles?.pendingMutation).toMatchObject({
      source: 'user',
      profile: { agentKind: 'pi', model: 'pi-model', providerId: 'pending-provider' },
    });
  });

  it('keeps non-builtin sessions on the ACP profile reader until the staged built-in target is applied', async () => {
    const pending = createPendingAgentSwitchRegistry();
    pending.set('s1', stagedIntent('pi'));
    const readProfiles = createReadSessionRuntimeProfiles({
      maker: { getSessionMeta: async () => currentMeta('acp') as never, getSession: () => undefined },
      agentSwitchPending: pending,
      log: { debug: vi.fn() } as never,
    });
    await expect(readProfiles('s1')).resolves.toBeNull();
  });

  it('marks a runtime profile incomplete when its saved baseline lookup fails', async () => {
    dbLimit.mockRejectedValueOnce(new Error('baseline unavailable'));
    const readProfiles = createReadSessionRuntimeProfiles({
      maker: { getSessionMeta: async () => currentMeta('codex') as never, getSession: () => undefined },
      agentSwitchPending: createPendingAgentSwitchRegistry(),
      log: { debug: vi.fn() } as never,
    });
    await expect(readProfiles('s1')).resolves.toMatchObject({
      baselineIncomplete: true,
      baselineError: expect.stringContaining('baseline unavailable'),
      effective: { providerId: null },
    });
  });

  it('reads pendingIntent in the same turn as control snapshot after awaiting DB baseline', async () => {
    const pending = createPendingAgentSwitchRegistry();
    const readProfiles = createReadSessionRuntimeProfiles({
      maker: { getSessionMeta: async () => currentMeta('codex') as never, getSession: () => undefined },
      agentSwitchPending: pending,
      log: { debug: vi.fn() } as never,
    });

    let releaseStage!: () => void;
    dbLimit.mockImplementationOnce(() => new Promise<unknown[]>((resolve) => {
      releaseStage = () => resolve([]);
    }));
    const stagedRead = readProfiles('s1');
    await Promise.resolve();
    pending.set('s1', stagedIntent('pi'));
    releaseStage();
    const afterStage = await stagedRead;
    expect(afterStage?.pendingMutation).toMatchObject({
      source: 'user',
      profile: { agentKind: 'pi', model: 'pi-model', providerId: 'pending-provider' },
    });

    let releaseClear!: () => void;
    dbLimit.mockImplementationOnce(() => new Promise<unknown[]>((resolve) => {
      releaseClear = () => resolve([]);
    }));
    const clearedRead = readProfiles('s1');
    await Promise.resolve();
    pending.clear('s1');
    releaseClear();
    const afterClear = await clearedRead;
    expect(afterClear?.pendingMutation).toBeNull();
  });
});
