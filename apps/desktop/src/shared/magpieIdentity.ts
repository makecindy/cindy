import type { AgentKind, CustomProviderConfig, ProviderView } from '@cindy/model-providers';

export const CANONICAL_MAGPIE_PROVIDER_ID = 'magpie';

const LEGACY_MAGPIE_PROVIDER_ID_RE = /^magpie-[a-z0-9_-]+$/;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

export function isLegacyMagpieProviderId(id: string): boolean {
  return LEGACY_MAGPIE_PROVIDER_ID_RE.test(id);
}

export function normalizeMagpieOrigin(rawUrl: string | undefined): string | null {
  if (!rawUrl) return null;
  try {
    const url = new URL(rawUrl);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    const host = LOOPBACK_HOSTS.has(url.hostname.toLowerCase()) ? '127.0.0.1' : url.hostname.toLowerCase();
    const port = url.port || (url.protocol === 'https:' ? '443' : '80');
    return `${url.protocol}//${host}:${port}`;
  } catch {
    return null;
  }
}

export function isDefaultMagpieEndpoint(rawUrl: string | undefined): boolean {
  return normalizeMagpieOrigin(rawUrl) === 'http://127.0.0.1:3425';
}

export function normalizeMagpiePiModelsUrl(
  modelsUrl: string | undefined,
  baseUrl: string | undefined,
): string | undefined {
  const raw = modelsUrl?.trim();
  if (raw) {
    try {
      const url = new URL(raw);
      if (
        (url.protocol === 'http:' || url.protocol === 'https:') &&
        !url.username &&
        !url.password &&
        url.pathname.replace(/\/+$/, '').endsWith('/v1/models')
      ) {
        if (url.searchParams.get('kind') !== 'all') {
          url.pathname = url.pathname.replace(/\/+$/, '');
          url.searchParams.set('kind', 'all');
          return url.toString();
        }
      }
    } catch {
      return raw;
    }
    return raw;
  }
  const trimmedBase = baseUrl?.trim();
  if (!trimmedBase) return undefined;
  try {
    const base = new URL(trimmedBase);
    if (
      (base.protocol !== 'http:' && base.protocol !== 'https:') ||
      base.username ||
      base.password
    ) {
      return undefined;
    }
    const cleanPath = base.pathname.replace(/\/+$/, '');
    base.pathname = cleanPath.endsWith('/v1') ? `${cleanPath}/models` : `${cleanPath}/v1/models`;
    base.search = '';
    base.hash = '';
    base.searchParams.set('kind', 'all');
    return base.toString();
  } catch {
    return undefined;
  }
}

export function filterMagpieDiscoveredModelsForAgent<
  T extends { discoveredMetadata?: { mode?: string } },
>(agent: AgentKind, models: readonly T[]): T[] {
  if (agent === 'pi') return [...models];
  return models.filter(
    (model) => !model.discoveredMetadata?.mode || model.discoveredMetadata.mode === 'chat',
  );
}

export function isMagpieProviderView(provider: ProviderView): boolean {
  if (provider.source !== 'user') return false;
  if (provider.id === CANONICAL_MAGPIE_PROVIDER_ID) return true;
  const routes = Object.values(provider.routing);
  if (routes.some((route) => route?.catalogPresetId === CANONICAL_MAGPIE_PROVIDER_ID || route?.usagePresetId === CANONICAL_MAGPIE_PROVIDER_ID)) {
    return true;
  }
  const models = Object.values(provider.models).flatMap((list) => list ?? []);
  if (models.some((model) => model.discoveredSource?.kind === CANONICAL_MAGPIE_PROVIDER_ID)) {
    return true;
  }
  return isLegacyMagpieProviderId(provider.id) && routes.some((route) => isDefaultMagpieEndpoint(route?.upstream));
}

export function isMagpieProviderConfig(config: CustomProviderConfig): boolean {
  if (config.id === CANONICAL_MAGPIE_PROVIDER_ID) return true;
  const runtimes = Object.values(config.runtimes);
  if (runtimes.some((runtime) => runtime?.catalogPresetId === CANONICAL_MAGPIE_PROVIDER_ID)) {
    return true;
  }
  if (runtimes.some((runtime) => runtime?.models.some((model) => model.discoveredSource?.kind === CANONICAL_MAGPIE_PROVIDER_ID))) {
    return true;
  }
  return isLegacyMagpieProviderId(config.id) && runtimes.some((runtime) => isDefaultMagpieEndpoint(runtime?.baseUrl));
}

function providerNormalizedOrigins(provider: ProviderView): Set<string> {
  const origins = new Set<string>();
  for (const route of Object.values(provider.routing)) {
    const origin = normalizeMagpieOrigin(route?.upstream);
    if (origin) origins.add(origin);
  }
  return origins;
}

export function findExistingMagpieProvider(
  providers: readonly ProviderView[],
  targetBaseUrls?: readonly (string | undefined)[],
): ProviderView | undefined {
  const magpieProviders = providers.filter(isMagpieProviderView);
  if (magpieProviders.length === 0) return undefined;
  const targetOrigins = new Set(
    (targetBaseUrls ?? [])
      .map((url) => normalizeMagpieOrigin(url))
      .filter((origin): origin is string => origin !== null),
  );
  if (targetOrigins.size > 0) {
    const exactMatch = magpieProviders.find((provider) => {
      const origins = providerNormalizedOrigins(provider);
      for (const origin of targetOrigins) {
        if (origins.has(origin)) return true;
      }
      return false;
    });
    if (exactMatch) return exactMatch;
    if (![...targetOrigins].some((origin) => origin === 'http://127.0.0.1:3425')) {
      return undefined;
    }
  }
  return magpieProviders.find((provider) => provider.id === CANONICAL_MAGPIE_PROVIDER_ID) ?? magpieProviders[0];
}

export function resolveMagpieProviderTarget(
  providers: readonly ProviderView[],
  targetBaseUrls?: readonly (string | undefined)[],
  fallbackUniqueId?: (existingIds: ReadonlySet<string>) => string,
): { id: string; existing: ProviderView | undefined } {
  const existing = findExistingMagpieProvider(providers, targetBaseUrls);
  if (existing) return { id: existing.id, existing };
  const existingIds = new Set(providers.map((provider) => provider.id));
  if (!existingIds.has(CANONICAL_MAGPIE_PROVIDER_ID)) {
    return { id: CANONICAL_MAGPIE_PROVIDER_ID, existing: undefined };
  }
  if (fallbackUniqueId) {
    return { id: fallbackUniqueId(existingIds), existing: undefined };
  }
  for (let i = 2; ; i += 1) {
    const candidate = `${CANONICAL_MAGPIE_PROVIDER_ID}-${i}`;
    if (!existingIds.has(candidate)) return { id: candidate, existing: undefined };
  }
}
