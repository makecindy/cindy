export * from '@cindy/maker-shared/mcp-apps';

export const MCP_APP_OFFSCREEN_KEEP_MS = 15_000;
export const MCP_APP_HIDDEN_CARD_KEEP_MS = 30_000;
export const MCP_APP_HIDDEN_PAGE_KEEP_MS = 60_000;
export const MCP_APP_WINDOW_RETENTION_LIMIT = 4;

export interface McpAppRetentionOrder {
  lastInteractionAt: number;
  offscreenSince: number;
}

export function compareMcpAppRetention(a: McpAppRetentionOrder, b: McpAppRetentionOrder): number {
  return a.lastInteractionAt - b.lastInteractionAt || a.offscreenSince - b.offscreenSince;
}

export function hasExecutionComputerFile(value: unknown): boolean {
  const queue: Array<{ value: unknown; depth: number }> = [{ value, depth: 0 }];
  let visited = 0;
  while (queue.length) {
    const item = queue.pop()!;
    if (++visited > 50_000 || item.depth > 24) return true;
    if (!item.value || typeof item.value !== 'object') continue;
    const data = item.value as Record<string, unknown>;
    if (data.type === 'resource_link' && typeof data.uri === 'string' && /^(?:cindy-media:|library:|handoff:)/i.test(data.uri)) return true;
    for (const child of Object.values(data)) queue.push({ value: child, depth: item.depth + 1 });
  }
  return false;
}
