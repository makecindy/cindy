import { describe, it, expect, vi, beforeEach } from 'vitest';

const { mockSend } = vi.hoisted(() => ({ mockSend: vi.fn() }));
vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn() },
  BrowserWindow: {
    getAllWindows: () => [{ isDestroyed: () => false, webContents: { send: mockSend } }],
  },
}));
vi.mock('../maker-ipc/broadcastTargets', () => ({
  selectMakerBroadcastTargets: (windows: unknown[]) => windows,
}));
vi.mock('../device-link/broadcast-tap', () => ({
  getSafeDataOwnerPushStamp: vi.fn(() => undefined),
  tapWindowBroadcast: vi.fn(),
}));
vi.mock('../../shared/brandRegion', () => ({
  CURRENT_CINDY_REGION: 'cn',
  CURRENT_APP_ID: 'com.xd.cindycn',
}));
vi.mock('../logger.js', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
vi.mock('../logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
vi.mock('../session-import/legacy', () => ({
  adoptLegacySessionBeforeOpen: vi.fn(async () => undefined),
}));
vi.mock('../embedders/chat-history-embedder', () => ({
  onMessageCreated: vi.fn(async () => undefined),
}));

type SelectChain = Record<string, unknown> & {
  then: (resolve: (v: unknown) => unknown) => Promise<unknown>;
};
const selectQueue: unknown[][] = [];
const updateSetCalls: Array<Record<string, unknown>> = [];

function makeSelectChain(rows: unknown[]): SelectChain {
  const chain = {} as SelectChain;
  for (const k of ['from', 'innerJoin', 'where', 'orderBy', 'limit']) {
    chain[k] = vi.fn(() => chain);
  }
  chain.then = (resolve: (v: unknown) => unknown) => Promise.resolve(rows).then(resolve);
  return chain;
}

const runUpdate = vi.fn(async () => ({ changes: 1 }));

function makeUpdateChain() {
  return {
    set(payload: Record<string, unknown>) {
      updateSetCalls.push(payload);
      return { where: () => ({ run: runUpdate }) };
    },
  };
}

const fakeDb = {
  select: vi.fn(() => makeSelectChain(selectQueue.shift() ?? [])),
  update: vi.fn(() => makeUpdateChain()),
};

vi.mock('../localDb/client/current', () => ({
  getDbClient: () => ({ drizzle: fakeDb }),
}));

import {
  broadcastMessageAgentMetaUpdate,
  extractEstimatedSessionValueEntries,
  findVisibleToolUseMessageByAliases,
  patchMessageAgentMeta,
} from '../localDb/ipc/messages.js';

beforeEach(() => {
  vi.clearAllMocks();
  runUpdate.mockReset();
  selectQueue.length = 0;
  updateSetCalls.length = 0;
});

describe('patchMessageAgentMeta', () => {
  it('finds the latest visible tool_use row by a persisted event alias', async () => {
    selectQueue.push([{ clientId: 'persisted-agent-row', toolUseId: 'toolu-agent-rehydrated' }]);

    await expect(findVisibleToolUseMessageByAliases('s1', [
      'toolu-agent-rehydrated',
      'agent-runtime-id',
    ])).resolves.toEqual({
      clientId: 'persisted-agent-row',
      toolUseId: 'toolu-agent-rehydrated',
    });
  });

  it('skips the database lookup when no usable event alias is available', async () => {
    await expect(findVisibleToolUseMessageByAliases('s1', ['', ''])).resolves.toBeNull();
    expect(fakeDb.select).not.toHaveBeenCalled();
  });

  it('merge:保留已有 meta 字段(uuid 等 fork/rewind 锚点),合并 patch 字段', async () => {
    selectQueue.push([{ id: 'row-1', agentMeta: JSON.stringify({ uuid: 'sdk-u1', model: 'claude-fable-5' }) }]);
    const ok = await patchMessageAgentMeta('s1', 'm1', {
      turnCostUsd: 0.05,
      turnCostIsEstimate: false,
    });
    expect(ok).toBe(true);
    expect(updateSetCalls).toHaveLength(1);
    expect(JSON.parse(updateSetCalls[0].agentMeta as string)).toEqual({
      uuid: 'sdk-u1',
      model: 'claude-fable-5',
      turnCostUsd: 0.05,
      turnCostIsEstimate: false,
    });
  });

  it('agent_meta 为 null → 以 {} 为底写入 patch 字段', async () => {
    selectQueue.push([{ id: 'row-1', agentMeta: null }]);
    const ok = await patchMessageAgentMeta('s1', 'm1', { turnCostUsd: 0.01 });
    expect(ok).toBe(true);
    expect(JSON.parse(updateSetCalls[0].agentMeta as string)).toEqual({ turnCostUsd: 0.01 });
  });

  it('agent_meta 是损坏 JSON → 不抛错,以 {} 为底重建', async () => {
    selectQueue.push([{ id: 'row-1', agentMeta: '{broken' }]);
    const ok = await patchMessageAgentMeta('s1', 'm1', { turnCostUsd: 0.02 });
    expect(ok).toBe(true);
    expect(JSON.parse(updateSetCalls[0].agentMeta as string)).toEqual({ turnCostUsd: 0.02 });
  });

  it('并发写入导致首次更新未命中时,重新读取并保留其他写入方的字段', async () => {
    runUpdate.mockResolvedValueOnce({ changes: 0 });
    selectQueue.push(
      [{ id: 'row-1', agentMeta: null }],
      [{ id: 'row-1', agentMeta: JSON.stringify({ turnCompleted: true }) }],
    );

    await expect(patchMessageAgentMeta('s1', 'm1', { turnCostUsd: 0.03 })).resolves.toBe(true);
    expect(runUpdate).toHaveBeenCalledTimes(2);
    expect(JSON.parse(updateSetCalls[1].agentMeta as string)).toEqual({
      turnCompleted: true,
      turnCostUsd: 0.03,
    });
  });

  it('重试时同一个 clientId 已换成新行,不得写入旧的补丁', async () => {
    runUpdate.mockResolvedValueOnce({ changes: 0 });
    selectQueue.push([{ id: 'row-1', agentMeta: null }], [{ id: 'row-2', agentMeta: null }]);

    await expect(patchMessageAgentMeta('s1', 'm1', { turnCostUsd: 0.03 })).resolves.toBe(false);
    expect(runUpdate).toHaveBeenCalledTimes(1);
  });

  it('行不存在(rewind 已删)→ 返回 false 且不 UPDATE', async () => {
    selectQueue.push([]);
    const ok = await patchMessageAgentMeta('s1', 'gone', { turnCostUsd: 0.03 });
    expect(ok).toBe(false);
    expect(fakeDb.update).not.toHaveBeenCalled();
  });

  it('元数据更新复用 messages:created 广播权威完整行', async () => {
    selectQueue.push([
      {
        id: 'row-1',
        sessionId: 's1',
        clientId: 'm1',
        role: 'assistant',
        content: JSON.stringify('正式总结'),
        toolUseId: null,
        agentMeta: JSON.stringify({ turnCompleted: true }),
        agentKind: 'cc',
        createdAt: 1,
        rewindAt: null,
      },
    ]);

    await expect(broadcastMessageAgentMetaUpdate('s1', 'm1')).resolves.toBe(true);
    expect(mockSend).toHaveBeenCalledWith(
      'local-db:messages:created',
      expect.objectContaining({
        sessionId: 's1',
        message: expect.objectContaining({
          clientId: 'm1',
          agentMeta: expect.objectContaining({ turnCompleted: true }),
        }),
      }),
    );
  });
});

describe('extractEstimatedSessionValueEntries', () => {
  it('只汇总订阅模式估算价值,忽略真实 API cost / 非法 meta', () => {
    const legacyEstimatedEntry = (clientId: string, costUsd: number) => ({
      clientId,
      money: {
        amount: expect.closeTo(costUsd),
        currency: 'USD',
        approximate: true,
        kind: 'value-estimate',
        estimateReasons: ['legacy-usd', 'subscription-value'],
      },
      costUsd: expect.closeTo(costUsd),
    });
    expect(
      extractEstimatedSessionValueEntries([
        {
          clientId: 'estimate-1',
          agentMeta: JSON.stringify({ turnCostUsd: 0.12, turnCostIsEstimate: true }),
        },
        {
          clientId: 'api-cost',
          agentMeta: JSON.stringify({ turnCostUsd: 0.34, turnCostIsEstimate: false }),
        },
        {
          clientId: 'missing-flag',
          agentMeta: JSON.stringify({ turnCostUsd: 0.56 }),
        },
        {
          clientId: 'zero',
          agentMeta: JSON.stringify({ turnCostUsd: 0, turnCostIsEstimate: true }),
        },
        {
          clientId: 'broken',
          agentMeta: '{broken',
        },
        {
          clientId: 'estimate-2',
          agentMeta: JSON.stringify({ uuid: 'u2', turnCostUsd: 0.03, turnCostIsEstimate: true }),
        },
        {
          clientId: 'estimate-recomputed',
          agentMeta: JSON.stringify({
            turnCostUsd: 8.76,
            turnCostIsEstimate: true,
            turnUsageDetails: {
              inputTokens: 213_800,
              outputTokens: 6_400,
              cacheReadTokens: 1_500_000,
              cacheCreateTokens: 0,
              totalTokens: 1_720_200,
              cacheHitRate: 0.875,
              model: 'gpt-5.5',
            },
          }),
        },
        {
          clientId: 'estimate-recomputed-meta-model',
          agentMeta: JSON.stringify({
            model: 'gpt-5.5',
            turnCostUsd: 8.76,
            turnCostIsEstimate: true,
            turnUsageDetails: {
              inputTokens: 213_800,
              outputTokens: 6_400,
              cacheReadTokens: 1_500_000,
              cacheCreateTokens: 0,
              totalTokens: 1_720_200,
              cacheHitRate: 0.875,
            },
          }),
        },
        {
          clientId: 'estimate-legacy-fallback-recomputed',
          agentMeta: JSON.stringify({
            model: 'gpt-5.5',
            turnCostUsd: 3.4788,
            turnCostIsEstimate: true,
            turnUsageDetails: {
              inputTokens: 213_800,
              outputTokens: 6_400,
              cacheReadTokens: 1_500_000,
              cacheCreateTokens: 0,
              totalTokens: 1_720_200,
              cacheHitRate: 0.875,
            },
          }),
        },
        {
          clientId: 'estimate-live-pricing-preserved',
          agentMeta: JSON.stringify({
            model: 'gpt-5.5',
            turnCostUsd: 3.14,
            turnCostIsEstimate: true,
            turnUsageDetails: {
              inputTokens: 213_800,
              outputTokens: 6_400,
              cacheReadTokens: 1_500_000,
              cacheCreateTokens: 0,
              totalTokens: 1_720_200,
              cacheHitRate: 0.875,
            },
          }),
        },
      ]),
    ).toEqual([
      legacyEstimatedEntry('estimate-1', 0.12),
      legacyEstimatedEntry('estimate-2', 0.03),
      legacyEstimatedEntry('estimate-recomputed', 2.011),
      legacyEstimatedEntry('estimate-recomputed-meta-model', 2.011),
      legacyEstimatedEntry('estimate-legacy-fallback-recomputed', 2.011),
      legacyEstimatedEntry('estimate-live-pricing-preserved', 3.14),
    ]);
  });
});
