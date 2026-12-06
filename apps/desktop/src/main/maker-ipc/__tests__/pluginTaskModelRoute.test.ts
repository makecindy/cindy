/**
 * Regression coverage for plugin task `setModel`, `readSession`, and shared IM project route
 * admission across plugin-engine (`acp`) boundaries.
 *
 * Test value:
 * - Production entrypoints: `applyPluginTaskModelRoute` (called by `pluginTaskService.setModel`),
 *   `resolvePluginTaskReadRoute` (called by `pluginTaskService.readSession`),
 *   `resolveSharedImProjectPluginRoute` (called by `register.ts`'s `resolveImProject`), and
 *   `normalizeImProjectPermissionMode`.
 * - Observable results: same-engine ACP model/effort changes apply directly instead of hitting
 *   `performSessionAgentSwitch`'s same-engine no-op; cross-engine ACP transitions stage via
 *   `performSessionAgentSwitch`; `readSession` projects agent-staged ACP pending intents so
 *   `setModel` and the first `tasks.send` agree on route and revision before and after landing;
 *   shared IM projects configured with local or remote/shared ACP engines are admitted with
 *   normalized effort and `'default' -> 'ask'` permission mapping instead of failing with
 *   `ROUTE_UNAVAILABLE`, while unavailable/disabled/disallowed ACP routes and stale settings
 *   fail closed with the exact public error code.
 * - Minimal failure inputs: (1) ACP task changing model/effort within the same engine, (2)
 *   built-in <-> ACP cross-engine switch followed by read before and after send, (3) returning
 *   to a built-in harness while an ACP switch is staged, (4) shared IM project on local ACP
 *   with unset effort or `'default'` permission, (5) unavailable/disabled local & remote ACP
 *   engines, disallowed wire peers, and stale settings during remote catalog lookup.
 * - Tier: unit.
 */
import { describe, expect, it, vi } from 'vitest';
import { sharedTaskHostPeer } from '@cindy/device-link';
import type { PluginEngineView } from '../../../shared/pluginEngines.js';
import { admitPluginEngineSwitchTarget } from '../pluginEngineSessionAdmission.js';
import {
  applyPluginTaskModelRoute,
  normalizeImProjectPermissionMode,
  resolvePluginTaskReadRoute,
  resolveSharedImProjectPluginRoute,
  type PluginTaskModelRouteWriterDeps,
  type ResolveSharedImProjectPluginRouteDeps,
  type SharedImProjectConfigLike,
} from '../pluginTaskModelRoute.js';
import { PluginTaskError } from '../pluginTaskService.js';
import type { PendingAgentSwitchIntent } from '../sessionAgentSwitchHandler.js';

const ACP_ENGINE_A = 'acp-plugin:antigravity:agy';
const ACP_ENGINE_B = 'acp-plugin:dsh-acp:dsh';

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

  // 测试价值
  // - 生产入口与可观察结果：applyPluginTaskModelRoute 在同引擎或跨引擎 ACP 路径上提交权限模式遇到 NotSupportedError 时，返回 UNSUPPORTED_CAPABILITY 而不是误报为 ROUTE_UNAVAILABLE。
  // - 规则依据：2026-12-04 故障复盘（权限不支持被吞成 ROUTE_UNAVAILABLE 导致微信插件向群与用户误报「当前模型暂不可用」）。
  // - 最小失败输入与 tier：unit，commitPermissionMode 抛 name='NotSupportedError' 错误。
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
        // Shares are not checked against same-account remote disable keys.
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
      expect(deps.readPluginEngines).toHaveBeenCalledExactlyOnceWith(agentDeviceId);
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
