import { and, desc, eq, gt, inArray, isNotNull, isNull, ne, sql } from 'drizzle-orm';
import { createId } from '@paralleldrive/cuid2';
import { orcaWorkerSessionTitle } from '@cindy/maker-shared/orca-team';
import type { OrcaRemotePendingReport } from '../../shared/orcaRemoteWorker.js';
import { parseOrcaRemoteLead } from '../../shared/orcaRemoteWorker.js';
import type { OrcaStructuredWorkerReport } from '@cindy/orca-workflow';
import { ORCA_WORKER_REPORT_STATES } from '@cindy/orca-workflow';
import type { OrcaWorkerPermissionMode } from '../../shared/orca-worker-permission-mode.js';

import type { DbClient } from './client/DbClient.js';
import { dbToMakerEngineKind } from '../../shared/agentKindConversion.js';
import { orcaWorkerModelSessionIds, type OrcaRemoteWorkerModelIdentity } from '@cindy/device-link';
import { projectSessionRuntimeFields } from './mapper.js';
import { getDbClient, getCurrentDbClientSnapshot, type CurrentDbClientSnapshot } from './client/current.js';
import type { OrcaRemoteWorkerProxySessionSeed } from './client/tx/types.js';
import { botProfiles, botSessionLinks, orcaWorkers, orcaTeams, orcaWorkerCreationReservations, orcaRemoteOpens, sessions } from './schema.js';
import { createLogger } from '../logger.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { withSessionRouteLock, withSessionRouteLocks } from './sessionRouteLock.js';
import { cleanupSessionRuntimeForTerminalStatus } from './sessionRuntimeCleanup.js';

const log = createLogger('orca-team-store');

interface OrcaTeamStoreOutput {
  broadcastSessionPatch(sessionId: string, patch: Record<string, unknown>): void;
  compactSessionToolResults(input: { client: DbClient; sessionId: string }): Promise<void>;
}

let output: OrcaTeamStoreOutput | undefined;
export function bindOrcaTeamStoreOutput(ports: OrcaTeamStoreOutput): void {
  output = ports;
}


export type OrcaRole = 'lead' | 'worker';
export type OrcaTeamStatus = 'active' | 'completed' | 'cancelled' | 'failed';
export type MakerAgentKind = 'claude-code' | 'codex' | 'pi';

// Worker 状态枚举与 "占用槽位" 判定下沉到 renderer-safe 模块,
// 让 main (本文件) 与 renderer (useWorkers) 共享同一份算法, 避免 F6 那种
// "前后端各写一份 status filter → 漂移" 的复发。
import {
  ACTIVE_WORKER_STATUSES,
  isActiveWorkerStatus,
  type OrcaWorkerStatus,
} from '../../shared/orca-worker-status.js';
export { ACTIVE_WORKER_STATUSES, isActiveWorkerStatus, type OrcaWorkerStatus };

export interface OrcaTeamRecord {
  id: string;
  leadSessionId: string;
  status: OrcaTeamStatus;
  /** 团队创建时显式指定的 Worker 权限；null = 未显式选择。 */
  workerPermissionMode: OrcaWorkerPermissionMode | null;
  completedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface OrcaWorkerBotIdentity {
  id: string;
  name: string;
  avatar: string;
  avatarColor: string;
}

export interface OrcaWorkerRecord {
  id: string;
  teamId: string;
  leadSessionId: string;
  sessionId: string;
  status: OrcaWorkerStatus;
  label: string | null;
  worktreeBranch: string | null;
  role: string;
  focused: boolean;
  idleSince: string | null;
  /** 最新一份结构化回报；null = 从未结构化回报（旧自由文本路径）。 */
  latestReport: OrcaStructuredWorkerReport | null;
  createdAt: string;
  updatedAt: string;
  /** Companion identity when this Worker is backed by a teammate (`bot_session_links.role = 'collab'`). */
  bot?: OrcaWorkerBotIdentity;
  session: {
    id: string;
    title: string;
    /** 'acp' = 插件引擎 Worker(docs/plans/acp-plugin-bridge.md)。 */
    agentKind: MakerAgentKind | 'acp';
    workingDir: string;
    model: string;
    effort: string;
    permissionMode: string;
    fastMode: boolean | 'ultrafast';
    sdkSessionId?: string;
    /** Worker 的 Agent 在另一台电脑或分享上运行(远程供应商)；null = 任务所在电脑。旧端缺省。 */
    agentDeviceId?: string | null;
    /** 模型来源；插件引擎为 acp-plugin:<插件>:<引擎>。旧端缺省。 */
    providerId?: string;
    /** 当前会话仍由智能路由托管时的显示名称。 */
    modelGroupRouteName?: string;
  };
  /** Display-only effective runtime identity, absent for older peers. */
  modelIdentity?: OrcaRemoteWorkerModelIdentity;
  /**
   * Worker 在同账号另一台电脑运行时的运行设备与那台上的真实任务 id；缺省 = 本机 Worker。
   * 此时 sessionId / session 指本机不跑 Agent 的代理任务行。
   */
  executionDevice?: {
    deviceId: string;
    remoteSessionId: string;
    /** 以下为运行期投影(本机轮询所得)，未装配宿主时缺省。 */
    deviceName?: string;
    reachable?: boolean;
    /** 运行设备上的工作目录；尚未读到时缺省。 */
    workingDir?: string;
  };
}

/** 远端 Worker 的运行期状态由宿主注入(轮询所得)，读模型投影时附带，不落库。 */
type RemoteWorkerStatusProvider = (
  proxySessionId: string,
  deviceId: string,
) => {
  deviceName: string;
  reachable: boolean;
  workingDir?: string;
  modelIdentity?: OrcaRemoteWorkerModelIdentity;
  bot?: OrcaWorkerBotIdentity;
};

let remoteWorkerStatusProvider: RemoteWorkerStatusProvider | null = null;

export function setRemoteWorkerStatusProvider(provider: RemoteWorkerStatusProvider | null): void {
  remoteWorkerStatusProvider = provider;
}

export interface OrcaWorkerLinkRecord {
  workerId: string;
  teamId: string;
  workerSessionId: string;
  leadSessionId: string;
  leadSession: {
    sessionId: string;
    agentKind: MakerAgentKind;
    workingDir: string;
    model: string;
    providerId?: string | null;
    effort: string;
    permissionMode: string;
    fastMode: boolean | 'ultrafast';
    sdkSessionId?: string;
    title: string;
    /** SSH 远端 lead 的 host id;bridge rehydrate 必须带回 createSession。 */
    remoteHostId?: string | null;
  };
}

export type OrcaWorkerCreationReservationResult =
  | { ok: true; occupiedSlotsBefore: number }
  | { ok: false; errorCode: 'DUPLICATE_LABEL' | 'WORKER_CREATION_IN_PROGRESS' | 'WORKER_LIMIT_HARD_EXCEEDED' };

export async function reserveWorkerCreation(input: {
  reservationId: string;
  teamId: string;
  label: string;
  hardLimit: number;
  leaseMs: number;
}): Promise<OrcaWorkerCreationReservationResult> {
  const now = Date.now();
  return getDbClient().tx('orca.reserveWorkerCreation', {
    ...input,
    label: input.label.toLowerCase(),
    now,
    expiresAt: now + input.leaseMs,
  });
}

export async function renewWorkerCreationReservation(
  reservationId: string,
  leaseMs: number,
): Promise<boolean> {
  const now = Date.now();
  return getDbClient().tx('orca.renewWorkerCreationReservation', {
    reservationId,
    now,
    expiresAt: now + leaseMs,
  });
}

export async function releaseWorkerCreationReservation(reservationId: string): Promise<void> {
  await getDbClient().tx('orca.releaseWorkerCreationReservation', { reservationId });
}

export async function createOrGetTeamForLead(input: {
  id?: string;
  leadSessionId: string;
  status?: OrcaTeamStatus;
}): Promise<OrcaTeamRecord> {
  const existing = await getTeamByLeadSession(input.leadSessionId);
  if (existing) {
    await setSessionOrcaRole(input.leadSessionId, 'lead');
    return existing;
  }

  const db = getDbClient().drizzle;
  const now = Date.now();
  const id = input.id ?? createId();
  await db.insert(orcaTeams).values({
    id,
    leadSessionId: input.leadSessionId,
    status: input.status ?? 'active',
    completedAt: null,
    createdAt: now,
    updatedAt: now,
  });
  await setSessionOrcaRole(input.leadSessionId, 'lead');
  const created = await getTeamByLeadSession(input.leadSessionId);
  if (!created) throwIpcError('INTERNAL', `Orca team ${id} was not found after create`);
  return created;
}

export async function getTeamByLeadSession(
  leadSessionId: string,
): Promise<OrcaTeamRecord | null> {
  const db = getDbClient().drizzle;
  const [row] = await db
    .select()
    .from(orcaTeams)
    .where(eq(orcaTeams.leadSessionId, leadSessionId))
    .limit(1);
  return row ? teamToRecord(row) : null;
}

/**
 * F-COLLAB: 查找指定 lead session 当前 active 的 team。
 * DB 层 partial unique 约束可能因历史 migration / drift 暂时缺失,因此这里仍做 read-time dedup:
 * 同一 lead 如果出现多个 active team,保留最新一条,其余标记为 cancelled。
 */
export async function getActiveTeamByLead(
  leadSessionId: string,
): Promise<OrcaTeamRecord | null> {
  const db = getDbClient().drizzle;
  const rows = await db
    .select()
    .from(orcaTeams)
    .where(
      and(eq(orcaTeams.leadSessionId, leadSessionId), eq(orcaTeams.status, 'active')),
    )
    .orderBy(desc(orcaTeams.updatedAt), desc(orcaTeams.createdAt));

  const latest = rows[0];
  if (!latest) return null;

  // 罕见: 同一 lead 出现多个 active team(partial unique 约束缺失 / drift 时)。
  // 高频路径(0 或 1 个 team)走上面的纯 async select, 不付 worker 事务开销;
  // 只有真出现重复时才走原子的 cancelStaleTeams 兜底, 取消除 latest 外的全部。
  // (DbClient.drizzle 是 worker-thread 异步代理, 不支持同步 db.transaction —
  //  需要原子性的多语句写必须走命名事务, 见 client/tx/types.ts。)
  if (rows.length > 1) {
    await getDbClient().tx('orca.cancelStaleTeams', {
      leadSessionId,
      keepTeamId: latest.id,
      now: Date.now(),
    });
    log.warn('cancelled stale duplicate active orca teams', {
      leadSessionId,
      keptTeamId: latest.id,
      staleTeamIds: rows.slice(1).map((team) => team.id),
    });
  }

  return teamToRecord(latest);
}

/**
 * #3555:判定 active team 是否为「初始化被进程退出打断」遗留的孤儿。
 * 判据取最保守的一档:该 team 从未挂上任何 worker 行(任意状态,含归档——
 * 全员归档的 team 是用户可继续 create_worker 的合法状态,不算孤儿),且没有
 * 仍在租期内的创建 reservation(有则说明另一进程正在为它建 worker)。两条都
 * 满足的 team 不可能承载任何用户状态,调用方可安全按 failed 收口重新启用。
 */
/** #3555 review:太年轻的 team 视为「可能仍在别处初始化」,不判孤儿。 */
const ORPHAN_TEAM_MIN_AGE_MS = 60_000;

export async function isOrphanedTeamInit(teamId: string): Promise<boolean> {
  const db = getDbClient().drizzle;
  // 并发初始化兜底(同进程窗口已由 lifecycle 的 in-flight 集合覆盖,这里
  // 挡住其余场景):创建后不足 ORPHAN_TEAM_MIN_AGE_MS 的 team 不判孤儿——
  // 进程中断遗留的孤儿在用户重启重试时天然老于该地板,收敛性不受影响。
  const [team] = await db
    .select({ createdAt: orcaTeams.createdAt })
    .from(orcaTeams)
    .where(eq(orcaTeams.id, teamId))
    .limit(1);
  if (!team) return false;
  if (Date.now() - team.createdAt < ORPHAN_TEAM_MIN_AGE_MS) return false;
  const [worker] = await db
    .select({ id: orcaWorkers.id })
    .from(orcaWorkers)
    .where(eq(orcaWorkers.teamId, teamId))
    .limit(1);
  if (worker) return false;
  const [reservation] = await db
    .select({ id: orcaWorkerCreationReservations.id })
    .from(orcaWorkerCreationReservations)
    .where(
      and(
        eq(orcaWorkerCreationReservations.teamId, teamId),
        gt(orcaWorkerCreationReservations.expiresAt, Date.now()),
      ),
    )
    .limit(1);
  return !reservation;
}

/**
 * F-COLLAB: 直接插入新的 active team。
 * 跟 createOrGetTeamForLead 不同 — 不查 existing,任何已有的同 lead team
 * 必须先被显式 markTeamEnded(completed/cancelled/failed)。调用方 (OrcaLifecycleService)
 * 已先用 getActiveTeamByLead 做 read-time dedup；DB partial unique 索引只是兜底并发插入。
 */
export async function createActiveTeam(input: {
  id?: string;
  leadSessionId: string;
  workerPermissionMode?: OrcaWorkerPermissionMode | null;
}): Promise<OrcaTeamRecord> {
  const db = getDbClient().drizzle;
  const now = Date.now();
  const id = input.id ?? createId();
  await withSessionRouteLock(input.leadSessionId, async () => {
    if (getDbClient().drizzle !== db) throwIpcError('PRECONDITION_FAILED', 'Session owner changed');
    const [closed] = await db.select({ id: sessions.id }).from(sessions).where(and(
      eq(sessions.id, input.leadSessionId), eq(sessions.source, 'side-chat'), ne(sessions.status, 'active'),
    )).limit(1);
    if (closed) throwIpcError('PRECONDITION_FAILED', 'Follow-up is no longer active');
    await db.insert(orcaTeams).values({
      id,
      leadSessionId: input.leadSessionId,
      status: 'active',
      workerPermissionMode: input.workerPermissionMode ?? null,
      completedAt: null,
      createdAt: now,
      updatedAt: now,
    });
  });
  const created = await getTeamById(id);
  if (!created) throwIpcError('INTERNAL', `Orca team ${id} not found after create`);
  return created;
}

/**
 * 记录团队创建时显式指定的 Worker 权限。null 清除显式选择（回到按 Lead 与偏好解析）。
 * 只改这一个字段，不动 updatedAt，避免影响按更新时间排序的团队列表。
 */
export async function setTeamWorkerPermissionMode(
  teamId: string,
  mode: OrcaWorkerPermissionMode | null,
): Promise<void> {
  await getDbClient().drizzle
    .update(orcaTeams)
    .set({ workerPermissionMode: mode })
    .where(eq(orcaTeams.id, teamId));
}

/**
 * F-COLLAB: 把 team 标记为终态(completed / cancelled / failed)+ 写 completedAt。
 * 终态后 partial unique 不再限制,同一 lead 可以再开新 active team。
 */
export async function markTeamEnded(
  teamId: string,
  status: 'completed' | 'cancelled' | 'failed',
): Promise<void> {
  const db = getDbClient().drizzle;
  const now = Date.now();
  await db
    .update(orcaTeams)
    .set({ status, completedAt: now, updatedAt: now })
    .where(eq(orcaTeams.id, teamId));
}

/**
 * F-COLLAB: 关闭协同时把所有相关 Worker session 标 archived。
 * sessions.status='archived' 让 sidebar 自然隐藏(其他列表 / 历史搜索仍可查到)。
 * orca_role 字段保留 'worker' 不动 — 历史上下文识别需要它。
 */
export async function archiveWorkersByTeam(teamId: string, beforeMutation?: () => Promise<void>): Promise<string[]> {
  const client = getDbClient();
  const candidateIds = await listActiveWorkerSessionIdsForTeam(teamId);
  const updatedIds = await withSessionRouteLocks(candidateIds, async () => {
    await beforeMutation?.();
    const ids = await client.tx('orca.archiveWorkersByTeam', {
      teamId,
      sessionIds: candidateIds,
      now: Date.now(),
    });
    for (const id of ids) cleanupSessionRuntimeForTerminalStatus(id, 'archived');
    return ids;
  });
  for (const id of updatedIds) {
    output?.broadcastSessionPatch(id, { status: 'archived' });
    void output?.compactSessionToolResults({ client, sessionId: id });
  }
  return updatedIds;
}

/**
 * F-COLLAB: 把 team 下所有 worker rows 标记终态 status。
 * 不区分单个 worker 当时是 idle 还是 running — 调用方负责按需选 'done' / 'cancelled'。
 */
export async function markWorkersStatusByTeam(
  teamId: string,
  status: OrcaWorkerStatus,
): Promise<void> {
  const db = getDbClient().drizzle;
  const now = Date.now();
  await db
    .update(orcaWorkers)
    .set({ status, updatedAt: now })
    .where(eq(orcaWorkers.teamId, teamId));
}

/**
 * F-COLLAB 兜底:把一个「已无 active team」的 lead 名下、属于非 active team 的 orphaned worker
 * 收敛干净 —— worker session 归档(status='archived',orca_role 保留 'worker' 作历史识别),
 * 对应 orca_workers 收敛 'done'。
 *
 * 服务 disableOrcaInternal 的 no-team 兜底分支:如果上一次关闭在 archiveWorkersByTeam 之前被
 * 打断,team 已非 active 但 worker session 仍停在 status='active' + orca_role='worker' —— 既被
 * sidebar 的 worker 过滤隐藏,又因为 listWorkersByLead 只看 active team 而无法触达。这里按
 * 「该 lead 的全部非 active team」补齐归档。返回本次新归档的 worker session id 列表。
 */
export async function reconcileInactiveTeamWorkersForLead(
  leadSessionId: string,
  beforeMutation?: () => Promise<void>,
): Promise<string[]> {
  const client = getDbClient();
  const candidateIds = await listActiveWorkerSessionIdsForInactiveTeams(leadSessionId);
  const updatedIds = await withSessionRouteLocks(candidateIds, async () => {
    await beforeMutation?.();
    const ids = await client.tx('orca.reconcileInactiveTeamWorkersForLead', {
      leadSessionId,
      sessionIds: candidateIds,
      now: Date.now(),
    });
    for (const id of ids) cleanupSessionRuntimeForTerminalStatus(id, 'archived');
    return ids;
  });
  for (const id of updatedIds) {
    output?.broadcastSessionPatch(id, { status: 'archived' });
    void output?.compactSessionToolResults({ client, sessionId: id });
  }
  return updatedIds;
}

export async function getTeamByWorkerSession(
  workerSessionId: string,
): Promise<OrcaTeamRecord | null> {
  const db = getDbClient().drizzle;
  const [row] = await db
    .select({ team: orcaTeams })
    .from(orcaWorkers)
    .innerJoin(orcaTeams, eq(orcaTeams.id, orcaWorkers.teamId))
    .where(eq(orcaWorkers.sessionId, workerSessionId))
    .limit(1);
  return row ? teamToRecord(row.team) : null;
}

export async function addOrUpdateWorker(input: {
  id: string;
  teamId?: string;
  leadSessionId?: string;
  sessionId: string;
  status?: OrcaWorkerStatus;
  label?: string | null;
  worktreeBranch?: string | null;
  role?: string;
  focused?: boolean;
  idleSince?: number | null;
}): Promise<OrcaWorkerRecord> {
  const team =
    input.teamId
      ? await getTeamById(input.teamId)
      : input.leadSessionId
        ? await createOrGetTeamForLead({ leadSessionId: input.leadSessionId })
        : null;
  if (!team) {
    throwIpcError('INVALID_PARAMS', 'teamId or leadSessionId is required to add an Orca worker');
  }

  const now = Date.now();

  // clear-focus + select + upsert 需要原子性 —— DbClient.drizzle 是 worker-thread
  // 异步代理, 不支持同步 db.transaction, 故走命名事务在 worker 内一个事务里执行。
  // 可选字段为 undefined 表示 "保留 existing 当前值", 与原 drizzle 写法语义一致。
  await getDbClient().tx('orca.upsertWorker', {
    id: input.id,
    teamId: team.id,
    sessionId: input.sessionId,
    status: input.status,
    label: input.label?.toLowerCase() ?? input.label,
    worktreeBranch: input.worktreeBranch,
    role: input.role,
    focused: input.focused,
    idleSince: input.idleSince,
    now,
  });
  await setSessionOrcaRole(input.sessionId, 'worker');
  const workers = await listWorkersByLead(team.leadSessionId);
  const worker = workers.find((w) => w.id === input.id || w.sessionId === input.sessionId);
  if (!worker) throwIpcError('INTERNAL', `Orca worker ${input.id} was not found after save`);
  return worker;
}

/** Worker label 唯一性由 uniq_orca_workers_team_label 保证；约束错误翻译成稳定业务码。 */
function isWorkerLabelConstraintError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return err.message.includes('uniq_orca_workers_team_label');
}

export type OrcaWorkerIdentityUpdateResult =
  | { ok: true }
  | { ok: false; errorCode: 'NOT_FOUND' | 'DUPLICATE_LABEL' };

/**
 * 更新 worker 的 role/label；当 worker session 的标题仍是「上一个生成标题」时同步改写。
 *
 * 标题同步只认 `Worker · role · label` 这一生成形态：用户自定义/重命名过的标题保持不动。
 * label 唯一性由 `uniq_orca_workers_team_label` 在 UPDATE 时最终把关；已归档／已删除任务的 Worker
 * 先让出同名 label（改成带自身 id 的唯一值），所以只会与仍在团队里的 Worker 冲突。
 */
export async function updateWorkerIdentity(input: {
  workerId: string;
  role: string;
  label: string | null;
  previousRole: string;
  previousLabel: string | null;
}): Promise<OrcaWorkerIdentityUpdateResult> {
  const db = getDbClient().drizzle;
  const now = Date.now();
  const [existing] = await db
    .select({ id: orcaWorkers.id, sessionId: orcaWorkers.sessionId, teamId: orcaWorkers.teamId })
    .from(orcaWorkers)
    .where(eq(orcaWorkers.id, input.workerId))
    .limit(1);
  if (!existing) return { ok: false, errorCode: 'NOT_FOUND' };

  if (input.label !== null) {
    // 与创建时一致（orca.reserveWorkerCreation）：已归档／已删除任务的 Worker 让出名字。
    await db
      .update(orcaWorkers)
      .set({ label: sql`${orcaWorkers.label} || '~' || ${orcaWorkers.id}`, updatedAt: now })
      .where(and(
        eq(orcaWorkers.teamId, existing.teamId),
        ne(orcaWorkers.id, input.workerId),
        sql`lower(${orcaWorkers.label}) = ${input.label.toLowerCase()}`,
        sql`${orcaWorkers.sessionId} IN (SELECT id FROM sessions WHERE status != 'active')`,
      ));
  }

  try {
    await db
      .update(orcaWorkers)
      .set({ role: input.role, label: input.label, updatedAt: now })
      .where(eq(orcaWorkers.id, input.workerId));
  } catch (err) {
    if (isWorkerLabelConstraintError(err)) return { ok: false, errorCode: 'DUPLICATE_LABEL' };
    throw err;
  }

  // previousLabel 为空（旧行/已清空）时无法证明旧标题是生成标题，跳过标题同步。
  if (input.label !== null && input.previousLabel !== null) {
    const previousTitle = orcaWorkerSessionTitle(input.previousRole, input.previousLabel);
    const nextTitle = orcaWorkerSessionTitle(input.role, input.label);
    const updated = await db
      .update(sessions)
      .set({ title: nextTitle, updatedAt: now })
      .where(and(eq(sessions.id, existing.sessionId), eq(sessions.title, previousTitle)))
      .returning({ id: sessions.id });
    if (updated.length > 0) output?.broadcastSessionPatch(existing.sessionId, { title: nextTitle });
  }
  return { ok: true };
}

export async function listWorkersByLead(
  leadSessionId: string,
): Promise<OrcaWorkerRecord[]> {
  const grouped = await listWorkersByLeads([leadSessionId]);
  return grouped[leadSessionId] ?? [];
}

export async function listWorkersByLeads(
  leadSessionIds: readonly string[],
): Promise<Record<string, OrcaWorkerRecord[]>> {
  const uniqueLeadSessionIds = [...new Set(leadSessionIds)];
  const grouped = Object.fromEntries(uniqueLeadSessionIds.map((id) => [id, [] as OrcaWorkerRecord[]]));
  if (uniqueLeadSessionIds.length === 0) {
    return grouped;
  }
  const db = getDbClient().drizzle;
  const rows = await db
    .select({
      worker: orcaWorkers,
      team: orcaTeams,
      session: sessions,
      botLinkRole: botSessionLinks.role,
      botId: botProfiles.id,
      botName: botProfiles.displayName,
      botAvatar: botProfiles.avatar,
      botAvatarColor: botProfiles.avatarColor,
      botStatus: botProfiles.status,
    })
    .from(orcaWorkers)
    .innerJoin(orcaTeams, eq(orcaTeams.id, orcaWorkers.teamId))
    .innerJoin(sessions, eq(sessions.id, orcaWorkers.sessionId))
    .leftJoin(botSessionLinks, eq(botSessionLinks.sessionId, orcaWorkers.sessionId))
    .leftJoin(botProfiles, eq(botProfiles.id, botSessionLinks.botId))
    .where(and(
      inArray(orcaTeams.leadSessionId, uniqueLeadSessionIds),
      eq(orcaTeams.status, 'active'),
      eq(sessions.status, 'active'),
    ))
    .orderBy(orcaTeams.leadSessionId, desc(orcaWorkers.createdAt));
  for (const row of rows) {
    const bot: OrcaWorkerBotIdentity | undefined =
      row.botLinkRole === 'collab' && row.botId && row.botName && row.botStatus !== 'deleting'
        ? {
            id: row.botId,
            name: row.botName,
            avatar: row.botAvatar ?? '🤖',
            avatarColor: row.botAvatarColor ?? 'violet',
          }
        : undefined;
    grouped[row.team.leadSessionId]?.push(workerToRecord(row.worker, row.team, row.session, bot));
  }
  return grouped;
}

/** Link an Orca Lead or Worker session to an existing companion (`bot_session_links.role = 'collab'`). */
export async function linkBotToCollabSession(
  botId: string,
  sessionId: string,
): Promise<OrcaWorkerBotIdentity | null> {
  const db = getDbClient().drizzle;
  const [profile] = await db
    .select({
      id: botProfiles.id,
      displayName: botProfiles.displayName,
      avatar: botProfiles.avatar,
      avatarColor: botProfiles.avatarColor,
      status: botProfiles.status,
      currentVersion: botProfiles.currentVersion,
    })
    .from(botProfiles)
    .where(eq(botProfiles.id, botId))
    .limit(1);
  if (!profile || profile.status !== 'active') return null;
  const now = Date.now();
  await db
    .insert(botSessionLinks)
    .values({
      id: createId(),
      botId: profile.id,
      sessionId,
      profileVersion: profile.currentVersion,
      role: 'collab',
      routeKey: null,
      createdAt: now,
      archivedAt: null,
    })
    .onConflictDoNothing({ target: botSessionLinks.sessionId });
  return {
    id: profile.id,
    name: profile.displayName,
    avatar: profile.avatar,
    avatarColor: profile.avatarColor,
  };
}

export async function unlinkBotCollabSession(sessionId: string): Promise<void> {
  const db = getDbClient().drizzle;
  await db
    .delete(botSessionLinks)
    .where(and(eq(botSessionLinks.sessionId, sessionId), eq(botSessionLinks.role, 'collab')));
}

export async function getWorkerLink(input: {
  workerId?: string;
  workerSessionId?: string;
}): Promise<OrcaWorkerLinkRecord | null> {
  const conditions = [
    input.workerId ? eq(orcaWorkers.id, input.workerId) : null,
    input.workerSessionId ? eq(orcaWorkers.sessionId, input.workerSessionId) : null,
  ].filter((condition): condition is NonNullable<typeof condition> => condition !== null);
  if (conditions.length === 0) return null;

  const db = getDbClient().drizzle;
  const where = conditions.length === 1 ? conditions[0] : and(conditions[0], conditions[1]);
  const [row] = await db
    .select({ worker: orcaWorkers, team: orcaTeams, leadSession: sessions })
    .from(orcaWorkers)
    .innerJoin(orcaTeams, eq(orcaTeams.id, orcaWorkers.teamId))
    .innerJoin(sessions, eq(sessions.id, orcaTeams.leadSessionId))
    .where(where)
    .limit(1);
  if (!row) return null;
  return {
    workerId: row.worker.id,
    teamId: row.team.id,
    workerSessionId: row.worker.sessionId,
    leadSessionId: row.team.leadSessionId,
    leadSession: {
      sessionId: row.leadSession.id,
      agentKind: fromDbAgentKind(row.leadSession.agentKind),
      workingDir: row.leadSession.workingDir ?? '',
      model: row.leadSession.model,
      providerId: row.leadSession.providerId ?? null,
      effort: row.leadSession.effort,
      permissionMode: row.leadSession.permissionMode,
      fastMode: (row.leadSession.fastMode ?? false),
      sdkSessionId: row.leadSession.sdkSessionId ?? undefined,
      title: row.leadSession.title,
      remoteHostId: row.leadSession.remoteHostId ?? null,
    },
  };
}

export async function getSessionOrcaRole(sessionId: string): Promise<OrcaRole | null> {
  const db = getDbClient().drizzle;
  const [row] = await db
    .select({ orcaRole: sessions.orcaRole })
    .from(sessions)
    .where(eq(sessions.id, sessionId))
    .limit(1);
  return row?.orcaRole === 'lead' || row?.orcaRole === 'worker' ? row.orcaRole : null;
}

/** Persisted execution-device identity; never inferred from model-supplied vendor options. */
export async function getRemoteOrcaSession(sessionId: string) {
  const [row] = await getDbClient().drizzle
    .select({ status: sessions.status, orcaRemoteLead: sessions.orcaRemoteLead })
    .from(sessions).where(eq(sessions.id, sessionId)).limit(1);
  return row ? { status: row.status, orcaRemoteLead: parseOrcaRemoteLead(row.orcaRemoteLead) } : null;
}

/**
 * 设置 worker 的 task status。**`status === 'running'` 时会同时清掉 `idleSince`**
 * (idle→running 唤醒收敛点, 见 review F3)。其他状态切换不动 `idleSince`,
 * 调用方若需要显式 set/clear, 直接走 db.update。
 */
export async function updateWorkerStatus(
  workerId: string,
  status: OrcaWorkerStatus,
  latestReport?: OrcaStructuredWorkerReport | null,
): Promise<void> {
  const db = getDbClient().drizzle;
  await db
    .update(orcaWorkers)
    .set({
      status,
      updatedAt: Date.now(),
      ...(status === 'running' ? { idleSince: null } : {}),
      ...(latestReport === undefined ? {} : { latestReport: latestReport ? JSON.stringify(latestReport) : null }),
    })
    .where(eq(orcaWorkers.id, workerId));
}

/** 只记最新一份结构化回报，不改 worker 状态（progress 与已结算的终态都走这里）。 */
export async function setWorkerLatestReport(
  workerId: string,
  latestReport: OrcaStructuredWorkerReport | null,
): Promise<void> {
  const db = getDbClient().drizzle;
  await db
    .update(orcaWorkers)
    .set({
      latestReport: latestReport ? JSON.stringify(latestReport) : null,
      updatedAt: Date.now(),
    })
    .where(eq(orcaWorkers.id, workerId));
}

/** Atomically marks a worker idle only while it still has the expected status. */
export async function markWorkerIdleIfStatus(
  workerId: string,
  expectedStatus: OrcaWorkerStatus,
): Promise<boolean> {
  const db = getDbClient().drizzle;
  const now = Date.now();
  const result = await db
    .update(orcaWorkers)
    .set({ status: 'idle', idleSince: now, updatedAt: now })
    .where(and(eq(orcaWorkers.id, workerId), eq(orcaWorkers.status, expectedStatus)))
    .run();
  return result.changes > 0;
}

/** Restores a raced done acknowledgement only while the worker is still idle. */
export async function restoreWorkerDoneIfIdle(workerId: string): Promise<boolean> {
  const db = getDbClient().drizzle;
  const now = Date.now();
  const result = await db
    .update(orcaWorkers)
    .set({ status: 'done', idleSince: null, updatedAt: now })
    .where(and(eq(orcaWorkers.id, workerId), eq(orcaWorkers.status, 'idle')))
    .run();
  return result.changes > 0;
}

/**
 * create_worker 派发失败补偿：归档代理并移除 worker link；未释放的远端路由留待补发，
 * 通过已归档 session 的空 orcaRole 区分回滚清理与正常保留历史的协同结束。
 * 这条路径只服务失败清理，不影响正常协同结束时保留历史 worker link 的语义。
 */
export async function removeWorker(workerId: string): Promise<void> {
  const client = getDbClient();
  const removedSessionId = await client.tx('orca.removeWorker', {
    workerId,
    now: Date.now(),
  });
  if (removedSessionId) {
    output?.broadcastSessionPatch(removedSessionId, { status: 'archived', orcaRole: null });
    void output?.compactSessionToolResults({ client, sessionId: removedSessionId });
  }
}

/**
 * 原子切换 team 内的 focused worker: 清掉所有旧 focused + set 目标 focused=true。
 * 抽出来给 IPC switch_focus 和 MCP switchFocus 两条入口共用, 避免 transaction body
 * 各 inline 一份后漂移(review F4 落地后的 follow-up; reuse review 命中)。
 */
export async function setWorkerFocus(teamId: string, workerId: string): Promise<void> {
  // 清旧 focused + set 新 focused 需要原子性。DbClient.drizzle 是 worker-thread 异步
  // 代理, 不支持同步 db.transaction, 故走命名事务在 worker 内一个事务里执行。
  await getDbClient().tx('orca.setWorkerFocus', { teamId, workerId, now: Date.now() });
}

/**
 * 归档单个 worker session, 不牵连同 team 其他 worker。
 */
export async function archiveSingleWorkerSession(sessionId: string, beforeMutation?: () => Promise<void>): Promise<void> {
  const client = getDbClient();
  const changed = await withSessionRouteLock(sessionId, async () => {
    await beforeMutation?.();
    const result = await client.drizzle
      .update(sessions)
      .set({ status: 'archived', updatedAt: Date.now() })
      .where(and(eq(sessions.id, sessionId), ne(sessions.status, 'deleted')))
      .run();
    if (result.changes === 0) return false;
    cleanupSessionRuntimeForTerminalStatus(sessionId, 'archived');
    return true;
  });
  if (changed) {
    output?.broadcastSessionPatch(sessionId, { status: 'archived' });
    void output?.compactSessionToolResults({ client, sessionId });
  }
}

async function listActiveWorkerSessionIdsForTeam(teamId: string): Promise<string[]> {
  const rows = await getDbClient().drizzle
    .select({ id: sessions.id })
    .from(orcaWorkers)
    .innerJoin(sessions, eq(orcaWorkers.sessionId, sessions.id))
    .where(and(eq(orcaWorkers.teamId, teamId), eq(sessions.status, 'active')))
    .orderBy(sessions.id);
  return rows.map((row) => row.id);
}

async function listActiveWorkerSessionIdsForInactiveTeams(
  leadSessionId: string,
): Promise<string[]> {
  const rows = await getDbClient().drizzle
    .select({ id: sessions.id })
    .from(orcaWorkers)
    .innerJoin(orcaTeams, eq(orcaWorkers.teamId, orcaTeams.id))
    .innerJoin(sessions, eq(orcaWorkers.sessionId, sessions.id))
    .where(and(
      eq(orcaTeams.leadSessionId, leadSessionId),
      ne(orcaTeams.status, 'active'),
      eq(sessions.status, 'active'),
    ))
    .orderBy(sessions.id);
  return rows.map((row) => row.id);
}

export async function setSessionOrcaRole(
  sessionId: string,
  role: OrcaRole | null,
  options: { owner?: CurrentDbClientSnapshot; assertCurrent?: () => void } = {},
): Promise<void> {
  const owner = options.owner ?? getCurrentDbClientSnapshot();
  const assertCurrent = () => {
    options.assertCurrent?.();
    if (!owner || getCurrentDbClientSnapshot() !== owner) {
      throw new Error('[REMOTE_AGENT_EXPIRED] The task owner has changed.');
    }
  };
  assertCurrent();
  const db = owner!.client.drizzle;
  const changed = await db.update(sessions).set({ orcaRole: role }).where(and(
    eq(sessions.id, sessionId),
    role === 'lead' ? sql`NOT (${sessions.source} = 'side-chat' AND ${sessions.status} <> 'active')` : undefined,
  )).returning({ id: sessions.id });
  // The issued write belongs to the captured DB. Never broadcast its result
  // into another account, or after the owning creation has been cancelled.
  assertCurrent();
  if (changed.length) output?.broadcastSessionPatch(sessionId, { orcaRole: role });
  else if (role === 'lead') throwIpcError('PRECONDITION_FAILED', 'Lead is no longer active');
}

async function getTeamById(id: string): Promise<OrcaTeamRecord | null> {
  const db = getDbClient().drizzle;
  const [row] = await db
    .select()
    .from(orcaTeams)
    .where(eq(orcaTeams.id, id))
    .limit(1);
  return row ? teamToRecord(row) : null;
}

function teamToRecord(row: typeof orcaTeams.$inferSelect): OrcaTeamRecord {
  return {
    id: row.id,
    leadSessionId: row.leadSessionId,
    status: row.status as OrcaTeamStatus,
    workerPermissionMode: (row.workerPermissionMode as OrcaWorkerPermissionMode | null) ?? null,
    completedAt: msToIso(row.completedAt),
    createdAt: new Date(row.createdAt).toISOString(),
    updatedAt: new Date(row.updatedAt).toISOString(),
  };
}

type WorkerModelSessionRow = Pick<typeof sessions.$inferSelect, 'id' | 'agentKind' | 'agentDeviceId'
  | 'providerId' | 'model' | 'effort' | 'fastMode' | 'scheduledModelBaseline' | 'pendingModelChoice' | 'remoteHostId'>;

function projectWorkerModelIdentity(session: WorkerModelSessionRow): OrcaRemoteWorkerModelIdentity {
  const projected = projectSessionRuntimeFields({
    id: session.id,
    agentKind: session.agentKind as Parameters<typeof projectSessionRuntimeFields>[0]['agentKind'],
    agentDeviceId: session.agentDeviceId,
    providerId: session.providerId,
    model: session.model,
    effort: session.effort as Parameters<typeof projectSessionRuntimeFields>[0]['effort'],
    fastMode: session.fastMode ?? false,
    scheduledModelBaseline: session.scheduledModelBaseline,
    pendingModelChoice: session.pendingModelChoice,
  });
  const providerId = projected.providerId === undefined ? session.providerId : projected.providerId;
  return {
    agentKind: dbToMakerEngineKind(projected.agentKind ?? session.agentKind),
    model: projected.model ?? session.model,
    effort: projected.runtimeEffective ? projected.runtimeEffective.effort : projected.effort ?? session.effort ?? null,
    ...(providerId ? { providerId } : {}),
    ...(projected.modelGroupBinding?.routeName ? { modelGroupRouteName: projected.modelGroupBinding.routeName } : {}),
    ...(session.agentDeviceId && !session.remoteHostId ? { agentDeviceId: session.agentDeviceId } : {}),
  };
}

/** Piggyback only the requesting Lead's actual linked Worker identities on its
 * existing active-sessions poll. No read for ordinary/legacy lists or other peers. */
export async function attachRemoteWorkerModelIdentities(
  rows: Array<Record<string, unknown>>,
  options: unknown,
  leadDeviceId: string | undefined,
): Promise<Array<Record<string, unknown>>> {
  const ids = leadDeviceId ? orcaWorkerModelSessionIds(options) : [];
  if (!ids.length) return rows;
  const owner = getCurrentDbClientSnapshot();
  if (!owner) return rows;
  try {
    const linked = await owner.client.drizzle.select({
      id: sessions.id, agentKind: sessions.agentKind, agentDeviceId: sessions.agentDeviceId,
      providerId: sessions.providerId, model: sessions.model, effort: sessions.effort,
      fastMode: sessions.fastMode, scheduledModelBaseline: sessions.scheduledModelBaseline,
      pendingModelChoice: sessions.pendingModelChoice, remoteHostId: sessions.remoteHostId,
      orcaRemoteLead: sessions.orcaRemoteLead,
    }).from(sessions).where(and(
      inArray(sessions.id, ids), eq(sessions.status, 'active'), isNotNull(sessions.orcaRemoteLead),
    ));
    if (getCurrentDbClientSnapshot() !== owner) return rows;
    const result = [...rows];
    for (const session of linked) {
      const lead = parseOrcaRemoteLead(session.orcaRemoteLead);
      if (!lead || lead.leadDeviceId !== leadDeviceId || lead.releasedAt !== undefined) continue;
      const workerModelIdentity = projectWorkerModelIdentity(session);
      const index = result.findIndex(row => row.sessionId === session.id);
      if (index < 0) result.push({ sessionId: session.id, isTurnRunning: false, workerModelIdentity });
      else result[index] = { ...result[index], workerModelIdentity };
    }
    return result;
  } catch {
    // Display metadata must not turn an otherwise successful run-state poll
    // into a failed one (the Lead uses it to deliver real Worker replies).
    return rows;
  }
}

function parseLatestReport(raw: string | null): OrcaStructuredWorkerReport | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as OrcaStructuredWorkerReport;
    const state = value?.state;
    if (typeof state !== 'string') return null;
    if (!(ORCA_WORKER_REPORT_STATES as readonly string[]).includes(state)) return null;
    return value;
  } catch {
    return null;
  }
}

function workerToRecord(
  worker: typeof orcaWorkers.$inferSelect,
  team: typeof orcaTeams.$inferSelect,
  session: typeof sessions.$inferSelect,
  bot?: OrcaWorkerBotIdentity,
): OrcaWorkerRecord {
  const execution = worker.executionDeviceId && worker.remoteSessionId
    ? remoteWorkerStatusProvider?.(worker.sessionId, worker.executionDeviceId)
    : undefined;
  const { modelIdentity, bot: remoteBot, ...executionStatus } = execution ?? {};
  const resolvedBot = bot ?? remoteBot;
  const identity = worker.executionDeviceId ? modelIdentity : projectWorkerModelIdentity(session);
  const sourceId = identity ? identity.providerId : session.agentKind === 'acp' ? session.providerId : undefined;
  const modelGroupRouteName = identity?.modelGroupRouteName;
  return {
    id: worker.id,
    teamId: worker.teamId,
    leadSessionId: team.leadSessionId,
    sessionId: worker.sessionId,
    status: worker.status as OrcaWorkerStatus,
    label: worker.label,
    worktreeBranch: worker.worktreeBranch,
    role: worker.role,
    focused: worker.focused,
    idleSince: msToIso(worker.idleSince),
    latestReport: parseLatestReport(worker.latestReport),
    createdAt: new Date(worker.createdAt).toISOString(),
    updatedAt: new Date(worker.updatedAt).toISOString(),
    ...(resolvedBot ? { bot: resolvedBot } : {}),
    session: {
      id: session.id,
      title: session.title,
      agentKind: session.agentKind === 'acp' ? 'acp' : fromDbAgentKind(session.agentKind),
      workingDir: session.workingDir ?? '',
      model: session.model,
      effort: session.effort,
      permissionMode: session.permissionMode,
      fastMode: (session.fastMode ?? false),
      sdkSessionId: session.sdkSessionId ?? undefined,
      agentDeviceId: session.agentDeviceId && !session.remoteHostId ? session.agentDeviceId : null,
      ...(sourceId ? { providerId: sourceId } : {}),
      ...(modelGroupRouteName ? { modelGroupRouteName } : {}),
    },
    ...(identity ? { modelIdentity: identity } : {}),
    ...(worker.executionDeviceId && worker.remoteSessionId
      ? {
          executionDevice: {
            deviceId: worker.executionDeviceId,
            remoteSessionId: worker.remoteSessionId,
            ...executionStatus,
          },
        }
      : {}),
  };
}

// ─── 协同远端 Worker(运行在同账号另一台电脑) ─────────────────────────────────

export interface RemoteWorkerRow {
  workerId: string;
  teamId: string;
  leadSessionId: string;
  proxySessionId: string;
  deviceId: string;
  remoteSessionId: string;
  lastBridgedMessageId: string | null;
  pendingReport: OrcaRemotePendingReport | null;
  remoteStopConfirmedAt: number | null;
}

/** Worker、远端路由、代理身份和 open 收据在同一事务内提交。 */
export async function addRemoteWorker(input: {
  workerId: string; teamId: string; proxySessionId: string;
  deviceId: string; remoteSessionId: string; label: string; role: string;
  proxySession?: OrcaRemoteWorkerProxySessionSeed;
}): Promise<void> {
  await getDbClient().tx('orca.upsertWorker', {
    id: input.workerId, teamId: input.teamId, sessionId: input.proxySessionId,
    label: input.label, role: input.role, status: 'idle', focused: false,
    remoteExecution: { deviceId: input.deviceId, remoteSessionId: input.remoteSessionId, proxySession: input.proxySession },
    now: Date.now(),
  });
}

export async function setWorkerRemoteExecution(
  workerId: string,
  input: { deviceId: string; remoteSessionId: string },
): Promise<void> {
  const db = getDbClient();
  await db
    .drizzle.update(orcaWorkers)
    .set({ executionDeviceId: input.deviceId, remoteSessionId: input.remoteSessionId, updatedAt: Date.now() })
    .where(eq(orcaWorkers.id, workerId));
  await db.drizzle.delete(orcaRemoteOpens).where(eq(orcaRemoteOpens.remoteSessionId, input.remoteSessionId));
}

export async function saveWorkerRemoteReport(
  workerId: string,
  pending: OrcaRemotePendingReport | null,
  lastBridgedMessageId?: string,
  markWorkerDone = false,
): Promise<void> {
  const db = getDbClient();
  await db
    .drizzle.update(orcaWorkers)
    .set({ pendingRemoteReport: pending ? JSON.stringify(pending) : null,
      ...(lastBridgedMessageId ? { lastBridgedMessageId } : {}),
      // One SQL update commits retirement and status together; neither can succeed alone.
      ...(markWorkerDone ? { status: 'done' as const, updatedAt: Date.now() } : {}) })
    .where(eq(orcaWorkers.id, workerId));
}

export async function saveRemoteWorkerOpen(deviceId: string, remoteSessionId: string): Promise<void> {
  await getDbClient().drizzle.insert(orcaRemoteOpens).values({ deviceId, remoteSessionId, createdAt: Date.now() });
}

export async function removeRemoteWorkerOpen(remoteSessionId: string): Promise<void> {
  await getDbClient().drizzle.delete(orcaRemoteOpens).where(eq(orcaRemoteOpens.remoteSessionId, remoteSessionId));
}

export async function listOrphanRemoteWorkerOpens(remoteSessionId?: string) {
  return getDbClient().drizzle.select({ deviceId: orcaRemoteOpens.deviceId,
    remoteSessionId: orcaRemoteOpens.remoteSessionId, createdAt: orcaRemoteOpens.createdAt })
    .from(orcaRemoteOpens).leftJoin(orcaWorkers, and(
      eq(orcaWorkers.remoteSessionId, orcaRemoteOpens.remoteSessionId),
      eq(orcaWorkers.executionDeviceId, orcaRemoteOpens.deviceId),
    )).where(and(isNull(orcaWorkers.id),
      remoteSessionId ? eq(orcaRemoteOpens.remoteSessionId, remoteSessionId) : undefined));
}

export async function markWorkerRemoteStopConfirmed(workerId: string, at = Date.now()): Promise<void> {
  await getDbClient().drizzle.update(orcaWorkers)
    .set({ remoteStopConfirmedAt: at }).where(eq(orcaWorkers.id, workerId));
}

export async function getWorkerRemoteReleaseState(workerId: string) {
  const [row] = await getDbClient().drizzle.select({
    remoteStopConfirmedAt: orcaWorkers.remoteStopConfirmedAt, remoteReleasedAt: orcaWorkers.remoteReleasedAt,
    sessionStatus: sessions.status, orcaRole: sessions.orcaRole,
  }).from(orcaWorkers).innerJoin(sessions, eq(sessions.id, orcaWorkers.sessionId))
    .where(eq(orcaWorkers.id, workerId)).limit(1);
  return row ? { remoteStopConfirmedAt: row.remoteStopConfirmedAt, remoteReleasedAt: row.remoteReleasedAt,
    removeAfterRelease: row.sessionStatus !== 'active' && row.orcaRole === null } : null;
}

function parsePendingReport(raw: string | null): OrcaRemotePendingReport | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as OrcaRemotePendingReport;
    if (!Array.isArray(value.clientIds) || value.clientIds.length === 0 || value.clientIds.length > 64 ||
      !value.clientIds.every((id) => typeof id === 'string' && id.length > 0) ||
      !(value.baselineMessageId === null || typeof value.baselineMessageId === 'string')) return null;
    const delivery = value.delivery;
    for (let receipt = delivery; receipt !== undefined; receipt = receipt.previous) {
      if (!receipt || typeof receipt.clientId !== 'string' || !receipt.clientId ||
        !Array.isArray(receipt.inputClientIds) || !receipt.inputClientIds.length || receipt.inputClientIds.length > 64 ||
        !receipt.inputClientIds.every(id => typeof id === 'string' && id.length > 0) ||
        (receipt.kind !== 'manual' && receipt.kind !== 'automatic') ||
        (receipt.messageId !== undefined && typeof receipt.messageId !== 'string')) return null;
    }
    return { clientIds: value.clientIds, baselineMessageId: value.baselineMessageId,
      ...(delivery ? { delivery } : {}) };
  } catch { return null; }
}

export async function markWorkerRemoteReleased(workerId: string, at = Date.now()): Promise<void> {
  await getDbClient()
    .drizzle.update(orcaWorkers)
    .set({ remoteReleasedAt: at })
    .where(eq(orcaWorkers.id, workerId));
}

function remoteWorkerRow(
  worker: typeof orcaWorkers.$inferSelect,
  team: typeof orcaTeams.$inferSelect,
): RemoteWorkerRow | null {
  if (!worker.executionDeviceId || !worker.remoteSessionId) return null;
  return {
    workerId: worker.id,
    teamId: worker.teamId,
    leadSessionId: team.leadSessionId,
    proxySessionId: worker.sessionId,
    deviceId: worker.executionDeviceId,
    remoteSessionId: worker.remoteSessionId,
    lastBridgedMessageId: worker.lastBridgedMessageId,
    pendingReport: parsePendingReport(worker.pendingRemoteReport),
    remoteStopConfirmedAt: worker.remoteStopConfirmedAt,
  };
}

/** 仍在协同中的远端 Worker(团队与代理任务都处于活跃状态)，启动时据此恢复轮询。 */
export async function listActiveRemoteWorkers(): Promise<RemoteWorkerRow[]> {
  const rows = await getDbClient()
    .drizzle.select({ worker: orcaWorkers, team: orcaTeams })
    .from(orcaWorkers)
    .innerJoin(orcaTeams, eq(orcaTeams.id, orcaWorkers.teamId))
    .innerJoin(sessions, eq(sessions.id, orcaWorkers.sessionId))
    .where(and(
      eq(orcaTeams.status, 'active'),
      eq(sessions.status, 'active'),
      isNotNull(orcaWorkers.executionDeviceId),
    ));
  return rows.flatMap((row) => remoteWorkerRow(row.worker, row.team) ?? []);
}

/** 已结束协同(归档或团队结束)但还没通知到运行设备的远端 Worker，重连后补发。 */
export async function listUnreleasedEndedRemoteWorkers(): Promise<RemoteWorkerRow[]> {
  const rows = await getDbClient()
    .drizzle.select({ worker: orcaWorkers, team: orcaTeams, session: sessions })
    .from(orcaWorkers)
    .innerJoin(orcaTeams, eq(orcaTeams.id, orcaWorkers.teamId))
    .innerJoin(sessions, eq(sessions.id, orcaWorkers.sessionId))
    .where(and(isNotNull(orcaWorkers.executionDeviceId), isNull(orcaWorkers.remoteReleasedAt)));
  return rows
    .filter((row) => row.team.status !== 'active' || row.session.status !== 'active')
    .flatMap((row) => remoteWorkerRow(row.worker, row.team) ?? []);
}

/** 按代理任务 id 查远端 Worker；不论团队是否仍活跃。 */
export async function getRemoteWorkerByProxySession(proxySessionId: string): Promise<RemoteWorkerRow | null> {
  const [row] = await getDbClient()
    .drizzle.select({ worker: orcaWorkers, team: orcaTeams })
    .from(orcaWorkers)
    .innerJoin(orcaTeams, eq(orcaTeams.id, orcaWorkers.teamId))
    .where(eq(orcaWorkers.sessionId, proxySessionId))
    .limit(1);
  return row ? remoteWorkerRow(row.worker, row.team) : null;
}

function fromDbAgentKind(agentKind: string): MakerAgentKind {
  return agentKind === 'codex' || agentKind === 'pi' ? agentKind : 'claude-code';
}

function msToIso(ms: number | null | undefined): string | null {
  return ms === null || ms === undefined ? null : new Date(ms).toISOString();
}
