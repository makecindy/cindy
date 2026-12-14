import { lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { and, eq, ne } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { parseOrcaRemoteWorkerWorktreeRequest, type OrcaRemoteWorkerOpenResult } from '@cindy/device-link';
import { getActiveAppSession, isAppSessionBoundaryPending, ownerScopedUserDataPath } from '../appSessionState.js';
import { getCurrentDbClientSnapshot } from '../localDb/client/current.js';
import { sessions } from '../localDb/schema.js';
import { cleanupSessionRuntimeForTerminalStatus } from '../localDb/sessionRuntimeCleanup.js';
import { invalidateSessionGetFlight } from '../localDb/ipc/sessionGetSingleFlight.js';
import { parseOrcaRemoteLead, serializeOrcaRemoteLead } from '../../shared/orcaRemoteWorker.js';
import { withSendToSessionLock } from './sendToSessionLock.js';
import { createWorktree, discardPrecreatedWorktreeByRecoveryKey } from '../worktree/WorktreeManager.js';
import { getForRead } from '../worktree/worktreeStore.js';
import { gitExec, withWorktreeGitAdmission } from '../worktree/gitExec.js';
import { readOnlyGitExec } from '../worktree/readOnlyGit.js';
import { validateWorktreeName } from '../worktree/nameGenerator.js';
import { physicalWorktreeKey } from '../worktree/resourceLock.js';
import { MANAGED_WORKTREE_DIR_NAME } from '../../shared/managedWorktreePaths.js';
import { readRecycleRecord } from '../worktree/recycleJournal.js';
import type { ManagedRecycleOptions } from '../worktree/recycleMaintenanceCore.js';
import type { WorktreeMeta } from '../worktree/types.js';
import { withWorktreeRestoreMutation } from '../worktree/restoreLock.js';
import { resolveWorkerWorktreeSourceSelection } from './orcaWorkerWorktreeCore.js';
import { createOwnedWorkerLedger, createOwnedWorkerReceiver, isOwnedWorkerRecoveryKey, ownedWorkerRecoveryKey, type OpenOwnedWorker, type TargetOwnedWorker } from './orcaRemoteWorkerWorktreeCore.js';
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
  if (entry.isDirectory()) return `${entry.dev}:${entry.ino}`;
  if (entry.isFile() && entry.size <= 4096n) return `${entry.dev}:${entry.ino}:${readFileSync(dotGit, 'utf8')}`;
  throw new Error('[INVALID_PARAMS] Cannot verify the Git project');
}

function directoryStamp(directory: string): string {
  const info = statSync(directory, { bigint: true });
  if (!info.isDirectory()) throw new Error('[INVALID_PARAMS] Worker project must be a directory');
  return `${info.dev}:${info.ino}`;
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
    const [commonPath, commonStamp, gitMarker] = JSON.parse(expected.gitStamp);
    const actualCommon = realpathSync(common);
    if (realpathSync(root) !== checkout || (!meta.multibox && actualCommon !== commonPath) ||
        realpathSync(commonPath) !== commonPath || directoryStamp(commonPath) !== commonStamp ||
        directoryStamp(expected.baseRepo) !== expected.repoStamp || gitEntryStamp(expected.baseRepo) !== gitMarker) return null;
    const readIdentity = () => JSON.stringify([
      directoryStamp(checkout), gitEntryStamp(checkout), realpathSync(common), directoryStamp(common),
    ]);
    const key = readIdentity();
    return { key, recheck: () => {
      if (realpathSync(meta.path) !== checkout || readIdentity() !== key)
        throw new Error('[PRECONDITION_FAILED] Worker checkout changed');
    } };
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
  publishArchive(sessionId: string): void;
}) {
  const runtimeCheckouts = new WeakMap<object, { generation: string; key: string }>();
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
    const write = () => { access(); checkProject(); checkoutIdentity?.recheck(); };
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
        throw new Error('[PRECONDITION_FAILED] Worker worktree registration changed');
      }
      return meta;
    };
    const linked = (entry: TargetOwnedWorker, row: Awaited<ReturnType<typeof read>>) => {
      const lead = parseOrcaRemoteLead(row?.remoteLead);
      return !!entry.checkout && !!lead && lead.ownedWorktree === 1 &&
        lead.leadDeviceId === entry.controllerId && lead.leadSessionId === entry.leadSessionId &&
        row?.workingDir === entry.checkout.path &&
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
            (existing && (existing.baseRepo !== repo || existing.repoStamp !== repoStamp || existing.gitStamp !== gitStamp)))
          throw new Error('[PRECONDITION_FAILED] Worker project changed');
        checkProject = recheck;
        write();
        const commit = await withWorktreeGitAdmission(write, async () => {
          const selection = existing?.commit ?? (await resolveWorkerWorktreeSourceSelection(
            repo, request.sourceRef, undefined, null, baseRepo => { write(); return ports.readPreference(baseRepo); },
          )).sourceBranch;
          return (await gitExec(['rev-parse', '--verify', '--end-of-options', `${selection}^{commit}`], repo)).stdout.trim();
        });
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
        const meta = metaFor(entry);
        if (row) {
          if (entry.phase === 'archiving' && row.remoteLead === null && await removed(entry)) return 'terminal';
          if (!linked(entry, row)) return 'changed';
          if (row.status !== 'active') return 'terminal';
          const runtime = ports.runtimeIdentity(entry.sessionId);
          const known = runtime && runtimeCheckouts.get(runtime);
          if (!known || !entry.checkout || known.generation !== entry.checkout.generation ||
              !meta || !entry.project || meta.backgroundCheckoutPending || meta.pendingCommit || meta.pendingSessionTransfer)
            return 'unavailable';
          const materialized = await readCheckoutIdentity(meta, entry.project, access);
          access();
          if (incomingProject) {
            if ('error' in incomingProject) return 'unavailable';
            const { project } = incomingProject;
            if (project.repo !== entry.project.baseRepo || project.repoStamp !== entry.project.repoStamp ||
                project.gitStamp !== entry.project.gitStamp) return 'unavailable';
            try { project.recheck(); } catch { return 'unavailable'; }
          }
          return materialized?.key === known.key && ports.runtimeIdentity(entry.sessionId) === runtime ? 'bound' : 'unavailable';
        }
        if (ports.isRuntimeAlive(entry.sessionId)) return 'changed';
        return meta ? 'checkout' : 'none';
      },
      async create(entry, project) {
        const existing = metaFor(entry);
        if (existing && (existing.sourceBranch !== project.commit || existing.baseRepo !== project.baseRepo))
          throw new Error('[PRECONDITION_FAILED] Worker checkout baseline changed');
        const result = await createWorktree({
          sessionId: entry.sessionId, name: '', baseRepo: project.baseRepo, sourceBranch: project.commit,
          recoveryKey: ownedWorkerRecoveryKey(entry.controllerId, entry),
        }, { awaitFullCheckout: true, refreshDefaultSource: false, assertWriteAllowed: write, deferDbSync: true });
        write();
        if (!result.ok) throw new Error(`[PRECONDITION_FAILED] Worker checkout failed: ${result.error.message}`);
        const meta = result.meta;
        if (!meta.generation || meta.backgroundCheckoutPending || meta.pendingCommit || meta.pendingSessionTransfer) {
          throw new Error('[PRECONDITION_FAILED] Worker checkout did not reach READY');
        }
        checkoutIdentity = await readCheckoutIdentity(meta, project, write);
        if (!checkoutIdentity) throw new Error('[PRECONDITION_FAILED] Worker checkout did not reach READY');
        write();
        return { branch: meta.branch, generation: meta.generation, path: meta.path };
      },
      async start(entry, request) {
        const worker = await ports.start(request, entry.checkout!, write, row => persist(db => {
          if (row.agentDeviceId) throw new Error('[UNSUPPORTED_CAPABILITY] Worker must run on the execution computer');
          db.insert(sessions).values({ ...row, worktreePath: entry.checkout!.path }).run();
        }));
        write();
        const runtime = ports.runtimeIdentity(entry.sessionId);
        if (!runtime || !checkoutIdentity) throw new Error('[PRECONDITION_FAILED] Worker runtime did not start');
        runtimeCheckouts.set(runtime, { generation: entry.checkout!.generation, key: checkoutIdentity.key });
        return worker;
      },
      async settle(entry, action) {
        const row = await read(entry.sessionId);
        access();
        const meta = metaFor(entry);
        if (!row) {
          if (!meta) return !entry.checkout;
          if (action === 'archive' && entry.ready) return false;
          const result = await discardPrecreatedWorktreeByRecoveryKey(entry.sessionId,
            ownedWorkerRecoveryKey(entry.controllerId, entry), {
              ownerId: account.id, assertWriteAllowed: access,
              canRemove: async () => !(await read(entry.sessionId)) && !ports.isRuntimeAlive(entry.sessionId),
            });
          access();
          return result.status === 'absent' || result.status === 'discarded';
        }
        if (row.remoteLead === null) return removed(entry);
        if (!linked(entry, row) || !entry.checkout) return false;
        const lead = parseOrcaRemoteLead(row.remoteLead)!;
        if (row.status === 'active') {
          await ports.stop(entry.sessionId, access);
          access();
          if (ports.isRuntimeAlive(entry.sessionId)) return false;
          persist(db => {
            const updated = db.update(sessions).set({
              status: 'archived', updatedAt: Date.now(), archivedAt: Date.now(),
              orcaRemoteLead: serializeOrcaRemoteLead({ ...lead, releasedAt: Date.now(), runtimeClosed: true }),
            }).where(and(eq(sessions.id, entry.sessionId), eq(sessions.orcaRemoteLead, row.remoteLead!),
              eq(sessions.status, 'active'), eq(sessions.worktreePath, entry.checkout!.path))).run();
            if (!updated.changes) throw new Error('[PRECONDITION_FAILED] Worker session changed during archive');
          });
          cleanupSessionRuntimeForTerminalStatus(entry.sessionId, 'archived');
          invalidateSessionGetFlight(entry.sessionId);
          ports.publishArchive(entry.sessionId);
        }
        const canRemove = async () => {
          access();
          const latest = await read(entry.sessionId);
          access();
          return !!latest && latest.status !== 'active' && !ports.isRuntimeAlive(entry.sessionId)
            && latest.remoteLead !== null && parseOrcaRemoteLead(latest.remoteLead)?.runtimeClosed === true;
        };
        return withWorktreeRestoreMutation(entry.sessionId, async () => {
          const reclaimed = meta && await withWorktreeGitAdmission(access, () =>
            ports.recycle(meta, { canRemove, isSessionRuntimeAlive: ports.isRuntimeAlive }, access));
          if (!reclaimed && !(await removed(entry))) return false;
          access();
          const archived = await read(entry.sessionId);
          access();
          if (!archived || archived.status !== 'archived' || !linked(entry, archived)) return false;
          persist(db => {
            const result = db.update(sessions).set({ orcaRemoteLead: null }).where(and(
              eq(sessions.id, entry.sessionId), eq(sessions.status, 'archived'), eq(sessions.orcaRemoteLead, archived.remoteLead!),
            )).run();
            if (!result.changes) throw new Error('[PRECONDITION_FAILED] Archived Worker session changed');
          });
          invalidateSessionGetFlight(entry.sessionId);
          ports.publishArchive(entry.sessionId);
          return true;
        });
      },
    });
    return receiver(context.controllerDeviceId, request);
  };
}
