import type { ContextUsageData } from '@cindy/maker-core';

export function pluginContextUsage(
  usage: ContextUsageData | null,
  snapshotTokens: number,
  snapshotWindow: number,
  model: string,
): ContextUsageData | null {
  // A resumed ACP session can return fresh estimates before its first usage update.
  if ((usage && usage.maxTokens > 0) || !(snapshotWindow > 0)) return usage;
  return {
    ...(usage ?? {
      categories: [],
      gridRows: [],
      model,
      memoryFiles: [],
      mcpTools: [],
      agents: [],
      isAutoCompactEnabled: true,
      apiUsage: null,
    }),
    totalTokens: snapshotTokens,
    maxTokens: snapshotWindow,
    rawMaxTokens: snapshotWindow,
    percentage: Math.min(100, (snapshotTokens / snapshotWindow) * 100),
  };
}
