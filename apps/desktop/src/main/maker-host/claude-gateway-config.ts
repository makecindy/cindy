import type { Catalog } from '@cindy/model-providers';

export const ANTHROPIC_DIRECT_UPSTREAM = 'https://api.anthropic.com';

export const CLAUDE_PROVIDER_AUTH_PLACEHOLDER_KEY = 'xdt-provider-auth-placeholder-key';

const ANTHROPIC_WIRE_MODEL_PREFIXES = ['claude-', 'sonnet', 'opus', 'haiku', 'fable'] as const;

let cachedCatalog: Catalog | null = null;
let cachedIds: ReadonlySet<string> | null = null;

export function anthropicCatalogModelIds(catalog: Catalog): ReadonlySet<string> {
  if (catalog === cachedCatalog && cachedIds) return cachedIds;
  const ids = new Set<string>();
  for (const p of catalog.providers) {
    if (p.id !== 'anthropic') continue;
    for (const models of Object.values(p.models)) {
      for (const m of models ?? []) ids.add(m.id.toLowerCase());
    }
  }
  cachedCatalog = catalog;
  cachedIds = ids;
  return ids;
}

export function isAnthropicWireModel(
  wireModel: string,
  catalogModelIds?: ReadonlySet<string>,
): boolean {
  const m = wireModel.trim().toLowerCase();
  if (!m) return false;
  if (ANTHROPIC_WIRE_MODEL_PREFIXES.some((p) => m.startsWith(p))) return true;
  if (catalogModelIds && catalogModelIds.size > 0) {
    const bare = m.endsWith('[1m]') ? m.slice(0, -'[1m]'.length) : m;
    if (catalogModelIds.has(bare)) return true;
    const undated = bare.replace(/-\d{8}$/, '');
    if (undated !== bare && catalogModelIds.has(undated)) return true;
  }
  return false;
}
