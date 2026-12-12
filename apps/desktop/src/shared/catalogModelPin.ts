export const CATALOG_MODEL_PIN_PREFIX = 'cat:';

export type CatalogModelPinAgentKind = 'codex' | 'claude-code' | 'pi';

export interface CatalogModelPinRoute {
  providerId: string;
  agentKind: CatalogModelPinAgentKind;
  model: string;
  agentDeviceId?: string;
}

const CATALOG_MODEL_PIN_AGENTS = new Set<CatalogModelPinAgentKind>(['codex', 'claude-code', 'pi']);

export function encodeCatalogModelPin(route: CatalogModelPinRoute): string {
  if (route.agentDeviceId) {
    return `remote-cat:${encodeURIComponent(route.agentDeviceId)}:${encodeCatalogModelPin({ ...route, agentDeviceId: undefined })}`;
  }
  return `${CATALOG_MODEL_PIN_PREFIX}${encodeURIComponent(route.providerId)}:${route.agentKind}:${route.model}`;
}

export function decodeCatalogModelPin(raw: string): CatalogModelPinRoute | null {
  if (raw.startsWith('remote-cat:')) {
    const separator = raw.indexOf(':', 'remote-cat:'.length);
    if (separator < 0) return null;
    try {
      const agentDeviceId = decodeURIComponent(raw.slice('remote-cat:'.length, separator));
      const local = raw.slice(separator + 1);
      if (!agentDeviceId || /[\u0000-\u001f\u007f]/.test(agentDeviceId) || !local.startsWith(CATALOG_MODEL_PIN_PREFIX)) return null;
      const route = decodeCatalogModelPin(local);
      return route ? { ...route, agentDeviceId } : null;
    } catch { return null; }
  }
  if (!raw.startsWith(CATALOG_MODEL_PIN_PREFIX)) return null;
  const rest = raw.slice(CATALOG_MODEL_PIN_PREFIX.length);
  const firstSep = rest.indexOf(':');
  if (firstSep <= 0) return null;
  const secondSep = rest.indexOf(':', firstSep + 1);
  if (secondSep <= firstSep + 1) return null;

  let providerId: string;
  try {
    providerId = decodeURIComponent(rest.slice(0, firstSep));
  } catch {
    return null;
  }
  const agentKind = rest.slice(firstSep + 1, secondSep);
  const model = rest.slice(secondSep + 1);
  if (!providerId || !model || !CATALOG_MODEL_PIN_AGENTS.has(agentKind as CatalogModelPinAgentKind)) {
    return null;
  }
  return {
    providerId,
    agentKind: agentKind as CatalogModelPinAgentKind,
    model,
  };
}
