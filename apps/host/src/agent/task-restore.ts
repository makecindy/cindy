import { eq } from 'drizzle-orm';
import { sessions } from '../../../desktop/src/main/localDb/schema.ts';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { getDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import { noteSessionsRestoring, setSessionRestoreObserver } from '../../../desktop/src/main/localDb/sessionRestoreRetention.ts';
import { recordTaskArchiveRestores } from '../../../desktop/src/main/task-management/restoreObserver.ts';
import { restoreArchivedTaskForSend } from '../../../desktop/src/main/localDb/archivedTaskRestore.ts';

type Publish = (event: Record<string, unknown>) => void;
type RestoreAdmission = { signal?: AbortSignal; assertAdmitted?: () => void; beforeWrite?: () => void; residentFence?: { scheduleId: string; generation: number } };

export function bindTaskRestoreRetention(): () => void {
  setSessionRestoreObserver(recordTaskArchiveRestores);
  return () => setSessionRestoreObserver(null);
}

export function createHostTaskRestore(deps: { getOwner(): unknown; publish: Publish; isHeldForDesktop?(): boolean }) {
  async function restoreTaskToActive(
    sessionId: string,
    options: RestoreAdmission & { publish?: boolean } = {},
  ): Promise<void> {
    const owner = deps.getOwner();
    const database = getDbClient();
    const assertCurrent = () => {
      if (deps.getOwner() !== owner || getDbClient() !== database) {
        throw Object.assign(new Error('Task owner changed'), { code: 'PRECONDITION_FAILED' });
      }
      if (options.signal?.aborted) {
        throw Object.assign(new Error('Session send aborted'), { code: 'PRECONDITION_FAILED' });
      }
      options.assertAdmitted?.();
      options.beforeWrite?.();
    };
    assertCurrent();
    await noteSessionsRestoring([sessionId], database.drizzle, options.residentFence ? assertCurrent : undefined);
    assertCurrent();
    await database.tx('sessions.setStatus', { sessionIds: [sessionId], status: 'active',
      ...(options.residentFence ? { residentFence: options.residentFence } : {}) });
    if (options.publish !== false && deps.getOwner() === owner) {
      deps.publish({ type: 'session_changed', action: 'update', sessionId,
        patch: { status: 'active', snoozedUntil: null, snoozedAt: null, archivedAt: null }, status: 'active' });
    }
  }

  function requireActiveDuringHold(id: string): boolean {
    if (!deps.isHeldForDesktop?.()) return false;
    const row = getDbClient().drizzle.select({ status: sessions.status }).from(sessions).where(eq(sessions.id, id)).get();
    if (row?.status !== 'active') {
      throwIpcError('PRECONDITION_FAILED', 'The interrupted turn cannot resume while its task is inactive and the profile is held');
    }
    return true;
  }

  return {
    restoreTaskToActive,
    async restoreArchivedSessionForSend(sessionId: string, options: RestoreAdmission = {}) {
      if (requireActiveDuringHold(sessionId)) return;
      await restoreArchivedTaskForSend(sessionId, { signal: options.signal, beforeWrite: options.beforeWrite, residentFence: options.residentFence }, {
        async patchSessionMetaInDb(id) {
          if (!requireActiveDuringHold(id)) await restoreTaskToActive(id, options);
        },
        captureOwnerScope: () => deps.getOwner(),
        isOwnerScopeCurrent: owner => owner === deps.getOwner(),
      });
    },
  };
}
