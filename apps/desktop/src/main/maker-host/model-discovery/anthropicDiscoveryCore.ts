import fsp from 'node:fs/promises';
import path from 'node:path';

import { pickModelMetadata, type CatalogModel, type Effort } from '@cindy/model-providers';
import { isNetworkishErrorMessage, type NativeSubscriptionAccount } from '@cindy/maker-core';
import { AccountServiceUnreachableError } from '../../subscription-accounts/accountServiceError.js';
import { createLogger, type Logger } from '../../logger.js';
import {
  getCindyAnthropicModelName,
  getCindyModelContextWindow,
  getCindyModelEffortBaseline,
} from '../active-catalog.js';

const defaultLog = createLogger('model-discovery:anthropic');

const VALID_EFFORTS: ReadonlySet<string> = new Set([
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
]);

export function normalizeModelId(raw: string): string {
  return raw.replace(/\[[^\]]*\]$/, '').replace(/-20\d{6}$/, '');
}

const unresolvedAliasLogged = new Set<string>();

function resolveSdkModelId(
  value: string,
  description: unknown,
  log: Pick<Logger, 'info'>,
): string | null {
  const normalized = normalizeModelId(value);
  if (normalized.startsWith('claude')) return normalized;
  const alias = normalized.toLowerCase();
  const match =
    typeof description === 'string'
      ? /^(?:Claude\s+)?([A-Za-z]+)\s+(\d+)(?:\.(\d+))?(?![\w.])/.exec(description.trim())
      : null;
  const family = match?.[1]?.toLowerCase();
  const id =
    match && family && (alias === 'default' || alias === family)
      ? `claude-${family}-${match[2]}${match[3] !== undefined ? `-${match[3]}` : ''}`
      : null;
  const known = id !== null && getCindyAnthropicModelName(id) !== null;
  if (known) return id;
  const logKey = `${value}\u0000${String(description)}`;
  if (!unresolvedAliasLogged.has(logKey)) {
    unresolvedAliasLogged.add(logKey);
    log.info(
      id
        ? 'anthropic SDK model alias resolved to a model not yet in the catalog'
        : 'anthropic SDK model alias has no parsable version; skipped',
      { value, candidate: id },
    );
  }
  return id;
}

function parseClaudeModelId(id: string): { family: string; version: string } | null {
  const match = /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?$/.exec(id);
  if (!match) return null;
  return {
    family: match[1]!,
    version: match[3] !== undefined ? `${match[2]}.${match[3]}` : match[2]!,
  };
}

export function displayNameMatchesModelId(name: string, id: string): boolean {
  const parsed = parseClaudeModelId(id);
  if (!parsed) return false;
  const escaped = parsed.version.replace('.', '\\.');
  return new RegExp(`(^|[^\\d.])${escaped}($|[^\\d.])`).test(name);
}

export function labelFromClaudeModelId(id: string): string | null {
  const parsed = parseClaudeModelId(id);
  if (!parsed) return null;
  return `${parsed.family[0]!.toUpperCase()}${parsed.family.slice(1)} ${parsed.version}`;
}

function isLegacyHaiku(id: string): boolean {
  const match = /haiku-(\d+)/.exec(id);
  return /haiku/.test(id) && !(match && Number(match[1]) >= 5);
}

export function contextWindowFor(
  id: string,
  explicit?: number,
): { contextWindow: number; contextWindowVerified?: true } {
  if (typeof explicit === 'number' && explicit > 0) {
    return { contextWindow: explicit, contextWindowVerified: true };
  }
  const catalogWindow = getCindyModelContextWindow(id);
  if (catalogWindow !== null) {
    return { contextWindow: catalogWindow, contextWindowVerified: true };
  }
  return { contextWindow: isLegacyHaiku(id) ? 200_000 : 1_000_000 };
}

function pickDefaultEffort(efforts: Effort[]): Effort | null {
  if (efforts.length === 0) return null;
  return efforts.includes('high') ? 'high' : efforts[efforts.length - 1];
}

function toEfforts(raw: unknown): Effort[] | null {
  if (!Array.isArray(raw)) return null;
  return raw.filter((e): e is Effort => typeof e === 'string' && VALID_EFFORTS.has(e));
}

export function isDegenerateModelListShrink(prevCount: number, nextCount: number): boolean {
  if (prevCount === 0 || nextCount >= prevCount) return false;
  if (prevCount - nextCount <= 1) return false;
  return nextCount < Math.max(2, Math.ceil(prevCount / 2));
}

export interface SdkMappedModel {
  model: CatalogModel;
  hasEffortInfo: boolean;
  hasFastModeInfo: boolean;
}

export function mergePartialSdkCapabilities(
  previous: readonly CatalogModel[],
  patches: ReadonlyMap<string, SdkMappedModel>,
): CatalogModel[] {
  return previous.map((current) => {
    const patch = patches.get(current.id);
    if (!patch) return current;
    let next = current;
    if (patch.hasEffortInfo) {
      next = {
        ...next,
        discoveredMetadata: {
          ...next.discoveredMetadata,
          ...pickModelMetadata({
            efforts: patch.model.discoveredMetadata?.efforts,
            defaultEffort: patch.model.discoveredMetadata?.defaultEffort,
          }),
        },
        efforts: patch.model.efforts,
        defaultEffort: patch.model.defaultEffort,
      };
    }
    if (patch.hasFastModeInfo) {
      next = {
        ...next,
        discoveredMetadata: {
          ...next.discoveredMetadata,
          ...pickModelMetadata({
            supportsFastMode: patch.model.discoveredMetadata?.supportsFastMode,
          }),
        },
        supportsFastMode: patch.model.supportsFastMode,
      };
    }
    return next;
  });
}

export function fallbackEffortBaseline(id: string): { efforts: Effort[]; defaultEffort: Effort | null } {
  const catalogBaseline = getCindyModelEffortBaseline(id);
  if (catalogBaseline) return catalogBaseline;
  const efforts: Effort[] = isLegacyHaiku(id) ? [] : ['low', 'medium', 'high', 'xhigh', 'max'];
  return { efforts, defaultEffort: pickDefaultEffort(efforts) };
}

export function mapAnthropicSdkModels(raw: unknown, log: Pick<Logger, 'info'> = defaultLog): SdkMappedModel[] {
  if (!Array.isArray(raw)) return [];
  const out: SdkMappedModel[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const e = entry as {
      value?: unknown;
      resolvedModel?: unknown;
      displayName?: unknown;
      description?: unknown;
      supportsEffort?: unknown;
      supportedEffortLevels?: unknown;
      supportsFastMode?: unknown;
    };
    if (typeof e.value !== 'string' || e.value.length === 0) continue;
    const resolved = typeof e.resolvedModel === 'string' ? normalizeModelId(e.resolvedModel) : null;
    const id = resolved?.startsWith('claude-')
      ? resolved
      : resolveSdkModelId(e.value, e.description, log);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const reportedName =
      typeof e.displayName === 'string' && displayNameMatchesModelId(e.displayName, id)
        ? e.displayName
        : undefined;
    const hasEffortInfo = e.supportsEffort !== undefined || e.supportedEffortLevels !== undefined;
    const hasFastModeInfo = e.supportsFastMode !== undefined;
    const fallback = fallbackEffortBaseline(id);
    let efforts: Effort[];
    let defaultEffort: Effort | null;
    if (!hasEffortInfo) {
      efforts = fallback.efforts;
      defaultEffort = fallback.defaultEffort;
    } else if (e.supportsEffort === false) {
      efforts = [];
      defaultEffort = null;
    } else {
      const levels = toEfforts(e.supportedEffortLevels);
      efforts =
        levels && levels.length > 0 ? levels : e.supportsEffort === true ? fallback.efforts : [];
      defaultEffort =
        levels && levels.length > 0
          ? pickDefaultEffort(efforts)
          : e.supportsEffort === true
            ? fallback.defaultEffort
            : null;
    }
    out.push({
      hasEffortInfo,
      hasFastModeInfo,
      model: {
        id,
        discoveredMetadata: pickModelMetadata({
          name: reportedName,
          description: e.description,
          efforts:
            e.supportsEffort === false ? [] : (toEfforts(e.supportedEffortLevels) ?? undefined),
          supportsFastMode: e.supportsFastMode,
        }),
        name: reportedName ?? getCindyAnthropicModelName(id) ?? labelFromClaudeModelId(id) ?? id,
        group: 'anthropic',
        sortOrder: out.length,
        ...(typeof e.description === 'string' && e.description.length > 0
          ? { description: e.description }
          : {}),
        ...contextWindowFor(id),
        efforts,
        defaultEffort,
        supportsFastMode: e.supportsFastMode === true,
        status: 'active',
      },
    });
  }
  return out;
}

export function mergeAnthropicPoolSdkModels(
  raw: unknown,
  previous: readonly CatalogModel[],
  log: Pick<Logger, 'info'> = defaultLog,
): CatalogModel[] | null {
  const mapped = mapAnthropicSdkModels(raw, log);
  if (mapped.length === 0) return null;
  const old = new Map(previous.map((model) => [model.id, model]));
  const next = mapped.map(({ model, hasEffortInfo, hasFastModeInfo }) => {
    const known = old.get(model.id);
    if (!known) return model;
    return {
      ...model,
      ...(!hasEffortInfo ? { efforts: known.efforts, defaultEffort: known.defaultEffort } : {}),
      ...(!hasFastModeInfo ? { supportsFastMode: known.supportsFastMode } : {}),
      discoveredMetadata: { ...known.discoveredMetadata, ...model.discoveredMetadata },
    };
  });
  if (isDegenerateModelListShrink(previous.length, next.length)) {
    return mergePartialSdkCapabilities(
      previous,
      new Map(mapped.map((entry) => [entry.model.id, entry])),
    );
  }
  return next;
}

export type AnthropicModelProbe = (
  onModels: (models: unknown[]) => void,
  account?: NativeSubscriptionAccount,
) => Promise<boolean>;

export interface AnthropicModelDiscoveryPorts {
  cacheFilePath(): string;
  hasConnectedClaudeAccount(): boolean;
  hasConnectedSubscriptionPool(): boolean;
  hasSubscriptionPool(): boolean;
  refreshSubscriptionPoolModels(force?: boolean): Promise<boolean>;
  resetDefaultSubscriptionDiscovery(authenticated: boolean): void;
  setSubscriptionPoolProbe(
    probe: ((account: NativeSubscriptionAccount, previous: readonly CatalogModel[]) => Promise<CatalogModel[] | null>) | null,
  ): void;
  applyDiscoveredModels(models: CatalogModel[]): void;
  canWriteDisk?(): boolean;
  writeGeneration?(): number;
  accountKey?(): string | null;
  canHydrateCache?(cachedAccountKey: string | null): boolean;
  preserveOnAnyShrink?: boolean;
  onApplied?(models: CatalogModel[]): void;
  log?: Pick<Logger, 'info' | 'warn'>;
}

export function createAnthropicModelDiscovery(ports: AnthropicModelDiscoveryPorts) {
  const log = ports.log ?? defaultLog;
  let lastApplied: CatalogModel[] = [];
  const explicitEffortModelIds = new Set<string>();
  const explicitFastModeModelIds = new Set<string>();
  const explicitWindows = new Map<string, number>();
  let authGeneration = 0;
  let cacheMutationQueue: Promise<void> = Promise.resolve();
  let cacheTempSequence = 0;
  let modelProbe: AnthropicModelProbe | null = null;
  let probeInflight: { generation: number; promise: Promise<boolean> } | null = null;
  let lastClaudeLoginEmail: string | undefined;
  let loadedFromPooledCache = false;

  function canWriteDisk(): boolean {
    return ports.canWriteDisk ? ports.canWriteDisk() : true;
  }

  const writeGen = () => ports.writeGeneration?.() ?? 0;
  const writeCurrent = (expected: number) => canWriteDisk() && writeGen() === expected;

  function enqueueCacheMutation(task: () => Promise<void>): Promise<void> {
    cacheMutationQueue = cacheMutationQueue.then(task).catch((err) => {
      log.warn('anthropic models cache mutation failed', { error: String(err) });
    });
    return cacheMutationQueue;
  }

  function generationCanApply(generation: number, models: CatalogModel[]): boolean {
    return generation === authGeneration && (models.length === 0 || ports.hasConnectedClaudeAccount());
  }

  function mergeCapabilitiesWithPrevious(mapped: readonly SdkMappedModel[]): {
    models: CatalogModel[];
    explicitEffortIds: Set<string>;
    explicitFastModeIds: Set<string>;
  } {
    const prevById = new Map(lastApplied.map((model) => [model.id, model]));
    const nextExplicitEffort = new Set<string>();
    const nextExplicitFastMode = new Set<string>();
    const models = mapped.map(({ model, hasEffortInfo, hasFastModeInfo }) => {
      const prev = prevById.get(model.id);
      let merged = model;
      if (hasEffortInfo) {
        nextExplicitEffort.add(model.id);
      } else if (prev && explicitEffortModelIds.has(model.id)) {
        nextExplicitEffort.add(model.id);
        merged = {
          ...merged,
          discoveredMetadata: {
            ...merged.discoveredMetadata,
            ...pickModelMetadata({
              efforts: prev.discoveredMetadata?.efforts,
              defaultEffort: prev.discoveredMetadata?.defaultEffort,
            }),
          },
          efforts: prev.efforts,
          defaultEffort: prev.defaultEffort,
        };
      }
      if (hasFastModeInfo) {
        nextExplicitFastMode.add(model.id);
      } else if (prev && explicitFastModeModelIds.has(model.id)) {
        nextExplicitFastMode.add(model.id);
        merged = {
          ...merged,
          discoveredMetadata: {
            ...merged.discoveredMetadata,
            ...pickModelMetadata({ supportsFastMode: prev.discoveredMetadata?.supportsFastMode }),
          },
          supportsFastMode: prev.supportsFastMode,
        };
      }
      return merged;
    });
    return {
      models,
      explicitEffortIds: nextExplicitEffort,
      explicitFastModeIds: nextExplicitFastMode,
    };
  }

  async function persistDiskCache(
    models: CatalogModel[],
    generation = authGeneration,
    options?: { pooled?: boolean },
  ): Promise<void> {
    const expectedWriteGen = writeGen();
    if (!writeCurrent(expectedWriteGen) || !generationCanApply(generation, models)) return;
    const accountKey = options?.pooled ? null : (ports.accountKey?.() ?? null);
    const payload = JSON.stringify(
      {
        fetchedAt: new Date().toISOString(),
        ...(options?.pooled ? { pooled: true } : {}),
        ...(accountKey ? { accountKey } : {}),
        models,
        explicitWindows: Object.fromEntries(explicitWindows),
        explicitEffortModelIds: models.map((model) => model.id).filter((id) => explicitEffortModelIds.has(id)),
        explicitFastModeModelIds: models.map((model) => model.id).filter((id) => explicitFastModeModelIds.has(id)),
      },
      null,
      2,
    );
    await enqueueCacheMutation(async () => {
      if (!generationCanApply(generation, models) || !writeCurrent(expectedWriteGen)) return;
      const file = ports.cacheFilePath();
      const temp = `${file}.${process.pid}.${(cacheTempSequence += 1)}.tmp`;
      try {
        await fsp.mkdir(path.dirname(file), { recursive: true });
        if (!generationCanApply(generation, models) || !writeCurrent(expectedWriteGen)) return;
        await fsp.writeFile(temp, payload, 'utf-8');
        if (!generationCanApply(generation, models) || !writeCurrent(expectedWriteGen)) return;
        await fsp.rename(temp, file);
      } finally {
        await fsp.rm(temp, { force: true }).catch(() => undefined);
      }
    });
  }

  async function applyModels(
    models: CatalogModel[],
    persist: boolean,
    generation = authGeneration,
    nextExplicitEffortIds: ReadonlySet<string> = explicitEffortModelIds,
    nextExplicitFastModeIds: ReadonlySet<string> = explicitFastModeModelIds,
  ): Promise<boolean> {
    if (!generationCanApply(generation, models)) return false;
    const modelIds = new Set(models.map((model) => model.id));
    const normalizedExplicitEffortIds = new Set(
      [...nextExplicitEffortIds].filter((id) => modelIds.has(id)),
    );
    const normalizedExplicitFastModeIds = new Set(
      [...nextExplicitFastModeIds].filter((id) => modelIds.has(id)),
    );
    const modelsChanged = JSON.stringify(models) !== JSON.stringify(lastApplied);
    const capabilityProvenanceChanged =
      normalizedExplicitEffortIds.size !== explicitEffortModelIds.size ||
      [...normalizedExplicitEffortIds].some((id) => !explicitEffortModelIds.has(id)) ||
      normalizedExplicitFastModeIds.size !== explicitFastModeModelIds.size ||
      [...normalizedExplicitFastModeIds].some((id) => !explicitFastModeModelIds.has(id));
    if (!modelsChanged && !capabilityProvenanceChanged) {
      return generationCanApply(generation, models);
    }
    lastApplied = models;
    explicitEffortModelIds.clear();
    for (const id of normalizedExplicitEffortIds) explicitEffortModelIds.add(id);
    explicitFastModeModelIds.clear();
    for (const id of normalizedExplicitFastModeIds) explicitFastModeModelIds.add(id);
    if (modelsChanged) {
      ports.applyDiscoveredModels(models);
      ports.onApplied?.(models);
    }
    if (persist) await persistDiskCache(models, generation);
    return generationCanApply(generation, models);
  }

  async function loadFromDiskCache(expectedWriteGen = writeGen()): Promise<boolean> {
    if (!ports.hasConnectedClaudeAccount() || writeGen() !== expectedWriteGen) return false;
    const generation = authGeneration;
    try {
      const raw: unknown = JSON.parse(await fsp.readFile(ports.cacheFilePath(), 'utf-8'));
      if (generation !== authGeneration || writeGen() !== expectedWriteGen || !ports.hasConnectedClaudeAccount()) return false;
      const rawAccountKey = (raw as { accountKey?: unknown } | null)?.accountKey;
      const cachedKey = typeof rawAccountKey === 'string' && rawAccountKey.length > 0 ? rawAccountKey : null;
      const currentKey = ports.accountKey?.() ?? null;
      if (cachedKey && currentKey && cachedKey !== currentKey) return false;
      if (ports.canHydrateCache?.(cachedKey) === false) return false;
      const models = (raw as { models?: unknown } | null)?.models;
      if (!Array.isArray(models) || models.length === 0) return false;
      const windows = (raw as { explicitWindows?: unknown }).explicitWindows;
      if (windows && typeof windows === 'object' && !Array.isArray(windows)) {
        for (const [id, win] of Object.entries(windows as Record<string, unknown>)) {
          if (typeof win !== 'number' || win <= 0) continue;
          const normalizedId = normalizeModelId(id);
          if (!explicitWindows.has(normalizedId)) explicitWindows.set(normalizedId, win);
        }
      }
      const valid = models.filter(
        (m): m is CatalogModel =>
          !!m &&
          typeof m === 'object' &&
          typeof (m as CatalogModel).id === 'string' &&
          typeof (m as CatalogModel).name === 'string' &&
          typeof (m as CatalogModel).contextWindow === 'number' &&
          Array.isArray((m as CatalogModel).efforts),
      );
      if (valid.length === 0) return false;
      const validIds = new Set<string>();
      const deduped: CatalogModel[] = [];
      for (const model of valid) {
        const id = normalizeModelId(model.id);
        if (validIds.has(id)) {
          log.info(`anthropic disk cache entry folded by id normalization: ${model.id}`);
          continue;
        }
        validIds.add(id);
        deduped.push(id === model.id ? model : { ...model, id });
      }
      const restoreIds = (value: unknown): Set<string> => {
        const restored = new Set<string>();
        if (Array.isArray(value)) {
          for (const id of value) {
            if (typeof id !== 'string') continue;
            const normalizedId = normalizeModelId(id);
            if (validIds.has(normalizedId)) restored.add(normalizedId);
          }
        }
        return restored;
      };
      const restoredExplicitEffortIds = restoreIds(
        (raw as { explicitEffortModelIds?: unknown }).explicitEffortModelIds,
      );
      const restoredExplicitFastModeIds = restoreIds(
        (raw as { explicitFastModeModelIds?: unknown }).explicitFastModeModelIds,
      );
      const normalized = deduped.map((model) => {
        const effortBaseline = restoredExplicitEffortIds.has(model.id)
          ? null
          : fallbackEffortBaseline(model.id);
        const { contextWindowVerified: _staleProvenance, ...rest } = model;
        const cachedName = model.discoveredMetadata?.name;
        const staleName =
          cachedName !== undefined && !displayNameMatchesModelId(cachedName, model.id);
        const { name: _staleName, ...cachedMetadata } = model.discoveredMetadata ?? {};
        return {
          ...rest,
          ...(staleName || !displayNameMatchesModelId(model.name, model.id)
            ? {
                name:
                  getCindyAnthropicModelName(model.id) ??
                  labelFromClaudeModelId(model.id) ??
                  model.id,
              }
            : {}),
          discoveredMetadata:
            (model.discoveredMetadata && (staleName ? cachedMetadata : model.discoveredMetadata)) ??
            pickModelMetadata({
              contextWindow: explicitWindows.get(model.id),
              efforts: restoredExplicitEffortIds.has(model.id) ? model.efforts : undefined,
              supportsFastMode: restoredExplicitFastModeIds.has(model.id)
                ? model.supportsFastMode
                : undefined,
            }),
          ...contextWindowFor(model.id, explicitWindows.get(model.id)),
          ...(effortBaseline ?? {}),
        };
      });
      if (generation !== authGeneration || writeGen() !== expectedWriteGen || !ports.hasConnectedClaudeAccount()) return false;
      const applied = await applyModels(
        normalized,
        false,
        generation,
        restoredExplicitEffortIds,
        restoredExplicitFastModeIds,
      );
      if (applied) {
        loadedFromPooledCache = (raw as { pooled?: unknown }).pooled === true;
        log.info(`anthropic models loaded from disk cache: ${normalized.length}`);
      }
      return applied;
    } catch {
      return false;
    }
  }

  function noteSupportedModels(raw: unknown, generation: number = authGeneration, options?: { allowShrink?: boolean }): void {
    if (!ports.hasConnectedClaudeAccount() || generation !== authGeneration) return;
    const mapped = mapAnthropicSdkModels(raw, log);
    if (mapped.length === 0) return;
    const mappedWithWindows = mapped.map(({ model, hasEffortInfo, hasFastModeInfo }) => {
      const explicit = explicitWindows.get(model.id);
      const base =
        explicit !== undefined
          ? {
              ...model,
              discoveredMetadata: { ...model.discoveredMetadata, contextWindow: explicit },
              contextWindow: explicit,
              contextWindowVerified: true as const,
            }
          : model;
      return { model: base, hasEffortInfo, hasFastModeInfo };
    });
    const { models, explicitEffortIds, explicitFastModeIds } =
      mergeCapabilitiesWithPrevious(mappedWithWindows);
    const shrinkBlocked = options?.allowShrink || (loadedFromPooledCache && !ports.hasSubscriptionPool())
      ? false
      : ports.preserveOnAnyShrink
        ? lastApplied.length > 0 && models.length < lastApplied.length
        : isDegenerateModelListShrink(lastApplied.length, models.length);
    if (shrinkBlocked) {
      const capabilityPatches = new Map(
        mapped
          .filter(({ hasEffortInfo, hasFastModeInfo }) => hasEffortInfo || hasFastModeInfo)
          .map((entry) => [entry.model.id, entry] as const),
      );
      const merged = mergePartialSdkCapabilities(lastApplied, capabilityPatches);
      const mergedExplicitEffortIds = new Set(explicitEffortModelIds);
      const mergedExplicitFastModeIds = new Set(explicitFastModeModelIds);
      for (const [id, patch] of capabilityPatches) {
        if (patch.hasEffortInfo) mergedExplicitEffortIds.add(id);
        if (patch.hasFastModeInfo) mergedExplicitFastModeIds.add(id);
      }
      log.warn(
        `anthropic SDK capture shrank (${lastApplied.length} -> ${models.length}); keeping current list, merging ${capabilityPatches.size} capability patch(es)`,
      );
      void applyModels(
        merged,
        true,
        generation,
        mergedExplicitEffortIds,
        mergedExplicitFastModeIds,
      ).catch((err) => {
        log.warn('apply partial anthropic SDK capabilities failed', { error: String(err) });
      });
      return;
    }
    log.info(`anthropic models captured from SDK init: ${models.length}`);
    loadedFromPooledCache = false;
    void applyModels(models, true, generation, explicitEffortIds, explicitFastModeIds).catch(
      (err) => {
        log.warn('apply anthropic SDK models failed', { error: String(err) });
      },
    );
  }

  function setModelProbe(probe: AnthropicModelProbe | null): void {
    modelProbe = probe;
    probeInflight = null;
    ports.setSubscriptionPoolProbe(
      probe
        ? async (account, previous) => {
            let captured: CatalogModel[] | null = null;
            const delivered = await probe((raw) => {
              captured = mergeAnthropicPoolSdkModels(raw, previous, log);
            }, account).catch((error: unknown) => {
              if (isNetworkishErrorMessage(error instanceof Error ? error.message : String(error))) {
                throw new AccountServiceUnreachableError('Claude model request failed');
              }
              throw error;
            });
            return delivered ? captured : null;
          }
        : null,
    );
  }

  function refreshFromProbe(): Promise<boolean> {
    if (ports.hasSubscriptionPool()) return ports.refreshSubscriptionPoolModels(true);
    const probe = modelProbe;
    if (!probe || !ports.hasConnectedClaudeAccount()) return Promise.resolve(false);
    const generation = authGeneration;
    if (probeInflight?.generation === generation) return probeInflight.promise;
    const isCurrent = () => modelProbe === probe && generation === authGeneration;
    const promise = probe((models) => {
      if (isCurrent()) noteSupportedModels(models, generation);
    })
      .then((delivered) => delivered && isCurrent())
      .finally(() => {
        if (probeInflight?.promise === promise) probeInflight = null;
      });
    probeInflight = { generation, promise };
    return promise;
  }

  function requestProbe(): void {
    const discovery = ports.hasSubscriptionPool()
      ? ports.refreshSubscriptionPoolModels()
      : refreshFromProbe();
    void discovery.then(
      (applied) => {
        if (!applied) log.info('anthropic model probe returned no current model list');
      },
      (err: unknown) => {
        log.warn('anthropic model probe failed', { error: String(err) });
      },
    );
  }

  async function clear(removeDiskCache = true): Promise<void> {
    const generation = authGeneration + 1;
    authGeneration = generation;
    probeInflight = null;
    loadedFromPooledCache = false;
    explicitWindows.clear();
    explicitEffortModelIds.clear();
    explicitFastModeModelIds.clear();
    if (lastApplied.length > 0) {
      lastApplied = [];
      ports.applyDiscoveredModels([]);
      ports.onApplied?.([]);
    }
    const expectedWriteGen = writeGen();
    if (removeDiskCache && writeCurrent(expectedWriteGen)) {
      await enqueueCacheMutation(async () => {
        if (generation !== authGeneration || !writeCurrent(expectedWriteGen)) return;
        await fsp.rm(ports.cacheFilePath(), { force: true });
      });
    }
  }

  function syncWithLogin(status: { loggedIn: boolean; email?: string }): void {
    ports.resetDefaultSubscriptionDiscovery(status.loggedIn);
    if (!status.loggedIn) {
      if (ports.hasConnectedSubscriptionPool()) {
        requestProbe();
        return;
      }
      lastClaudeLoginEmail = undefined;
      void clear(true).catch(() => undefined);
      return;
    }
    const switched =
      lastClaudeLoginEmail !== undefined &&
      status.email !== undefined &&
      status.email !== lastClaudeLoginEmail;
    if (status.email !== undefined) lastClaudeLoginEmail = status.email;
    if (!switched) {
      requestProbe();
      return;
    }
    void clear(true)
      .catch(() => undefined)
      .then(() => requestProbe());
  }

  return {
    loadFromDiskCache,
    noteSupportedModels,
    setModelProbe,
    refreshFromProbe,
    requestProbe,
    syncWithLogin,
    clear,
    persistDiskCache,
    hasDiscoveredModels: () => lastApplied.length > 0,
    getLastApplied: (): readonly CatalogModel[] => lastApplied,
    waitForIdleForTest: () => cacheMutationQueue,
    resetForTest() {
      lastApplied = [];
      probeInflight = null;
      lastClaudeLoginEmail = undefined;
      loadedFromPooledCache = false;
      explicitWindows.clear();
      explicitEffortModelIds.clear();
      explicitFastModeModelIds.clear();
      authGeneration += 1;
    },
  };
}
