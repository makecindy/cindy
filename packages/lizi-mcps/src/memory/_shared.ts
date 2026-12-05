/**
 * memory/_shared.ts
 *
 * 共享 helpers:
 *  - buildJsonResult: 拼成单 text MemoryToolResult, 跟 scheduler/_shared 同形
 *  - withStore:       拿 per-workdir MakerMemoryStore, 自动 try/catch + 错误翻译
 *
 * MakerMemoryManager 通过 deps.getManager() lazy 拿 (跟 scheduler 同模式),
 * manager 自身可能在用户切 mode/账号时被替换, 不能持长生命周期引用。
 *
 * deps.workdir 是 MCP server 工厂里的 fallback。Codex HTTP bridge 初始化期拿到
 * 的是全局空 ctx，所以 tool call 时优先通过 deps.getSessionContext() 读取当前
 * thread 的真实 workingDir。
 */

import { z } from 'zod';

import {
  isMemoryType,
  isSafeMemoryMarkdownFilename,
  MemoryError,
  parseFilename,
  resolveMemoryScopeKey,
  validateSlug,
  type MakerMemoryManager,
  type MakerMemoryStore,
  type WriteOptions,
} from '@cindy/maker-core';

import type { MemoryToolResult } from '../cindy_memoryToolRegistry.js';
import type { MemoryMcpDeps } from '../types.js';
import { classifyMemoryError } from './errors.js';

/**
 * memory_write / memory_consolidate 的 name: 裸 slug, 或 MEMORY.md 索引里的文件名。
 * 只描述形状, 不重复 storage 的 slug 规则 (字符集 / 长度 / type 前缀 / .md):
 * 那些规则依赖 type 与存量分片, 声明式 schema 无法表达, 抄一份必然与 storage 漂移。
 * 非法 name 由 storage 拒绝, 错误信息里带着可直接重发的正确写法。
 */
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

/**
 * 拿当前 session 绑定 workdir 的 Store. manager 不可用 (没注入 / disabled) 时
 * 返 MAKER_MEMORY_NOT_READY 错误, 调用方按 plan 决定是否提示用户开 mode。
 */
export type WithStoreContext = {
  store: MakerMemoryStore | null;
  /** 解析后的 session scope key (已归一到仓库根)。 */
  scopeKey: string;
  manager: MakerMemoryManager;
  /** 这次任务有哪几份记忆 (见 MakerMemoryManager.memoryScopesFor)。 */
  scopes: { user: string | null; project: string | null };
  /** 打开其中一份; 这次任务没有那一份 (或 createIfMissing=false 且尚未落盘) 时返回 null。 */
  open(scope: MemoryScopeName, opts?: { createIfMissing?: boolean }): Promise<MakerMemoryStore | null>;
};

/**
 * 普通任务有两份记忆: `user` 关于用户本人、每个项目都生效; `project` 只属于当前
 * 仓库或目录。伙伴和一次性对话只有一份, 传了 scope 也落在那一份上。
 */
export type MemoryScopeName = 'user' | 'project';
const SCOPE_NAMES: readonly MemoryScopeName[] = ['project', 'user'];

export const memoryScopeArg = z
  .enum(['user', 'project'])
  .optional()
  .describe('哪一份记忆: user = 关于用户本人、每个项目都生效; project = 只属于当前仓库或目录');

/**
 * 操作另一个项目的记忆 (整理记忆时用)。值取自 `memory_scopes`; 传了之后这次调用里的
 * `project` 那一份就是它, `user` 那一份不变。宿主对带这个参数的调用不走可信 server 的静默
 * 放行, 交给当前任务的权限档 (docs/product-rules/cindy-memory.md §8)。
 */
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

/** 当目标作用域尚未建库时, 按与 storage 一致的规则先校验文件名/slug, 再报 not-found。 */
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

/**
 * 新条目写到哪一份: 调用方指定的优先; 没指定时 `user` 类进账号级, 其余进项目。
 * 这次任务没有那一份 (伙伴 / 一次性对话) 就落在仅有的那一份上。
 */
export async function storeForNew(
  ctx: WithStoreContext,
  scope: MemoryScopeName | undefined,
  type: string,
): Promise<{ store: MakerMemoryStore; scope: MemoryScopeName }> {
  const wanted = scope ?? (type === 'user' ? 'user' : 'project');
  const name = ctx.scopes[wanted] ? wanted : wanted === 'user' ? 'project' : 'user';
  return { store: (await ctx.open(name, { createIfMissing: true }))!, scope: name };
}

/**
 * 探测已有文件在哪一份 (只读, 不建空目录)。两份都有同名文件时抛 invalid-filename 要求指明 scope;
 * 两份都没有时返回 null (由调用方决定报 not-found 或按新条目建库)。
 */
export async function findStoreHolding(
  ctx: WithStoreContext,
  filename: string,
  scope?: MemoryScopeName,
  type?: WriteOptions['type'],
  opts?: { allowSeparatorFallback?: boolean },
): Promise<{ store: MakerMemoryStore; scope: MemoryScopeName } | null> {
  const names = SCOPE_NAMES.filter((name) => ctx.scopes[name] && (!scope || name === scope));
  const candidates = names.length > 0 ? names : SCOPE_NAMES.filter((name) => ctx.scopes[name]);
  const found: Array<{ store: MakerMemoryStore; scope: MemoryScopeName }> = [];
  let unresolved: unknown;
  for (const name of candidates) {
    const store = await ctx.open(name, { createIfMissing: false });
    if (!store) continue;
    try {
      const resolved = type ? await store.resolveFilename(type, filename) : filename;
      if (await holds(store, resolved, opts)) found.push({ store, scope: name });
    } catch (error) {
      // A legacy prefixed slug may exist only in the other scope. Never create it here.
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

/**
 * 已有文件在哪一份 (只读探测, 不为不存在的作用域建空目录)。没指定 scope 时两份都找:
 * 只在一份里就用那一份; 两份都有时要求调用方指明; 两份都没有时按既有规则报校验错或 NOT_FOUND。
 *
 * 传了 `type` 时 `filename` 是调用方给的名字 (slug 或索引里的文件名), 先按各份自己的
 * 分片地址规则解析成落盘文件名再找 —— 同一个名字在两份里可以落在不同的存量文件上。
 */
export async function storeHolding(
  ctx: WithStoreContext,
  filename: string,
  scope?: MemoryScopeName,
  type?: WriteOptions['type'],
  opts?: { allowSeparatorFallback?: boolean },
): Promise<{ store: MakerMemoryStore; scope: MemoryScopeName }> {
  const names = SCOPE_NAMES.filter((name) => ctx.scopes[name] && (!scope || name === scope));
  const candidates = names.length > 0 ? names : SCOPE_NAMES.filter((name) => ctx.scopes[name]);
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
      // A legacy prefixed slug may exist only in the other scope. Never create it here.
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
  options?: { project?: string; accountWide?: boolean; createIfMissing?: true; mutating?: boolean },
): Promise<MemoryToolResult>;
export async function withStore(
  deps: MemoryMcpDeps,
  fn: (store: MakerMemoryStore | null, ctx: WithStoreContext) => Promise<unknown>,
  options: { project?: string; accountWide?: boolean; createIfMissing: false; mutating?: boolean },
): Promise<MemoryToolResult>;
export async function withStore(
  deps: MemoryMcpDeps,
  fn:
    | ((store: MakerMemoryStore, ctx: WithStoreContext) => Promise<unknown>)
    | ((store: MakerMemoryStore | null, ctx: WithStoreContext) => Promise<unknown>),
  /** `accountWide`: 这次调用要看账号下的全部范围 (memory_scopes), 与 `project` 一样只对有账号级记忆的任务开放。 */
  options: { project?: string; accountWide?: boolean; createIfMissing?: boolean; mutating?: boolean } = {},
): Promise<MemoryToolResult> {
  let store: MakerMemoryStore | null;
  let manager: MakerMemoryManager;
  let scopeKey: string;
  let scopes: WithStoreContext['scopes'];
  let scopeAtEntry: string | null = null;
  try {
    manager = deps.getManager();
    const ctx = deps.getSessionContext?.();
    // Orca Worker 会话是临时协作子任务, 长期记忆对其只读: 防止把 Lead 的临时派单、
    // 一次性审批或分支级约束写进长期 user/project 记忆 (需沉淀的结论回传 Lead 决定)。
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
    // Bot scope comes from the host-bound session, never tool arguments. Use
    // the manager's independent-scope policy, just like its getStore path.
    if (!manager.isEnabled(ctx?.memoryScopeKey)) {
      return buildJsonResult(
        { ok: false, code: 'MAKER_MEMORY_NOT_READY', message: 'maker memory disabled (mode != "maker")' },
        true,
      );
    }
    // 操作锚点 (review #2388 Codex 4th P1): getStore 返回的裸 store 在 manager
    // 守卫之外被调用方 await — 在拿 store 前捕获 scope, fn 完成后复核, 期间
    // 登出/切账号则操作结果不可信, fail-closed。
    scopeAtEntry = manager.currentOwnerScopeKey?.() ?? null;
    const workdir = ctx?.workingDir ?? deps.workdir;
    // SSH remote 会话 (ctx 带 remoteHostId) 的 workdir 是远端路径 — 经 scope
    // key 定位, 与 agent 启动注入 (claude-code/codex index.ts) 同一键规则;
    // 本地会话在此额外做 git worktree 归一化 (#2379)。已注入的 memoryScopeKey
    // (含 bot: / ssh:) 原样透传, 不再二次解析。
    scopeKey =
      ctx?.memoryScopeKey ?? (await resolveMemoryScopeKey(workdir, ctx?.remoteHostId));
    // git 探测是 await: 期间 logout / 切账号会换 owner, 甚至换掉 getManager()
    // 绑定的 manager。必须在 getStore 前按入口 scope 复核, 否则会把解析到的
    // key 开到新 owner 的池里 (Codex #2399 P1, 对齐 manager.getStore 的
    // scopeAtEntry + assertScopeUnchanged)。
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
    scopes = manager.memoryScopesFor(scopeKey);
    // 只有带账号级记忆的任务能看到或换到别的项目 (普通任务、伙伴的项目); 只有自己那一份的
    // (旧式伙伴记忆、Cindy 记忆总开关关着时的伙伴项目) 不行。
    if ((options.project !== undefined || options.accountWide) && !scopes.user) {
      return buildJsonResult(
        { ok: false, code: 'INVALID_PARAMS', message: 'this task has only its own memory; other projects are not available' },
        true,
      );
    }
    if (options.project !== undefined) {
      // 传进来的键不可信: 只接受当前账号下确实有记忆的项目, 不为任意路径打开存储
      // (与记忆页对范围键的校验同一规则)。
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
  } catch (err) {
    return buildJsonResult({ ok: false, ...classifyMemoryError(err) }, true);
  }
  try {
    const opened = manager;
    // 一次工具调用可能先后打开两份记忆 (账号级、项目)。每次打开都会按「当时」的账号
    // 重新绑定, 所以必须在每一次打开前按入口账号复核: 否则 A 账号发起的操作会在中途
    // 切换后落到 B 账号的同名文件上, 事后的最终复核只能报错、撤不回已经做完的删除。
    const open = async (
      scope: MemoryScopeName,
      openOpts?: { createIfMissing?: boolean },
    ): Promise<MakerMemoryStore | null> => {
      const key = scopes[scope];
      if (!key) return null;
      if (scopeAtEntry !== null && deps.getManager().currentOwnerScopeKey?.() !== scopeAtEntry) {
        throw new MemoryError(
          'not-ready',
          'owner scope changed during async memory operation; aborting (retry against current scope)',
        );
      }
      return openOpts?.createIfMissing === false
        ? opened.getStore(key, { createIfMissing: false })
        : opened.getStore(key);
    };
    const data = await (fn as (store: MakerMemoryStore | null, ctx: WithStoreContext) => Promise<unknown>)(
      store,
      { store, scopeKey, manager, scopes, open },
    );
    // 操作后复核: owner 在 fn 执行期间切换 → 结果不可信, 不得按成功返回。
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
