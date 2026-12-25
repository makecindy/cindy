import type { EmbeddingModelId, EmbeddingModelMeta } from './types.js';

const CATALOG: ReadonlyArray<EmbeddingModelMeta> = [
  {
    id: 'text-embedding-3-small',
    provider: 'openai',
    dim: 1536,
    maxTokens: 8192,
    pricePerMTokens: 0.02,
  },
  {
    id: 'text-embedding-3-large',
    provider: 'openai',
    dim: 3072,
    maxTokens: 8192,
    pricePerMTokens: 0.13,
  },
  {
    id: 'gemini-embedding-2-preview',
    provider: 'google',
    dim: 3072,
    maxTokens: 8192,
    pricePerMTokens: 0,
    preview: true,
    notes: 'preview 阶段, 不建议作为 production default',
  },
  {
    id: 'voyage/voyage-4',
    provider: 'voyage',
    dim: 1024,
    maxTokens: 32000,
    pricePerMTokens: 0.06,
    notes: 'chat 场景首选 (32K context, 中等价格)',
  },
  {
    id: 'voyage/voyage-4-large',
    provider: 'voyage',
    dim: 1024,
    maxTokens: 32000,
    pricePerMTokens: 0.12,
  },
  {
    id: 'voyage/voyage-code-3',
    provider: 'voyage',
    dim: 1024,
    maxTokens: 32000,
    pricePerMTokens: 0.18,
    notes: '代码语义优化',
  },
  {
    id: 'voyage/voyage-context-3',
    provider: 'voyage',
    dim: 1024,
    maxTokens: 120000,
    pricePerMTokens: 0.18,
    notes: '长上下文 (120K)',
  },
  {
    id: 'voyage/voyage-context-4',
    provider: 'voyage',
    dim: 1024,
    maxTokens: 32000,
    pricePerMTokens: 0.12,
    notes:
      '上下文化检索:同一文档的多个 chunk 互为上下文,检索质量优于逐块独立嵌入。' +
      '网关经同一 OpenAI 形态端点支持,索引侧把 input 传成二维数组(每个内层数组 = ' +
      '一个文档的 chunk 序列),查询侧传一维。两侧客户端都已接通:索引侧走 ' +
      'EmbeddingClient.embedDocuments()(不走缓存,见其头注),查询侧走 embed()。',
  },
];

const MAP: ReadonlyMap<string, EmbeddingModelMeta> = new Map(
  CATALOG.map((m) => [m.id, m]),
);

export function listEmbeddingModels(): EmbeddingModelMeta[] {
  return CATALOG.map((m) => ({ ...m }));
}

export function getEmbeddingModel(id: string): EmbeddingModelMeta | undefined {
  return MAP.get(id);
}

export function isKnownEmbeddingModel(id: string): id is EmbeddingModelId {
  return MAP.has(id);
}
