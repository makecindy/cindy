import { lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { and, eq, ne } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { parseOrcaRemoteWorkerWorktreeRequest, type OrcaRemoteWorkerOpenResult } from '@cindy/device-link';
import { getActiveAppSession, isAppSessionBoundaryPending, ownerScopedUserDataPath } from '../appSessionState.js';
import { getCurrentDbClientSnapshot } from '../localDb/client/current.js';
import { sessions } from '../localDb/schema.js';
import { cleanupSessionRuntimeForTerminalStatus } from '../localDb/sessionRuntimeCleanup.js';
import { notePersistedOrcaWorkerSession } from '../localDb/sessionFlagRegistry.js';
import { invalidateSessionGetFlight } from '../localDb/ipc/sessionGetSingleFlight.js';
import { forgetKnownOrcaWorkerSession } from './orcaManualInterrupt.js';
import { parseOrcaRemoteLead, serializeOrcaRemoteLead } from '../../shared/orcaRemoteWorker.js';
import { workingDirEquals } from '../../shared/workingDir.js';
import { withSendToSessionLock } from './sendToSessionLock.js';
import { cancelPrecreatedWorktree, createWorktree } from '../worktree/WorktreeManager.js';
import { formatWorktreeError } from '../worktree/errorClassifier.js';
import { getForRead } from '../worktree/worktreeStore.js';
import { gitExec, withWorktreeGitAdmission } from '../worktree/gitExec.js';
import { readOnlyGitExec } from '../worktree/readOnlyGit.js';
import { isManagedWorktreeBranchForName, validateWorktreeName } from '../worktree/nameGenerator.js';
import { physicalWorktreeKey } from '../worktree/resourceLock.js';
import { MANAGED_WORKTREE_DIR_NAME } from '../../shared/managedWorktreePaths.js';
import { readRecycleRecord } from '../worktree/recycleJournal.js';
import type { ManagedRecycleOptions } from '../worktree/recycleMaintenanceCore.js';
import type { WorktreeMeta } from '../worktree/types.js';
import { withWorktreeRestoreMutation } from '../worktree/restoreLock.js';
import { resolveWorkerWorktreeSourceSelection, WorkerWorktreeSourceMissing } from './orcaWorkerWorktreeCore.js';
import {
  isVolumeRootDirectory,
  samePersistedDirectoryAuthorization,
  samePersistedIdentity,
} from '../restartStableIdentityCore.js';
import { createOwnedWorkerLedger, createOwnedWorkerReceiver, isOwnedWorkerRecoveryKey, ownedWorkerRecoveryKey, ownedWorkerRetainedPath, type OpenOwnedWorker, type OwnedWorkerCheckoutIdentity, type TargetOwnedWorker } from './orcaRemoteWorkerWorktreeCore.js';
import type { OpenedSessionRow } from '../localDb/sessionOpening.js';

export function captureDesktopOwnedWorkerAccount(requireWriter = true) {
  const account = getActiveAppSession();
  const db = getCurrentDbClientSnapshot();
  if (!account.dataOwnerId || (!db || (requireWriter && !db.client.withMemberDatabase)) || db.userId !== account.dataOwnerId)
    throw new Error('[UNSUPPORTED_CAPABILITY] Worker worktree storage is unavailable');
  const file = ownerScopedUserDataPath('orca-owned-worker-worktrees.json');
  const check = () => {
    const current = getActiveAppSession();
    if (isAppSessionBoundaryPending() || current.generation !== account.generation ||
        current.dataOwnerId !== account.dataOwnerId || db !== getCurrentDbClientSnapshot())
      throw new Error('[PRECONDITION_FAILED] Worker worktree account changed');
  };
  check();
  return { id: account.dataOwnerId, client: db.client, file, check };
}

export function assertLegacyOwnedWorkerMutationAllowed(sessionId: string) {
  const meta = getForRead(sessionId);
  if (isOwnedWorkerRecoveryKey(meta?.recoveryKey))
    throw new Error('[UNSUPPORTED_CAPABILITY] Use the Worker worktree operation for this task');
  let stored = false;
  try {
    const account = captureDesktopOwnedWorkerAccount(false);
    stored = !!createOwnedWorkerLedger(account.file, account.check).read().target[sessionId];
  } catch {
    if (meta?.recoveryKey) throw new Error('[PRECONDITION_FAILED] Cannot verify the pending worktree for this task');
  }
  if (stored) throw new Error('[UNSUPPORTED_CAPABILITY] Use the Worker worktree operation for this task');
}

function gitEntryStamp(repo: string): string {
  const dotGit = path.join(repo, '.git');
  const entry = lstatSync(dotGit, { bigint: true });
  if (!entry.ino) throw new Error('[INVALID_PARAMS] Cannot verify the Git project');
  if (entry.isDirectory()) return `${entry.dev}:${entry.ino}:${entry.birthtimeNs}`;
  if (entry.isFile() && entry.size <= 4096n) return `${entry.dev}:${entry.ino}:${entry.birthtimeNs}:${readFileSync(dotGit, 'utf8')}`;
  throw new Error('[INVALID_PARAMS] Cannot verify the Git project');
}

function directoryStamp(directory: string): string {
  const info = statSync(directory, { bigint: true });
  if (!info.isDirectory() || !info.ino) throw new Error('[INVALID_PARAMS] Worker project must be a directory');
  return `${info.dev}:${info.ino}:${info.birthtimeNs}`;
}

function parseTwoPartStamp(value: string): { dev: string; ino: string } | null {
  const parts = value.split(':');
  if (parts.length !== 2) return null;
  if (!/^-?\d+$/.test(parts[0]!) || !/^-?[1-9]\d*$/.test(parts[1]!)) return null;
  return { dev: parts[0]!, ino: parts[1]! };
}

function samePersistedDirectoryStamp(directory: string, recorded: string | undefined): boolean {
  if (!recorded) return false;
  try {
    const info = statSync(directory, { bigint: true });
    if (!info.isDirectory() || !info.ino) return false;
    const live3 = `${info.dev}:${info.ino}:${info.birthtimeNs}`;
    const live2 = `${info.dev}:${info.ino}`;
    if (recorded === live3 || recorded === live2) return true;
    const legacy = parseTwoPartStamp(recorded);
    if (legacy) {
      const parentPath = path.dirname(directory);
      const rawParent = parentPath === directory ? null : lstatSync(parentPath, { bigint: true, throwIfNoEntry: false });
      const parentStat = rawParent?.isDirectory() && !rawParent.isSymbolicLink() ? rawParent : null;
      return samePersistedDirectoryAuthorization(
        {
          dev: info.dev,
          ino: info.ino,
          birthtimeNs: info.birthtimeNs,
          isVolumeRoot: isVolumeRootDirectory(directory, info, parentStat),
        },
        legacy,
      );
    }
    return samePersistedIdentity(live3, recorded, { expectedParts: 3, requirePositiveBirthtimeIndex: 2 });
  } catch {
    return false;
  }
}

function samePersistedGitEntryStamp(repo: string, recorded: string | undefined): boolean {
  if (!recorded) return false;
  try {
    const dotGit = path.join(repo, '.git');
    const entry = lstatSync(dotGit, { bigint: true });
    if (!entry.ino) return false;
    if (entry.isDirectory()) return samePersistedDirectoryStamp(dotGit, recorded);
    if (!entry.isFile() || entry.size > 4096n) return false;
    const content = readFileSync(dotGit, 'utf8');
    const live3 = `${entry.dev}:${entry.ino}:${entry.birthtimeNs}`;
    const liveNew = `${live3}:${content}`;
    const liveLegacy = `${entry.dev}:${entry.ino}:${content}`;
    if (recorded === liveNew || recorded === liveLegacy) return true;
    const suffix = `:${content}`;
    if (!recorded.endsWith(suffix)) return false;
    const prefix = recorded.slice(0, recorded.length - suffix.length);
    const legacy = parseTwoPartStamp(prefix);
    if (legacy) {
      return samePersistedDirectoryAuthorization(
        {
          dev: entry.dev,
          ino: entry.ino,
          birthtimeNs: entry.birthtimeNs,
          isVolumeRoot: false,
        },
        legacy,
      );
    }
    return samePersistedIdentity(live3, prefix, { expectedParts: 3, requirePositiveBirthtimeIndex: 2 });
  } catch {
    return false;
  }
}

function matchPersistedGitStamp(baseRepo: string, recordedGitStamp: string | undefined): { commonPath: string } | null {
  if (!recordedGitStamp) return null;
  try {
    const parsed: unknown = JSON.parse(recordedGitStamp);
    if (!Array.isArray(parsed) || parsed.length !== 3) return null;
    const [commonPath, commonStamp, gitMarker] = parsed;
    if (typeof commonPath !== 'string' || typeof commonStamp !== 'string' || typeof gitMarker !== 'string') return null;
    if (path.resolve(realpathSync(commonPath)) !== path.resolve(commonPath)) return null;
    if (!samePersistedDirectoryStamp(commonPath, commonStamp)) return null;
    if (!samePersistedGitEntryStamp(baseRepo, gitMarker)) return null;
    return { commonPath };
  } catch {
    return null;
  }
}

async function readWorkerProject(workingDir: string, check: () => void) {
  const repo = realpathSync(workingDir);
  const repoStamp = directoryStamp(repo);
  const marker = gitEntryStamp(repo);
  const result = await readOnlyGitExec(
    ['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir', '--git-dir'], repo,
  );
  check();
  const [root, commonDir, gitDir] = result.stdout.trimEnd().split(/\r?\n/);
  const common = realpathSync(commonDir);
  if (realpathSync(root) !== repo || realpathSync(gitDir) !== common)
    throw new Error('[INVALID_PARAMS] Select the root of the primary Git project on the execution computer');
  const commonStamp = directoryStamp(common);
  const gitStamp = JSON.stringify([common, commonStamp, marker]);
  const parent = path.join(repo, MANAGED_WORKTREE_DIR_NAME);
  let parentStamp: string | undefined;
  const recheck = () => {
    if (realpathSync(workingDir) !== repo || directoryStamp(repo) !== repoStamp ||
        realpathSync(common) !== common || directoryStamp(common) !== commonStamp || gitEntryStamp(repo) !== marker)
      throw new Error('[PRECONDITION_FAILED] Worker project changed');
    const entry = lstatSync(parent, { throwIfNoEntry: false, bigint: true });
    if (!entry && !parentStamp) return;
    if (!entry?.isDirectory() || realpathSync(parent) !== parent)
      throw new Error('[PRECONDITION_FAILED] Worker worktree root changed');
    const stamp = `${entry.dev}:${entry.ino}`;
    if (parentStamp && parentStamp !== stamp) throw new Error('[PRECONDITION_FAILED] Worker worktree root changed');
    parentStamp = stamp;
  };
  recheck();
  return { repo, repoStamp, gitStamp, recheck };
}

function matchesCheckoutIdentity(
  directory: string,
  identity: OwnedWorkerCheckoutIdentity | undefined,
  allowPersistedDeviceDrift = false,
): boolean {
  if (!identity) return false;
  try {
    if (realpathSync(directory) !== directory || path.resolve(realpathSync(identity.commonDir)) !== path.resolve(identity.commonDir)) {
      return false;
    }
    if (!allowPersistedDeviceDrift) {
      return directoryStamp(directory) === identity.directory &&
        gitEntryStamp(directory) === identity.gitEntry &&
        directoryStamp(identity.commonDir) === identity.commonDirectory;
    }
    return samePersistedDirectoryStamp(directory, identity.directory) &&
      samePersistedGitEntryStamp(directory, identity.gitEntry) &&
      samePersistedDirectoryStamp(identity.commonDir, identity.commonDirectory);
  } catch {
    return false;
  }
}

function samePersistedCheckoutIdentity(
  directory: string | undefined,
  current: OwnedWorkerCheckoutIdentity | undefined,
  expected: OwnedWorkerCheckoutIdentity | undefined,
): boolean {
  if (!directory || !current || !expected) return false;
  if (path.resolve(current.commonDir) !== path.resolve(expected.commonDir)) return false;
  if (current.directory === expected.directory && current.gitEntry === expected.gitEntry &&
      current.commonDirectory === expected.commonDirectory) {
    return true;
  }
  return samePersistedDirectoryStamp(directory, expected.directory) &&
    samePersistedGitEntryStamp(directory, expected.gitEntry) &&
    samePersistedDirectoryStamp(current.commonDir, expected.commonDirectory);
}

class CheckoutIdentityUnconfirmed extends Error {
  constructor(message = 'The original Worker checkout could not be verified') {
    super('[PRECONDITION_FAILED] ' + message);
  }
}

async function readCheckoutIdentity(meta: WorktreeMeta, expected: NonNullable<TargetOwnedWorker['project']>, check: () => void) {
  if (validateWorktreeName(meta.name)) return null;
  const checkout = path.join(expected.baseRepo, MANAGED_WORKTREE_DIR_NAME, meta.name);
  try {
    const actual = await physicalWorktreeKey(meta.path);
    check();
    if (actual !== (process.platform === 'win32' ? checkout.toLowerCase() : checkout) ||
        !lstatSync(meta.path, { throwIfNoEntry: false, bigint: true })?.isDirectory()) return null;
    const { stdout } = await readOnlyGitExec(
      ['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir'], meta.path,
    );
    check();
    const [root, common] = stdout.trimEnd().split(/\r?\n/);
    const matchedGit = matchPersistedGitStamp(expected.baseRepo, expected.gitStamp);
    const actualCommon = realpathSync(common);
    if (!matchedGit || realpathSync(root) !== checkout ||
        (!meta.multibox && path.resolve(actualCommon) !== path.resolve(matchedGit.commonPath)) ||
        !samePersistedDirectoryStamp(expected.baseRepo, expected.repoStamp)) return null;
    const identity: OwnedWorkerCheckoutIdentity = {
      directory: directoryStamp(checkout),
      gitEntry: gitEntryStamp(checkout),
      commonDir: actualCommon,
      commonDirectory: directoryStamp(actualCommon),
    };
    return { checkout, identity };
  } catch {
    check();
    return null;
  }
}

export function createOwnedWorkerReceiverHandler(ports: {
  caller(): { controllerDeviceId: string; assertAccess(): void; assertProject(directory: string): Promise<void> } | null;
  admitWrite(): () => void;
  recycle(meta: WorktreeMeta, options: ManagedRecycleOptions, check: () => void): Promise<boolean>;
  readPreference(baseRepo: string): Promise<{ sourceBranch?: string } | null | undefined>;
  start(request: OpenOwnedWorker, checkout: NonNullable<TargetOwnedWorker['checkout']>, guard: () => void,
    insert: (row: OpenedSessionRow) => void): Promise<OrcaRemoteWorkerOpenResult>;
  stop(sessionId: string, guard: () => void): Promise<void>;
  runtimeIdentity(sessionId: string): object | undefined;
  isRuntimeAlive(sessionId: string): boolean;
  publishArchive(sessionId: string, patch: { status: 'archived'; orcaRemoteLead?: null }): void;
}) {
  return async (raw: unknown) => {
    const context = ports.caller();
    if (!context) {
      throw new Error('[PERMISSION_DENIED] Same-account execution device required');
    }
    const request = parseOrcaRemoteWorkerWorktreeRequest(raw);
    const account = captureDesktopOwnedWorkerAccount(request.action !== 'status');
    const permission = context.assertAccess;
    let checkProject = () => {};
    const access = () => { permission(); account.check(); };
    let checkoutIdentity: Awaited<ReturnType<typeof readCheckoutIdentity>>;
    const write = () => {
      access();
      checkProject();
      if (checkoutIdentity && !matchesCheckoutIdentity(checkoutIdentity.checkout, checkoutIdentity.identity))
        throw new CheckoutIdentityUnconfirmed();
    };
    const incomingProject = request.action === 'open' ? await (async () => {
      await context.assertProject(request.workingDir);
      access();
      return readWorkerProject(request.workingDir, access);
    })().then(project => ({ project }), error => ({ error })) : undefined;
    const read = (id: string) => account.client.drizzle.select({
      status: sessions.status,
      workingDir: sessions.workingDir,
      worktreePath: sessions.worktreePath,
      remoteLead: sessions.orcaRemoteLead,
    }).from(sessions).where(eq(sessions.id, id)).get();
    const metaFor = (entry: TargetOwnedWorker) => {
      const meta = getForRead(entry.sessionId);
      if (meta && (meta.ownerStamp?.dataOwnerId !== account.id
        || meta.recoveryKey !== ownedWorkerRecoveryKey(entry.controllerId, entry)
        || (entry.checkout && (meta.generation !== entry.checkout.generation || meta.path !== entry.checkout.path
          || meta.branch !== entry.checkout.branch)))) {
        throw new CheckoutIdentityUnconfirmed('Worker worktree registration changed');
      }
      return meta;
    };
    const linked = (entry: TargetOwnedWorker, row: Awaited<ReturnType<typeof read>>) => {
      const lead = parseOrcaRemoteLead(row?.remoteLead);
      return !!entry.checkout && !!row && !!lead && lead.ownedWorktree === 1 &&
        lead.leadDeviceId === entry.controllerId && lead.leadSessionId === entry.leadSessionId &&
        workingDirEquals(row.workingDir, entry.checkout.path) &&
        (row.worktreePath === entry.checkout.path || (row.status !== 'active' && row.worktreePath === null));
    };
    const persist = (action: (db: ReturnType<typeof drizzle>) => void) => {
      write();
      account.client.withMemberDatabase!(native => native.transaction(() => {
        write();
        action(drizzle(native));
        write();
      }).immediate());
    };
    const removed = async (entry: TargetOwnedWorker) => {
      if (!entry.checkout) return false;
      const receipt = await readRecycleRecord(entry.checkout.path, entry.sessionId);
      access();
      return (receipt?.phase === 'removed' || receipt?.phase === 'restored') &&
        receipt.generation === entry.checkout.generation && receipt.meta.sessionId === entry.sessionId &&
        receipt.meta.ownerStamp?.dataOwnerId === account.id;
    };
    async function settleUnclaimed(entry: TargetOwnedWorker) {
      const unclaimed = async () => {
        const row = await read(entry.sessionId);
        write();
        return !row && !ports.isRuntimeAlive(entry.sessionId);
      };
      const retained = async () => {
        if (!(await unclaimed())) return 'pending' as const;
        let registration: WorktreeMeta | null;
        try {
          registration = getForRead(entry.sessionId);
        } catch {
          registration = null;
        }
        write();
        const location = entry.checkout?.path ?? (registration?.ownerStamp?.dataOwnerId === account.id
          ? registration.quarantinePath ?? registration.path : undefined);
        return { retainedWorktreePath: ownedWorkerRetainedPath(location) ?? null };
      };
      if (!(await unclaimed())) return 'pending' as const;
      if (await removed(entry)) return await unclaimed() ? 'settled' as const : 'pending' as const;
      let meta: WorktreeMeta | null;
      try {
        meta = metaFor(entry);
      } catch {
        return retained();
      }
      if (!meta) return entry.checkout ? retained() : 'settled' as const;
      const originalIdentity = entry.checkout?.diskIdentity;
      const project = entry.project;
      if (!originalIdentity || !project || !meta.generation || meta.baseRepo !== project.baseRepo || meta.quarantinePath ||
          !isManagedWorktreeBranchForName(meta.branch, meta.name)) return retained();
      const generation = meta.generation;
      const result = await cancelPrecreatedWorktree(entry.sessionId, {
        recoveryKey: ownedWorkerRecoveryKey(entry.controllerId, entry),
      }, {
        ownerId: account.id, assertWriteAllowed: write, canRemove: unclaimed,
        async recycle(current) {
          if (current.generation !== generation || current.path !== meta.path || current.branch !== meta.branch) return false;
          const materialized = await readCheckoutIdentity(current, project, write);
          if (!samePersistedCheckoutIdentity(materialized?.checkout, materialized?.identity, originalIdentity)) return false;
          const liveIdentity = materialized!.identity;
          const branch = await readOnlyGitExec(['symbolic-ref', '--quiet', 'HEAD'], current.path).catch(() => null);
          write();
          if (branch?.stdout.trim() !== `refs/heads/${current.branch}`) return false;
          let removalAdmitted = false;
          const check = () => {
            write();
            const registration = metaFor(entry);
            const directory = lstatSync(current.path, { bigint: true, throwIfNoEntry: false });
            if ((registration && (registration.generation !== generation || registration.path !== current.path ||
                registration.branch !== current.branch)) ||
              (directory ? !registration || !matchesCheckoutIdentity(current.path, liveIdentity) : !removalAdmitted))
              throw new CheckoutIdentityUnconfirmed();
          };
          check();
          return withWorktreeGitAdmission(check, () => ports.recycle(current, {
            async canRemove() {
              const available = await unclaimed();
              check();
              if (available) removalAdmitted = true;
              return available;
            },
            isSessionRuntimeAlive: ports.isRuntimeAlive,
          }, check));
        },
      }).catch(error => {
        if (error instanceof CheckoutIdentityUnconfirmed) return { status: 'preserved' as const };
        throw error;
      });
      if (!(await unclaimed())) return 'pending' as const;
      if (result.status === 'discarded' || result.status === 'absent') return 'settled' as const;
      if (result.status === 'preserved' && 'reason' in result && result.reason === 'in-progress') return 'pending' as const;
      return retained();
    }
    const receiver = createOwnedWorkerReceiver({
      ledger: createOwnedWorkerLedger(account.file, account.check),
      assertAccess: access,
      admitWrite: () => {
        write();
        return ports.admitWrite();
      },
      withSessionLock: withSendToSessionLock,
      async prepare(request, existing, check) {
        if (!incomingProject || 'error' in incomingProject) throw incomingProject?.error ?? new Error('Worker project unavailable');
        const initial = incomingProject.project;
        initial.recheck();
        const project = await readWorkerProject(request.workingDir, check);
        initial.recheck();
        const { repo, repoStamp, gitStamp, recheck } = project;
        if (initial.repo !== repo || initial.repoStamp !== repoStamp || initial.gitStamp !== gitStamp ||
            (existing && (existing.baseRepo !== repo || !samePersistedDirectoryStamp(repo, existing.repoStamp) ||
              !matchPersistedGitStamp(repo, existing.gitStamp))))
          throw new Error('[PRECONDITION_FAILED] Worker project changed');
        checkProject = recheck;
        write();
        let commit: string;
        try {
          commit = await withWorktreeGitAdmission(write, async () => {
            const selection = existing?.commit ?? (await resolveWorkerWorktreeSourceSelection(
              repo, request.sourceRef, undefined, null, baseRepo => { write(); return ports.readPreference(baseRepo); },
            )).sourceBranch;
            return (await gitExec(['rev-parse', '--verify', '--end-of-options', `${selection}^{commit}`], repo)).stdout.trim();
          });
        } catch (error) {
          if (!(error instanceof WorkerWorktreeSourceMissing)) throw error;
          write();
          return { failure: '指定的源分支或提交不存在。请核对源分支，或选择其他分支重试。' };
        }
        write();
        if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(commit) || (existing && existing.commit !== commit))
          throw new Error('[PRECONDITION_FAILED] Worker source commit changed');
        await context.assertProject(repo);
        write();
        return { baseRepo: repo, commit, repoStamp, gitStamp };
      },
      async inspect(entry) {
        const row = await read(entry.sessionId);
        access();
        if (entry.phase === 'archiving' && (!row || row.remoteLead === null || row.status !== 'active') && await removed(entry)) return 'terminal';
        const meta = metaFor(entry);
        if (row) {
          if (!linked(entry, row)) return 'changed';
          if (row.status !== 'active') return 'terminal';
          const runtime = ports.runtimeIdentity(entry.sessionId);
          if (!runtime || !entry.checkout?.diskIdentity || !meta || !entry.project ||
              meta.backgroundCheckoutPending || meta.pendingCommit || meta.pendingSessionTransfer)
            return 'unavailable';
          const materialized = await readCheckoutIdentity(meta, entry.project, access);
          access();
          if (incomingProject) {
            if ('error' in incomingProject) return 'unavailable';
            const { project } = incomingProject;
            if (project.repo !== entry.project.baseRepo ||
                !samePersistedDirectoryStamp(project.repo, entry.project.repoStamp) ||
                !matchPersistedGitStamp(project.repo, entry.project.gitStamp)) return 'unavailable';
            try { project.recheck(); } catch { return 'unavailable'; }
          }
          return samePersistedCheckoutIdentity(materialized?.checkout, materialized?.identity, entry.checkout.diskIdentity) &&
            ports.runtimeIdentity(entry.sessionId) === runtime ? 'bound' : 'unavailable';
        }
        if (ports.isRuntimeAlive(entry.sessionId)) return 'changed';
        return meta ? 'checkout' : 'none';
      },
      async create(entry, project) {
        const existing = metaFor(entry);
        if (existing && (existing.sourceBranch !== project.commit || existing.baseRepo !== project.baseRepo ||
            !matchesCheckoutIdentity(existing.path, entry.checkout?.diskIdentity, true)))
          throw new CheckoutIdentityUnconfirmed();
        let rollbackConfirmed = false;
        const result = await createWorktree({
          sessionId: entry.sessionId, name: '', baseRepo: project.baseRepo, sourceBranch: project.commit,
          recoveryKey: ownedWorkerRecoveryKey(entry.controllerId, entry),
        }, { awaitFullCheckout: true, refreshDefaultSource: false, assertWriteAllowed: write, deferDbSync: true,
          onRollbackConfirmed: () => { rollbackConfirmed = true; } });
        write();
        if (!result.ok) {
          const failure = formatWorktreeError(result.error);
          if (rollbackConfirmed) {
            const row = await read(entry.sessionId);
            write();
            if (!row && !getForRead(entry.sessionId)) return { failure };
          }
          throw new Error(`[PRECONDITION_FAILED] Worker checkout failed: ${failure}`);
        }
        const meta = result.meta;
        if (!meta.generation || meta.backgroundCheckoutPending || meta.pendingCommit || meta.pendingSessionTransfer) {
          throw new Error('[PRECONDITION_FAILED] Worker checkout did not reach READY');
        }
        checkoutIdentity = await readCheckoutIdentity(meta, project, write);
        if (!checkoutIdentity) throw new Error('[PRECONDITION_FAILED] Worker checkout did not reach READY');
        write();
        return { branch: meta.branch, generation: meta.generation, path: meta.path, diskIdentity: checkoutIdentity.identity };
      },
      async start(entry, request) {
        const worker = await ports.start(request, entry.checkout!, write, row => persist(db => {
          if (row.agentDeviceId) throw new Error('[UNSUPPORTED_CAPABILITY] Worker must run on the execution computer');
          db.insert(sessions).values({ ...row, worktreePath: entry.checkout!.path }).run();
        }));
        write();
        if (!ports.runtimeIdentity(entry.sessionId)) throw new Error('[PRECONDITION_FAILED] Worker runtime did not start');
        return worker;
      },
      async settle(entry) {
        const row = await read(entry.sessionId);
        access();
        if (!row) return settleUnclaimed(entry);
        const checkout = entry.checkout;
        const completed = (row.remoteLead === null || row.status !== 'active') && await removed(entry);
        if (completed && row.remoteLead === null) return 'settled';
        let meta: WorktreeMeta | null;
        try { meta = completed ? null : metaFor(entry); }
        catch (error) {
          if (error instanceof CheckoutIdentityUnconfirmed) return 'identity-unconfirmed';
          throw error;
        }
        if (!linked(entry, row)) return 'pending';
        if (!checkout || (!completed && (!meta || !checkout.diskIdentity || !entry.project))) return 'identity-unconfirmed';

        let pinnedIdentity: OwnedWorkerCheckoutIdentity | undefined;
        const checkRemoval = (allowMissing: boolean) => {
          access();
          const current = metaFor(entry);
          const original = lstatSync(checkout.path, { bigint: true, throwIfNoEntry: false });
          if (original) {
            const matched = pinnedIdentity
              ? matchesCheckoutIdentity(checkout.path, pinnedIdentity)
              : matchesCheckoutIdentity(checkout.path, checkout.diskIdentity, true);
            if (!current || !matched) throw new CheckoutIdentityUnconfirmed();
          } else if (!allowMissing) {
            throw new CheckoutIdentityUnconfirmed();
          }
        };
        let removalAdmitted = false;
        const writable = () => checkRemoval(removalAdmitted);
        try {
          return await withWorktreeRestoreMutation(entry.sessionId, async () => {
            const alreadyRemoved = row.status !== 'active' && await removed(entry);
            if (!alreadyRemoved) {
              if (!meta || !entry.project) return 'identity-unconfirmed';
              const materialized = await readCheckoutIdentity(meta, entry.project, access);
              if (!samePersistedCheckoutIdentity(materialized?.checkout, materialized?.identity, checkout.diskIdentity)) return 'identity-unconfirmed';
              pinnedIdentity = materialized!.identity;
              if (row.status === 'active') {
                await ports.stop(entry.sessionId, access);
                checkRemoval(false);
                if (ports.isRuntimeAlive(entry.sessionId)) return 'pending';
                persist(db => {
                  checkRemoval(false);
                  const updated = db.update(sessions).set({
                    status: 'archived', updatedAt: Date.now(), archivedAt: Date.now(),
                    orcaRemoteLead: serializeOrcaRemoteLead({ ...parseOrcaRemoteLead(row.remoteLead)!, releasedAt: Date.now(), runtimeClosed: true }),
                  }).where(and(eq(sessions.id, entry.sessionId), eq(sessions.orcaRemoteLead, row.remoteLead!),
                    eq(sessions.status, 'active'), eq(sessions.worktreePath, checkout.path))).run();
                  if (!updated.changes) throw new Error('[PRECONDITION_FAILED] Worker session changed during archive');
                });
                cleanupSessionRuntimeForTerminalStatus(entry.sessionId, 'archived');
                invalidateSessionGetFlight(entry.sessionId);
                ports.publishArchive(entry.sessionId, { status: 'archived' });
              }
              const canRemove = async () => {
                const latest = await read(entry.sessionId);
                checkRemoval(false);
                const available = latest?.status === 'archived' && linked(entry, latest) && !ports.isRuntimeAlive(entry.sessionId)
                  && parseOrcaRemoteLead(latest.remoteLead)?.runtimeClosed === true;
                if (available) removalAdmitted = true;
                return available;
              };
              checkRemoval(false);
              const reclaimed = await withWorktreeGitAdmission(writable, () =>
                ports.recycle(meta, { canRemove, isSessionRuntimeAlive: ports.isRuntimeAlive }, writable));
              if (!reclaimed && !(await removed(entry))) {
                checkRemoval(false);
                return 'pending';
              }
            }
            const archived = await read(entry.sessionId);
            access();
            if (!archived || archived.status !== 'archived' || !linked(entry, archived)) return 'pending';
            let remainingWorker = false;
            persist(db => {
              const [remaining] = db.update(sessions).set({ orcaRemoteLead: null }).where(and(
                eq(sessions.id, entry.sessionId), eq(sessions.status, 'archived'), eq(sessions.orcaRemoteLead, archived.remoteLead!),
              )).returning({ orcaRole: sessions.orcaRole }).all();
              if (!remaining) throw new Error('[PRECONDITION_FAILED] Archived Worker session changed');
              remainingWorker = remaining.orcaRole === 'worker';
            });
            notePersistedOrcaWorkerSession(entry.sessionId, remainingWorker, account.client);
            if (!remainingWorker) forgetKnownOrcaWorkerSession(entry.sessionId);
            invalidateSessionGetFlight(entry.sessionId);
            ports.publishArchive(entry.sessionId, { status: 'archived', orcaRemoteLead: null });
            return 'settled';
          });
        } catch (error) {
          if (error instanceof CheckoutIdentityUnconfirmed) return 'identity-unconfirmed';
          throw error;
        }
      },
    });
    return receiver(context.controllerDeviceId, request);
  };
}
