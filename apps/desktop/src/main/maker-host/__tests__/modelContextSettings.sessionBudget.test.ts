import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Catalog } from '@cindy/model-providers';

let mockModelLimit: number | null = null;

vi.mock('../model-context-limit-store.js', () => ({
  readModelContextLimit: () => mockModelLimit,
  readModelContextLimits: () => ({}),
  writeModelContextLimit: vi.fn(),
  isModelContextLimitCustomized: () => mockModelLimit !== null,
  readModelCompactionPct: () => null,
}));
const budgetState = vi.hoisted(() => ({ dir: '' }));
vi.mock('../../appSessionState.js', async () => {
  const nodePath = await import('node:path');
  return {
    getDataOwnerLifetime: () => 0,
    ownerScopedUserDataPath: (...parts: string[]): string => nodePath.join(budgetState.dir, ...parts),
    activeOwnerScopeKey: (): string => 'test-owner',
    getActiveAppSession: () => ({ dataOwnerId: 'test-owner', generation: 1 }),
    dataOwnerStorageKey: (ownerId: string): string => ownerId,
  };
});

vi.mock('../catalog-to-descriptors.js', async () => {
  const shared = await import('../../../shared/sessionContextWindow.js');
  return {
    resolveModelContextProviderId: () => 'xd',
    resolveVerifiedContextWindow: shared.resolveVerifiedContextWindow,
  };
});

import { resolveConfiguredContextWindow, contextWindowBudgetChangesEffectiveWindow, resolveDesktopModelContextProviderId, resolveSessionContextWindowBounds, applySessionContextWindowBudgetToCreateOpts } from '../model-context-settings';
import { writeSessionContextWindowBudget } from '../session-context-budget-store';

const catalog: Pick<Catalog, 'providers'> = {
  providers: [
    {
      id: 'xd',
      routing: { 'claude-code': {} },
      models: {
        'claude-code': [
          {
            id: 'long-window-model',
            name: 'Long Window Model',
            contextWindow: 200_000,
            contextWindowMax: 1_000_000,
            contextWindowVerified: true,
          },
        ],
      },
    },
  ],
} as unknown as Pick<Catalog, 'providers'>;

const undeclaredCatalog: Pick<Catalog, 'providers'> = {
  providers: [
    {
      id: 'xd',
      routing: { 'claude-code': {} },
      models: {
        'claude-code': [
          {
            id: 'undeclared-model',
            name: 'Undeclared Model',
            contextWindow: 200_000,
            contextWindowVerified: false,
          },
        ],
      },
    },
  ],
} as unknown as Pick<Catalog, 'providers'>;

function resolve(sessionBudget?: number | null): number | null {
  return resolveConfiguredContextWindow(
    catalog,
    'claude-code',
    'xd',
    'long-window-model',
    sessionBudget,
  );
}

beforeEach(() => {
  mockModelLimit = null;
  if (!budgetState.dir) {
    budgetState.dir = mkdtempSync(path.join(os.tmpdir(), 'ctx-budget-opts-'));
  }
});

describe('resolveConfiguredContextWindow with a session budget', () => {
  it('follows the catalog default when nothing is customized', () => {
    expect(resolve()).toBe(200_000);
    expect(resolve(null)).toBe(200_000);
  });

  it('lets the task budget tighten below the catalog default', () => {
    expect(resolve(100_000)).toBe(100_000);
  });

  it('lets the task budget raise the working window up to the catalog max', () => {
    expect(resolve(1_000_000)).toBe(1_000_000);
    expect(resolve(750_000)).toBe(750_000);
  });

  it('never lets the task budget exceed the catalog physical max', () => {
    expect(resolve(4_000_000)).toBe(1_000_000);
  });

  it('keeps the tighter model-level cap when it is below the task budget', () => {
    mockModelLimit = 300_000;
    expect(resolve(1_000_000)).toBe(300_000);
    expect(resolve(150_000)).toBe(150_000);
  });

  it('falls back to the model-level cap when the task follows the default', () => {
    mockModelLimit = 300_000;
    expect(resolve(null)).toBe(300_000);
  });
});

const unverifiedCatalog: Pick<Catalog, 'providers'> = {
  providers: [
    {
      id: 'xd',
      routing: { 'claude-code': {} },
      models: {
        'claude-code': [
          {
            id: 'discovered-model',
            name: 'Discovered Model',
            contextWindow: 100_000,
            contextWindowMax: 400_000,
            contextWindowVerified: false,
          },
        ],
      },
    },
  ],
} as unknown as Pick<Catalog, 'providers'>;

describe('resolveConfiguredContextWindow on an unverified route', () => {
  it('still clamps the session budget by the declared physical max', () => {
    expect(
      resolveConfiguredContextWindow(unverifiedCatalog, 'claude-code', 'xd', 'discovered-model', 10_000_000),
    ).toBe(400_000);
  });

  it('keeps a session budget below the declared max untouched', () => {
    expect(
      resolveConfiguredContextWindow(unverifiedCatalog, 'claude-code', 'xd', 'discovered-model', 200_000),
    ).toBe(200_000);
  });

  it('preserves the model-level cap as the explicit escape hatch', () => {
    mockModelLimit = 1_000_000;
    expect(
      resolveConfiguredContextWindow(unverifiedCatalog, 'claude-code', 'xd', 'discovered-model', null),
    ).toBe(1_000_000);
  });
});

describe('required verification on an unverified route', () => {
  it('accepts the user-declared model limit as the target window', () => {
    mockModelLimit = 262_144;
    expect(resolveConfiguredContextWindow(
      undeclaredCatalog, 'claude-code', 'xd', 'undeclared-model', null, 'required',
    )).toBe(262_144);
  });

  it('returns the same window the runtime is created with', () => {
    mockModelLimit = 262_144;
    expect(resolveConfiguredContextWindow(
      undeclaredCatalog, 'claude-code', 'xd', 'undeclared-model', 200_000, 'required',
    )).toBe(resolveConfiguredContextWindow(
      undeclaredCatalog, 'claude-code', 'xd', 'undeclared-model', 200_000,
    ));
  });

  it('still refuses when only a task budget is configured', () => {
    expect(resolveConfiguredContextWindow(
      undeclaredCatalog, 'claude-code', 'xd', 'undeclared-model', 262_144, 'required',
    )).toBeNull();
  });

  it('still refuses when the catalog has no row for the model', () => {
    mockModelLimit = 262_144;
    expect(resolveConfiguredContextWindow(
      undeclaredCatalog, 'claude-code', 'xd', 'model-absent-from-catalog', null, 'required',
    )).toBeNull();
  });

  it('keeps using the verified catalog window when there is one', () => {
    expect(resolveConfiguredContextWindow(catalog, 'claude-code', 'xd', 'long-window-model', null, 'required'))
      .toBe(200_000);
  });
});

describe('contextWindowBudgetChangesEffectiveWindow', () => {
  const changes = (previous: number | null, next: number | null): boolean =>
    contextWindowBudgetChangesEffectiveWindow({
      catalog, agent: 'claude-code', providerId: 'xd', modelId: 'long-window-model', previous, next,
    });

  it('reports a change when the task tightens or raises the window', () => {
    expect(changes(null, 100_000)).toBe(true);
    expect(changes(100_000, 750_000)).toBe(true);
  });

  it('reports no change when the effective window is unchanged', () => {
    expect(changes(null, null)).toBe(false);
    expect(changes(null, 200_000)).toBe(false);
    expect(changes(200_000, null)).toBe(false);
  });

  it('reports no change when a tighter model-level cap absorbs both values', () => {
    mockModelLimit = 300_000;
    expect(changes(500_000, 1_000_000)).toBe(false);
    expect(changes(500_000, 250_000)).toBe(true);
  });
});

describe('contextWindowBudgetChangesEffectiveWindow for an engine on another computer', () => {
  const changes = (previous: number | null, next: number | null, settledElsewhere?: boolean): boolean =>
    contextWindowBudgetChangesEffectiveWindow({
      catalog, agent: 'claude-code', providerId: 'remote-only', modelId: 'remote-only-model', previous, next,
      ...(settledElsewhere !== undefined ? { settledElsewhere } : {}),
    });

  it('rebuilds when the saved value changes, since that engine settles it', () => {
    expect(changes(400_000, 1_000_000, true)).toBe(true);
    expect(changes(null, 1_000_000, true)).toBe(true);
    expect(changes(1_000_000, null, true)).toBe(true);
  });

  it('does not rebuild when the saved value is unchanged', () => {
    expect(changes(1_000_000, 1_000_000, true)).toBe(false);
    expect(changes(null, null, true)).toBe(false);
  });

  it('keeps the local-only answer for an engine on this computer', () => {
    expect(changes(400_000, 1_000_000)).toBe(false);
  });

  it('rebuilds a remote engine even when both budgets exceed the local model limit', () => {
    mockModelLimit = 272_000;
    const change = {
      catalog, agent: 'claude-code' as const, providerId: 'xd', modelId: 'long-window-model',
      previous: 400_000, next: 536_000,
    };
    expect(contextWindowBudgetChangesEffectiveWindow({ ...change, settledElsewhere: true })).toBe(true);
    expect(contextWindowBudgetChangesEffectiveWindow(change)).toBe(false);
  });
});

describe('resolveSessionContextWindowBounds', () => {
  it('returns the route bounds the controlled device would apply', () => {
    mockModelLimit = 800_000;
    expect(
      resolveSessionContextWindowBounds({
        catalog, agent: 'claude-code', providerId: 'xd', modelId: 'long-window-model',
      }),
    ).toEqual({
      providerId: 'xd',
      defaultWindow: 200_000,
      maxWindow: 1_000_000,
      modelLimit: 800_000,
      budget: null,
      budgetCustomized: false,
      defaultEffectiveWindow: 800_000,
      maxEffectiveWindow: 1_000_000,
      effectiveWindowsReported: true,
    });
  });

  it('carries the task budget when the caller supplies one', () => {
    expect(
      resolveSessionContextWindowBounds({
        catalog, agent: 'claude-code', providerId: 'xd', modelId: 'long-window-model',
        budget: 262_144, budgetCustomized: true,
      }),
    ).toEqual({
      providerId: 'xd',
      defaultWindow: 200_000,
      maxWindow: 1_000_000,
      modelLimit: null,
      budget: 262_144,
      budgetCustomized: true,
      defaultEffectiveWindow: 200_000,
      maxEffectiveWindow: 1_000_000,
      effectiveWindowsReported: true,
    });
  });

  it('resolves the implicit route source the same way the runtime does', () => {
    const ambiguous: Pick<Catalog, 'providers'> = {
      providers: [
        ...catalog.providers,
        {
          id: 'xd-mirror',
          routing: { 'claude-code': {} },
          models: {
            'claude-code': [
              { id: 'long-window-model', name: 'Mirror', contextWindow: 400_000, contextWindowVerified: true },
            ],
          },
        },
      ],
    } as unknown as Pick<Catalog, 'providers'>;
    const bounds = resolveSessionContextWindowBounds({
      catalog: ambiguous, agent: 'claude-code', providerId: null, modelId: 'long-window-model',
    });
    expect(bounds.providerId).toBe(
      resolveDesktopModelContextProviderId(ambiguous, 'claude-code', null, 'long-window-model'),
    );
    expect(bounds.defaultWindow).toBe(200_000);
    expect(bounds.maxWindow).toBe(1_000_000);
  });

  it('reports unknown bounds for a model that is not in the catalog at all', () => {
    const bounds = resolveSessionContextWindowBounds({
      catalog, agent: 'claude-code', providerId: null, modelId: 'not-in-catalog',
    });
    expect(bounds.defaultWindow).toBeNull();
    expect(bounds.maxWindow).toBeNull();
    expect(bounds.modelLimit).toBeNull();
  });

  it('does not pass an unverified fallback context window off as a physical max', () => {
    mockModelLimit = 1_000_000;
    const bounds = resolveSessionContextWindowBounds({
      catalog: undeclaredCatalog, agent: 'claude-code', providerId: 'xd', modelId: 'undeclared-model',
    });
    expect(bounds).toEqual({
      providerId: 'xd',
      defaultWindow: 200_000,
      maxWindow: null,
      modelLimit: 1_000_000,
      budget: null,
      budgetCustomized: false,
      defaultEffectiveWindow: 1_000_000,
      maxEffectiveWindow: null,
      effectiveWindowsReported: true,
    });
  });
});

describe('applySessionContextWindowBudgetToCreateOpts', () => {
  afterEach(() => {
    if (budgetState.dir) {
      rmSync(budgetState.dir, { recursive: true, force: true });
      budgetState.dir = '';
    }
  });

  const optsFor = (over: Record<string, unknown> = {}) => ({
    agentKind: 'claude-code' as const,
    providerId: 'xd',
    model: 'long-window-model',
    ...over,
  }) as {
    contextWindowBudget?: number | null;
    agentKind: 'claude-code' | 'acp';
    providerId?: string | null;
    model?: string | null;
    agentDeviceId?: string | null;
    remoteHostId?: string | null;
  };

  it('读已存档位并按目录上限收敛后写进创建参数', async () => {
    writeSessionContextWindowBudget('sess-1', 500_000);
    const opts = optsFor();
    await applySessionContextWindowBudgetToCreateOpts('sess-1', opts, catalog);
    expect(opts.contextWindowBudget).toBe(500_000);
  });

  it('调用方显式带值时按同一口径收敛（压到目录物理上限内）', async () => {
    const opts = optsFor({ contextWindowBudget: 4_000_000 });
    await applySessionContextWindowBudgetToCreateOpts('sess-1', opts, catalog);
    expect(opts.contextWindowBudget).toBe(1_000_000);
  });

  it('未自定义时不留字段（引擎回退默认，旧行为零变化）', async () => {
    const opts = optsFor();
    await applySessionContextWindowBudgetToCreateOpts('sess-never-set', opts, catalog);
    expect('contextWindowBudget' in opts).toBe(false);
  });

  it('路由未定型（无 model）时不透传未收敛的值', async () => {
    writeSessionContextWindowBudget('sess-2', 500_000);
    const opts = optsFor({ model: undefined });
    await applySessionContextWindowBudgetToCreateOpts('sess-2', opts, catalog);
    expect('contextWindowBudget' in opts).toBe(false);
  });


  it('引擎在另一台电脑上且本机收敛不出值时，保留保存值交给执行端收敛', async () => {
    writeSessionContextWindowBudget('sess-remote', 1_000_000);
    const opts = optsFor({ providerId: 'remote-only', model: 'remote-only-model', agentDeviceId: 'device-b' });
    await applySessionContextWindowBudgetToCreateOpts('sess-remote', opts, catalog);
    expect(opts.contextWindowBudget).toBe(1_000_000);
  });

  it('引擎在另一台电脑上时调用方显式带的值也原样交给执行端（经规范化）', async () => {
    const opts = optsFor({
      providerId: 'remote-only', model: 'remote-only-model', agentDeviceId: 'device-b', contextWindowBudget: 1_000_000.4,
    });
    await applySessionContextWindowBudgetToCreateOpts('sess-remote-explicit', opts, catalog);
    expect(opts.contextWindowBudget).toBe(1_000_000);
  });

  it('远端同名模型不受本机目录物理上限约束', async () => {
    const opts = optsFor({ agentDeviceId: 'device-b', contextWindowBudget: 4_000_000 });
    await applySessionContextWindowBudgetToCreateOpts('sess-remote-known', opts, catalog);
    expect(opts.contextWindowBudget).toBe(4_000_000);
  });

  it('共享执行保留任务的 536K，本机执行仍按同名模型的 272K 上限收敛', async () => {
    mockModelLimit = 272_000;
    writeSessionContextWindowBudget('sess-shared', 536_000);
    const remote = optsFor({ agentDeviceId: 'share:team' });
    const local = optsFor();
    await applySessionContextWindowBudgetToCreateOpts('sess-shared', remote, catalog);
    await applySessionContextWindowBudgetToCreateOpts('sess-shared', local, catalog);
    expect(remote.contextWindowBudget).toBe(536_000);
    expect(local.contextWindowBudget).toBe(272_000);
  });

  it('SSH 远程主机、插件引擎与未定型路由不把未收敛的值交出去', async () => {
    writeSessionContextWindowBudget('sess-remote-other', 1_000_000);
    const ssh = optsFor({ providerId: 'remote-only', model: 'remote-only-model', agentDeviceId: 'device-b', remoteHostId: 'ssh-1' });
    await applySessionContextWindowBudgetToCreateOpts('sess-remote-other', ssh, catalog);
    expect('contextWindowBudget' in ssh).toBe(false);
    const plugin = optsFor({ agentKind: 'acp', agentDeviceId: 'device-b', contextWindowBudget: 1_000_000 });
    await applySessionContextWindowBudgetToCreateOpts('sess-remote-other', plugin, catalog);
    expect('contextWindowBudget' in plugin).toBe(false);
    const noModel = optsFor({ model: undefined, agentDeviceId: 'device-b' });
    await applySessionContextWindowBudgetToCreateOpts('sess-remote-other', noModel, catalog);
    expect('contextWindowBudget' in noModel).toBe(false);
  });

  it('目录没有该模型行时创建参数不收敛，闸门也没有可核实的窗口', async () => {
    writeSessionContextWindowBudget('sess-absent', 262_144);
    const opts = optsFor({ model: 'model-absent-from-catalog' });
    await applySessionContextWindowBudgetToCreateOpts('sess-absent', opts, undeclaredCatalog);
    expect('contextWindowBudget' in opts).toBe(false);
    expect(resolveConfiguredContextWindow(undeclaredCatalog, 'claude-code', 'xd', 'model-absent-from-catalog'))
      .toBeNull();
  });
});

vi.mock('../../ownerContext.js', () => ({
  activeDataOwnerId: () => 'test-owner',
  ownerGeneration: () => 1,
  isOwnerBoundaryPending: () => false,
  hasCommittedOwner: () => Boolean('test-owner'),
  ownerScopedPath: (...parts: string[]) => path.join(budgetState.dir, ...parts),
}));
