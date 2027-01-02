import type { EmbeddingClientOptions } from '@cindy/embedding-client';
import { createAuxiliaryUsageRecorder } from '../usage/auxiliaryUsage.js';
import { parseAuxiliaryTokens, usageTokenCount } from '../../shared/auxiliaryUsage.js';

type EmbeddingUsageRequest = Parameters<NonNullable<EmbeddingClientOptions['createUsageRecorder']>>[0];

export function createEmbeddingUsageRecorder({ model, inputType }: EmbeddingUsageRequest, canWrite: () => boolean = () => true) {
  const record = createAuxiliaryUsageRecorder({ model, providerId: 'xd', transport: 'embeddings',
    source: inputType === 'query' ? 'embedding-query' : 'embedding-index' });
  return {
    observe: async (body: unknown) => {
      const parsed = body as { model?: unknown; usage?: { total_tokens?: unknown } } | null;
      const tokens = parseAuxiliaryTokens(body, 'embeddings');
      const inputTokens = tokens?.inputTokens ?? usageTokenCount(parsed?.usage?.total_tokens);
      if (inputTokens !== undefined && canWrite()) await record({ inputTokens, outputTokens: 0 }, {
        model: typeof parsed?.model === 'string' ? parsed.model : model,
      });
    },
    close: record.close,
  };
}
