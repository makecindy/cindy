import { createHash } from 'node:crypto';
import { z } from 'zod';

import { MemoryError, type MemoryRecord } from '@cindy/maker-core';

import {
  memoryProjectArg, memoryReadScopeArg, separatorKey, storeHolding, withStore,
  type MemoryScopeName, type ReadScopeName, type WithStoreContext,
} from './_shared.js';
import type { MemoryMcpDeps } from '../types.js';
import type { MemoryToolRegistry } from '../cindy_memoryToolRegistry.js';

const MAX_READ_CACHE_ENTRIES = 512;

function recordFingerprint(record: MemoryRecord): string {
  return createHash('sha256')
    .update(JSON.stringify([
      record.frontmatter.type,
      record.frontmatter.title,
      record.frontmatter.description,
      record.frontmatter.updatedAt,
      record.body,
    ]))
    .digest('hex');
}

const isNotFound = (error: unknown): boolean => error instanceof MemoryError && error.code === 'not-found';

async function readParentRecord(ctx: WithStoreContext, filename: string): Promise<MemoryRecord> {
  for (const store of ctx.parents) {
    try {
      return await store.read(filename, { allowSeparatorFallback: true });
    } catch (error) {
      if (!isNotFound(error)) throw error;
    }
  }
  throw new MemoryError('not-found', `memory not found: ${filename}`);
}

function findApproved(records: readonly MemoryRecord[], filename: string): MemoryRecord | undefined {
  const exact = records.find((record) => record.filename === filename);
  if (exact) return exact;
  const loose = records.filter((record) => separatorKey(record.filename) === separatorKey(filename));
  return loose.length === 1 ? loose[0] : undefined;
}

async function readRecord(
  ctx: WithStoreContext,
  filename: string,
  scope: ReadScopeName | undefined,
): Promise<{ record: MemoryRecord; scope: ReadScopeName }> {
  const fallback = { allowSeparatorFallback: true };
  const approved = scope === 'project' || scope === 'parent' ? undefined : findApproved(ctx.approvedUser, filename);
  if (approved && scope === 'user') return { record: approved, scope: 'user' };
  if (scope === 'parent') {
    if (!ctx.parents.length) throw new MemoryError('invalid-scope', 'scope "parent" is unavailable in this task');
    return { record: await readParentRecord(ctx, filename), scope };
  }
  try {
    const target = await storeHolding(ctx, filename, scope, undefined, fallback);
    return { record: await target.store.read(filename, fallback), scope: target.scope };
  } catch (error) {
    if (scope !== undefined || !isNotFound(error)) throw error;
    if (approved) return { record: approved, scope: 'user' };
    if (ctx.parents.length) {
      const project = await ctx.open('project', { createIfMissing: false }).catch(() => null);
      if (project && (await project.list()).some((record) => separatorKey(record.filename) === separatorKey(filename))) throw error;
    }
    return { record: await readParentRecord(ctx, filename), scope: 'parent' };
  }
}

export function registerMemoryReadTool(registry: MemoryToolRegistry, deps: MemoryMcpDeps): void {
  const readCache = new Map<string, string>();

  const rememberRead = (key: string, fingerprint: string): void => {
    readCache.delete(key);
    readCache.set(key, fingerprint);
    while (readCache.size > MAX_READ_CACHE_ENTRIES) {
      const oldest = readCache.keys().next().value;
      if (oldest === undefined) break;
      readCache.delete(oldest);
    }
  };

  registry.register({
    name: 'memory_read',
    category: 'read',
    description:
      '读取一条 memory 分片的完整内容 (frontmatter + body)。filename 形如 "feedback_response-style.md", 可从 MEMORY.md 索引或 memory_list 获取 (支持无歧义 _/- 分隔符容错)。' +
      ' 不传 scope 时先找 user 和 project, 都没有再找外层文件夹 (parent)。同会话内重复读取未变更的分片会返回紧凑的 unchanged:true 提示; 若前文被压缩需重读全文, 传 force:true。' +
      ' 不存在返 NOT_FOUND, 文件名格式非法返 INVALID_PARAMS。',
    inputShape: {
      filename: z
        .string()
        .min(1)
        .describe('memory 分片文件名, e.g. "feedback_response-style.md"'),
      scope: memoryReadScopeArg,
      project: memoryProjectArg,
      force: z
        .boolean()
        .optional()
        .describe('设为 true 时强制返回完整内容, 跳过同会话未变更去重'),
    },
    handler: async ({ filename, scope, project, force }) => {
      const read = deps.beginRead?.(deps.getSessionContext?.());
      let readReceipt: { key: string; title: string; scope?: MemoryScopeName } | undefined;
      const result = await withStore(deps, async (_store, ctx) => {
        const target = await readRecord(ctx, filename, scope as ReadScopeName | undefined);
        const { record } = target;
        if (record.frontmatter.type !== 'digest') {
          const readScope = target.scope !== 'parent'
            && (ctx.scopes.user || ctx.projectOnly) && !(project && target.scope === 'project')
            ? target.scope
            : undefined;
          readReceipt = {
            key: record.filename,
            title: record.frontmatter.title,
            ...(readScope ? { scope: readScope } : {}),
          };
        }
        const sessionCtx = deps.getSessionContext?.();
        const sessionKey = sessionCtx?.sessionInstanceId ?? sessionCtx?.sessionId ?? 'default';
        const ownerKey = ctx.manager.currentOwnerScopeKey?.() ?? '';
        const storeScopeKey = (target.scope === 'parent' ? null : ctx.scopes[target.scope]) ?? ctx.scopeKey;
        const cacheKey = `${sessionKey}\0${ownerKey}\0${target.scope}\0${storeScopeKey}\0${record.filename}`;
        const fingerprint = recordFingerprint(record);
        const prev = readCache.get(cacheKey);
        if (!force && prev === fingerprint) {
          rememberRead(cacheKey, fingerprint);
          return {
            unchanged: true,
            filename: record.filename,
            scope: target.scope,
            title: record.frontmatter.title,
            updatedAt: record.frontmatter.updatedAt,
            sizeBytes: record.sizeBytes,
            hint: 'Content unchanged since last read in this session; reuse earlier context or call memory_read with force: true if earlier turns were compacted.',
          };
        }
        if ((deps.getManager().currentOwnerScopeKey?.() ?? '') === ownerKey) {
          rememberRead(cacheKey, fingerprint);
        }
        return { ...record, scope: target.scope };
      }, { project: project as string | undefined, createIfMissing: false, reading: true });
      if (!result.isError && readReceipt) read?.(readReceipt);
      return result;
    },
  });
}
