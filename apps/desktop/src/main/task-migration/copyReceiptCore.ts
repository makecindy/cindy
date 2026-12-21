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

type Receive = Extract<TaskMigrationRequest, { action: 'receive' }>;
type Incoming = Extract<TaskMigrationRequest, { action: 'receive' | 'receipt' | 'cancel-receive' }>;
type Scope = { root: string; db: DbClient; assertCurrent(): void };

function conflict(): never { throw new Error('MIGRATION_ID_CONFLICT'); }

export function copyDigest(request: Receive) {
  return createHash('sha256').update(JSON.stringify(request)).digest('hex');
}

export function copyDirectory(directory: string) {
  const stat = lstatSync(directory, { bigint: true, throwIfNoEntry: false });
  if (!stat?.isDirectory() || !stat.ino) conflict();
  return [stat.dev, stat.ino, stat.birthtimeNs, realpathSync.native(directory)].join(':');
}

export function ownedCopyDirectory(record: IncomingMigration, root: string) {
  const selected = record.selectedProject;
  if (!selected) return path.dirname(record.workingDir) === root && path.basename(record.workingDir).startsWith('project-');
  return path.dirname(record.workingDir) === path.resolve(selected.project) && path.basename(record.workingDir).startsWith('cindy-') &&
    selected.children.length === 1 && selected.children[0][0] === record.workingDir && !selected.worktree;
}

export function verifyCommittedCopyProject(record: IncomingMigration) {
  if (!record.copyProof || copyDirectory(record.workingDir) !== record.copyProof.directory) conflict();
}

const digestText = (value: unknown) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

function validMoveProof(record: IncomingMigration) {
  const proof = record.copyProof;
  if (!proof) return false;
  const { dividerId, autoContinue, prompt, accepting } = proof;
  const continued = record.move?.continued;
  if (dividerId === undefined) {
    return record.move === undefined && autoContinue === undefined && prompt === undefined && accepting === undefined;
  }
  const expected = { autoContinue: autoContinue === true, divided: true, ...(continued && { continued: true }) };
  return /^[0-9a-f-]{36}$/.test(dividerId) && isDeepStrictEqual(record.move, expected) &&
    (autoContinue === undefined || autoContinue === true) &&
    (prompt === undefined) === (accepting === undefined) &&
    (accepting === undefined || (autoContinue === true && typeof prompt === 'string' && prompt.length > 0 &&
      prompt.length <= 16384 && digestText(accepting) && record.stage === 'active')) &&
    (continued === undefined || (continued === true && accepting !== undefined));
}

function stamp(file: string) {
  const info = lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (!info?.isFile() || !info.ino || info.nlink !== 1n ||
      lstatSync(file + '.bak', { bigint: true, throwIfNoEntry: false })) conflict();
  return [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(':');
}

export async function reconcilePeerCopy(
  scope: Scope, request: Incoming, record: IncomingMigration, peer: string,
  self: () => string, delivery: () => void,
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
  function authorized() {
    delivery();
    journal.assertCurrent();
    if (committed) verifyCommittedCopyProject(record);
    if (db !== getCurrentDbClientSnapshot() || self() !== record.receiverDeviceId ||
        caller !== getDeviceLinkInvokeContext() || caller?.controllerDeviceId !== peer ||
        copyDirectory(path.dirname(file)) !== parent) conflict();
  }
  function current() {
    authorized();
    if (initial !== stamp(file) || !isDeepStrictEqual(journal.readIncoming(record.id), record)) conflict();
  }
  current();
  if (record.stage === 'active' && !record.commitPending) return record;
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
  committed = true;
  current();
  const active = { ...record, stage: 'active' as const, commitPending: false };
  const writable = () => {
    scope.assertCurrent();
    current();
  };
  writable();
  journal.save(active, writable);
  authorized();
  if (!isDeepStrictEqual(journal.readIncoming(record.id), active)) conflict();
  return active;
}
