import type { ContextUsageData } from '../../types/context-usage.js';

export function normalizeClaudeContextUsage(usage: ContextUsageData): ContextUsageData {
  const hasDeferredMcp = Array.isArray(usage.categories) && usage.categories.some(category => {
    const isMcp = ('id' in category && category.id === 'mcp_tools_deferred')
      || category.name === 'MCP tools (deferred)';
    const kind = 'kind' in category ? category.kind : undefined;
    return isMcp && (kind === 'deferred' || (kind === undefined && category.isDeferred === true));
  });
  if (hasDeferredMcp || !Array.isArray(usage.mcpTools)
    || !usage.mcpTools.some(tool => tool.isLoaded === false)) return usage;
  return {
    ...usage,
    mcpTools: usage.mcpTools.map(tool => tool.isLoaded === false
      ? { ...tool, isLoaded: undefined }
      : tool),
  };
}
