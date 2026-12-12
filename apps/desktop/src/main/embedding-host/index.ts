import { createAuxiliaryUsageRecorder } from '../usage/auxiliaryUsage.js';
import { parseAuxiliaryTokens, usageTokenCount } from '../../shared/auxiliaryUsage.js';

import { EmbeddingClient, type EmbeddingClientOptions } from '@cindy/embedding-client';

import type { createLogger } from '../logger';
import type { DbClient } from '../localDb/client/DbClient';
import { EmbeddingService } from './EmbeddingService';
import { isProviderSuspended, setProviderSuspended } from './providers';

export type { EmbeddingProvider, EmbeddingJobForProvider } from './providers';
export type { EmbeddingService } from './EmbeddingService';
export type { VecTableSpec } from './VecTableRegistry';

export interface StartEmbeddingHostDeps {
  getDbClient: () => DbClient;
  isVecAvailable: () => boolean;
  getApiKey: () => string | null | undefined;
  gatewayBaseUrl: string | (() => string);
  log: ReturnType<typeof createLogger>;
  fetchImpl?: typeof fetch;
}

let _service: EmbeddingService | null = null;
let _client: EmbeddingClient | null = null;
let _lazyStart: (() => void) | null = null;
let _pluginVectorConsumer = false;

export function startEmbeddingHost(deps: StartEmbeddingHostDeps): EmbeddingService {
  if (_service) {
    deps.log.warn(JSON.stringify({ event: 'embeddingHost.started.duplicate' }));
    return _service;
  }
  const clientOpts: EmbeddingClientOptions = {
    createUsageRecorder: ({ model, inputType }) => {
      const record = createAuxiliaryUsageRecorder({ model, providerId: 'xd', transport: 'embeddings',
        source: inputType === 'query' ? 'embedding-query' : 'embedding-index' });
      return {
        observe: async body => {
          const parsed = body as { model?: unknown; usage?: { total_tokens?: unknown } } | null;
          const tokens = parseAuxiliaryTokens(body, 'embeddings');
          const inputTokens = tokens?.inputTokens ?? usageTokenCount(parsed?.usage?.total_tokens);
          if (inputTokens !== undefined) await record({ inputTokens, outputTokens: 0 }, {
            model: typeof parsed?.model === 'string' ? parsed.model : model,
          });
        },
        close: record.close,
      };
    },
    baseUrl: deps.gatewayBaseUrl,
    getApiKey: deps.getApiKey,
    fetchImpl: deps.fetchImpl,
    logger: {
      info: (m) => deps.log.info(m),
      warn: (m) => deps.log.warn(m),
      error: (m) => deps.log.error(m),
    },
  };
  _client = new EmbeddingClient(clientOpts);

  _service = new EmbeddingService({
    getDbClient: deps.getDbClient,
    getClient: () => _client!,
    isVecAvailable: deps.isVecAvailable,
    log: deps.log,
  });
  _service.start();
  deps.log.info(
    JSON.stringify({
      event: 'embeddingHost.started',
      sqliteVecAvailable: deps.isVecAvailable(),
      gatewayBaseUrl: clientOpts.baseUrl,
    }),
  );
  return _service;
}

export async function stopEmbeddingHost(): Promise<void> {
  _pluginVectorConsumer = false;
  const service = _service;
  if (!service) return;
  _service = null;
  _client = null;
  await service.stop();
}

export async function stopEmbeddingHostIfNoPluginVectorConsumer(): Promise<boolean> {
  if (_pluginVectorConsumer) return false;
  await stopEmbeddingHost();
  return true;
}

export function getEmbeddingService(): EmbeddingService {
  if (!_service) {
    throw new Error('embedding-host not started: call startEmbeddingHost() first');
  }
  return _service;
}

export function registerEmbeddingHostLazyStart(start: () => void): void {
  _lazyStart = start;
}

export function ensureEmbeddingServiceForPluginVector(): EmbeddingService {
  if (_service) {
    _pluginVectorConsumer = true;
    return _service;
  }
  _pluginVectorConsumer = true;
  try {
    _lazyStart?.();
  } finally {
    if (!_service) _pluginVectorConsumer = false;
  }
  return getEmbeddingService();
}

export function isPluginVectorConsumerActive(): boolean {
  return _pluginVectorConsumer;
}

export function setEmbeddingSourceSuspended(source: string, suspended: boolean): void {
  setProviderSuspended(source, suspended);
}

export function isEmbeddingSourceSuspended(source: string): boolean {
  return isProviderSuspended(source);
}

export function isEmbeddingHostStarted(): boolean {
  return _service !== null;
}
