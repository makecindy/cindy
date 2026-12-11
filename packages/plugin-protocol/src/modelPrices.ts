export const GHOST_MODEL_PRICES_SERVER = 'model-prices';
export const GHOST_MODEL_PRICES_TOOL = 'quote';
export const GHOST_MODEL_PRICES_SOURCE = 'model-registry';
export const GHOST_MODEL_PRICES_MAX_LOOKUPS = 64;
export const GHOST_MODEL_PRICES_UNAVAILABLE_ERROR = 'pricing_directory_unavailable';

export const GHOST_FEATURE_MODELS_PUBLIC_PRICES = 'models.publicPrices';

export interface GhostModelPriceQuote {
  providerId: string;
  modelId: string;
  agents: string[];
  currency: string;
  source: 'provider-reference' | 'user-override';
  approximate: boolean;
  inputPerMtok: number | null;
  outputPerMtok: number | null;
  cacheReadPerMtok: number | null;
  cacheCreatePerMtok: number | null;
  cacheCreate1hPerMtok: number | null;
  inputTokenPriceBands: Array<{
    minInputTokens: number;
    maxInputTokens: number | null;
    inputPerMtok: number | null;
    outputPerMtok: number | null;
    cacheReadPerMtok: number | null;
    cacheCreatePerMtok: number | null;
    cacheCreate1hPerMtok: number | null;
  }> | null;
  priority: {
    inputPerMtok: number | null;
    outputPerMtok: number | null;
    cacheReadPerMtok: number | null;
    cacheCreatePerMtok: number | null;
    cacheCreate1hPerMtok: number | null;
    inputTokenPriceBands: GhostModelPriceQuote['inputTokenPriceBands'];
  } | null;
}

export interface GhostModelPriceEntry {
  model: string;
  quotes: GhostModelPriceQuote[];
}

export interface GhostModelPricesSnapshot {
  ok: true;
  at: string;
  source: typeof GHOST_MODEL_PRICES_SOURCE;
  quotes: GhostModelPriceEntry[];
  capabilities?: { userOverrides?: true };
}

export function normalizeGhostModelPriceModels(models: unknown): string[] {
  const list = models === undefined || models === null ? [] : Array.isArray(models) ? models : [];
  const seen = new Set<string>();
  for (const raw of list.slice(0, GHOST_MODEL_PRICES_MAX_LOOKUPS)) {
    const name = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
    if (name.length > 0) seen.add(name);
  }
  return [...seen];
}

export function isGhostModelPricesSnapshot(value: unknown): value is GhostModelPricesSnapshot {
  if (!value || typeof value !== 'object') return false;
  const snapshot = value as Partial<GhostModelPricesSnapshot>;
  return (
    snapshot.ok === true &&
    typeof snapshot.at === 'string' &&
    snapshot.at.length > 0 &&
    snapshot.source === GHOST_MODEL_PRICES_SOURCE &&
    (snapshot.capabilities === undefined ||
      (snapshot.capabilities !== null &&
        typeof snapshot.capabilities === 'object' &&
        !Array.isArray(snapshot.capabilities) &&
        (snapshot.capabilities.userOverrides === undefined || snapshot.capabilities.userOverrides === true))) &&
    Array.isArray(snapshot.quotes) &&
    snapshot.quotes.every(
      (entry) =>
        entry &&
        typeof entry === 'object' &&
        typeof (entry as GhostModelPriceEntry).model === 'string' &&
        Array.isArray((entry as GhostModelPriceEntry).quotes),
    )
  );
}
