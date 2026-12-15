import { and, asc, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { getSessionListActivityAt, type SessionRightStatus } from '@cindy/maker-shared/session-activity';
import { isAppSessionBoundaryPending, peekCommittedAppSession } from '../appSessionState.js';
import { getCurrentDbClientSnapshot, type CurrentDbClientSnapshot } from '../localDb/client/current.js';
import { botSessionLinks, orcaTeams, orcaWorkers, sessions } from '../localDb/schema.js';
import { ordinaryTaskSourceFilter, pluginObservableSessionFilter, pluginSessionStatusFilter, selectVisiblePluginSessionStatusIds } from '../localDb/sessionVisibility.js';
import { scheduleUnreadSessionStatus } from '../scheduler-host/scheduleUnread.js';
import { listRecentWorkdirs } from '../localDb/ipc/recentWorkdirsCore.js';
import { dbToMakerEngineKind } from '../../shared/agentKindConversion.js';
import { projectKeyComparisonKey } from '../../shared/projectKeys.js';
import type { PluginObserveTask, PluginObserveTaskStatus, PluginSessionStatus } from '../../shared/pluginObserve.js';
import { getAgentIslandService } from '../agent-island/current.js';
import { createCanonicalSessionRightStatusBatchReader, type PersistedSidebarActivityFacts, type ReadSessionActivityFlags } from './sessionActivityProjection.js';

const MAX_PROJECT_TASKS = 200;
const MAX_DEVICE_TASKS = 100;

export interface DeviceObserveTask {
  id: string;
  title: string;
  agentKind: string;
  status: PluginObserveTaskStatus;
  lastActivityAt: number;
  startedAt: number | null;
}
const projectKey = (dir: string) => projectKeyComparisonKey(`local:${dir}`, process.platform);

const visibleTask = and(
  pluginObservableSessionFilter(),
  eq(sessions.workspaceKind, 'project'),
  isNull(sessions.remoteHostId),
);

const activityFacts = {
  status: sessions.status,
  title: sessions.title,
  source: sessions.source,
  remoteHostId: sessions.remoteHostId,
  startedAt: sessions.activeTurnStartedAt,
  endedAt: sessions.lastTurnEndedAt,
  clearedAt: sessions.clearedAt,
  hiddenAt: sessions.hiddenAt,
};

function captureObserveRead() {
  const snapshot = getCurrentDbClientSnapshot();
  if (!snapshot) throw new Error('HOST_NOT_READY');
  const generation = peekCommittedAppSession()?.generation ?? 0;
  const assertCurrent = () => {
    if (getCurrentDbClientSnapshot() !== snapshot || isAppSessionBoundaryPending()
      || (peekCommittedAppSession()?.generation ?? 0) !== generation) throw new Error('PERMISSION_DENIED');
  };
  assertCurrent();
  return { snapshot, db: snapshot.client.drizzle, assertCurrent };
}

async function registeredProjectKey(snapshot: CurrentDbClientSnapshot, project: string): Promise<string> {
  const key = projectKey(project);
  const registered = (await listRecentWorkdirs(snapshot.client)).some((row) => row.exists && projectKey(row.path) === key);
  if (!key || !registered) throw new Error('TARGET_UNAVAILABLE');
  return key;
}

function withWorkerAttention(own: SessionRightStatus, workers: SessionRightStatus[]): SessionRightStatus {
  if (own === 'error' || workers.includes('error')) return 'error';
  if (own === 'awaiting' || workers.includes('awaiting')) return 'awaiting';
  return own;
}

async function readObserveStatuses(
  { db, assertCurrent }: ReturnType<typeof captureObserveRead>,
  matched: Array<PersistedSidebarActivityFacts & Pick<typeof sessions.$inferSelect, 'id' | 'orcaRole'>>,
  readLive?: ReadSessionActivityFlags,
): Promise<Map<string, PluginObserveTaskStatus>> {
  assertCurrent();
  const statuses = new Map<string, PluginObserveTaskStatus>();
  if (matched.length === 0) return statuses;
  const leadIds = matched.filter((row) => row.orcaRole === 'lead').map((row) => row.id);
  const workers = leadIds.length === 0 ? [] : await db
    .select({ ...activityFacts, id: sessions.id, leadSessionId: orcaTeams.leadSessionId })
    .from(orcaWorkers)
    .innerJoin(orcaTeams, eq(orcaTeams.id, orcaWorkers.teamId))
    .innerJoin(sessions, eq(sessions.id, orcaWorkers.sessionId))
    .where(and(
      inArray(orcaTeams.leadSessionId, leadIds),
      eq(orcaTeams.status, 'active'),
      isNull(orcaWorkers.executionDeviceId),
      eq(sessions.status, 'active'),
    ));
  assertCurrent();
  const persisted = new Map<string, PersistedSidebarActivityFacts>([...matched, ...workers].map((row) => [row.id, row]));
  const projectStatus = createCanonicalSessionRightStatusBatchReader(persisted, db, readLive);
  const readStatus = (id: string) => {
    assertCurrent();
    return projectStatus(id);
  };
  const workerStatuses = new Map<string, SessionRightStatus[]>();
  for (const worker of workers) {
    const list = workerStatuses.get(worker.leadSessionId) ?? [];
    list.push(await readStatus(worker.id));
    workerStatuses.set(worker.leadSessionId, list);
  }
  for (const row of matched) {
    const status = withWorkerAttention(await readStatus(row.id), workerStatuses.get(row.id) ?? []);
    statuses.set(row.id, status === 'time' ? 'idle' : status);
  }
  return statuses;
}

export async function listPluginObserveTasks(project: string): Promise<PluginObserveTask[]> {
  const read = captureObserveRead();
  const { snapshot, db, assertCurrent } = read;
  const key = await registeredProjectKey(snapshot, project);
  assertCurrent();
  const rows = await db
    .select({
      ...activityFacts,
      id: sessions.id,
      agentKind: sessions.agentKind,
      orcaRole: sessions.orcaRole,
      workingDir: sessions.workingDir,
      lastActivityAt: sessions.lastActivityAt,
      userSendAt: sessions.userSendAt,
      updatedAt: sessions.updatedAt,
    })
    .from(sessions)
    .leftJoin(botSessionLinks, eq(botSessionLinks.sessionId, sessions.id))
    .where(visibleTask);
  const matched = rows
    .filter((row) => row.workingDir !== null && projectKey(row.workingDir) === key)
    .sort((a, b) => getSessionListActivityAt(b) - getSessionListActivityAt(a))
    .slice(0, MAX_PROJECT_TASKS);
  const statuses = await readObserveStatuses(read, matched);
  assertCurrent();
  return matched.map(row => ({
    id: row.id,
    title: row.title,
    agentKind: row.agentKind,
    archived: row.status === 'archived',
    status: statuses.get(row.id)!,
    lastActivityAt: getSessionListActivityAt(row),
  }));
}

export async function listPluginSessionStatuses(
  ids: string[], delivery: 'local' | 'device-link' = 'local', readLive?: ReadSessionActivityFlags,
): Promise<PluginSessionStatus[]> {
  const read = captureObserveRead();
  const { db, assertCurrent } = read;
  if (ids.length === 0) return [];
  const requested = [...new Set(ids)];
  const rows = await db.select({ ...activityFacts, id: sessions.id, orcaRole: sessions.orcaRole, scheduleUnread: scheduleUnreadSessionStatus })
    .from(sessions)
    .leftJoin(botSessionLinks, eq(botSessionLinks.sessionId, sessions.id))
    .where(pluginSessionStatusFilter(requested));
  const statuses = await readObserveStatuses(read, rows, readLive);
  assertCurrent();
  const result = requested.flatMap(id => {
    const status = statuses.get(id);
    return status ? [{ id, status }] : [];
  });
  if (delivery === 'device-link' || result.length === 0) return result;
  const visible = await selectVisiblePluginSessionStatusIds(db, [...statuses.keys()]);
  assertCurrent();
  const visibleIds = new Set(visible.map(row => row.id));
  return result.filter(row => visibleIds.has(row.id));
}

export async function assertPluginObservableTask(taskId: string): Promise<void> {
  const snapshot = getCurrentDbClientSnapshot();
  if (!snapshot) throw new Error('HOST_NOT_READY');
  const [row] = await snapshot.client.drizzle
    .select({ workingDir: sessions.workingDir })
    .from(sessions)
    .leftJoin(botSessionLinks, eq(botSessionLinks.sessionId, sessions.id))
    .where(and(eq(sessions.id, taskId), visibleTask))
    .limit(1);
  if (!row?.workingDir) throw new Error('TARGET_UNAVAILABLE');
  await registeredProjectKey(snapshot, row.workingDir);
  if (getCurrentDbClientSnapshot() !== snapshot) throw new Error('PERMISSION_DENIED');
}

const deviceTask = and(
  pluginObservableSessionFilter(),
  ordinaryTaskSourceFilter(),
  eq(sessions.status, 'active'),
  isNull(sessions.remoteHostId),
  isNull(sessions.agentDeviceId),
);

export async function listDeviceObserveTasks(): Promise<DeviceObserveTask[]> {
  const read = captureObserveRead();
  const { db, assertCurrent } = read;
  const matched = await db
    .select({
      ...activityFacts,
      id: sessions.id,
      agentKind: sessions.agentKind,
      orcaRole: sessions.orcaRole,
      lastActivityAt: sessions.lastActivityAt,
      userSendAt: sessions.userSendAt,
      updatedAt: sessions.updatedAt,
    })
    .from(sessions)
    .leftJoin(botSessionLinks, eq(botSessionLinks.sessionId, sessions.id))
    .where(deviceTask)
    .orderBy(desc(sql`coalesce(${sessions.lastActivityAt}, ${sessions.userSendAt}, ${sessions.updatedAt})`), asc(sessions.id))
    .limit(MAX_DEVICE_TASKS);
  const statuses = await readObserveStatuses(read, matched);
  assertCurrent();
  const island = getAgentIslandService();
  return matched.map((row) => {
    const status = statuses.get(row.id)!;
    const startedAt = status === 'running'
      ? (island?.getSessionActivitySnapshot?.(row.id)?.startedAtMs ?? row.startedAt ?? null)
      : null;
    return {
      id: row.id,
      title: row.title ?? '',
      agentKind: dbToMakerEngineKind(row.agentKind),
      status,
      lastActivityAt: getSessionListActivityAt(row),
      startedAt,
    };
  });
}

export async function assertDeviceObservableTask(taskId: string): Promise<void> {
  const { db, assertCurrent } = captureObserveRead();
  const [row] = await db
    .select({ id: sessions.id })
    .from(sessions)
    .leftJoin(botSessionLinks, eq(botSessionLinks.sessionId, sessions.id))
    .where(and(eq(sessions.id, taskId), deviceTask))
    .limit(1);
  assertCurrent();
  if (!row) throw new Error('TARGET_UNAVAILABLE');
}
