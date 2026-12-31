import { isModelDisabled, isOrganizationManagedProvider, isProviderDisabled, type MediaCapability, type ModelDisableOverrides } from '@cindy/model-providers';
import { getActiveAppSession, isAppSessionBoundaryPending } from '../../../desktop/src/main/appSessionState.js';
import { supportsMediaCapability } from '../../../desktop/src/main/cindy-media/mediaCapabilities.js';
import { configureProviderMediaRuntime, type ProviderMediaRuntimeModel } from '../../../desktop/src/main/cindy-media/providerMediaRuntime.js';
import { getActiveCatalog } from '../../../desktop/src/main/maker-host/active-catalog.js';
import { readModelDisableOverrides } from '../../../desktop/src/main/maker-host/model-disable-store.js';
import { normalizeByokInferenceBase } from '../../../desktop/src/main/model-access/byokCredentials.js';
import {
  byokMediaGuideScope,
  byokMediaOwnerScope,
  byokMediaRuntimeModels,
  isByokMediaModelPaused,
  resolveByokMediaConnection,
  type ByokMediaOwnerScope,
  type ByokMediaSource,
} from '../../../desktop/src/main/model-access/byokMedia.js';
import type { HostByokMediaDirectory } from './byok-projection.js';

export interface HostByokMediaPorts {
  directory(): HostByokMediaDirectory | null;
  waitForDirectory(): Promise<void>;
  refresh(): Promise<void>;
  ownerScope?(): ByokMediaOwnerScope | null;
  disableOverrides?(): ModelDisableOverrides;
  sources?: Parameters<typeof configureProviderMediaRuntime>[0];
}

export interface HostEnterpriseMedia {
  waitForDirectory(): Promise<void>;
  models(capabilities?: readonly MediaCapability[]): ProviderMediaRuntimeModel[];
  findModel(providerId: string | undefined, modelId: string): ProviderMediaRuntimeModel | undefined;
  paused(providerId: string | undefined, modelId: string): boolean;
}

let installed: HostEnterpriseMedia | null = null;

export function hostEnterpriseMedia(): HostEnterpriseMedia | null {
  return installed;
}

export function installHostByokMediaRuntime(ports: HostByokMediaPorts): HostEnterpriseMedia {
  const ownerScope = () => ports.ownerScope
    ? ports.ownerScope()
    : byokMediaOwnerScope(getActiveAppSession(), isAppSessionBoundaryPending());
  const disableOverrides = () => ports.disableOverrides ? ports.disableOverrides() : readModelDisableOverrides();
  const connection = (providerId: string) => ports.directory()?.connections.find(entry => entry.provider.id === providerId);
  const source: ByokMediaSource = {
    directory: () => {
      const directory = ports.directory();
      return { organizationId: directory?.organizationId ?? null, providers: directory?.connections.map(entry => entry.provider) ?? [] };
    },
    readyOrganization: providerId => connection(providerId) ? ports.directory()?.organizationId ?? null : null,
    inferenceBase: providerId => normalizeByokInferenceBase(connection(providerId)?.credential.endpoint ?? null),
    mediaKey: providerId => {
      const entry = connection(providerId);
      return entry && !entry.provider.upstreamAccess && entry.provider.mediaModels?.length ? entry.credential.apiKey : null;
    },
    refresh: () => ports.refresh(),
  };
  const models = (capabilities: readonly MediaCapability[] = []): ProviderMediaRuntimeModel[] => {
    const directory = ports.directory();
    if (!directory || !ownerScope()) return [];
    const access = disableOverrides();
    return directory.connections.flatMap(({ provider }) => {
      if (isProviderDisabled(access, provider.id) || !source.mediaKey(provider.id)) return [];
      return byokMediaRuntimeModels(provider.id, provider.mediaModels ?? []).filter(model =>
        !isModelDisabled(access, provider.id, model.id) &&
        capabilities.every(capability => supportsMediaCapability(model.modalities, capability)));
    });
  };
  const findModel = (providerId: string | undefined, modelId: string) =>
    models().find(model => (providerId === undefined || model.providerId === providerId) && model.id === modelId);
  const publishedModel = (providerId: string, modelId: string) =>
    connection(providerId)?.provider.mediaModels?.find(model => model.id === modelId);
  const paused = (providerId: string | undefined, modelId: string) => ports.directory()?.connections.some(({ provider }) =>
    (providerId === undefined || provider.id === providerId) && isByokMediaModelPaused(provider.mediaModels, modelId)) === true;
  const { sources } = ports;
  const catalogProvider = (providerId: string) => getActiveCatalog().providers.find(provider => provider.id === providerId);
  const managed = (providerId: string) => isOrganizationManagedProvider(catalogProvider(providerId));
  const passthroughOnly = (providerId: string, modelId: string) => managed(providerId) &&
    (catalogProvider(providerId)?.byokMediaModels?.some(model => model.id === modelId) === true ||
      !catalogProvider(providerId)?.imageModels?.some(model => model.id === modelId));
  const personal = (list?: ProviderMediaRuntimeModel[]) => list?.filter(model => !managed(model.providerId)) ?? [];
  configureProviderMediaRuntime({
    ...sources,
    guideTarget: target => publishedModel(target.providerId, target.modelId) ? target : sources?.guideTarget?.(target) ?? target,
    guideScope: target => publishedModel(target.providerId, target.modelId)
      ? byokMediaGuideScope(target.providerId, target.modelId) : passthroughOnly(target.providerId, target.modelId) ? null : sources?.guideScope?.(target) ?? null,
    guideProtocol: target => publishedModel(target.providerId, target.modelId)?.nativeApi ?? sources?.guideProtocol?.(target),
    guideOfficialOnly: target => publishedModel(target.providerId, target.modelId) !== undefined,
    pausedModel: paused,
    resolveHttpConnection: (providerId, modelId, capability, agent) => publishedModel(providerId, modelId)
      ? resolveByokMediaConnection(providerId, modelId, capability, agent, ownerScope, source)
      : managed(providerId) ? null : sources?.resolveHttpConnection?.(providerId, modelId, capability, agent) ?? null,
    listModels: capabilities => sources?.listModels(capabilities) ?? [],
    listExecutableModels: () => sources?.listExecutableModels?.() ?? [],
    listGuideModels: capabilities => [...models(capabilities), ...personal(sources?.listGuideModels?.(capabilities))],
    listExecutableGuideModels: () => [...models(), ...personal(sources?.listExecutableGuideModels?.())],
    invoke: request => {
      if (!sources) throw new Error('Host provider media sources are not connected');
      return sources.invoke(request);
    },
  });
  installed = { waitForDirectory: () => ports.waitForDirectory(), models, findModel, paused };
  return installed;
}
