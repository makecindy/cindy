import { describe, expect, it, vi } from 'vitest';
import { sharedTaskHostPeer } from '@cindy/device-link';
import type { PluginEngineView } from '../../../shared/pluginEngines.js';
import { admitPluginEngineSwitchTarget } from '../pluginEngineSessionAdmission.js';
import {
  applyPluginTaskModelRoute,
  normalizeImProjectPermissionMode,
  resolveRemotePluginTaskRoute,
  resolvePluginTaskReadRoute,
  resolveSharedImProjectPluginRoute,
  type PluginTaskModelRouteWriterDeps,
  type ResolveSharedImProjectPluginRouteDeps,
  type SharedImProjectConfigLike,
} from '../pluginTaskModelRoute.js';
import { PluginTaskError } from '../pluginTaskService.js';
import type { PendingAgentSwitchIntent } from '../sessionAgentSwitchHandler.js';

const warn = vi.hoisted(() => vi.fn());
vi.mock('../../logger.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../logger.js')>();
  return {
    ...actual,
    createLogger: (scope: string) => scope === 'maker-ipc:plugin-task-model-route'
      ? { ...actual.createLogger(scope), warn }
      : actual.createLogger(scope),
  };
});

const ACP_ENGINE_A = 'acp-plugin:antigravity:agy';
const ACP_ENGINE_B = 'acp-plugin:dsh-acp:dsh';

describe('resolveRemotePluginTaskRoute', () => {
  it.each([
    ['acp', 'read-engines', '远程插件引擎不可用，请恢复连接或重新选择模型'],
    ['codex', 'read-providers', '远程模型来源不可用，请恢复连接或重新选择模型'],
  ] as const)('logs only the stage and transport code for a failed %s catalog read', async (agentKind, stage, message) => {
    warn.mockClear();
    const cause = Object.assign(new Error('private credential diagnostic'), { code: 'ECONNRESET' });
    const failure = new SyntaxError('private response body', { cause });
    const readCatalog = vi.fn().mockRejectedValue(failure);
    const result = resolveRemotePluginTaskRoute({
      agentDeviceId: 'another-device', agentKind, providerId: ACP_ENGINE_A,
      model: 'model', effort: '', fastMode: false,
    }, {
      assertCurrent: () => {},
      readProviders: readCatalog,
      readPluginEngines: readCatalog,
    });
    await expect(result).rejects.toMatchObject({ code: 'ROUTE_UNAVAILABLE', message });
    await expect(result).rejects.not.toHaveProperty('cause');
    expect(warn).toHaveBeenCalledExactlyOnceWith('remote plugin task model route read failed %j', { stage, code: 'ECONNRESET' });
  });
});

function makeWriterDeps(
  overrides: Partial<PluginTaskModelRouteWriterDeps> = {},
): PluginTaskModelRouteWriterDeps {
  return {
    readTaskRow: vi.fn(async () => ({
      agentKind: 'acp',
      providerId: ACP_ENGINE_A,
      agentDeviceId: null,
    })),
    readPendingSwitch: vi.fn(() => undefined),
    performAgentSwitch: vi.fn(async () => ({ deferred: true })),
    applySamePluginEngineModel: vi.fn(async () => ({ deferred: false, superseded: false })),
    commitPermissionMode: vi.fn(async () => {}),
    getBuiltinSessionRuntime: vi.fn(async () => ({
      ok: true as const,
      runtime: {
        runtimeGeneration: 1,
        effectiveProfile: {
          agentKind: 'codex' as const,
          model: 'gpt-5.4',
          providerId: 'openai',
          effort: 'medium' as const,
          fastMode: false,
          agentDeviceId: null,
        },
        pendingMutation: null,
      },
    })),
    setBuiltinSessionRuntime: vi.fn(async () => ({ ok: true as const, status: 'applied' as const })),
    setBuiltinPermissionMode: vi.fn(async () => ({ ok: true as const, status: 'applied' as const })),
    applyPendingSwitchIfIdle: vi.fn(async () => {}),
    ...overrides,
  };
}

describe('applyPluginTaskModelRoute', () => {
  it('applies same-engine ACP model and effort changes directly instead of no-oping through performAgentSwitch', async () => {
    const deps = makeWriterDeps();
    const assertUnchanged = vi.fn(async () => {});

    const result = await applyPluginTaskModelRoute(
      deps,
      'task-1',
      {
        agentKind: 'acp',
        providerId: ACP_ENGINE_A,
        model: 'gemini-4-pro',
        effort: 'high',
        fastMode: false,
      },
      assertUnchanged,
      'auto',
    );

    expect(result).toEqual({ status: 'applied' });
    expect(deps.performAgentSwitch).not.toHaveBeenCalled();
    expect(deps.applySamePluginEngineModel).toHaveBeenCalledExactlyOnceWith({
      sessionId: 'task-1',
      model: 'gemini-4-pro',
      providerId: ACP_ENGINE_A,
      effort: 'high',
      beforeMutation: assertUnchanged,
    });
    expect(deps.commitPermissionMode).toHaveBeenCalledExactlyOnceWith('task-1', 'auto', assertUnchanged);
  });

  it('clears a stale pending switch before applying a same-engine ACP model update', async () => {
    const pending: PendingAgentSwitchIntent = {
      targetAgentKind: 'codex',
      model: 'gpt-5.4',
      providerId: 'openai',
      runtimeSource: 'agent',
    };
    const deps = makeWriterDeps({
      readPendingSwitch: vi.fn(() => pending),
      performAgentSwitch: vi.fn(async () => ({ deferred: false })),
    });
    const assertUnchanged = vi.fn(async () => {});

    const result = await applyPluginTaskModelRoute(
      deps,
      'task-1',
      {
        agentKind: 'acp',
        providerId: ACP_ENGINE_A,
        model: 'gemini-4-flash',
        effort: 'low',
        fastMode: false,
      },
      assertUnchanged,
    );

    expect(result).toEqual({ status: 'applied' });
    expect(deps.performAgentSwitch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      sessionId: 'task-1',
      targetAgentKind: 'acp',
      providerId: ACP_ENGINE_A,
      model: 'gemini-4-flash',
      effort: 'low',
      fastMode: false,
      agentDeviceId: null,
    }));
    expect(deps.applySamePluginEngineModel).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      sessionId: 'task-1',
      model: 'gemini-4-flash',
      effort: 'low',
    }));
  });

  it.each([
    [
      'different ACP engine',
      { agentKind: 'acp', providerId: ACP_ENGINE_A, agentDeviceId: null },
      { agentKind: 'acp' as const, providerId: ACP_ENGINE_B, model: 'deepseek-v4', effort: 'high', fastMode: false },
      { targetAgentKind: 'acp', providerId: ACP_ENGINE_B, agentDeviceId: null },
    ],
    [
      'same ACP engine on another computer',
      { agentKind: 'acp', providerId: ACP_ENGINE_A, agentDeviceId: null },
      { agentKind: 'acp' as const, providerId: ACP_ENGINE_A, model: 'gemini-4-pro', effort: 'high', fastMode: false, agentDeviceId: 'mac-mini' },
      { targetAgentKind: 'acp', providerId: ACP_ENGINE_A, agentDeviceId: 'mac-mini' },
    ],
    [
      'built-in to ACP',
      { agentKind: 'codex', providerId: 'openai', agentDeviceId: null },
      { agentKind: 'acp' as const, providerId: ACP_ENGINE_A, model: 'gemini-4-pro', effort: 'high', fastMode: false },
      { targetAgentKind: 'acp', providerId: ACP_ENGINE_A, agentDeviceId: null },
    ],
    [
      'ACP to built-in',
      { agentKind: 'acp', providerId: ACP_ENGINE_A, agentDeviceId: 'mac-mini' },
      { agentKind: 'cc' as const, providerId: 'anthropic', model: 'claude-sonnet-5', effort: 'medium', fastMode: true },
      { targetAgentKind: 'claude-code', providerId: 'anthropic', agentDeviceId: null },
    ],
  ])('stages cross-boundary switch (%s) via performAgentSwitch', async (_label, taskRow, route, expected) => {
    const deps = makeWriterDeps({ readTaskRow: vi.fn(async () => taskRow) });
    const assertUnchanged = vi.fn(async () => {});

    const result = await applyPluginTaskModelRoute(deps, 'task-1', route, assertUnchanged);

    expect(result).toEqual({ status: 'deferred' });
    expect(deps.applySamePluginEngineModel).not.toHaveBeenCalled();
    expect(deps.performAgentSwitch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      sessionId: 'task-1',
      ...expected,
    }));
  });

  it('forces harness selection when superseding a staged ACP switch back to the current built-in harness', async () => {
    const deps = makeWriterDeps({
      readTaskRow: vi.fn(async () => ({ agentKind: 'codex', providerId: 'openai', agentDeviceId: null })),
      readPendingSwitch: vi.fn((): PendingAgentSwitchIntent => ({
        targetAgentKind: 'acp',
        model: 'gemini-4-pro',
        providerId: ACP_ENGINE_A,
        runtimeSource: 'agent',
      })),
    });
    const assertUnchanged = vi.fn(async () => {});

    await applyPluginTaskModelRoute(
      deps,
      'task-1',
      { agentKind: 'codex', providerId: 'openai', model: 'gpt-5.4', effort: 'high', fastMode: false },
      assertUnchanged,
    );

    expect(deps.setBuiltinSessionRuntime).toHaveBeenCalledWith(expect.objectContaining({
      patch: expect.objectContaining({ harness: 'codex', model: 'gpt-5.4', effort: 'high' }),
    }));
  });

  it.each(['same-acp', 'cross-acp'] as const)(
    'maps NotSupportedError from commitPermissionMode to UNSUPPORTED_CAPABILITY instead of ROUTE_UNAVAILABLE (%s)',
    async (mode) => {
      const notSupported = Object.assign(new Error("Capability 'permissionMode='auto'' not supported (reason: sdk-missing)"), {
        name: 'NotSupportedError',
      });
      const deps = makeWriterDeps({
        readTaskRow: vi.fn(async () => ({
          agentKind: mode === 'same-acp' ? 'acp' : 'claude-code',
          providerId: mode === 'same-acp' ? ACP_ENGINE_A : 'anthropic',
          agentDeviceId: null,
        })),
        commitPermissionMode: vi.fn(async () => { throw notSupported; }),
      });

      await expect(
        applyPluginTaskModelRoute(
          deps,
          'task-1',
          {
            agentKind: 'acp',
            providerId: ACP_ENGINE_A,
            model: 'gemini-4-neon',
            effort: 'high',
            fastMode: false,
          },
          async () => {},
          'auto',
        ),
      ).rejects.toMatchObject({
        name: 'PluginTaskError',
        code: 'UNSUPPORTED_CAPABILITY',
        message: notSupported.message,
      });
    },
  );
});

describe('resolvePluginTaskReadRoute', () => {
  it('keeps the plugin route contract after the user speeds up its engine task', () => {
    const row = { agentKind: 'acp', providerId: 'acp-plugin:example:engine', model: 'm', effort: 'high', fastMode: true, agentDeviceId: null } as const;
    expect(resolvePluginTaskReadRoute({ row, runtime: null, pendingSwitch: undefined }).resolvedConfig.fastMode).toBe(false);
    expect(resolvePluginTaskReadRoute({ row, runtime: { effective: row as never, pendingMutation: null }, pendingSwitch: undefined })
      .resolvedConfig.fastMode).toBe(false);
  });

  it('accepts the first plugin message after a user switches from shared Claude to local Codex', () => {
    const previous = {
      providerId: 'anthropic', model: 'claude-opus-5-5', effort: 'high',
      fastMode: false, agentDeviceId: 'share:team',
    } as const;
    const next = { providerId: 'openai', model: 'gpt-6.3-astra', effort: 'max', fastMode: false } as const;
    const before = resolvePluginTaskReadRoute({
      row: { ...previous, agentKind: 'cc' },
      runtime: { effective: { ...previous, agentKind: 'claude-code' }, pendingMutation: null },
      pendingSwitch: { ...next, targetAgentKind: 'codex', targetAgentDeviceId: null },
    });
    const landed = { ...next, agentKind: 'codex', agentDeviceId: null } as const;
    const after = resolvePluginTaskReadRoute({
      row: landed, runtime: { effective: landed, pendingMutation: null }, pendingSwitch: undefined,
    });

    expect(before).toEqual({ hasPendingRoute: true, resolvedConfig: { ...next, agentKind: 'codex' } });
    expect(after).toEqual({ hasPendingRoute: false, resolvedConfig: before.resolvedConfig });
  });

  it('projects a staged built-in -> ACP switch so readSession matches the route that lands on send', () => {
    const beforeSend = resolvePluginTaskReadRoute({
      row: {
        agentKind: 'codex',
        providerId: 'openai',
        model: 'gpt-5.4',
        effort: 'medium',
        fastMode: true,
        agentDeviceId: null,
      },
      runtime: {
        effective: {
          agentKind: 'codex',
          providerId: 'openai',
          model: 'gpt-5.4',
          effort: 'medium',
          fastMode: true,
          agentDeviceId: null,
        },
        pendingMutation: null,
      },
      pendingSwitch: {
        targetAgentKind: 'acp',
        providerId: ACP_ENGINE_A,
        model: 'gemini-4-pro',
        effort: 'high',
        fastMode: false,
        targetAgentDeviceId: 'mac-mini',
        runtimeSource: 'agent',
      },
    });

    const afterSendLands = resolvePluginTaskReadRoute({
      row: {
        agentKind: 'acp',
        providerId: ACP_ENGINE_A,
        model: 'gemini-4-pro',
        effort: 'high',
        fastMode: false,
        agentDeviceId: 'mac-mini',
      },
      runtime: null,
      pendingSwitch: undefined,
    });

    expect(beforeSend).toEqual({
      hasPendingRoute: true,
      resolvedConfig: {
        agentKind: 'acp',
        providerId: ACP_ENGINE_A,
        model: 'gemini-4-pro',
        effort: 'high',
        fastMode: false,
        agentDeviceId: 'mac-mini',
      },
    });
    expect(beforeSend.resolvedConfig).toEqual(afterSendLands.resolvedConfig);
  });

  it('projects a staged ACP -> built-in switch (including explicit local targetAgentDeviceId: null)', () => {
    const beforeSend = resolvePluginTaskReadRoute({
      row: {
        agentKind: 'acp',
        providerId: ACP_ENGINE_A,
        model: 'gemini-4-pro',
        effort: 'high',
        fastMode: false,
        agentDeviceId: 'mac-mini',
      },
      runtime: null,
      pendingSwitch: {
        targetAgentKind: 'claude-code',
        providerId: 'anthropic',
        model: 'claude-sonnet-5',
        effort: 'medium',
        fastMode: true,
        targetAgentDeviceId: null,
        runtimeSource: 'agent',
      },
    });

    expect(beforeSend).toEqual({
      hasPendingRoute: true,
      resolvedConfig: {
        agentKind: 'cc',
        providerId: 'anthropic',
        model: 'claude-sonnet-5',
        effort: 'medium',
        fastMode: true,
      },
    });
  });

  it('ignores internal resumeFallbackRecovery intents and keeps the current ACP row route', () => {
    const projected = resolvePluginTaskReadRoute({
      row: {
        agentKind: 'acp',
        providerId: ACP_ENGINE_A,
        model: 'gemini-4-pro',
        effort: '',
        fastMode: false,
        agentDeviceId: null,
      },
      runtime: null,
      pendingSwitch: {
        targetAgentKind: 'codex',
        providerId: 'openai',
        model: 'gpt-5.4',
        runtimeSource: 'agent',
        resumeFallbackRecovery: {
          boundaryClientId: null,
          boundaryContent: {
            fromAgentKind: 'acp',
            toAgentKind: 'codex',
            fromModel: 'gemini-4-pro',
            toModel: 'gpt-5.4',
            fromSdkSessionId: null,
            handoff: 'recovery',
          },
          handoff: 'recovery',
        },
      },
    });

    expect(projected).toEqual({
      hasPendingRoute: false,
      resolvedConfig: {
        agentKind: 'acp',
        providerId: ACP_ENGINE_A,
        model: 'gemini-4-pro',
        effort: '',
        fastMode: false,
      },
    });
  });
});

function makePluginEngineView(overrides: Partial<PluginEngineView> = {}): PluginEngineView {
  return {
    key: 'antigravity:agy',
    providerId: ACP_ENGINE_A,
    ghostId: 'antigravity',
    harnessId: 'agy',
    name: 'Antigravity',
    availability: { state: 'available' },
    models: [
      { id: 'gemini-4-neon', displayName: 'Gemini 4 Neon', efforts: ['low', 'high', 'xhigh'], defaultEffort: 'high' },
    ],
    permissionModes: [
      { id: 'default', displayName: 'Default' },
      { id: 'auto', displayName: 'Auto' },
      { id: 'bypassPermissions', displayName: 'Full access' },
    ],
    defaultPermissionMode: 'default',
    ...overrides,
  };
}

function makeImProjectDeps(
  engines: readonly PluginEngineView[],
  overrides: Partial<ResolveSharedImProjectPluginRouteDeps> = {},
): ResolveSharedImProjectPluginRouteDeps {
  return {
    assertCurrent: vi.fn(),
    admitLocalPluginEngine: (selection) => {
      const admitted = admitPluginEngineSwitchTarget(selection, engines);
      return {
        agentKind: 'acp',
        providerId: selection.providerId,
        model: admitted.model,
        effort: admitted.effort,
        fastMode: false,
      };
    },
    readProviders: vi.fn(async () => []),
    readPluginEngines: vi.fn(async () => engines),
    ...overrides,
  };
}

describe('resolveSharedImProjectPluginRoute', () => {
  it('admits a local ACP shared IM project and normalizes saved effort and default permission', async () => {
    const engine = makePluginEngineView({
      modelEfforts: { 'gemini-4-neon': 'xhigh' },
    });
    const deps = makeImProjectDeps([engine]);

    const resolved = await resolveSharedImProjectPluginRoute(
      {
        agentKind: 'acp',
        providerId: ACP_ENGINE_A,
        model: 'gemini-4-neon',
        effort: undefined,
        permissionMode: 'default',
      },
      deps,
    );

    expect(resolved).toEqual({
      permissionMode: 'ask',
      route: {
        agentKind: 'acp',
        providerId: ACP_ENGINE_A,
        model: 'gemini-4-neon',
        effort: 'xhigh',
        fastMode: false,
      },
    });
    expect(deps.readPluginEngines).not.toHaveBeenCalled();
  });

  it.each([
    ['uninstalled/disabled plugin', [] as PluginEngineView[], 'gemini-4-neon'],
    ['suspended engine', [makePluginEngineView({ suspended: true })], 'gemini-4-neon'],
    ['unavailable engine', [makePluginEngineView({ availability: { state: 'unavailable', message: 'not signed in' } })], 'gemini-4-neon'],
    ['disabled model', [makePluginEngineView({ disabledModels: [{ id: 'gemini-4-neon', displayName: 'Gemini 4 Neon' }] })], 'gemini-4-neon'],
    ['default model disallowed', [makePluginEngineView({ defaultModelAllowed: false })], 'default'],
  ])('fails closed with ROUTE_UNAVAILABLE for local ACP when %s', async (_label, engines, model) => {
    const deps = makeImProjectDeps(engines);

    await expect(
      resolveSharedImProjectPluginRoute(
        {
          agentKind: 'acp',
          providerId: ACP_ENGINE_A,
          model,
          permissionMode: 'bypassPermissions',
        },
        deps,
      ),
    ).rejects.toMatchObject({ name: 'PluginTaskError', code: 'ROUTE_UNAVAILABLE' });
  });

  it.each(['mac-mini', 'share:friend-1'] as const)(
    'admits remote/shared ACP shared IM project on %s through live remote engine catalog',
    async (agentDeviceId) => {
      const deps = makeImProjectDeps([makePluginEngineView()], {
        isRemotePluginEngineDisabled: vi.fn(() => agentDeviceId === 'share:friend-1'),
      });

      const resolved = await resolveSharedImProjectPluginRoute(
        {
          agentKind: 'acp',
          providerId: ACP_ENGINE_A,
          model: 'gemini-4-neon',
          effort: 'xhigh',
          permissionMode: 'bypassPermissions',
          agentDeviceId,
        },
        deps,
      );

      expect(resolved).toEqual({
        permissionMode: 'bypassPermissions',
        route: {
          agentKind: 'acp',
          providerId: ACP_ENGINE_A,
          model: 'gemini-4-neon',
          effort: 'xhigh',
          fastMode: false,
          agentDeviceId,
        },
      });
      expect(deps.readPluginEngines).toHaveBeenCalledExactlyOnceWith(agentDeviceId, { forAdmission: true });
    },
  );

  it.each([
    [
      'disallowed shared-task wire peer',
      { agentDeviceId: sharedTaskHostPeer('shared-1', 'peer-1'), effort: 'high' },
      [makePluginEngineView()],
      undefined,
      false,
    ],
    [
      'locally disabled remote computer engine',
      { agentDeviceId: 'mac-mini', effort: 'high' },
      [makePluginEngineView()],
      () => true,
      false,
    ],
    [
      'remote engine missing from catalog',
      { agentDeviceId: 'mac-mini', effort: 'high' },
      [],
      undefined,
      true,
    ],
    [
      'unsupported remote effort',
      { agentDeviceId: 'mac-mini', effort: 'max' },
      [makePluginEngineView()],
      undefined,
      true,
    ],
  ] as const)(
    'rejects remote ACP with ROUTE_UNAVAILABLE when %s',
    async (_label, patch, engines, isRemotePluginEngineDisabled, expectsCatalogRead) => {
      const deps = makeImProjectDeps(engines, {
        ...(isRemotePluginEngineDisabled ? { isRemotePluginEngineDisabled } : {}),
      });

      await expect(
        resolveSharedImProjectPluginRoute(
          {
            agentKind: 'acp',
            providerId: ACP_ENGINE_A,
            model: 'gemini-4-neon',
            permissionMode: 'bypassPermissions',
            ...patch,
          },
          deps,
        ),
      ).rejects.toMatchObject({ name: 'PluginTaskError', code: 'ROUTE_UNAVAILABLE' });

      if (expectsCatalogRead) {
        expect(deps.readPluginEngines).toHaveBeenCalledOnce();
      } else {
        expect(deps.readPluginEngines).not.toHaveBeenCalled();
      }
    },
  );

  it('propagates STALE_REVISION instead of ROUTE_UNAVAILABLE when project settings change during remote ACP lookup', async () => {
    let stale = false;
    const deps = makeImProjectDeps([makePluginEngineView()], {
      assertCurrent: () => {
        if (stale) throw new PluginTaskError('STALE_REVISION', 'Shared project settings changed');
      },
      readPluginEngines: vi.fn(async () => {
        stale = true;
        return [makePluginEngineView()];
      }),
    });

    await expect(
      resolveSharedImProjectPluginRoute(
        {
          agentKind: 'acp',
          providerId: ACP_ENGINE_A,
          model: 'gemini-4-neon',
          permissionMode: 'bypassPermissions',
          agentDeviceId: 'mac-mini',
        },
        deps,
      ),
    ).rejects.toMatchObject({ name: 'PluginTaskError', code: 'STALE_REVISION' });
  });

  it('maps built-in routes and rejects missing providerId or unsupported permission mode', async () => {
    const deps = makeImProjectDeps([]);
    const builtin: SharedImProjectConfigLike = {
      agentKind: 'claude-code',
      providerId: 'anthropic',
      model: 'claude-opus-5-5',
      effort: 'xhigh',
      permissionMode: 'default',
      agentDeviceId: 'mac-mini',
    };

    await expect(resolveSharedImProjectPluginRoute(builtin, deps)).resolves.toEqual({
      permissionMode: 'ask',
      route: {
        agentKind: 'cc',
        providerId: 'anthropic',
        model: 'claude-opus-5-5',
        effort: 'xhigh',
        fastMode: false,
        agentDeviceId: 'mac-mini',
      },
    });
    await expect(
      resolveSharedImProjectPluginRoute({ ...builtin, providerId: null }, deps),
    ).rejects.toMatchObject({ name: 'PluginTaskError', code: 'ROUTE_UNAVAILABLE' });
    await expect(
      resolveSharedImProjectPluginRoute({ ...builtin, permissionMode: 'unknown' }, deps),
    ).rejects.toMatchObject({ name: 'PluginTaskError', code: 'ROUTE_UNAVAILABLE' });
  });

  it('preserves modelGroup for built-in, local ACP, and remote ACP shared IM project routes', async () => {
    const remoteEngine = makePluginEngineView({
      providerId: ACP_ENGINE_A,
      models: [{ id: 'gemini-4-neon', displayName: 'Gemini 4 Neon', efforts: ['high'] }],
    });
    const deps = makeImProjectDeps([remoteEngine], {
      admitLocalPluginEngine: (selection) => ({
        agentKind: 'acp',
        providerId: selection.providerId,
        model: selection.model,
        effort: selection.effort,
        fastMode: false,
      }),
    });
    await expect(
      resolveSharedImProjectPluginRoute(
        {
          agentKind: 'claude-code',
          providerId: 'anthropic',
          model: 'claude-opus-5-5',
          effort: 'high',
          permissionMode: 'bypassPermissions',
          agentDeviceId: 'share:s1',
          modelGroup: 'src:opus',
        },
        deps,
      ),
    ).resolves.toMatchObject({
      route: { agentKind: 'cc', providerId: 'anthropic', model: 'claude-opus-5-5', agentDeviceId: 'share:s1', modelGroup: 'src:opus' },
    });
    await expect(
      resolveSharedImProjectPluginRoute(
        {
          agentKind: 'acp',
          providerId: ACP_ENGINE_A,
          model: 'gemini-4-neon',
          effort: 'high',
          permissionMode: 'bypassPermissions',
          modelGroup: 'route:custom',
        },
        deps,
      ),
    ).resolves.toMatchObject({
      route: { agentKind: 'acp', providerId: ACP_ENGINE_A, model: 'gemini-4-neon', modelGroup: 'route:custom' },
    });
    await expect(
      resolveSharedImProjectPluginRoute(
        {
          agentKind: 'acp',
          providerId: ACP_ENGINE_A,
          model: 'gemini-4-neon',
          effort: 'high',
          permissionMode: 'bypassPermissions',
          agentDeviceId: 'mac-mini',
          modelGroup: 'src:gemini',
        },
        deps,
      ),
    ).resolves.toMatchObject({
      route: { agentKind: 'acp', providerId: ACP_ENGINE_A, model: 'gemini-4-neon', agentDeviceId: 'mac-mini', modelGroup: 'src:gemini' },
    });
  });
});

describe('normalizeImProjectPermissionMode', () => {
  it('defaults null/undefined to bypassPermissions, maps default to ask, and rejects unknown modes', () => {
    expect(normalizeImProjectPermissionMode(null)).toBe('bypassPermissions');
    expect(normalizeImProjectPermissionMode(undefined)).toBe('bypassPermissions');
    expect(normalizeImProjectPermissionMode('default')).toBe('ask');
    expect(normalizeImProjectPermissionMode('auto')).toBe('auto');
    expect(() => normalizeImProjectPermissionMode('unknown')).toThrowError(PluginTaskError);
  });
});
