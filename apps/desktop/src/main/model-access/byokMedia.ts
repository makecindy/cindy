import { createHash } from 'node:crypto';
import type { AgentKind, ByokMediaModel, ByokProvider, MediaCapability, Provider } from '@cindy/model-providers';
import type { ProviderMediaRuntimeModel, ProviderVideoConnection } from '../cindy-media/providerMediaRuntime.js';
import { supportsMediaCapability } from '../cindy-media/mediaCapabilities.js';
import { readByokCredential, readByokInferenceBase, readByokPluginDirectory, readReadyByokOrganization } from './byokCredentials.js';

let refreshCredentials: () => Promise<unknown> = async () => false;
const lastRefresh = new Map<string, number>();

export function setByokMediaRefresh(refresh: typeof refreshCredentials) {
  refreshCredentials = refresh;
  lastRefresh.clear();
}

export interface ByokMediaSource {
  directory(): { organizationId: string | null; providers: readonly Pick<ByokProvider, 'id' | 'connectionRevision' | 'mediaModels' | 'upstreamAccess'>[] };
  readyOrganization(providerId: string): string | null;
  inferenceBase(providerId: string): string | null;
  mediaKey(providerId: string): string | null;
  refresh(): Promise<unknown>;
}

const installedSource: ByokMediaSource = {
  directory: () => readByokPluginDirectory(),
  readyOrganization: providerId => readReadyByokOrganization(providerId),
  inferenceBase: providerId => readByokInferenceBase(providerId),
  mediaKey: providerId => readByokCredential(providerId, 'media'),
  refresh: () => refreshCredentials(),
};

export function byokMediaRuntimeModels(providerId: string, models: readonly ByokMediaModel[]): ProviderMediaRuntimeModel[] {
  return models.filter(model => !model.paused).map(({ id, name, mode, modalities, nativeApi }) => ({
    id, name, mode, modalities, providerId, sourceAgent: 'pi', sourceAgents: ['pi'],
    guideProtocol: nativeApi, guideDriven: true,
  }));
}

export function isByokMediaModelPaused(models: readonly ByokMediaModel[] | undefined, modelId: string): boolean {
  return models?.some(model => model.id === modelId && model.paused === true) === true;
}

export function byokMediaGuideScope(providerId: string, modelId: string): string {
  return createHash('sha256').update(JSON.stringify(['native-media', providerId, modelId, { method: 'managed' }])).digest('hex');
}

export function byokMediaModels(provider: Provider): ProviderMediaRuntimeModel[] {
  if (provider.source !== 'organization' || !provider.byokMediaModels?.length ||
      !readReadyByokOrganization(provider.id) || !readByokCredential(provider.id, 'media')) return [];
  return byokMediaRuntimeModels(provider.id, provider.byokMediaModels);
}

export function resolveByokMediaConnection(
  providerId: string, modelId: string, capability: MediaCapability, agent: AgentKind,
  ownerScope: () => string | null,
  source: ByokMediaSource = installedSource,
): ProviderVideoConnection | null {
  const read = () => {
    const scope = ownerScope();
    const organization = source.readyOrganization(providerId);
    const directory = source.directory();
    const provider = directory.providers.find(item => item.id === providerId);
    const model = provider?.mediaModels?.find(item => item.id === modelId);
    if (!scope || !organization || organization !== directory.organizationId || !provider || provider.upstreamAccess ||
        agent !== 'pi' || !model || !supportsMediaCapability(model.modalities, capability)) return null;
    const baseUrl = source.inferenceBase(providerId);
    const key = source.mediaKey(providerId);
    if (!baseUrl || !key) return null;
    const revision = 'byok-media:1:' + createHash('sha256').update(JSON.stringify([
      providerId, provider.connectionRevision, baseUrl, scope, organization,
    ])).digest('hex');
    return { baseUrl, revision, authorization: 'Bearer ' + key, protocol: model.nativeApi };
  };
  const initial = read();
  if (!initial) return null;
  const { baseUrl, revision, protocol } = initial;
  const headers = { Authorization: initial.authorization };
  const current = () => {
    const next = read();
    if (!next || next.revision !== revision || next.protocol !== protocol) throw new Error('CONNECTION_CHANGED');
    return next;
  };
  return {
    baseUrl, revision, headers,
    assertCurrent: () => { headers.Authorization = current().authorization; },
    onAuthRejected: async ({ status }) => {
      if (status !== 401) return false;
      const rejected = headers.Authorization;
      if (rejected === current().authorization) {
        const now = Date.now();
        for (const [id, at] of lastRefresh) if (now - at >= 60_000 || now < at) lastRefresh.delete(id);
        if (lastRefresh.has(revision)) return false;
        lastRefresh.set(revision, now);
        await source.refresh();
      }
      headers.Authorization = current().authorization;
      return headers.Authorization !== rejected;
    },
  };
}
