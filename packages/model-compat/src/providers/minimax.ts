import { isPlainObject } from '../object';

/** Cindy's existing MiniMax Responses contract; selected only by the host's actual route. */
export function normalizeMiniMaxResponsesReasoning(body: Record<string, unknown>): Record<string, unknown> | null {
  const reasoning = body.reasoning;
  if (!isPlainObject(reasoning)) return null;
  const next = { ...reasoning };
  if (next.effort === 'xhigh') next.effort = 'high';
  delete next.summary;
  return next.effort !== reasoning.effort || 'summary' in reasoning ? { ...body, reasoning: next } : null;
}

/** Codex may replay an incremental tool catalog after switching to a model that
 * sends the full catalog in tools. Keep tool identities unique across both. */
export function normalizeMiniMaxResponsesRequest(body: Record<string, unknown>): Record<string, unknown> | null {
  const reasoning = normalizeMiniMaxResponsesReasoning(body);
  if (!Array.isArray(body.input) || !body.input.some(item => isPlainObject(item) && item.type === 'additional_tools')) return reasoning;

  const seen = new Set<string>();
  function keepDeclaration(tool: unknown, namespace: string): boolean {
    if (!isPlainObject(tool) || (tool.type !== 'function' && tool.type !== 'custom')
      || typeof tool.name !== 'string') return true;
    const identity = JSON.stringify([namespace, tool.type, tool.name]);
    if (seen.has(identity)) return false;
    seen.add(identity);
    return true;
  }

  function uniqueTools(tools: unknown[]): unknown[] {
    const result: unknown[] = [];
    for (const tool of tools) {
      if (isPlainObject(tool) && tool.type === 'namespace' && typeof tool.name === 'string' && Array.isArray(tool.tools)) {
        const namespace = tool.name;
        const children = tool.tools.filter(child => keepDeclaration(child, namespace));
        if (children.length === tool.tools.length) result.push(tool);
        else if (children.length) result.push({ ...tool, tools: children });
      } else if (keepDeclaration(tool, 'functions')) {
        result.push(tool);
      }
    }
    return result;
  }

  // The current top-level catalog owns its schemas. Of the inline updates,
  // keep the newest declaration while retaining history-only tools and calls.
  if (Array.isArray(body.tools)) uniqueTools(body.tools);
  const input: unknown[] = [];
  let changed = false;
  for (let index = body.input.length - 1; index >= 0; index--) {
    const item = body.input[index];
    if (!isPlainObject(item) || item.type !== 'additional_tools' || !Array.isArray(item.tools)) {
      input.push(item);
      continue;
    }
    const original = item.tools;
    const tools = uniqueTools(original);
    if (tools.length === original.length && tools.every((tool, i) => tool === original[i])) {
      input.push(item);
    } else {
      changed = true;
      // Keep the history item and its id even when every declaration moved.
      input.push({ ...item, tools });
    }
  }
  return changed ? { ...(reasoning ?? body), input: input.reverse() } : reasoning;
}
