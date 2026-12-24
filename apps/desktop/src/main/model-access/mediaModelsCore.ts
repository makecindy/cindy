import {
  isModelDisabledWithUniqueLegacyBasename,
  isProviderDisabled,
  MODEL_ACCESS_CATALOG_V5_SCHEMA_VERSION,
  MODEL_ACCESS_MODELS_PATH,
  parseListModelsResponse,
  type MediaCapability,
  type AgentKind,
  type ModelDisableOverrides,
  type ModelCatalogEntry,
} from '@cindy/model-providers';
import type { ModelAccessGatewayModel } from '../../shared/modelAccess.js';
import {
  MODEL_ACCESS_INVOCATION_GUIDE_PATH,
  MODEL_ACCESS_INVOCATION_GUIDES_PATH,
  MODEL_ACCESS_INVOCATION_GUIDE_SCHEMA_VERSION,
  parseResolvedMediaInvocationGuide,
  type ResolvedMediaInvocationGuide,
} from '../../shared/mediaInvocation.js';
import { supportsMediaCapability } from '../cindy-media/mediaCapabilities.js';
import { listSharedImageModels } from '../cindy-media/sharedImageCatalog.js';
import { supportsLegacyMediaInput } from '../cindy-media/legacyMediaInvocation.js';
import { listProviderMediaModels, providerMediaGuideOfficialOnly, providerMediaGuideScope, providerMediaGuideProtocol, providerMediaGuideTarget } from '../cindy-media/providerMediaRuntime.js';
import { resolveMediaGuide, type MediaGuideSource } from '../cindy-media/guideResolver.js';
import { createLocalGuideStore, type MediaGuideTarget } from '../cindy-media/localGuideStore.js';
import { activeDataOwnerId, isOwnerBoundaryPending, ownerScopedPath } from '../ownerContext.js';
import { isCatalogMediaModelVisible } from '../cindy-brain/mediaDisplayVisibility.js';
import { readModelDisableOverrides } from '../maker-host/model-disable-store.js';
import type { ApiFetchOptions, ServerApiError } from '../serverApiClient.js';

export interface MediaModelServerAccess {
  serverApiFetch<T>(path: string, options: ApiFetchOptions): Promise<T>;
  ServerApiError: typeof ServerApiError;
  modelAccessApiBaseUrl(): string;
}

let serverAccess: MediaModelServerAccess | null = null;

export function configureMediaModelServerAccess(next: MediaModelServerAccess): void {
  serverAccess = next;
}

function server(): MediaModelServerAccess {
  if (!serverAccess) throw new Error('media model server access is not configured');
  return serverAccess;
}

const MEDIA_MODEL_REQUEST_TIMEOUT_MS = 20_000;
const MEDIA_GUIDE_PREFLIGHT_TIMEOUT_MS = 5_000;
const CINDY_AI_PROVIDER_ID = 'xd';
const MEDIA_MODELS_PATH =
  `${MODEL_ACCESS_MODELS_PATH}?schemaVersion=${MODEL_ACCESS_CATALOG_V5_SCHEMA_VERSION}` as const;

export const localMediaGuides = createLocalGuideStore(() => {
  if (!activeDataOwnerId() || isOwnerBoundaryPending()) throw new Error('OWNER_SCOPE_CHANGED');
  return ownerScopedPath('media-guides.json');
});

async function readPublicGuide(modelId: string, protocol: string) {
  try { return await fetchMediaInvocationGuide(modelId, protocol, MEDIA_GUIDE_PREFLIGHT_TIMEOUT_MS); }
  catch (error) {
    if (error instanceof server().ServerApiError && error.code === 'MEDIA_INVOCATION_GUIDE_NOT_FOUND') return null;
    throw error;
  }
}

export async function getMediaGuide(target: MediaGuideTarget, source: MediaGuideSource = 'auto') {
  target = providerMediaGuideTarget(target);
  const connectionScope = providerMediaGuideScope(target);
  if (!connectionScope) throw new Error('MEDIA_DECLARATION_REQUIRED');
  const protocol = providerMediaGuideProtocol(target) ?? 'gateway';
  const resolved = await resolveMediaGuide(providerMediaGuideOfficialOnly(target) ? 'official' : source, {
    readCustom: () => localMediaGuides.read(target, connectionScope)?.guide ?? null,
    readOfficial: async () => (await readPublicGuide(target.modelId, protocol))?.guide ?? null,
  });
  return resolved ? { ...resolved, protocol } : null;
}

export type MediaGuideCompatibilityErrorCode =
  | 'CLIENT_UPGRADE_REQUIRED'
  | 'GUIDE_INVALID';

export class MediaGuideCompatibilityError extends Error {
  constructor(
    readonly code: MediaGuideCompatibilityErrorCode,
    message: string,
    readonly detail?: string,
  ) {
    super(message);
    this.name = 'MediaGuideCompatibilityError';
  }
}

export class MediaModelCatalogError extends Error {
  constructor(
    message: string,
    readonly detail?: string,
  ) {
    super(message);
    this.name = 'MediaModelCatalogError';
  }
}

class MediaCatalogIdentityChangedError extends MediaModelCatalogError {
  constructor(message = '媒体模型目录身份已变化，请重试。') {
    super(message);
    this.name = 'MediaCatalogIdentityChangedError';
  }
}

export interface UnavailableMediaModel {
  modelId: string;
  providerId?: string;
  sourceAgent?: AgentKind;
  errorCode:
    | MediaGuideCompatibilityErrorCode
    | 'GUIDE_NOT_AVAILABLE'
    | 'GUIDE_SERVICE_UNAVAILABLE'
    | 'CAPABILITY_NOT_SUPPORTED';
  message: string;
  retryable: boolean;
}

export interface ExecutableMediaModelsResult {
  models: ExecutableMediaModel[];
  unavailable: UnavailableMediaModel[];
  candidateCount: number;
  refreshError?: unknown;
}

export type ExecutableMediaModel = ModelCatalogEntry & { providerId: string; guideDriven?: boolean; sourceAgent?: AgentKind; sourceAgents?: AgentKind[] };
type GatewayMediaCatalogEntry = ModelCatalogEntry & {
  availability?: 'available' | 'requires_payment';
};
type GatewayMediaCatalogInput = GatewayMediaCatalogEntry | ModelAccessGatewayModel;

interface ExecutableMediaSnapshot {
  models: ModelCatalogEntry[];
  capabilitiesByModel: Map<string, ReadonlySet<MediaCapability>>;
  legacyCapabilitiesByModel: Map<string, ReadonlySet<MediaCapability>>;
  unavailableByModel: Map<string, UnavailableMediaModel>;
}

const MEDIA_GUIDE_REFRESH_BACKOFF_INITIAL_MS = 30_000;
const MEDIA_GUIDE_REFRESH_BACKOFF_MAX_MS = 5 * 60_000;

interface MediaCatalogScope {
  endpoint: string;
  ownerId: string;
}

function currentMediaCatalogScope(): MediaCatalogScope {
  let ownerId = '';
  try {
    ownerId = activeDataOwnerId() ?? '';
  } catch {
    ownerId = '';
  }
  return {
    endpoint: server().modelAccessApiBaseUrl(),
    ownerId,
  };
}

function isSameMediaCatalogScope(a: MediaCatalogScope | null, b: MediaCatalogScope): boolean {
  return a !== null && a.endpoint === b.endpoint && a.ownerId === b.ownerId;
}

function mediaCatalogFlightKey(generation: number, scope: MediaCatalogScope): string {
  return JSON.stringify([generation, scope.endpoint, scope.ownerId]);
}

interface ExecutableMediaSnapshotResult {
  snapshot: ExecutableMediaSnapshot;
  refreshError?: unknown;
}

let executableMediaSnapshotEntry: {
  scope: MediaCatalogScope;
  snapshot: ExecutableMediaSnapshot;
  needsRefresh?: boolean;
} | null = null;
let executableMediaBackoff: {
  scope: MediaCatalogScope;
  failures: number;
  nextRefreshAt: number;
  lastError: unknown;
} | null = null;
let executableMediaRefreshInflight: Promise<ExecutableMediaSnapshotResult> | null = null;
let executableMediaRefreshInflightKey: string | null = null;
const gatewayMediaModelsInflightByKey = new Map<string, Promise<GatewayMediaCatalogEntry[]>>();
let executableMediaCacheGeneration = 0;

function getScopedExecutableMediaSnapshotEntry(
  scope: MediaCatalogScope = currentMediaCatalogScope(),
) {
  if (
    executableMediaSnapshotEntry &&
    isSameMediaCatalogScope(executableMediaSnapshotEntry.scope, scope)
  ) {
    return executableMediaSnapshotEntry;
  }
  return null;
}

function getScopedExecutableMediaSnapshot(
  scope: MediaCatalogScope = currentMediaCatalogScope(),
): ExecutableMediaSnapshot | null {
  return getScopedExecutableMediaSnapshotEntry(scope)?.snapshot ?? null;
}

function getScopedRefreshBackoff(scope: MediaCatalogScope) {
  if (
    executableMediaBackoff &&
    isSameMediaCatalogScope(executableMediaBackoff.scope, scope)
  ) {
    return executableMediaBackoff;
  }
  return null;
}

export function resetExecutableMediaModelCache(): void {
  executableMediaCacheGeneration += 1;
  executableMediaSnapshotEntry = null;
  executableMediaBackoff = null;
  executableMediaRefreshInflight = null;
  executableMediaRefreshInflightKey = null;
  gatewayMediaModelsInflightByKey.clear();
}

export function reconcileExecutableMediaModelCache(
  models: readonly GatewayMediaCatalogInput[],
): void {
  executableMediaCacheGeneration += 1;
  executableMediaBackoff = null;
  executableMediaRefreshInflight = null;
  executableMediaRefreshInflightKey = null;
  gatewayMediaModelsInflightByKey.clear();
  const scope = currentMediaCatalogScope();
  const existing = getScopedExecutableMediaSnapshotEntry(scope);
  if (!existing) {
    executableMediaSnapshotEntry = null;
    return;
  }
  const previous = existing.snapshot;
  const previousModelsById = new Map(previous.models.map((model) => [model.id, model]));
  const candidates = filterExecutableGatewayMediaCandidates(models);
  const capabilitiesByModel = new Map<string, ReadonlySet<MediaCapability>>();
  const legacyCapabilitiesByModel = new Map<string, ReadonlySet<MediaCapability>>();
  const unavailableByModel = new Map<string, UnavailableMediaModel>();
  let needsRefresh = existing.needsRefresh === true;

  for (const model of candidates) {
    const prevModel = previousModelsById.get(model.id);
    const modeChanged = !prevModel || prevModel.mode !== model.mode;
    if (
      modeChanged ||
      JSON.stringify(prevModel.modalities ?? null) !== JSON.stringify(model.modalities ?? null)
    ) {
      needsRefresh = true;
    }
    if (modeChanged) {
      continue;
    }
    const prevCapabilities = previous.capabilitiesByModel.get(model.id);
    if (prevCapabilities) {
      const kept = new Set(
        [...prevCapabilities].filter((capability) =>
          supportsMediaCapability(model.modalities, capability),
        ),
      );
      if (kept.size > 0) {
        capabilitiesByModel.set(model.id, kept);
        const prevLegacy = previous.legacyCapabilitiesByModel.get(model.id);
        legacyCapabilitiesByModel.set(
          model.id,
          new Set([...(prevLegacy ?? [])].filter((capability) => kept.has(capability))),
        );
      }
      continue;
    }
    const prevUnavailable = previous.unavailableByModel.get(model.id);
    if (prevUnavailable) {
      unavailableByModel.set(model.id, prevUnavailable);
    } else {
      needsRefresh = true;
    }
  }

  if (candidates.length > 0 && capabilitiesByModel.size === 0 && unavailableByModel.size === 0) {
    executableMediaSnapshotEntry = null;
    return;
  }

  executableMediaSnapshotEntry = {
    scope,
    snapshot: {
      models: candidates,
      capabilitiesByModel,
      legacyCapabilitiesByModel,
      unavailableByModel,
    },
    needsRefresh: candidates.length > 0 && needsRefresh,
  };
}

export function getExecutableMediaCapabilitiesSignature(): string {
  const snapshot = getScopedExecutableMediaSnapshot();
  if (!snapshot) return '[]';
  const entries = [...snapshot.capabilitiesByModel.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([modelId, capabilities]) => [
      modelId,
      [...capabilities].sort(),
      [...(snapshot.legacyCapabilitiesByModel.get(modelId) ?? [])].sort(),
    ]);
  return JSON.stringify(entries);
}

export function isMediaModelExecutable(
  modelId: string,
  capability: MediaCapability,
): boolean {
  return getScopedExecutableMediaSnapshot()?.capabilitiesByModel.get(modelId)?.has(capability) === true;
}

export function isMediaModelExecutableForLegacyInput(
  modelId: string,
  capability: MediaCapability,
): boolean {
  const snapshot = getScopedExecutableMediaSnapshot();
  return (
    snapshot?.legacyCapabilitiesByModel.get(modelId)?.has(capability) === true &&
    snapshot.capabilitiesByModel.get(modelId)?.has(capability) === true
  );
}

export { supportsMediaCapability } from '../cindy-media/mediaCapabilities.js';

function mapProviderMediaModels(
  models: readonly ReturnType<typeof listProviderMediaModels>[number][],
  capabilities: readonly MediaCapability[],
): ExecutableMediaModel[] {
  return models
    .filter(
      (model) => capabilities.every(capability => supportsMediaCapability(model.modalities, capability)),
    )
    .map((model) => ({
      id: model.id,
      name: model.name,
      providerId: model.providerId,
      ...(model.guideDriven ? { guideDriven: true } : {}),
      ...(model.sourceAgent ? { sourceAgent: model.sourceAgent } : {}),
      ...(model.sourceAgents ? { sourceAgents: [...model.sourceAgents] } : {}),
      mode: model.mode,
      modalities: {
        input: [...model.modalities.input],
        output: [...model.modalities.output],
      },
    }));
}

async function availableProviderMediaModels(
  capabilities: readonly MediaCapability[] = [],
  includeSharedImages = true,
  providerId?: string,
): Promise<ExecutableMediaModel[]> {
  const shared = includeSharedImages && capabilities.every(capability => capability === 'image.generate')
    ? await listSharedImageModels(providerId) : [];
  return mapProviderMediaModels([...listProviderMediaModels(capabilities), ...shared], capabilities);
}

function mergeMediaModels(
  preferred: readonly ExecutableMediaModel[],
  fallback: readonly ExecutableMediaModel[],
): ExecutableMediaModel[] {
  const seen = new Set<string>();
  const models: ExecutableMediaModel[] = [];
  for (const model of [...preferred, ...fallback]) {
    const key = JSON.stringify([model.providerId, model.mode, model.id]);
    if (seen.has(key)) continue;
    seen.add(key);
    models.push(model);
  }
  return models;
}

export function filterEnabledGatewayMediaModels<
  T extends {
    id: string;
    mode?: string;
    availability?: 'available' | 'requires_payment';
    modalities?: { input: string[]; output: string[] };
  },
>(
  models: readonly T[],
  capability: MediaCapability | undefined,
  access: ModelDisableOverrides | undefined,
): T[] {
  if (isProviderDisabled(access, CINDY_AI_PROVIDER_ID)) return [];
  const candidateModelIds = models.map((model) => model.id);
  return models.filter((model) => {
    if (model.availability === 'requires_payment') return false;
    if (
      isModelDisabledWithUniqueLegacyBasename(
        access,
        CINDY_AI_PROVIDER_ID,
        model.id,
        candidateModelIds,
      )
    ) {
      return false;
    }
    if (capability?.startsWith('image.') && model.mode !== 'image_generation') return false;
    if (capability?.startsWith('video.') && model.mode !== 'video_generation') return false;
    if (capability !== undefined) return supportsMediaCapability(model.modalities, capability);
    return model.mode === 'image_generation' || model.mode === 'video_generation';
  });
}

async function fetchGatewayMediaModels(options?: {
  bypassInflight?: boolean;
}): Promise<GatewayMediaCatalogEntry[]> {
  const generation = executableMediaCacheGeneration;
  const scope = currentMediaCatalogScope();
  const flightKey = mediaCatalogFlightKey(generation, scope);
  let flight = options?.bypassInflight
    ? undefined
    : gatewayMediaModelsInflightByKey.get(flightKey);
  const ownsFlight = flight === undefined;
  if (!flight) {
    flight = (async (): Promise<GatewayMediaCatalogEntry[]> => {
      const payload = await server().serverApiFetch<unknown>(MEDIA_MODELS_PATH, {
        baseUrl: () => scope.endpoint,
        timeoutMs: MEDIA_MODEL_REQUEST_TIMEOUT_MS,
        logLabel: MEDIA_MODELS_PATH,
        headers: { 'X-Cindy-Model-Capabilities': 'display_pricing' },
      });
      if (
        typeof payload !== 'object' ||
        payload === null ||
        !('schemaVersion' in payload) ||
        payload.schemaVersion !== MODEL_ACCESS_CATALOG_V5_SCHEMA_VERSION
      ) {
        throw new MediaModelCatalogError(
          '媒体模型目录当前不可用，请稍后重试或使用其他工具。',
          `expected schemaVersion ${MODEL_ACCESS_CATALOG_V5_SCHEMA_VERSION}`,
        );
      }
      const parsed = parseListModelsResponse(payload);
      if (!parsed.ok) {
        throw new MediaModelCatalogError(
          '媒体模型目录当前不可用，请稍后重试或使用其他工具。',
          parsed.error,
        );
      }
      return parsed.value.models.filter(
        (model) => model.mode === 'image_generation' || model.mode === 'video_generation',
      );
    })();
    gatewayMediaModelsInflightByKey.set(flightKey, flight);
  }
  try {
    const models = await flight;
    const afterScope = currentMediaCatalogScope();
    if (!isSameMediaCatalogScope(scope, afterScope)) {
      throw new MediaCatalogIdentityChangedError();
    }
    return models;
  } finally {
    if (ownsFlight && gatewayMediaModelsInflightByKey.get(flightKey) === flight) {
      gatewayMediaModelsInflightByKey.delete(flightKey);
    }
  }
}

export async function listAvailableMediaModels(
  capability?: MediaCapability,
  options?: { skipGateway?: boolean; providerId?: string },
): Promise<ExecutableMediaModel[]> {
  const providerModels = await availableProviderMediaModels(capability ? [capability] : [], true, options?.providerId);
  if (options?.skipGateway) return providerModels;
  try {
    const gatewayModels = filterEnabledGatewayMediaModels(
      await fetchGatewayMediaModels(),
      capability,
      readModelDisableOverrides(),
    )
      .filter((model) =>
        isCatalogMediaModelVisible(
          CINDY_AI_PROVIDER_ID,
          model.id,
          'defaultEnabled' in model ? model.defaultEnabled : undefined,
          undefined,
          model.mode === 'video_generation' ? 'video' : 'image',
        ),
      )
      .map((model) => ({ ...model, providerId: CINDY_AI_PROVIDER_ID }));
    return mergeMediaModels(gatewayModels, providerModels);
  } catch (error) {
    if (providerModels.length > 0 && !(error instanceof MediaCatalogIdentityChangedError)) {
      return providerModels;
    }
    throw error;
  }
}

export async function fetchMediaInvocationGuide(
  modelId: string,
  protocol = 'gateway',
  timeoutMs = MEDIA_MODEL_REQUEST_TIMEOUT_MS,
): Promise<ResolvedMediaInvocationGuide> {
  const query = new URLSearchParams({ modelId, protocol });
  const payload = await server().serverApiFetch<unknown>(
    `${MODEL_ACCESS_INVOCATION_GUIDE_PATH}?${query.toString()}`,
    {
      baseUrl: () => server().modelAccessApiBaseUrl(),
      timeoutMs,
      logLabel: MODEL_ACCESS_INVOCATION_GUIDE_PATH,
      token: null,
      skipAutoRefresh: true,
      skipSessionInvalidation: true,
    },
  );
  return parseResolvedGuidePayload(payload, modelId);
}

function parseResolvedGuidePayload(
  payload: unknown,
  modelId: string,
): ResolvedMediaInvocationGuide {
  const guide =
    payload && typeof payload === 'object' && 'guide' in payload
      ? (payload as { guide?: unknown }).guide
      : undefined;
  const schemaVersion =
    guide && typeof guide === 'object' && 'schemaVersion' in guide
      ? (guide as { schemaVersion?: unknown }).schemaVersion
      : undefined;
  if (
    typeof schemaVersion === 'number' &&
    schemaVersion !== MODEL_ACCESS_INVOCATION_GUIDE_SCHEMA_VERSION
  ) {
    throw new MediaGuideCompatibilityError(
      'CLIENT_UPGRADE_REQUIRED',
      '当前 Cindy 版本不支持该模型的调用协议，请升级客户端或更换模型。',
      `unsupported Guide schemaVersion: ${schemaVersion}`,
    );
  }
  const parsed = parseResolvedMediaInvocationGuide(payload);
  if (!parsed.ok) {
    throw parsed.code === 'CLIENT_UPGRADE_REQUIRED'
      ? new MediaGuideCompatibilityError(
        'CLIENT_UPGRADE_REQUIRED',
        '当前 Cindy 版本不支持该模型的调用协议，请升级客户端或更换模型。',
        parsed.error,
      )
      : new MediaGuideCompatibilityError(
        'GUIDE_INVALID',
        '该模型的调用说明当前不可用，请更换模型或稍后重试。',
        parsed.error,
      );
  }
  if (parsed.value.modelId !== modelId) {
    throw new MediaGuideCompatibilityError(
      'GUIDE_INVALID',
      '该模型的调用说明当前不可用，请更换模型或稍后重试。',
      'resolved Guide modelId does not match request',
    );
  }
  return parsed.value;
}

async function fetchMediaInvocationGuideBatch(
  endpoint?: string,
): Promise<{
  byModel: Map<string, unknown>;
  duplicateModelIds: Set<string>;
}> {
  const payload = await server().serverApiFetch<unknown>(MODEL_ACCESS_INVOCATION_GUIDES_PATH, {
    baseUrl: () => endpoint ?? server().modelAccessApiBaseUrl(),
    timeoutMs: MEDIA_GUIDE_PREFLIGHT_TIMEOUT_MS,
    logLabel: MODEL_ACCESS_INVOCATION_GUIDES_PATH,
  });
  if (
    !payload ||
    typeof payload !== 'object' ||
    !('guides' in payload) ||
    !Array.isArray((payload as { guides?: unknown }).guides) ||
    (payload as { guides: unknown[] }).guides.length > 256
  ) {
    throw new MediaModelCatalogError(
      '媒体调用说明目录当前不可用，请稍后重试或使用其他工具。',
      'batch Guide response must contain a bounded guides array',
    );
  }
  const byModel = new Map<string, unknown>();
  const duplicateModelIds = new Set<string>();
  for (const value of (payload as { guides: unknown[] }).guides) {
    const modelId =
      value && typeof value === 'object' && 'modelId' in value
        ? (value as { modelId?: unknown }).modelId
        : undefined;
    if (typeof modelId !== 'string' || modelId.length === 0 || modelId.length > 256) continue;
    if (byModel.has(modelId)) {
      byModel.delete(modelId);
      duplicateModelIds.add(modelId);
      continue;
    }
    if (!duplicateModelIds.has(modelId)) byModel.set(modelId, value);
  }
  return { byModel, duplicateModelIds };
}

function unavailableFromGuideError(modelId: string, error: unknown): UnavailableMediaModel {
  if (error instanceof MediaGuideCompatibilityError) {
    return {
      modelId,
      errorCode: error.code,
      message: error.message,
      retryable: false,
    };
  }
  if (
    error instanceof server().ServerApiError &&
    error.code === 'MEDIA_INVOCATION_GUIDE_NOT_FOUND'
  ) {
    return {
      modelId,
      errorCode: 'GUIDE_NOT_AVAILABLE',
      message: '该模型当前没有可用的调用说明。',
      retryable: false,
    };
  }
  return {
    modelId,
    errorCode: 'GUIDE_SERVICE_UNAVAILABLE',
    message: '媒体调用说明暂时无法读取，请稍后重试或选择其他工具。',
    retryable: true,
  };
}

function filterExecutableGatewayMediaCandidates(
  models: readonly GatewayMediaCatalogInput[],
): GatewayMediaCatalogEntry[] {
  const candidates: GatewayMediaCatalogEntry[] = [];
  for (const model of models) {
    if (
      (model.mode !== 'image_generation' && model.mode !== 'video_generation') ||
      model.availability === 'requires_payment'
    ) {
      continue;
    }
    const { efforts: _efforts, defaultEffort: _defaultEffort, perAgent: _perAgent, ...rest } = model;
    candidates.push(rest);
  }
  return candidates;
}

async function buildExecutableMediaSnapshot(
  prefetchedGatewayModels?: readonly GatewayMediaCatalogInput[],
  options?: { bypassGatewayModelsInflight?: boolean; endpoint?: string },
): Promise<ExecutableMediaSnapshot> {
  let models: GatewayMediaCatalogEntry[];
  let batch: { byModel: Map<string, unknown>; duplicateModelIds: Set<string> };
  if (prefetchedGatewayModels !== undefined) {
    models = filterExecutableGatewayMediaCandidates(prefetchedGatewayModels);
    if (models.length === 0) {
      return {
        models,
        capabilitiesByModel: new Map(),
        legacyCapabilitiesByModel: new Map(),
        unavailableByModel: new Map(),
      };
    }
    batch = await fetchMediaInvocationGuideBatch(options?.endpoint);
  } else {
    const [modelsResult, batchResult] = await Promise.allSettled([
      fetchGatewayMediaModels({ bypassInflight: options?.bypassGatewayModelsInflight }),
      fetchMediaInvocationGuideBatch(options?.endpoint),
    ]);
    if (modelsResult.status === 'rejected') throw modelsResult.reason;
    models = filterExecutableGatewayMediaCandidates(modelsResult.value);
    if (batchResult.status === 'rejected') throw batchResult.reason;
    batch = batchResult.value;
  }
  const capabilitiesByModel = new Map<string, ReadonlySet<MediaCapability>>();
  const legacyCapabilitiesByModel = new Map<string, ReadonlySet<MediaCapability>>();
  const unavailableByModel = new Map<string, UnavailableMediaModel>();

  for (const model of models) {
    if (batch.duplicateModelIds.has(model.id)) {
      unavailableByModel.set(model.id, {
        modelId: model.id,
        errorCode: 'GUIDE_INVALID',
        message: '该模型存在重复调用说明，请更换模型或稍后重试。',
        retryable: false,
      });
      continue;
    }
    const rawGuide = batch.byModel.get(model.id);
    if (rawGuide === undefined) {
      unavailableByModel.set(model.id, {
        modelId: model.id,
        errorCode: 'GUIDE_NOT_AVAILABLE',
        message: '该模型当前没有可用的调用说明。',
        retryable: false,
      });
      continue;
    }
    try {
      const resolvedGuide = parseResolvedGuidePayload(rawGuide, model.id);
      const operations = new Set(
        resolvedGuide.guide.operations
          .filter((operation) => supportsMediaCapability(model.modalities, operation.capability))
          .map((operation) => operation.capability),
      );
      if (operations.size === 0) {
        unavailableByModel.set(model.id, resolvedGuide.guide.unsupportedCapabilities?.length ? {
          modelId: model.id,
          errorCode: 'CLIENT_UPGRADE_REQUIRED',
          message: '当前 Cindy 版本不支持该模型的调用协议，请升级客户端或更换模型。',
          retryable: false,
        } : {
          modelId: model.id,
          errorCode: 'CAPABILITY_NOT_SUPPORTED',
          message: '该模型当前没有客户端可执行的媒体能力。',
          retryable: false,
        });
        continue;
      }
      capabilitiesByModel.set(model.id, operations);
      legacyCapabilitiesByModel.set(model.id, new Set(resolvedGuide.guide.operations
        .filter((operation) => operations.has(operation.capability) && supportsLegacyMediaInput(operation.inputSchema))
        .map((operation) => operation.capability)));
    } catch (error) {
      unavailableByModel.set(model.id, unavailableFromGuideError(model.id, error));
    }
  }

  return { models, capabilitiesByModel, legacyCapabilitiesByModel, unavailableByModel };
}

async function getExecutableMediaSnapshot(
  forceRefresh = false,
  prefetchedGatewayModels?: readonly GatewayMediaCatalogInput[],
): Promise<ExecutableMediaSnapshotResult> {
  const bypassInflight = forceRefresh || prefetchedGatewayModels !== undefined;
  const scope = currentMediaCatalogScope();
  const scopedEntry = getScopedExecutableMediaSnapshotEntry(scope);
  const scopedSnapshot = scopedEntry?.snapshot ?? null;
  if (scopedSnapshot && !scopedEntry?.needsRefresh && !bypassInflight) {
    return { snapshot: scopedSnapshot };
  }
  const existingFlightKey = mediaCatalogFlightKey(executableMediaCacheGeneration, scope);
  if (
    !bypassInflight &&
    executableMediaRefreshInflight &&
    executableMediaRefreshInflightKey === existingFlightKey
  ) {
    return executableMediaRefreshInflight;
  }
  const scopedBackoff = getScopedRefreshBackoff(scope);
  if (!bypassInflight && scopedBackoff && Date.now() < scopedBackoff.nextRefreshAt) {
    if (scopedSnapshot) return { snapshot: scopedSnapshot, refreshError: scopedBackoff.lastError };
    throw (
      scopedBackoff.lastError ??
      new MediaModelCatalogError('媒体调用说明目录暂时不可用，请稍后重试。')
    );
  }

  if (bypassInflight) {
    executableMediaCacheGeneration += 1;
  }
  const generation = executableMediaCacheGeneration;
  const flightKey = mediaCatalogFlightKey(generation, scope);
  const flight = (async (): Promise<ExecutableMediaSnapshotResult> => {
    try {
      const snapshot = await buildExecutableMediaSnapshot(prefetchedGatewayModels, {
        bypassGatewayModelsInflight: forceRefresh && prefetchedGatewayModels === undefined,
        endpoint: scope.endpoint,
      });
      const afterScope = currentMediaCatalogScope();
      if (!isSameMediaCatalogScope(scope, afterScope)) {
        throw new MediaCatalogIdentityChangedError();
      }
      if (generation !== executableMediaCacheGeneration) {
        const newerFlightKey = mediaCatalogFlightKey(executableMediaCacheGeneration, afterScope);
        if (
          newerFlightKey !== flightKey &&
          executableMediaRefreshInflight &&
          executableMediaRefreshInflightKey === newerFlightKey
        ) {
          try {
            return await executableMediaRefreshInflight;
          } catch (newerError) {
            if (
              newerError instanceof MediaCatalogIdentityChangedError ||
              !isSameMediaCatalogScope(scope, currentMediaCatalogScope())
            ) {
              throw newerError instanceof MediaCatalogIdentityChangedError
                ? newerError
                : new MediaCatalogIdentityChangedError();
            }
            const currentEntry = getScopedExecutableMediaSnapshotEntry(currentMediaCatalogScope());
            if (currentEntry) {
              return currentEntry.needsRefresh
                ? { snapshot: currentEntry.snapshot, refreshError: newerError }
                : { snapshot: currentEntry.snapshot };
            }
            return { snapshot };
          }
        }
        const currentEntry = getScopedExecutableMediaSnapshotEntry(afterScope);
        if (currentEntry) {
          if (currentEntry.needsRefresh) {
            const scopedBackoff = getScopedRefreshBackoff(afterScope);
            if (scopedBackoff && Date.now() < scopedBackoff.nextRefreshAt) {
              return { snapshot: currentEntry.snapshot, refreshError: scopedBackoff.lastError };
            }
          }
          return { snapshot: currentEntry.snapshot };
        }
        return { snapshot };
      }
      executableMediaSnapshotEntry = { scope: afterScope, snapshot, needsRefresh: false };
      executableMediaBackoff = null;
      return { snapshot };
    } catch (error) {
      const afterScope = currentMediaCatalogScope();
      if (!isSameMediaCatalogScope(scope, afterScope)) {
        throw error instanceof MediaCatalogIdentityChangedError
          ? error
          : new MediaCatalogIdentityChangedError();
      }
      if (generation === executableMediaCacheGeneration) {
        const failures = (getScopedRefreshBackoff(afterScope)?.failures ?? 0) + 1;
        const multiplier = 2 ** Math.min(failures - 1, 10);
        executableMediaBackoff = {
          scope: afterScope,
          failures,
          nextRefreshAt:
            Date.now() +
            Math.min(
              MEDIA_GUIDE_REFRESH_BACKOFF_INITIAL_MS * multiplier,
              MEDIA_GUIDE_REFRESH_BACKOFF_MAX_MS,
            ),
          lastError: error,
        };
      } else {
        const newerFlightKey = mediaCatalogFlightKey(executableMediaCacheGeneration, afterScope);
        if (
          newerFlightKey !== flightKey &&
          executableMediaRefreshInflight &&
          executableMediaRefreshInflightKey === newerFlightKey
        ) {
          return await executableMediaRefreshInflight;
        }
        const currentEntry = getScopedExecutableMediaSnapshotEntry(afterScope);
        if (currentEntry) {
          if (!currentEntry.needsRefresh) {
            return { snapshot: currentEntry.snapshot };
          }
          const scopedBackoff = getScopedRefreshBackoff(afterScope);
          if (scopedBackoff && Date.now() < scopedBackoff.nextRefreshAt) {
            return {
              snapshot: currentEntry.snapshot,
              refreshError: scopedBackoff.lastError ?? error,
            };
          }
          return { snapshot: currentEntry.snapshot, refreshError: error };
        }
      }
      const currentSnapshot = getScopedExecutableMediaSnapshot(afterScope);
      if (currentSnapshot) {
        return { snapshot: currentSnapshot, refreshError: error };
      }
      throw error;
    }
  })();
  executableMediaRefreshInflight = flight;
  executableMediaRefreshInflightKey = flightKey;
  try {
    return await flight;
  } finally {
    if (executableMediaRefreshInflight === flight) {
      executableMediaRefreshInflight = null;
      executableMediaRefreshInflightKey = null;
    }
  }
}

export async function listExecutableMediaModels(
  capabilities: readonly MediaCapability[] = [],
  options: {
    includeDisabled?: boolean;
    forceRefresh?: boolean;
    skipGateway?: boolean;
    includeSharedImages?: boolean;
    gatewayModels?: readonly GatewayMediaCatalogInput[];
  } = {},
): Promise<ExecutableMediaModelsResult> {
  const includeSharedImages = options.includeSharedImages ?? true;
  const providerModels =
    includeSharedImages && capabilities.every((capability) => capability === 'image.generate')
      ? await availableProviderMediaModels(capabilities, true)
      : mapProviderMediaModels(listProviderMediaModels(capabilities), capabilities);
  if (options.skipGateway || (!options.includeDisabled && isProviderDisabled(readModelDisableOverrides(), CINDY_AI_PROVIDER_ID)))
    return { models: providerModels, unavailable: [], candidateCount: providerModels.length };
  let snapshot: ExecutableMediaSnapshot;
  let refreshError: unknown;
  try {
    ({ snapshot, refreshError } = await getExecutableMediaSnapshot(options.forceRefresh === true, options.gatewayModels));
  } catch (error) {
    if (providerModels.length > 0 && !(error instanceof MediaCatalogIdentityChangedError)) {
      return { models: providerModels, unavailable: [], candidateCount: providerModels.length };
    }
    throw error;
  }
  const candidates = filterEnabledGatewayMediaModels(
    snapshot.models,
    undefined,
    options.includeDisabled ? undefined : readModelDisableOverrides(),
  ).filter((model) => {
    if (!capabilities.every((capability) => supportsMediaCapability(model.modalities, capability))) {
      return false;
    }
    return isCatalogMediaModelVisible(
      CINDY_AI_PROVIDER_ID,
      model.id,
      'defaultEnabled' in model ? model.defaultEnabled : undefined,
      undefined,
      model.mode === 'video_generation' ? 'video' : 'image',
    );
  });
  const gatewayModels: ExecutableMediaModel[] = [];
  const unavailable: UnavailableMediaModel[] = [];
  for (const model of candidates) {
    const supported = snapshot.capabilitiesByModel.get(model.id);
    if (supported && capabilities.every((capability) => supported.has(capability))) {
      gatewayModels.push({ ...model, providerId: CINDY_AI_PROVIDER_ID });
      continue;
    }
    const knownUnavailable = snapshot.unavailableByModel.get(model.id);
    if (knownUnavailable) {
      unavailable.push(knownUnavailable);
      continue;
    }
    if (refreshError !== undefined) {
      unavailable.push(unavailableFromGuideError(model.id, refreshError));
      continue;
    }
    unavailable.push({
      modelId: model.id,
      errorCode: 'CAPABILITY_NOT_SUPPORTED',
      message: '该模型的调用协议不包含请求的媒体能力。',
      retryable: false,
    });
  }
  const models = mergeMediaModels(gatewayModels, providerModels);
  return {
    models,
    unavailable,
    candidateCount: candidates.length + providerModels.length,
    ...(refreshError !== undefined ? { refreshError } : {}),
  };
}
