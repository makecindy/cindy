import type { DbClient } from '../../desktop/src/main/localDb/client/DbClient.js';
import { getCurrentDbClientSnapshot } from '../../desktop/src/main/localDb/client/current.js';
import { markInterruptedAwaitingAnswerSessions } from '../../desktop/src/main/localDb/interruptedResumeCandidates.js';
import { readRemoteTaskPage } from '../../desktop/src/main/localDb/ipc/remoteTaskPage.js';
import {
  isSessionImAttachedInDb,
  readSessionListWithPreviews,
  projectSessionDetail,
  projectSessionListRows,
  selectOrdinarySessionListRows,
  selectOrdinarySessionWithCount,
  selectSessionWithCount,
} from '../../desktop/src/main/localDb/sessionQueries.js';
import { throwIpcError } from '../../desktop/src/main/utils/ipcValidate.js';

type HostSessionListRow = ReturnType<typeof projectSessionListRows>[number];
type HostSessionListPage = Awaited<ReturnType<typeof readRemoteTaskPage>>;

export function readHostSessionList(
  db: DbClient['drizzle'],
  body: Record<string, unknown> & { options: { taskPage: true } },
): Promise<HostSessionListPage>;
export function readHostSessionList(
  db: DbClient['drizzle'],
  body?: (Record<string, unknown> & {
    options?: (Record<string, unknown> & { taskPage?: false }) | null;
  }) | null,
): Promise<HostSessionListRow[]>;
export function readHostSessionList(
  db: DbClient['drizzle'],
  body?: Record<string, unknown> | null,
): Promise<HostSessionListRow[] | HostSessionListPage>;
export async function readHostSessionList(db: DbClient['drizzle'], body?: Record<string, unknown> | null) {
  const status = body?.status;
  const statusFilter = status === 'active' || status === 'archived' ? status : null;
  const cap = typeof body?.limit === 'number' && Number.isFinite(body.limit) && body.limit > 0
    ? Math.min(Math.max(Math.floor(body.limit), 1), 1000)
    : 1000;
  const options = body?.options;
  const optionRecord = options && typeof options === 'object' && !Array.isArray(options)
    ? options as Record<string, unknown> : undefined;
  const includePinned = optionRecord?.includePinned === true;
  const snapshot = getCurrentDbClientSnapshot();
  const assertCurrent = () => {
    if (getCurrentDbClientSnapshot() !== snapshot) throwIpcError('PRECONDITION_FAILED', 'Session owner changed');
  };
  const read = (query: Parameters<typeof selectOrdinarySessionListRows>[1]) =>
    readSessionListWithPreviews(() => selectOrdinarySessionListRows(db, query), assertCurrent);
  if (optionRecord?.taskPage === true) {
    let before: { updatedAt: number; id: string } | undefined;
    if (optionRecord.before !== undefined) {
      const value = optionRecord.before;
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throwIpcError('INVALID_PARAMS', 'Invalid session list cursor');
      }
      const { updatedAt, id } = value as { updatedAt?: unknown; id?: unknown };
      if (typeof updatedAt !== 'number' || !Number.isSafeInteger(updatedAt) || updatedAt < 0
        || typeof id !== 'string' || !id || id.length > 200 || includePinned) {
        throwIpcError('INVALID_PARAMS', 'Invalid session list cursor');
      }
      before = { updatedAt, id };
    }
    return readRemoteTaskPage({
      limit: Math.min(cap, 200), before, includePinned,
      assertCurrent,
      read: (size, cursor, pins) => read({
        cap: size, statusFilter, includePinned: pins, separatePinned: true, before: cursor, includePluginSession: true,
      }),
    });
  }
  const rows = await read({ cap, statusFilter, includePinned, includePluginSession: true });
  assertCurrent();
  return markInterruptedAwaitingAnswerSessions(projectSessionListRows(rows));
}

export async function readHostSession(db: DbClient['drizzle'], sessionId: string, ordinaryOnly = false) {
  const [row, imAttached] = await Promise.all([
    ordinaryOnly ? selectOrdinarySessionWithCount(db, sessionId, true) : selectSessionWithCount(db, sessionId, true),
    isSessionImAttachedInDb(db, sessionId),
  ]);
  if (!row || row.status === 'deleted') {
    if (ordinaryOnly) return null;
    throw new Error('session not found');
  }
  const [detail] = await markInterruptedAwaitingAnswerSessions(
    [{ ...projectSessionDetail(row), imAttached }],
    { drizzle: db },
  );
  return detail;
}
