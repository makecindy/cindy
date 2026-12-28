import { isModelDisabled, isProviderDisabled, type MediaCapability, type ModelDisableOverrides } from '@cindy/model-providers';
import { getActiveAppSession, isAppSessionBoundaryPending } from '../../../desktop/src/main/appSessionState.js';
import { supportsMediaCapability } from '../../../desktop/src/main/cindy-media/mediaCapabilities.js';
import { configureProviderMediaRuntime, type ProviderMediaRuntimeModel } from '../../../desktop/src/main/cindy-media/providerMediaRuntime.js';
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
  configureProviderMediaRuntime({
    guideScope: target => publishedModel(target.providerId, target.modelId) ? byokMediaGuideScope(target.providerId, target.modelId) : null,
    guideProtocol: target => publishedModel(target.providerId, target.modelId)?.nativeApi,
    guideOfficialOnly: target => publishedModel(target.providerId, target.modelId) !== undefined,
    pausedModel: paused,
    resolveHttpConnection: (providerId, modelId, capability, agent) => publishedModel(providerId, modelId)
      ? resolveByokMediaConnection(providerId, modelId, capability, agent, ownerScope, source) : null,
    listModels: () => [],
    listExecutableModels: () => [],
    listGuideModels: capabilities => models(capabilities),
    listExecutableGuideModels: () => models(),
    invoke: async () => { throw new Error('Host provider media only runs enterprise models through their official Guide'); },
  });
  installed = { waitForDirectory: () => ports.waitForDirectory(), models, findModel, paused };
  return installed;
}
