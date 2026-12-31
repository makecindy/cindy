import { execFileSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  canGuestReadReviewFileDiff,
  captureReviewController,
  filterGuestReviewDiffs,
  filterGuestReviewFileDiff,
  filterGuestReviewStatus,
  guestReviewReply,
  guestReviewResult,
  openGuestReviewVisibility,
  throwGuestReviewError,
  type DeviceReviewAuthority,
  type GuestReviewVisibility,
} from '../agent/deviceGitReviewCore.js';
import type { GitReviewSshPool } from '../agent/git-review-ssh.js';
import { getDeviceLinkInvokeContext } from '../../../desktop/src/main/device-link/invoke-context.js';
import { remoteVisibleSessionSql } from '../../../desktop/src/main/localDb/ipc/botRemoteVisibility.js';
import {
  createReviewWriteCommands,
  parseCommitPayload,
  parsePushPayload,
  parseTargets,
  handleGitReviewRemoteOp,
  isGitReviewReadOp,
  type GitReviewRemoteOpArgs,
} from '../../../desktop/src/main/git-review/reviewWriteCommandsCore.js';
import { parseSessionId, parseHunkPayload } from '../../../desktop/src/main/git-review/readCore.js';
import { assertNoSelectedRepoPath } from '../../../desktop/src/main/git-review/multiRepoCore.js';
import {
  GitRunError,
  gitChildEnv,
  runLocalGit,
  runLocalGitBuffer,
  withGitExecutionBackend,
} from '../../../desktop/src/main/git-review/gitRunner.js';
import { hardenedRemoteGitArgs } from '../../../desktop/src/main/git-review/sshReviewBackendCore.js';
import {
  hasRebaseReflogAction,
  interruptedRebaseState,
  matchesRebaseReflogAction,
  signedRebasePick,
  REBASE_REFLOG_ARGS,
} from '../../../desktop/src/main/git-review/pushOps.js';
import { readStatus } from '../../../desktop/src/main/git-review/statusReader.js';
import { readDiffs } from '../../../desktop/src/main/git-review/diffReader.js';
import type { ReviewData, ReviewFileDiffData, ReviewScope, ReviewStageAction } from '../../../desktop/src/main/git-review/types.js';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import {
  getTurnChangeSets,
  listAccountTurnChangeSets,
  TURN_CHANGE_SET_DETAIL_ID_LIMIT,
} from '../../../desktop/src/main/turn-change-set/store.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { createGitReadAdmission } from '../agent/git-read-admission.js';
import { gitReviewIpcBindings, LocalGitReviewRequiredError, type GitReviewReadDeps } from '../ipc-bindings/git-review.js';
import type { HostIpcHandlerContext } from '../ipc-bindings/index.js';

interface PushDestination {
  remote: string;
  ref: string;
  fetchUrl: string;
  pushUrl: string;
}

export interface GitReviewWriter {
  owner: string;
  generation: number;
  scope: ReviewScope;
  gitDir: string;
  commonDir: string;
  running: boolean;
  destination?: PushDestination;
  lease: { assertCurrent(command?: string): void };
}

function changed(): never {
  return throwIpcError('PRECONDITION_FAILED', 'Git review writer or repository changed');
}

function directoryId(dir: string): string {
  const physical = fs.realpathSync.native(dir);
  const stat = fs.statSync(physical, { bigint: true });
  if (!stat.isDirectory() || !stat.ino) changed();
  return JSON.stringify([physical, String(stat.dev), String(stat.ino)]);
}

function metadata(dir: string, name: string): string {
  const file = path.join(dir, name);
  const expected = fs.lstatSync(file, { bigint: true });
  if (!expected.isFile()) changed();
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
  try {
    const stat = fs.fstatSync(fd, { bigint: true });
    if (!stat.isFile() || stat.dev !== expected.dev || stat.ino !== expected.ino || stat.size > 8192n) changed();
    const bytes = Buffer.alloc(8193);
    const count = fs.readSync(fd, bytes, 0, bytes.length, 0);
    if (BigInt(count) !== stat.size) changed();
    return bytes.toString('utf8', 0, count).trimEnd();
  } finally {
    fs.closeSync(fd);
  }
}

function repositoryIdentity(repo: string, gitDir: string, commonDir: string) {
  const dotGit = path.join(repo, '.git');
  const stat = fs.lstatSync(dotGit, { bigint: true });
  const git = stat.isDirectory()
    ? dotGit
    : path.resolve(repo, /^gitdir: (.+)$/.exec(metadata(repo, '.git'))?.[1] ?? changed());
  if (fs.realpathSync.native(git) !== gitDir) changed();
  let common = git;
  try {
    common = path.resolve(git, metadata(git, 'commondir'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  if (fs.realpathSync.native(common) !== commonDir) changed();
  return JSON.stringify([directoryId(repo), directoryId(git), directoryId(common)]);
}

function gitValue(root: string, ...args: string[]): string {
  return execFileSync('git', ['--no-optional-locks', ...args], {
    cwd: root,
    env: gitChildEnv(),
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 5000,
    maxBuffer: 65536,
  }).trimEnd();
}

export function assembleGitReviewWrites(
  current: (sessionId: string) => GitReviewWriter | null,
  revalidateScope?: (sessionId: string) => Promise<void>,
) {
  let closing = false;
  const active = new Set<Promise<void>>();
  function capture(sessionId: string) {
    if (closing) changed();
    const writer = current(sessionId);
    const scope = writer?.scope;
    if (
      !writer ||
      !scope?.repoRoot ||
      scope.sessionId !== sessionId ||
      scope.source === 'remote' ||
      scope.disabledReason
    )
      changed();
    const { owner, generation, lease, gitDir, commonDir } = writer;
    const destination = writer.destination && { ...writer.destination };
    const db = getCurrentDbClientSnapshot();
    if (!db || db.userId !== owner) changed();
    lease.assertCurrent();
    const repoRoot = fs.realpathSync.native(scope.repoRoot);
    const branch = scope.branch;
    const identity = repositoryIdentity(repoRoot, gitDir, commonDir);
    const originalHead = metadata(gitDir, 'HEAD');
    if (branch && originalHead !== 'ref: refs/heads/' + branch) changed();
    type RebaseProof = { signedPick: string } | { stoppedFile: string; stopped: string } | { reflogAction: string };
    let rebase: { original: string; onto: string; state: string; dev: bigint; ino: bigint; proof: RebaseProof } | undefined;
    function ownsInterruptedRebase() {
      if (!rebase || !branch || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(metadata(gitDir, 'HEAD'))) return false;
      const { state, proof } = rebase;
      const stat = fs.lstatSync(state, { bigint: true, throwIfNoEntry: false });
      return stat?.isDirectory() && stat.dev === rebase.dev && stat.ino === rebase.ino
        && metadata(state, 'head-name') === 'refs/heads/' + branch
        && metadata(state, 'orig-head') === rebase.original && metadata(state, 'onto') === rebase.onto
        && gitValue(repoRoot, 'rev-parse', 'refs/heads/' + branch) === rebase.original
        && ('reflogAction' in proof
          ? matchesRebaseReflogAction(gitValue(repoRoot, ...REBASE_REFLOG_ARGS), proof.reflogAction)
          : 'signedPick' in proof
          ? signedRebasePick(state, 'merge') === proof.signedPick
            && gitValue(repoRoot, 'rev-parse', '--verify', 'REBASE_HEAD') === proof.signedPick
          : metadata(state, proof.stoppedFile) === proof.stopped);
    }
    const check = (cwd: string | undefined, args: readonly string[]) => {
      const next = current(sessionId);
      const abortRebase = args.length === 2 && args[0] === 'rebase' && args[1] === '--abort';
      if (
        closing ||
        !next ||
        next.owner !== owner ||
        next.generation !== generation ||
        next.lease !== lease ||
        getCurrentDbClientSnapshot() !== db ||
        next.scope.sessionId !== sessionId ||
        next.scope.source === 'remote' ||
        next.scope.disabledReason ||
        !next.scope.repoRoot ||
        next.gitDir !== gitDir ||
        next.commonDir !== commonDir ||
        (next.scope.branch !== branch && !(abortRebase && next.scope.branch === null)) ||
        fs.realpathSync.native(next.scope.repoRoot) !== repoRoot ||
        !cwd ||
        fs.realpathSync.native(cwd) !== repoRoot ||
        repositoryIdentity(repoRoot, gitDir, commonDir) !== identity ||
        (!abortRebase && metadata(gitDir, 'HEAD') !== originalHead)
      )
        changed();
      if (next.running) throwIpcError('SESSION_RUNNING', 'The session is running');
      if (args[0] === 'push' || args[0] === 'fetch') {
        const push = args[0] === 'push';
        const refspec = push
          ? 'refs/heads/' + branch + ':' + destination?.ref
          : '+' +
            destination?.ref +
            ':refs/remotes/' +
            destination?.remote +
            '/' +
            destination?.ref.slice('refs/heads/'.length);
        if (
          !destination ||
          !next.destination ||
          next.destination.ref !== destination.ref ||
          next.destination.remote !== destination.remote ||
          next.destination.pushUrl !== destination.pushUrl ||
          next.destination.fetchUrl !== destination.fetchUrl ||
          args.at(-2) !== destination.remote ||
          args.at(-1) !== refspec ||
          gitValue(repoRoot, 'remote', 'get-url', ...(push ? ['--push'] : []), '--all', destination.remote) !==
            (push ? destination.pushUrl : destination.fetchUrl)
        )
          changed();
      }
      lease.assertCurrent(args[0]);
      if (abortRebase && !ownsInterruptedRebase()) changed();
    };
    check(repoRoot, []);
    function execute<T>(task: () => Promise<T>) {
      return withGitExecutionBackend(
        {
          runBuffer: (args, opts) => runLocalGitBuffer(hardenedRemoteGitArgs(args), { ...opts, readOnly: true }),
          async run(args, opts) {
            if (args[0] === 'rebase' && args[1] === '--no-autostash' && args.length === 3) {
              check(opts?.cwd, args);
              if (['rebase-merge', 'rebase-apply'].some(dir => fs.lstatSync(path.join(gitDir, dir), { bigint: true, throwIfNoEntry: false }))) changed();
              const original = gitValue(repoRoot, 'rev-parse', 'HEAD');
              const onto = gitValue(repoRoot, 'rev-parse', '--verify', args[2]!);
              try {
                return await runLocalGit(args, opts);
              } catch (error) {
                const conflict = interruptedRebaseState(error, gitDir);
                if (conflict) {
                  const reflogAction = opts?.extraEnv?.GIT_REFLOG_ACTION;
                  let proof: RebaseProof;
                  if (reflogAction && await hasRebaseReflogAction(repoRoot, reflogAction)) {
                    proof = { reflogAction };
                  } else if (conflict.backend === 'merge' && !fs.existsSync(path.join(conflict.dir, 'stopped-sha'))) {
                    const signedPick = signedRebasePick(conflict.dir, conflict.backend);
                    if (!signedPick || signedPick !== gitValue(repoRoot, 'rev-parse', '--verify', 'REBASE_HEAD')) changed();
                    proof = { signedPick };
                  } else {
                    const stoppedFile = conflict.backend === 'merge' ? 'stopped-sha' : 'original-commit';
                    const stopped = metadata(conflict.dir, stoppedFile);
                    if (stopped !== gitValue(repoRoot, 'rev-parse', '--verify', 'REBASE_HEAD')) changed();
                    proof = { stoppedFile, stopped };
                  }
                  rebase = { original, onto, state: conflict.dir, dev: conflict.stat.dev, ino: conflict.stat.ino, proof };
                }
                throw error;
              }
            }
            if (args[0] !== 'push') {
              const readOnly = [
                'status',
                'diff',
                'rev-parse',
                'ls-files',
                'ls-tree',
                'show',
                'config',
                'remote',
              ].includes(args[0] ?? '');
              return runLocalGit(hardenedRemoteGitArgs(args), { ...opts, readOnly });
            }
            if (!destination || !opts?.cwd) changed();
            const expected = gitValue(repoRoot, 'rev-parse', '--verify', 'HEAD');
            try {
              return await runLocalGit(args, opts);
            } catch (error) {
              if (
                !(error instanceof GitRunError) ||
                (error.exitCode !== null && !error.signal &&
                  !/unexpected disconnect|remote end hung up|connection (?:reset|closed)|broken pipe/i.test(
                    error.stderr,
                  ))
              )
                throw error;
              const result = await runLocalGit(['ls-remote', '--refs', '--', destination.pushUrl, destination.ref], {
                ...opts,
                timeoutMs: 10000,
              });
              if (result.stdout.trimEnd() !== expected + '\t' + destination.ref) throw error;
              return { stdout: result.stdout, stderr: '', exitCode: 0 };
            }
          },
        },
        task,
      );
    }
    const done = Promise.withResolvers<void>();
    active.add(done.promise);
    const children = new Set<Promise<void>>();
    return {
      repoRoot,
      check,
      execute,
      track(child: ChildProcess) {
        const ended = Promise.withResolvers<void>();
        children.add(ended.promise);
        const end = () => {
          children.delete(ended.promise);
          ended.resolve();
        };
        child.once('exit', end);
        child.once('close', end);
      },
      async release() {
        await Promise.all([...children]);
        active.delete(done.promise);
        done.resolve();
      },
    };
  }
  const commands = createReviewWriteCommands(
    {
      async resolveScope(id) {
        await revalidateScope?.(id);
        return current(id)?.scope ?? changed();
      },
      readStatus,
      readDiffs,
    },
    capture,
  );
  async function write(channel: string, payload: unknown) {
    assertNoSelectedRepoPath(payload, 'UNSUPPORTED_CAPABILITY', 'Repository selection is not supported in Host mode');
    if (channel === 'git-review:push') {
      const { sessionId, confirmForce, syncBeforePush } = parsePushPayload(payload);
      return commands.runReviewPush(sessionId, confirmForce, undefined, { syncBeforePush });
    }
    if (channel === 'git-review:commit') {
      const { sessionId, message, includeUnstaged } = parseCommitPayload(payload);
      return commands.runReviewCommit(sessionId, message, includeUnstaged);
    }
    const match = /^git-review:(stage|unstage|discard)-(file|all|hunk)$/.exec(channel);
    if (!match) throwIpcError('UNSUPPORTED_CAPABILITY', 'Unknown Git review command');
    const action = match[1] as ReviewStageAction;
    if (match[2] === 'hunk') {
      const { sessionId, diff, hunkIndex, options } = parseHunkPayload(payload);
      return commands.runReviewHunkStageOperation(sessionId, action, diff, hunkIndex, options);
    }
    const { sessionId, targets, expectedRepoRoot, ignoreWhitespace } = parseTargets(payload);
    return commands.runReviewFileStageOperation(
      sessionId,
      action,
      match[2] === 'file' ? targets.slice(0, 1) : targets,
      undefined,
      action === 'discard' ? { expectedRepoRoot, ignoreWhitespace } : undefined,
    );
  }
  return {
    write,
    async drain() {
      closing = true;
      await Promise.all([...active]);
    },
  };
}

type DeviceReviewContext = HostIpcHandlerContext & {
  readonly controllerDeviceId: string;
  registerReplyCheck: NonNullable<HostIpcHandlerContext['registerReplyCheck']>;
};

const visibleSession = `SELECT remote_host_id AS ssh FROM sessions
  WHERE id = ? AND hidden_at IS NULL AND ${remoteVisibleSessionSql('sessions')}`;

function refuseDeviceSshReview(): never {
  throw Object.assign(new Error('[SSH_UNAVAILABLE] SSH workspace review is unavailable on the controlled device'),
    { code: 'SSH_UNAVAILABLE' });
}

export function assembleDeviceGitReviewReads(
  deps: GitReviewReadDeps & { profileDir?: string },
  authority: DeviceReviewAuthority,
  ssh?: { id: string; pool: GitReviewSshPool },
) {
  const visibilityByCtx = new WeakMap<HostIpcHandlerContext, Map<string, Promise<GuestReviewVisibility>>>();
  const visibilityFor = (scope: ReviewScope, ctx: HostIpcHandlerContext) => {
    const key = `${scope.source ?? ''}\0${scope.repoRoot ?? ''}\0${scope.workingDir ?? scope.workdir ?? ''}`;
    let byScope = visibilityByCtx.get(ctx);
    if (!byScope) {
      byScope = new Map();
      visibilityByCtx.set(ctx, byScope);
    }
    let pending = byScope.get(key);
    if (!pending) {
      pending = openGuestReviewVisibility(scope, {
        profileDir: deps.profileDir,
        ownerId: ctx.owner?.dataOwnerId,
      });
      byScope.set(key, pending);
    }
    return pending;
  };
  const isGuestInvocation = () => !!getDeviceLinkInvokeContext()?.sharedTask;
  const scopedDeps: GitReviewReadDeps = {
    ...deps,
    async filterStatus(status, ctx) {
      const next = deps.filterStatus ? await deps.filterStatus(status, ctx) : status;
      if (!isGuestInvocation()) return next;
      return filterGuestReviewStatus(next, await visibilityFor(next.scope, ctx));
    },
    async filterDiffs(_scope, status, diffs, ctx) {
      const next = deps.filterDiffs ? await deps.filterDiffs(status.scope, status, diffs, ctx) : diffs;
      if (!isGuestInvocation()) return next;
      return filterGuestReviewDiffs(status, next, await visibilityFor(status.scope, ctx));
    },
    async canReadFileDiff(scope, request, ctx) {
      if (deps.canReadFileDiff && !(await deps.canReadFileDiff(scope, request, ctx))) return false;
      if (!isGuestInvocation()) return true;
      return canGuestReadReviewFileDiff(request, await visibilityFor(scope, ctx));
    },
    async filterFileDiff(result, request, ctx) {
      const next = deps.filterFileDiff ? await deps.filterFileDiff(result, request, ctx) : result;
      if (!isGuestInvocation() || !next.diff) return next;
      return filterGuestReviewFileDiff(next, request, await visibilityFor(next.scope, ctx));
    },
  };
  const bindings = ssh
    ? gitReviewIpcBindings({ ...scopedDeps, getSshPool: () => ssh.pool }, 'local-and-ssh')
    : gitReviewIpcBindings(scopedDeps, 'local-only');
  const admit = createGitReadAdmission(deps);
  return async (args: GitReviewRemoteOpArgs, ctx: DeviceReviewContext) => {
    const requestCtx: DeviceReviewContext = { ...ctx };
    const origin = getDeviceLinkInvokeContext();
    const captured = captureReviewController(authority, ctx.controllerDeviceId, args, origin?.sharedTask ?? null);
    captured.assertInvocation();
    const checkDevice = captured.assertCurrent;
    const reply = admit(ctx, async admission => {
      const assertAuthorized = () => {
        admission.assertCurrent();
        checkDevice();
      };
      if (!isGitReviewReadOp(args?.op)) return { ok: false as const, message: 'Unsupported Git review operation' };
      assertNoSelectedRepoPath(args.payload, 'PRECONDITION_FAILED', 'Repository selection is unavailable for remote or shared task review');
      const sessionId = parseSessionId(args.payload);
      const readDb = () => {
        assertAuthorized();
        return admission.client.client;
      };
      const session = () => {
        const client = readDb();
        let row: { ssh: string | null } | undefined;
        try {
          row = client.withMemberDatabase?.(db =>
            db.prepare<[string], { ssh: string | null }>(visibleSession).get(sessionId));
        } catch {
          throwIpcError('PRECONDITION_FAILED', 'Unable to verify Git review session');
        }
        if (!row) throwIpcError('NOT_FOUND', 'Session does not exist');
        return row;
      };
      const checkDelivery = () => {
        if (session().ssh !== (ssh?.id ?? null)) refuseDeviceSshReview();
      };
      checkDelivery();
      ctx.registerReplyCheck(() => {
        try { checkDelivery(); return true; } catch { return false; }
      });
      const result = await handleGitReviewRemoteOp(args, async (op, payload) => {
        if (op === 'turn-list') {
          return listAccountTurnChangeSets(sessionId, admission.client.userId, readDb, assertAuthorized);
        }
        if (op === 'turn-get') {
          const ids = (payload as { ids?: unknown }).ids;
          if (
            !Array.isArray(ids) ||
            ids.length > TURN_CHANGE_SET_DETAIL_ID_LIMIT ||
            ids.some((id) => typeof id !== 'string' || !id || id.length > 256)
          )
            throwIpcError('INVALID_PARAMS', 'Invalid turn change-set ids');
          return getTurnChangeSets(sessionId, ids, readDb, admission.client.userId);
        }
        const reviewed = await bindings['git-review:' + op]!([payload], requestCtx);
        return origin?.sharedTask ? guestReviewResult(reviewed as ReviewData | ReviewFileDiffData) : reviewed;
      }).catch(error => {
        if (error instanceof LocalGitReviewRequiredError) {
          session();
          refuseDeviceSshReview();
        }
        throw error;
      });
      checkDelivery();
      return result;
    });
    return origin?.sharedTask ? reply.then(guestReviewReply, error => throwGuestReviewError(error, ctx.signal)) : reply;
  };
}
