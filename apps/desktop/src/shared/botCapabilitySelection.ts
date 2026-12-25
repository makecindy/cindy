import { isRetiredBuiltinToolset } from './featureRetirements.js';

export type BotCapabilityBaseline = Partial<Record<'skills' | 'mcpServers' | 'toolsets', string[]>>;

export function reconcileBotCapabilityList(previous: string[], local: string[], remote: string[]): string[] {
  const baseline = new Set(previous);
  const selected = new Set(local);
  return [...new Set([
    ...remote.filter((id) => !baseline.has(id) || selected.has(id)),
    ...local.filter((id) => !baseline.has(id)),
  ])];
}

export function normalizeBotToolCapabilities(config: Record<string, unknown>): Record<string, unknown> & {
  toolCapabilityVersion: 1; toolsetMode: 'inherit' | 'allowlist'; mcpMode: 'inherit' | 'allowlist';
} {
  const current = { ...config };
  for (const key of ['toolsets', 'tools']) {
    const ids = current[key];
    if (Array.isArray(ids)) current[key] = ids.filter((id) => typeof id !== 'string' || !isRetiredBuiltinToolset(id));
  }
  if (config.toolCapabilityVersion === 1) return {
    ...current, toolCapabilityVersion: 1,
    toolsetMode: config.toolsetMode === 'allowlist' ? 'allowlist' : 'inherit',
    mcpMode: config.mcpMode === 'allowlist' ? 'allowlist' : 'inherit',
  };
  return { ...current, toolCapabilityVersion: 1, toolsetMode: 'inherit', mcpMode: 'inherit' };
}
