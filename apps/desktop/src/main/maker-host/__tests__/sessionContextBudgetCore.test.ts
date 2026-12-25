import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Catalog } from '@cindy/model-providers';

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
});
