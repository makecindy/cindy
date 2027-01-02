import path from 'node:path';
import { checkWorktreeSparseProfileArg } from '@cindy/maker-shared/worktree-paths';
import { resolveWorktreeSparseProfile } from '../worktree/sparseProfiles.js';

import { isReviewSessionSource } from '../../shared/sessionSource.js';
import type { WorktreeBaseStaleInfo } from '../../shared/worktreeBaseRefresh.js';
import type { WorktreeProvisioningProgress } from '../../shared/worktreeProvisioning.js';
import { checkWorktreeSourceRef } from '../worktree/sourceRef.js';
import { formatWorktreeError, UNTRUSTED_REPOSITORY_HINT } from '../worktree/errorClassifier.js';

import type {
  CreateWorktreeReq,
  CreateWorktreeResp,
  DetectCwdResult,
  ListBranchesResp,
  WorktreeMeta,
} from '../worktree/types.js';

export interface HandoffWorktreeDeps {
  getForSession: (sessionId: string) => WorktreeMeta | null;
  listAll: () => WorktreeMeta[];
  detectCwd: (cwd: string) => Promise<DetectCwdResult>;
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
  ) => Promise<{ sourceBranch: string; fetched?: boolean; reason?: string; staleBase?: WorktreeBaseStaleInfo }>;
  resolveExplicitSource?: (
    baseRepo: string,
    ref: string,
  ) => Promise<{ sourceBranch: string; fetched?: boolean; reason?: string; staleBase?: WorktreeBaseStaleInfo }>;
  getPreferredSourceBranch?: (
    baseRepo: string,
  ) => Promise<string | null | undefined> | string | null | undefined;
  resolvePreferredSource?: (
    baseRepo: string,
    preferred: string,
  ) => Promise<{ sourceBranch: string; fetched?: boolean; reason?: string; staleBase?: WorktreeBaseStaleInfo } | null>;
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
): Promise<{ sourceBranch: string; fetched?: boolean; reason?: string; staleBase?: WorktreeBaseStaleInfo } | null> {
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

type HandoffBaseRepoFailure =
  | 'git-not-installed'
  | 'not-git-repo'
  | 'untrusted-repository'
  | 'unregistered-worktree'
  | 'invalid-sparse-profile';

export type PrepareHandoffWorktreeResult =
  | {
      ok: true;
      sessionId: string;
      meta: WorktreeMeta;
      staleBaseReason?: string;
      staleBase?: WorktreeBaseStaleInfo;
    }
  | { ok: false; message: string; reason?: HandoffBaseRepoFailure };

function explicitSourceFailureHint(reason: string | undefined): string {
  if (reason === 'not-on-remote') return ' The remote has no such branch.';
  if (reason) return ' It could not be fetched from the remote, and no usable local copy exists.';
  return '';
}

function normalizeComparablePath(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function sameRepoPath(a: string, b: string): boolean {
  return normalizeComparablePath(a) === normalizeComparablePath(b);
}

function isSamePathOrUnder(a: string, b: string): boolean {
  const na = normalizeComparablePath(a);
  const nb = normalizeComparablePath(b);
  return na === nb || na.startsWith(nb + path.sep);
}

export interface TaskWorktreeRequestFingerprint {
  repoDir?: string;
  baseRef?: string;
  sparseProfile?: string;
}

function normalizeFingerprintRepoDir(repoDir: string | undefined): string | undefined {
  if (!repoDir) return undefined;
  const normalized = path.isAbsolute(repoDir) ? path.resolve(repoDir) : repoDir;
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function normalizeFingerprintBaseRef(baseRef: string | undefined): string | undefined {
  if (!baseRef) return undefined;
  const trimmed = baseRef.trim();
  return trimmed || baseRef;
}

export function taskWorktreeRequestFingerprint(input: {
  repoDir?: string;
  baseRef?: string;
  sparseProfile?: string;
}): TaskWorktreeRequestFingerprint {
  return {
    repoDir: normalizeFingerprintRepoDir(input.repoDir),
    baseRef: normalizeFingerprintBaseRef(input.baseRef),
    sparseProfile: input.sparseProfile,
  };
}

export function sameTaskWorktreeRequest(
  a: TaskWorktreeRequestFingerprint,
  b: TaskWorktreeRequestFingerprint,
): boolean {
  return a.repoDir === b.repoDir && a.baseRef === b.baseRef && a.sparseProfile === b.sparseProfile;
}

function matchesExistingSourceBranch(existingSourceBranch: string, requestedBaseRef: string): boolean {
  return (
    existingSourceBranch === requestedBaseRef
    || existingSourceBranch === `refs/remotes/${requestedBaseRef}`
    || existingSourceBranch === `refs/heads/${requestedBaseRef}`
    || requestedBaseRef === `refs/remotes/${existingSourceBranch}`
    || requestedBaseRef === `refs/heads/${existingSourceBranch}`
  );
}

async function findHandoffBaseRepo(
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
  if (det.dubiousOwnership) {
    return { baseRepo: null, reason: 'untrusted-repository', message: UNTRUSTED_REPOSITORY_HINT };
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

export async function resolveHandoffBaseRepo(
  deps: Parameters<typeof findHandoffBaseRepo>[0],
  dispatcherSessionId: string | undefined,
  workingDir: string,
  sparseProfile?: string,
) {
  const result = await findHandoffBaseRepo(deps, dispatcherSessionId, workingDir);
  if (result.baseRepo !== null && sparseProfile !== undefined) {
    if (!await resolveWorktreeSparseProfile(result.baseRepo, sparseProfile)) {
      return { baseRepo: null, reason: 'invalid-sparse-profile', message: 'Unknown or invalid sparse_profile. Check list_worktree_sparse_profiles for this repository.' } as const;
    }
  }
  return result;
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
): Promise<
  | { aborted: true }
  | { aborted: false; sourceBranch: string; staleBaseReason?: string; staleBase?: WorktreeBaseStaleInfo }
> {
  const branchStep = await raceWithAbort(deps.listBranches(baseRepo), signal);
  if (branchStep.aborted) return { aborted: true };
  const fallback = branchStep.value.current || 'HEAD';
  if (!deps.resolveFreshSource) return { aborted: false, sourceBranch: fallback };
  const freshStep = await raceWithAbort(deps.resolveFreshSource(baseRepo, fallback), signal);
  if (freshStep.aborted) return { aborted: true };
  const fresh = freshStep.value;
  const staleBaseReason =
    fresh.fetched === false && fresh.reason !== 'no-remote'
      ? fresh.reason ?? 'fetch-failed'
      : undefined;
  return {
    aborted: false,
    sourceBranch: fresh.sourceBranch,
    ...(staleBaseReason ? { staleBaseReason } : {}),
    ...(fresh.staleBase ? { staleBase: fresh.staleBase } : {}),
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
  let staleBase: WorktreeBaseStaleInfo | undefined;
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
      if (explicit.staleBase) staleBase = explicit.staleBase;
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
      if (preferred.staleBase) staleBase = preferred.staleBase;
    } else {
      const fresh = await resolveDefaultHandoffSource(deps, baseRepo, options?.signal);
      if (fresh.aborted) return { ok: false, message: 'Worktree creation aborted' };
      sourceBranch = fresh.sourceBranch;
      staleBaseReason = fresh.staleBaseReason;
      staleBase = fresh.staleBase;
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
    ...(options?.sparseProfile !== undefined ? { sparseProfile: options.sparseProfile } : {}),
    ...(options?.onDemand && path.resolve(workingDir) !== path.resolve(baseRepo) ? { projectDir: workingDir } : {}),
    ...(staleBase ? { baseStale: staleBase } : {}),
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
  const effectiveStaleBase = resp.meta.baseStale ?? staleBase;
  return {
    ok: true,
    sessionId,
    meta: resp.meta,
    ...(staleBaseReason ? { staleBaseReason } : {}),
    ...(effectiveStaleBase ? { staleBase: effectiveStaleBase } : {}),
  };
}

export type PrepareTaskWorktreeResult =
  | { ok: true; meta: WorktreeMeta; created: boolean; staleBaseReason?: string; staleBase?: WorktreeBaseStaleInfo }
  | { ok: false; errorCode: 'PRECONDITION_FAILED' | 'INVALID_ARGS' | 'WORKTREE_UNAVAILABLE'; message: string };

export async function prepareTaskWorktree(
  deps: Omit<HandoffWorktreeDeps, 'createId'>,
  input: {
    sessionId: string;
    caller: { workingDir: string | null; status: string; source: string | null };
    repoDir?: string;
    baseRef?: string;
    sparseProfile?: string;
  },
): Promise<PrepareTaskWorktreeResult> {
  const { sessionId, caller, repoDir, sparseProfile } = input;
  const failure = checkWorktreeSparseProfileArg(sparseProfile, true);
  if (failure) return failure;
  if (caller.status !== 'active') {
    return { ok: false, errorCode: 'PRECONDITION_FAILED', message: 'Only an active task can create a worktree.' };
  }
  if (isReviewSessionSource(caller.source)) {
    return { ok: false, errorCode: 'PRECONDITION_FAILED', message: 'Review tasks are read-only.' };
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
  const existing = deps.getForSession(sessionId);
  if (existing) {
    if (repoDir !== undefined || sparseProfile !== undefined) {
      const target = await resolveHandoffBaseRepo(deps, sessionId, repoDir ?? existing.baseRepo, sparseProfile);
      if (target.baseRepo === null) return { ok: false, errorCode: 'WORKTREE_UNAVAILABLE', message: target.message };
      if (!sameRepoPath(target.baseRepo, existing.baseRepo) || (sparseProfile !== undefined && existing.sparseProfile !== sparseProfile)) {
        return {
          ok: false,
          errorCode: 'WORKTREE_UNAVAILABLE',
          message: sparseProfile !== undefined
            ? 'The existing worktree does not match the requested repository and sparse_profile.'
            : 'The existing worktree does not match the requested repository.',
        };
      }
    }
    if (baseRef !== undefined && !matchesExistingSourceBranch(existing.sourceBranch, baseRef)) {
      return {
        ok: false,
        errorCode: 'WORKTREE_UNAVAILABLE',
        message: 'The existing worktree does not match the requested base_ref.',
      };
    }
    return { ok: true, meta: existing, created: false };
  }
  const directory = repoDir ?? caller.workingDir;
  if (!directory) {
    return { ok: false, errorCode: 'INVALID_ARGS', message: 'This task has no working directory; pass repo_dir.' };
  }
  const prepared = await prepareHandoffWorktree(
    { ...deps, createId: () => sessionId },
    undefined,
    directory,
    baseRef || sparseProfile
      ? { ...(baseRef ? { sourceRef: baseRef } : {}), ...(sparseProfile ? { sparseProfile } : {}) }
      : undefined,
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
    ...(prepared.staleBase ? { staleBase: prepared.staleBase } : {}),
  };
}
