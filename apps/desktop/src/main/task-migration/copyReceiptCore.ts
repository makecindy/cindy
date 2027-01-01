import { createHash } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  isProviderSharePeer, isScopedPeer, isSharedTaskPeer, TASK_MIGRATION_CHANNEL, type TaskMigrationRequest,
} from '@cindy/device-link';
import { getDeviceLinkInvokeContext } from '../device-link/invoke-context.js';
import { getCurrentDbClientSnapshot } from '../localDb/client/current.js';
import type { DbClient } from '../localDb/client/DbClient.js';
import { migrationScope, type IncomingMigration } from './journal.js';
import { readTaskMoveBindings, type RestoredBindings, type TaskMoveBindingsBundle } from './moveBindingsBundle.js';
import { samePersistedIdentity } from '../restartStableIdentityCore.js';
import { sameTaskGitRecoveryStamp, taskGitRecoveryStamp } from './taskGitCore.js';
import { verifyTaskImages } from './taskImageCore.js';

type Receive = Extract<TaskMigrationRequest, { action: 'receive' }>;
type Incoming = Extract<TaskMigrationRequest, { action: 'receive' | 'receipt' | 'cancel-receive' }>;
type Scope = { root: string; db: DbClient; assertCurrent(): void };

function conflict(): never { throw new Error('MIGRATION_ID_CONFLICT'); }
const digestText = (value: unknown) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

export function copyDigest(request: Receive) {
  return createHash('sha256').update(JSON.stringify(request)).digest('hex');
}

export function copyDirectory(directory: string) {
  const stat = lstatSync(directory, { bigint: true, throwIfNoEntry: false });
  if (!stat?.isDirectory() || !stat.ino) conflict();
  return [stat.dev, stat.ino, stat.birthtimeNs, realpathSync.native(directory)].join(':');
}

export function samePersistedCopyDirectory(
  directory: string,
  recorded: string | null | undefined,
  options?: { readonly platform?: NodeJS.Platform },
) {
  return samePersistedIdentity(copyDirectory(directory), recorded, {
    requirePositiveBirthtimeIndex: 2,
    platform: options?.platform,
  });
}

export function ownedCopyDirectory(record: IncomingMigration, root: string) {
  const selected = record.selectedProject;
  if (!selected) return path.dirname(record.workingDir) === root && path.basename(record.workingDir).startsWith('project-');
  return path.dirname(record.workingDir) === path.resolve(selected.project) && path.basename(record.workingDir).startsWith('cindy-') &&
    selected.children.length === 1 && selected.children[0][0] === record.workingDir && !selected.worktree;
}

function splitDatabaseIdentity(value: string): { filePath: string; identity: string } | null {
  const c3 = value.lastIndexOf(':');
  if (c3 <= 0) return null;
  const c2 = value.lastIndexOf(':', c3 - 1);
  if (c2 <= 0) return null;
  const c1 = value.lastIndexOf(':', c2 - 1);
  if (c1 <= 0) return null;
  const filePath = value.slice(0, c1);
  if (!filePath) return null;
  return { filePath, identity: value.slice(c1 + 1) };
}

export function projectDatabaseIdentity(client: Pick<DbClient, 'withMemberDatabase'>) {
  const name = client.withMemberDatabase?.(db => db.name);
  if (!name || !path.isAbsolute(name)) conflict();
  const stat = lstatSync(name, { bigint: true });
  if (!stat.isFile() || !stat.ino || stat.nlink !== 1n) conflict();
  return [realpathSync.native(name), stat.dev, stat.ino, stat.birthtimeNs].join(':');
}

export function samePersistedDatabaseIdentity(
  client: Pick<DbClient, 'withMemberDatabase'>,
  recorded: string | null | undefined,
  options?: { readonly platform?: NodeJS.Platform },
) {
  if (!recorded) return false;
  const live = projectDatabaseIdentity(client);
  if (live === recorded) return true;
  const liveParts = splitDatabaseIdentity(live);
  const recParts = splitDatabaseIdentity(recorded);
  if (!liveParts || !recParts || liveParts.filePath !== recParts.filePath) return false;
  return samePersistedIdentity(liveParts.identity, recParts.identity, {
    expectedParts: 3,
    requirePositiveBirthtimeIndex: 2,
    platform: options?.platform,
  });
}

export type RepositoryProof = { stamp: string; database: string; recovery: string };

export function captureTaskRepository(client: DbClient, root: string, stamp: string): RepositoryProof {
  return { stamp, database: projectDatabaseIdentity(client), recovery: taskGitRecoveryStamp(root, stamp) };
}

export function verifyTaskRepository(client: DbClient, root: string, proof: RepositoryProof) {
  if (!proof || !samePersistedDatabaseIdentity(client, proof.database) || !digestText(proof.stamp) ||
      !digestText(proof.recovery) || !sameTaskGitRecoveryStamp(root, proof.recovery)) conflict();
}

export function verifyCommittedCopyProject(client: DbClient, record: IncomingMigration) {
  const proof = record.copyProof;
  if (!proof || !samePersistedCopyDirectory(record.workingDir, proof.directory)) conflict();
  if (proof.repository) {
    if (!proof.dividerId) conflict();
    verifyTaskRepository(client, record.workingDir, proof.repository);
  }
  if (proof.images && !samePersistedDatabaseIdentity(client, proof.images.database)) conflict();
}

function validMoveProof(record: IncomingMigration) {
  const proof = record.copyProof;
  if (!proof) return false;
  const { dividerId, autoContinue, prompt, accepting } = proof;
  const continued = record.move?.continued;
  if (dividerId === undefined) {
    return record.move === undefined && autoContinue === undefined && prompt === undefined && accepting === undefined;
  }
  const { bindings, sourceWorkingDir, restored, ...move } = record.move ?? {};
  const expected = { autoContinue: autoContinue === true, divided: true, ...(continued && { continued: true }) };
  return /^[0-9a-f-]{36}$/.test(dividerId) && isDeepStrictEqual(move, expected) &&
    validMovedBindings(record, bindings, sourceWorkingDir, restored) &&
    (autoContinue === undefined || autoContinue === true) &&
    (prompt === undefined) === (accepting === undefined) &&
    (accepting === undefined || (autoContinue === true && typeof prompt === 'string' && prompt.length > 0 &&
      prompt.length <= 16384 && digestText(accepting) && record.stage === 'active')) &&
    (continued === undefined || (continued === true && accepting !== undefined));
}

function validMovedBindings(record: IncomingMigration, bindings: unknown, sourceWorkingDir: unknown, restored: unknown) {
  if (bindings === undefined) return sourceWorkingDir === undefined && restored === undefined;
  let bundle: TaskMoveBindingsBundle | undefined;
  try {
    bundle = readTaskMoveBindings(bindings, new Set([record.sourceSessionId]));
  } catch {
    return false;
  }
  if (!bundle || (!bundle.schedules.length && !bundle.goals.length) || typeof sourceWorkingDir !== 'string' ||
      !sourceWorkingDir || sourceWorkingDir.length > 4096 || sourceWorkingDir.includes('\0')) return false;
  if (restored === undefined) return true;
  if (record.stage !== 'active' || !restored || typeof restored !== 'object' || Array.isArray(restored)) return false;
  const { schedules, goals, ...rest } = restored as Partial<RestoredBindings>;
  const ids = new Set(bundle.schedules.map(schedule => schedule.id));
  return !Object.keys(rest).length && Array.isArray(schedules) && Array.isArray(goals) &&
    new Set(schedules).size === schedules.length && schedules.every(id => ids.has(id)) && goals.length <= 1 &&
    goals.every(id => id === record.sourceSessionId && bundle!.goals.some(goal => goal.sessionId === id));
}

function stamp(file: string) {
  const info = lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (!info?.isFile() || !info.ino || info.nlink !== 1n ||
      lstatSync(file + '.bak', { bigint: true, throwIfNoEntry: false })) conflict();
  return [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(':');
}

export async function reconcilePeerCopy(
  scope: Scope, request: Incoming, record: IncomingMigration, peer: string,
  self: () => string, delivery: () => void, retain?: (check: () => void) => void,
  restore?: (record: IncomingMigration, check: () => void) => Promise<RestoredBindings>,
): Promise<IncomingMigration> {
  const proof = record.copyProof;
  const caller = getDeviceLinkInvokeContext();
  const db = getCurrentDbClientSnapshot();
  if (!proof || !validMoveProof(record) || record.workers || record.newProject || record.receiveFailed || record.commitWriter ||
      record.id !== record.sessionId || record.id !== request.id || record.sourceDeviceId !== peer ||
      record.sourceSessionId !== request.sourceSessionId || !record.receiverDeviceId || record.receiverDeviceId === peer ||
      !caller || caller.sharedTask || caller.controllerDeviceId !== peer || caller.channel !== TASK_MIGRATION_CHANNEL ||
      isSharedTaskPeer(peer) || isScopedPeer(peer) || isProviderSharePeer(peer) ||
      !db || db.client !== scope.db || !/^[0-9a-f]{64}$/.test(proof.digest) ||
      !/^[0-9a-f-]{36}$/.test(proof.messageId) || typeof proof.provider !== 'string' || !proof.provider ||
      (request.action === 'receive' && copyDigest(request) !== proof.digest) ||
      !ownedCopyDirectory(record, scope.root)) conflict();

  const journal = migrationScope({ repair: false });
  if (journal.root !== scope.root) conflict();
  const file = path.join(scope.root, 'receipts', record.id + '.json');
  const initial = stamp(file);
  const parent = copyDirectory(path.dirname(file));
  let committed = false;
  let liveWorkingDir: string | undefined;
  let liveDatabase: string | undefined;
  let assets: (() => void) | undefined;
  function verifyCommittedInProcess() {
    verifyCommittedCopyProject(scope.db, record);
    const currentDir = copyDirectory(record.workingDir);
    if (liveWorkingDir !== undefined && currentDir !== liveWorkingDir) conflict();
    liveWorkingDir = currentDir;
    if (proof?.repository || proof?.images) {
      const currentDb = projectDatabaseIdentity(scope.db);
      if (liveDatabase !== undefined && currentDb !== liveDatabase) conflict();
      liveDatabase = currentDb;
    }
  }
  function authorized() {
    delivery();
    journal.assertCurrent();
    if (committed) verifyCommittedInProcess();
    assets?.();
    if (db !== getCurrentDbClientSnapshot() || self() !== record.receiverDeviceId ||
        caller !== getDeviceLinkInvokeContext() || caller?.controllerDeviceId !== peer ||
        copyDirectory(path.dirname(file)) !== parent) conflict();
  }
  function current() {
    authorized();
    if (initial !== stamp(file) || !isDeepStrictEqual(journal.readIncoming(record.id), record)) conflict();
  }
  async function verifyAssets() {
    committed = true;
    current();
    if (!proof?.images && !proof?.repository) return;
    const images = proof.images ? await verifyTaskImages(scope.db, record.id, proof.images, current) : undefined;
    const check = () => {
      verifyCommittedInProcess();
      images?.();
    };
    check();
    assets = check;
    retain?.(check);
    current();
  }
  async function restoreBindings(saved: IncomingMigration) {
    if (!saved.move?.bindings || saved.move.restored) return saved;
    if (!restore) throw new Error('MIGRATION_HOST_NOT_READY');
    const before = stamp(file);
    const writable = () => {
      scope.assertCurrent();
      authorized();
      if (stamp(file) !== before || !isDeepStrictEqual(journal.readIncoming(saved.id), saved)) conflict();
    };
    writable();
    const restored = await restore(saved, writable);
    const next: IncomingMigration = { ...saved, move: { ...saved.move, restored } };
    if (!validMoveProof(next)) conflict();
    writable();
    journal.save(next, writable);
    authorized();
    if (!isDeepStrictEqual(journal.readIncoming(saved.id), next)) conflict();
    return next;
  }
  current();
  if (record.stage === 'active' && !record.commitPending) {
    if ((proof.images || proof.repository) && record.move?.autoContinue && !record.move.continued) await verifyAssets();
    return restoreBindings(record);
  }
  if (record.stage !== 'receiving' || record.commitPending !== true) conflict();
  const row = await db.client.queryOne<{ matched: number }>(
    `SELECT EXISTS (
       SELECT 1 FROM messages m WHERE m.session_id = s.id AND m.id = ?
         AND s.working_dir = ? AND s.agent_kind = 'acp' AND s.provider_id = ? AND s.orca_role IS NULL
         AND NOT EXISTS (SELECT 1 FROM orca_teams t WHERE t.lead_session_id = s.id AND t.status = 'active')
     ) AS matched FROM sessions s WHERE s.id = ?`,
    [proof.messageId, record.workingDir, proof.provider, record.id],
  );
  current();
  if (!row) {
    if (request.action === 'receipt') return record;
    throw new Error('MIGRATION_CANNOT_CANCEL');
  }
  if (row.matched !== 1) conflict();
  if (proof.dividerId) {
    const divider = await db.client.queryOne<{ id: string }>(
      "SELECT id FROM messages WHERE session_id = ? AND client_id = ? AND role = 'assistant' AND agent_meta = ?",
      [record.id, `task-move:${record.id}:in`, JSON.stringify({ taskMove: { direction: 'in', from: '', to: '' } })],
    );
    current();
    if (divider?.id !== proof.dividerId) conflict();
  }
  await verifyAssets();
  const active = { ...record, stage: 'active' as const, commitPending: false };
  const writable = () => {
    scope.assertCurrent();
    current();
  };
  writable();
  journal.save(active, writable);
  authorized();
  if (!isDeepStrictEqual(journal.readIncoming(record.id), active)) conflict();
  return restoreBindings(active);
}
