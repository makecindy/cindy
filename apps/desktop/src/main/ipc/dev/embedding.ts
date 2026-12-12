import { app, ipcMain } from 'electron';
import { isKnownEmbeddingModel } from '@cindy/embedding-client';

import {
  getEmbeddingService,
  isEmbeddingHostStarted,
} from '../../embedding-host';

export function registerDevEmbeddingIpc(): void {
  if (app.isPackaged) return;

  ipcMain.handle('dev:embedding:status', async () => {
    if (!isEmbeddingHostStarted()) {
      return { ok: false, error: 'embedding-host not started' };
    }
    try {
      const status = await getEmbeddingService().getStatus();
      return { ok: true, status };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  });

  ipcMain.handle('dev:embedding:test-embed', async (_e, payload: unknown) => {
    if (!isEmbeddingHostStarted()) {
      return { ok: false, error: 'embedding-host not started' };
    }
    const args = (payload ?? {}) as { texts?: unknown; modelId?: unknown };
    if (
      !Array.isArray(args.texts) ||
      args.texts.length === 0 ||
      !args.texts.every((t) => typeof t === 'string')
    ) {
      return { ok: false, error: 'texts must be a non-empty string[]' };
    }
    if (typeof args.modelId !== 'string' || !isKnownEmbeddingModel(args.modelId)) {
      return {
        ok: false,
        error: `modelId must be one of the catalog ids; got '${String(args.modelId)}'`,
      };
    }
    try {
      const res = await getEmbeddingService().embedSync(args.texts as string[], {
        modelId: args.modelId,
      });
      const first = res.embeddings[0] ?? [];
      return {
        ok: true,
        modelUsed: res.modelUsed,
        tokensUsed: res.tokensUsed,
        cacheHits: res.cacheHits,
        dim: first.length,
        preview: first.slice(0, 5),
        count: res.embeddings.length,
      };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
        code: (err as { code?: string }).code ?? null,
      };
    }
  });
}
