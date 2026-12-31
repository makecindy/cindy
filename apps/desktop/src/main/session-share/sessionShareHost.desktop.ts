import { BrowserWindow, dialog } from 'electron';
import { BRAND_NAME } from '@cindy/maker-shared/branding';
import { clearSessionAttention } from '../appBadgeService.js';
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../appSessionState.js';
import { notifyGhostSessionEvent } from '../cindy-brain/index.js';
import { captureMediaRefCompensationScope } from '../cindy-media/refCompensationJournal.desktop.js';
import { drizzleForWrite } from '../localDb/client/drizzleProxy.js';
import { getDbClient, tryGetDbClient } from '../localDb/client/current.js';
import { compactSessionToolResultsBestEffort } from '../localDb/toolResultCompaction.js';
import { broadcastSessionPatched, captureSessionRecycleScope, requestSessionWorktreeRecycle,
  recycleSessionWorktreeForStatusChange } from '../localDb/ipc/sessions.js';
import { cleanupReplacedSessionMediaRefs, commitShareImport, createShareImportExecutors,
  type CommitShareImportInternalResult, type CommitShareImportOptions, type CommitShareImportResult,
  type CommitShareImportSubmission } from './sessionShareImport.js';
import { sessionShareFileName } from './sessionShareFileName.pure.js';
import { snapshotSessionShareExportTarget, type SessionShareExportTarget } from './sessionShareExportCore.js';
import { SHARE_FILE_EXT } from './xdtshareFormat.pure.js';

export async function sessionShareExportFileName(sessionId: string): Promise<string> {
  const row = await getDbClient().queryOne<{ title: string | null }>('SELECT title FROM sessions WHERE id = ? LIMIT 1', [sessionId]);
  return sessionShareFileName(row?.title);
}

export async function chooseSessionShareExportPath(sessionId: string): Promise<SessionShareExportTarget | null> {
  const win = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
  if (!win) return null;
  const result = await dialog.showSaveDialog(win, { defaultPath: await sessionShareExportFileName(sessionId),
    filters: [{ name: `${BRAND_NAME} Session Share`, extensions: [SHARE_FILE_EXT.slice(1)] }] });
  return result.canceled || !result.filePath ? null : snapshotSessionShareExportTarget(result.filePath);
}

async function finalizeSessionShareOnHost(
  result: CommitShareImportInternalResult,
  importDbClient: ReturnType<typeof getDbClient>,
  recycleScope: ReturnType<typeof captureSessionRecycleScope>,
  isStillCurrent: () => boolean,
  assertStillValid: () => void,
  guarded: boolean,
): Promise<CommitShareImportResult> {
  const guard = guarded ? assertStillValid : undefined;
  const mediaDb = drizzleForWrite(importDbClient, guard);
  const compactionClient = guard ? {
    ...importDbClient,
    tx: <R>(name: string, args: unknown) => importDbClient.tx<R>(name, args, undefined, guard),
  } : importDbClient;
  for (const replaced of result.replacedSessions) {
    if (!isStillCurrent()) break;
    guard?.();
    clearSessionAttention(replaced.id, 'explicit');
    broadcastSessionPatched(replaced.id, { status: 'deleted' }, recycleScope.ownerScope);
    void compactSessionToolResultsBestEffort({ client: compactionClient, sessionId: replaced.id });
    await recycleSessionWorktreeForStatusChange(replaced.id, 'deleted', guard ? { ...recycleScope, guard } : recycleScope);
  }
  if (isStillCurrent()) await cleanupReplacedSessionMediaRefs(result.replacedSessions, mediaDb, guard);
  assertStillValid();
  notifyGhostSessionEvent('created', { sessionId: result.sessionId });
  return { sessionId: result.sessionId, fidelity: result.fidelity, notes: result.notes, orcaWorkers: result.orcaWorkers };
}

export async function commitSessionShareOnHost(options: CommitShareImportOptions,
  assertCallerCurrent: () => void = () => {},
  onSubmitting?: (submission: CommitShareImportSubmission, finalizeHost: (check: () => void) => Promise<void>) => void): Promise<CommitShareImportResult> {
  const ownerScopeKey = activeOwnerScopeKey();
  const importDbClient = getDbClient();
  const recycleScope = captureSessionRecycleScope(importDbClient);
  const refCompensationScope = captureMediaRefCompensationScope(ownerScopeKey);
  const isStillCurrent = (): boolean => !isAppSessionBoundaryPending() && activeOwnerScopeKey() === ownerScopeKey && tryGetDbClient() === importDbClient;
  const assertStillValid = (): void => {
    assertCallerCurrent();
    if (!isStillCurrent()) throw new Error('Session share import owner changed during import');
    refCompensationScope.assertStillValid();
  };
  assertStillValid();
  const guard = onSubmitting ? assertStillValid : undefined;
  const mediaDb = drizzleForWrite(importDbClient, guard);
  const result = await commitShareImport(options, {
    dbClient: importDbClient, assertStillValid, refCompensationScope,
    onSubmitting: onSubmitting
      ? submission => onSubmitting(submission, async check => {
          const assertForRetry = (): void => {
            check();
            if (!isStillCurrent()) throw new Error('Session share import owner changed during import');
            refCompensationScope.assertStillValid();
          };
          assertForRetry();
          await finalizeSessionShareOnHost(
            submission.receipt,
            importDbClient,
            recycleScope,
            isStillCurrent,
            assertForRetry,
            true,
          );
        })
      : undefined,
    requestWorktreeRecycle: sessionId => requestSessionWorktreeRecycle(mediaDb, sessionId, guard),
  });
  return finalizeSessionShareOnHost(result, importDbClient, recycleScope, isStillCurrent, assertStillValid, Boolean(guard));
}

export function createDesktopShareImportExecutors(db: ReturnType<typeof getDbClient>) {
  const assertDbCurrent = () => {
    if (tryGetDbClient() !== db) throw new Error('Original share database retired');
  };
  return createShareImportExecutors(
    db,
    (options, guard, submitting) => {
      const check = () => {
        guard();
        assertDbCurrent();
      };
      check();
      return commitSessionShareOnHost(options, check, (submission, finalizeHost) => {
        submitting(submission, finalizeHost);
      });
    },
    assertDbCurrent,
  );
}
