import { createHash } from 'node:crypto';
import type { AgentKind, MediaCapability, Provider } from '@cindy/model-providers';
import type { ProviderMediaRuntimeModel, ProviderVideoConnection } from '../cindy-media/providerMediaRuntime.js';
import { supportsMediaCapability } from '../cindy-media/mediaCapabilities.js';
import { readByokCredential, readByokInferenceBase, readByokPluginDirectory, readReadyByokOrganization } from './byokCredentials.js';

let refreshCredentials: () => Promise<boolean> = async () => false;
const lastRefresh = new Map<string, number>();

export function setByokMediaRefresh(refresh: typeof refreshCredentials) {
  refreshCredentials = refresh;
  lastRefresh.clear();
}

export function byokMediaModels(provider: Provider): ProviderMediaRuntimeModel[] {
  if (provider.source !== 'organization' || !provider.byokMediaModels?.length ||
      !readReadyByokOrganization(provider.id) || !readByokCredential(provider.id, 'media')) return [];
  return provider.byokMediaModels.map(({ id, name, mode, modalities, nativeApi }) => ({
    id, name, mode, modalities, providerId: provider.id, sourceAgent: 'pi', sourceAgents: ['pi'],
    guideProtocol: nativeApi, guideDriven: true,
  }));
}

export function resolveByokMediaConnection(
  providerId: string, modelId: string, capability: MediaCapability, agent: AgentKind,
  ownerScope: () => string | null,
): ProviderVideoConnection | null {
  const read = () => {
    const scope = ownerScope();
    const organization = readReadyByokOrganization(providerId);
    const directory = readByokPluginDirectory();
    const provider = directory.providers.find(item => item.id === providerId);
    const model = provider?.mediaModels?.find(item => item.id === modelId);
    if (!scope || !organization || organization !== directory.organizationId || !provider || provider.upstreamAccess ||
        agent !== 'pi' || !model || !supportsMediaCapability(model.modalities, capability)) return null;
    const baseUrl = readByokInferenceBase(providerId);
    const key = readByokCredential(providerId, 'media');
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
        await refreshCredentials();
      }
      headers.Authorization = current().authorization;
      return headers.Authorization !== rejected;
    },
  };
}
