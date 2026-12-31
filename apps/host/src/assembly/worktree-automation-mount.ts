import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { getDeviceLinkInvokeContext } from '../../../desktop/src/main/device-link/invoke-context.js';
import { runGit } from '../../../desktop/src/main/git-review/gitRunner.js';
import {
  assertNoSelectedRepoPath,
  captureValidatedReviewRepoIdentity,
  parseOptionalRepoPath,
  revalidateSelectedReviewRepo,
  runReadOnlyGitProbe,
  type ValidatedReviewRepoIdentity,
} from '../../../desktop/src/main/git-review/multiRepoCore.js';
import { parseSessionId } from '../../../desktop/src/main/git-review/readCore.js';
import type { ReviewScope } from '../../../desktop/src/main/git-review/types.js';
import {
  getCurrentDbClientSnapshot,
  type CurrentDbClientSnapshot,
} from '../../../desktop/src/main/localDb/client/current.js';
import { createRemotePrecreatedLedger } from '../../../desktop/src/main/remotePrecreatedWorktreeLedgerCore.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { ProfileJsonStore } from '../../../desktop/src/main/worktree/profileJsonStoreCore.js';
import {
  coercePendingRemotePrecreatedWorktree,
  coercePendingRemotePrecreatedWorktreeTarget,
} from '../../../desktop/src/shared/remotePrecreatedWorktreeLedger.js';
import { admittedOperation, type AdmissionLease, type DomainAdmission } from '../agent/maintenance/admissionCore.js';
import { holdError, type createHostWriteAdmission } from '../agent/profile-hold.js';
import { captureSessionControlLease, type SessionControlAdmission } from '../agent/session-control-admission.js';
import { createGitReviewReadOperation, GIT_REVIEW_RESULT_FIELDS, type GitReviewReadDeps } from '../ipc-bindings/git-review.js';
import type { HostIpcHandlerContext as HostBindingContext } from '../ipc-bindings/index.js';
import type { HostFamilyAssembly } from './context.js';
import { assembleGitReviewWrites, type GitReviewWriter } from './git-review-commands-stage5.js';

export interface WorktreeAutomationMountSources {
  readonly sessionControl: SessionControlAdmission | undefined;
  readonly heldReason: ReturnType<typeof createHostWriteAdmission>['reason'];
  readonly holdGeneration: () => number;
  readonly readOwner: () => HostIpcOwnerStamp | null;
  readonly ownerRoot: () => string;
  readonly isTurnRunning: (sessionId: string) => boolean;
  readonly getWorktree: GitReviewReadDeps['getWorktree'];
}

declare module './family-ports.js' {
  interface HostFamilySources { readonly worktreeAutomationMount: WorktreeAutomationMountSources; }
}

const GIT_WRITES = [
  'git-review:commit', 'git-review:stage-all', 'git-review:stage-file', 'git-review:stage-hunk',
  'git-review:unstage-all', 'git-review:unstage-file', 'git-review:unstage-hunk',
] as const;
const GIT_WRITES_V2 = [
  'git-review:commit:v2', 'git-review:stage-all:v2', 'git-review:stage-file:v2', 'git-review:stage-hunk:v2',
  'git-review:unstage-all:v2', 'git-review:unstage-file:v2', 'git-review:unstage-hunk:v2',
] as const;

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
  readonly lease: GitReviewWriter['lease'];
}

const OBSERVING_COMMANDS = new Set([
  'status', 'diff', 'diff-tree', 'rev-parse', 'ls-files', 'ls-tree', 'show', 'cat-file', 'log', 'for-each-ref',
  'merge-base', 'rev-list', 'ls-remote', 'check-attr', 'check-ref-format',
]);

function writerChanged(): never {
  return throwIpcError('PRECONDITION_FAILED', 'Git review writer or repository changed');
}

function readSessionBinding(db: CurrentDbClientSnapshot | null, sessionId: string): SessionBinding | null {
  if (!db?.client.withMemberDatabase) return null;
  const row = db.client.withMemberDatabase(handle => handle.prepare(
    'SELECT working_dir AS workingDir, worktree_path AS worktreePath, remote_host_id AS remoteHostId FROM sessions WHERE id = ? LIMIT 1',
  ).get(sessionId) as SessionBinding | undefined);
  return row ?? null;
}

function writerLeases(sources: () => WorktreeAutomationMountSources) {
  let issued: { control: object; hold: number; lease: AdmissionLease } | null = null;
  return (): AdmissionLease | null => {
    const control = sources().sessionControl?.current() ?? null;
    if (!control) return issued = null;
    const hold = sources().holdGeneration();
    if (issued?.control === control && issued.hold === hold) return issued.lease;
    const lease = {
      assertCurrent() {
        const held = sources().heldReason();
        if (held) throw holdError(held);
        control.assertCurrent();
      },
    };
    issued = { control, hold, lease };
    return lease;
  };
}

function precreatedLedger(sources: () => WorktreeAutomationMountSources, admission: DomainAdmission) {
  const ledger = createRemotePrecreatedLedger(() => sources().readOwner()?.dataOwnerId || null, () => {
    const file = path.join(sources().ownerRoot(), 'remote-precreated-worktree-ledger', 'remote-precreated-worktree-ledger.json');
    const store = new ProfileJsonStore(file, false, { repairReads: false });
    return { get: (key, fallback) => store.getValue(key, fallback), set: (key, value) => store.setValue(key, value) };
  });
  return {
    'remote-precreated-worktree-ledger:list': admittedOperation(admission, 'remote-precreated-worktree-ledger:list',
      async () => ledger.listRemotePrecreatedWorktreeLedger({ persist: false })),
    'remote-precreated-worktree-ledger:register': admittedOperation(admission, 'remote-precreated-worktree-ledger:register',
      async (_, value: unknown) => {
        if (!coercePendingRemotePrecreatedWorktree(value)) throwIpcError('INVALID_PARAMS', 'invalid remote pre-created worktree record');
        return { persisted: ledger.registerRemotePrecreatedWorktreeLedgerRecord(value) };
      }),
    'remote-precreated-worktree-ledger:forget': admittedOperation(admission, 'remote-precreated-worktree-ledger:forget',
      async (_, value: unknown) => {
        if (!coercePendingRemotePrecreatedWorktreeTarget(value)) throwIpcError('INVALID_PARAMS', 'invalid remote pre-created worktree target');
        return { persisted: ledger.forgetRemotePrecreatedWorktreeLedgerRecord(value) };
      }),
  };
}

export function bindWorktreeAutomationMount(sources: () => WorktreeAutomationMountSources) {
  const currentLease = writerLeases(sources);
  const admission: DomainAdmission = {
    async withLease(_channel, run) {
      const lease = currentLease();
      if (!lease) throwIpcError('PRECONDITION_FAILED', 'Session writer admission is required');
      return run(lease);
    },
  };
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
  const review = createGitReviewReadOperation({ getWorktree: () => sources().getWorktree() }, 'local-only');

  function admit(ctx: HostBindingContext) {
    const checkControl = captureSessionControlLease(sources().sessionControl);
    const hold = sources().holdGeneration();
    const owner = sources().readOwner();
    if (!owner?.dataOwnerId || owner.dataOwnerId !== ctx.owner.dataOwnerId || owner.ownerGeneration !== ctx.owner.ownerGeneration) {
      throwIpcError('OWNER_CHANGED', 'Git request belongs to an inactive account');
    }
    let landed = false;
    const assertHold = () => {
      const held = sources().heldReason();
      if (held) throw holdError(held);
      if (sources().holdGeneration() !== hold) throwIpcError('PRECONDITION_FAILED', 'Host profile ownership changed');
    };
    const assertOwnerAndCaller = () => {
      ctx.signal.throwIfAborted();
      ctx.assertCallerAuthorized?.();
      const now = sources().readOwner();
      if (now?.dataOwnerId !== owner.dataOwnerId || now.ownerGeneration !== owner.ownerGeneration) {
        throwIpcError('OWNER_CHANGED', 'Git request belongs to an inactive account');
      }
    };
    const assertRecipient = () => {
      assertOwnerAndCaller();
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
    return { owner, lease, assertHold, assertOwnerAndCaller, assertRecipient };
  }

  async function resolve(sessionId: string, repoPath: string | null, ctx: HostBindingContext) {
    const db = getCurrentDbClientSnapshot();
    const bindingBefore = readSessionBinding(db, sessionId);
    if (!db || !bindingBefore || bindingBefore.remoteHostId !== null) {
      if (bindingBefore?.remoteHostId) throwIpcError('PRECONDITION_FAILED', 'SSH workspace review is view-only');
      writerChanged();
    }
    const target = await review(ctx, 'git', () => ({ sessionId, ...(repoPath ? { repoPath } : {}) }), async (input, deps) => {
      const scope = await deps.resolveScope(input.sessionId);
      if (scope.disabledReason || !scope.repoRoot) {
        throwIpcError('PRECONDITION_FAILED', scope.disabledMessage ?? 'git review is unavailable');
      }
      const repo = fs.realpathSync.native(scope.repoRoot);
      const [gitDir, commonDir] = (await runGit(['rev-parse', '--absolute-git-dir', '--git-common-dir'], { cwd: repo }))
        .stdout.split(/\r?\n/);
      if (!gitDir || !commonDir) writerChanged();
      const repoIdentity = repoPath ? await captureValidatedReviewRepoIdentity(repo, runGit) : null;
      return {
        scope, repoIdentity, gitDir: fs.realpathSync.native(gitDir), commonDir: fs.realpathSync.native(path.resolve(repo, commonDir)),
      };
    }, 'SSH workspace review is view-only');
    const managedWorktreePath = (await sources().getWorktree().getForSession(sessionId, ctx.owner, db))?.path ?? null;
    const bindingAfter = readSessionBinding(db, sessionId);
    if (
      getCurrentDbClientSnapshot() !== db ||
      !bindingAfter ||
      bindingAfter.remoteHostId !== null ||
      !isDeepStrictEqual(bindingBefore, bindingAfter) ||
      (managedWorktreePath ?? bindingAfter.worktreePath ?? null) !== (target.scope.worktreePath ?? null)
    ) {
      writerChanged();
    }
    return { ...target, db, binding: bindingAfter, managedWorktreePath };
  }

  async function run(
    channel: string,
    sessionId: string,
    repoPath: string | null,
    payload: unknown,
    ctx: HostBindingContext,
    writeAdmission: ReturnType<typeof admit>,
  ) {
    writeAdmission.assertRecipient();
    writeAdmission.assertHold();
    const target = await resolve(sessionId, repoPath, ctx);
    writeAdmission.assertRecipient();
    writeAdmission.assertHold();
    if (prepared.has(sessionId)) writerChanged();
    const assertBinding = () => {
      if (getCurrentDbClientSnapshot() !== target.db) writerChanged();
      const live = readSessionBinding(target.db, sessionId);
      if (!live || live.remoteHostId !== null || !isDeepStrictEqual(live, target.binding)) writerChanged();
    };
    const lease: GitReviewWriter['lease'] = {
      assertCurrent(command) {
        assertBinding();
        writeAdmission.lease.assertCurrent(command);
      },
    };
    prepared.set(sessionId, {
      owner: writeAdmission.owner.dataOwnerId!,
      generation: writeAdmission.owner.ownerGeneration,
      ownerStamp: ctx.owner,
      db: target.db,
      binding: target.binding,
      managedWorktreePath: target.managedWorktreePath,
      repoPath,
      repoIdentity: target.repoIdentity,
      scope: target.scope,
      gitDir: target.gitDir,
      commonDir: target.commonDir,
      lease,
    });
    try {
      const result = await writes.write(channel, payload);
      writeAdmission.assertRecipient();
      return result;
    } finally {
      prepared.delete(sessionId);
    }
  }

  async function write(channel: string, allowRepoPath: boolean, payload: unknown, ctx: HostBindingContext) {
    if (!allowRepoPath) {
      assertNoSelectedRepoPath(payload, 'INVALID_PARAMS', 'repoPath requires v2 channel');
    }
    const repoPath =
      allowRepoPath && payload && typeof payload === 'object' && !Array.isArray(payload)
        ? parseOptionalRepoPath(payload as Record<string, unknown>)
        : null;
    const sessionId = parseSessionId(payload);
    const writeAdmission = admit(ctx);
    ctx.registerReplyCheck?.(() => {
      try { writeAdmission.assertOwnerAndCaller(); return true; } catch { return false; }
    });
    const operation = (tails.get(sessionId) ?? Promise.resolve()).catch(() => undefined)
      .then(() => run(channel, sessionId, repoPath, payload, ctx, writeAdmission));
    const tail = operation.catch(() => undefined);
    tails.set(sessionId, tail);
    void tail.then(() => { if (tails.get(sessionId) === tail) tails.delete(sessionId); });
    return operation;
  }
  return {
    ...Object.fromEntries(GIT_WRITES.map(channel =>
      [channel, (args: readonly unknown[], ctx: HostBindingContext) => write(channel, false, args[0], ctx)])),
    ...Object.fromEntries(GIT_WRITES_V2.map(channel =>
      [channel, (args: readonly unknown[], ctx: HostBindingContext) => write(channel.slice(0, -3), true, args[0], ctx)])),
    ...Object.fromEntries(Object.entries(precreatedLedger(sources, admission)).map(([channel, operation]) =>
      [channel, (args: readonly unknown[]) => operation(args[0])])),
  };
}

const at = (prefix: string, fields: Record<string, Record<string, 'optional' | 'required'>>) =>
  Object.fromEntries(Object.entries(fields).map(([key, value]) => [key.replace(/^result/, prefix), value]));
const reviewData = GIT_REVIEW_RESULT_FIELDS['git-review:get'];
const stageResult = {
  result: { data: 'required', operation: 'required' },
  ...at('result.data', reviewData),
  'result.operation': { action: 'required', succeeded: 'required', failed: 'required', partial: 'required' },
  'result.operation.failed[]': { path: 'required', error: 'required', stderr: 'optional' },
} as const;
const persisted = { result: { persisted: 'required' } } as const;
const LEDGER_RECORD = {
  deviceId: 'required', sessionId: 'required', createdAt: 'required', phase: 'required', dataOwnerId: 'optional',
  deviceName: 'optional', lastFailureKind: 'optional', lastFailureReason: 'optional', lastFailureAt: 'optional',
  path: 'optional', recoveryKey: 'optional',
} as const;

const commitResult = {
  result: { data: 'required', commitOid: 'required', stdout: 'required', stderr: 'required' },
  ...at('result.data', reviewData),
} as const;

export const worktreeAutomationMountFamily = {
  ports: { worktreeAutomationMount: 'lazy' },
  family: 'worktree-automation-mount',
  resultFields: {
    'git-review:commit': commitResult,
    'git-review:commit:v2': commitResult,
    ...Object.fromEntries(GIT_WRITES.filter(channel => channel !== 'git-review:commit').map(channel => [channel, stageResult])),
    ...Object.fromEntries(GIT_WRITES_V2.filter(channel => channel !== 'git-review:commit:v2').map(channel => [channel, stageResult])),
    'remote-precreated-worktree-ledger:forget': persisted,
    'remote-precreated-worktree-ledger:list': {
      result: { records: 'required', storageReadable: 'required' },
      'result.records[]': LEDGER_RECORD,
    },
    'remote-precreated-worktree-ledger:register': persisted,
  },
  bind: ctx => bindWorktreeAutomationMount(() => ctx.worktreeAutomationMount),
} satisfies HostFamilyAssembly;
