/**
 * `model-prices` Host-service contract: the request/reply shape that the desktop
 * and Node Hosts share with plugin sandbox logic pages. The public registry
 * reference price layer is the only source that may enter this channel —
 * BYOK connection prices and `user-override` tariffs are user configuration
 * data and must never be projected here.
 *
 * Zero runtime dependencies: this file is the shared source of truth for both
 * host implementations and consuming plugins, so it may not import from
 * `apps/desktop`, `apps/host`, or `@cindy/model-providers`.
 */

/** Host-service name used through `host.call('model-prices', 'quote', ...)`. */
export const GHOST_MODEL_PRICES_SERVER = 'model-prices';
/** Only tool on the `model-prices` service. */
export const GHOST_MODEL_PRICES_TOOL = 'quote';
/** `source` value on every successful snapshot. */
export const GHOST_MODEL_PRICES_SOURCE = 'model-registry';
/** Upper bound of `models` lookups per call; extra names are dropped. */
export const GHOST_MODEL_PRICES_MAX_LOOKUPS = 64;
/**
 * `error` value returned when the answering host has no active public pricing
 * catalog wired (`ok: false`). Callers must not treat this as “model not found”:
 * an empty-success reply would make a listed model indistinguishable from an
 * unlisted one.
 */
export const GHOST_MODEL_PRICES_UNAVAILABLE_ERROR = 'pricing_directory_unavailable';

/** `cindy.host.capabilities().features` key advertising the `model-prices` service. */
export const GHOST_FEATURE_MODELS_PUBLIC_PRICES = 'models.publicPrices';

/**
 * One public reference price for one provider+model pair. Numbers absent from
 * the registry are projected as explicit `null` so “unpriced” is never confused
 * with `0`.
 */
export interface GhostModelPriceQuote {
  providerId: string;
  modelId: string;
  /**
   * Engines this tariff is confirmed for: `claude-code` / `codex` come from
   * `route.agents`; `pi` marks the engine-agnostic resolution (Pi routes by
   * provider/model, the catalog does not gate it per engine tier). Identical
   * tariffs across engines are merged into one quote listing every engine.
   */
  agents: string[];
  currency: string;
  source: 'provider-reference';
  approximate: boolean;
  inputPerMtok: number | null;
  outputPerMtok: number | null;
  cacheReadPerMtok: number | null;
  cacheCreatePerMtok: number | null;
  cacheCreate1hPerMtok: number | null;
  /**
   * Context-length bands declared by the route. `minInputTokens` is inclusive and
   * `maxInputTokens` exclusive; omitted prices inherit the baseline fields above.
   * A caller pricing a long-context run must apply these instead of the baseline.
   */
  inputTokenPriceBands: Array<{
    minInputTokens: number;
    maxInputTokens: number | null;
    inputPerMtok: number | null;
    outputPerMtok: number | null;
    cacheReadPerMtok: number | null;
    cacheCreatePerMtok: number | null;
    cacheCreate1hPerMtok: number | null;
  }> | null;
  /** Declared fast/priority tariff; missing fields make that variant unpriceable. */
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
  /** Queried name (already lowercased). */
  model: string;
  /** Matching public reference prices sorted by providerId; empty = not listed. */
  quotes: GhostModelPriceQuote[];
}

export interface GhostModelPricesSnapshot {
  ok: true;
  /** ISO timestamp the snapshot was resolved at. */
  at: string;
  source: typeof GHOST_MODEL_PRICES_SOURCE;
  quotes: GhostModelPriceEntry[];
}

/**
 * Normalize the `models` request field: stringify, trim, lowercase, drop empty
 * entries, deduplicate, and cap at `GHOST_MODEL_PRICES_MAX_LOOKUPS`.
 */
export function normalizeGhostModelPriceModels(models: unknown): string[] {
  const list = models === undefined || models === null ? [] : Array.isArray(models) ? models : [];
  const seen = new Set<string>();
  for (const raw of list.slice(0, GHOST_MODEL_PRICES_MAX_LOOKUPS)) {
    const name = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
    if (name.length > 0) seen.add(name);
  }
  return [...seen];
}

/** Runtime shape check for a decoded snapshot (shared by hosts and plugins). */
export function isGhostModelPricesSnapshot(value: unknown): value is GhostModelPricesSnapshot {
  if (!value || typeof value !== 'object') return false;
  const snapshot = value as Partial<GhostModelPricesSnapshot>;
  return (
    snapshot.ok === true &&
    typeof snapshot.at === 'string' &&
    snapshot.at.length > 0 &&
    snapshot.source === GHOST_MODEL_PRICES_SOURCE &&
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
