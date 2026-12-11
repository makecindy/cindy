import { and, asc, eq, gte, inArray, isNull, sql } from 'drizzle-orm';
import type { CurrentDbClientSnapshot } from '../localDb/client/current.js';
import { dailySessionUsage, messages, orcaWorkerCreationReservations, sessions } from '../localDb/schema.js';
import type { workerCapacitySnapshot } from './orcaWorkerCreationService.js';
import { PluginTaskError } from './pluginTaskError.js';

interface PluginTaskAccess {
  getCurrentDbClientSnapshot(): CurrentDbClientSnapshot | null;
  getTask(pluginId: string, taskId: string): Promise<{ taskId: string }>;
}

interface PluginTaskOpenDeps extends PluginTaskAccess {
  assertCallerCurrent(): void;
  presentMobileTask(pluginId: string, pageId: string, taskId: string): boolean;
  hasDesktopWindow(): boolean;
  openDesktopTask(taskId: string): void;
}

export async function openPluginTask(
  pluginId: string,
  request: { taskId: string; mobilePageId?: string },
  deps: PluginTaskOpenDeps,
) {
  const snapshot = deps.getCurrentDbClientSnapshot();
  const { taskId } = await deps.getTask(pluginId, request.taskId);
  deps.assertCallerCurrent();
  if (snapshot !== deps.getCurrentDbClientSnapshot()) throw new PluginTaskError('PERMISSION_DENIED', 'Account changed');
  if (request.mobilePageId) {
    if (!deps.presentMobileTask(pluginId, request.mobilePageId, taskId)) {
      throw new PluginTaskError('HOST_NOT_READY', 'Mobile plugin page is unavailable', true);
    }
  } else {
    if (!deps.hasDesktopWindow()) throw new PluginTaskError('HOST_NOT_READY', 'Main window is unavailable', true);
    deps.openDesktopTask(taskId);
  }
  return { opened: true, taskId };
}

type WorkerSessionRow = Pick<typeof sessions.$inferSelect,
  'createdAt' | 'activeTurnStartedAt' | 'lastTurnEndedAt' | 'totalTokenUsage' | 'totalCostCurrency' |
  'totalCostAmount' | 'totalCostIsApproximate' | 'permissionMode' | 'providerId' | 'fastMode'>;

type WorkspaceWorker = { session_id: string; status: string };
type WorkspaceView = { ok: true; workers: readonly WorkspaceWorker[]; workflow?: { workflow_id: string } | null };

interface PluginTaskTeamDeps<Workspace extends WorkspaceView> extends PluginTaskAccess {
  inputQueue: {
    ensureQueueRestored(taskId: string): Promise<unknown>;
    isQueueRestored(taskId: string): boolean;
    getQueueControlSnapshot(taskId: string): { pendingQueue: readonly unknown[] };
  };
  readWorkspace(taskId: string): Promise<Workspace | { ok: false }>;
  readWorkerCompletion(snapshot: CurrentDbClientSnapshot, sessionId: string, status: string): Promise<{
    row?: WorkerSessionRow;
    completedAt: number | null;
    status: string;
  }>;
  getSession(sessionId: string): {
    isTurnRunning(): boolean;
    getTurnControlSnapshot(): { pendingInteractionCount: number };
  } | null | undefined;
  readCapacity(occupiedSlots: number): ReturnType<typeof workerCapacitySnapshot>;
}

async function readPluginSessionDailyTokens(
  db: CurrentDbClientSnapshot['client']['drizzle'],
  sessionIds: readonly string[],
): Promise<Map<string, number>> {
  const uniqueIds = [...new Set(sessionIds.filter((id) => typeof id === 'string' && id.length > 0))];
  if (uniqueIds.length === 0) return new Map();
  const rows = await db
    .select({
      sessionId: dailySessionUsage.sessionId,
      tokens: sql<number>`COALESCE(SUM(${dailySessionUsage.tokens}), 0)`,
    })
    .from(dailySessionUsage)
    .where(inArray(dailySessionUsage.sessionId, uniqueIds))
    .groupBy(dailySessionUsage.sessionId);
  const totals = new Map<string, number>();
  for (const entry of rows) {
    const tokens = Number(entry.tokens);
    if (Number.isFinite(tokens) && tokens > 0) totals.set(entry.sessionId, tokens);
  }
  return totals;
}

export function resolvePluginSessionTokenUsage(
  sessionTotalTokens: number | null | undefined,
  dailySessionTokens: number | null | undefined,
): number | null {
  const recorded = typeof sessionTotalTokens === 'number' && Number.isFinite(sessionTotalTokens) && sessionTotalTokens > 0
    ? sessionTotalTokens : 0;
  const daily = typeof dailySessionTokens === 'number' && Number.isFinite(dailySessionTokens) && dailySessionTokens > 0
    ? dailySessionTokens : 0;
  const best = Math.max(recorded, daily);
  if (best > 0) return best;
  return typeof sessionTotalTokens === 'number' && Number.isFinite(sessionTotalTokens) ? sessionTotalTokens : null;
}

export async function getPluginTaskTeam<Workspace extends WorkspaceView>(
  pluginId: string,
  taskId: string,
  deps: PluginTaskTeamDeps<Workspace>,
) {
  const snapshot = deps.getCurrentDbClientSnapshot();
  if (!snapshot) throw new PluginTaskError('HOST_NOT_READY', 'Task storage unavailable', true);
  const assertAccountCurrent = () => {
    if (snapshot !== deps.getCurrentDbClientSnapshot()) throw new PluginTaskError('PERMISSION_DENIED', 'Account changed');
  };
  await deps.getTask(pluginId, taskId);
  await deps.inputQueue.ensureQueueRestored(taskId);
  if (!deps.inputQueue.isQueueRestored(taskId)) throw new PluginTaskError('HOST_NOT_READY', 'Task input queue is unavailable', true);
  assertAccountCurrent();
  await deps.getTask(pluginId, taskId);
  const team = await deps.readWorkspace(taskId);
  if (!team.ok) throw new PluginTaskError('HOST_NOT_READY', 'Collaboration state unavailable', true);
  const db = snapshot.client.drizzle;
  const dailyTokensBySession = await readPluginSessionDailyTokens(db, [taskId, ...team.workers.map((worker) => worker.session_id)]);
  const workers = await Promise.all(team.workers.map(async (worker) => {
    const { row, completedAt, status } = await deps.readWorkerCompletion(snapshot, worker.session_id, worker.status);
    const [firstInput] = await db.select({ at: messages.createdAt }).from(messages)
      .where(and(eq(messages.sessionId, worker.session_id), eq(messages.role, 'user'), isNull(messages.rewindAt)))
      .orderBy(asc(messages.createdAt)).limit(1);
    const [firstActivity] = await db.select({ at: messages.createdAt }).from(messages)
      .where(and(eq(messages.sessionId, worker.session_id), inArray(messages.role, ['assistant', 'thinking', 'tool_use']),
        gte(messages.createdAt, firstInput?.at ?? row?.createdAt ?? 0), isNull(messages.rewindAt)))
      .orderBy(asc(messages.createdAt)).limit(1);
    const costUSD = row?.totalCostCurrency === 'USD' && row.totalCostAmount > 0 ? row.totalCostAmount : null;
    return {
      ...worker,
      acceptedAt: firstInput?.at,
      startedAt: firstActivity?.at,
      timingBasis: 'host-message-window',
      createdAt: row?.createdAt,
      lastTurnStartedAt: row?.activeTurnStartedAt,
      lastTurnEndedAt: row?.lastTurnEndedAt,
      waitingForUser: !!deps.getSession(worker.session_id)?.getTurnControlSnapshot().pendingInteractionCount,
      usage: {
        scope: 'session-total',
        tokens: resolvePluginSessionTokenUsage(row?.totalTokenUsage, dailyTokensBySession.get(worker.session_id)),
        costUSD,
        approximate: row?.totalCostIsApproximate ?? false,
        reason: costUSD === null ? 'No confirmed USD cost; subscription value and other currencies are not a bill' : null,
      },
      status,
      permissionMode: row?.permissionMode,
      providerId: row?.providerId,
      fastMode: row?.fastMode,
      completedAt,
    };
  }));
  assertAccountCurrent();
  await deps.getTask(pluginId, taskId);
  const [leadRow] = await db.select({
    totalTokenUsage: sessions.totalTokenUsage,
    totalCostCurrency: sessions.totalCostCurrency,
    totalCostAmount: sessions.totalCostAmount,
    totalCostIsApproximate: sessions.totalCostIsApproximate,
  }).from(sessions).where(eq(sessions.id, taskId)).limit(1);
  const reservations = team.workflow ? await db.select({ id: orcaWorkerCreationReservations.id }).from(orcaWorkerCreationReservations)
    .where(and(eq(orcaWorkerCreationReservations.teamId, team.workflow.workflow_id), gte(orcaWorkerCreationReservations.expiresAt, Date.now()))) : [];
  assertAccountCurrent();
  await deps.getTask(pluginId, taskId);
  const live = deps.getSession(taskId);
  return {
    ...team,
    capacity: { ...deps.readCapacity(workers.length + reservations.length), advisory: true },
    coordinatorUsage: {
      scope: 'session-total',
      tokens: resolvePluginSessionTokenUsage(leadRow?.totalTokenUsage, dailyTokensBySession.get(taskId)),
      costUSD: leadRow?.totalCostCurrency === 'USD' && leadRow.totalCostAmount > 0 ? leadRow.totalCostAmount : null,
      approximate: leadRow?.totalCostIsApproximate ?? false,
    },
    workers,
    waitingForUser: !!live && live.getTurnControlSnapshot().pendingInteractionCount > 0,
    leadWorking: (!!live && (live.isTurnRunning() || live.getTurnControlSnapshot().pendingInteractionCount > 0)) ||
      deps.inputQueue.getQueueControlSnapshot(taskId).pendingQueue.length > 0,
  };
}
