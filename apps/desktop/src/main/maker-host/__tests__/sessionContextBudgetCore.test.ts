import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildUserProvider, type Catalog, type CustomProviderConfig } from '@cindy/model-providers';
import { MANAGED_LLAMACPP_PROVIDER_ID } from '../../../shared/llamaCpp.js';
import { projectSessionContextWindow } from '../../maker-ipc/sessionContextWindowControl.js';

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-session-budget-core-'));

vi.mock('electron', () => ({
  app: { getPath: vi.fn(() => tempRoot) },
}));

vi.mock('../logger-adapter.js', () => ({
  desktopMakerLogger: {
    child: () => ({ info: vi.fn(), warn: vi.fn(), debug: vi.fn() }),
  },
}));

vi.mock('../../ownerContext.js', () => ({
  activeDataOwnerId: () => 'owner-1',
  ownerGeneration: () => 1,
  isOwnerBoundaryPending: () => false,
  hasCommittedOwner: () => true,
  ownerScopedPath: (...parts: string[]) => path.join(tempRoot, 'owner-1', ...parts),
}));

const {
  __testing,
  resetModelContextLimits,
  writeModelCompactionWithRefresh,
  writeModelContextLimit,
} = await import('../model-context-limit-store.js');
const { createSessionContextBudget } = await import('../sessionContextBudgetCore.js');

const TEST_CATALOG: Pick<Catalog, 'providers'> = {
  providers: [
    {
      id: 'anthropic',
      name: 'Anthropic',
      kind: 'builtin',
      routing: { 'claude-code': {} },
      models: {
        'claude-code': [
          {
            id: 'claude-opus-4-7',
            name: 'Claude Opus 4.7',
            contextWindow: 400_000,
            contextWindowMax: 1_000_000,
            contextWindowVerified: true,
          },
        ],
      },
    } as unknown as Catalog['providers'][number],
  ],
};

describe('sessionContextBudgetCore shared provider overrides', () => {
  beforeEach(() => {
    fs.mkdirSync(path.join(tempRoot, 'owner-1'), { recursive: true });
    __testing.invalidate();
    resetModelContextLimits();
  });

  afterAll(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  it('attaches client-scoped shared limit and compaction policy for provider shares without altering peer devices', async () => {
    const budget = createSessionContextBudget({
      resolveContextProviderId: (_catalog, _agent, providerId) => providerId ?? 'anthropic',
      readSessionContextWindowBudget: () => null,
      logger: { warn: vi.fn() },
    });

    writeModelContextLimit('claude-code', 'anthropic', 'claude-opus-4-7', 1_000_000, 'share:team');
    await writeModelCompactionWithRefresh(
      [{ providerId: 'anthropic', modelId: 'claude-opus-4-7', agentDeviceId: 'share:team' }],
      85,
      async () => {},
      async () => {},
    );

    const sharedOpts: Parameters<typeof budget.applySessionContextWindowBudgetToCreateOpts>[1] = {
      agentKind: 'claude-code',
      providerId: 'anthropic',
      model: 'claude-opus-4-7',
      agentDeviceId: 'share:team',
    };
    await budget.applySessionContextWindowBudgetToCreateOpts('s-shared', sharedOpts, TEST_CATALOG);
    expect(sharedOpts.contextWindowBudget).toBe(1_000_000);
    expect(sharedOpts.compactionPolicy).toEqual({ mode: 'pct', pct: 85 });

    const defaultSharedOpts: Parameters<typeof budget.applySessionContextWindowBudgetToCreateOpts>[1] = {
      agentKind: 'claude-code',
      providerId: 'anthropic',
      model: 'claude-opus-4-7',
      agentDeviceId: 'share:other',
    };
    await budget.applySessionContextWindowBudgetToCreateOpts('s-shared-default', defaultSharedOpts, TEST_CATALOG);
    expect(defaultSharedOpts.contextWindowBudget).toBeUndefined();
    expect(defaultSharedOpts.compactionPolicy).toEqual({ mode: 'native' });

    const peerOpts: Parameters<typeof budget.applySessionContextWindowBudgetToCreateOpts>[1] = {
      agentKind: 'claude-code',
      providerId: 'anthropic',
      model: 'claude-opus-4-7',
      agentDeviceId: 'device-mac-studio',
    };
    await budget.applySessionContextWindowBudgetToCreateOpts('s-peer', peerOpts, TEST_CATALOG);
    expect(peerOpts.contextWindowBudget).toBeUndefined();
    expect(peerOpts.compactionPolicy).toBeUndefined();
  });

  it('lets host ignore its personal model limit and clamp remote requests only to catalog contextWindowMax', () => {
    const budget = createSessionContextBudget({
      resolveContextProviderId: (_catalog, _agent, providerId) => providerId ?? 'anthropic',
      readSessionContextWindowBudget: () => null,
      logger: { warn: vi.fn() },
    });

    writeModelContextLimit('claude-code', 'anthropic', 'claude-opus-4-7', 300_000);

    expect(
      budget.resolveConfiguredContextWindow(TEST_CATALOG, 'claude-code', 'anthropic', 'claude-opus-4-7', 1_000_000),
    ).toBe(300_000);

    expect(
      budget.resolveConfiguredContextWindow(
        TEST_CATALOG, 'claude-code', 'anthropic', 'claude-opus-4-7', 1_000_000, undefined, { ignoreHostModelLimit: true },
      ),
    ).toBe(1_000_000);

    expect(
      budget.resolveConfiguredContextWindow(
        TEST_CATALOG, 'claude-code', 'anthropic', 'claude-opus-4-7', 2_000_000, undefined, { ignoreHostModelLimit: true },
      ),
    ).toBe(1_000_000);
  });

  it('keeps a custom user provider modelLimit effective across rediscovery and projects consistent session bounds', () => {
    const budget = createSessionContextBudget({
      resolveContextProviderId: (_catalog, _agent, providerId) => providerId ?? null,
      readSessionContextWindowBudget: () => null,
      logger: { warn: vi.fn() },
    });
    const modelId = 'Qwen3.8-FN-NVFP4-DQ6_K';
    const buildBasaltCatalog = (declaredWindow: number): Pick<Catalog, 'providers'> => {
      const config: CustomProviderConfig = {
        id: 'basalt',
        name: 'Basalt',
        auth: { method: 'apiKey' },
        runtimes: {
          pi: {
            baseUrl: 'http://127.0.0.1:8080/v1',
            wireProtocol: 'openai-chat',
            models: [{ id: modelId, name: modelId, contextWindow: declaredWindow }],
          },
        },
      };
      return { providers: [buildUserProvider(config)] };
    };

    writeModelContextLimit('pi', 'basalt', modelId, 524_288);
    const initialCatalog = buildBasaltCatalog(262_144);
    expect(initialCatalog.providers[0]!.models.pi![0]!.contextWindowVerified).toBe(true);
    expect(budget.resolveConfiguredContextWindow(initialCatalog, 'pi', 'basalt', modelId)).toBe(524_288);
    expect(budget.resolveConfiguredContextWindow(initialCatalog, 'pi', 'basalt', modelId, null, 'required')).toBe(524_288);
    expect(budget.resolveConfiguredContextWindow(initialCatalog, 'pi', 'basalt', modelId, 300_000)).toBe(300_000);
    expect(budget.resolveConfiguredContextWindow(initialCatalog, 'pi', 'basalt', modelId, 700_000)).toBe(524_288);
    expect(
      budget.resolveConfiguredContextWindow(
        initialCatalog, 'pi', 'basalt', modelId, 524_288, undefined, { ignoreHostModelLimit: true },
      ),
    ).toBe(262_144);

    const bounds = budget.resolveSessionContextWindowBounds({
      catalog: initialCatalog,
      agent: 'pi',
      providerId: 'basalt',
      modelId,
      budget: 300_000,
      budgetCustomized: true,
    });
    expect(bounds).toMatchObject({
      providerId: 'basalt',
      defaultWindow: 262_144,
      maxWindow: 262_144,
      defaultEffectiveWindow: 524_288,
      maxEffectiveWindow: 524_288,
      modelLimit: 524_288,
      budget: 300_000,
      budgetCustomized: true,
    });
    const projected = projectSessionContextWindow({
      agent: 'pi',
      providerId: 'basalt',
      modelId,
      bounds,
      compactionPercent: null,
    });
    expect(projected).toMatchObject({
      available: true,
      defaultWindow: 524_288,
      maxWindow: 524_288,
      currentWindow: 300_000,
      customized: true,
    });

    const rediscoveredCatalog = buildBasaltCatalog(262_144);
    expect(budget.resolveConfiguredContextWindow(rediscoveredCatalog, 'pi', 'basalt', modelId)).toBe(524_288);
    expect(budget.resolveConfiguredContextWindow(rediscoveredCatalog, 'pi', 'basalt', modelId, 300_000)).toBe(300_000);
    expect(
      budget.resolveSessionContextWindowBounds({
        catalog: rediscoveredCatalog,
        agent: 'pi',
        providerId: 'basalt',
        modelId,
      }),
    ).toMatchObject({
      defaultEffectiveWindow: 524_288,
      maxEffectiveWindow: 524_288,
      modelLimit: 524_288,
    });
  });

  it('keeps builtin, organization, managed llama-cpp, and subscription account providers capped at declared limits', () => {
    const budget = createSessionContextBudget({
      resolveContextProviderId: (_catalog, _agent, providerId) => providerId ?? null,
      readSessionContextWindowBudget: () => null,
      logger: { warn: vi.fn() },
    });
    const modelId = 'Qwen3.8-FN-NVFP4-DQ6_K';
    const row = {
      id: modelId,
      name: modelId,
      contextWindow: 262_144,
      contextWindowVerified: true,
      efforts: [],
      defaultEffort: null,
    };
    const providers = [
      { id: 'xd', name: 'XD', source: 'builtin', auth: { method: 'apiKey' }, agents: ['pi'], routing: { pi: {} }, models: { pi: [row] } },
      { id: 'org-1', name: 'Org', source: 'organization', auth: { method: 'apiKey' }, agents: ['pi'], routing: { pi: {} }, models: { pi: [row] } },
      { id: MANAGED_LLAMACPP_PROVIDER_ID, name: 'llama.cpp', source: 'user', auth: { method: 'none' }, agents: ['pi'], routing: { pi: {} }, models: { pi: [row] } },
      { id: 'codex-extra', name: 'ChatGPT #2', source: 'user', auth: { method: 'oauth', native: 'codex' }, agents: ['pi'], routing: { pi: {} }, models: { pi: [row] } },
    ] as unknown as Catalog['providers'];
    const catalog: Pick<Catalog, 'providers'> = { providers };

    for (const entry of providers) {
      writeModelContextLimit('pi', entry.id, modelId, 524_288);
      expect(budget.resolveConfiguredContextWindow(catalog, 'pi', entry.id, modelId)).toBe(262_144);
      expect(budget.resolveConfiguredContextWindow(catalog, 'pi', entry.id, modelId, 300_000)).toBe(262_144);
      expect(
        budget.resolveSessionContextWindowBounds({
          catalog,
          agent: 'pi',
          providerId: entry.id,
          modelId,
        }),
      ).toMatchObject({
        defaultEffectiveWindow: 262_144,
        maxEffectiveWindow: 262_144,
        modelLimit: 524_288,
      });
    }
  });

  it('caps unmarked source:user API-key multi-account pool roots and aliases via authoritative pool membership', () => {
    const warnings: Array<{ message: string; fields?: Record<string, unknown> }> = [];
    const poolIds = new Set(['pool-root-key', 'merged-alias-key']);
    const budget = createSessionContextBudget({
      resolveContextProviderId: (_catalog, _agent, providerId) => providerId ?? null,
      readSessionContextWindowBudget: () => null,
      isSubscriptionAccountPoolProvider: (providerId) => {
        if (providerId === 'failing-check-key') throw new Error('pool store failed');
        return poolIds.has(providerId);
      },
      logger: { warn: (message, fields) => warnings.push({ message, fields }) },
    });
    const modelId = 'Qwen3.8-FN-NVFP4-DQ6_K';
    const buildCatalog = (providerId: string): Pick<Catalog, 'providers'> => ({
      providers: [
        buildUserProvider({
          id: providerId,
          name: providerId,
          auth: { method: 'apiKey' },
          runtimes: {
            pi: {
              baseUrl: 'http://127.0.0.1:8080/v1',
              wireProtocol: 'openai-chat',
              models: [{ id: modelId, name: modelId, contextWindow: 262_144 }],
            },
          },
        }),
      ],
    });

    for (const providerId of ['pool-root-key', 'merged-alias-key', 'failing-check-key']) {
      const catalog = buildCatalog(providerId);
      writeModelContextLimit('pi', providerId, modelId, 524_288);
      expect(budget.resolveConfiguredContextWindow(catalog, 'pi', providerId, modelId)).toBe(262_144);
      expect(budget.resolveConfiguredContextWindow(catalog, 'pi', providerId, modelId, 400_000)).toBe(262_144);
      const bounds = budget.resolveSessionContextWindowBounds({
        catalog,
        agent: 'pi',
        providerId,
        modelId,
        budget: 400_000,
        budgetCustomized: true,
      });
      expect(bounds).toMatchObject({
        providerId,
        defaultWindow: 262_144,
        maxWindow: 262_144,
        defaultEffectiveWindow: 262_144,
        maxEffectiveWindow: 262_144,
        modelLimit: 524_288,
      });
      expect(
        projectSessionContextWindow({
          agent: 'pi',
          providerId,
          modelId,
          bounds,
          compactionPercent: null,
        }),
      ).toMatchObject({
        defaultWindow: 262_144,
        maxWindow: 262_144,
        currentWindow: 262_144,
      });
    }
    expect(warnings.some(entry => entry.message === 'subscription account pool provider check failed')).toBe(true);

    const standaloneCatalog = buildCatalog('standalone-key');
    writeModelContextLimit('pi', 'standalone-key', modelId, 524_288);
    expect(budget.resolveConfiguredContextWindow(standaloneCatalog, 'pi', 'standalone-key', modelId)).toBe(524_288);
    expect(budget.resolveConfiguredContextWindow(standaloneCatalog, 'pi', 'standalone-key', modelId, 300_000)).toBe(300_000);
    expect(
      budget.resolveSessionContextWindowBounds({
        catalog: standaloneCatalog,
        agent: 'pi',
        providerId: 'standalone-key',
        modelId,
      }),
    ).toMatchObject({
      defaultEffectiveWindow: 524_288,
      maxEffectiveWindow: 524_288,
      modelLimit: 524_288,
    });
  });
});
