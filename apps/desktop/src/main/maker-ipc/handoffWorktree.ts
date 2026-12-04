import path from 'node:path';

import { isReviewSessionSource } from '../../shared/sessionSource.js';
import type { WorktreeProvisioningProgress } from '../../shared/worktreeProvisioning.js';
import { checkWorktreeSourceRef } from '../worktree/sourceRef.js';

import type {
  CreateWorktreeReq,
  CreateWorktreeResp,
  DetectCwdResp,
  ListBranchesResp,
  WorktreeMeta,
} from '../worktree/types.js';

/**
 * send_to_session create 分支的 worktree 准备逻辑(use_worktree=true 时)。
 *
 * 职责:从 dispatcher session 的 workingDir 解析出 base repo,然后为「即将创建的
 * 新 session」预建一个正规的 session worktree(与 UI 新会话勾选 worktree 产出的
 * 完全同类:.cindy-worktrees/<name> + cindy/<name> 分支、worktreeStore 绑定、关闭时
 * auto-stash 清理)。调用方拿到 worktree 路径后以其为 workingDir 创建 session。
 *
 * base repo 解析的三种情况(按序):
 *  1. dispatcher 自己就是 worktree session(store 里有绑定)→ 直接用绑定的 baseRepo,
 *     避免 detectCwd 把 worktree 根当 repo 根(git rev-parse --show-toplevel 在
 *     linked worktree 里返回的是 worktree 根,不是主仓库根)。
 *  2. workingDir 是普通 git 仓库 → repoRoot 即 baseRepo。
 *  3. workingDir 在某个 worktree 内但 dispatcher 没绑定(如 scheduler ephemeral
 *     worktree 场景)→ 按路径前缀在 store 全量登记里反查所属 worktree 的 baseRepo。
 *
 * 依赖全部注入(WorktreeManager 的函数 + id 生成器),便于内存 harness 直接单测,
 * 不需要 Electron / 真 git(见 __tests__/handoffWorktree.test.ts)。
 */
export interface HandoffWorktreeDeps {
  getForSession: (sessionId: string) => WorktreeMeta | null;
  listAll: () => WorktreeMeta[];
  detectCwd: (cwd: string) => Promise<DetectCwdResp>;
  suggestName: (baseRepo: string) => Promise<string>;
  /** 列分支 + 当前检出分支;repoDir 可以是主仓根,也可以是 linked worktree 路径。 */
  listBranches: (repoDir: string) => Promise<ListBranchesResp>;
  /** 把 ref(如 HEAD)解析为 commit SHA,失败返回 null(WorktreeManager.revParseCommit)。 */
  resolveCommit?: (repoDir: string, ref: string) => Promise<string | null>;
  createWorktree: (
    req: CreateWorktreeReq,
    options?: {
      signal?: AbortSignal;
      onStageChange?: (stage: 'queued' | 'creating') => void;
      onProgress?: (progress: WorktreeProvisioningProgress) => void;
    },
  ) => Promise<CreateWorktreeResp>;
  createId: () => string;
  /**
   * 新任务基底解析(worktree/freshBase.ts 的 resolveFreshSourceBranch):fetch 基准
   * remote 默认分支并返回 `<remote>/<默认分支>`,失败回退 fallback。不注入时保持
   * 旧行为(直接用 baseRepo 当前分支)——仅用于测试或明确要跟随本地状态的调用方。
   * fetched=false 表示没能刷新远端,reason 说明退用了哪种本地基底。
   */
  resolveFreshSource?: (
    baseRepo: string,
    fallback: string,
  ) => Promise<{ sourceBranch: string; fetched?: boolean; reason?: string }>;
  /**
   * 显式基线解析(worktree/freshBase.ts 的 resolveExplicitSourceRef):点名远端分支时先 fetch
   * 这一条分支,并返回无歧义的 `refs/remotes/...` 全名。fetched=false 表示没能刷新,基线取自
   * 本地已有的副本;不注入时显式基线原样使用、不联网。
   */
  resolveExplicitSource?: (
    baseRepo: string,
    ref: string,
  ) => Promise<{ sourceBranch: string; fetched?: boolean; reason?: string }>;
}

type HandoffBaseRepoFailure = 'git-not-installed' | 'not-git-repo' | 'unregistered-worktree';

export type PrepareHandoffWorktreeResult =
  | {
      ok: true;
      sessionId: string;
      meta: WorktreeMeta;
      /** 走了新鲜基底或显式远端基线解析但没能 fetch 时的原因:基底来自本地已有引用,可能落后远端。 */
      staleBaseReason?: string;
    }
  | { ok: false; message: string; reason?: HandoffBaseRepoFailure };

/** 显式远端基线没能刷新、随后又建不出 worktree 时,补在报错后面的原因。 */
function explicitSourceFailureHint(reason: string | undefined): string {
  if (reason === 'not-on-remote') return ' The remote has no such branch.';
  if (reason) return ' It could not be fetched from the remote, and no usable local copy exists.';
  return '';
}

/** a 是否等于 b 或位于 b 目录之下(大小写按 Windows 习惯不敏感比较,POSIX 敏感)。 */
function isSamePathOrUnder(a: string, b: string): boolean {
  const norm = (p: string) => {
    const r = path.resolve(p);
    return process.platform === 'win32' ? r.toLowerCase() : r;
  };
  const na = norm(a);
  const nb = norm(b);
  return na === nb || na.startsWith(nb + path.sep);
}

/** 解析 dispatcher workingDir 对应的 base repo;解析不出时返回 null + 原因。 */
export async function resolveHandoffBaseRepo(
  deps: Pick<HandoffWorktreeDeps, 'getForSession' | 'listAll' | 'detectCwd'>,
  dispatcherSessionId: string | undefined,
  workingDir: string,
): Promise<
  | { baseRepo: string }
  | { baseRepo: null; message: string; reason: HandoffBaseRepoFailure }
> {
  // 情况 1:dispatcher 自己是 worktree session,且 workingDir 确实还在那个 worktree 下
  //(防 workingDir 后来被改走后误用旧绑定)。
  if (dispatcherSessionId) {
    const own = deps.getForSession(dispatcherSessionId);
    if (own && isSamePathOrUnder(workingDir, own.path)) {
      return { baseRepo: own.baseRepo };
    }
  }

  const det = await deps.detectCwd(workingDir);
  if (!det.gitInstalled) {
    return { baseRepo: null, reason: 'git-not-installed', message: 'git 未安装,无法创建 worktree' };
  }
  if (!det.isGitRepo || !det.repoRoot) {
    return { baseRepo: null, reason: 'not-git-repo', message: `workingDir 不是 git 仓库,无法创建 worktree: ${workingDir}` };
  }
  // 情况 2:普通 git 仓库。
  if (!det.isInsideWorktree) {
    return { baseRepo: det.repoRoot };
  }
  // 情况 3:在别人的 worktree 里 → 按路径反查登记表。
  const owner = deps.listAll().find((m) => isSamePathOrUnder(workingDir, m.path));
  if (owner) return { baseRepo: owner.baseRepo };
  return {
    baseRepo: null,
    reason: 'unregistered-worktree',
    message: `workingDir 位于一个未登记的 git worktree 内,无法定位 base repo: ${workingDir}`,
  };
}

/**
 * create 失败路径上「该不该回收刚建的 worktree」的决策(register.ts 的 catch 消费):
 *  - session 未建成(bootstrapSession 前 / 中失败)→ 回收:worktree 无主,不删会留下
 *    孤儿目录与 store 绑定,且 skill 侧拿到 ok:false 不会记绑定,下轮重投会再建一套。
 *  - session 已建成(仅后续 send / 持久化失败)→ 绝不回收:session 的 workingDir 与
 *    DB worktree_path 都指着这个目录(removeWorktreeForSession 故意不清 DB 字段),
 *    删掉会让该会话变成指向不存在目录的孤儿——BUSY 分支甚至还有 turn 正在其中跑,
 *    强删等于抽走运行中的工作目录。它随 session 正常 close 生命周期回收即可。
 */
export function shouldRecycleHandoffWorktreeOnFailure(sessionCreated: boolean): boolean {
  return !sessionCreated;
}

/**
 * 在不中断底层共享任务（如 single-flight fetch）的前提下，让调用方在 signal
 * 中止时立刻脱离等待。返回 `{ aborted: true }` 表示被取消。
 */
async function raceWithAbort<T>(
  promise: Promise<T>,
  signal?: AbortSignal,
): Promise<{ aborted: true } | { aborted: false; value: T }> {
  if (!signal) return { aborted: false, value: await promise };
  if (signal.aborted) {
    // 吞掉脱离后可能出现的 late rejection，避免 unhandledRejection。
    void promise.catch(() => undefined);
    return { aborted: true };
  }
  return new Promise<{ aborted: true } | { aborted: false; value: T }>((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      resolve({ aborted: true });
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        if (settled) return;
        settled = true;
        resolve({ aborted: false, value });
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        if (settled) return;
        settled = true;
        reject(err);
      },
    );
  });
}

/**
 * 为新 session 预建 worktree:解析 baseRepo → 生成不冲突的名字 → 选源分支建 worktree。
 * 返回预生成的 sessionId(调用方必须用它作为新 session 的 id,worktreeStore 绑定已按它登记)。
 *
 * 源分支语义(2026-08-02 起):
 *  - dispatcher 自己是 worktree session 且 workingDir 在其下 → 视为「派生子任务」:
 *    以 dispatcher worktree 当前检出的分支为源,跟随其在途工作。
 *  - 其它情况(从主仓 / 未绑定目录派发)→ 视为「新任务」:经 resolveFreshSource 取
 *    fetch 后的远端默认分支为源。主仓 checkout 常年停在旧工作分支时,旧行为切出的
 *    工作区可落后上游上千 commit(实踩),这是本分支语义的直接动因。
 *  - 显式给出 sourceRef(调用方点名的基线)→ 直接用该引用为源,不再取默认分支。
 *    引用解析不了由 createWorktree 的 rev-parse 校验报错,不静默回退默认分支(#9513)。
 *    点名的是远端分支时先经 resolveExplicitSource fetch 这一条分支:另一台电脑刚 push 的
 *    分支在本机可能还不存在或停在旧提交。没能刷新时沿用本地副本并回报 staleBaseReason。
 */
export async function prepareHandoffWorktree(
  deps: HandoffWorktreeDeps,
  dispatcherSessionId: string | undefined,
  workingDir: string,
  options?: {
    sourceRef?: string;
    signal?: AbortSignal;
    onStageChange?: (stage: 'queued' | 'creating') => void;
    onProgress?: (progress: WorktreeProvisioningProgress) => void;
    onNameSelected?: (name: string) => void;
  },
): Promise<PrepareHandoffWorktreeResult> {
  if (options?.signal?.aborted) {
    return { ok: false, message: 'Worktree creation aborted' };
  }
  const resolvedStep = await raceWithAbort(
    resolveHandoffBaseRepo(deps, dispatcherSessionId, workingDir),
    options?.signal,
  );
  if (resolvedStep.aborted) return { ok: false, message: 'Worktree creation aborted' };
  const resolved = resolvedStep.value;
  if (resolved.baseRepo === null) return { ok: false, message: resolved.message, reason: resolved.reason };
  if (options?.signal?.aborted) {
    return { ok: false, message: 'Worktree creation aborted' };
  }
  const baseRepo = resolved.baseRepo;

  const nameStep = await raceWithAbort(deps.suggestName(baseRepo), options?.signal);
  if (nameStep.aborted) return { ok: false, message: 'Worktree creation aborted' };
  const name = nameStep.value;
  options?.onNameSelected?.(name);
  if (options?.signal?.aborted) {
    return { ok: false, message: 'Worktree creation aborted' };
  }
  const dispatcherWorktree = dispatcherSessionId ? deps.getForSession(dispatcherSessionId) : null;
  const continuingDispatcherWork =
    !!dispatcherWorktree && isSamePathOrUnder(workingDir, dispatcherWorktree.path);
  let sourceBranch: string;
  let staleBaseReason: string | undefined;
  if (options?.sourceRef) {
    // 显式基线优先:调用方点名了分支/远端引用,就不再按默认分支或 dispatcher 在途分支推导。
    sourceBranch = options.sourceRef;
    if (deps.resolveExplicitSource) {
      const explicitStep = await raceWithAbort(
        deps.resolveExplicitSource(baseRepo, options.sourceRef),
        options?.signal,
      );
      if (explicitStep.aborted) return { ok: false, message: 'Worktree creation aborted' };
      const explicit = explicitStep.value;
      sourceBranch = explicit.sourceBranch;
      if (explicit.fetched === false) staleBaseReason = explicit.reason ?? 'fetch-failed';
    }
  } else if (continuingDispatcherWork) {
    // 派生子任务:源分支取 dispatcher worktree 里当前检出的分支——baseRepo 主 checkout
    // 的 current 可能是另一条分支,用它会丢 dispatcher 分支上的在途提交。
    const branchStep = await raceWithAbort(deps.listBranches(dispatcherWorktree.path), options?.signal);
    if (branchStep.aborted) return { ok: false, message: 'Worktree creation aborted' };
    const { current } = branchStep.value;
    if (current && current !== 'HEAD') {
      sourceBranch = current;
    } else {
      // detached HEAD(rev-parse --abbrev-ref 返回字面量 HEAD):跟随 dispatcher
      // 实际检出的提交(rev-parse HEAD 的 SHA)——创建时登记的分支可能早已落后
      // 实际工作位置,直接用会丢提交;解析失败才退登记分支。
      const headSha = deps.resolveCommit
        ? await raceWithAbort(deps.resolveCommit(dispatcherWorktree.path, 'HEAD'), options?.signal)
        : ({ aborted: false, value: null } as const);
      if (headSha.aborted) return { ok: false, message: 'Worktree creation aborted' };
      sourceBranch = headSha.value ?? dispatcherWorktree.branch;
    }
  } else {
    const branchStep = await raceWithAbort(deps.listBranches(baseRepo), options?.signal);
    if (branchStep.aborted) return { ok: false, message: 'Worktree creation aborted' };
    const { current } = branchStep.value;
    const fallback = current || 'HEAD';
    if (deps.resolveFreshSource) {
      const freshStep = await raceWithAbort(
        deps.resolveFreshSource(baseRepo, fallback),
        options?.signal,
      );
      if (freshStep.aborted) return { ok: false, message: 'Worktree creation aborted' };
      const fresh = freshStep.value;
      sourceBranch = fresh.sourceBranch;
      // 只在明确报告未 fetch 时标记;未返回 fetched 的注入方按未知处理,不误报。
      // 没有 remote 的纯本地仓库无所谓落后,也不标记。
      if (fresh.fetched === false && fresh.reason !== 'no-remote') {
        staleBaseReason = fresh.reason ?? 'fetch-failed';
      }
    } else {
      sourceBranch = fallback;
    }
  }
  if (options?.signal?.aborted) {
    return { ok: false, message: 'Worktree creation aborted' };
  }
  const sessionId = deps.createId();
  const createOpts =
    options?.signal || options?.onStageChange || options?.onProgress
      ? {
          ...(options.signal ? { signal: options.signal } : {}),
          ...(options.onStageChange ? { onStageChange: options.onStageChange } : {}),
          ...(options.onProgress ? { onProgress: options.onProgress } : {}),
        }
      : undefined;
  const resp = createOpts
    ? await deps.createWorktree({ sessionId, baseRepo, name, sourceBranch }, createOpts)
    : await deps.createWorktree({ sessionId, baseRepo, name, sourceBranch });
  if (!resp.ok) {
    let hint = '';
    // 只有基线本身解析不了才补下一步:worktree 也会因为锁、路径、取消等原因建不出来,
    // 那时说「基线拉不到」是错的,会把调用方引去改一个没问题的 base_ref。
    if (options?.sourceRef && (await deps.resolveCommit?.(baseRepo, sourceBranch)) === null) {
      hint = explicitSourceFailureHint(staleBaseReason)
        // 只在远端有、本机没检出过的分支,裸分支名解析不了:告诉调用方怎么点名远端。
        || ' If the branch only exists on the remote, pass it as "origin/<branch>".';
    }
    return { ok: false, message: (resp.error.message || resp.error.kind) + hint };
  }
  return { ok: true, sessionId, meta: resp.meta, ...(staleBaseReason ? { staleBaseReason } : {}) };
}

export type PrepareTaskWorktreeResult =
  | { ok: true; meta: WorktreeMeta; created: boolean; staleBaseReason?: string }
  | { ok: false; errorCode: 'PRECONDITION_FAILED' | 'INVALID_ARGS' | 'WORKTREE_UNAVAILABLE'; message: string };

/**
 * create_task_worktree:给**已有任务自己**绑定一个托管 worktree(不搬任务、不重启 Agent)。
 *
 * 任务的 workingDir 与 Agent 进程保持不变:徽标与归档回收都以 worktreeStore 绑定为准,
 * Agent 在返回的路径里干活即可。已有绑定时原样返回(created=false),不会建第二个。
 * 没有 dispatcher 语义:调用方此刻没有 worktree,按「新任务」从刚 fetch 的远端默认分支切出。
 *
 * baseRef:显式基线(本地分支或远端引用)。给出时按该引用切出,不再取远端默认分支;
 * 引用解析不了直接报错,不静默回退默认分支(#9513)。远端分支先 fetch,见 prepareHandoffWorktree。
 */
export async function prepareTaskWorktree(
  deps: Omit<HandoffWorktreeDeps, 'createId'>,
  input: {
    sessionId: string;
    caller: { workingDir: string | null; status: string; source: string | null };
    repoDir?: string;
    baseRef?: string;
  },
): Promise<PrepareTaskWorktreeResult> {
  const { sessionId, caller, repoDir } = input;
  if (caller.status !== 'active') {
    return { ok: false, errorCode: 'PRECONDITION_FAILED', message: 'Only an active task can create a worktree.' };
  }
  if (isReviewSessionSource(caller.source)) {
    return { ok: false, errorCode: 'PRECONDITION_FAILED', message: 'Review tasks are read-only.' };
  }
  const existing = deps.getForSession(sessionId);
  if (existing) return { ok: true, meta: existing, created: false };
  if (repoDir !== undefined && !path.isAbsolute(repoDir)) {
    return { ok: false, errorCode: 'INVALID_ARGS', message: 'repo_dir must be an absolute path.' };
  }
  let baseRef: string | undefined;
  if (input.baseRef !== undefined) {
    const check = checkWorktreeSourceRef(input.baseRef);
    if (!check.ok) {
      return { ok: false, errorCode: 'INVALID_ARGS', message: `base_ref ${check.message}.` };
    }
    baseRef = check.value;
  }
  const directory = repoDir ?? caller.workingDir;
  if (!directory) {
    return { ok: false, errorCode: 'INVALID_ARGS', message: 'This task has no working directory; pass repo_dir.' };
  }
  const prepared = await prepareHandoffWorktree(
    { ...deps, createId: () => sessionId },
    undefined,
    directory,
    baseRef ? { sourceRef: baseRef } : undefined,
  );
  if (!prepared.ok) {
    return {
      ok: false,
      errorCode: 'WORKTREE_UNAVAILABLE',
      message: baseRef
        ? `Could not create the worktree from base_ref "${baseRef}": ${prepared.message}`
        : prepared.message,
    };
  }
  return {
    ok: true,
    meta: prepared.meta,
    created: true,
    ...(prepared.staleBaseReason ? { staleBaseReason: prepared.staleBaseReason } : {}),
  };
}
