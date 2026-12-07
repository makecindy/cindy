import { z } from 'zod';

import {
  resolveMemoryScopeKey,
  type MakerMemoryManager,
  type MakerMemoryStore,
} from '@cindy/maker-core';

import type { MemoryToolResult } from '../cindy_memoryToolRegistry.js';
import type { MemoryMcpDeps } from '../types.js';
import { classifyMemoryError } from './errors.js';

export const shardNameSchema = z
  .string()
  .min(1)
  .describe('分片 slug；也可直接粘贴 MEMORY.md 索引里的文件名');

export function buildJsonResult(payload: unknown, isError = false): MemoryToolResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
    ...(isError ? { isError: true } : {}),
  };
}

export type WithStoreContext = {
  store: MakerMemoryStore;
  scopeKey: string;
  manager: MakerMemoryManager;
};

export async function withStore(
  deps: MemoryMcpDeps,
  fn: (store: MakerMemoryStore, ctx: WithStoreContext) => Promise<unknown>,
): Promise<MemoryToolResult> {
  let store: MakerMemoryStore;
  let manager: MakerMemoryManager;
  let scopeKey: string;
  let scopeAtEntry: string | null = null;
  try {
    manager = deps.getManager();
    const ctx = deps.getSessionContext?.();
    if (!manager.isEnabled(ctx?.memoryScopeKey)) {
      return buildJsonResult(
        { ok: false, code: 'MAKER_MEMORY_NOT_READY', message: 'maker memory disabled (mode != "maker")' },
        true,
      );
    }
    scopeAtEntry = manager.currentOwnerScopeKey?.() ?? null;
    const workdir = ctx?.workingDir ?? deps.workdir;
    scopeKey =
      ctx?.memoryScopeKey ?? (await resolveMemoryScopeKey(workdir, ctx?.remoteHostId));
    manager = deps.getManager();
    if (scopeAtEntry !== null && manager.currentOwnerScopeKey?.() !== scopeAtEntry) {
      return buildJsonResult(
        {
          ok: false,
          code: 'MAKER_MEMORY_NOT_READY',
          message: 'owner scope changed during async memory operation; aborting (retry against current scope)',
        },
        true,
      );
    }
    store = await manager.getStore(scopeKey);
  } catch (err) {
    return buildJsonResult({ ok: false, ...classifyMemoryError(err) }, true);
  }
  try {
    const data = await fn(store, { store, scopeKey, manager });
    if (scopeAtEntry !== null && deps.getManager().currentOwnerScopeKey?.() !== scopeAtEntry) {
      return buildJsonResult(
        {
          ok: false,
          code: 'MAKER_MEMORY_NOT_READY',
          message: 'owner scope changed during memory operation; result not trusted',
        },
        true,
      );
    }
    return buildJsonResult({ ok: true, data });
  } catch (err) {
    return buildJsonResult({ ok: false, ...classifyMemoryError(err) }, true);
  }
}
