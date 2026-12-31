import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { hasOfficialBoundTask } from '../../../../desktop/src/main/hook-control/taskCards.js';
import type { DbClient } from '../../../../desktop/src/main/localDb/client/DbClient.js';
import { writeMessageRow } from '../../../../desktop/src/main/localDb/messageWrite.js';
import type { SourceSession } from '../../../../desktop/src/main/task-migration/sourceInspectionCore.js';
import {
  captureTaskRepository, verifyTaskRepository, type RepositoryProof,
} from '../../../../desktop/src/main/task-migration/copyReceiptCore.js';
import { bindingsDigest, hasBindings, readTaskBindings, type GoalBeforeStop, type TaskBindingOwners, type TaskBindings } from './taskBindingsCore.js';
import type { OutgoingCopy } from './taskSendCore.js';
import { inventoryProject, openTaskProject } from './taskWorkspaceCore.js';

function changed(): never { throw new Error('MIGRATION_WORKSPACE_CHANGED'); }

const dividerMeta = { taskMove: { direction: 'out' as const, from: '', to: '' } };

export function checkMoveSource(member: SourceSession) {
  if (hasOfficialBoundTask(member.id)) throw new Error('MIGRATION_TASK_BUSY');
}

export async function movableBindings(
  db: DbClient, sessionId: string, check: () => void, owners: TaskBindingOwners | null | undefined,
  goalBeforeStop?: GoalBeforeStop,
): Promise<TaskBindings> {
  const found = await readTaskBindings(db, sessionId, check, goalBeforeStop);
  if (!found.movable || ((hasBindings(found.bundle) || found.basis.schedules.length) && !owners))
    throw new Error('MIGRATION_TASK_BOUND');
  return found;
}

export function bindingMark(found: TaskBindings): Pick<OutgoingCopy, 'peerBindings' | 'bindingBasis'> {
  return {
    ...(hasBindings(found.bundle) && { peerBindings: bindingsDigest(found.bundle) }),
    ...((found.basis.schedules.length > 0 || found.basis.goals.length > 0) && { bindingBasis: found.basis }),
  };
}

export function sameBindingMark(found: TaskBindings, record: OutgoingCopy) {
  const mark = bindingMark(found);
  return mark.peerBindings === record.peerBindings && isDeepStrictEqual(mark.bindingBasis, record.bindingBasis);
}

export async function moveRevision(
  db: DbClient, profile: string, member: SourceSession, check: () => void, id: string,
  git?: { capture(proof: RepositoryProof): void } | { sent: RepositoryProof },
) {
  const opened = openTaskProject(member.workingDir, profile, true, check);
  const { entries } = await inventoryProject(opened.project, opened.verify);
  opened.verify();
  let { stamp } = opened;
  if (git && 'sent' in git) {
    if (!stamp) changed();
    verifyTaskRepository(db, member.workingDir, git.sent);
    stamp = git.sent.stamp;
  } else if (git && stamp) git.capture(captureTaskRepository(db, member.workingDir, stamp));
  opened.verify();
  const size = await db.queryOne<{ bytes: number }>(
    'SELECT sum(length(CAST(content AS blob)) + coalesce(length(CAST(agent_meta AS blob)), 0)) AS bytes FROM messages WHERE session_id = ?',
    [member.id],
  );
  check();
  if (!size || size.bytes > 32 * 1024 ** 2) changed();
  const messages = await db.query('SELECT * FROM messages WHERE session_id = ? AND client_id IS NOT ? ORDER BY id',
    [member.id, 'task-move:' + id + ':out']);
  check();
  if (!messages.length) changed();
  return createHash('sha256').update(JSON.stringify([
    { ...member, updatedAt: undefined }, Array.from(entries).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0), messages,
    ...(stamp ? [stamp] : []),
  ], (_, value) => typeof value === 'bigint' ? value.toString() : value)).digest('hex');
}

export async function finishPeerMove(record: OutgoingCopy, db: DbClient, check: () => void) {
  if (!record.move || !record.peerMove || typeof record.autoContinue !== 'boolean' || record.finalized) changed();
  const clientId = 'task-move:' + record.id + ':out';
  check();
  const { row } = await writeMessageRow(db, record.sessionId, {
    role: 'assistant', clientId, content: '', agentMeta: dividerMeta,
  }, { assertCommit: check });
  check();
  if (row.role !== 'assistant' || row.clientId !== clientId || row.agentMeta !== JSON.stringify(dividerMeta)) changed();
  check();
}
