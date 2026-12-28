import path from 'node:path';

import { isReviewSessionSource } from '../../shared/sessionSource.js';
import type { WorktreeProvisioningProgress } from '../../shared/worktreeProvisioning.js';
import { checkWorktreeSourceRef } from '../worktree/sourceRef.js';
import { formatWorktreeError } from '../worktree/errorClassifier.js';

import type {
  CreateWorktreeReq,
  CreateWorktreeResp,
  DetectCwdResp,
  ListBranchesResp,
  WorktreeMeta,
} from '../worktree/types.js';

export interface HandoffWorktreeDeps {
  getForSession: (sessionId: string) => WorktreeMeta | null;
  listAll: () => WorktreeMeta[];
  detectCwd: (cwd: string) => Promise<DetectCwdResp>;
  suggestName: (baseRepo: string) => Promise<string>;
  listBranches: (repoDir: string) => Promise<ListBranchesResp>;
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
  resolveFreshSource?: (
    baseRepo: string,
    fallback: string,
  ) => Promise<{ sourceBranch: string; fetched?: boolean; reason?: string }>;
  resolveExplicitSource?: (
    baseRepo: string,
    ref: string,
  ) => Promise<{ sourceBranch: string; fetched?: boolean; reason?: string }>;
  getPreferredSourceBranch?: (
    baseRepo: string,
  ) => Promise<string | null | undefined> | string | null | undefined;
  resolvePreferredSource?: (
    baseRepo: string,
    preferred: string,
  ) => Promise<{ sourceBranch: string; fetched?: boolean; reason?: string } | null>;
}

export type HandoffSourceResolvers = Required<
  Pick<
    HandoffWorktreeDeps,
    'resolveFreshSource' | 'resolveExplicitSource' | 'getPreferredSourceBranch' | 'resolvePreferredSource'
  >
>;

async function resolvePreferredHandoffSource(
  deps: HandoffWorktreeDeps,
  baseRepo: string,
): Promise<{ sourceBranch: string; fetched?: boolean; reason?: string } | null> {
  if (!deps.getPreferredSourceBranch || !deps.resolvePreferredSource) return null;
  let preferred: string | null | undefined;
  try {
    preferred = await deps.getPreferredSourceBranch(baseRepo);
  } catch {
    return null;
  }
  const check = checkWorktreeSourceRef(preferred);
  if (!check.ok) return null;
  try {
    return await deps.resolvePreferredSource(baseRepo, check.value);
  } catch {
    return null;
  }
}

type HandoffBaseRepoFailure = 'git-not-installed' | 'not-git-repo' | 'unregistered-worktree';

export type PrepareHandoffWorktreeResult =
  | {
      ok: true;
      sessionId: string;
      meta: WorktreeMeta;
      staleBaseReason?: string;
    }
  | { ok: false; message: string; reason?: HandoffBaseRepoFailure };

function explicitSourceFailureHint(reason: string | undefined): string {
  if (reason === 'not-on-remote') return ' The remote has no such branch.';
  if (reason) return ' It could not be fetched from the remote, and no usable local copy exists.';
  return '';
}

function isSamePathOrUnder(a: string, b: string): boolean {
  const norm = (p: string) => {
    const r = path.resolve(p);
    return process.platform === 'win32' ? r.toLowerCase() : r;
  };
  const na = norm(a);
  const nb = norm(b);
  return na === nb || na.startsWith(nb + path.sep);
}

export async function resolveHandoffBaseRepo(
  deps: Pick<HandoffWorktreeDeps, 'getForSession' | 'listAll' | 'detectCwd'>,
  dispatcherSessionId: string | undefined,
  workingDir: string,
): Promise<
  | { baseRepo: string }
  | { baseRepo: null; message: string; reason: HandoffBaseRepoFailure }
> {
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
  if (!det.isInsideWorktree) {
    return { baseRepo: det.repoRoot };
  }
  const owner = deps.listAll().find((m) => isSamePathOrUnder(workingDir, m.path));
  if (owner) return { baseRepo: owner.baseRepo };
  return {
    baseRepo: null,
    reason: 'unregistered-worktree',
    message: `workingDir 位于一个未登记的 git worktree 内,无法定位 base repo: ${workingDir}`,
  };
}

export function shouldRecycleHandoffWorktreeOnFailure(sessionCreated: boolean): boolean {
  return !sessionCreated;
}

async function raceWithAbort<T>(
  promise: Promise<T>,
  signal?: AbortSignal,
): Promise<{ aborted: true } | { aborted: false; value: T }> {
  if (!signal) return { aborted: false, value: await promise };
  if (signal.aborted) {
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

export async function runCancellableHandoffWorktree<
  T extends { ok: true } | { ok: false },
>(
  prepare: () => Promise<T>,
  signal: AbortSignal | undefined,
  discardOrphan: (result: Extract<T, { ok: true }>) => Promise<unknown>,
): Promise<{ aborted: true } | { aborted: false; result: T }> {
  if (signal?.aborted) {
    return { aborted: true };
  }
  const task = prepare();
  if (!signal) {
    return { aborted: false, result: await task };
  }
  const raced = await raceWithAbort(task, signal);
  if (raced.aborted) {
    void task
      .then((late) => {
        if (late.ok) {
          return discardOrphan(late as Extract<T, { ok: true }>).catch(() => undefined);
        }
      })
      .catch(() => undefined);
    return { aborted: true };
  }
  if (signal.aborted) {
    if (raced.value.ok) {
      await discardOrphan(raced.value as Extract<T, { ok: true }>).catch(() => undefined);
    }
    return { aborted: true };
  }
  return { aborted: false, result: raced.value };
}

async function resolveDefaultHandoffSource(
  deps: HandoffWorktreeDeps,
  baseRepo: string,
  signal: AbortSignal | undefined,
): Promise<{ aborted: true } | { aborted: false; sourceBranch: string; staleBaseReason?: string }> {
  const branchStep = await raceWithAbort(deps.listBranches(baseRepo), signal);
  if (branchStep.aborted) return { aborted: true };
  const fallback = branchStep.value.current || 'HEAD';
  if (!deps.resolveFreshSource) return { aborted: false, sourceBranch: fallback };
  const freshStep = await raceWithAbort(deps.resolveFreshSource(baseRepo, fallback), signal);
  if (freshStep.aborted) return { aborted: true };
  const fresh = freshStep.value;
  return {
    aborted: false,
    sourceBranch: fresh.sourceBranch,
    ...(fresh.fetched === false && fresh.reason !== 'no-remote'
      ? { staleBaseReason: fresh.reason ?? 'fetch-failed' }
      : {}),
  };
}

export async function prepareHandoffWorktree(
  deps: HandoffWorktreeDeps,
  dispatcherSessionId: string | undefined,
  workingDir: string,
  options?: {
    sourceRef?: string;
    onDemand?: true;
    agentKind?: string;
    sparseProfile?: string;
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
    const branchStep = await raceWithAbort(deps.listBranches(dispatcherWorktree.path), options?.signal);
    if (branchStep.aborted) return { ok: false, message: 'Worktree creation aborted' };
    const { current } = branchStep.value;
    if (current && current !== 'HEAD') {
      sourceBranch = current;
    } else {
      const headSha = deps.resolveCommit
        ? await raceWithAbort(deps.resolveCommit(dispatcherWorktree.path, 'HEAD'), options?.signal)
        : ({ aborted: false, value: null } as const);
      if (headSha.aborted) return { ok: false, message: 'Worktree creation aborted' };
      sourceBranch = headSha.value ?? dispatcherWorktree.branch;
    }
  } else {
    const preferredStep = await raceWithAbort(
      resolvePreferredHandoffSource(deps, baseRepo),
      options?.signal,
    );
    if (preferredStep.aborted) return { ok: false, message: 'Worktree creation aborted' };
    const preferred = preferredStep.value;
    if (preferred) {
      sourceBranch = preferred.sourceBranch;
      if (preferred.fetched === false) staleBaseReason = preferred.reason ?? 'fetch-failed';
    } else {
      const fresh = await resolveDefaultHandoffSource(deps, baseRepo, options?.signal);
      if (fresh.aborted) return { ok: false, message: 'Worktree creation aborted' };
      sourceBranch = fresh.sourceBranch;
      staleBaseReason = fresh.staleBaseReason;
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
  const request = {
    sessionId, baseRepo, name, sourceBranch,
    ...(options?.onDemand ? { onDemand: true as const, agentKind: options.agentKind } : {}),
    ...(options?.sparseProfile ? { sparseProfile: options.sparseProfile } : {}),
  };
  const resp = createOpts
    ? await deps.createWorktree(request, createOpts)
    : await deps.createWorktree(request);
  if (!resp.ok) {
    let hint = '';
    if (options?.sourceRef && (await deps.resolveCommit?.(baseRepo, sourceBranch)) === null) {
      hint = explicitSourceFailureHint(staleBaseReason)
        || ' If the branch only exists on the remote, pass it as "origin/<branch>".';
    }
    return { ok: false, message: formatWorktreeError(resp.error) + hint };
  }
  return { ok: true, sessionId, meta: resp.meta, ...(staleBaseReason ? { staleBaseReason } : {}) };
}

export type PrepareTaskWorktreeResult =
  | { ok: true; meta: WorktreeMeta; created: boolean; restored?: true; staleBaseReason?: string }
  | { ok: false; errorCode: 'PRECONDITION_FAILED' | 'INVALID_ARGS' | 'WORKTREE_UNAVAILABLE'; message: string };

export async function prepareTaskWorktree(
  deps: Omit<HandoffWorktreeDeps, 'createId'> & {
    restore?: (sessionId: string) => Promise<{ ok: boolean; snapshotApplied?: boolean; reason?: string }>;
    hasAppliedTaskSnapshot?: (checkout: string) => boolean;
    nothingToRestore?: (sessionId: string) => Promise<boolean>;
  },
  input: {
    sessionId: string;
    caller: { workingDir: string | null; worktreePath?: string | null; status: string; source: string | null };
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
  if (existing && !deps.hasAppliedTaskSnapshot?.(existing.path)) return { ok: true, meta: existing, created: false };
  const boundPath = caller.worktreePath;
  const borrowed = !!boundPath && deps.listAll().some((meta) =>
    meta.sessionId !== sessionId && isSamePathOrUnder(meta.path, boundPath) && isSamePathOrUnder(boundPath, meta.path));
  if (existing || (boundPath && !borrowed)) {
    const unavailable = {
      ok: false, errorCode: 'WORKTREE_UNAVAILABLE',
      message: 'Could not restore the existing task worktree. Check its recovery status before retrying.',
    } as const;
    if (!boundPath || borrowed || (existing && path.resolve(existing.path) !== path.resolve(boundPath))) return unavailable;
    const result = await deps.restore?.(sessionId).catch(() => null);
    if (result?.ok && result.snapshotApplied !== false) {
      const restored = deps.getForSession(sessionId);
      if (!restored || path.resolve(restored.path) !== path.resolve(boundPath)) return unavailable;
      return { ok: true, meta: restored, created: false, restored: true };
    }
    if (existing || (result?.reason !== 'gone' && result?.reason !== 'no-worktree')) return unavailable;
    if (!(await deps.nothingToRestore?.(sessionId).catch(() => false))) return unavailable;
  }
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
