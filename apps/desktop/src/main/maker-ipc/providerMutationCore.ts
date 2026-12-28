import { activeOwnerScopeKey } from '../appSessionState.js';
import { clearModelGroupCustomProviderDeletion, recordModelGroupCustomProviderDeletion } from '../model-groups/sourceStatus.js';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';

import {
  buildUserProvider,
  canonicalProviderEndpoint,
  defaultWireProtocol,
  isByokProviderId,
  PI_MODEL_APIS,
  runtimeCustomProviderId,
  storedCustomProviderId,
  type AgentKind,
  type Catalog,
  type CustomProviderConfig,
  type ProviderPreset,
  type ProviderView,
} from '@cindy/model-providers';

import { clearGlmFlashDiscovery, GLM_REALTIME_FLASH, hasGlmFlashDiscovery, isGlmApiBase, isGlmPresetRoute } from '../../shared/glmRealtimeDiscovery.js';
import { isGeminiChatEndpoint } from '../../shared/geminiApiConnection.js';
import { MANAGED_LLAMACPP_PROVIDER_ID } from '../../shared/llamaCpp.js';
import { MANAGED_OLLAMA_PROVIDER_ID, isManagedSidecarProviderId } from '../../shared/localModelRuntime.js';
import { appendSpeechModels, missingSpeechReference } from '../../shared/speechProviderSetup.js';
import {
  PROVIDER_CREDENTIALS_NOT_WRITTEN, PROVIDER_CONNECTION_CHANGED, connectionSettings, customProviderAuthBinding, writtenAddress,
  type CodexImageGenerationRestartPolicy,
  type CustomProviderEndpoints,
  type CustomProviderUpdateOptions,
  type CustomProviderUpdateResult,
} from '../../shared/customProviderUpdate.js';
import { modelsAfterProviderEndpointEdit } from '../../shared/customProviderEndpointEdit.js';
import { createLogger } from '../logger.js';
import { removeConfirmedWithdrawnModels, validateCustomProviderConfig } from '../maker-host/custom-provider-store.js';
import type * as CustomProviderStore from '../maker-host/custom-provider-store.js';
import type { CustomProviderHeaderSecrets } from '../maker-host/customProviderHeaderService.js';
import type * as GeminiImageConnection from '../maker-host/gemini-image-connection.js';
import { acceptsModelSourceSnapshot, modelSourceRequestSignature } from '../maker-host/model-source-snapshots.js';
import type { buildModelsFetchRequest } from '../maker-host/provider-model-fetch.js';
import type * as ProviderPresentationStore from '../maker-host/provider-presentation-store.js';
import { getProviderRouteCredentialRevision } from '../maker-host/provider-route.js';
import type { ProviderListOptions } from '../maker-host/provider-service.js';
import type { pruneProviderGroupBindings } from '../provider-group/bindings.desktop.js';
import type { writeProviderGroup } from '../provider-group/store.js';
import type { detachRemovedProviders } from '../subscription-accounts/placement.js';
import type { UnrecoverableProviderCredential } from '../secrets/providerSecretStore.js';
import { throwIpcError } from '../utils/ipcValidate.js';

const log = createLogger('maker-ipc:provider');

export const VALID_AGENTS: readonly string[] = ['claude-code', 'codex', 'pi'];
export type RuntimeKeys = Partial<Record<AgentKind, string>>;
export type CatalogRefreshOptions = { migrate?: false };
const STOPPED_REFRESH: CatalogRefreshOptions = { migrate: false };

export function parseRuntimeKeys(input: unknown): RuntimeKeys | null {
  if (input === undefined) return {};
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const entries = Object.entries(input as Record<string, unknown>);
  if (entries.some(([agent, value]) => !VALID_AGENTS.includes(agent) || typeof value !== 'string'))
    return null;
  return Object.fromEntries(entries) as RuntimeKeys;
}

const routeSchema = z.strictObject({
  baseUrl: z.string(), requestPath: z.string(),
  wireProtocol: z.enum(['anthropic-messages', 'openai-responses', 'openai-chat', 'google-generative-ai']),
});
const endpointSchema = z.partialRecord(z.enum(['claude-code', 'codex', 'pi']), routeSchema.extend({
  noAuth: z.literal(true).optional(),
  authBinding: z.string().optional(),
  modelsUrl: z.string(), routes: z.record(z.string(), routeSchema.nullable()),
  modelApis: z.record(z.string(), z.strictObject({
    api: z.enum(PI_MODEL_APIS).optional(),
    piApi: z.enum(PI_MODEL_APIS).optional(),
    interfaceId: z.string().trim().min(1).max(256).optional(),
  })).optional(),
  protocolCapabilities: z.strictObject({
    supportsDeferredTools: z.boolean(), supportsImageGeneration: z.boolean(),
  }).optional(),
}));

export function parseCustomProviderUpdateOptions(input: unknown, creating = false): CustomProviderUpdateOptions | null {
  if (input === undefined) return {};
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  if ('bindGeminiImages' in input) {
    return creating && Object.keys(input).length === 1 && input.bindGeminiImages === true ? { bindGeminiImages: true } : null;
  }
  const entries = Object.entries(input as Record<string, unknown>);
  if (entries.some(([key]) => key !== 'source' && key !== 'codexImageGenerationRestartPolicy' && key !== 'appendSpeechModelsOnly' && key !== 'appendRealtimeModelsOnly' && key !== 'speechReferenceRefreshAgents' && key !== 'removeWithdrawnModels' && key !== 'listingReceipts' && key !== 'originalEndpoints'))
    return null;
  const originals = (input as Record<string, unknown>).originalEndpoints;
  if (originals !== undefined && (creating || !endpointSchema.safeParse(originals).success)) return null;
  const source = (input as Record<string, unknown>).source;
  if (source !== undefined && source !== 'manual-settings') return null;
  const policy = (input as Record<string, unknown>).codexImageGenerationRestartPolicy;
  const append = (input as Record<string, unknown>).appendSpeechModelsOnly;
  const realtime = (input as Record<string, unknown>).appendRealtimeModelsOnly;
  const refreshAgents = (input as Record<string, unknown>).speechReferenceRefreshAgents;
  if (refreshAgents !== undefined && (!Array.isArray(refreshAgents) ||
    refreshAgents.length === 0 || refreshAgents.length > VALID_AGENTS.length ||
    refreshAgents.some(agent => !VALID_AGENTS.includes(agent)) ||
    new Set(refreshAgents).size !== refreshAgents.length)) return null;
  if (append !== undefined && append !== true) return null;
  if (realtime !== undefined && realtime !== true) return null;
  if (realtime && entries.length !== 1) return null;
  if (policy !== undefined && policy !== 'interrupt') return null;
  if (append && (source || policy || refreshAgents)) return null;
  const withdrawn = (input as Record<string, unknown>).removeWithdrawnModels;
  if (withdrawn !== undefined && (!Array.isArray(withdrawn) || withdrawn.length === 0 || withdrawn.length > 8192
    || withdrawn.some(target => !target || typeof target !== 'object' || Array.isArray(target)
      || Object.keys(target).some(key => key !== 'agent' && key !== 'modelId')
      || !VALID_AGENTS.includes((target as { agent?: unknown }).agent as AgentKind)
      || typeof (target as { modelId?: unknown }).modelId !== 'string'
      || !(target as { modelId: string }).modelId))) return null;
  if (withdrawn && (withdrawn as { modelId: string }[]).reduce((sum, target) => sum + target.modelId.length, 0) > 4_000_000) return null;
  if (withdrawn && (append || refreshAgents)) return null;
  const receipts = (input as Record<string, unknown>).listingReceipts;
  if (receipts !== undefined && (!receipts || typeof receipts !== 'object' || Array.isArray(receipts)
    || Object.entries(receipts).some(([agent, value]) => !VALID_AGENTS.includes(agent as AgentKind)
      || typeof value !== 'string' || !value || value.length > 128))) return null;
  return {
    ...(source === 'manual-settings' ? { source } : {}),
    ...(policy ? { codexImageGenerationRestartPolicy: policy } : {}),
    ...(append ? { appendSpeechModelsOnly: true as const } : {}),
    ...(realtime ? { appendRealtimeModelsOnly: true as const } : {}),
    ...(refreshAgents ? { speechReferenceRefreshAgents: refreshAgents as AgentKind[] } : {}),
    ...(withdrawn ? { removeWithdrawnModels: (withdrawn as { agent: AgentKind; modelId: string }[])
      .map(({ agent, modelId }) => ({ agent, modelId })) } : {}),
    ...(receipts ? { listingReceipts: { ...(receipts as Partial<Record<AgentKind, string>>) } } : {}),
    ...(originals ? { originalEndpoints: originals as CustomProviderEndpoints } : {}),
  };
}

type EndpointSnapshot = NonNullable<CustomProviderEndpoints[AgentKind]>;

function credentialEndpoints({ baseUrl, modelsUrl, requestPath, wireProtocol, routes }: EndpointSnapshot) {
  return { baseUrl, modelsUrl, requestPath, wireProtocol,
    routes: Object.fromEntries(Object.entries(routes).filter(([, route]) => route)),
  };
}

function displayedCredentialEndpoints(view: ReturnType<typeof buildUserProvider>, agent: AgentKind) {
  const routing = view.routing[agent];
  if (!routing) return undefined;
  return credentialEndpoints(connectionSettings({
    baseUrl: routing.upstream ?? '', modelsUrl: routing.modelsUrl,
    requestPath: routing.requestPath, wireProtocol: routing.wireProtocol,
    models: (view.models[agent] ?? []).filter(model => !model.presetMedia).map(({ id, name, route }) => ({ id, name, route })),
  }, agent));
}

function keepUneditedEndpoints(
  config: CustomProviderConfig, previous: CustomProviderConfig, originals: CustomProviderEndpoints, keys: RuntimeKeys,
  replacedHeaders: ReadonlySet<AgentKind>, presets: readonly ProviderPreset[],
): CustomProviderConfig {
  const next = structuredClone(config);
  const shown = buildUserProvider(previous, { presets });
  const agents = VALID_AGENTS as readonly AgentKind[];
  const savedAuth = customProviderAuthBinding(previous);
  const submittedAuth = customProviderAuthBinding(config);
  const authSnapshots = new Set(Object.values(originals).map(original =>
    original?.authBinding ?? (original?.noAuth ? 'none' : undefined)));
  const [authAtOpen] = authSnapshots;
  const groupAuthAndEndpoints = previous.auth?.method === 'oauth' || config.auth?.method === 'oauth'
    || savedAuth !== submittedAuth || (authAtOpen !== undefined && authAtOpen !== savedAuth);
  const googleKey = agents.some(agent => keys[agent]?.trim() && isGeminiChatEndpoint(config.runtimes[agent]?.baseUrl));
  for (const agent of agents) {
    const runtime = next.runtimes[agent], saved = previous.runtimes[agent], original = originals[agent];
    if (!runtime || !saved || !original) continue;
    const receivesCredential = keys[agent]?.trim() || replacedHeaders.has(agent)
      || (googleKey && isGeminiChatEndpoint(saved.baseUrl));
    const current = connectionSettings(saved, agent);
    const submitted = connectionSettings(runtime, agent);
    const shownRuntime = shown.routing[agent];
    const displayed = {
      ...current,
      baseUrl: writtenAddress(shownRuntime?.upstream),
      modelsUrl: writtenAddress(shownRuntime?.modelsUrl),
      protocolCapabilities: {
        supportsDeferredTools: shownRuntime?.supportsDeferredTools === true,
        supportsImageGeneration: shownRuntime?.supportsImageGeneration === true,
      },
    };
    const ids = Object.keys(original.routes).filter(id => Object.hasOwn(submitted.routes, id));
    const presetBase = presets.find(preset => preset.id === saved.catalogPresetId)?.runtimes[agent]?.baseUrl;
    const routeAt = (routes: typeof current.routes, id: string) => Object.hasOwn(routes, id) ? routes[id] : null;
    const displayedRoute = (route: ReturnType<typeof routeAt>) => route && presetBase
      ? { ...route, baseUrl: canonicalProviderEndpoint(presetBase, route.baseUrl) ?? route.baseUrl }
      : route;
    type Snapshot = NonNullable<CustomProviderEndpoints[AgentKind]>;
    const comparable = ({ baseUrl, modelsUrl, requestPath, wireProtocol, routes, modelApis, protocolCapabilities }: Snapshot) => ({
      baseUrl, modelsUrl, requestPath, wireProtocol,
      routes: ids.map(id => displayedRoute(routeAt(routes, id))),
      ...(original.modelApis && { modelApis: ids.map(id => modelApis && Object.hasOwn(modelApis, id) ? modelApis[id] : {}) }),
      ...(original.protocolCapabilities && { protocolCapabilities }),
    });
    const same = (a: Snapshot, b: Snapshot) => isDeepStrictEqual(comparable(a), comparable(b));
    const changed = !same(displayed, original);
    if (receivesCredential && (changed || current.baseUrl !== original.baseUrl ||
      ids.some(id => !isDeepStrictEqual(routeAt(current.routes, id), routeAt(original.routes, id))))) continue;
    if (!changed) {
      if (submitted.baseUrl === original.baseUrl) runtime.baseUrl = saved.baseUrl;
      if (submitted.modelsUrl === original.modelsUrl) runtime.modelsUrl = saved.modelsUrl;
      continue;
    }
    if (!same(submitted, original) && !same(submitted, displayed))
      throwIpcError('PRECONDITION_FAILED', PROVIDER_CONNECTION_CHANGED);
    const models = modelsAfterProviderEndpointEdit(runtime.models, runtime.baseUrl, saved.baseUrl);
    const savedModels = new Map(saved.models.map(model => [model.id, model]));
    runtime.baseUrl = saved.baseUrl;
    runtime.modelsUrl = saved.modelsUrl;
    runtime.requestPath = saved.requestPath;
    runtime.wireProtocol = saved.wireProtocol;
    runtime.supportsDeferredTools = saved.supportsDeferredTools;
    runtime.models = models.map(model => {
      if (!Object.hasOwn(original.routes, model.id)) return model;
      const latest = savedModels.get(model.id);
      return { ...model, route: latest?.route, api: latest?.api, piApi: latest?.piApi, interfaceId: latest?.interfaceId };
    });
    const supportsResponses = (runtime.wireProtocol ?? defaultWireProtocol(agent)) === 'openai-responses'
      || runtime.models.some(model => model.route?.wireProtocol === 'openai-responses');
    runtime.supportsImageGeneration = supportsResponses ? saved.supportsImageGeneration : undefined;
  }
  if (groupAuthAndEndpoints) {
    const hasAuthSnapshot = authSnapshots.size === 1 && authAtOpen !== undefined;
    if (!hasAuthSnapshot && savedAuth !== submittedAuth)
      throwIpcError('PRECONDITION_FAILED', PROVIDER_CONNECTION_CHANGED);

    const matchesOpen = (config: CustomProviderConfig, projected?: typeof shown) => agents.every(agent => {
      const original = originals[agent];
      const runtime = config.runtimes[agent];
      if (!original || !runtime) return !original && !runtime;
      const endpoints = projected ? displayedCredentialEndpoints(projected, agent)
        : credentialEndpoints(connectionSettings(runtime, agent));
      return isDeepStrictEqual(endpoints, credentialEndpoints(original));
    });
    if ((hasAuthSnapshot && savedAuth !== authAtOpen) || !matchesOpen(previous, shown)) {
      const keepsSavedEndpoints = (candidate: CustomProviderConfig) => {
        const projected = buildUserProvider(candidate, { presets });
        return agents.every(agent => {
          const runtime = candidate.runtimes[agent], saved = previous.runtimes[agent];
          return runtime?.baseUrl === saved?.baseUrl && runtime?.modelsUrl === saved?.modelsUrl
            && runtime?.catalogPresetId === saved?.catalogPresetId && runtime?.piCatalogProviderId === saved?.piCatalogProviderId
            && isDeepStrictEqual(displayedCredentialEndpoints(projected, agent), displayedCredentialEndpoints(shown, agent));
        });
      };
      const editedBinding = (hasAuthSnapshot && submittedAuth !== authAtOpen) || !matchesOpen(config);
      if ((editedBinding && (submittedAuth !== savedAuth || !keepsSavedEndpoints(config)))
        || Object.values(keys).some(key => key?.trim())
        || agents.some(agent => Object.keys(config.runtimes[agent]?.headers ?? {}).length))
        throwIpcError('PRECONDITION_FAILED', PROVIDER_CONNECTION_CHANGED);

      next.auth = previous.auth;
      if (!keepsSavedEndpoints(next)) throwIpcError('PRECONDITION_FAILED', PROVIDER_CONNECTION_CHANGED);
    }
  }
  return next;
}

export interface ProviderMutationDeps {
  listProviders(opts?: Partial<ProviderListOptions>): Promise<ProviderView[]>;
  isOrganizationManagedProviderId(providerId: string): boolean;
  refreshCatalog(options?: CatalogRefreshOptions): Promise<void>;
  beginRouteMutation(providerId: string): (() => void) & { commit?: () => void };
  broadcastChanged(): void;
  kickProviderGroupReshare?(reason: string): void;
  codexCustomProviderConfigSignature?(config: CustomProviderConfig): string;
  prepareCodexCustomProviderHostChange?(): Promise<void>;
  retireCodexAccount?(providerId: string): Promise<void>;
  finalizeCodexCustomProviderHostChange?(): Promise<void>;
  cancelCodexCustomProviderHostChange?(): void;
  hasAppliedCodexCustomProviderImageGeneration?(providerId: string): boolean;
  listBusyLocalCodexSessionIds?(): string[];
  stageClearProviderOrder(providerId: string): () => boolean;
  stageClearRemoteProviderAccess(providerId: string): () => boolean;
  listPresets(): ProviderPreset[];
  getModelCatalog(): Pick<Catalog, 'modelRegistry' | 'presets'> & Partial<Pick<Catalog, 'providers'>>;
  oauthCancel(providerId: string): void;
  removeOAuthCredentials(providerId: string): (() => boolean) | null;
  readCustomProviderKeyForMutation(
    providerId: string,
    agent: AgentKind,
  ): string | null | UnrecoverableProviderCredential;
  storeCustomProviderKey(providerId: string, agent: AgentKind, value: string): boolean;
  removeCustomProviderKey(
    providerId: string,
    agent: AgentKind,
  ): { success: boolean; error?: string };
  readCustomProviderHeadersForMutation(
    providerId: string,
    agent: AgentKind,
  ): Record<string, string> | null | UnrecoverableProviderCredential;
  storeCustomProviderHeaders(
    providerId: string,
    agent: AgentKind,
    headers: Record<string, string>,
  ): boolean;
  removeCustomProviderHeaders(
    providerId: string,
    agent: AgentKind,
  ): { success: boolean; error?: string };
  stageClearProviderDisableOverrides?(providerId: string): () => boolean;
  currentOwnerSession?(): { dataOwnerId: string | null; generation: number };
  stageClearProviderModelPriceOverrides?(providerId: string): () => boolean;
  broadcastPricingChanged(): void;
  stageClearProviderModelCompaction?(providerId: string): () => boolean;
}

export interface ProviderMutationEnvironment {
  store: Pick<typeof CustomProviderStore,
    'customProviderExists' | 'createCustomProvider' | 'deleteCustomProvider' | 'getCustomProvider'
    | 'updateCustomProvider' | 'updateCustomProviderIfUnchanged'>;
  customProviderRuntimeAgents: readonly AgentKind[];
  splitCustomProviderHeaders(config: CustomProviderConfig): { config: CustomProviderConfig; headers: CustomProviderHeaderSecrets };
  buildModelsFetchRequest: typeof buildModelsFetchRequest;
  withAvailabilityPolicyMutation<T>(providerId: string | undefined, work: () => Promise<T>): Promise<T>;
  enqueueDisableWrite<T>(run: () => T | Promise<T>): Promise<T>;
  bindGeminiImageConnection: typeof GeminiImageConnection.bindGeminiImageConnection;
  geminiImageConnectionId: typeof GeminiImageConnection.geminiImageConnectionId;
  notifyManagedOllamaRemoved(): void;
  stopManagedLlamaCppService(deleteConnection: () => Promise<void>): Promise<void>;
  readProviderConnectionIcons: typeof ProviderPresentationStore.readProviderConnectionIcons;
  setProviderConnectionIcon: typeof ProviderPresentationStore.setProviderConnectionIcon;
  readProviderPresentation: typeof ProviderPresentationStore.readProviderPresentation;
  setProviderPresentation: typeof ProviderPresentationStore.setProviderPresentation;
  writeProviderGroup: typeof writeProviderGroup;
  pruneProviderGroupBindings: typeof pruneProviderGroupBindings;
  detachRemovedProviders: typeof detachRemovedProviders;
  holdStopsWrites?: { refusedAfterWrite(error: unknown): boolean };
  withDeletionPrecondition?<T>(providerId: string, run: () => Promise<T>): Promise<T>;
}

function oauthRuntimeEndpointSignature(config: CustomProviderConfig | null): string | null {
  if (config?.auth?.method !== 'oauth') return null;
  return JSON.stringify((['claude-code', 'codex', 'pi'] as const).map((agent) => {
    const runtime = config.runtimes?.[agent];
    return { agent, baseUrl: runtime?.baseUrl ?? null, modelsUrl: runtime?.modelsUrl ?? null };
  }));
}

export type ProviderMutationCore = ReturnType<typeof createProviderMutationCore>;

export interface ProviderListing {
  complete: boolean;
  ids: ReadonlySet<string>;
  superseded?: AbortSignal;
}

export function createProviderMutationCore(deps: ProviderMutationDeps, env: ProviderMutationEnvironment) {
  const {
    store,
    customProviderRuntimeAgents: CUSTOM_PROVIDER_RUNTIME_AGENTS,
    splitCustomProviderHeaders,
    buildModelsFetchRequest,
    withAvailabilityPolicyMutation,
    enqueueDisableWrite,
    bindGeminiImageConnection,
    geminiImageConnectionId,
    notifyManagedOllamaRemoved,
    stopManagedLlamaCppService,
    readProviderConnectionIcons,
    setProviderConnectionIcon,
    readProviderPresentation,
    setProviderPresentation,
    writeProviderGroup,
    pruneProviderGroupBindings,
    detachRemovedProviders,
  } = env;

  const modelSourceConfigGenerations = new Map<string, symbol>();
  const withdrawalReviews = new Map<string, {
    revision: number; owner: ReturnType<typeof captureProviderOwnerSession>; superseded: AbortSignal[];
  }>();
  const currentWithdrawalReview = (providerId: string) => {
    const review = withdrawalReviews.get(providerId);
    return review && !review.superseded.some(signal => signal.aborted)
      && providerMutationOwnerMatches(review.owner) && review.revision === getProviderRouteCredentialRevision(providerId)
      ? review : undefined;
  };
  const listingReceipts = new Map<string, { providerId: string; agent: AgentKind; revision: number; configGeneration: symbol | undefined;
    owner: ReturnType<typeof captureProviderOwnerSession>; listing: ProviderListing }>();
  const listingReceiptIssuer = randomUUID();
  const invalidateListing = (providerId: string, agent: AgentKind) => {
    withdrawalReviews.delete(providerId);
    for (const [receipt, entry] of listingReceipts) {
      if (entry.providerId === providerId && entry.agent === agent) listingReceipts.delete(receipt);
    }
  };
  const issueListingReceipt = (providerId: string, agent: AgentKind, revision: number, configGeneration: symbol | undefined,
    listing: ProviderListing) => {
    const owner = captureProviderOwnerSession();
    const receipt = [listingReceiptIssuer, owner?.generation ?? '', randomUUID()].join('.');
    invalidateListing(providerId, agent);
    listingReceipts.set(receipt, { providerId, agent, revision, configGeneration, owner, listing });
    while (listingReceipts.size > 64) listingReceipts.delete(listingReceipts.keys().next().value!);
    return receipt;
  };
  const assertListingReceiptOwner = (receipt: string): void => {
    const [issuer, generation] = receipt.split('.');
    const current = captureProviderOwnerSession();
    assertProviderMutationOwner(listingReceipts.get(receipt)?.owner
      ?? (current && issuer === listingReceiptIssuer ? { ...current, generation: Number(generation) } : undefined));
  };
  const consumeListingReceipt = (receipt: string, providerId: string, agent: AgentKind): ProviderListing | undefined => {
    const entry = listingReceipts.get(receipt);
    const id = storedCustomProviderId(providerId);
    return !!entry && !entry.listing.superseded?.aborted && entry.providerId === id && entry.agent === agent
      && getProviderRouteCredentialRevision(id) === entry.revision
      && modelSourceConfigGenerations.get(id) === entry.configGeneration ? entry.listing : undefined;
  };
  const sanitizeModelSources = (
    config: CustomProviderConfig, previous: CustomProviderConfig | null,
    keys: Record<string, string>, headers: CustomProviderHeaderSecrets,
    credentialAgents: ReadonlySet<string> = new Set(),
    listings: ReadonlyMap<string, ProviderListing> = new Map(),
    complete = false,
    freshSourceModels?: Map<AgentKind, Set<string>>,
    preserveMissingOnRename = false,
  ): CustomProviderConfig => ({ ...config, runtimes: Object.fromEntries(
    Object.entries(config.runtimes).map(([agent, runtime]) => {
      if (!runtime) return [agent, runtime];
      const prior = previous?.runtimes[agent as AgentKind];
      const context = (r: typeof runtime, auth: typeof config.auth) =>
        JSON.stringify([r.baseUrl, r.modelsUrl, r.wireProtocol, r.requestPath, r.headers,
          auth?.method === 'apiKey' || !auth ? null : auth]);
      const sameContext = !!prior && !credentialAgents.has(agent)
        && context(prior, previous?.auth) === context(runtime, config.auth);
      let signatures: string[] = [];
      if (runtime.models.some(model => model.discoverySnapshotId || model.discoveredSource?.snapshotId)
        && (!previous || config.auth?.method !== 'oauth')) {
        try {
          const storedKey = previous ? deps.readCustomProviderKeyForMutation(config.id, agent as AgentKind) : null;
          const storedHeaders = previous ? deps.readCustomProviderHeadersForMutation(config.id, agent as AgentKind) : null;
          const request = buildModelsFetchRequest({ agent: agent as AgentKind,
            baseUrl: runtime.baseUrl, modelsUrl: runtime.modelsUrl, catalogPresetId: runtime.catalogPresetId,
            wireProtocol: runtime.wireProtocol, authMethod: config.auth?.method ?? 'apiKey',
            apiKey: keys[agent] ?? (typeof storedKey === 'string' ? storedKey : undefined),
            headers: { ...runtime.headers, ...(headers[agent as AgentKind]
              ?? (typeof storedHeaders === 'object' ? storedHeaders : {})) },
          });
          signatures = [modelSourceRequestSignature(request.url, request.init)];
          const requestUrl = new URL(request.url);
          if (requestUrl.searchParams.has('client_version')) {
            requestUrl.searchParams.delete('client_version');
            signatures.push(modelSourceRequestSignature(requestUrl.toString(), request.init));
          }
        } catch { }
      }
      const freshIds = new Set<string>();
      freshSourceModels?.set(agent as AgentKind, freshIds);
      return [agent, { ...runtime, models: runtime.models.map(model => {
        const previousModel = prior?.models.find(m => m.id === model.id);
        const priorModel = sameContext ? previousModel : undefined;
        const old = priorModel?.discoveredSource;
        const source = model.discoveredSource;
        const accepted = signatures.length > 0
          ? signatures.some(signature => acceptsModelSourceSnapshot(
            model.id, source, config.id, agent as AgentKind, signature, model.discoverySnapshotId ?? source?.snapshotId))
          : acceptsModelSourceSnapshot(
            model.id, source, config.id, agent as AgentKind, undefined, model.discoverySnapshotId ?? source?.snapshotId);
        const { discoveredSource: _source, listedUpstream: submittedListed, missingUpstream: submittedMissing, ...rest } = model;
        if (accepted && signatures.length && source?.snapshotId &&
          source.snapshotId !== previousModel?.discoveredSource?.snapshotId &&
          (model.route?.baseUrl ?? runtime.baseUrl).trim().replace(/\/+$/, '') === runtime.baseUrl.trim().replace(/\/+$/, '') &&
          (model.route?.wireProtocol ?? runtime.wireProtocol) === runtime.wireProtocol &&
          (model.route?.requestPath ?? runtime.requestPath ?? '') === (runtime.requestPath ?? '')) {
          freshIds.add(model.id);
        }
        const listing = listings.get(agent);
        const listedUpstream = sameContext && ((listing && submittedListed === true) || (priorModel?.listedUpstream === true
          && JSON.stringify(priorModel.route ?? null) === JSON.stringify(model.route ?? null)));
        const missingUpstream = listedUpstream && !listing?.ids.has(model.id) && (complete
          ? submittedMissing === true
          : priorModel?.missingUpstream && (listings.size > 0 || submittedMissing === true || preserveMissingOnRename));
        const glmRow = model.id === GLM_REALTIME_FLASH && (isGlmApiBase(runtime.baseUrl) || isGlmPresetRoute(runtime.baseUrl, runtime.catalogPresetId)
          || (prior && (isGlmApiBase(prior.baseUrl) || isGlmPresetRoute(prior.baseUrl, prior.catalogPresetId))));
        const savedModel = glmRow && !(accepted && signatures.length) && !hasGlmFlashDiscovery(priorModel)
          ? clearGlmFlashDiscovery(rest) : rest;
        return { ...savedModel, ...((accepted ? source : old) ? { discoveredSource: accepted ? source : old } : {}),
          ...(listedUpstream ? { listedUpstream: true as const } : {}),
          ...(missingUpstream ? { missingUpstream: true as const } : {}) };
      }) }];
    }),
  ) });

  const oauthMutationGeneration = new Map<string, symbol>();
  const beginOAuthMutation = (providerId: string): symbol => {
    const generation = Symbol(providerId);
    oauthMutationGeneration.set(providerId, generation);
    return generation;
  };
  const isOAuthMutationCurrent = (providerId: string, generation: symbol): boolean =>
    oauthMutationGeneration.get(providerId) === generation;
  const finishOAuthMutation = (providerId: string, generation: symbol): void => {
    if (isOAuthMutationCurrent(providerId, generation)) {
      oauthMutationGeneration.delete(providerId);
    }
  };

  const providerConfigMutationCounts = new Map<string, number>();
  const providerConfigMutationTails = new Map<string, Promise<void>>();
  const assertProviderConfigStable = (providerId: string): void => {
    if (providerConfigMutationCounts.has(storedCustomProviderId(providerId)))
      throwIpcError('PRECONDITION_FAILED', 'Connection is changing');
  };
  const beginProviderConfigMutation = (providerId: string): void => {
    providerConfigMutationCounts.set(
      providerId,
      (providerConfigMutationCounts.get(providerId) ?? 0) + 1,
    );
  };
  const finishProviderConfigMutation = (providerId: string): void => {
    const remaining = (providerConfigMutationCounts.get(providerId) ?? 1) - 1;
    if (remaining <= 0) providerConfigMutationCounts.delete(providerId);
    else providerConfigMutationCounts.set(providerId, remaining);
  };
  const withProviderConfigMutation = async <T>(
    providerId: string,
    operation: (commitRouteMutation: () => void) => Promise<T>,
  ): Promise<T> => {
    const finishRouteMutation = deps.beginRouteMutation(providerId);
    const commitRouteMutation = (): void => finishRouteMutation.commit?.();
    const previous = providerConfigMutationTails.get(providerId) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.catch(() => undefined).then(() => gate);
    providerConfigMutationTails.set(providerId, tail);
    beginProviderConfigMutation(providerId);
    try {
      await previous.catch(() => undefined);
      return await withAvailabilityPolicyMutation(providerId, () => operation(commitRouteMutation));
    } catch (error) {
      if (!env.holdStopsWrites?.refusedAfterWrite(error)) throw error;
      commitRouteMutation();
      await refreshCatalogAfterCommit(STOPPED_REFRESH);
      deps.broadcastChanged();
      throwIpcError('PRECONDITION_FAILED', PROVIDER_CREDENTIALS_NOT_WRITTEN);
    } finally {
      release();
      if (providerConfigMutationTails.get(providerId) === tail) {
        providerConfigMutationTails.delete(providerId);
      }
      finishProviderConfigMutation(providerId);
      finishRouteMutation();
    }
  };
  type KeySnapshot = {
    agent: AgentKind;
    previous: string | null | UnrecoverableProviderCredential;
  };
  type KeyMutation = { agent: AgentKind; replacement: string | null };
  const endpointChangedForAgent = (
    config: CustomProviderConfig,
    previous: CustomProviderConfig | null | undefined,
    agent: AgentKind,
  ): boolean => {
    const prevRt = previous?.runtimes[agent];
    const nextRt = config.runtimes[agent];
    if (!prevRt || !nextRt) return false;
    const norm = (value: string | null | undefined): string => (value ?? '').trim();
    return (
      norm(prevRt.baseUrl) !== norm(nextRt.baseUrl) ||
      norm(prevRt.modelsUrl) !== norm(nextRt.modelsUrl)
    );
  };
  const restoreProviderKeys = (providerId: string, snapshots: readonly KeySnapshot[]): boolean => {
    let restored = true;
    for (const { agent, previous } of [...snapshots].reverse()) {
      if (typeof previous === 'string') {
        if (!deps.storeCustomProviderKey(providerId, agent, previous)) restored = false;
      } else if (!deps.removeCustomProviderKey(providerId, agent).success) {
        restored = false;
      }
    }
    return restored;
  };
  const planProviderKeyMutations = (
    config: CustomProviderConfig,
    keys: RuntimeKeys,
    mode: 'create' | 'update',
    previous?: CustomProviderConfig | null,
  ): KeyMutation[] => {
    const mutations: KeyMutation[] = [];
    const usesApiKey = !config.auth || config.auth.method === 'apiKey';
    const previouslyUsedApiKey = !previous?.auth || previous.auth.method === 'apiKey';
    for (const agent of VALID_AGENTS as readonly AgentKind[]) {
      const replacement = keys[agent]?.trim();
      if (mode === 'create') {
        if (usesApiKey && config.runtimes[agent] && replacement) {
          mutations.push({ agent, replacement });
        }
        continue;
      }
      if (!config.runtimes[agent]) {
        if (previous?.runtimes[agent]) mutations.push({ agent, replacement: null });
        continue;
      }
      if (!usesApiKey) {
        if (previouslyUsedApiKey) mutations.push({ agent, replacement: null });
        continue;
      }
      if (replacement) mutations.push({ agent, replacement });
      else if (endpointChangedForAgent(config, previous, agent)) {
        mutations.push({ agent, replacement: null });
      }
    }
    return mutations;
  };
  const effectiveProviderKeyMutations = (
    providerId: string,
    mutations: readonly KeyMutation[],
  ): KeyMutation[] =>
    mutations.filter((mutation) => {
      let previous: string | null | UnrecoverableProviderCredential;
      try {
        previous = deps.readCustomProviderKeyForMutation(providerId, mutation.agent);
      } catch {
        throwIpcError('INTERNAL', `failed to read existing ${mutation.agent} provider credential`);
      }
      return previous !== mutation.replacement;
    });
  const stageProviderKeys = (
    providerId: string,
    mutations: readonly KeyMutation[],
    markCredentialStateUncertain?: () => void,
    deferUnrecoverableRemovals = false,
  ): { snapshots: KeySnapshot[]; deferredUnrecoverableAgents: AgentKind[] } => {
    const snapshots: KeySnapshot[] = [];
    const deferredUnrecoverableAgents: AgentKind[] = [];
    try {
      for (const { agent, replacement } of mutations) {
        let previous: string | null | UnrecoverableProviderCredential;
        try {
          previous = deps.readCustomProviderKeyForMutation(providerId, agent);
        } catch {
          throwIpcError('INTERNAL', `failed to read existing ${agent} provider credential`);
        }
        const unrecoverable = typeof previous === 'symbol';
        if (unrecoverable && replacement === null) {
          if (deferUnrecoverableRemovals) {
            deferredUnrecoverableAgents.push(agent);
            continue;
          }
          throwIpcError(
            'INTERNAL',
            `existing ${agent} provider credential cannot be decrypted; enter a new API key to replace it first`,
          );
        }
        if (!unrecoverable) snapshots.push({ agent, previous });
        const succeeded =
          replacement === null
            ? deps.removeCustomProviderKey(providerId, agent).success
            : deps.storeCustomProviderKey(providerId, agent, replacement);
        if (!succeeded) {
          throwIpcError('INTERNAL', `failed to update ${agent} provider credential`);
        }
        if (unrecoverable) snapshots.push({ agent, previous });
      }
      return { snapshots, deferredUnrecoverableAgents };
    } catch (error) {
      if (!restoreProviderKeys(providerId, snapshots)) {
        markCredentialStateUncertain?.();
        throwIpcError('INTERNAL', 'provider credential update failed and could not be rolled back');
      }
      throw error;
    }
  };
  type HeaderSnapshot = {
    agent: AgentKind;
    previous: Record<string, string> | null | UnrecoverableProviderCredential;
  };
  type HeaderMutation = {
    agent: AgentKind;
    replacement: Record<string, string> | null;
  };
  const restoreProviderHeaders = (
    providerId: string,
    snapshots: readonly HeaderSnapshot[],
  ): boolean => {
    let restored = true;
    for (const { agent, previous } of [...snapshots].reverse()) {
      if (previous && typeof previous === 'object') {
        if (!deps.storeCustomProviderHeaders(providerId, agent, previous)) restored = false;
      } else if (!deps.removeCustomProviderHeaders(providerId, agent).success) {
        restored = false;
      }
    }
    return restored;
  };
  const planProviderHeaderMutations = (
    config: CustomProviderConfig,
    headers: CustomProviderHeaderSecrets,
    mode: 'create' | 'update' | 'delete',
    previous?: CustomProviderConfig | null,
  ): HeaderMutation[] => {
    const usesApiKey = !config.auth || config.auth.method === 'apiKey';
    const previouslyUsedApiKey = !previous?.auth || previous.auth.method === 'apiKey';
    const mutations: HeaderMutation[] = [];
    for (const agent of CUSTOM_PROVIDER_RUNTIME_AGENTS) {
      const replacement = headers[agent];
      if (mode === 'create') {
        if (config.runtimes[agent] && replacement) mutations.push({ agent, replacement });
        continue;
      }
      if (mode === 'delete') {
        mutations.push({ agent, replacement: null });
        continue;
      }
      if (!config.runtimes[agent]) {
        if (previous?.runtimes[agent]) mutations.push({ agent, replacement: null });
        continue;
      }
      if (!usesApiKey) {
        if (previouslyUsedApiKey) mutations.push({ agent, replacement: null });
        continue;
      }
      if (replacement) {
        mutations.push({ agent, replacement });
      } else if (endpointChangedForAgent(config, previous, agent)) {
        mutations.push({ agent, replacement: null });
      }
    }
    return mutations;
  };
  const providerHeadersEqual = (
    left: Record<string, string> | null,
    right: Record<string, string> | null,
  ): boolean => {
    const leftEntries = Object.entries(left ?? {});
    const rightEntries = Object.entries(right ?? {});
    return (
      leftEntries.length === rightEntries.length &&
      leftEntries.every(([name, value]) => right?.[name] === value)
    );
  };
  const effectiveProviderHeaderMutations = (
    providerId: string,
    mutations: readonly HeaderMutation[],
  ): HeaderMutation[] =>
    mutations.filter((mutation) => {
      let previous: Record<string, string> | null | UnrecoverableProviderCredential;
      try {
        previous = deps.readCustomProviderHeadersForMutation(providerId, mutation.agent);
      } catch {
        throwIpcError('INTERNAL', `failed to read existing ${mutation.agent} provider headers`);
      }
      return typeof previous === 'symbol' || !providerHeadersEqual(previous, mutation.replacement);
    });
  const stageProviderHeaders = (
    providerId: string,
    mutations: readonly HeaderMutation[],
    markCredentialStateUncertain?: () => void,
    deferUnrecoverableRemovals = false,
  ): { snapshots: HeaderSnapshot[]; deferredUnrecoverableAgents: AgentKind[] } => {
    const snapshots: HeaderSnapshot[] = [];
    const deferredUnrecoverableAgents: AgentKind[] = [];
    try {
      for (const { agent, replacement } of mutations) {
        let previous: Record<string, string> | null | UnrecoverableProviderCredential;
        try {
          previous = deps.readCustomProviderHeadersForMutation(providerId, agent);
        } catch {
          throwIpcError('INTERNAL', `failed to read existing ${agent} provider headers`);
        }
        const unrecoverable = typeof previous === 'symbol';
        if (unrecoverable && !replacement) {
          if (deferUnrecoverableRemovals) {
            deferredUnrecoverableAgents.push(agent);
            continue;
          }
          throwIpcError(
            'INTERNAL',
            `existing ${agent} provider headers cannot be decrypted; enter new headers to replace them first`,
          );
        }
        if (!unrecoverable) snapshots.push({ agent, previous });
        const succeeded = replacement
          ? deps.storeCustomProviderHeaders(providerId, agent, replacement)
          : deps.removeCustomProviderHeaders(providerId, agent).success;
        if (!succeeded) {
          throwIpcError('INTERNAL', `failed to update ${agent} provider headers`);
        }
        if (unrecoverable) snapshots.push({ agent, previous });
      }
      return { snapshots, deferredUnrecoverableAgents };
    } catch (error) {
      if (!restoreProviderHeaders(providerId, snapshots)) {
        markCredentialStateUncertain?.();
        throwIpcError('INTERNAL', 'provider header update failed and could not be rolled back');
      }
      throw error;
    }
  };
  const stageProviderCredentials = (
    providerId: string,
    keyMutations: readonly KeyMutation[],
    headerMutations: readonly HeaderMutation[],
    markCredentialStateUncertain?: () => void,
    options?: { deferUnrecoverableRemovals?: boolean },
  ): {
    keySnapshots: KeySnapshot[];
    headerSnapshots: HeaderSnapshot[];
    deferredUnrecoverableKeyAgents: AgentKind[];
    deferredUnrecoverableHeaderAgents: AgentKind[];
  } => {
    const deferUnrecoverableRemovals = options?.deferUnrecoverableRemovals === true;
    const stagedKeys = stageProviderKeys(
      providerId,
      keyMutations,
      markCredentialStateUncertain,
      deferUnrecoverableRemovals,
    );
    try {
      const stagedHeaders = stageProviderHeaders(
        providerId,
        headerMutations,
        markCredentialStateUncertain,
        deferUnrecoverableRemovals,
      );
      return {
        keySnapshots: stagedKeys.snapshots,
        headerSnapshots: stagedHeaders.snapshots,
        deferredUnrecoverableKeyAgents: stagedKeys.deferredUnrecoverableAgents,
        deferredUnrecoverableHeaderAgents: stagedHeaders.deferredUnrecoverableAgents,
      };
    } catch (error) {
      if (!restoreProviderKeys(providerId, stagedKeys.snapshots)) {
        markCredentialStateUncertain?.();
        throwIpcError('INTERNAL', 'provider credential update failed and could not be rolled back');
      }
      throw error;
    }
  };
  const restoreProviderCredentials = (
    providerId: string,
    snapshots: { keySnapshots: readonly KeySnapshot[]; headerSnapshots: readonly HeaderSnapshot[] },
  ): boolean => {
    const headersRestored = restoreProviderHeaders(providerId, snapshots.headerSnapshots);
    const keysRestored = restoreProviderKeys(providerId, snapshots.keySnapshots);
    return headersRestored && keysRestored;
  };

  const captureProviderOwnerSession = () => deps.currentOwnerSession?.();
  const providerMutationOwnerMatches = (
    ownerAtIngress: { dataOwnerId: string | null; generation: number } | undefined,
  ): boolean => {
    if (!deps.currentOwnerSession || !ownerAtIngress) return true;
    const current = deps.currentOwnerSession();
    return (
      current.dataOwnerId === ownerAtIngress.dataOwnerId &&
      current.generation === ownerAtIngress.generation
    );
  };
  const assertProviderMutationOwner = (
    ownerAtIngress: { dataOwnerId: string | null; generation: number } | undefined,
    message = 'active account changed during provider mutation',
  ): void => {
    if (!providerMutationOwnerMatches(ownerAtIngress)) {
      throwIpcError('INTERNAL', message);
    }
  };

  async function refreshCatalogAfterCommit(options?: CatalogRefreshOptions): Promise<void> {
    try {
      await deps.refreshCatalog(options);
    } catch {
      log.warn('provider catalog refresh failed after committed configuration change');
    }
  }

  async function afterChange(
    codexHostPrepared: boolean,
    commitRouteMutation?: () => void,
    refresh?: CatalogRefreshOptions,
  ): Promise<void> {
    commitRouteMutation?.();
    try {
      await refreshCatalogAfterCommit(refresh);
    } finally {
      if (codexHostPrepared) {
        if (!deps.finalizeCodexCustomProviderHostChange) {
          throwIpcError('INTERNAL', 'local Codex Host reload is unavailable');
        }
        try {
          await deps.finalizeCodexCustomProviderHostChange();
        } catch {
          log.warn('provider runtime refresh failed after committed configuration change');
        }
      }
    }
    deps.broadcastChanged();
  }

  async function prepareCodexCustomProviderChange(
    required: boolean,
    options: CustomProviderUpdateOptions,
    ownerAtIngress: ReturnType<typeof captureProviderOwnerSession>,
  ): Promise<{ prepared: boolean; confirmation: CustomProviderUpdateResult | null }> {
    if (!required) return { prepared: false, confirmation: null };
    const busySessionIds = deps.listBusyLocalCodexSessionIds?.() ?? [];
    const policy: CodexImageGenerationRestartPolicy | undefined =
      options.codexImageGenerationRestartPolicy;
    if (busySessionIds.length > 0 && options.source === 'manual-settings' && !policy) {
      return {
        prepared: false,
        confirmation: {
          ok: false,
          confirmationRequired: 'codex-image-generation-reload',
          busyCount: busySessionIds.length,
        },
      };
    }
    if (!deps.prepareCodexCustomProviderHostChange || !deps.finalizeCodexCustomProviderHostChange) {
      throwIpcError('INTERNAL', 'local Codex Host reload is unavailable');
    }
    await deps.prepareCodexCustomProviderHostChange();
    assertProviderMutationOwner(ownerAtIngress);
    return { prepared: true, confirmation: null };
  }

  function clearCredentials(providerId: string): void {
    for (const agent of VALID_AGENTS as readonly AgentKind[]) {
      if (deps.readCustomProviderKeyForMutation(providerId, agent) !== null
        && !deps.removeCustomProviderKey(providerId, agent).success) throwIpcError('INTERNAL', `failed to update ${agent} provider credential`);
    }
    for (const agent of CUSTOM_PROVIDER_RUNTIME_AGENTS) {
      if (deps.readCustomProviderHeadersForMutation(providerId, agent) !== null
        && !deps.removeCustomProviderHeaders(providerId, agent).success) throwIpcError('INTERNAL', `failed to update ${agent} provider headers`);
    }
  }
  async function clearLeftovers(providerId: string): Promise<void> {
    clearCredentials(providerId);
    const runtimeId = runtimeCustomProviderId(providerId);
    if (Object.hasOwn(readProviderConnectionIcons(), runtimeId)) await setProviderConnectionIcon(runtimeId, null);
    let named = false;
    try { named = readProviderPresentation(runtimeId, { allowSideEffects: false }).name !== undefined; } catch { }
    if (named) await setProviderPresentation(runtimeId, { name: null });
  }
  function clearOrphanCredentials(providerId: string): Promise<boolean> {
    const id = storedCustomProviderId(providerId);
    return withProviderConfigMutation(id, async () => {
      if (await store.customProviderExists(id)) return false;
      clearCredentials(id);
      return true;
    });
  }

  async function clearCredentialModelSources(providerId: string, isCurrent: () => boolean): Promise<void> {
    const runtimeId = runtimeCustomProviderId(providerId);
    const source = (deps.getModelCatalog().providers ?? []).find(provider => provider.id === runtimeId);
    if (!source || !Object.values(source.models ?? {}).some(models => models?.some(model => model.discoveredSource))) return;
    const previous = await store.getCustomProvider(storedCustomProviderId(providerId));
    if (!previous || !isCurrent()) return;
    const next = { ...previous, runtimes: Object.fromEntries(Object.entries(previous.runtimes).map(([agent, runtime]) => [
      agent, runtime && { ...runtime, models: runtime.models.map(({ discoveredSource: _source, ...model }) => model) },
    ])) };
    if (!await store.updateCustomProviderIfUnchanged(previous.id, previous, next)) {
      if (isCurrent()) throwIpcError('INTERNAL', 'provider changed while invalidating model sources');
      return;
    }
    if (isCurrent()) await deps.refreshCatalog();
  }

  async function createCustomProvider(
    config: CustomProviderConfig,
    keys: RuntimeKeys,
    options: CustomProviderUpdateOptions,
    assertActionCurrent?: () => Promise<void>,
  ): Promise<CustomProviderUpdateResult> {
    if (options.bindGeminiImages) {
      const routes = Object.entries(config.runtimes);
      if (config.auth && config.auth.method !== 'apiKey' || !routes.length || routes.some(([agent, route]) =>
        !isGeminiChatEndpoint(route?.baseUrl) || !keys[agent as AgentKind]?.trim())
        || new Set(Object.values(keys).map(key => key.trim())).size !== 1) {
        throwIpcError('INVALID_PARAMS', 'Gemini image generation requires one Google AI Studio key');
      }
    }
    if (isByokProviderId(config.id) || deps.isOrganizationManagedProviderId(config.id)) {
      throwIpcError('PERMISSION_DENIED', 'Enterprise connections are managed by your organization');
    }
    if (isManagedSidecarProviderId(config.id)) {
      throwIpcError(
        'PERMISSION_DENIED',
        'managed local providers cannot be created from the custom form',
      );
    }
    const separated = splitCustomProviderHeaders(config);
    const ownerAtIngress = captureProviderOwnerSession();
    return withProviderConfigMutation(config.id, async (commitRouteMutation) => {
      let codexHostPrepared = false;
      assertProviderMutationOwner(ownerAtIngress);
      if (await store.customProviderExists(config.id)) {
        throwIpcError('ALREADY_EXISTS', `custom provider '${config.id}' already exists`);
      }
      assertProviderMutationOwner(ownerAtIngress);
      separated.config = sanitizeModelSources(separated.config, null, keys, separated.headers);
      const targetCodexConfigSignature =
        deps.codexCustomProviderConfigSignature?.(separated.config) ?? '';
      if (assertActionCurrent) await assertActionCurrent();
      assertProviderMutationOwner(ownerAtIngress);
      const preparation = await prepareCodexCustomProviderChange(
        targetCodexConfigSignature.length > 0,
        options,
        ownerAtIngress,
      );
      if (preparation.confirmation) return preparation.confirmation;
      codexHostPrepared = preparation.prepared;
      try {
        if (assertActionCurrent) await assertActionCurrent();
        assertProviderMutationOwner(ownerAtIngress);
        if (env.holdStopsWrites) await clearLeftovers(config.id);
        const credentialSnapshots = stageProviderCredentials(
          config.id,
          planProviderKeyMutations(config, keys, 'create'),
          planProviderHeaderMutations(config, separated.headers, 'create'),
          commitRouteMutation,
        );
        try {
          deps.stageClearRemoteProviderAccess(runtimeCustomProviderId(config.id));
          await store.createCustomProvider(separated.config);
          assertProviderMutationOwner(ownerAtIngress);
          if (options.bindGeminiImages) {
            try {
              await bindGeminiImageConnection(config.id);
            } catch (error) {
              assertProviderMutationOwner(ownerAtIngress);
              await store.deleteCustomProvider(config.id);
              throw error;
            }
          }
        } catch (error) {
          assertProviderMutationOwner(ownerAtIngress);
          if (!restoreProviderCredentials(config.id, credentialSnapshots)) {
            commitRouteMutation();
            throwIpcError(
              'INTERNAL',
              'provider creation failed and credentials could not be rolled back',
            );
          }
          throw error;
        }
        assertProviderMutationOwner(ownerAtIngress);
        clearModelGroupCustomProviderDeletion(activeOwnerScopeKey(), runtimeCustomProviderId(config.id));
        await afterChange(codexHostPrepared, commitRouteMutation);
        assertProviderMutationOwner(ownerAtIngress);
        return { ok: true };
      } finally {
        if (codexHostPrepared) deps.cancelCodexCustomProviderHostChange?.();
      }
    });
  }

  async function updateCustomProvider(
    input: CustomProviderConfig,
    keys: RuntimeKeys,
    options: CustomProviderUpdateOptions,
    resolveLatest?: (current: CustomProviderConfig) => CustomProviderConfig,
    assertActionCurrent?: () => Promise<void>,
  ): Promise<CustomProviderUpdateResult> {
    let config = input;
    if (deps.isOrganizationManagedProviderId(config.id)) {
      throwIpcError('PERMISSION_DENIED', 'Enterprise connections are managed by your organization');
    }
    if (isManagedSidecarProviderId(config.id)) {
      throwIpcError(
        'PERMISSION_DENIED',
        'managed local providers cannot be edited from the custom form',
      );
    }
    let separated = splitCustomProviderHeaders(config);
    for (const receipt of Object.values(options.listingReceipts ?? {})) assertListingReceiptOwner(receipt);
    const ownerAtIngress = captureProviderOwnerSession();
    return withProviderConfigMutation(config.id, async (commitRouteMutation) => {
      let generation: symbol | null = null;
      let codexHostPrepared = false;
      let speechReferenceAdded = false;
      let withdrawnResult: { removed: { agent: AgentKind; modelId: string }[]; goneIds: string[] } | null = null;
      try {
        assertProviderMutationOwner(ownerAtIngress);
        const previous = await store.getCustomProvider(config.id);
        assertProviderMutationOwner(ownerAtIngress);
        if (!previous) throwIpcError('NOT_FOUND', `custom provider '${config.id}' not found`);
        const review = options.removeWithdrawnModels ? currentWithdrawalReview(config.id) : undefined;
        if (options.removeWithdrawnModels) {
          if (Object.keys(keys).length) throwIpcError('INVALID_PARAMS', 'withdrawal removal cannot change credentials');
          if (!review) return { ok: true, withdrawnRemoved: [], withdrawnGoneIds: [] };
          const result = removeConfirmedWithdrawnModels(previous, options.removeWithdrawnModels);
          config = result.config;
          withdrawnResult = { removed: result.removed, goneIds: result.goneIds };
          const validation = validateCustomProviderConfig(config, { allowLegacyXai: true });
          if (!validation.ok) throwIpcError(validation.code, validation.message);
          separated = splitCustomProviderHeaders(config);
        } else if (options.appendSpeechModelsOnly || options.appendRealtimeModelsOnly) {
          if (Object.keys(keys).length) throwIpcError('INVALID_PARAMS', 'speech additions cannot change credentials');
          try {
            config = appendSpeechModels(previous, config, deps.listPresets(),
              options.appendRealtimeModelsOnly ? 'realtime' : 'audio_speech', deps.getModelCatalog().modelRegistry);
          }
          catch { throwIpcError('INVALID_PARAMS', 'connection changed or invalid speech additions'); }
          const validation = validateCustomProviderConfig(config, { allowLegacyXai: true });
          if (!validation.ok) throwIpcError(validation.code, validation.message);
          separated = splitCustomProviderHeaders(config);
        } else if (resolveLatest || options.originalEndpoints) {
          config = resolveLatest?.(previous) ?? keepUneditedEndpoints(config, previous, options.originalEndpoints!, keys,
            new Set(effectiveProviderHeaderMutations(config.id,
              planProviderHeaderMutations(config, separated.headers, 'update', previous)
                .filter(mutation => mutation.replacement !== null)).map(mutation => mutation.agent)),
            deps.listPresets());
          const latestValidation = validateCustomProviderConfig(config, { allowLegacyXai: true });
          if (!latestValidation.ok) throwIpcError(latestValidation.code, latestValidation.message);
          separated = splitCustomProviderHeaders(config);
        }
        if (options.speechReferenceRefreshAgents) {
          const providers = await deps.listProviders({ allowSideEffects: false, snapshotOnly: true });
          assertProviderMutationOwner(ownerAtIngress);
          const provider = providers.find(p => p.id === runtimeCustomProviderId(config.id));
          const reference = provider && missingSpeechReference(
            provider, config, new Set(options.speechReferenceRefreshAgents), deps.getModelCatalog(),
          );
          if (reference) {
            config = structuredClone(config);
            config.runtimes[reference.agent]!.models.push(reference.model);
            const validation = validateCustomProviderConfig(config, { allowLegacyXai: true });
            if (!validation.ok) throwIpcError(validation.code, validation.message);
            separated = splitCustomProviderHeaders(config);
            speechReferenceAdded = true;
          }
        }
        const listings = new Map<string, ProviderListing>();
        for (const [agent, receipt] of Object.entries(options.listingReceipts ?? {})) {
          const listing = consumeListingReceipt(receipt, config.id, agent as AgentKind);
          if (listing) listings.set(agent, listing);
          else if (options.originalEndpoints) throwIpcError('PRECONDITION_FAILED', PROVIDER_CONNECTION_CHANGED);
        }
        generation = beginOAuthMutation(config.id);
        const authMethodChanged =
          (previous.auth?.method ?? 'apiKey') !== (config.auth?.method ?? 'apiKey');
        const oauthBindingChanged =
          ((previous.auth?.method === 'oauth' || config.auth?.method === 'oauth')
            && customProviderAuthBinding(previous) !== customProviderAuthBinding(config))
          || oauthRuntimeEndpointSignature(previous) !== oauthRuntimeEndpointSignature(config);
        const shouldResetOAuth = authMethodChanged || oauthBindingChanged;
        assertProviderMutationOwner(ownerAtIngress);
        const googleAgents = (VALID_AGENTS as readonly AgentKind[]).filter(agent =>
          isGeminiChatEndpoint(config.runtimes[agent]?.baseUrl));
        if (googleAgents.some(agent => keys[agent]?.trim()) &&
          googleAgents.length > 1 && geminiImageConnectionId() === config.id) {
          const replacements = new Set(googleAgents.map(agent => keys[agent]?.trim()).filter(Boolean));
          if (replacements.size > 1) throwIpcError('INVALID_PARAMS', 'Use one Google Gemini API key');
          for (const agent of googleAgents) keys[agent] = [...replacements][0];
        }
        const keyMutations = effectiveProviderKeyMutations(
          config.id,
          planProviderKeyMutations(config, keys, 'update', previous),
        );
        const headerMutations = effectiveProviderHeaderMutations(
          config.id,
          planProviderHeaderMutations(config, separated.headers, 'update', previous),
        );
        const complete = listings.size > 0 && Object.keys(config.runtimes).every(agent => listings.get(agent)?.complete);
        const freshSourceModels = new Map<AgentKind, Set<string>>();
        separated.config = sanitizeModelSources(separated.config, previous, keys, separated.headers,
          new Set([...keyMutations, ...headerMutations].map(mutation => mutation.agent)), listings, complete, freshSourceModels,
          options.originalEndpoints !== undefined && config.name !== previous.name);
        const codexCredentialGenerationChanged =
          keyMutations.some((mutation) => mutation.agent === 'codex') ||
          headerMutations.some((mutation) => mutation.agent === 'codex') ||
          authMethodChanged ||
          (config.auth?.method === 'oauth' && oauthBindingChanged);
        const previousCodexConfigSignature =
          deps.codexCustomProviderConfigSignature?.(previous) ?? '';
        const targetCodexConfigSignature =
          deps.codexCustomProviderConfigSignature?.(separated.config) ?? '';
        const codexHostChangeRequired =
          previousCodexConfigSignature !== targetCodexConfigSignature ||
          (codexCredentialGenerationChanged &&
            (previousCodexConfigSignature.length > 0 || targetCodexConfigSignature.length > 0));
        if (assertActionCurrent) await assertActionCurrent();
        assertProviderMutationOwner(ownerAtIngress);
        const preparation = await prepareCodexCustomProviderChange(
          codexHostChangeRequired,
          options,
          ownerAtIngress,
        );
        if (preparation.confirmation) return preparation.confirmation;
        codexHostPrepared = preparation.prepared;
        if (assertActionCurrent) await assertActionCurrent();
        assertProviderMutationOwner(ownerAtIngress);
        const keysAfterCommit: KeyMutation[] = [];
        const headersAfterCommit: HeaderMutation[] = [];
        const clearedFirst = <M extends KeyMutation | HeaderMutation>(mutations: readonly M[], replacements: M[], kind: 'key' | 'headers'): M[] =>
          !env.holdStopsWrites ? [...mutations] : mutations.flatMap((mutation) => {
            const { agent, replacement } = mutation;
            if (replacement === null) return [mutation];
            replacements.push(mutation);
            const now = kind === 'key'
              ? deps.readCustomProviderKeyForMutation(config.id, agent)
              : deps.readCustomProviderHeadersForMutation(config.id, agent);
            return now !== null && typeof now !== 'symbol' ? [{ ...mutation, replacement: null }] : [];
          });
        const credentialSnapshots = stageProviderCredentials(
          config.id,
          clearedFirst(keyMutations, keysAfterCommit, 'key'),
          clearedFirst(headerMutations, headersAfterCommit, 'headers'),
          commitRouteMutation,
        );
        if (shouldResetOAuth) deps.oauthCancel(config.id);
        let restoreOAuthCredentials: (() => boolean) | null = null;
        let updated: CustomProviderConfig | null;
        try {
          if (shouldResetOAuth) {
            assertProviderMutationOwner(ownerAtIngress);
            restoreOAuthCredentials = deps.removeOAuthCredentials(config.id);
            if (!restoreOAuthCredentials) {
              throwIpcError('INTERNAL', 'failed to remove existing OAuth credentials');
            }
          }
          updated = await store.updateCustomProvider(config.id, separated.config, undefined, { freshSourceModels });
          assertProviderMutationOwner(ownerAtIngress);
        } catch (err) {
          assertProviderMutationOwner(ownerAtIngress);
          const oauthRestored = !restoreOAuthCredentials || restoreOAuthCredentials();
          const credentialsRestored = restoreProviderCredentials(config.id, credentialSnapshots);
          if (!oauthRestored || !credentialsRestored) {
            commitRouteMutation();
            throwIpcError(
              'INTERNAL',
              'provider update failed and existing credentials could not be restored',
            );
          }
          throw err;
        }
        if (!updated) {
          assertProviderMutationOwner(ownerAtIngress);
          const oauthRestored = !restoreOAuthCredentials || restoreOAuthCredentials();
          const credentialsRestored = restoreProviderCredentials(config.id, credentialSnapshots);
          if (!oauthRestored || !credentialsRestored) {
            commitRouteMutation();
            throwIpcError(
              'INTERNAL',
              'provider disappeared during update and existing credentials could not be restored',
            );
          }
          throwIpcError('NOT_FOUND', `custom provider '${config.id}' not found`);
        }
        assertProviderMutationOwner(ownerAtIngress);
        let stopped = false;
        let credentialFailure = false;
        let rollbackFailed = false;
        try {
          stageProviderCredentials(config.id, keysAfterCommit, headersAfterCommit, () => { rollbackFailed = true; });
        } catch (error) {
          if (env.holdStopsWrites?.refusedAfterWrite(error)) {
            stopped = true;
          } else {
            credentialFailure = true;
            assertProviderMutationOwner(ownerAtIngress);
            if (!rollbackFailed) {
              try {
                const rowRestored = await store.updateCustomProviderIfUnchanged(config.id, updated, previous, undefined, { restoreSnapshot: true });
                assertProviderMutationOwner(ownerAtIngress);
                if (rowRestored) {
                  const oauthRestored = !restoreOAuthCredentials || restoreOAuthCredentials();
                  const credentialsRestored = restoreProviderCredentials(config.id, credentialSnapshots);
                  rollbackFailed = !oauthRestored || !credentialsRestored;
                } else {
                  rollbackFailed = true;
                }
              } catch (rollbackError) {
                if (env.holdStopsWrites?.refusedAfterWrite(rollbackError)) stopped = true;
                else rollbackFailed = true;
                assertProviderMutationOwner(ownerAtIngress);
              }
            }
            if (!stopped && !rollbackFailed) throw error;
          }
        }
        modelSourceConfigGenerations.set(config.id, Symbol(config.id));
        const preserveReview = !stopped && !credentialFailure && !codexHostChangeRequired
          && !options.listingReceipts && !keyMutations.length && !headerMutations.length
          && updated.name !== previous.name && isDeepStrictEqual(updated, { ...previous, name: updated.name })
          && currentWithdrawalReview(config.id) !== undefined;
        if (!preserveReview) withdrawalReviews.delete(config.id);
        await afterChange(
          codexHostPrepared,
          codexHostChangeRequired || stopped || rollbackFailed ? commitRouteMutation : undefined,
          stopped ? STOPPED_REFRESH : undefined,
        );
        if (stopped) throwIpcError('PRECONDITION_FAILED', PROVIDER_CREDENTIALS_NOT_WRITTEN);
        assertProviderMutationOwner(ownerAtIngress);
        if (credentialFailure) throwIpcError('INTERNAL', 'provider credential update failed and could not be rolled back');
        if ((complete || review) && Object.values(updated.runtimes).some(runtime => runtime?.models.some(model => model.missingUpstream))) {
          const superseded = review?.superseded ?? [...listings.values()].flatMap(listing => listing.superseded ?? []);
          withdrawalReviews.set(config.id, { revision: getProviderRouteCredentialRevision(config.id), owner: ownerAtIngress, superseded });
        }
        return { ok: true, ...(speechReferenceAdded ? { speechReferenceAdded: true as const } : {}),
          ...(withdrawnResult ? { withdrawnRemoved: withdrawnResult.removed, withdrawnGoneIds: withdrawnResult.goneIds } : {}) };
      } finally {
        if (codexHostPrepared) deps.cancelCodexCustomProviderHostChange?.();
        if (generation !== null) finishOAuthMutation(config.id, generation);
      }
    });
  }

  async function deleteCustomProvider(
    providerId: string,
    options: CustomProviderUpdateOptions,
    assertActionCurrent?: () => Promise<void>,
    expectedConfig?: CustomProviderConfig,
  ): Promise<CustomProviderUpdateResult> {
    if (deps.isOrganizationManagedProviderId(providerId)) {
      throwIpcError('PERMISSION_DENIED', 'Enterprise connections are managed by your organization');
    }
    const runtimeProviderId = runtimeCustomProviderId(providerId);
    const ownerAtIngress = captureProviderOwnerSession();
    return withProviderConfigMutation(providerId, async (commitRouteMutation) => {
      let codexHostPrepared = false;
      assertProviderMutationOwner(ownerAtIngress);
      const previous = await store.getCustomProvider(providerId);
      assertProviderMutationOwner(ownerAtIngress);
      if (expectedConfig && JSON.stringify(previous) !== JSON.stringify(expectedConfig))
        throwIpcError('PRECONDITION_FAILED', 'Connection changed');
      if (assertActionCurrent) await assertActionCurrent();
      assertProviderMutationOwner(ownerAtIngress);
      const codexHostChangeRequired = Boolean(
        previous && (deps.codexCustomProviderConfigSignature?.(previous) ?? '').length > 0,
      );
      const preparation = await prepareCodexCustomProviderChange(
        codexHostChangeRequired,
        options,
        ownerAtIngress,
      );
      if (preparation.confirmation) return preparation.confirmation;
      codexHostPrepared = preparation.prepared;
      const generation = beginOAuthMutation(providerId);
      try {
        if (assertActionCurrent) await assertActionCurrent();
        assertProviderMutationOwner(ownerAtIngress);
        if (previous?.auth?.native === 'codex') {
          await deps.retireCodexAccount?.(providerId);
          assertProviderMutationOwner(ownerAtIngress);
        }
        const deleteConnection = async () => {
          assertProviderMutationOwner(ownerAtIngress);
          deps.oauthCancel(providerId);
          let restoreOAuthCredentials: (() => boolean) | null = null;
          let restoreRemoteAccess: (() => boolean) | null = null;
          let restoreDisableOverrides: (() => boolean) | null = null;
          let restorePriceOverrides: (() => boolean) | null = null;
          let restoreOrder: (() => boolean) | null = null;
          let restoreCompactionOverrides: (() => boolean) | null = null;
          await enqueueDisableWrite(async () => {
            if (assertActionCurrent) await assertActionCurrent();
            assertProviderMutationOwner(ownerAtIngress);
            const commitDeletion = async () => {
              const credentialSnapshots = stageProviderCredentials(
                providerId,
                (VALID_AGENTS as readonly AgentKind[]).map((agent) => ({
                  agent,
                  replacement: null,
                })),
                planProviderHeaderMutations(
                  { id: providerId, name: providerId, runtimes: {} },
                  {},
                  'delete',
                ),
                commitRouteMutation,
                { deferUnrecoverableRemovals: true },
              );
              try {
                if (previous) restoreRemoteAccess = deps.stageClearRemoteProviderAccess(runtimeProviderId);
                restoreDisableOverrides =
                  deps.stageClearProviderDisableOverrides?.(runtimeProviderId) ?? null;
                restorePriceOverrides =
                  deps.stageClearProviderModelPriceOverrides?.(runtimeProviderId) ?? null;
                restoreCompactionOverrides =
                  deps.stageClearProviderModelCompaction?.(runtimeProviderId) ?? null;
                assertProviderMutationOwner(ownerAtIngress);
                if (previous) restoreOrder = deps.stageClearProviderOrder(runtimeProviderId);
                restoreOAuthCredentials = deps.removeOAuthCredentials(providerId);
                if (!restoreOAuthCredentials) {
                  throwIpcError('INTERNAL', 'failed to remove existing OAuth credentials');
                }
                await detachRemovedProviders(id => id === runtimeProviderId, () => assertProviderMutationOwner(ownerAtIngress));
                assertProviderMutationOwner(ownerAtIngress);
                await store.deleteCustomProvider(providerId);
                restoreOrder = null;
                if (providerId === MANAGED_OLLAMA_PROVIDER_ID) notifyManagedOllamaRemoved();
                assertProviderMutationOwner(ownerAtIngress);
              } catch (err) {
                const orderRestored = !restoreOrder || restoreOrder();
                assertProviderMutationOwner(ownerAtIngress);
                const overridesRestored = !restoreDisableOverrides || restoreDisableOverrides();
                const pricesRestored = !restorePriceOverrides || restorePriceOverrides();
                const compactionRestored = !restoreCompactionOverrides || restoreCompactionOverrides();
                const oauthRestored = !restoreOAuthCredentials || restoreOAuthCredentials();
                const credentialsRestored = restoreProviderCredentials(providerId, credentialSnapshots);
                const remoteAccessRestored = !restoreRemoteAccess || restoreRemoteAccess();
                if (!remoteAccessRestored || !oauthRestored || !credentialsRestored || !overridesRestored || !pricesRestored || !compactionRestored || !orderRestored) {
                  commitRouteMutation();
                  throwIpcError(
                    'INTERNAL',
                    'provider deletion failed and existing credentials could not be restored',
                  );
                }
                throw err;
              }
              return credentialSnapshots;
            };
            const credentialSnapshots = env.withDeletionPrecondition
              ? await env.withDeletionPrecondition(providerId, commitDeletion)
              : await commitDeletion();
            assertProviderMutationOwner(ownerAtIngress);
            if (previous) {
              recordModelGroupCustomProviderDeletion(activeOwnerScopeKey(), runtimeProviderId, previous.name, Object.keys(previous.runtimes));
            }
            let stopped = false;
            const stoppedBy = (error: unknown): boolean => (stopped ||= env.holdStopsWrites?.refusedAfterWrite(error) === true);
            assertProviderMutationOwner(ownerAtIngress);
            const removeDeferred = (remove: () => { success: boolean; error?: string }, warning: string, agent: AgentKind) => {
              if (stopped) return;
              let removed: { success: boolean; error?: string };
              try { removed = remove(); } catch (error) {
                if (stoppedBy(error)) return;
                throw error;
              }
              if (!removed.success) log.warn(warning, { providerId, agent, error: removed.error ?? 'remove_failed' });
            };
            for (const agent of credentialSnapshots.deferredUnrecoverableKeyAgents) {
              removeDeferred(() => deps.removeCustomProviderKey(providerId, agent),
                'failed to remove undecryptable custom provider key after deletion', agent);
            }
            for (const agent of credentialSnapshots.deferredUnrecoverableHeaderAgents) {
              removeDeferred(() => deps.removeCustomProviderHeaders(providerId, agent),
                'failed to remove undecryptable custom provider headers after deletion', agent);
            }
            if (!stopped && Object.hasOwn(readProviderConnectionIcons(), runtimeProviderId)) {
              await setProviderConnectionIcon(runtimeProviderId, null).catch((error) => {
                if (!stoppedBy(error)) log.warn('Failed to clear connection icon after provider deletion', { providerId });
              });
              assertProviderMutationOwner(ownerAtIngress);
            }
            let hasCustomName = false;
            try {
              hasCustomName = readProviderPresentation(runtimeProviderId, { allowSideEffects: false }).name !== undefined;
            } catch {
              log.warn('Failed to read presentation name after provider deletion', { providerId });
            }
            if (!stopped && hasCustomName) {
              await setProviderPresentation(runtimeProviderId, { name: null }).catch((error) => {
                if (!stoppedBy(error)) log.warn('Failed to clear presentation name after provider deletion', { providerId });
              });
              assertProviderMutationOwner(ownerAtIngress);
            }
            await afterChange(codexHostPrepared, commitRouteMutation, stopped ? STOPPED_REFRESH : undefined);
            assertProviderMutationOwner(ownerAtIngress);
            deps.broadcastPricingChanged();
            if (!stopped) await writeProviderGroup(providerId, null)
              .then(() => {
                deps.kickProviderGroupReshare?.('provider-delete');
                return pruneProviderGroupBindings(providerId, null);
              })
              .catch((error) => {
                if (stoppedBy(error)) return;
                log.warn('provider group cleanup after provider deletion failed', {
                  providerId,
                  error: error instanceof Error ? error.message : String(error),
                });
              });
          });
        };
        if (providerId === MANAGED_LLAMACPP_PROVIDER_ID) {
          try {
            await stopManagedLlamaCppService(deleteConnection);
          } catch {
            throwIpcError('PRECONDITION_FAILED', 'LLAMACPP_STOP_FAILED');
          }
        } else await deleteConnection();
        return { ok: true };
      } finally {
        if (codexHostPrepared) deps.cancelCodexCustomProviderHostChange?.();
        finishOAuthMutation(providerId, generation);
      }
    });
  }

  async function disconnectCustomProvider(
    id: string,
    options: CustomProviderUpdateOptions,
  ): Promise<CustomProviderUpdateResult> {
    if (deps.isOrganizationManagedProviderId(id)) {
      throwIpcError('PERMISSION_DENIED', 'Enterprise connections are managed by your organization');
    }
    const owner = captureProviderOwnerSession();
    return withProviderConfigMutation(id, async (commitRouteMutation) => {
      assertProviderMutationOwner(owner);
      const config = await store.getCustomProvider(id);
      assertProviderMutationOwner(owner);
      if (!config || (config.auth && config.auth.method !== 'apiKey')) throwIpcError('INVALID_PARAMS', 'API connection required');
      const preparation = await prepareCodexCustomProviderChange(
        deps.hasAppliedCodexCustomProviderImageGeneration?.(id) === true, options, owner,
      );
      if (preparation.confirmation) return preparation.confirmation;
      try {
        assertProviderMutationOwner(owner);
        const staged = stageProviderCredentials(id,
          (VALID_AGENTS as readonly AgentKind[]).map((agent) => ({ agent, replacement: null })),
          (VALID_AGENTS as readonly AgentKind[]).map((agent) => ({ agent, replacement: null })),
          commitRouteMutation,
          { deferUnrecoverableRemovals: true });
        let removedAnyUnrecoverable = false;
        for (const agent of staged.deferredUnrecoverableKeyAgents) {
          if (!deps.removeCustomProviderKey(id, agent).success) {
            if (!removedAnyUnrecoverable && restoreProviderCredentials(id, staged)) {
              throwIpcError('INTERNAL', `failed to update ${agent} provider credential`);
            }
            commitRouteMutation();
            throwIpcError('INTERNAL', 'provider credential update failed and could not be rolled back');
          }
          removedAnyUnrecoverable = true;
        }
        for (const agent of staged.deferredUnrecoverableHeaderAgents) {
          if (!deps.removeCustomProviderHeaders(id, agent).success) {
            if (!removedAnyUnrecoverable && restoreProviderCredentials(id, staged)) {
              throwIpcError('INTERNAL', `failed to update ${agent} provider headers`);
            }
            commitRouteMutation();
            throwIpcError('INTERNAL', 'provider header update failed and could not be rolled back');
          }
          removedAnyUnrecoverable = true;
        }
        commitRouteMutation();
        await clearCredentialModelSources(id, () => providerMutationOwnerMatches(owner));
        await afterChange(preparation.prepared, commitRouteMutation);
        return { ok: true };
      } finally {
        if (preparation.prepared) deps.cancelCodexCustomProviderHostChange?.();
      }
    });
  }

  return {
    providerConfigMutationCounts: providerConfigMutationCounts as ReadonlyMap<string, number>,
    oauthMutationGeneration: oauthMutationGeneration as ReadonlyMap<string, symbol>,
    modelSourceConfigGenerations,
    invalidateListing,
    issueListingReceipt,
    beginOAuthMutation,
    isOAuthMutationCurrent,
    finishOAuthMutation,
    assertProviderConfigStable,
    withProviderConfigMutation,
    planProviderHeaderMutations,
    captureProviderOwnerSession,
    providerMutationOwnerMatches,
    assertProviderMutationOwner,
    refreshCatalogAfterCommit,
    afterChange,
    prepareCodexCustomProviderChange,
    clearCredentialModelSources,
    createCustomProvider,
    updateCustomProvider,
    deleteCustomProvider,
    disconnectCustomProvider,
    clearOrphanCredentials,
  };
}
