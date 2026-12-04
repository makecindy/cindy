import { isPlainObject } from '../object';

function previewTool(tool: unknown): unknown {
  if (!isPlainObject(tool) || tool.type !== 'web_search') return tool;
  return { ...tool, type: 'web_search_preview' };
}

function previewTools(tools: unknown): unknown {
  if (!Array.isArray(tools) || !tools.some(tool => isPlainObject(tool) && tool.type === 'web_search')) return tools;
  return tools.map(previewTool);
}

/** Match the selected Responses endpoint, including user-configured connections.
 * Search output items in input history have a separate wire type. */
export function normalizeAgnesResponsesSearch(body: Record<string, unknown>, upstreamBase: string): Record<string, unknown> {
  if (upstreamBase.replace(/\/+$/, '') !== 'https://apihub.agnes-ai.com/v1') return body;
  // Keep the existing gateway negotiation for restricted searches. A preview
  // declaration alone does not establish support for cache or domain limits.
  if (body.tool_choice !== 'none' && Array.isArray(body.tools) && body.tools.some(tool =>
    isPlainObject(tool) && tool.type === 'web_search' && (tool.external_web_access === false || tool.filters != null))) return body;
  const tools = previewTools(body.tools);
  let choice = body.tool_choice;
  if (isPlainObject(choice) && choice.type === 'allowed_tools') {
    const allowed = previewTools(choice.tools);
    if (allowed !== choice.tools) choice = { ...choice, tools: allowed };
  } else {
    choice = previewTool(choice);
  }
  if (tools === body.tools && choice === body.tool_choice) return body;
  return { ...body, ...(tools !== body.tools && { tools }), ...(choice !== body.tool_choice && { tool_choice: choice }) };
}
