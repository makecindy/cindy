import type { Session } from '@cindy/maker-core';
import { eq } from 'drizzle-orm';
import { lstatSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { ownerScopedPath } from '../../../../desktop/src/main/dataOwnerPath.js';
import type { CurrentDbClientSnapshot } from '../../../../desktop/src/main/localDb/client/current.js';
import { CodexFileRewindExecutionError } from '../../../../desktop/src/main/git-snapshot/codexFileRewindExecutor.js';
import { sessionToCamel } from '../../../../desktop/src/main/localDb/mapper.js';
import { sessions } from '../../../../desktop/src/main/localDb/schema.js';
import { readRewindHistoryState, tx } from '../../../../desktop/src/main/localDb/worker/opHandlers/tx.js';
import { planSessionRewindWorkspace, prepareSessionRewindWorkspace } from '../../../../desktop/src/main/maker-orchestration/sessionRewindWorkspaceCore.js';
import { bindHistoryRoot, digestHistoryBytes } from '../../../../desktop/src/main/turn-change-set/workspaceHistoryWriteCore.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import type { DomainAdmissionLease } from '../../assembly/domain-admission.js';
import { bindSessionHistoryRestore } from '../../assembly/session-history-restore.js';
import { runRewindAtHead } from '../rewind-command.js';

type Target = Session | undefined;
type Request = Omit<Parameters<typeof runRewindAtHead<Target>>[0], 'records' | 'record' | 'effects'> & {
  effects: Omit<Parameters<typeof runRewindAtHead<Target>>[0]['effects'], 'commit' | 'historyState'>;
};
type Guard = () => void;
type Effects = Parameters<typeof runRewindAtHead<Target>>[0]['effects'];
export type RestoreWorkspace = ReturnType<typeof createRestoreWorkspace>;

function changed(): never {
  throwIpcError('PRECONDITION_FAILED', 'Original rewind workspace or history changed');
}

export function createRestoreWorkspace(onCompensationError: (error: unknown, execution: { rollbackCommit: string | null }) => void) {
  return {
    async rewind(request: Request, drain: () => Promise<void>, lease: DomainAdmissionLease,
      snapshot: CurrentDbClientSnapshot, verifyPlan: Guard, revision?: unknown, requireFiles = true) {
      const { authority, args, effects } = request;
      const { original, assertRecipient } = authority;
      const { sessionId, targetClientId, targetMessageId } = args;
      const replayed = !!effects.native?.discard;
      authority.assertWriter();
      const db = snapshot.client;
      if (!db.withMemberDatabase || !targetClientId || !targetMessageId) return changed();
      const withDb = db.withMemberDatabase.bind(db);
      const filename = withDb(raw => raw.name);
      const profile = lease.profile;
      const relative = path.relative(profile, filename);
      if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) changed();
      const file = lstatSync(filename, { bigint: true });
      const records = bindHistoryRoot(profile);
      const deliver = () => {
        assertRecipient();
        records.check();
        const current = lstatSync(filename, { bigint: true });
        if (realpathSync.native(filename) !== filename || !current.isFile() || !current.ino || current.nlink !== 1n ||
            current.dev !== file.dev || current.ino !== file.ino || current.birthtimeNs !== file.birthtimeNs) changed();
      };
      const write = () => {
        deliver();
        authority.assertWriter();
        const status = original?.getStatus();
        if (original && !(status === 'active' || replayed && status === 'closed') || original?.supportsGuardedRewind === false) changed();
      };
      write();
      const guarded = { ...request, authority: { ...authority, assertWriter: write, assertRecipient: deliver } };
      if (!request.allowFileRestore) {
        await bindSessionHistoryRestore(profile, lease, deliver).rewind(guarded, drain);
      } else {
        if (!replayed && !['pi', 'codex'].includes(original?.agentKind ?? '') || typeof onCompensationError !== 'function' ||
            effects.native?.finalDispatchGuard !== true || (revision !== undefined && typeof revision !== 'string')) changed();
        const native = effects.native;
        const record = path.join(path.dirname(relative), '.rewind-' + digestHistoryBytes(JSON.stringify([relative, sessionId])));
        const readTimeline = () => withDb(raw => raw.prepare(`SELECT client_id AS clientId, created_at AS createdAt
          FROM messages WHERE session_id = ? AND role = 'user' AND rewind_at IS NULL
          AND (created_at, rowid) >= (?, (SELECT rowid FROM messages WHERE id = ?)) ORDER BY created_at, rowid`)
          .all(sessionId, args.targetCreatedAt, targetMessageId) as Array<{ clientId: string; createdAt: number }>);
        const target = original ?? { id: sessionId, isTurnRunning: () => false,
          workDir: withDb(raw => raw.prepare('SELECT working_dir FROM sessions WHERE id = ?').pluck().get(sessionId)) as string };
        const prepare = () => (requireFiles ? prepareSessionRewindWorkspace : planSessionRewindWorkspace)({
          original: target, current: () => authority.current() === original ? target : undefined, ownerRoot: ownerScopedPath(profile, snapshot.userId),
          targetMessageClientId: targetClientId, userMessages: readTimeline, assertCurrent: write,
        });
        const commit: Effects['commit'] = async (input, check) =>
          withDb(raw => tx(raw, { name: 'rewind.commit', args: input }, check) as string[]);
        await runRewindAtHead<Target>({
          ...guarded, records, record,
          effects: {
            ...effects, commit,
            historyState: ({ anchor, clear, requireLatestUser }) =>
              withDb(raw => readRewindHistoryState(raw, { ...anchor, clear, requireLatestUser })),
            async unchangedWorkspace(expected) {
              try { return (await prepare())?.revision === expected; }
              catch { return false; }
            },
            async restoreWorkspace(begin) {
              verifyPlan();
              const workspace = await prepare();
              verifyPlan();
              if (revision !== undefined && revision !== workspace?.revision) changed();
              if (!workspace) return null;
              const timeline = readTimeline();
              return {
                async commit(beforeSend, beforeCommit, compensated) {
                  let started = false, applied = false, sent = false, failedCompensation = false;
                  try {
                    return await workspace.commit(workspace.revision, {
                      beforeWrite() {
                        beforeCommit();
                        if (!sent) verifyPlan();
                        if (!started) {
                          begin(workspace.revision);
                          started = true;
                        }
                      },
                      native(check) {
                        applied = true;
                        return native.send(original, () => {
                          check();
                          beforeSend();
                          sent = true;
                        });
                      },
                      async history(receipt, check) {
                        check();
                        if (JSON.stringify(readTimeline()) !== JSON.stringify(timeline)) changed();
                        return commit({ ...args, ...receipt, requireHistoryWriter: true }, check);
                      },
                      onCompensationError(error, execution) {
                        failedCompensation = true;
                        onCompensationError(error, execution);
                      },
                    });
                  } catch (error) {
                    const conflict = error instanceof CodexFileRewindExecutionError && error.code === 'REWIND_GIT_CONFLICT';
                    if ((!sent || replayed) && !failedCompensation && (applied || conflict)) compensated();
                    throw error;
                  }
                },
              };
            },
          },
        }, drain);
      }
      deliver();
      const [row] = await db.drizzle.select().from(sessions).where(eq(sessions.id, sessionId));
      deliver();
      if (!row) return changed();
      return sessionToCamel({ ...row, messageCount: 0 });
    },
  };
}
