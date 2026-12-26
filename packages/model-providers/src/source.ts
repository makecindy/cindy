import { withClaudeProviderRuntime } from "./piProviderPresets.js";

import { BUNDLED_CATALOG, parseCatalog } from "./catalog.js";
import { isMiniMaxChinaPlanModel } from "./miniMaxPlanModelMetadata.js";
import {
  compareModelRegistryRevisions,
  decideModelRegistrySnapshot,
} from "./modelRegistry.js";
import type { AgentKind, Catalog, Provider, ProviderPreset } from "./types.js";

export const CATALOG_API_PATH =
  "/api/model-catalog/catalog?registrySchemaVersion=6&registryMedia=1&registryLocalRuntimes=1&registryRecommendedAgents=1&registryClaude56=1&registryModelIdentity=1";
export const CATALOG_CFG_PATH = "/cfg/providers.json";

export const DEFAULT_REMOTE_CATALOG_BUDGET_MS = 15_000;

const PI_RUNTIME_METADATA_CATALOG_VERSION = 3;

export interface CatalogRemoteEtag {
  url: string;
  etag: string;
}

export type ConditionalFetchTextResult =
  | { status: "ok"; text: string; etag?: string | null }
  | { status: "not-modified"; etag?: string | null };

export interface CatalogSourceConfig {
  url?: string;
  baseUrl?: string;
  fallbackBaseUrl?: string;
  localPath?: string;
  remoteBudgetMs?: number;
  now?: () => number;
  disableFetch?: boolean;
  conditionalEtag?: CatalogRemoteEtag | null;
}

export interface CatalogIO {
  fetchText?: (url: string, timeoutMs: number) => Promise<string>;
  fetchConditionalText?: (
    url: string,
    timeoutMs: number,
    options?: { ifNoneMatch?: string | null },
  ) => Promise<ConditionalFetchTextResult>;
  readFile?: (path: string) => Promise<string | null>;
  readCache?: (scope: string) => Promise<string | null>;
  writeCache?: (scope: string, text: string) => Promise<string | void>;
  log?: (
    level: "info" | "warn" | "error",
    msg: string,
    meta?: Record<string, unknown>,
  ) => void;
}

export type CatalogLoadSource = "local" | "remote" | "cache" | "bundled";
export type CatalogCapabilityEvidence = "current" | "fallback";
export type CatalogXdMediaKind = "image" | "video" | "embedding";

const ALL_XD_MEDIA_KINDS: readonly CatalogXdMediaKind[] = [
  "image",
  "video",
  "embedding",
];

export interface CatalogLoadResult {
  catalog: Catalog;
  authorityCatalog: Catalog | null;
  publishedPresets?: Catalog['presets'];
  source: CatalogLoadSource;
  capabilityEvidence: CatalogCapabilityEvidence;
  unverifiedXdMediaKinds: readonly CatalogXdMediaKind[];
  notModified?: true;
  remoteEtag?: CatalogRemoteEtag | null;
}

function unverifiedXdMediaKindsForPrimary(
  primary: Catalog,
): readonly CatalogXdMediaKind[] {
  const xd = primary.providers.find((provider) => provider.id === "xd");
  if (!xd) return ALL_XD_MEDIA_KINDS;
  return xd.embeddingModels === undefined ? ["embedding"] : [];
}

function trimTrailingSlashes(s: string): string {
  let end = s.length;
  while (end > 0 && s.charCodeAt(end - 1) === 0x2f) end -= 1;
  return s.slice(0, end);
}

export function resolveCatalogUrl(cfg: CatalogSourceConfig): string | null {
  if (cfg.url && cfg.url.trim()) {
    const explicit = cfg.url.trim();
    try {
      const url = new URL(explicit);
      if (url.pathname.endsWith("/api/model-catalog/catalog")) {
        url.searchParams.set("registrySchemaVersion", "6");
        url.searchParams.set("registryMedia", "1");
        url.searchParams.set("registryLocalRuntimes", "1");
        url.searchParams.set("registryRecommendedAgents", "1");
        url.searchParams.set("registryClaude56", "1");
        url.searchParams.set("registryModelIdentity", "1");
        return url.toString();
      }
    } catch {
    }
    return explicit;
  }
  if (cfg.baseUrl && cfg.baseUrl.trim()) {
    return trimTrailingSlashes(cfg.baseUrl.trim()) + CATALOG_API_PATH;
  }
  return null;
}

function isCatalogApiUrl(rawUrl: string): boolean {
  try {
    return new URL(rawUrl).pathname.endsWith("/api/model-catalog/catalog");
  } catch {
    return false;
  }
}

function stripCatalogQueryParam(rawUrl: string, param: string): string {
  const queryIndex = rawUrl.indexOf("?");
  if (queryIndex < 0) return rawUrl;
  const hashIndex = rawUrl.indexOf("#", queryIndex);
  const query =
    hashIndex >= 0
      ? rawUrl.slice(queryIndex + 1, hashIndex)
      : rawUrl.slice(queryIndex + 1);
  const suffix = hashIndex >= 0 ? rawUrl.slice(hashIndex) : "";
  const kept = query
    .split("&")
    .filter((entry) => entry.length > 0 && entry.split("=", 1)[0] !== param);
  const prefix = rawUrl.slice(0, queryIndex);
  return kept.length > 0
    ? `${prefix}?${kept.join("&")}${suffix}`
    : `${prefix}${suffix}`;
}

const CAPABILITY_PARAMS_NEWEST_FIRST = [
  "registryModelIdentity",
  "registryClaude56",
  "registryRecommendedAgents",
];

function priorCapabilityCacheUrls(sourceUrl: string): string[] {
  if (!isCatalogApiUrl(sourceUrl)) return [];
  const prior: string[] = [];
  let candidate = sourceUrl;
  for (const param of CAPABILITY_PARAMS_NEWEST_FIRST) {
    candidate = stripCatalogQueryParam(candidate, param);
    prior.push(candidate);
  }
  return [...new Set(prior)].filter((url) => url !== sourceUrl);
}

function replaceCatalogQueryParam(
  rawUrl: string,
  param: string,
  fromValue: string,
  toValue: string,
): string {
  const queryIndex = rawUrl.indexOf("?");
  if (queryIndex < 0) return rawUrl;
  const hashIndex = rawUrl.indexOf("#", queryIndex);
  const query =
    hashIndex >= 0
      ? rawUrl.slice(queryIndex + 1, hashIndex)
      : rawUrl.slice(queryIndex + 1);
  const suffix = hashIndex >= 0 ? rawUrl.slice(hashIndex) : "";
  const updated = query
    .split("&")
    .map((entry) =>
      entry === `${param}=${fromValue}` ? `${param}=${toValue}` : entry,
    );
  return `${rawUrl.slice(0, queryIndex)}?${updated.join("&")}${suffix}`;
}

function offlineFallbackCacheUrls(sourceUrl: string, remoteUrl: string): string[] {
  if (!isCatalogApiUrl(sourceUrl)) {
    return [...new Set([sourceUrl, remoteUrl])];
  }
  const currentCandidates = [
    sourceUrl,
    remoteUrl,
    replaceCatalogQueryParam(sourceUrl, "registrySchemaVersion", "6", "5"),
    replaceCatalogQueryParam(remoteUrl, "registrySchemaVersion", "6", "5"),
  ];
  const priorBase = [
    ...priorCapabilityCacheUrls(sourceUrl),
    ...priorCapabilityCacheUrls(remoteUrl),
  ];
  const priorCandidates = [
    ...priorBase,
    ...priorBase.map((candidate) =>
      replaceCatalogQueryParam(candidate, "registrySchemaVersion", "6", "5"),
    ),
  ];
  return [...new Set([...currentCandidates, ...priorCandidates])];
}

function isStrictlyNewerFallbackCatalog(
  current: Catalog,
  candidate: Catalog,
): boolean {
  if (!candidate.modelRegistry) return false;
  if (!current.modelRegistry) return true;
  const relation = compareModelRegistryRevisions(
    current.modelRegistry,
    candidate.modelRegistry,
  );
  return relation === "older" || relation === "invalid-incoming";
}

export function resolveFallbackCatalogUrl(
  cfg: CatalogSourceConfig,
): string | null {
  if (!cfg.fallbackBaseUrl?.trim()) return null;
  return trimTrailingSlashes(cfg.fallbackBaseUrl.trim()) + CATALOG_CFG_PATH;
}

function parseRemoteCatalog(
  input: string,
  allowLegacyModelMeta: boolean,
): Catalog {
  if (!allowLegacyModelMeta) return parseCatalog(input);
  const raw: unknown = JSON.parse(input);
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    return parseCatalog(raw);
  const migrated = Object.create(null) as Record<string, unknown>;
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (key !== "cindyModelMeta") migrated[key] = value;
  }
  return parseCatalog(migrated);
}

function catalogUrlForLog(value: string): string {
  try {
    const parsed = new URL(value);
    parsed.username = "";
    parsed.password = "";
    parsed.search = "";
    parsed.hash = "";
    return parsed.toString();
  } catch {
    return "[redacted invalid catalog URL]";
  }
}

function remoteErrorForLog(
  error: unknown,
  remoteUrl: string,
  logUrl: string,
): string {
  return String(error).split(remoteUrl).join(logUrl);
}

function numericCatalogVersion(version: string): number | null {
  return /^\d+$/.test(version) ? Number(version) : null;
}

function allowsLegacyPiRuntimeBackfill(primary: Catalog): boolean {
  const version = numericCatalogVersion(primary.version);
  return version !== null && version < PI_RUNTIME_METADATA_CATALOG_VERSION;
}

function allowsBundledAccessInheritance(
  primaryAccess: Provider["access"],
  bundledAccess: Provider["access"],
): boolean {
  if (primaryAccess === undefined) return true;
  if (bundledAccess === undefined || primaryAccess.kind !== bundledAccess.kind)
    return false;
  return (
    primaryAccess.kind !== "subscription" ||
    (bundledAccess.kind === "subscription" &&
      primaryAccess.product === bundledAccess.product)
  );
}

function legacyAccessFor(
  primary: Provider,
  bundled: Provider,
): Provider["access"] {
  if (primary.auth.method !== bundled.auth.method) return undefined;
  if (!allowsBundledAccessInheritance(primary.access, bundled.access))
    return undefined;
  const sharedAgents = primary.agents.filter((agent) =>
    bundled.agents.includes(agent),
  );
  if (sharedAgents.length === 0) return undefined;
  const sameRoutes = sharedAgents.every((agent) => {
    const current = primary.routing[agent];
    const baseline = bundled.routing[agent];
    return (
      current !== undefined &&
      baseline !== undefined &&
      current.upstream === baseline.upstream &&
      current.authStrategy === baseline.authStrategy
    );
  });
  return sameRoutes ? bundled.access : undefined;
}

function bundledResponsesCustomToolCapabilityFor(
  primary: Provider,
  bundled: Provider,
): boolean | undefined {
  const current = primary.routing.codex;
  const baseline = bundled.routing.codex;
  if (
    current === undefined ||
    baseline === undefined ||
    current.supportsResponsesCustomTools !== undefined ||
    baseline.supportsResponsesCustomTools === undefined ||
    primary.auth.method !== bundled.auth.method ||
    current.upstream !== baseline.upstream ||
    current.authStrategy !== baseline.authStrategy
  ) {
    return undefined;
  }
  return baseline.supportsResponsesCustomTools;
}

function allowsBundledImageInheritance(
  primaryAccess: Provider["access"],
  bundledAccess: Provider["access"],
): boolean {
  if (primaryAccess === undefined) return true;
  if (bundledAccess === undefined || primaryAccess.kind !== bundledAccess.kind)
    return false;
  return (
    primaryAccess.kind !== "subscription" ||
    (bundledAccess.kind === "subscription" &&
      primaryAccess.product === bundledAccess.product)
  );
}

function backfillPresetMetadata(
  primary: ProviderPreset,
  bundled: ProviderPreset,
  allowLegacyPiBackfill: boolean,
): ProviderPreset {
  let changed =
    primary.nameZhTW === undefined && bundled.nameZhTW !== undefined;
  const runtimes: ProviderPreset["runtimes"] = { ...primary.runtimes };
  for (const [agent, runtime] of Object.entries(primary.runtimes) as [
    AgentKind,
    NonNullable<ProviderPreset["runtimes"][AgentKind]>,
  ][]) {
    const bundledRuntime = bundled.runtimes[agent];
    if (!bundledRuntime) {
      runtimes[agent] = runtime;
      continue;
    }
    const bundledModels = new Map(
      bundledRuntime.models.map((model) => [model.id, model]),
    );
    let runtimeChanged = false;
    const models = runtime.models.map((model) => {
      const bundledModel = bundledModels.get(model.id);
      const bundledContextWindow = bundledModel?.contextWindow;
      if (
        model.contextWindow !== undefined ||
        bundledContextWindow === undefined
      )
        return model;
      const hasPublishedImageMetadata =
        model.supportsImageInput !== undefined ||
        model.modalities !== undefined ||
        model.discoveredMetadata?.supportsImageInput !== undefined ||
        model.discoveredMetadata?.modalities !== undefined;
      runtimeChanged = true;
      changed = true;
      return {
        ...model,
        contextWindow: bundledContextWindow,
        ...(primary.id === "minimax-cn" &&
        !hasPublishedImageMetadata &&
        bundledModel?.supportsImageInput !== undefined &&
        isMiniMaxChinaPlanModel(model.id)
          ? { supportsImageInput: bundledModel.supportsImageInput }
          : {}),
      };
    });
    runtimes[agent] = runtimeChanged ? { ...runtime, models } : runtime;
  }
  if (
    allowLegacyPiBackfill &&
    primary.runtimes.pi === undefined &&
    bundled.runtimes.pi !== undefined
  ) {
    runtimes.pi = bundled.runtimes.pi;
    changed = true;
  }
  return changed
    ? {
        ...primary,
        ...(primary.nameZhTW === undefined && bundled.nameZhTW !== undefined
          ? { nameZhTW: bundled.nameZhTW }
          : {}),
        runtimes,
      }
    : primary;
}

export function mergeWithBundled(primary: Catalog): Catalog {
  const bundledById = new Map(BUNDLED_CATALOG.providers.map((p) => [p.id, p]));
  const allowLegacyPiBackfill = allowsLegacyPiRuntimeBackfill(primary);
  const withBundledMetadata = primary.providers.map((p) => {
    const bundled = bundledById.get(p.id);
    const bundledAccess = bundled ? legacyAccessFor(p, bundled) : undefined;
    const bundledResponsesCustomToolCapability = bundled
      ? bundledResponsesCustomToolCapabilityFor(p, bundled)
      : undefined;
    if (!bundled) return p;
    const inheritPiRuntime =
      allowLegacyPiBackfill &&
      p.id === "xai" &&
      bundledAccess !== undefined &&
      !p.agents.includes("pi") &&
      p.routing.pi === undefined &&
      p.models.pi === undefined &&
      bundled.agents.includes("pi") &&
      bundled.routing.pi !== undefined &&
      bundled.models.pi !== undefined;
    const inheritImage =
      p.id === "xai" &&
      p.imageModels === undefined &&
      bundled.imageModels !== undefined &&
      bundledAccess !== undefined &&
      allowsBundledImageInheritance(p.access, bundledAccess);
    const inheritVideo =
      p.id === "xai" &&
      p.videoModels === undefined &&
      bundled.videoModels !== undefined &&
      bundledAccess !== undefined &&
      allowsBundledImageInheritance(p.access, bundledAccess);
    const inheritEmbedding =
      p.id === "xd" &&
      p.embeddingModels === undefined &&
      bundled.embeddingModels !== undefined &&
      bundledAccess !== undefined &&
      allowsBundledImageInheritance(p.access, bundledAccess);
    const inheritResponsesCustomToolCapability =
      bundledResponsesCustomToolCapability !== undefined;
    if (
      !(p.access === undefined && bundledAccess !== undefined) &&
      !inheritPiRuntime &&
      !inheritImage &&
      !inheritVideo &&
      !inheritEmbedding &&
      !inheritResponsesCustomToolCapability
    ) {
      return p;
    }
    return {
      ...p,
      ...(p.access === undefined && bundledAccess !== undefined
        ? { access: bundledAccess }
        : {}),
      ...(inheritPiRuntime
        ? {
            agents: [...p.agents, "pi" as const],
            models: { ...p.models, pi: bundled.models.pi },
          }
        : {}),
      ...(inheritPiRuntime || inheritResponsesCustomToolCapability
        ? {
            routing: {
              ...p.routing,
              ...(inheritPiRuntime ? { pi: bundled.routing.pi } : {}),
              ...(inheritResponsesCustomToolCapability
                ? {
                    codex: {
                      ...p.routing.codex!,
                      supportsResponsesCustomTools:
                        bundledResponsesCustomToolCapability,
                    },
                  }
                : {}),
            },
          }
        : {}),
      ...(inheritImage
        ? {
            imageModels: bundled.imageModels,
            ...(p.imageDefaults === undefined &&
            bundled.imageDefaults !== undefined
              ? { imageDefaults: bundled.imageDefaults }
              : {}),
          }
        : {}),
      ...(inheritVideo
        ? {
            videoModels: bundled.videoModels,
            ...(p.videoDefaults === undefined &&
            bundled.videoDefaults !== undefined
              ? { videoDefaults: bundled.videoDefaults }
              : {}),
          }
        : {}),
      ...(inheritEmbedding
        ? {
            embeddingModels: bundled.embeddingModels,
            ...(p.embeddingDefaults === undefined &&
            bundled.embeddingDefaults !== undefined
              ? { embeddingDefaults: bundled.embeddingDefaults }
              : {}),
          }
        : {}),
    };
  });
  const primaryById = new Map(withBundledMetadata.map((p) => [p.id, p]));
  const merged: Provider[] = BUNDLED_CATALOG.providers.map(
    (bundled) => primaryById.get(bundled.id) ?? bundled,
  );
  for (const p of withBundledMetadata) {
    if (!bundledById.has(p.id)) merged.push(p);
  }
  const primaryPresets = primary.presets ?? [];
  const bundledPresets = BUNDLED_CATALOG.presets ?? [];
  const primaryPresetsById = new Map(
    primaryPresets.map((preset) => [preset.id, preset]),
  );
  const bundledPresetIds = new Set(bundledPresets.map((preset) => preset.id));
  const presets = bundledPresets.map((bundled) => {
    const remote = primaryPresetsById.get(bundled.id);
    return remote
      ? withClaudeProviderRuntime(
          backfillPresetMetadata(remote, bundled, allowLegacyPiBackfill),
        )
      : bundled;
  });
  for (const preset of primaryPresets) {
    if (!bundledPresetIds.has(preset.id)) presets.push(preset);
  }
  const selectedRegistry = selectNewerModelRegistry(primary, BUNDLED_CATALOG);
  return {
    version: primary.version,
    providers: merged,
    ...(presets && presets.length > 0 ? { presets } : {}),
    ...(selectedRegistry.modelRegistry
      ? { modelRegistry: selectedRegistry.modelRegistry }
      : {}),
  };
}

function log(
  io: CatalogIO,
  level: "info" | "warn" | "error",
  msg: string,
  meta?: Record<string, unknown>,
): void {
  io.log?.(level, `[model-providers] ${msg}`, meta);
}

function registryUpdatedAt(catalog: Catalog): number | null {
  const value = catalog.modelRegistry?.updatedAt;
  if (!value) return null;
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? timestamp : null;
}

function selectNewerModelRegistry(
  primary: Catalog,
  fallback: Catalog,
): { modelRegistry: Catalog["modelRegistry"]; fromFallback: boolean } {
  if (primary.modelRegistry && fallback.modelRegistry) {
    const relation = compareModelRegistryRevisions(
      primary.modelRegistry,
      fallback.modelRegistry,
    );
    if (
      relation === "older" ||
      relation === "conflict" ||
      relation === "invalid-incoming"
    ) {
      return { modelRegistry: fallback.modelRegistry, fromFallback: true };
    }
    return { modelRegistry: primary.modelRegistry, fromFallback: false };
  }
  if (primary.modelRegistry) {
    return { modelRegistry: primary.modelRegistry, fromFallback: false };
  }
  return {
    modelRegistry: fallback.modelRegistry,
    fromFallback: fallback.modelRegistry !== undefined,
  };
}

function preserveNewerCachedCatalog(
  remote: Catalog,
  cached: Catalog,
): { catalog: Catalog; tieConflict: boolean } {
  const decision = decideModelRegistrySnapshot(
    remote.modelRegistry,
    cached.modelRegistry,
  );
  if (decision === "preserve-current-conflict") {
    return { catalog: cached, tieConflict: true };
  }
  if (decision === "preserve-current") {
    return { catalog: cached, tieConflict: false };
  }
  return { catalog: remote, tieConflict: false };
}

export async function loadCatalogWithSource(
  cfg: CatalogSourceConfig,
  io: CatalogIO,
): Promise<CatalogLoadResult> {
  if (cfg.localPath && io.readFile) {
    try {
      const text = await io.readFile(cfg.localPath);
      if (text != null) {
        const parsed = parseCatalog(text);
        log(io, "info", "loaded catalog from local path", {
          path: cfg.localPath,
        });
        return {
          catalog: mergeWithBundled(parsed),
          authorityCatalog: parsed,
          source: "local",
          capabilityEvidence: "current",
          unverifiedXdMediaKinds: unverifiedXdMediaKindsForPrimary(parsed),
        };
      }
    } catch (err) {
      log(io, "warn", "local catalog read/parse failed, falling back", {
        err: String(err),
      });
    }
  }

  const url = resolveCatalogUrl(cfg);
  const fallbackUrl = resolveFallbackCatalogUrl(cfg);
  const fetchRemote = async (
    targetUrl: string,
    timeoutMs: number,
    ifNoneMatch?: string | null,
  ): Promise<ConditionalFetchTextResult> => {
    if (io.fetchConditionalText) {
      return io.fetchConditionalText(
        targetUrl,
        timeoutMs,
        ifNoneMatch ? { ifNoneMatch } : undefined,
      );
    }
    const text = await io.fetchText!(targetUrl, timeoutMs);
    return { status: "ok", text };
  };
  if (!cfg.disableFetch && (io.fetchConditionalText || io.fetchText)) {
    const remoteSources = cfg.url?.trim()
      ? url
        ? [{ url, allowLegacyModelMeta: false }]
        : []
      : [
          ...(url ? [{ url, allowLegacyModelMeta: false }] : []),
          ...(fallbackUrl
            ? [{ url: fallbackUrl, allowLegacyModelMeta: true }]
            : []),
        ];
    const now = cfg.now ?? Date.now;
    const configuredBudget =
      cfg.remoteBudgetMs ?? DEFAULT_REMOTE_CATALOG_BUDGET_MS;
    const budgetMs = Number.isFinite(configuredBudget)
      ? Math.max(0, configuredBudget)
      : 0;
    const deadline = now() + budgetMs;
    for (const source of remoteSources) {
      let remoteUrl = source.url;
      const { allowLegacyModelMeta } = source;
      const logUrl = catalogUrlForLog(remoteUrl);
      const remainingMs = Math.max(0, deadline - now());
      if (remainingMs > 0) {
        try {
          const conditionalTag =
            !allowLegacyModelMeta &&
            cfg.conditionalEtag?.url === remoteUrl &&
            cfg.conditionalEtag.etag.trim()
              ? cfg.conditionalEtag.etag.trim()
              : null;
          let response = await fetchRemote(
            remoteUrl,
            remainingMs,
            conditionalTag,
          );
          if (response.status === "not-modified") {
            if (!conditionalTag) {
              throw new Error("unexpected 304 without conditional ETag");
            }
            const nextEtag =
              typeof response.etag === "string" && response.etag.trim()
                ? response.etag.trim()
                : conditionalTag;
            log(io, "info", "remote catalog not modified", { url: logUrl });
            return {
              catalog: BUNDLED_CATALOG,
              authorityCatalog: null,
              source: "remote",
              capabilityEvidence: "current",
              unverifiedXdMediaKinds: [],
              notModified: true,
              remoteEtag: { url: remoteUrl, etag: nextEtag },
            };
          }
          let text = response.text;
          let responseEtag =
            typeof response.etag === "string" && response.etag.trim()
              ? response.etag.trim()
              : null;
          let parsed = parseRemoteCatalog(text, allowLegacyModelMeta);
          if (new URL(remoteUrl).searchParams.get('registrySchemaVersion') === '6' &&
              (parsed.modelRegistry?.schemaVersion ?? 0) < 6) {
            const legacyUrl = new URL(remoteUrl);
            legacyUrl.searchParams.set('registrySchemaVersion', '5');
            remoteUrl = legacyUrl.toString();
            const retryBudget = Math.max(0, deadline - now());
            if (!retryBudget) throw new Error('catalog negotiation budget exhausted');
            response = await fetchRemote(remoteUrl, retryBudget);
            if (response.status === "not-modified") {
              throw new Error("unexpected 304 during schema negotiation");
            }
            text = response.text;
            responseEtag =
              typeof response.etag === "string" && response.etag.trim()
                ? response.etag.trim()
                : null;
            parsed = parseRemoteCatalog(text, allowLegacyModelMeta);
          }
          let capabilityEvidence: CatalogCapabilityEvidence =
            allowLegacyModelMeta ? "fallback" : "current";
          let cacheText = allowLegacyModelMeta ? JSON.stringify(parsed) : text;
          const remoteRegistryUpdatedAt = registryUpdatedAt(parsed);
          let preservedFromPriorCapability = false;
          if (io.readCache) {
            const currentCacheUrls = new Set([remoteUrl, source.url]);
            for (const cacheUrl of currentCacheUrls) {
              try {
                const cachedText = await io.readCache(cacheUrl);
                if (cachedText !== null) {
                  const cached = parseRemoteCatalog(
                    cachedText,
                    allowLegacyModelMeta,
                  );
                  const selected = preserveNewerCachedCatalog(parsed, cached);
                  if (selected.catalog !== parsed) {
                    parsed = selected.catalog;
                    if (parsed.modelRegistry?.schemaVersion === 6) remoteUrl = source.url;
                    cacheText = JSON.stringify(selected.catalog);
                    capabilityEvidence = "fallback";
                    log(
                      io,
                      "warn",
                      selected.tieConflict
                        ? "remote registry republished the same updatedAt with different content; keeping LKG"
                        : "remote catalog registry is older than LKG; preserving complete newer snapshot",
                      {
                        url: logUrl,
                        remoteUpdatedAt: remoteRegistryUpdatedAt,
                        cachedUpdatedAt: registryUpdatedAt(cached),
                      },
                    );
                  }
                }
              } catch (err) {
                const cacheLogUrl = catalogUrlForLog(cacheUrl);
                log(
                  io,
                  "warn",
                  "cached catalog could not be compared with remote snapshot",
                  {
                    url: cacheLogUrl,
                    err: remoteErrorForLog(err, cacheUrl, cacheLogUrl),
                  },
                );
              }
            }
            for (const cacheUrl of offlineFallbackCacheUrls(source.url, remoteUrl)) {
              if (currentCacheUrls.has(cacheUrl)) continue;
              try {
                const cachedText = await io.readCache(cacheUrl);
                if (cachedText !== null) {
                  const cached = parseRemoteCatalog(
                    cachedText,
                    allowLegacyModelMeta,
                  );
                  if (isStrictlyNewerFallbackCatalog(parsed, cached)) {
                    parsed = cached;
                    cacheText = JSON.stringify(cached);
                    capabilityEvidence = "fallback";
                    preservedFromPriorCapability = true;
                    log(
                      io,
                      "warn",
                      "remote catalog registry is older than prior-capability LKG; preserving complete newer snapshot",
                      {
                        url: logUrl,
                        remoteUpdatedAt: remoteRegistryUpdatedAt,
                        cachedUpdatedAt: registryUpdatedAt(cached),
                      },
                    );
                  }
                }
              } catch (err) {
                const cacheLogUrl = catalogUrlForLog(cacheUrl);
                log(
                  io,
                  "warn",
                  "prior-capability cached catalog could not be compared with remote snapshot",
                  {
                    url: cacheLogUrl,
                    err: remoteErrorForLog(err, cacheUrl, cacheLogUrl),
                  },
                );
              }
            }
          }
          if (io.writeCache && !preservedFromPriorCapability) {
            try {
              const committedText = await io.writeCache(remoteUrl, cacheText);
              if (typeof committedText === "string") {
                const committed = parseRemoteCatalog(
                  committedText,
                  allowLegacyModelMeta,
                );
                const selected = preserveNewerCachedCatalog(
                  parsed,
                  committed,
                ).catalog;
                if (selected !== parsed) {
                  parsed = selected;
                  capabilityEvidence = "fallback";
                  log(
                    io,
                    "warn",
                    "serialized LKG commit preserved a newer catalog snapshot",
                    {
                      url: logUrl,
                      remoteUpdatedAt: remoteRegistryUpdatedAt,
                      committedUpdatedAt: registryUpdatedAt(committed),
                    },
                  );
                }
              }
            } catch (err) {
              log(
                io,
                "warn",
                "valid remote catalog loaded but LKG write failed",
                {
                  url: logUrl,
                  err: remoteErrorForLog(err, remoteUrl, logUrl),
                },
              );
            }
          }
          log(io, "info", "loaded catalog from remote", { url: logUrl });
          return {
            catalog: mergeWithBundled(parsed),
            authorityCatalog: allowLegacyModelMeta ? null : parsed,
            ...(allowLegacyModelMeta ? { publishedPresets: parsed.presets } : {}),
            source: "remote",
            capabilityEvidence,
            unverifiedXdMediaKinds:
              capabilityEvidence === "current"
                ? unverifiedXdMediaKindsForPrimary(parsed)
                : ALL_XD_MEDIA_KINDS,
            remoteEtag:
              responseEtag && capabilityEvidence === "current" && !allowLegacyModelMeta
                ? { url: remoteUrl, etag: responseEtag }
                : null,
          };
        } catch (err) {
          log(io, "warn", "remote catalog read/parse failed, trying fallback", {
            url: logUrl,
            err: remoteErrorForLog(err, remoteUrl, logUrl),
          });
        }
      } else {
        log(
          io,
          "warn",
          "remote catalog fallback budget exhausted, trying cache",
          {
            url: logUrl,
          },
        );
      }
      if (io.readCache) {
        let best: Catalog | null = null;
        for (const cacheUrl of offlineFallbackCacheUrls(source.url, remoteUrl)) {
          try {
            const cached = await io.readCache(cacheUrl);
            if (cached !== null) {
              const parsed = parseRemoteCatalog(cached, allowLegacyModelMeta);
              if (
                best === null ||
                isStrictlyNewerFallbackCatalog(best, parsed)
              ) {
                best = parsed;
              }
            }
          } catch (err) {
            const cacheLogUrl = catalogUrlForLog(cacheUrl);
            log(io, "warn", "cached catalog read/parse failed, trying fallback", {
              url: cacheLogUrl,
              err: remoteErrorForLog(err, cacheUrl, cacheLogUrl),
            });
          }
        }
        if (best !== null) {
          log(io, "info", "loaded last-known-good catalog snapshot", {
            url: logUrl,
          });
          return {
            catalog: mergeWithBundled(best),
            authorityCatalog: allowLegacyModelMeta ? null : best,
            ...(allowLegacyModelMeta ? { publishedPresets: best.presets } : {}),
            source: "cache",
            capabilityEvidence: "fallback",
            unverifiedXdMediaKinds: ALL_XD_MEDIA_KINDS,
          };
        }
      }
    }
  }

  log(io, "info", "using bundled catalog");
  return {
    catalog: BUNDLED_CATALOG,
    authorityCatalog: null,
    source: "bundled",
    capabilityEvidence: "fallback",
    unverifiedXdMediaKinds: ALL_XD_MEDIA_KINDS,
  };
}

export async function loadCatalog(
  cfg: CatalogSourceConfig,
  io: CatalogIO,
  onResolved?: (result: CatalogLoadResult) => void,
): Promise<Catalog> {
  const result = await loadCatalogWithSource(cfg, io);
  try {
    onResolved?.(result);
  } catch {
  }
  return result.catalog;
}
