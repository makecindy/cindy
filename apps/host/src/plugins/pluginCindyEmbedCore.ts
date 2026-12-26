import { EmbeddingClient, EmbeddingError, isKnownEmbeddingModel, type EmbeddingClientOptions, type EmbeddingModelId } from '@cindy/embedding-client';

import type { CindyMediaCatalogConfig } from '../../../desktop/src/main/cindy-brain/cindyMediaCatalog.js';
import type { CindySlotDeps } from '../../../desktop/src/main/cindy-brain/cindySlot.js';

export const HOST_CINDY_EMBED_KINDS: ReadonlySet<string> = new Set(['embed_text']);

export interface HostPluginEmbedLease {
  endpoint: string;
  credential: string;
  reportRejected(usedKey: string): void;
}

export interface HostPluginCindyEmbedPorts {
  config(): CindyMediaCatalogConfig;
  gateway(): HostPluginEmbedLease | null;
  isRouteDisabled(model: string): boolean;
  fetch: typeof fetch;
  usageRecorder: NonNullable<EmbeddingClientOptions['createUsageRecorder']>;
  modelAccess: { ready(): boolean; transient(): boolean };
  inflightLimit(ghostId: string): number | null;
}

type EmbedSlotDeps = Required<Pick<CindySlotDeps,
  | 'getEmbedConfig'
  | 'embedText'
  | 'embedDocuments'
  | 'getInflightLimit'
  | 'isModelAccessReady'
  | 'isModelAccessTransientlyUnavailable'
>>;

function disabled(model: string): Error & { code: string } {
  return Object.assign(new Error(`embedding provider or model disabled in settings: ${model}`), { code: 'DISABLED' });
}

export function createHostPluginCindyEmbed(ports: HostPluginCindyEmbedPorts): EmbedSlotDeps {
  async function withClient<T>(model: string, run: (client: EmbeddingClient, model: EmbeddingModelId) => Promise<T>): Promise<T> {
    if (!isKnownEmbeddingModel(model)) throw new Error(`未知的向量模型 ${model}(不在 embedding catalog 内)`);
    if (ports.isRouteDisabled(model)) throw disabled(model);
    const lease = ports.gateway();
    if (!lease) throw new EmbeddingError('no API key available (user not logged in or safeStorage failure)', 'AUTH_FAILED');
    const client = new EmbeddingClient({
      baseUrl: lease.endpoint,
      getApiKey: () => lease.credential,
      fetchImpl: ports.fetch,
      cacheSize: 0,
      createUsageRecorder: request => ports.usageRecorder(request),
    });
    try {
      return await run(client, model);
    } catch (error) {
      if (error instanceof EmbeddingError && error.status === 401) lease.reportRejected(lease.credential);
      if (error instanceof Error && lease.credential) error.message = error.message.split(lease.credential).join('[redacted]');
      throw error;
    }
  }
  return {
    getEmbedConfig: () => ports.config(),
    embedText: ({ texts, model: requested, inputType, dimensions, timeoutMs }) => withClient(requested, async (client, model) => {
      const res = await client.embed({
        texts, model,
        ...(inputType !== undefined ? { inputType } : {}),
        ...(dimensions !== undefined ? { dimensions } : {}),
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      });
      return { embeddings: res.embeddings, modelUsed: res.modelUsed };
    }),
    embedDocuments: ({ documents, model: requested, inputType, dimensions, timeoutMs }) => withClient(requested, async (client, model) => {
      const res = await client.embedDocuments({
        documents, model,
        ...(inputType !== undefined ? { inputType } : {}),
        ...(dimensions !== undefined ? { dimensions } : {}),
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      });
      return { embeddings: res.embeddings, modelUsed: res.modelUsed };
    }),
    getInflightLimit: ghostId => ports.inflightLimit(ghostId),
    isModelAccessReady: () => ports.modelAccess.ready(),
    isModelAccessTransientlyUnavailable: () => ports.modelAccess.transient(),
  };
}
