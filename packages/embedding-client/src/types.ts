export type EmbeddingModelId =
  | 'text-embedding-3-small'
  | 'text-embedding-3-large'
  | 'gemini-embedding-2-preview'
  | 'voyage/voyage-4'
  | 'voyage/voyage-4-large'
  | 'voyage/voyage-code-3'
  | 'voyage/voyage-context-3'
  | 'voyage/voyage-context-4';

export type EmbeddingInputType = 'query' | 'document';

export interface EmbeddingModelMeta {
  id: EmbeddingModelId;
  provider: 'openai' | 'google' | 'voyage';
  dim: number;
  maxTokens: number;
  pricePerMTokens: number;
  preview?: boolean;
  notes?: string;
}

export interface EmbeddingClientOptions {
  createUsageRecorder?: (request: { model: string; inputType?: EmbeddingInputType }) => {
    observe(body: unknown): Promise<void>;
    close(): void;
  };

  baseUrl: string | (() => string);
  getApiKey: () => string | undefined | null;
  fetchImpl?: typeof fetch;
  cacheSize?: number;
  logger?: EmbeddingLogger;
}

export interface EmbeddingLogger {
  info?(msg: string): void;
  warn?(msg: string): void;
  error?(msg: string): void;
}

export interface EmbedRequest {
  texts: string[];
  model: EmbeddingModelId;
  inputType?: EmbeddingInputType;
  dimensions?: number;
  timeoutMs?: number;
}

export interface EmbedResponse {
  embeddings: number[][];
  modelUsed: string;
  tokensUsed: number;
  cacheHits: number;
}

export interface EmbedDocumentsRequest {
  documents: string[][];
  model: EmbeddingModelId;
  inputType?: EmbeddingInputType;
  dimensions?: number;
  timeoutMs?: number;
}

export interface EmbedDocumentsResponse {
  embeddings: number[][][];
  modelUsed: string;
  tokensUsed: number;
}

export class EmbeddingError extends Error {
  constructor(
    message: string,
    public readonly code:
      | 'AUTH_FAILED'
      | 'RATE_LIMITED'
      | 'INVALID_MODEL'
      | 'NETWORK_ERROR'
      | 'SERVER_ERROR'
      | 'TIMEOUT',
    public readonly status?: number,
    public readonly body?: string,
  ) {
    super(message);
    this.name = 'EmbeddingError';
  }
}
