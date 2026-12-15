import type { ResponsesServerTool } from '@cindy/anthropic-responses-bridge';

export const XAI_X_SEARCH_TOOL_TYPE = 'x_search';

export function xaiSupportsServerSideSearch(model: string): boolean {
  return !(model.startsWith('grok-code') || model.startsWith('grok-build'));
}

export function xaiServerSideTools(model: string): ResponsesServerTool[] {
  return xaiSupportsServerSideSearch(model) ? [{ type: XAI_X_SEARCH_TOOL_TYPE }] : [];
}
