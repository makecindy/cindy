import { expect, it } from 'vitest';
import type { ContextUsageData } from '@cindy/maker-core';
import { pluginContextUsage } from '../pluginContextUsage';

const estimateOnly: ContextUsageData = {
  textEstimate: { method: 'text-heuristic', scope: 'acp-host', items: [{ source: 'messages', tokens: 42 }] },
  categories: [], totalTokens: 0, maxTokens: 0, rawMaxTokens: 0, percentage: 0,
  gridRows: [], model: 'current', memoryFiles: [], mcpTools: [], agents: [],
  isAutoCompactEnabled: true, apiUsage: null,
};

it('keeps the restored reading alongside new estimates until ACP reports a window', () => {
  expect(pluginContextUsage(estimateOnly, 250, 1000, 'previous')).toEqual({
    ...estimateOnly, totalTokens: 250, maxTokens: 1000, rawMaxTokens: 1000, percentage: 25,
  });
  const live = { ...estimateOnly, maxTokens: 2000, rawMaxTokens: 2000 };
  expect(pluginContextUsage(live, 250, 1000, 'previous')).toEqual(live);
});

it('keeps estimates without a saved reading and falls back on query failure only with a snapshot', () => {
  expect(pluginContextUsage(estimateOnly, 0, 0, '')).toEqual(estimateOnly);
  expect(pluginContextUsage(null, 0, 0, '')).toBeNull();
  expect(pluginContextUsage(null, 1200, 1000, 'previous')).toMatchObject({
    totalTokens: 1200, maxTokens: 1000, percentage: 100, model: 'previous',
  });
});
