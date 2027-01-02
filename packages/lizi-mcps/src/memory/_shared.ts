import { z } from 'zod';

import {
  isMemoryType,
  isSafeMemoryMarkdownFilename,
  MakerMemoryManager,
  MemoryError,
  parseFilename,
  resolveMemoryScopeKey,
  validateSlug,
  type MakerMemoryStore,
  type MemoryRecord,
  type WriteOptions,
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
  store: MakerMemoryStore | null;
  scopeKey: string;
  manager: MakerMemoryManager;
  scopes: { user: string | null; project: string | null };
  projectOnly: boolean;
  parents: readonly MakerMemoryStore[];
  approvedUser: readonly MemoryRecord[];
  open(scope: MemoryScopeName, opts?: { createIfMissing?: boolean }): Promise<MakerMemoryStore | null>;
};

export const separatorKey = (filename: string): string => filename.toLowerCase().replace(/[-_]+/g, '-');

export type MemoryScopeName = 'user' | 'project';
export type ReadScopeName = MemoryScopeName | 'parent';
const SCOPE_NAMES: readonly MemoryScopeName[] = ['project', 'user'];

export const memoryScopeArg = z
  .enum(['user', 'project'])
  .optional()
  .describe('哪一份记忆: user = 关于用户本人、每个项目都生效; project = 只属于当前仓库或目录');

export const memoryReadScopeArg = z
  .enum(['user', 'project', 'parent'])
  .optional()
  .describe('哪一份记忆: user = 关于用户本人、每个项目都生效; project = 只属于当前仓库或目录; parent = 当前仓库外层文件夹的记忆 (只读, 索引里列出时才有)');

export const memoryProjectArg = z
  .string()
  .min(1)
  .max(4096)
  .optional()
  .describe('可选: 改为操作另一个项目的记忆, 值取自 memory_scopes 返回的 project。不传 = 当前任务所在的项目');

async function holds(
  store: MakerMemoryStore,
  filename: string,
  opts?: { allowSeparatorFallback?: boolean },
): Promise<boolean> {
  try {
    await store.read(filename, opts);
    return true;
  } catch (err) {
    if (err instanceof MemoryError && err.code === 'not-found') return false;
    throw err;
  }
}

const SLUG_REGEX = /^[a-z0-9_-]+$/;

function validateMissingTarget(
  ctx: WithStoreContext,
  filename: string,
  candidates: readonly MemoryScopeName[],
  type?: WriteOptions['type'],
): never {
  if (type) {
    if (!isMemoryType(type)) {
      throw new MemoryError('invalid-type', `type 必须是 user/feedback/project/reference, 收到 "${type}"`);
    }
    const supplied = filename.trim().replace(/\.md$/i, '.md');
    const explicit = supplied.endsWith('.md') ? parseFilename(supplied) : null;
    if (explicit && explicit.type !== type) {
      throw new MemoryError(
        'invalid-type',
        `文件名 "${supplied}" 属于 type "${explicit.type}", 与传入的 type "${type}" 不符`,
      );
    }
    const stem = supplied.replace(/\.md$/, '');
    if (!SLUG_REGEX.test(stem)) {
      throw new MemoryError('invalid-slug', `slug 只允许 [a-z0-9_-], 收到 "${stem}"`);
    }
    const key = stem.replace(new RegExp(`^(?:${type}[_-])+`), '');
    validateSlug(key, 64);
    throw new MemoryError('not-found', `memory not found: ${filename}`);
  }
  if (filename.includes('..') || filename.includes('/') || filename.includes('\\') || filename.includes('\0')) {
    throw new MemoryError('path-traversal', `非法文件名: "${filename}"`);
  }
  const allowsFreeform = candidates.some((name) => {
    const key = ctx.scopes[name];
    return key ? ctx.manager.getProjectMemoryDirectory?.(key) !== undefined : false;
  });
  if (allowsFreeform) {
    if (!isSafeMemoryMarkdownFilename(filename, { allowIndex: true })) {
      throw new MemoryError('invalid-filename', `非法记忆文件名: "${filename}"`);
    }
  } else if (!parseFilename(filename)) {
    throw new MemoryError('invalid-filename', `不符合 <type>_<slug>.md 格式: "${filename}"`);
  }
  throw new MemoryError('not-found', `memory not found: ${filename}`);
}

export function availableScopes(ctx: WithStoreContext, scope?: MemoryScopeName): readonly MemoryScopeName[] {
  if (!scope) return SCOPE_NAMES.filter((name) => ctx.scopes[name]);
  if (!ctx.scopes[scope]) throw new MemoryError('invalid-scope', `scope "${scope}" is unavailable in this task`);
  return [scope];
}

export function scopeForNew(ctx: WithStoreContext, scope: MemoryScopeName | undefined, type: string): MemoryScopeName {
  const candidates = availableScopes(ctx, scope);
  if (ctx.projectOnly && scope === undefined && type === 'user') {
    throw new MemoryError('invalid-scope', 'scope "user" is unavailable in this task');
  }
  const wanted = type === 'user' ? 'user' : 'project';
  const name = candidates.includes(wanted) ? wanted : candidates[0];
  if (!name) throw new MemoryError('not-ready', 'no available memory scope');
  return name;
}

export async function storeForNew(
  ctx: WithStoreContext,
  scope: MemoryScopeName | undefined,
  type: string,
): Promise<{ store: MakerMemoryStore; scope: MemoryScopeName }> {
  const name = scopeForNew(ctx, scope, type);
  return { store: (await ctx.open(name, { createIfMissing: true }))!, scope: name };
}

export async function findStoreHolding(
  ctx: WithStoreContext,
  filename: string,
  scope?: MemoryScopeName,
  type?: WriteOptions['type'],
  opts?: { allowSeparatorFallback?: boolean },
): Promise<{ store: MakerMemoryStore; scope: MemoryScopeName } | null> {
  const candidates = availableScopes(ctx, scope);
  const found: Array<{ store: MakerMemoryStore; scope: MemoryScopeName }> = [];
  let unresolved: unknown;
  for (const name of candidates) {
    const store = await ctx.open(name, { createIfMissing: false });
    if (!store) continue;
    try {
      const resolved = type ? await store.resolveFilename(type, filename) : filename;
      if (await holds(store, resolved, opts)) found.push({ store, scope: name });
    } catch (error) {
      if (!(error instanceof MemoryError) || error.code !== 'invalid-slug') throw error;
      unresolved ??= error;
    }
  }
  if (found.length > 1) {
    throw new MemoryError(
      'invalid-filename',
      `${filename} 在 user 和 project 两份记忆里都有; 传 scope 指明要操作哪一份`,
    );
  }
  if (!found.length && unresolved) throw unresolved;
  return found[0] ?? null;
}

export async function storeHolding(
  ctx: WithStoreContext,
  filename: string,
  scope?: MemoryScopeName,
  type?: WriteOptions['type'],
  opts?: { allowSeparatorFallback?: boolean },
): Promise<{ store: MakerMemoryStore; scope: MemoryScopeName }> {
  const candidates = availableScopes(ctx, scope);
  const found: Array<{ store: MakerMemoryStore; scope: MemoryScopeName }> = [];
  let first: { store: MakerMemoryStore; scope: MemoryScopeName } | null = null;
  let unresolved: unknown;
  for (const name of candidates) {
    const store = await ctx.open(name, { createIfMissing: false });
    if (!store) continue;
    first ??= { store, scope: name };
    if (candidates.length === 1) return first;
    try {
      const resolved = type ? await store.resolveFilename(type, filename) : filename;
      if (await holds(store, resolved, opts)) found.push({ store, scope: name });
    } catch (error) {
      if (!(error instanceof MemoryError) || error.code !== 'invalid-slug') throw error;
      unresolved ??= error;
    }
  }
  if (found.length > 1) {
    throw new MemoryError(
      'invalid-filename',
      `${filename} 在 user 和 project 两份记忆里都有; 传 scope 指明要操作哪一份`,
    );
  }
  if (!found.length && unresolved) throw unresolved;
  if (found[0]) return found[0];
  if (first) return first;
  validateMissingTarget(ctx, filename, candidates, type);
}

export async function withStore(
  deps: MemoryMcpDeps,
  fn: (store: MakerMemoryStore, ctx: WithStoreContext) => Promise<unknown>,
  options?: { project?: string; accountWide?: boolean; createIfMissing?: true; mutating?: boolean; reading?: boolean },
): Promise<MemoryToolResult>;
export async function withStore(
  deps: MemoryMcpDeps,
  fn: (store: MakerMemoryStore | null, ctx: WithStoreContext) => Promise<unknown>,
  options: { project?: string; accountWide?: boolean; createIfMissing: false; mutating?: boolean; reading?: boolean },
): Promise<MemoryToolResult>;
export async function withStore(
  deps: MemoryMcpDeps,
  fn:
    | ((store: MakerMemoryStore, ctx: WithStoreContext) => Promise<unknown>)
    | ((store: MakerMemoryStore | null, ctx: WithStoreContext) => Promise<unknown>),
  options: { project?: string; accountWide?: boolean; createIfMissing?: boolean; mutating?: boolean; reading?: boolean } = {},
): Promise<MemoryToolResult> {
  const runWithStore = async (): Promise<MemoryToolResult> => {
    let store: MakerMemoryStore | null;
    let manager: MakerMemoryManager;
    let scopeKey: string;
    let scopes: WithStoreContext['scopes'];
    let projectOnly = false;
    const parents: MakerMemoryStore[] = [];
    let approvedUser: readonly MemoryRecord[] = [];
    let scopeAtEntry: string | null = null;
    const assertMemoryAccess = (): void => {
      const live = deps.getSessionContext?.();
      if (live?.isMemoryAccessAllowed && live.isMemoryAccessAllowed() !== true) {
        throw new MemoryError('not-ready', 'memory access for this shared provider is not authorized');
      }
    };
    try {
      manager = deps.getManager();
      const ctx = deps.getSessionContext?.();
      assertMemoryAccess();
      if (options.mutating && ctx?.vendorOptions?.orcaRole === 'worker') {
        return buildJsonResult(
          {
            ok: false,
            code: 'INVALID_PARAMS',
            message: 'Orca worker sessions cannot modify long-term memory (read-only); report durable preferences or project rules to the Lead instead.',
          },
          true,
        );
      }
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
      assertMemoryAccess();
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
      projectOnly = ctx?.memoryProjectOnly === true;
      scopes = manager.memoryScopesFor(scopeKey);
      if (projectOnly) {
        scopes = { user: null, project: scopes.project };
        if (!scopes.project) {
          return buildJsonResult(
            { ok: false, code: 'INVALID_PARAMS', message: 'project memory is unavailable for this task' },
            true,
          );
        }
      }
      if ((options.project !== undefined || options.accountWide) && !scopes.user) {
        return buildJsonResult(
          { ok: false, code: 'INVALID_PARAMS', message: 'this task has only its own memory; other projects are not available' },
          true,
        );
      }
      if (options.project !== undefined) {
        const listed = await manager.listScopes();
        if (!listed.some((scope) => scope.kind === 'project' && scope.scopeKey === options.project)) {
          return buildJsonResult(
            { ok: false, code: 'NOT_FOUND', message: 'no memory for that project; call memory_scopes for the valid values' },
            true,
          );
        }
        scopeKey = options.project;
        scopes = { user: scopes.user, project: options.project };
      }
      const primaryKey = scopes.project ?? scopes.user!;
      store = options.createIfMissing === false
        ? await manager.getStore(primaryKey, { createIfMissing: false })
        : await manager.getStore(primaryKey);
      if (options.reading && projectOnly) {
        approvedUser = await manager.listSharedUserMemories();
      } else if (options.reading && options.project === undefined && scopes.user && scopes.project) {
        for (const key of await manager.findParentScopes(scopes.project)) {
          const parent = await manager.getStore(key, { createIfMissing: false });
          if (parent) parents.push(parent);
        }
      }
      assertMemoryAccess();
    } catch (err) {
      return buildJsonResult({ ok: false, ...classifyMemoryError(err) }, true);
    }
    try {
      const opened = manager;
      const open = async (
        scope: MemoryScopeName,
        openOpts?: { createIfMissing?: boolean },
      ): Promise<MakerMemoryStore | null> => {
        assertMemoryAccess();
        const key = scopes[scope];
        if (!key) return null;
        if (scopeAtEntry !== null && deps.getManager().currentOwnerScopeKey?.() !== scopeAtEntry) {
          throw new MemoryError(
            'not-ready',
            'owner scope changed during async memory operation; aborting (retry against current scope)',
          );
        }
        const openedStore = openOpts?.createIfMissing === false
          ? await opened.getStore(key, { createIfMissing: false })
          : await opened.getStore(key);
        assertMemoryAccess();
        return openedStore;
      };
      assertMemoryAccess();
      const data = await (fn as (store: MakerMemoryStore | null, ctx: WithStoreContext) => Promise<unknown>)(
        store,
        { store, scopeKey, manager, scopes, projectOnly, parents, approvedUser, open },
      );
      assertMemoryAccess();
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
  };
  const entryCtx = deps.getSessionContext?.();
  if (!entryCtx?.isMemoryAccessAllowed) return runWithStore();
  try {
    return await MakerMemoryManager.withRequestAdmission(() => {
      const live = deps.getSessionContext?.();
      if (live?.isMemoryAccessAllowed && live.isMemoryAccessAllowed() !== true) {
        throw new MemoryError('not-ready', 'memory access for this shared provider is not authorized');
      }
    }, runWithStore);
  } catch (err) {
    return buildJsonResult({ ok: false, ...classifyMemoryError(err) }, true);
  }
}
