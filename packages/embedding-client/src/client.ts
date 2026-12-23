import { createHash } from 'node:crypto';

import { getEmbeddingModel, isKnownEmbeddingModel, listEmbeddingModels } from './catalog.js';
import { LruCache } from './lruCache.js';
import {
  EmbeddingError,
  type EmbedDocumentsRequest,
  type EmbedDocumentsResponse,
  type EmbedRequest,
  type EmbedResponse,
  type EmbeddingClientOptions,
  type EmbeddingInputType,
  type EmbeddingLogger,
  type EmbeddingModelMeta,
} from './types.js';

const INPUT_TYPE_WIRE: Record<
  EmbeddingModelMeta['provider'],
  Record<EmbeddingInputType, string> | null
> = {
  voyage: { query: 'query', document: 'document' },
  google: { query: 'RETRIEVAL_QUERY', document: 'RETRIEVAL_DOCUMENT' },
  openai: null,
};

const DEFAULT_CACHE_SIZE = 1000;
const RETRY_DELAYS_MS = [1_000, 5_000, 15_000];

interface OpenAiEmbeddingsResponse {
  object: 'list';
  data: Array<{ object: 'embedding'; embedding: number[]; index: number }>;
  model: string;
  usage?: { prompt_tokens?: number; total_tokens?: number };
}

interface ContextualizedResponse {
  data: Array<
    | { object?: 'embedding'; embedding: number[]; index?: number }
    | { object?: 'list'; data: Array<{ embedding: number[]; index?: number }>; index?: number }
  >;
  model: string;
  usage?: { prompt_tokens?: number; total_tokens?: number };
}

function orderedByIndex<T>(
  items: readonly T[],
  indexOf: (item: T, arrayOrder: number) => number,
  expected: number,
  what: string,
): T[] {
  if (items.length !== expected) {
    throw new EmbeddingError(
      `contextualized response: got ${items.length} ${what} entries, expected ${expected}`,
      'SERVER_ERROR',
    );
  }
  const slots = new Array<T | undefined>(expected);
  items.forEach((item, arrayOrder) => {
    const idx = indexOf(item, arrayOrder);
    if (!Number.isInteger(idx) || idx < 0 || idx >= expected) {
      throw new EmbeddingError(
        `contextualized response: ${what} index ${String(idx)} out of range (expected 0..${expected - 1})`,
        'SERVER_ERROR',
      );
    }
    if (slots[idx] !== undefined) {
      throw new EmbeddingError(
        `contextualized response: duplicate ${what} index ${idx}`,
        'SERVER_ERROR',
      );
    }
    slots[idx] = item;
  });
  return slots as T[];
}

function assertNumericVector(value: unknown, what: string): number[] {
  if (!Array.isArray(value)) {
    throw new EmbeddingError(
      `contextualized response: ${what} is not an array (got ${typeof value})`,
      'SERVER_ERROR',
    );
  }
  for (let i = 0; i < value.length; i++) {
    const coord: unknown = value[i];
    if (typeof coord !== 'number' || !Number.isFinite(coord)) {
      const shown = typeof coord === 'number' ? String(coord) : typeof coord;
      throw new EmbeddingError(
        `contextualized response: ${what} coordinate ${i} is not a finite number (got ${shown})`,
        'SERVER_ERROR',
      );
    }
  }
  return value as number[];
}

function parseGroupedEmbeddings(
  body: ContextualizedResponse,
  groupSizes: readonly number[],
): number[][][] {
  const items = body.data ?? [];
  const nested = items.length > 0 && Array.isArray((items[0] as { data?: unknown }).data);
  if (nested) {
    const docs = orderedByIndex(
      items as Array<{ index?: number; data: Array<{ embedding: number[]; index?: number }> }>,
      (item, arrayOrder) => item.index ?? arrayOrder,
      groupSizes.length,
      'document',
    );
    return docs.map((doc, docIndex) => {
      const chunks = orderedByIndex(
        doc.data ?? [],
        (entry, arrayOrder) => entry.index ?? arrayOrder,
        groupSizes[docIndex],
        `document ${docIndex} chunk`,
      );
      return chunks.map((entry, chunkIndex) =>
        assertNumericVector(entry.embedding, `document ${docIndex} chunk ${chunkIndex} embedding`),
      );
    });
  }
  const raw = items as Array<{ embedding?: number[]; index?: number }>;
  if (raw.some((item) => !Array.isArray(item.embedding))) {
    throw new EmbeddingError(
      'contextualized response: unrecognized data shape (neither flat embeddings nor per-document groups)',
      'SERVER_ERROR',
    );
  }
  const total = groupSizes.reduce((sum, n) => sum + n, 0);
  const flat = orderedByIndex(
    raw,
    (item, arrayOrder) => item.index ?? arrayOrder,
    total,
    'embedding',
  ).map((item, i) => assertNumericVector(item.embedding, `embedding ${i}`));
  const out: number[][][] = [];
  let cursor = 0;
  for (const size of groupSizes) {
    out.push(flat.slice(cursor, cursor + size) as number[][]);
    cursor += size;
  }
  return out;
}

interface OpenAiErrorResponse {
  error?: { message?: string; type?: string; code?: string };
}

function mixedLengthAt(vectors: readonly number[][]): number | null {
  const first = vectors[0]?.length;
  if (first === undefined) return null;
  for (let i = 1; i < vectors.length; i++) {
    if (vectors[i]?.length !== first) return i;
  }
  return null;
}

function positionLabel(mode: 'flat' | 'grouped', group: number, chunk: number): string {
  return mode === 'flat' ? `index ${group}` : `group ${group} index ${chunk}`;
}

function assertBatchDimensions(
  grouped: readonly number[][][],
  model: string,
  dimensions: number | undefined,
  mode: 'flat' | 'grouped',
): void {
  const seen: Array<{ length: number; at: string }> = [];
  for (let d = 0; d < grouped.length; d++) {
    const group = grouped[d];
    for (let c = 0; c < group.length; c++) {
      const got = group[c]?.length;
      if (got === undefined) continue;
      if (got === 0) {
        throw new EmbeddingError(
          `model '${model}' returned an empty embedding at ${positionLabel(mode, d, c)}`,
          'SERVER_ERROR',
        );
      }
      seen.push({ length: got, at: positionLabel(mode, d, c) });
    }
  }
  if (seen.length === 0) return;

  const baseline = seen[0].length;
  const ragged = seen.find((v) => v.length !== baseline);
  if (ragged) {
    const suffix = dimensions === undefined ? '' : ` (requested dimensions=${dimensions})`;
    throw new EmbeddingError(
      `model '${model}' returned mixed vector lengths (${baseline} then ${ragged.length}) at ${ragged.at}${suffix}`,
      'SERVER_ERROR',
    );
  }
  if (dimensions !== undefined && baseline !== dimensions) {
    throw new EmbeddingError(
      `requested dimensions=${dimensions} but model '${model}' returned ${baseline} at ${seen[0].at}`,
      'INVALID_MODEL',
    );
  }
}

interface CachedVector {
  readonly vector: number[];
  readonly model: string;
}

export class EmbeddingClient {
  private readonly createUsageRecorder: EmbeddingClientOptions['createUsageRecorder'];
  private readonly resolveBaseUrl: () => string;
  private readonly getApiKey: () => string | undefined | null;
  private readonly fetchImpl: typeof fetch;
  private readonly cache: LruCache<string, CachedVector>;
  private readonly log: EmbeddingLogger;

  constructor(opts: EmbeddingClientOptions) {
    this.createUsageRecorder = opts.createUsageRecorder;
    const normalize = (raw: string): string => {
      let baseUrl = raw;
      while (baseUrl.endsWith('/')) baseUrl = baseUrl.slice(0, -1);
      return baseUrl;
    };
    const rawBaseUrl = opts.baseUrl;
    this.resolveBaseUrl =
      typeof rawBaseUrl === 'function' ? () => normalize(rawBaseUrl()) : () => normalize(rawBaseUrl);
    this.getApiKey = opts.getApiKey;
    this.fetchImpl = opts.fetchImpl ?? globalThis.fetch;
    this.cache = new LruCache<string, CachedVector>(opts.cacheSize ?? DEFAULT_CACHE_SIZE);
    this.log = opts.logger ?? {};
    if (typeof this.fetchImpl !== 'function') {
      throw new Error('EmbeddingClient: global fetch not available; pass fetchImpl');
    }
  }

  listModels(): EmbeddingModelMeta[] {
    return listEmbeddingModels();
  }

  async embed(req: EmbedRequest, canSend?: () => boolean): Promise<EmbedResponse> {
    if (!isKnownEmbeddingModel(req.model)) {
      throw new EmbeddingError(
        `unknown embedding model '${req.model}'`,
        'INVALID_MODEL',
      );
    }
    if (req.texts.length === 0) {
      return { embeddings: [], modelUsed: req.model, tokensUsed: 0, cacheHits: 0 };
    }
    const startedAt = Date.now();

    const result: number[][] = new Array(req.texts.length);
    const missIdx: number[] = [];
    const missTexts: string[] = [];
    let cacheHits = 0;
    const variant = cacheVariant(req.inputType, req.dimensions);
    const hitModels = new Set<string>();
    for (let i = 0; i < req.texts.length; i++) {
      const key = cacheKey(req.model, req.texts[i], variant);
      const cached = this.cache.get(key);
      if (cached) {
        result[i] = cached.vector;
        hitModels.add(cached.model);
        cacheHits++;
      } else {
        missIdx.push(i);
        missTexts.push(req.texts[i]);
      }
    }

    if (missTexts.length === 0) {
      if (mixedLengthAt(result) !== null) {
        return this.refetchAfterCacheReset(req, startedAt, 'all-cache-hit batch mixes dimensions', canSend);
      }
      if (hitModels.size > 1) {
        return this.refetchAfterCacheReset(
          req,
          startedAt,
          `all-cache-hit batch spans models ${[...hitModels].join(' / ')}`,
          canSend,
        );
      }
      return {
        embeddings: result,
        modelUsed: hitModels.values().next().value ?? req.model,
        tokensUsed: 0,
        cacheHits,
      };
    }

    const apiKey = this.getApiKey();
    if (!apiKey) {
      throw new EmbeddingError(
        'no API key available (user not logged in or safeStorage failure)',
        'AUTH_FAILED',
      );
    }

    const apiResponse = await this.callWithRetry(apiKey, req.model, missTexts, req, canSend);

    const grouped = parseGroupedEmbeddings(
      apiResponse as unknown as ContextualizedResponse,
      missTexts.map(() => 1),
    );
    assertBatchDimensions(grouped, req.model, req.dimensions, 'flat');

    const freshModel = apiResponse.model || req.model;

    for (let j = 0; j < missTexts.length; j++) {
      const vec = grouped[j]?.[0];
      if (!vec) {
        throw new EmbeddingError(
          `XD Gateway response missing embedding for input index ${j}`,
          'SERVER_ERROR',
        );
      }
      const targetIdx = missIdx[j];
      result[targetIdx] = vec;
      this.cache.set(cacheKey(req.model, missTexts[j], variant), { vector: vec, model: freshModel });
    }

    if (cacheHits > 0 && mixedLengthAt(result) !== null) {
      return this.refetchAfterCacheReset(req, startedAt, 'cache hits mixed with fresh results', canSend);
    }

    if (cacheHits > 0 && [...hitModels].some((m) => m !== freshModel)) {
      return this.refetchAfterCacheReset(
        req,
        startedAt,
        `cached model ${[...hitModels].join(' / ')} != upstream model ${freshModel}`,
        canSend,
      );
    }

    return {
      embeddings: result,
      modelUsed: freshModel,
      tokensUsed: apiResponse.usage?.prompt_tokens ?? apiResponse.usage?.total_tokens ?? 0,
      cacheHits,
    };
  }

  private async refetchAfterCacheReset(
    req: EmbedRequest,
    startedAt: number,
    why: string,
    canSend?: () => boolean,
  ): Promise<EmbedResponse> {
    this.log.warn?.(
      `[embedding-client] inconsistent batch (${why}) for '${req.model}'; upstream default dimension or backend model likely changed — clearing cache and refetching`,
    );
    this.cache.clear();
    let remaining: number | undefined;
    if (req.timeoutMs !== undefined) {
      remaining = req.timeoutMs - (Date.now() - startedAt);
      if (remaining <= 0) {
        throw new EmbeddingError(
          `embed: timed out after ${req.timeoutMs}ms (budget exhausted before cache-reset refetch)`,
          'TIMEOUT',
        );
      }
    }
    return this.embed({
      ...req,
      ...(remaining !== undefined ? { timeoutMs: remaining } : {}),
    }, canSend);
  }

  async embedDocuments(req: EmbedDocumentsRequest): Promise<EmbedDocumentsResponse> {
    if (!isKnownEmbeddingModel(req.model)) {
      throw new EmbeddingError(`unknown embedding model '${req.model}'`, 'INVALID_MODEL');
    }
    if (req.documents.length === 0) {
      return { embeddings: [], modelUsed: req.model, tokensUsed: 0 };
    }
    if (req.documents.some((doc) => doc.length === 0)) {
      throw new EmbeddingError('documents 不能包含空的 chunk 序列', 'INVALID_MODEL');
    }
    const apiKey = this.getApiKey();
    if (!apiKey) {
      throw new EmbeddingError(
        'no API key available (user not logged in or safeStorage failure)',
        'AUTH_FAILED',
      );
    }
    const groupSizes = req.documents.map((doc) => doc.length);
    const body = await this.callWithRetry(apiKey, req.model, req.documents, req);
    const embeddings = parseGroupedEmbeddings(
      body as unknown as ContextualizedResponse,
      groupSizes,
    );
    assertBatchDimensions(embeddings, req.model, req.dimensions, 'grouped');
    return {
      embeddings,
      modelUsed: body.model || req.model,
      tokensUsed: body.usage?.prompt_tokens ?? body.usage?.total_tokens ?? 0,
    };
  }

  private async callWithRetry(
    apiKey: string,
    model: string,
    inputs: string[] | string[][],
    opts: Pick<EmbedRequest, 'inputType' | 'dimensions' | 'timeoutMs'>,
    canSend: () => boolean = () => true,
  ): Promise<OpenAiEmbeddingsResponse> {
    let attempt = 0;
    const maxAttempts = RETRY_DELAYS_MS.length + 1;
    let lastErr: EmbeddingError | null = null;
    const deadline = opts.timeoutMs !== undefined ? Date.now() + opts.timeoutMs : null;

    const recorder = this.createUsageRecorder?.({ model, inputType: opts.inputType });
    const observe = async (body: unknown) => {
      try { await recorder?.observe(body); }
      catch { this.log.warn?.('[embedding-client] usage accounting failed'); }
    };
    try {
    while (attempt < maxAttempts) {
      if (!canSend()) throw lastErr ?? new Error('embed: sending is no longer allowed');
      try {
        let remaining: number | undefined;
        if (deadline !== null) {
          remaining = deadline - Date.now();
          if (remaining <= 0) {
            throw new EmbeddingError(
              `embed: timed out after ${opts.timeoutMs}ms (budget exhausted before attempt ${attempt + 1})`,
              'TIMEOUT',
            );
          }
        }
        return await this.callOnce(apiKey, model, inputs, opts, remaining, observe);
      } catch (err) {
        if (!(err instanceof EmbeddingError)) {
          lastErr = new EmbeddingError(
            err instanceof Error ? err.message : String(err),
            'SERVER_ERROR',
          );
        } else {
          lastErr = err;
        }
        const retriable =
          lastErr.code === 'NETWORK_ERROR' ||
          lastErr.code === 'RATE_LIMITED' ||
          lastErr.code === 'SERVER_ERROR';
        if (!retriable || attempt >= maxAttempts - 1 || !canSend()) {
          throw lastErr;
        }
        const delay = RETRY_DELAYS_MS[attempt];
        if (deadline !== null && Date.now() + delay >= deadline) {
          throw new EmbeddingError(
            `embed: timed out after ${opts.timeoutMs}ms (last failure: ${lastErr.code})`,
            'TIMEOUT',
          );
        }
        this.log.warn?.(
          `[embedding-client] attempt ${attempt + 1}/${maxAttempts} failed (${lastErr.code}); retry in ${delay}ms`,
        );
        await sleep(delay);
        attempt++;
      }
    }
    throw lastErr ?? new EmbeddingError('embed: exhausted retries', 'SERVER_ERROR');
    } finally { recorder?.close(); }
  }

  private async callOnce(
    apiKey: string,
    model: string,
    inputs: string[] | string[][],
    opts: Pick<EmbedRequest, 'inputType' | 'dimensions'>,
    budgetMs?: number,
    observe: (body: unknown) => Promise<void> = async () => {},
  ): Promise<OpenAiEmbeddingsResponse> {
    const url = `${this.resolveBaseUrl()}/v1/embeddings`;
    const provider = getEmbeddingModel(model)?.provider;
    const wireInputType =
      opts.inputType && provider ? INPUT_TYPE_WIRE[provider]?.[opts.inputType] : undefined;
    let controller: AbortController | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    if (budgetMs !== undefined) {
      const c = new AbortController();
      controller = c;
      timer = setTimeout(() => c.abort(), Math.max(1, budgetMs));
    }
    const timedOut = (): boolean => controller?.signal.aborted === true;
    try {
      let res: Response;
      try {
        res = await this.fetchImpl(url, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            model,
            input: inputs,
            ...(wireInputType ? { input_type: wireInputType } : {}),
            ...(opts.dimensions !== undefined ? { dimensions: opts.dimensions } : {}),
          }),
          ...(controller !== null ? { signal: controller.signal } : {}),
        });
      } catch (err) {
        if (timedOut()) {
          throw new EmbeddingError(`request aborted after ${budgetMs}ms budget`, 'TIMEOUT');
        }
        throw new EmbeddingError(
          `network error: ${err instanceof Error ? err.message : String(err)}`,
          'NETWORK_ERROR',
        );
      }

      if (!res.ok) {
        const text = await res.text().catch(() => {
          if (timedOut()) {
            throw new EmbeddingError(`request aborted after ${budgetMs}ms budget`, 'TIMEOUT');
          }
          return '';
        });
        let parsedMsg = '';
        try {
          const parsed = JSON.parse(text) as OpenAiErrorResponse;
          await observe(parsed);
          parsedMsg = parsed.error?.message ?? '';
        } catch {
        }
        const code = mapStatusToCode(res.status);
        throw new EmbeddingError(
          `XD Gateway /v1/embeddings ${res.status}: ${parsedMsg || text || res.statusText}`,
          code,
          res.status,
          text,
        );
      }

      const body = (await res.json()) as OpenAiEmbeddingsResponse;
      await observe(body);
      return body;
    } catch (err) {
      if (timedOut() && !(err instanceof EmbeddingError)) {
        throw new EmbeddingError(`request aborted after ${budgetMs}ms budget`, 'TIMEOUT');
      }
      throw err;
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  }
}

function mapStatusToCode(status: number): EmbeddingError['code'] {
  if (status === 401 || status === 403) return 'AUTH_FAILED';
  if (status === 400 || status === 404 || status === 422) return 'INVALID_MODEL';
  if (status === 429) return 'RATE_LIMITED';
  if (status >= 500) return 'SERVER_ERROR';
  return 'INVALID_MODEL';
}

function cacheVariant(inputType: string | undefined, dimensions: number | undefined): string {
  if (inputType === undefined && dimensions === undefined) return '';
  return `${inputType ?? ''}:${dimensions ?? ''}`;
}

function cacheKey(model: string, text: string, variant: string): string {
  const h = createHash('sha256');
  h.update(model);
  h.update('\x00');
  h.update(variant);
  h.update('\x00');
  h.update(text);
  return h.digest('hex');
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export { getEmbeddingModel } from './catalog.js';
