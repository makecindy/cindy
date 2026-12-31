import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { getDeviceLinkInvokeContext } from '../../../../desktop/src/main/device-link/invoke-context.js';
import { gitChildEnv, runGit } from '../../../../desktop/src/main/git-review/gitRunner.js';
import {
  assertNoSelectedRepoPath,
  captureValidatedReviewRepoIdentity,
  parseOptionalRepoPath,
  revalidateSelectedReviewRepo,
  runReadOnlyGitProbe,
  type ValidatedReviewRepoIdentity,
} from '../../../../desktop/src/main/git-review/multiRepoCore.js';
import { parseSessionId } from '../../../../desktop/src/main/git-review/readCore.js';
import type { ReviewScope } from '../../../../desktop/src/main/git-review/types.js';
import {
  getCurrentDbClientSnapshot,
  type CurrentDbClientSnapshot,
} from '../../../../desktop/src/main/localDb/client/current.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { assembleGitReviewWrites, type GitReviewWriter } from '../../assembly/git-review-commands-stage5.js';
import { createGitReviewReadOperation, type GitReviewReadDeps } from '../../ipc-bindings/git-review.js';
import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';
import { holdError, type createHostWriteAdmission } from '../profile-hold.js';
import { captureSessionControlLease, type SessionControlAdmission } from '../session-control-admission.js';

export const GIT_REVIEW_SOURCE_WRITES = [
  'git-review:discard-all', 'git-review:discard-all:v3',
  'git-review:discard-file', 'git-review:discard-file:v3',
  'git-review:discard-hunk', 'git-review:discard-hunk:v2',
  'git-review:push', 'git-review:push:v2',
] as const;

export type GitReviewSourceWrite = (typeof GIT_REVIEW_SOURCE_WRITES)[number];

const MULTI_REPO_SOURCE_WRITES: Readonly<Record<string, string>> = {
  'git-review:discard-all:v3': 'git-review:discard-all',
  'git-review:discard-file:v3': 'git-review:discard-file',
  'git-review:discard-hunk:v2': 'git-review:discard-hunk',
  'git-review:push:v2': 'git-review:push',
};

export interface GitReviewWriteSources {
  readonly sessionControl: SessionControlAdmission | undefined;
  readonly heldReason: ReturnType<typeof createHostWriteAdmission>['reason'];
  readonly holdGeneration: () => number;
  readonly readOwner: () => HostIpcOwnerStamp | null;
  readonly isTurnRunning: (sessionId: string) => boolean;
  readonly getWorktree: GitReviewReadDeps['getWorktree'];
  readonly isOwnerCurrent?: GitReviewReadDeps['isOwnerCurrent'];
  readonly isOwnerBoundaryPending?: GitReviewReadDeps['isOwnerBoundaryPending'];
}

type Destination = NonNullable<GitReviewWriter['destination']>;

interface SessionBinding {
  readonly workingDir: string | null;
  readonly worktreePath: string | null;
  readonly remoteHostId: string | null;
}

interface PreparedWrite {
  readonly owner: string;
  readonly generation: number;
  readonly ownerStamp: HostIpcOwnerStamp;
  readonly db: CurrentDbClientSnapshot;
  readonly binding: SessionBinding;
  readonly managedWorktreePath: string | null;
  readonly repoPath: string | null;
  readonly repoIdentity: ValidatedReviewRepoIdentity | null;
  readonly scope: ReviewScope;
  readonly gitDir: string;
  readonly commonDir: string;
  readonly destination?: Destination;
  readonly lease: GitReviewWriter['lease'];
}

const OBSERVING_COMMANDS = new Set([
  'status', 'diff', 'diff-tree', 'rev-parse', 'ls-files', 'ls-tree', 'show', 'cat-file', 'log', 'for-each-ref',
  'merge-base', 'rev-list', 'ls-remote', 'check-attr', 'check-ref-format',
]);

function writerChanged(): never {
  return throwIpcError('PRECONDITION_FAILED', 'Session writer admission changed');
}

function readSessionBinding(db: CurrentDbClientSnapshot | null, sessionId: string): SessionBinding | null {
  if (!db?.client.withMemberDatabase) return null;
  const row = db.client.withMemberDatabase(handle => handle.prepare(
    'SELECT working_dir AS workingDir, worktree_path AS worktreePath, remote_host_id AS remoteHostId FROM sessions WHERE id = ? LIMIT 1',
  ).get(sessionId) as SessionBinding | undefined);
  return row ?? null;
}

function gitOutput(cwd: string, args: readonly string[]): Promise<string | null> {
  return new Promise(resolve => {
    execFile('git', ['--no-optional-locks', ...args], {
      cwd, env: gitChildEnv(), encoding: 'utf8', timeout: 5000, maxBuffer: 65536,
    }, (error, stdout) => resolve(error ? null : stdout.trimEnd()));
  });
}

async function configured(repo: string, key: string): Promise<string | null> {
  return (await gitOutput(repo, ['config', '--get', key])) || null;
}

async function resolveDestination(scope: ReviewScope, repo: string): Promise<Destination> {
  const branch = scope.branch;
  if (!branch || scope.isDetached) throwIpcError('PRECONDITION_FAILED', 'Push requires a local branch');
  const remotes = ((await gitOutput(repo, ['remote'])) ?? '').split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const upstream = scope.aheadBehind?.upstream ?? null;
  let remote: string;
  let remoteBranch: string;
  if (upstream) {
    const [configuredRemote, merge] = [await configured(repo, `branch.${branch}.remote`), await configured(repo, `branch.${branch}.merge`)];
    const prefixed = [...remotes].sort((a, b) => b.length - a.length)
      .find(name => name !== '.' && upstream.startsWith(name + '/') && upstream.length > name.length + 1);
    const slash = upstream.indexOf('/');
    if (configuredRemote && merge) [remote, remoteBranch] = [configuredRemote, merge.replace(/^refs\/heads\//, '')];
    else if (prefixed) [remote, remoteBranch] = [prefixed, upstream.slice(prefixed.length + 1)];
    else if (slash > 0 && slash < upstream.length - 1) [remote, remoteBranch] = [upstream.slice(0, slash), upstream.slice(slash + 1)];
    else return throwIpcError('PRECONDITION_FAILED', 'Unsupported upstream ref');
  } else {
    remote = (await configured(repo, `branch.${branch}.pushRemote`)) ?? (await configured(repo, 'remote.pushDefault')) ?? 'origin';
    remoteBranch = branch;
  }
  if (remote === '.' || !remotes.includes(remote)) throwIpcError('PUSH_NO_REMOTE', 'The push remote is not configured');
  const [fetchUrl, pushUrl] = [
    await gitOutput(repo, ['remote', 'get-url', '--all', remote]),
    await gitOutput(repo, ['remote', 'get-url', '--push', '--all', remote]),
  ];
  if (!fetchUrl || !pushUrl) throwIpcError('PUSH_NO_REMOTE', 'The push remote has no URL');
  return { remote, ref: 'refs/heads/' + remoteBranch, fetchUrl, pushUrl };
}

export function bindGitReviewWriteSource(sources: () => GitReviewWriteSources) {
  const prepared = new Map<string, PreparedWrite>();
  const tails = new Map<string, Promise<unknown>>();
  const writes = assembleGitReviewWrites((sessionId): GitReviewWriter | null => {
    const entry = prepared.get(sessionId);
    const owner = sources().readOwner();
    if (!entry || owner?.dataOwnerId !== entry.owner || owner.ownerGeneration !== entry.generation) return null;
    if (getCurrentDbClientSnapshot() !== entry.db) return null;
    const live = readSessionBinding(entry.db, sessionId);
    if (!live || live.remoteHostId !== null || !isDeepStrictEqual(live, entry.binding)) return null;
    return { ...entry, running: sources().isTurnRunning(sessionId) };
  }, async sessionId => {
    const entry = prepared.get(sessionId);
    if (!entry || getCurrentDbClientSnapshot() !== entry.db) writerChanged();
    const live = readSessionBinding(entry.db, sessionId);
    if (!live || live.remoteHostId !== null || !isDeepStrictEqual(live, entry.binding)) writerChanged();
    const managed = (await sources().getWorktree().getForSession(sessionId, entry.ownerStamp, entry.db))?.path ?? null;
    if (managed !== entry.managedWorktreePath) writerChanged();
    if (entry.repoPath) {
      if (!entry.repoIdentity) writerChanged();
      await revalidateSelectedReviewRepo(sessionId, entry.repoPath, entry.repoIdentity, {
        getSessionRow: async () => ({ id: sessionId, ...live }),
        getManagedWorktreePath: () => managed,
        resolveSessionDir: () => throwIpcError('INTERNAL', 'Unexpected session dir lookup'),
        git: runReadOnlyGitProbe,
        isDeviceLink: () => Boolean(getDeviceLinkInvokeContext()),
      });
    }
  });
  const review = createGitReviewReadOperation({
    getWorktree: () => sources().getWorktree(),
    ...(sources().isOwnerCurrent ? { isOwnerCurrent: stamp => sources().isOwnerCurrent!(stamp) } : {}),
    ...(sources().isOwnerBoundaryPending ? { isOwnerBoundaryPending: () => sources().isOwnerBoundaryPending!() } : {}),
  }, 'local-only');

  function admit(ctx: HostIpcHandlerContext) {
    const checkControl = captureSessionControlLease(sources().sessionControl);
    const hold = sources().holdGeneration();
    const owner = sources().readOwner();
    if (!owner?.dataOwnerId || owner.dataOwnerId !== ctx.owner.dataOwnerId || owner.ownerGeneration !== ctx.owner.ownerGeneration)
      throwIpcError('OWNER_CHANGED', 'Git request belongs to an inactive account');
    let landed = false;
    const assertHold = () => {
      const held = sources().heldReason();
      if (held) throw holdError(held);
      if (sources().holdGeneration() !== hold) throwIpcError('PRECONDITION_FAILED', 'Host profile ownership changed');
    };
    const assertRecipient = () => {
      ctx.signal.throwIfAborted();
      ctx.assertCallerAuthorized?.();
      const now = sources().readOwner();
      if (now?.dataOwnerId !== owner.dataOwnerId || now.ownerGeneration !== owner.ownerGeneration)
        throwIpcError('OWNER_CHANGED', 'Git request belongs to an inactive account');
      checkControl();
    };
    const lease: GitReviewWriter['lease'] = {
      assertCurrent(command) {
        assertRecipient();
        const mutating = command !== undefined && !OBSERVING_COMMANDS.has(command);
        if (mutating || !landed) assertHold();
        if (mutating) landed = true;
      },
    };
    assertRecipient();
    assertHold();
    return { owner, lease, assertHold, assertRecipient };
  }

  async function resolve(sessionId: string, push: boolean, repoPath: string | null, ctx: HostIpcHandlerContext) {
    const db = getCurrentDbClientSnapshot();
    const bindingBefore = readSessionBinding(db, sessionId);
    if (!db || !bindingBefore || bindingBefore.remoteHostId !== null) {
      if (bindingBefore?.remoteHostId) throwIpcError('PRECONDITION_FAILED', 'SSH workspace review is view-only');
      writerChanged();
    }
    const target = await review(ctx, 'git', () => ({ sessionId, ...(repoPath ? { repoPath } : {}) }), async (input, deps) => {
      const scope = await deps.resolveScope(input.sessionId);
      if (scope.disabledReason || !scope.repoRoot) throwIpcError('PRECONDITION_FAILED', scope.disabledMessage ?? 'git review is unavailable');
      const repo = fs.realpathSync.native(scope.repoRoot);
      const [gitDir, commonDir] = (await runGit(['rev-parse', '--absolute-git-dir', '--git-common-dir'], { cwd: repo }))
        .stdout.split(/\r?\n/);
      if (!gitDir || !commonDir) throwIpcError('PRECONDITION_FAILED', 'Git review writer or repository changed');
      const repoIdentity = repoPath ? await captureValidatedReviewRepoIdentity(repo, runGit) : null;
      return {
        scope, repo, repoIdentity, gitDir: fs.realpathSync.native(gitDir), commonDir: fs.realpathSync.native(path.resolve(repo, commonDir)),
      };
    }, 'SSH workspace review is view-only').then(async resolved => ({
      ...resolved, destination: push ? await resolveDestination(resolved.scope, resolved.repo) : undefined,
    }));
    const managedWorktreePath = (await sources().getWorktree().getForSession(sessionId, ctx.owner, db))?.path ?? null;
    const bindingAfter = readSessionBinding(db, sessionId);
    if (getCurrentDbClientSnapshot() !== db || !bindingAfter || bindingAfter.remoteHostId !== null ||
      !isDeepStrictEqual(bindingBefore, bindingAfter) ||
      (managedWorktreePath ?? bindingAfter.worktreePath ?? null) !== (target.scope.worktreePath ?? null))
      writerChanged();
    return { ...target, db, binding: bindingAfter, managedWorktreePath };
  }

  async function run(baseChannel: string, sessionId: string, repoPath: string | null, payload: unknown, ctx: HostIpcHandlerContext,
    admission: ReturnType<typeof admit>) {
    admission.assertRecipient();
    admission.assertHold();
    const target = await resolve(sessionId, baseChannel === 'git-review:push', repoPath, ctx);
    admission.assertRecipient();
    admission.assertHold();
    if (prepared.has(sessionId)) writerChanged();
    const assertBinding = () => {
      if (getCurrentDbClientSnapshot() !== target.db) writerChanged();
      const live = readSessionBinding(target.db, sessionId);
      if (!live || live.remoteHostId !== null || !isDeepStrictEqual(live, target.binding)) writerChanged();
    };
    const lease: GitReviewWriter['lease'] = {
      assertCurrent(command) {
        assertBinding();
        admission.lease.assertCurrent(command);
      },
    };
    prepared.set(sessionId, {
      owner: admission.owner.dataOwnerId!, generation: admission.owner.ownerGeneration, ownerStamp: ctx.owner,
      db: target.db, binding: target.binding, managedWorktreePath: target.managedWorktreePath,
      repoPath,
      repoIdentity: target.repoIdentity,
      scope: target.scope, gitDir: target.gitDir, commonDir: target.commonDir, lease,
      ...(target.destination ? { destination: target.destination } : {}),
    });
    try {
      const result = await writes.write(baseChannel, payload);
      admission.assertRecipient();
      return result;
    } finally {
      prepared.delete(sessionId);
    }
  }

  async function serialized(channel: GitReviewSourceWrite, payload: unknown, ctx: HostIpcHandlerContext) {
    const baseChannel = MULTI_REPO_SOURCE_WRITES[channel] ?? channel;
    const allowRepoPath = Object.hasOwn(MULTI_REPO_SOURCE_WRITES, channel);
    if (!allowRepoPath) {
      assertNoSelectedRepoPath(payload, 'INVALID_PARAMS', 'repoPath requires versioned channel');
    }
    const repoPath =
      allowRepoPath && payload && typeof payload === 'object' && !Array.isArray(payload)
        ? parseOptionalRepoPath(payload as Record<string, unknown>)
        : null;
    const sessionId = parseSessionId(payload);
    const admission = admit(ctx);
    ctx.registerReplyCheck?.(() => {
      try { admission.assertRecipient(); return true; } catch { return false; }
    });
    const operation = (tails.get(sessionId) ?? Promise.resolve()).catch(() => undefined)
      .then(() => run(baseChannel, sessionId, repoPath, payload, ctx, admission));
    const tail = operation.catch(() => undefined);
    tails.set(sessionId, tail);
    void tail.then(() => { if (tails.get(sessionId) === tail) tails.delete(sessionId); });
    return operation;
  }

  return {
    handlers: Object.fromEntries(GIT_REVIEW_SOURCE_WRITES.map(channel =>
      [channel, (args: readonly unknown[], ctx: HostIpcHandlerContext) => serialized(channel, args[0], ctx)])) as
      Record<GitReviewSourceWrite, (args: readonly unknown[], ctx: HostIpcHandlerContext) => Promise<unknown>>,
    drain: () => writes.drain(),
  };
}
