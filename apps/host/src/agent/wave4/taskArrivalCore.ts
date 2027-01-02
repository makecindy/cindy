import { createHash } from 'node:crypto';
import { UI_ACTION_TRIGGER_PREFIX } from '@cindy/maker-shared/synthetic-trigger';
import { getDeviceLinkInvokeContext, runDeviceLinkInvokeContext, runOutsideDeviceLinkInvokeContext } from '../../../../desktop/src/main/device-link/invoke-context.js';
import { readInputDeliveryReceipts } from '../../../../desktop/src/main/localDb/agentInputQueueSnapshots.js';
import { getSessionRowSnapshotStrict, type SessionRowSnapshot } from '../../../../desktop/src/main/localDb/sessionDispatchSnapshot.js';
import { copyDirectory } from '../../../../desktop/src/main/task-migration/copyReceiptCore.js';
import { continuationPrompt } from '../../../../desktop/src/main/task-migration/continuationPromptCore.js';
import type { IncomingMigration } from '../../../../desktop/src/main/task-migration/journal.js';
import { movedTaskRejection } from '../../../../desktop/src/main/task-migration/moveFence.js';
import type { createInputQueue } from '../input-queue.mjs';
import { movedGoalToResume, resumeMovedGoal, type TaskBindingOwners } from './taskBindingsCore.js';

type Queue = Pick<ReturnType<typeof createInputQueue>, 'inputStatus' | 'enqueue' | 'getProjection' | 'resumeRestoredQueueForStartup'>;
export type TaskArrival = (record: IncomingMigration, check: () => void,
  publish: (next: IncomingMigration) => void) => Promise<IncomingMigration>;

function conflict(): never { throw new Error('MIGRATION_ID_CONFLICT'); }

function hash(text: string) { return createHash('sha256').update(text).digest('hex'); }

function accepts(row: SessionRowSnapshot | null, record: IncomingMigration) {
  return row?.agentKind === 'acp' && row.providerId === record.copyProof?.provider && row.workingDir === record.workingDir &&
    !row.remoteHostId && !row.agentDeviceId && !row.orcaRole && row.status === 'active' &&
    row.workspaceKind === 'project' && row.source === 'shared' && !row.companion && !row.worktreePath;
}

function sameDirectory(directory: string, expected: string) {
  try {
    return copyDirectory(directory) === expected;
  } catch {
    return false;
  }
}

export function taskArrival(input: Partial<Queue>, current: () => void, name: () => string,
  bindings?: () => TaskBindingOwners | null | undefined): TaskArrival | undefined {
  if (typeof input.inputStatus !== 'function' || typeof input.enqueue !== 'function' || typeof input.getProjection !== 'function' ||
      typeof input.resumeRestoredQueueForStartup !== 'function') return;
  const queue = input as Queue;
  return async (record, check, publish) => {
    const { move, copyProof, id, workingDir } = record;
    const controller = getDeviceLinkInvokeContext();
    if (!controller || controller.sharedTask || controller.controllerDeviceId !== record.sourceDeviceId ||
        record.stage !== 'active' || record.commitPending || !copyProof?.autoContinue ||
        !move?.divided || !move.autoContinue || record.sessionId !== id) conflict();
    if (move.continued) return record;
    const clientId = 'task-move-continue:' + id;
    const authorize = () => runDeviceLinkInvokeContext(controller, () => {
      current();
      check();
    });
    authorize();
    let saved = record;
    if (copyProof.prompt === undefined) {
      const prompt = continuationPrompt(move, name(), workingDir);
      saved = { ...record, copyProof: { ...copyProof, prompt, accepting: hash(UI_ACTION_TRIGGER_PREFIX + prompt) } };
      publish(saved);
    }
    const text = saved.copyProof?.prompt ?? conflict();
    const content = UI_ACTION_TRIGGER_PREFIX + text;
    if (hash(content) !== saved.copyProof?.accepting) conflict();
    return runOutsideDeviceLinkInvokeContext(async () => {
      const authorizeArrival = () => {
        authorize();
        if (!sameDirectory(workingDir, copyProof.directory)) conflict();
      };
      const validateSession = (stored: SessionRowSnapshot | null) =>
        accepts(stored, saved) && sameDirectory(workingDir, copyProof.directory);
      const delivery = async () => {
        authorize();
        const [receipt] = await readInputDeliveryReceipts(id, [clientId]);
        authorize();
        return receipt?.clientId === clientId ? receipt.state : conflict();
      };
      let state = await delivery();
      if (state === 'unknown') {
        const row = await getSessionRowSnapshotStrict(id);
        authorize();
        if (!validateSession(row)) state = 'removed';
        else {
          const live = await queue.inputStatus(id, clientId, authorize);
          authorize();
          if (live === 'unknown') {
            await queue.enqueue(
              id,
              { clientId, text, persistedContent: content, chatMessage: { clientId, role: 'user', content } },
              undefined,
              { assertAuthorized: authorizeArrival, validateSession },
            );
            authorize();
          }
          state = await delivery();
        }
      }
      if (state === 'unknown') return saved;
      if (state === 'pending') {
        const outcome = await queue.resumeRestoredQueueForStartup(id, {
          onlyClientId: clientId,
          assertAuthorized: authorizeArrival,
          validateSession,
        });
        authorize();
        if (outcome === 'blocked') return saved;
      }
      if (state !== 'removed' && !movedTaskRejection(id) && movedGoalToResume(move.bindings, move.restored, record.sourceSessionId)) {
        const owners = bindings?.();
        authorize();
        if (!owners) return saved;
        try {
          await resumeMovedGoal({
            bundle: move.bindings, restored: move.restored, sourceSessionId: record.sourceSessionId, sessionId: id, owners,
            check: authorize,
          });
        } catch {
          authorize();
          return saved;
        }
      }
      const done = { ...saved, move: { ...move, continued: true as const } };
      authorize();
      publish(done);
      return done;
    });
  };
}
