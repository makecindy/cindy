/**
 * memory/read.ts — memory_read tool
 *
 * 读单条 memory 分片全文 (含 frontmatter + body). LLM 看到 MEMORY.md 索引后,
 * 想拿某个分片详细内容时调。
 *
 * 容错与去重:
 *  - 文件名支持无歧义 `_`/`-` 分隔符容错 (避免把 kebab-case 记成 snake_case 反复 NOT_FOUND);
 *  - 同会话内重复读取未变更的分片默认返回紧凑的 `{ unchanged: true }` 提示 (省上下文 token),
 *    若前文已被压缩需要重拉全文, 传 `force: true` 即可强制返回全文。
 */

import { createHash } from 'node:crypto';
import { z } from 'zod';

import type { MemoryRecord } from '@cindy/maker-core';

import { memoryProjectArg, memoryScopeArg, storeHolding, withStore, type MemoryScopeName } from './_shared.js';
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
      ' 不传 scope 时两份记忆都找。同会话内重复读取未变更的分片会返回紧凑的 unchanged:true 提示; 若前文被压缩需重读全文, 传 force:true。' +
      ' 不存在返 NOT_FOUND, 文件名格式非法返 INVALID_PARAMS。',
    inputShape: {
      filename: z
        .string()
        .min(1)
        .describe('memory 分片文件名, e.g. "feedback_response-style.md"'),
      scope: memoryScopeArg,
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
        const target = await storeHolding(
          ctx,
          filename,
          scope as MemoryScopeName | undefined,
          undefined,
          { allowSeparatorFallback: true },
        );
        const record = await target.store.read(filename, { allowSeparatorFallback: true });
        if (record.frontmatter.type !== 'digest') {
          const readScope = ctx.scopes.user && !(project && target.scope === 'project')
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
        const storeScopeKey = ctx.scopes[target.scope] ?? ctx.scopeKey;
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
      }, { project: project as string | undefined, createIfMissing: false });
      if (!result.isError && readReceipt) read?.(readReceipt);
      return result;
    },
  });
}
