import { isPlainObject } from '../object';

export function deduplicateResponsesToolDeclarations(
  body: Record<string, unknown>,
  scope: 'request' | 'request-and-history',
): Record<string, unknown> | null {
  if (scope === 'request' && (!Array.isArray(body.tools) || !body.tools.length)) return null;
  if (!Array.isArray(body.input) || !body.input.some(item => isPlainObject(item) && item.type === 'additional_tools')) return null;

  const seen = new Set<string>();
  function keepDeclaration(tool: unknown, namespace: string, register: boolean): boolean {
    if (!isPlainObject(tool) || (tool.type !== 'function' && tool.type !== 'custom')
      || typeof tool.name !== 'string') return true;
    const identity = JSON.stringify([namespace, tool.type, tool.name]);
    if (seen.has(identity)) return false;
    if (register) seen.add(identity);
    return true;
  }

  function uniqueTools(tools: unknown[], register: boolean): unknown[] {
    const result: unknown[] = [];
    for (const tool of tools) {
      if (isPlainObject(tool) && tool.type === 'namespace' && typeof tool.name === 'string' && Array.isArray(tool.tools)) {
        const namespace = tool.name;
        const children = tool.tools.filter(child => keepDeclaration(child, namespace, register));
        if (children.length === tool.tools.length) result.push(tool);
        else if (children.length) result.push({ ...tool, tools: children });
      } else if (keepDeclaration(tool, 'functions', register)) {
        result.push(tool);
      }
    }
    return result;
  }

  if (Array.isArray(body.tools)) uniqueTools(body.tools, true);
  const input: unknown[] = [];
  let changed = false;
  for (let index = body.input.length - 1; index >= 0; index--) {
    const item = body.input[index];
    if (!isPlainObject(item) || item.type !== 'additional_tools' || !Array.isArray(item.tools)) {
      input.push(item);
      continue;
    }
    const original = item.tools;
    const tools = uniqueTools(original, scope === 'request-and-history');
    if (tools.length === original.length && tools.every((tool, i) => tool === original[i])) {
      input.push(item);
    } else {
      changed = true;
      input.push({ ...item, tools });
    }
  }
  return changed ? { ...body, input: input.reverse() } : null;
}
