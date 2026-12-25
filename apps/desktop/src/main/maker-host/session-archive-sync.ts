import type { DbClient } from '../localDb/client/DbClient.js';
import { withSessionRouteLocks } from '../localDb/sessionRouteLock.js';

export interface ArchiveSessionRow {
  id: string;
  sdkSessionId: string;
  remoteHostId: string | null;
  status: 'active' | 'archived';
}

const SELECT = `SELECT id, sdk_session_id AS sdkSessionId, remote_host_id AS remoteHostId, status
  FROM sessions WHERE agent_kind = 'codex' AND sdk_session_id IS NOT NULL
  AND (agent_device_id IS NULL OR TRIM(agent_device_id) = '')
  AND status IN ('active', 'archived')`;

const NATIVE_RECHECK_MS = 60 * 60_000;
const TICK_MS = 60_000;

function nativeFailureReason(error: unknown) {
  if (!(error instanceof Error)) return 'unknown';
  if (error.name === 'AppServerRequestTimeoutError') return 'timeout';
  switch (error.message) {
    case 'Codex archive storage is unavailable': return 'storageUnavailable';
    case 'Codex history storage is unavailable': return 'invalidStoragePath';
    case 'Invalid Codex thread id': return 'invalidThreadId';
    case 'Codex archive history is unavailable': return 'invalidThreadOrPath';
    case 'Codex archive history storage is unavailable': return 'unknownBucket';
    case 'Codex thread is busy; archive sync deferred': return 'busy';
    case 'Codex archive state did not converge': return 'notConverged';
  }
  if (!('method' in error) || !('detail' in error) || typeof error.detail !== 'string') return 'unknown';
  const missing = /^no (?:archived )?rollout found for thread id [\w-]+$/i.test(error.detail);
  switch (error.method) {
    case 'thread/read': return missing ? 'readRolloutNotFound' : 'readFailed';
    case 'thread/archive':
    case 'thread/unarchive': return missing ? 'mutationRolloutNotFound' : 'mutationFailed';
    case 'thread/loaded/list': return 'discoveryFailed';
    default: return 'unknown';
  }
}

type FailureReason = ReturnType<typeof nativeFailureReason> | 'prepare' | 'reconcile' | 'release';
type FailureCounts = Partial<Record<FailureReason, number>>;

export async function prepareArchiveSessions(
  rows: ArchiveSessionRow[],
  getSession: (id: string) => {
    getStatus(): string; isTurnRunning(): boolean; closeIfIdle(): Promise<boolean>;
  } | undefined,
): Promise<boolean> {
  const live = rows.map(row => getSession(row.id))
    .filter((session): session is NonNullable<typeof session> => session !== undefined && session.getStatus() !== 'closed');
  if (live.some(session => session.isTurnRunning())) return false;
  if (rows.some(row => row.status === 'active')) return true;
  for (const session of live) if (!await session.closeIfIdle()) return false;
  return true;
}

export function createSessionArchiveSync(deps: {
  capture(): { client: Pick<DbClient, 'query'>; assertCurrent(): void };
  prepare(rows: ArchiveSessionRow[]): Promise<boolean>;
  canUseRemote(hostId: string): boolean;
  sync(input: { threadId: string; archived: boolean; remoteHostId?: string; assertCurrent(): void }): Promise<void>;
  release(): Promise<void>;
  warn(failures: number, reasons: FailureCounts): void;
}) {
  const applied = new Map<string, string>();
  const deferred = new Map<string, { signature: string; attempts: number; retryAt: number }>();
  let nativeCheckedAt = Number.NEGATIVE_INFINITY;
  let stopped = false;
  let pending = false;
  let running: Promise<void> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;

  async function reconcile(): Promise<void> {
    const startedAt = Date.now();
    const recheckNative = startedAt - nativeCheckedAt >= NATIVE_RECHECK_MS;
    const scope = deps.capture();
    const assertCurrent = () => {
      if (stopped) throw new Error('Archive sync stopped');
      scope.assertCurrent();
    };
    const rows = await scope.client.query<ArchiveSessionRow>(SELECT);
    assertCurrent();
    const groups = new Map<string, ArchiveSessionRow[]>();
    for (const row of rows) {
      const key = JSON.stringify([row.remoteHostId, row.sdkSessionId]);
      const group = groups.get(key) ?? [];
      group.push(row);
      groups.set(key, group);
    }
    for (const key of applied.keys()) if (!groups.has(key)) applied.delete(key);
    for (const key of deferred.keys()) if (!groups.has(key)) deferred.delete(key);
    let failures = 0;
    const reasons: FailureCounts = {};
    const defer = (key: string, signature: string) => {
      const previous = deferred.get(key);
      const attempts = previous?.signature === signature ? previous.attempts + 1 : 1;
      const delay = Math.min(TICK_MS * 2 ** (attempts - 1), NATIVE_RECHECK_MS);
      applied.delete(key);
      deferred.set(key, { signature, attempts, retryAt: Date.now() + delay });
    };
    for (const [key, group] of groups) {
      assertCurrent();
      const signature = JSON.stringify(group.map(row => [row.id, row.status]).sort());
      if (!recheckNative) {
        if (applied.get(key) === signature) continue;
        const backoff = deferred.get(key);
        if (backoff?.signature === signature && Date.now() < backoff.retryAt) continue;
      }
      const first = group[0]!;
      if (first.remoteHostId && !deps.canUseRemote(first.remoteHostId)) {
        applied.delete(key);
        continue;
      }
      let syncing = false;
      try {
        await withSessionRouteLocks(group.map(row => row.id), async () => {
          const current = await scope.client.query<ArchiveSessionRow>(
            `${SELECT} AND sdk_session_id = ? AND remote_host_id IS ?`,
            [first.sdkSessionId, first.remoteHostId],
          );
          assertCurrent();
          const currentSignature = JSON.stringify(current.map(row => [row.id, row.status]).sort());
          if (currentSignature !== signature) {
            if (current.length === 0) {
              applied.delete(key);
              deferred.delete(key);
            }
            return;
          }
          if (!await deps.prepare(current)) { defer(key, signature); return; }
          assertCurrent();
          syncing = true;
          await deps.sync({
            threadId: first.sdkSessionId,
            archived: current.every(row => row.status === 'archived'),
            ...(first.remoteHostId ? { remoteHostId: first.remoteHostId } : {}),
            assertCurrent,
          });
          assertCurrent();
          applied.set(key, signature);
          deferred.delete(key);
        });
      } catch (error) {
        assertCurrent();
        defer(key, signature);
        const reason = syncing ? nativeFailureReason(error) : 'prepare';
        reasons[reason] = (reasons[reason] ?? 0) + 1;
        failures++;
      }
    }
    if (recheckNative) nativeCheckedAt = startedAt;
    if (failures) deps.warn(failures, reasons);
  }

  function request(): Promise<void> {
    if (stopped) return Promise.resolve();
    pending = true;
    if (running) return running;
    if (timer) clearTimeout(timer);
    running = (async () => {
      do {
        pending = false;
        try { await reconcile(); } catch { if (!stopped) deps.warn(1, { reconcile: 1 }); }
      } while (pending && !stopped);
      try { await deps.release(); } catch { if (!stopped) deps.warn(1, { release: 1 }); }
    })().finally(() => {
      running = undefined;
      if (!stopped) {
        timer = setTimeout(() => { void request(); }, pending ? 0 : TICK_MS);
        timer.unref?.();
      }
    });
    return running;
  }
  return {
    request,
    stop() { stopped = true; if (timer) clearTimeout(timer); },
  };
}
