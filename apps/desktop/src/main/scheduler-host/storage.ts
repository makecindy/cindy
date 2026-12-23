import { AsyncLocalStorage } from 'node:async_hooks';
import { deleteExpiredScheduleBatch } from './expiredScheduleCleanupCore.js';
import { getCurrentDbClientSnapshot } from '../localDb/client/current.js';
import { currentTemplateWrite, assertTemplateDelivery } from '../maker-ipc/scheduleTemplateCreateCore.js';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { supplementalConversationEstimates } from '@cindy/maker-shared/usage-cost-details';
import type { ScheduleReplyOriginPersistence } from './replyOrigin';

import { type SQL, asc, eq, gte, lt, desc, and, isNull, isNotNull, inArray, notInArray, or, sql, getTableColumns } from 'drizzle-orm';
import { scheduledCompanionModelWarning } from '../../shared/scheduledCompanionModel';
import { runAsBackgroundDbRpc } from '../localDb/client/rpcAdmission.js';
import { DB_TRANSPORT_NOT_SENT } from '../localDb/client/DbTransport.js';
import type { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import type { broadcastSessionPatched as BroadcastSessionPatched } from '../localDb/ipc/sessions.js';

import type {
  Schedule,
  ScheduleRun,
  ScheduleStorage,
  InterruptedRunClaim,
  ListFilter,
  TransientPrecheckOutageState,
} from '@cindy/maker-scheduler';
import {
  DECISIVE_PR_CHECK_DIAGNOSIS_KINDS,
  isTransientPrecheckHookFailure,
  PERSISTENT_PRECHECK_STDERR_TOKENS,
  TRANSIENT_PR_CHECK_DIAGNOSIS_KINDS,
  TRANSIENT_PRECHECK_ESCALATION_MS,
  TRANSIENT_PRECHECK_SPAWN_ERROR_CODES,
  TRANSIENT_PRECHECK_STDERR_TOKENS,
} from '@cindy/maker-scheduler/precheck-transient';

import * as schema from '../localDb/schema';
import {
  messages,
  schedules,
  recentWorkdirs,
  scheduleRuns,
  scheduleSessionLatestRuns,
  sessions,
} from '../localDb/schema';
import { readPrecheckContext, type PrecheckContext, readPrCheckDiagnosis, scheduleRunMissingPlugin, type PrCheckDiagnosis, type ScheduleMissingPlugin } from '@cindy/maker-shared/schedule-model';
import {
  scheduleToCamel,
  scheduleCreateToRow,
  schedulePatchToRow,
  scheduleRunToCamel,
  scheduleRunCreateToRow,
  scheduleRunPatchToRow,
} from '../localDb/mapper';
import {
  addRegionalMoney,
  asValueEstimateMoney,
  DEFAULT_USAGE_CURRENCY,
  legacyUsdMoney,
  mixedEstimateAmounts,
  sumMoneyByCurrency,
  normalizeRegionalMoney,
  type RegionalMoney,
  zeroUsageMoney,
} from '../../shared/regionalMoney.js';
import { normalizeTurnUsageDetails } from '../../shared/turnUsageDetails.js';
import {
  failureKindSql,
  failureRecoveredSql,
  latestUnresolvedFailureId,
  healthyPrecheckSourceSql,
  publicSchedule,
  quietPrecheckFailureSql,
  recentUnreadRunIds,
  unreadTerminalRunWhere,
} from './scheduleUnread.js';

export type SchedulerDrizzleDb = BetterSQLite3Database<typeof schema>;

const QUEUE_OVERLOAD_RETRY_DELAYS_MS = [100, 400] as const;

function isRetryableQueueOverload(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error as { code?: unknown }).code === DB_TRANSPORT_NOT_SENT &&
    error.message.startsWith('db worker RPC queue overloaded:')
  );
}

const TERMINAL_RUN_STATUSES: ReadonlySet<ScheduleRun['status']> = new Set([
  'success',
  'failed',
  'aborted',
  'interrupted',
  'skipped',
]);

function isTerminalRunPatch(patch: Partial<ScheduleRun>): boolean {
  return patch.status !== undefined && TERMINAL_RUN_STATUSES.has(patch.status);
}

function missingPluginField(raw: string | null): { missingPlugin?: ScheduleMissingPlugin } {
  if (!raw) return {};
  try {
    const missingPlugin = scheduleRunMissingPlugin({ missingPlugin: JSON.parse(raw) });
    return missingPlugin ? { missingPlugin } : {};
  } catch {
    return {};
  }
}

function transientPrecheckFailureSql(alias: 'failed' | 'schedule_runs') {
  const row = sql.raw(alias);
  const stderrExpr = sql`lower(COALESCE(json_extract(${row}.pre_run_hook_result, '$.stderr'), ''))`;
  const spawnErrorExpr = sql`lower(COALESCE(json_extract(${row}.pre_run_hook_result, '$.spawnError'), ''))`;
  const trimmedSpawnErrorExpr = sql`trim(${spawnErrorExpr}, ' ' || char(9) || char(10) || char(13))`;
  const tailSpawnErrorExpr = sql`rtrim(${trimmedSpawnErrorExpr}, ' .)]')`;
  const decisiveKinds = sql.join(
    DECISIVE_PR_CHECK_DIAGNOSIS_KINDS.map((kind) => sql`${kind}`),
    sql`, `,
  );
  const transientKinds = sql.join(
    TRANSIENT_PR_CHECK_DIAGNOSIS_KINDS.map((kind) => sql`${kind}`),
    sql`, `,
  );
  const transientSpawnMatch = sql.join(
    TRANSIENT_PRECHECK_SPAWN_ERROR_CODES.map((code) => {
      const codeLen = code.length;
      return sql`(
        ${tailSpawnErrorExpr} = ${code}
        OR substr(${trimmedSpawnErrorExpr}, 1, ${codeLen + 1}) = ${`${code}:`}
        OR substr(${trimmedSpawnErrorExpr}, 1, ${codeLen + 8}) = ${`error: ${code}:`}
        OR (
          length(${tailSpawnErrorExpr}) > ${codeLen}
          AND substr(${tailSpawnErrorExpr}, -${codeLen + 1}) IN (${` ${code}`}, ${`(${code}`}, ${`[${code}`}, ${`=${code}`}, ${`:${code}`})
        )
      )`;
    }),
    sql` OR `,
  );
  const workdirUnavailableSpawnMatch = sql`(
    instr(${spawnErrorExpr}, 'working directory does not exist') > 0
    OR instr(${spawnErrorExpr}, 'working directory is not a directory') > 0
    OR instr(${spawnErrorExpr}, 'working directory is not accessible') > 0
    OR ${spawnErrorExpr} LIKE '%cannot access %working directory%'
  )`;
  const transientStderrMatch = sql.join(
    TRANSIENT_PRECHECK_STDERR_TOKENS.map((token) => sql`instr(${stderrExpr}, ${token}) > 0`),
    sql` OR `,
  );
  const persistentStderrMatch = sql.join(
    PERSISTENT_PRECHECK_STDERR_TOKENS.map((token) => sql`instr(${stderrExpr}, ${token}) > 0`),
    sql` OR `,
  );
  return sql<boolean>`(
    CASE WHEN json_valid(${row}.pre_run_hook_result)
      AND json_extract(${row}.pre_run_hook_result, '$.decision') = 'block'
      AND COALESCE(json_extract(${row}.pre_run_hook_result, '$.status'), '') != 'aborted'
      AND COALESCE(json_extract(${row}.pre_run_hook_result, '$.aborted'), 0) != 1
      AND json_type(${row}.pre_run_hook_result, '$.missingPlugin') IS NULL
    THEN CASE
      WHEN json_type(${row}.pre_run_hook_result, '$.prCheckDiagnosis') = 'object'
        AND json_extract(${row}.pre_run_hook_result, '$.prCheckDiagnosis.kind') IN (${decisiveKinds})
      THEN json_extract(${row}.pre_run_hook_result, '$.prCheckDiagnosis.kind') IN (${transientKinds})
      ELSE (
        (NOT (${workdirUnavailableSpawnMatch}) AND (${transientSpawnMatch}))
        OR (NOT (${persistentStderrMatch}) AND (${transientStderrMatch}))
      )
    END
    ELSE 0 END
  )`;
}

export interface ScheduleSidebarIndexRunsOptions {
  compact?: boolean;
}

export const COMPACT_SIDEBAR_INDEX_RECENT_ARCHIVED_LIMIT = 50;
export const COMPACT_SIDEBAR_INDEX_ERROR_MSG_MAX_CHARS = 512;

function truncateCompactScheduleErrorMsg(errorMsg: string | null | undefined): string | undefined {
  if (typeof errorMsg !== 'string' || errorMsg.length === 0) return undefined;
  if (errorMsg.length <= COMPACT_SIDEBAR_INDEX_ERROR_MSG_MAX_CHARS) return errorMsg;
  return errorMsg.slice(0, COMPACT_SIDEBAR_INDEX_ERROR_MSG_MAX_CHARS);
}

export interface ScheduleSidebarIndexRun {
  runId: string;
  scheduleId: string;
  scheduleName: string;
  scheduleStatus: Schedule['status'];
  scheduleSource?: Schedule['source'];
  nextFireAt?: number;
  workingDir?: string;
  projectConfigId?: string;
  sessionId?: string;
  status: ScheduleRun['status'];
  costAttribution?: ScheduleRun['costAttribution'];
  readAt?: number;
  firedAt?: number;
  finishedAt?: number;
  canSwitchPluginEngine?: true;
  failureKind?: 'precheck' | 'rate-limit' | 'execution';
  preRunBlocked?: true;
  preRunTransientQuiet?: true;
  errorMsg?: string;
  failureRecovered?: boolean;
  missingPlugin?: ScheduleMissingPlugin;
  precheckContext?: PrecheckContext;
  prCheckDiagnosis?: PrCheckDiagnosis;
}

export interface ScheduleCostSummary {
  scheduleId: string;
  totalMoney: RegionalMoney;
  totalEstimatedValueMoney: RegionalMoney;
  totalEstimatedValueAmounts?: RegionalMoney[];
  totalCostUsd?: number;
  totalEstimatedValueUsd?: number;
  hasUnavailableCost?: boolean;
  sessionCount: number;
  sessions: ScheduleSessionCostSummary[];
}

export interface ScheduleSessionCostSummary {
  sessionId: string;
  totalMoney: RegionalMoney;
  totalEstimatedValueMoney: RegionalMoney;
  totalEstimatedValueAmounts?: RegionalMoney[];
  totalCostUsd?: number;
  totalEstimatedValueUsd?: number;
}

interface ScheduleMoneyValues {
  costValues: RegionalMoney[];
  estimatedValueValues: RegionalMoney[];
  latestCurrency?: RegionalMoney['currency'];
  latestCurrencyAt?: number;
}

function noteLatestCurrency(
  values: ScheduleMoneyValues,
  money: RegionalMoney | null | undefined,
  at: number,
): void {
  if (!money || money.amount <= 0) return;
  if (values.latestCurrencyAt === undefined || at >= values.latestCurrencyAt) {
    values.latestCurrencyAt = at;
    values.latestCurrency = money.currency;
  }
}

interface ScheduleTurnCostState extends ScheduleMoneyValues {
  hasUnavailableCost: boolean;
  sessionIds: Set<string>;
  sessionCosts: Map<string, ScheduleMoneyValues>;
}

function emptyScheduleMoneyValues(): ScheduleMoneyValues {
  return {
    costValues: [],
    estimatedValueValues: [],
  };
}

function emptyScheduleTurnCostState(): ScheduleTurnCostState {
  return {
    ...emptyScheduleMoneyValues(),
    hasUnavailableCost: false,
    sessionIds: new Set<string>(),
    sessionCosts: new Map<string, ScheduleMoneyValues>(),
  };
}

function addCompatibleRegionalMoney(
  values: readonly RegionalMoney[],
  currency: RegionalMoney['currency'] = DEFAULT_USAGE_CURRENCY,
): RegionalMoney | null {
  if (values.length === 0) return null;
  const actualValues = values.filter((value) => value.kind === 'actual-cost');
  const candidates = actualValues.length > 0 ? actualValues : values;
  const effective =
    candidates.find((value) => value.currency === currency)?.currency ?? candidates[0].currency;
  const compatible = values.filter((value) => value.currency === effective);
  return compatible.length > 0 ? addRegionalMoney(compatible) : null;
}

const SQLITE_IN_CHUNK_SIZE = 500;

interface LegacyScheduleLookupEntry {
  id: string;
  name: string;
  status: Schedule['status'];
  source?: Schedule['source'];
  nextFireAt?: number;
  workspaceKind: Schedule['workspaceKind'];
  workingDir?: string;
  projectConfigId?: string;
}

interface LegacyScheduleSessionAlias {
  name: string;
  workspaceKind: Schedule['workspaceKind'];
  workingDir?: string | null;
}

const LEGACY_SCHEDULE_TITLE_PREFIX = '[Schedule] ';
const LEGACY_TITLE_WHITESPACE = '\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff';
const LEGACY_SESSION_RUN_ID_PREFIX = 'legacy-session:';

function toScheduleSource(value: string | null): Schedule['source'] | undefined {
  if (value === 'user' || value === 'project' || value === 'bot') return value;
  return undefined;
}

function legacyScheduleTitle(name: string): string {
  return `${LEGACY_SCHEDULE_TITLE_PREFIX}${name}`;
}

function legacyTitleWhere() {
  return and(
    eq(sessions.source, 'scheduler'),
    sql`${sessions.title} LIKE ${`${LEGACY_SCHEDULE_TITLE_PREFIX}%`}`,
  );
}

function selectLegacySidebarSessions(db: SchedulerDrizzleDb, compact: boolean) {
  return db
    .select({
      id: sessions.id,
      title: sessions.title,
      workspaceKind: sessions.workspaceKind,
      workingDir: sessions.workingDir,
      updatedAt: sessions.updatedAt,
    })
    .from(sessions)
    .where(compact ? and(legacyTitleWhere(), eq(sessions.status, 'active')) : legacyTitleWhere())
    .orderBy(asc(sessions.id));
}

function legacyScheduleNameFromSessionTitle(title: string): string | null {
  if (!title.startsWith(LEGACY_SCHEDULE_TITLE_PREFIX)) return null;
  const name = title.slice(LEGACY_SCHEDULE_TITLE_PREFIX.length).trim();
  return name.length > 0 ? name : null;
}

function legacyScheduleKey(input: {
  name: string;
  workspaceKind: Schedule['workspaceKind'];
  workingDir?: string | null;
}): string {
  const dir =
    input.workspaceKind === 'dialogue'
      ? '__dialogue__'
      : (input.workingDir ?? '__no_working_dir__');
  return `${input.workspaceKind}\u0000${dir}\u0000${input.name}`;
}

interface PersistedSchedulerOrigin {
  scheduleId: string;
  runId?: string;
}

function scheduleOriginFromAgentMeta(agentMeta: string | null): PersistedSchedulerOrigin | null {
  if (!agentMeta) return null;
  try {
    const parsed = JSON.parse(agentMeta) as {
      origin?: { kind?: unknown; scheduleId?: unknown; runId?: unknown };
    };
    const origin = parsed.origin;
    if (origin?.kind !== 'scheduler' || typeof origin.scheduleId !== 'string') return null;
    if (origin.scheduleId.length === 0) return null;
    return {
      scheduleId: origin.scheduleId,
      ...(typeof origin.runId === 'string' && origin.runId.length > 0
        ? { runId: origin.runId }
        : {}),
    };
  } catch {
    return null;
  }
}

function turnCostFromAgentMeta(agentMeta: string | null): {
  costMoney: RegionalMoney | null;
  estimates: RegionalMoney[];
  legacyProjectedActualAmount: number;
  totalTokens: number;
} {
  if (!agentMeta) {
    return {
      costMoney: null,
      estimates: [],
      legacyProjectedActualAmount: 0,
      totalTokens: 0,
    };
  }
  try {
    const parsed = JSON.parse(agentMeta) as {
      turnCost?: unknown;
      turnCostUsd?: unknown;
      turnCostIsEstimate?: unknown;
      turnUsageDetails?: unknown;
      mediaCosts?: unknown;
    };
    const totalTokens = normalizeTurnUsageDetails(parsed.turnUsageDetails)?.totalTokens ?? 0;
    const structured = normalizeRegionalMoney(parsed.turnCost);
    const legacy =
      typeof parsed.turnCostUsd === 'number' &&
      Number.isFinite(parsed.turnCostUsd) &&
      parsed.turnCostUsd > 0
        ? legacyUsdMoney(parsed.turnCostUsd)
        : undefined;
    const money = structured ?? legacy;
    const mediaCosts = (Array.isArray(parsed.mediaCosts) ? parsed.mediaCosts : [])
      .map(normalizeRegionalMoney)
      .filter((value): value is RegionalMoney => Boolean(value && value.kind === 'actual-cost' && value.amount > 0));
    const isEstimate = parsed.turnCostIsEstimate === true || money?.kind === 'value-estimate';
    return {
      costMoney: addCompatibleRegionalMoney([
        ...mediaCosts, ...(money && money.amount > 0 && !isEstimate ? [money] : []),
      ]),
      estimates: [
        ...(money && money.amount > 0 && isEstimate ? [asValueEstimateMoney(money)] : []),
        ...supplementalConversationEstimates(parsed).map(value => asValueEstimateMoney(value)),
      ],
      legacyProjectedActualAmount: !structured && !isEstimate ? (money?.amount ?? 0) : 0,
      totalTokens,
    };
  } catch {
    return {
      costMoney: null,
      estimates: [],
      legacyProjectedActualAmount: 0,
      totalTokens: 0,
    };
  }
}

function chunkArray<T>(items: readonly T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

function legacyRunFromSession(
  scheduleId: string,
  row: {
    id: string;
    userSendAt: number | null;
    createdAt: number;
    updatedAt: number;
  },
): ScheduleRun {
  const firedAt = row.userSendAt ?? row.createdAt ?? row.updatedAt;
  const finishedAt = row.updatedAt ?? firedAt;
  return {
    id: `${LEGACY_SESSION_RUN_ID_PREFIX}${row.id}`,
    scheduleId,
    sessionId: row.id,
    firedAt,
    finishedAt,
    status: 'success',
    costUsd: 0,
    estimatedValueUsd: 0,
    costAttribution: 'legacy',
    readAt: finishedAt,
  };
}

function publicScheduleRunWhere() {
  return sql`${scheduleRuns.scheduleId} NOT IN (SELECT id FROM schedules WHERE NOT (${publicSchedule}))`;
}

function canSwitchRunPluginEngine() {
  return sql<boolean>`(
    ${scheduleRuns.sessionId} IS NOT NULL
    AND ${scheduleRuns.finishedAt} IS NOT NULL
    AND ${scheduleRuns.status} IN ('success', 'failed', 'aborted')
    AND NOT EXISTS (
      SELECT 1 FROM schedules AS bound
      WHERE bound.target_session_id = ${scheduleRuns.sessionId}
        AND (bound.persistent_session = 1 OR COALESCE(bound.source, 'user') = 'bot')
    )
  )`.mapWith(Boolean);
}

type CommittedScheduleRead = (read: (db: SchedulerDrizzleDb) => Promise<Schedule | null>) => Promise<Schedule | null>;
const projectInsertRead = new AsyncLocalStorage<CommittedScheduleRead>();

export function withCommittedProjectScheduleRead<T>(read: CommittedScheduleRead, work: () => T): T {
  return projectInsertRead.run(read, work);
}

export class DrizzleScheduleStorage implements ScheduleStorage {
  constructor(
    private readonly getDb: () => SchedulerDrizzleDb,
    private readonly broadcastSessionPatched: typeof BroadcastSessionPatched,
    readonly withReplanRequestLimit?: ScheduleStorage['withReplanRequestLimit'],
    private readonly assertWrite?: () => void,
    private readonly replyOrigins?: ScheduleReplyOriginPersistence,
    private readonly modelGroupExists?: (groupId: string) => boolean,
  ) {}

  protected admitWrite(): void {
    this.assertWrite?.();
  }

  private async withQueueOverloadRetry<T>(
    db: SchedulerDrizzleDb,
    operation: (db: SchedulerDrizzleDb) => PromiseLike<T> | T,
    beforeRetry?: () => void,
  ): Promise<T> {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await operation(db);
      } catch (error) {
        const delayMs = QUEUE_OVERLOAD_RETRY_DELAYS_MS[attempt];
        if (delayMs === undefined || !isRetryableQueueOverload(error)) throw error;
        await new Promise<void>((resolve) => {
          setTimeout(resolve, delayMs);
        });
        beforeRetry?.();
      }
    }
  }

  private sidebarIndexGeneration = 0;
  private sidebarIndexCaches: Partial<Record<'full' | 'compact', {
    generation: number;
    revision: string;
    runs: ScheduleSidebarIndexRun[];
  }>> = {};
  private sidebarIndexInFlights: Partial<Record<'full' | 'compact', {
    generation: number;
    promise: Promise<ScheduleSidebarIndexRun[]>;
  }>> = {};

  private bumpSidebarIndexCache(): void {
    this.sidebarIndexGeneration += 1;
    this.sidebarIndexCaches = {};
    this.sidebarIndexInFlights = {};
  }

  private async readSidebarIndexRevision(compact = false): Promise<string> {
    const db = this.getDb();
    let latestRevision: string;
    if (compact) {
      const [latest] = await db
        .select({
          n: sql<number>`count(*)`.mapWith(Number),
          activeN: sql<number>`coalesce(sum(case when ${sessions.status} = 'active' then 1 else 0 end), 0)`.mapWith(Number),
          archivedN: sql<number>`coalesce(sum(case when ${sessions.status} = 'archived' then 1 else 0 end), 0)`.mapWith(Number),
          activeFiredSum: sql<number>`coalesce(sum(case when ${sessions.status} = 'active' then ${scheduleSessionLatestRuns.firedAt} else 0 end), 0)`.mapWith(Number),
          archivedFiredSum: sql<number>`coalesce(sum(case when ${sessions.status} = 'archived' then ${scheduleSessionLatestRuns.firedAt} else 0 end), 0)`.mapWith(Number),
          maxSessionUpdatedAt: sql<number>`coalesce(max(${sessions.updatedAt}), 0)`.mapWith(Number),
        })
        .from(scheduleSessionLatestRuns)
        .leftJoin(sessions, eq(scheduleSessionLatestRuns.sessionId, sessions.id));
      latestRevision = [
        latest?.n ?? 0,
        latest?.activeN ?? 0,
        latest?.archivedN ?? 0,
        latest?.activeFiredSum ?? 0,
        latest?.archivedFiredSum ?? 0,
        latest?.maxSessionUpdatedAt ?? 0,
      ].join(',');
    } else {
      const [latest] = await db
        .select({ n: sql<number>`count(*)`.mapWith(Number) })
        .from(scheduleSessionLatestRuns);
      latestRevision = String(latest?.n ?? 0);
    }
    const [runStats] = await db
      .select({
        n: sql<number>`count(*)`.mapWith(Number),
        maxFired: sql<number>`coalesce(max(${scheduleRuns.firedAt}), 0)`.mapWith(Number),
        maxRead: sql<number>`coalesce(max(${scheduleRuns.readAt}), 0)`.mapWith(Number),
        maxFinished: sql<number>`coalesce(max(${scheduleRuns.finishedAt}), 0)`.mapWith(Number),
        running: sql<number>`coalesce(sum(case when ${scheduleRuns.status} = 'running' then 1 else 0 end), 0)`.mapWith(Number),
        successN: sql<number>`coalesce(sum(case when ${scheduleRuns.status} = 'success' then 1 else 0 end), 0)`.mapWith(Number),
        failedN: sql<number>`coalesce(sum(case when ${scheduleRuns.status} in ('failed', 'interrupted') then 1 else 0 end), 0)`.mapWith(Number),
      })
      .from(scheduleRuns);
    const [scheduleStats] = await db
      .select({
        n: sql<number>`count(*)`.mapWith(Number),
        nextFireSum: sql<number>`coalesce(sum(${schedules.nextFireAt}), 0)`.mapWith(Number),
        nextFireN: sql<number>`coalesce(sum(case when ${schedules.nextFireAt} is not null then 1 else 0 end), 0)`.mapWith(Number),
        activeN: sql<number>`coalesce(sum(case when ${schedules.status} = 'active' then 1 else 0 end), 0)`.mapWith(Number),
        boundTasks: sql<string>`(SELECT json_group_array(bound.target_session_id) FROM (
          SELECT DISTINCT target_session_id FROM schedules
          WHERE target_session_id IS NOT NULL
            AND (persistent_session = 1 OR COALESCE(source, 'user') = 'bot')
          ORDER BY target_session_id
        ) AS bound)`,
      })
      .from(schedules);
    return [
      latestRevision,
      runStats?.n ?? 0,
      runStats?.maxFired ?? 0,
      runStats?.maxRead ?? 0,
      runStats?.maxFinished ?? 0,
      runStats?.running ?? 0,
      runStats?.successN ?? 0,
      runStats?.failedN ?? 0,
      scheduleStats?.n ?? 0,
      scheduleStats?.nextFireSum ?? 0,
      scheduleStats?.nextFireN ?? 0,
      scheduleStats?.activeN ?? 0,
      scheduleStats?.boundTasks ?? '[]',
    ].join(':');
  }

  async list(filter?: ListFilter): Promise<Schedule[]> {
    const db = this.getDb();
    const query = db.select({ ...getTableColumns(schedules), targetAgentKind: sessions.agentKind,
      targetSource: sessions.source, targetStatus: sessions.status }).from(schedules)
      .leftJoin(sessions, eq(schedules.targetSessionId, sessions.id));
    const rows = filter?.status
      ? await query.where(eq(schedules.status, filter.status))
      : await query;
    return rows.map(row => this.withModelSelectionWarning(row));
  }

  async listActive(): Promise<Schedule[]> {
    const db = this.getDb();
    const rows = await db.select().from(schedules).where(eq(schedules.status, 'active'));
    return rows.map(scheduleToCamel);
  }

  async get(id: string): Promise<Schedule | null> {
    const db = this.getDb();
    return this.withQueueOverloadRetry(db, (current) => this.readSchedule(current, id));
  }

  private async readSchedule(db: SchedulerDrizzleDb, id: string): Promise<Schedule | null> {
    const [row] = await db.select({ ...getTableColumns(schedules), targetAgentKind: sessions.agentKind,
      targetSource: sessions.source, targetStatus: sessions.status }).from(schedules)
      .leftJoin(sessions, eq(schedules.targetSessionId, sessions.id)).where(eq(schedules.id, id)).limit(1);
    return row ? this.withModelSelectionWarning(row) : null;
  }

  private withModelSelectionWarning(row: typeof schedules.$inferSelect & {
    targetAgentKind: string | null; targetSource: string | null; targetStatus: string | null;
  }): Schedule {
    const schedule = scheduleToCamel(row);
    const warning = scheduledCompanionModelWarning({ agentKind: row.targetAgentKind,
      source: row.targetSource, status: row.targetStatus }, schedule,
    !!schedule.modelGroup?.trim() && (this.modelGroupExists?.(schedule.modelGroup.trim()) ?? false));
    return warning ? { ...schedule, modelSelectionWarning: warning } : schedule;
  }

  async insert(s: Schedule): Promise<Schedule> {
    const db = this.getDb();
    const commitReplyOrigin = await this.replyOrigins?.prepare(s.id, s.targetSessionId);
    const row = scheduleCreateToRow(s);
    this.admitWrite();
    const check = currentTemplateWrite();
    if (check) {
      check();
      const client = getCurrentDbClientSnapshot()?.client;
      if (!client?.withMemberDatabase) throw new Error('Schedule database unavailable');
      client.withMemberDatabase(handle => {
        const writer = drizzle(handle);
        handle.transaction(() => {
          check();
          if (s.workingDir) {
            if (!writer.select({ path: recentWorkdirs.path }).from(recentWorkdirs).where(eq(recentWorkdirs.path, s.workingDir)).get())
              throw new Error('Schedule project registration changed');
          }
          if (s.targetSessionId && !writer.select({ id: sessions.id }).from(sessions).where(eq(sessions.id, s.targetSessionId)).get())
            throw new Error('Schedule target session changed');
          const insert = writer.insert(schedules).values(row);
          check();
          insert.run();
        }).immediate();
      });
    } else await db.insert(schedules).values(row);
    assertTemplateDelivery();
    await commitReplyOrigin?.();
    assertTemplateDelivery();
    const read = s.source === 'project' ? projectInsertRead.getStore() : undefined;
    const inserted = read ? await read(db => this.readSchedule(db, s.id)) : await this.get(s.id);
    assertTemplateDelivery();
    if (!inserted) {
      throw new Error(`DrizzleScheduleStorage: insert verify failed for id=${s.id}`);
    }
    this.bumpSidebarIndexCache();
    return inserted;
  }

  async update(id: string, patch: Partial<Schedule>, expected?: Schedule, mode?: 'replan' | 'pr-follow-expiry'): Promise<Schedule | null> {
    const db = this.getDb();
    const changesScheduling = ['status', 'recurring', 'manual', 'cronExpr', 'timezone',
      'intervalMs', 'expireAt', 'lastFiredAt', 'nextFireAt',
      'preRunHook', 'preRunPlugin', 'workingDir', 'targetSessionId',
      'prTrigger', 'webhookTrigger', 'executionMode', 'scriptConfig'].some(key => Object.hasOwn(patch, key));
    const commitReplyOrigin = await this.replyOrigins?.prepare(id, patch.targetSessionId, Object.hasOwn(patch, 'targetSessionId'));
    const setObj = {
      ...schedulePatchToRow(patch),
      ...(changesScheduling && mode !== 'replan' ? {
        scheduleRevision: sql`${schedules.scheduleRevision} + 1`,
      } : {}),
      ...(patch.lastFinishedAt !== undefined ? {
        lastFinishedAt: sql`MAX(COALESCE(${schedules.lastFinishedAt}, ${patch.lastFinishedAt}), ${patch.lastFinishedAt})`,
      } : {}),
    };
    const where = and(
      eq(schedules.id, id),
      mode === 'replan' ? sql`${patch.nextFireAt ?? null} > unixepoch('subsec') * 1000` : undefined,
      expected ? and(
        eq(schedules.scheduleRevision, expected.scheduleRevision ?? 0),
        sql`${schedules.lastFiredAt} IS ${expected.lastFiredAt ?? null}`,
        sql`${schedules.nextFireAt} IS ${expected.nextFireAt ?? null}`,
        eq(schedules.status, expected.status),
        eq(schedules.recurring, expected.recurring),
        eq(schedules.manual, expected.manual ?? false),
        eq(schedules.cronExpr, expected.cronExpr),
        eq(schedules.timezone, expected.timezone),
        sql`${schedules.intervalMs} IS ${expected.intervalMs ?? null}`,
        sql`${schedules.expireAt} IS ${expected.expireAt ?? null}`,
        mode === 'pr-follow-expiry' ? and(
          eq(schedules.createdAt, expected.createdAt),
          eq(schedules.updatedAt, expected.updatedAt),
          sql`${schedules.preRunHookCommand} IS ${expected.preRunHook?.command ?? null}`,
          sql`CASE WHEN json_valid(${schedules.webhookTrigger})
            THEN json_extract(${schedules.webhookTrigger}, '$.source.preset') END IS NOT 'github-app'`,
          expected.prTrigger ? and(
            sql`CASE WHEN json_valid(${schedules.prTrigger})
              THEN rtrim(lower(trim(json_extract(${schedules.prTrigger}, '$.url'))), '/') END = ${expected.prTrigger.url}`,
            sql`CASE WHEN json_valid(${schedules.prTrigger})
              THEN json_extract(${schedules.prTrigger}, '$.change') END = ${expected.prTrigger.change}`,
          ) : sql`NULLIF(${schedules.prTrigger}, '') IS NULL`,
        ) : undefined,
      ) : undefined,
    );
    if (Object.keys(setObj).length === 0) {
      const [current] = expected
        ? await this.withQueueOverloadRetry(db, (queryDb) =>
            queryDb.select().from(schedules).where(where).limit(1),
          )
        : await db.select().from(schedules).where(where).limit(1);
      return current ? scheduleToCamel(current) : null;
    }
    this.admitWrite();
    const [updated] = expected
      ? await this.withQueueOverloadRetry(
          db,
          (current) => current.update(schedules).set(setObj).where(where).returning(),
          () => this.admitWrite(),
        )
      : await db.update(schedules).set(setObj).where(where).returning();
    if (!updated) return null;
    this.bumpSidebarIndexCache();
    await commitReplyOrigin?.();
    return scheduleToCamel(updated);
  }

  async latestClosureFailure(scheduleId: string, sessionId: string) {
    const [row] = await this.getDb().select({
      firedAt: scheduleRuns.firedAt, recovered: failureRecoveredSql('schedule_runs'),
    }).from(scheduleRuns).where(and(
      eq(scheduleRuns.scheduleId, scheduleId), eq(scheduleRuns.sessionId, sessionId),
      eq(scheduleRuns.status, 'failed'),
      inArray(scheduleRuns.errorMsg, ['TASK_ACTION_AUTHORIZATION_EXPIRED', 'scheduled task auto-resume failed: TASK_ACTION_AUTHORIZATION_EXPIRED']),
      sql`${failureKindSql('schedule_runs')} = 'execution'`,
    )).orderBy(desc(scheduleRuns.firedAt), desc(scheduleRuns.id)).limit(1);
    return row && { firedAt: row.firedAt, errorCode: 'TASK_ACTION_AUTHORIZATION_EXPIRED' as const,
      laterRunSucceeded: Boolean(row.recovered) };
  }

  async delete(id: string): Promise<void> {
    const db = this.getDb();
    this.admitWrite();
    await db.delete(schedules).where(eq(schedules.id, id));
    this.bumpSidebarIndexCache();
  }

  async claimDueFire(id: string, expectedNextFireAt: number, expectedUpdatedAt?: number): Promise<Schedule | null> {
    const db = this.getDb();
    this.admitWrite();
    const result = await db
      .update(schedules)
      .set({ nextFireAt: null, scheduleRevision: sql`${schedules.scheduleRevision} + 1` })
      .where(
        and(
          eq(schedules.id, id),
          eq(schedules.status, 'active'),
          eq(schedules.nextFireAt, expectedNextFireAt),
          expectedUpdatedAt === undefined ? undefined : eq(schedules.updatedAt, expectedUpdatedAt),
        ),
      )
      .run();
    const changes = (result as unknown as { changes?: number }).changes;
    if (typeof changes !== 'number') {
      throw new Error('claimDueFire: sqlite driver did not report changes count');
    }
    if (changes === 0) return null;
    this.bumpSidebarIndexCache();
    return this.get(id);
  }

  async insertRun(run: ScheduleRun): Promise<ScheduleRun> {
    const db = this.getDb();
    this.admitWrite();
    await this.withQueueOverloadRetry(
      db,
      async (current) => {
        await current.insert(scheduleRuns).values(scheduleRunCreateToRow(run));
      },
      () => this.admitWrite(),
    );
    const [row] = await this.withQueueOverloadRetry(db, (current) =>
      current.select().from(scheduleRuns).where(eq(scheduleRuns.id, run.id)).limit(1),
    );
    if (!row) {
      throw new Error(`DrizzleScheduleStorage: insertRun verify failed for id=${run.id}`);
    }
    this.bumpSidebarIndexCache();
    return scheduleRunToCamel(row);
  }

  async updateRun(id: string, patch: Partial<ScheduleRun>): Promise<ScheduleRun | null> {
    const db = this.getDb();
    const setObj = scheduleRunPatchToRow(patch);
    const retry = isTerminalRunPatch(patch);
    const readRow = (current: SchedulerDrizzleDb) =>
      current.select().from(scheduleRuns).where(eq(scheduleRuns.id, id)).limit(1);
    if (Object.keys(setObj).length === 0) {
      const [row] = await readRow(db);
      return row ? scheduleRunToCamel(row) : null;
    }
    this.admitWrite();
    const writeRow = async (current: SchedulerDrizzleDb) => {
      await current.update(scheduleRuns).set(setObj).where(eq(scheduleRuns.id, id));
    };
    if (retry) {
      await this.withQueueOverloadRetry(db, writeRow, () => this.admitWrite());
    } else {
      await writeRow(db);
    }
    const [row] = retry ? await this.withQueueOverloadRetry(db, readRow) : await readRow(db);
    const skipSessionTouch = patch.status === 'failed' && patch.readAt !== undefined;
    if (patch.finishedAt !== undefined && row?.sessionId && !skipSessionTouch) {
      const finishedAt = patch.finishedAt;
      const sessionId = row.sessionId;
      this.admitWrite();
      const touchSession = async (current: SchedulerDrizzleDb) => {
        await current
          .update(sessions)
          .set({ updatedAt: sql`MAX(${sessions.updatedAt}, ${finishedAt})` })
          .where(eq(sessions.id, sessionId));
      };
      if (retry) {
        await this.withQueueOverloadRetry(db, touchSession, () => this.admitWrite());
      } else {
        await touchSession(db);
      }
      this.broadcastSessionPatched(sessionId, {
        updatedAt: new Date(finishedAt).toISOString(),
      });
    }
    if (row) this.bumpSidebarIndexCache();
    return row ? scheduleRunToCamel(row) : null;
  }

  async settleInterruptedRemoteRun(runId: string, sessionId: string, finishedAt: number, error?: string): Promise<void> {
    this.admitWrite();
    const [settled] = await this.getDb().update(scheduleRuns).set({
      status: error ? 'failed' : 'success', finishedAt, errorMsg: error ?? null,
    }).where(and(
      eq(scheduleRuns.id, runId), eq(scheduleRuns.sessionId, sessionId),
      eq(scheduleRuns.status, 'interrupted'), eq(scheduleRuns.errorMsg, 'app restarted'),
    )).returning({ id: scheduleRuns.id });
    if (settled) this.bumpSidebarIndexCache();
  }

  async claimInterruptedRun(sessionId: string, heartbeatAt: number, expectedRunId?: string): Promise<InterruptedRunClaim | null> {
    this.admitWrite();
    const [row] = await this.getDb().update(scheduleRuns).set({
      status: 'running', heartbeatAt, finishedAt: null, errorMsg: null, readAt: null,
    }).where(sql`${scheduleRuns.id} = (
      SELECT r.id FROM schedule_runs r
      JOIN schedules s ON s.id = r.schedule_id
      JOIN sessions t ON t.id = r.session_id
      WHERE r.session_id = ${sessionId}
        ${expectedRunId === undefined ? sql`` : sql`AND r.id = ${expectedRunId}`}
        AND r.status = 'interrupted' AND r.error_msg = 'app restarted'
        AND s.status = 'active' AND s.source != 'bot'
        AND COALESCE(s.execution_mode, 'agent') = 'agent'
        AND COALESCE(s.job_type, 'prompt') = 'prompt'
        AND t.status = 'active'
        AND t.active_turn_started_at > COALESCE(t.last_turn_ended_at, 0)
        AND t.active_turn_started_at > COALESCE(t.cleared_at, 0)
        AND (SELECT CASE WHEN json_valid(m.agent_meta)
               THEN json_extract(m.agent_meta, '$.origin.runId') END
             FROM messages m WHERE m.session_id = t.id AND m.role = 'user'
               AND m.rewind_at IS NULL
             ORDER BY m.created_at DESC, m.id DESC LIMIT 1) = r.id
        AND NOT EXISTS (SELECT 1 FROM schedule_runs owner
          WHERE owner.session_id = r.session_id AND owner.status = 'running')
      ORDER BY r.fired_at, r.id LIMIT 1
    )`).returning({
      ...getTableColumns(scheduleRuns),
      standaloneSessionId: sql<string | null>`(
        SELECT t.id FROM sessions t JOIN schedules s ON s.id = ${scheduleRuns.scheduleId}
        WHERE t.id = ${sessionId} AND t.source = 'scheduler' AND t.created_at >= ${scheduleRuns.firedAt}
          AND s.target_session_id IS NULL AND s.persistent_session = 0
      )`,
    });
    if (!row) return null;
    this.bumpSidebarIndexCache();
    return { ...scheduleRunToCamel(row), ...(row.standaloneSessionId ? { standaloneSessionId: row.standaloneSessionId } : {}) };
  }

  async hasUnrecoveredMatchingFailure(run: ScheduleRun): Promise<boolean> {
    if (!run.errorMsg) return false;
    let errorMatch = sql`${scheduleRuns.errorMsg} = ${run.errorMsg}`;
    const cancellation = /^Scheduled turn continuation was cancelled \(reason: (all_wake_tasks_stopped|bridge_aborted|graceful_stop|user_stop|wake_contract_unfulfilled|unknown), continuationId: ([1-9][0-9]*|unknown)\)$/.exec(run.errorMsg);
    if (cancellation && (cancellation[2] === 'unknown' || Number.isSafeInteger(Number(cancellation[2])))) {
      const prefix = `Scheduled turn continuation was cancelled (reason: ${cancellation[1]}, continuationId: `;
      const storedId = sql`substr(${scheduleRuns.errorMsg}, ${prefix.length + 1}, length(${scheduleRuns.errorMsg}) - ${prefix.length + 1})`;
      errorMatch = sql`substr(${scheduleRuns.errorMsg}, 1, ${prefix.length}) = ${prefix}
        AND substr(${scheduleRuns.errorMsg}, -1) = ')'
        AND (${storedId} = 'unknown' OR (
          ${storedId} NOT GLOB '*[^0-9]*'
          AND substr(${storedId}, 1, 1) BETWEEN '1' AND '9'
          AND CAST(${storedId} AS INTEGER) BETWEEN 1 AND ${Number.MAX_SAFE_INTEGER}
        ))`;
    }
    const transientPrecheck = isTransientPrecheckHookFailure(run.preRunHookResult);
    const matchWindow = transientPrecheck
      ? sql`AND ${scheduleRuns.firedAt} > ${run.firedAt - TRANSIENT_PRECHECK_ESCALATION_MS}`
      : sql``;
    const rows = await this.getDb().select({ id: scheduleRuns.id }).from(scheduleRuns).where(sql`
      ${scheduleRuns.scheduleId} = ${run.scheduleId}
      AND ${scheduleRuns.id} != ${run.id}
      AND ${scheduleRuns.status} IN ('failed', 'interrupted')
      AND (${errorMatch})
      AND COALESCE(CASE WHEN json_valid(${scheduleRuns.preRunHookResult})
        THEN json_extract(${scheduleRuns.preRunHookResult}, '$.stderr') END, '') = ${run.preRunHookResult?.stderr ?? ''}
      AND COALESCE(CASE WHEN json_valid(${scheduleRuns.preRunHookResult})
        THEN json_extract(${scheduleRuns.preRunHookResult}, '$.transientQuiet') END, 0) != 1
      AND ${scheduleRuns.firedAt} <= ${run.firedAt}
      ${matchWindow}
      AND NOT ${failureRecoveredSql('schedule_runs')}
    `).limit(1);
    return rows.length > 0;
  }

  async hasFailureSinceSuccess(scheduleId: string, firedAt: number): Promise<boolean> {
    const [row] = await this.getDb().select({ status: scheduleRuns.status }).from(scheduleRuns).where(sql`
      schedule_id = ${scheduleId} AND fired_at <= ${firedAt}
      AND status IN ('success', 'failed', 'interrupted')
    `).orderBy(desc(scheduleRuns.firedAt), desc(scheduleRuns.finishedAt), desc(scheduleRuns.id)).limit(1);
    return row?.status === 'failed' || row?.status === 'interrupted';
  }

  async previousPrecheckFailures(scheduleId: string, firedAt: number): Promise<number | undefined> {
    const limit = 32;
    const rows = await this.getDb().select({
      status: scheduleRuns.status,
      hook: sql<string | null>`CASE WHEN json_valid(schedule_runs.pre_run_hook_result)
        THEN json_object(
          'decision', json_extract(schedule_runs.pre_run_hook_result, '$.decision'),
          'ok', json_extract(schedule_runs.pre_run_hook_result, '$.checkSucceeded'),
          'failures', json_extract(schedule_runs.pre_run_hook_result, '$.precheckContext.failures'),
          'output', CASE WHEN schedule_runs.status = 'skipped'
            AND NOT coalesce(json_extract(schedule_runs.pre_run_hook_result, '$.stdoutTruncated'), 0)
            THEN substr(json_extract(schedule_runs.pre_run_hook_result, '$.stdout'), 1, 4096) END)
        END`,
    }).from(scheduleRuns).where(and(
      eq(scheduleRuns.scheduleId, scheduleId), lt(scheduleRuns.firedAt, firedAt),
    )).orderBy(desc(scheduleRuns.firedAt), desc(scheduleRuns.id)).limit(limit);
    let count = 0;
    for (const row of rows) {
      if (!row.hook) return count;
      const hook = JSON.parse(row.hook);
      if (hook.ok) return count;
      if (row.status === 'failed' && hook.decision === 'block') {
        if (Number.isSafeInteger(hook.failures) && hook.failures > 0) return count + hook.failures;
      } else if (row.status === 'skipped' && hook.decision === 'skip' && hook.output) {
        try {
          const report = JSON.parse(hook.output);
          if (report?.incomplete !== true || !report.error) return count;
        } catch { return count; }
      } else return count;
      count++;
    }
    return count === limit ? undefined : count;
  }

  async getTransientPrecheckOutageState(
    scheduleId: string,
    excludeRunId: string,
  ): Promise<TransientPrecheckOutageState> {
    const [row] = await this.getDb()
      .select({
        firstUnrecoveredFiredAt: sql<number | null>`MIN(${scheduleRuns.firedAt})`,
        lastEscalatedFiredAt: sql<number | null>`MAX(CASE WHEN COALESCE(json_extract(${scheduleRuns.preRunHookResult}, '$.transientQuiet'), 0) != 1 THEN ${scheduleRuns.firedAt} END)`,
      })
      .from(scheduleRuns)
      .where(sql`
        ${scheduleRuns.scheduleId} = ${scheduleId}
        AND ${scheduleRuns.id} != ${excludeRunId}
        AND ${scheduleRuns.status} IN ('failed', 'interrupted')
        AND ${transientPrecheckFailureSql('schedule_runs')}
        AND NOT ${failureRecoveredSql('schedule_runs')}
      `);
    return {
      firstUnrecoveredFiredAt: typeof row?.firstUnrecoveredFiredAt === 'number' ? row.firstUnrecoveredFiredAt : null,
      lastEscalatedFiredAt: typeof row?.lastEscalatedFiredAt === 'number' ? row.lastEscalatedFiredAt : null,
    };
  }

  async ownsPersistedPersistentBackoff(
    scheduleId: string,
    expectedNextFireAt: number,
    excludeRunId?: string,
  ): Promise<boolean> {
    const [row] = await this.getDb()
      .select({
        persistentBackoffUntil: sql<number | null>`json_extract(${scheduleRuns.preRunHookResult}, '$.persistentBackoffUntil')`,
      })
      .from(scheduleRuns)
      .where(sql`
        ${scheduleRuns.scheduleId} = ${scheduleId}
        ${excludeRunId ? sql`AND ${scheduleRuns.id} != ${excludeRunId}` : sql``}
        AND ${scheduleRuns.preRunHookResult} IS NOT NULL
        AND json_valid(${scheduleRuns.preRunHookResult})
        AND COALESCE(json_extract(${scheduleRuns.preRunHookResult}, '$.automationHost.hostOnly'), 0) != 1
        AND (
          json_extract(${scheduleRuns.preRunHookResult}, '$.persistentBackoffUntil') IS NOT NULL
          OR json_extract(${scheduleRuns.preRunHookResult}, '$.decision') IN ('run', 'skip')
        )
      `)
      .orderBy(desc(scheduleRuns.firedAt), desc(scheduleRuns.id))
      .limit(1);
    return row?.persistentBackoffUntil === expectedNextFireAt;
  }

  async lastSuccessfulMrObservation(scheduleId: string) {
    const [row] = await this.getDb().select({ observation: scheduleRuns.mrObservation })
      .from(scheduleRuns).where(and(
        eq(scheduleRuns.scheduleId, scheduleId), eq(scheduleRuns.status, 'success'),
        eq(scheduleRuns.triggerSource, 'pr-status'), isNotNull(scheduleRuns.mrObservation),
      )).orderBy(desc(scheduleRuns.firedAt), desc(scheduleRuns.id)).limit(1);
    return row?.observation ?? null;
  }

  async hasSuccessfulPrRunSince(scheduleId: string, since: number): Promise<boolean> {
    const rows = await this.getDb().select({ id: scheduleRuns.id }).from(scheduleRuns).where(and(
      eq(scheduleRuns.scheduleId, scheduleId), gte(scheduleRuns.firedAt, since),
      eq(scheduleRuns.triggerSource, 'pr-status'), eq(scheduleRuns.status, 'success'),
    )).limit(1);
    return rows.length > 0;
  }

  async hasSuccessfulRunSince(scheduleId: string, since: number): Promise<boolean> {
    const rows = await this.getDb().select({ id: scheduleRuns.id }).from(scheduleRuns).where(and(
      eq(scheduleRuns.scheduleId, scheduleId), gte(scheduleRuns.firedAt, since),
      eq(scheduleRuns.status, 'success'),
    )).limit(1);
    return rows.length > 0;
  }

  async listRuns(scheduleId: string, limit?: number): Promise<ScheduleRun[]> {
    const db = this.getDb();
    const cap = typeof limit === 'number' && limit > 0 ? Math.floor(limit) : 50;
    const [scheduleRow] = await db
      .select()
      .from(schedules)
      .where(eq(schedules.id, scheduleId))
      .limit(1);
    const rows = await db
      .select({ run: scheduleRuns, recovered: failureRecoveredSql('schedule_runs') })
      .from(scheduleRuns)
      .where(eq(scheduleRuns.scheduleId, scheduleId))
      .orderBy(desc(scheduleRuns.firedAt))
      .limit(cap);
    const runs = await this.hydrateRunCostsFromMessages(db, rows.map(({ run, recovered }) => ({
      ...scheduleRunToCamel(run), ...(recovered ? { failureRecovered: true } : {}),
    })));
    if (!scheduleRow) return runs;

    const linkedSessionIds = new Set(
      runs.map((run) => run.sessionId).filter((id): id is string => Boolean(id)),
    );
    const legacyAliases = await this.listLegacyAliasesForSchedule(db, scheduleToCamel(scheduleRow));
    const legacyRuns = await this.listLegacySessionRuns(
      db,
      scheduleRow.id,
      linkedSessionIds,
      legacyAliases,
    );
    return [...runs, ...legacyRuns].sort((a, b) => b.firedAt - a.firedAt).slice(0, cap);
  }

  private async hydrateRunCostsFromMessages(
    db: SchedulerDrizzleDb,
    runs: ScheduleRun[],
  ): Promise<ScheduleRun[]> {
    const attributableRunIds = new Set(
      runs.filter((run) => run.costAttribution !== 'legacy').map((run) => run.id),
    );
    const sessionIds = new Set(
      runs
        .filter((run) => attributableRunIds.has(run.id))
        .map((run) => run.sessionId)
        .filter((id): id is string => Boolean(id)),
    );
    if (attributableRunIds.size === 0 || sessionIds.size === 0) {
      return runs;
    }

    const rows: { agentMeta: string | null }[] = [];
    for (const sessionIdChunk of chunkArray([...sessionIds], SQLITE_IN_CHUNK_SIZE)) {
      rows.push(...await db.select({ agentMeta: messages.agentMeta }).from(messages)
        .where(and(inArray(messages.sessionId, sessionIdChunk), inArray(messages.role, ['user', 'assistant']))));
    }
    const ledger = new Map<
      string,
      { costValues: RegionalMoney[]; estimatedValues: RegionalMoney[]; totalTokens: number }
    >();
    for (const row of rows) {
      const origin = scheduleOriginFromAgentMeta(row.agentMeta);
      if (!origin?.runId || !attributableRunIds.has(origin.runId)) continue;
      const cost = turnCostFromAgentMeta(row.agentMeta);
      const current = ledger.get(origin.runId) ?? {
        costValues: [],
        estimatedValues: [],
        totalTokens: 0,
      };
      if (cost.costMoney) current.costValues.push(cost.costMoney);
      current.estimatedValues.push(...cost.estimates);
      current.totalTokens += cost.totalTokens;
      ledger.set(origin.runId, current);
    }

    return runs.map((run) => {
      const persisted = ledger.get(run.id);
      if (!persisted) return run;
      if (run.costAttribution === 'unavailable' && !persisted.costValues.length && !persisted.estimatedValues.length) {
        return persisted.totalTokens > 0 ? { ...run, totalTokens: persisted.totalTokens } : run;
      }
      if (run.costAttribution === 'direct') {
        const costValues = [
          ...(run.costMoney && run.costMoney.amount > 0 ? [run.costMoney] : []),
          ...persisted.costValues,
        ];
        const estimatedValues = [
          ...(run.estimatedValueAmounts ?? (run.estimatedValueMoney ? [run.estimatedValueMoney] : [])),
          ...persisted.estimatedValues,
        ];
        return {
          ...run,
          ...(persisted.totalTokens > 0 ? { totalTokens: persisted.totalTokens } : {}),
          costMoney:
            addCompatibleRegionalMoney(costValues, run.costMoney?.currency) ?? zeroUsageMoney(),
          ...mixedEstimateAmounts(estimatedValues),
          estimatedValueMoney:
            addCompatibleRegionalMoney(estimatedValues, run.estimatedValueMoney?.currency) ??
            zeroUsageMoney('value-estimate'),
          costAttribution: 'exact',
        };
      }
      if (run.costAttribution === 'mixed') {
        return {
          ...run,
          ...(persisted.totalTokens > 0 ? { totalTokens: persisted.totalTokens } : {}),
          costAttribution: 'exact',
        };
      }
      return {
        ...run,
        ...(persisted.totalTokens > 0 ? { totalTokens: persisted.totalTokens } : {}),
        costMoney: addCompatibleRegionalMoney(persisted.costValues) ?? zeroUsageMoney(),
        ...mixedEstimateAmounts(persisted.estimatedValues),
        estimatedValueMoney:
          addCompatibleRegionalMoney(persisted.estimatedValues) ?? zeroUsageMoney('value-estimate'),
        costAttribution: 'exact',
      };
    });
  }

  async listSidebarIndexRuns(options?: ScheduleSidebarIndexRunsOptions): Promise<ScheduleSidebarIndexRun[]> {
    const compact = options?.compact === true;
    const mode = compact ? 'compact' : 'full';
    const inFlight = this.sidebarIndexInFlights[mode];
    if (inFlight && inFlight.generation === this.sidebarIndexGeneration) {
      return inFlight.promise;
    }
    const generation = this.sidebarIndexGeneration;
    const promise = runAsBackgroundDbRpc(async () => {
    const db = this.getDb();
    const compactLegacySessions = compact ? await selectLegacySidebarSessions(db, true) : undefined;
    const revision = JSON.stringify([await this.readSidebarIndexRevision(compact), compactLegacySessions]);
    const cached = this.sidebarIndexCaches[mode];
    if (
      generation === this.sidebarIndexGeneration &&
      cached &&
      cached.revision === revision
    ) {
      return cached.runs;
    }
    let indexedRuns: ScheduleSidebarIndexRun[];
    if (compact) {
      const compactProjection = {
        runId: scheduleRuns.id,
        scheduleId: schedules.id,
        scheduleName: schedules.name,
        scheduleStatus: schedules.status,
        scheduleSource: schedules.source,
        nextFireAt: schedules.nextFireAt,
        sessionId: scheduleRuns.sessionId,
        status: scheduleRuns.status,
        readAt: scheduleRuns.readAt,
        firedAt: scheduleRuns.firedAt,
        finishedAt: scheduleRuns.finishedAt,
        failureRecovered: failureRecoveredSql('schedule_runs'),
        preRunTransientQuiet: quietPrecheckFailureSql('schedule_runs'),
        failureKind: failureKindSql('schedule_runs'),
        errorMsg: scheduleRuns.errorMsg,
        preRunBlocked: sql<number | null>`CASE WHEN json_valid(schedule_runs.pre_run_hook_result)
          THEN json_extract(schedule_runs.pre_run_hook_result, '$.decision') = 'block'
            AND json_extract(schedule_runs.pre_run_hook_result, '$.status') IN ('failed', 'timed_out') END`,
        precheckContext: sql<string | null>`CASE WHEN json_valid(schedule_runs.pre_run_hook_result)
          THEN CASE WHEN json_type(schedule_runs.pre_run_hook_result, '$.precheckContext') = 'object'
          THEN json_extract(schedule_runs.pre_run_hook_result, '$.precheckContext') END END`,
        prCheckDiagnosis: sql<string | null>`CASE WHEN json_valid(schedule_runs.pre_run_hook_result)
          THEN CASE WHEN json_type(schedule_runs.pre_run_hook_result, '$.prCheckDiagnosis') = 'object'
          THEN json_extract(schedule_runs.pre_run_hook_result, '$.prCheckDiagnosis') END END`,
        missingPlugin: sql<string | null>`CASE WHEN json_valid(schedule_runs.pre_run_hook_result)
          THEN json_extract(schedule_runs.pre_run_hook_result, '$.missingPlugin') END`,
      };
      const compactArchivedProjection = {
        runId: scheduleRuns.id,
        scheduleId: schedules.id,
        scheduleName: schedules.name,
        scheduleStatus: schedules.status,
        scheduleSource: schedules.source,
        sessionId: scheduleRuns.sessionId,
        status: scheduleRuns.status,
        readAt: scheduleRuns.readAt,
        firedAt: scheduleRuns.firedAt,
        failureRecovered: failureRecoveredSql('schedule_runs'),
        preRunTransientQuiet: quietPrecheckFailureSql('schedule_runs'),
      };
      const activeLatestRows = await db
        .select(compactProjection)
        .from(scheduleSessionLatestRuns)
        .innerJoin(sessions, eq(scheduleSessionLatestRuns.sessionId, sessions.id))
        .innerJoin(scheduleRuns, eq(scheduleSessionLatestRuns.runId, scheduleRuns.id))
        .innerJoin(schedules, eq(scheduleRuns.scheduleId, schedules.id))
        .where(and(eq(sessions.status, 'active'), isNotNull(scheduleRuns.sessionId), publicScheduleRunWhere()))
        .orderBy(asc(scheduleSessionLatestRuns.sessionId));
      const recentArchivedRows = await db
        .select(compactArchivedProjection)
        .from(scheduleSessionLatestRuns)
        .innerJoin(sessions, eq(scheduleSessionLatestRuns.sessionId, sessions.id))
        .innerJoin(scheduleRuns, eq(scheduleSessionLatestRuns.runId, scheduleRuns.id))
        .innerJoin(schedules, eq(scheduleRuns.scheduleId, schedules.id))
        .where(and(eq(sessions.status, 'archived'), isNotNull(scheduleRuns.sessionId), publicScheduleRunWhere()))
        .orderBy(desc(scheduleSessionLatestRuns.firedAt), desc(scheduleSessionLatestRuns.sessionId))
        .limit(COMPACT_SIDEBAR_INDEX_RECENT_ARCHIVED_LIMIT);
      const unreadRows = await db
        .select(compactProjection)
        .from(scheduleRuns)
        .innerJoin(sessions, eq(scheduleRuns.sessionId, sessions.id))
        .innerJoin(schedules, eq(scheduleRuns.scheduleId, schedules.id))
        .where(and(
          inArray(scheduleRuns.id, recentUnreadRunIds),
          eq(sessions.status, 'active'),
          inArray(scheduleRuns.status, ['success', 'failed', 'interrupted']),
          sql`NOT ${failureRecoveredSql('schedule_runs')}`,
        ))
        .orderBy(desc(scheduleRuns.firedAt), desc(scheduleRuns.id));
      const runningRows = await db
        .select(compactProjection)
        .from(scheduleRuns)
        .innerJoin(schedules, eq(scheduleRuns.scheduleId, schedules.id))
        .where(and(eq(scheduleRuns.status, 'running'), publicScheduleRunWhere()))
        .orderBy(asc(scheduleRuns.id));
      const latestFailedRows = await db
        .select(compactProjection)
        .from(scheduleSessionLatestRuns)
        .innerJoin(sessions, eq(scheduleSessionLatestRuns.sessionId, sessions.id))
        .innerJoin(
          scheduleRuns,
          eq(scheduleRuns.id, latestUnresolvedFailureId(scheduleSessionLatestRuns.sessionId)),
        )
        .innerJoin(schedules, eq(scheduleRuns.scheduleId, schedules.id))
        .where(and(eq(sessions.status, 'active'), publicScheduleRunWhere()))
        .orderBy(asc(scheduleSessionLatestRuns.sessionId));
      const latestRealFailedRows = await db
        .select(compactProjection)
        .from(scheduleSessionLatestRuns)
        .innerJoin(sessions, eq(scheduleSessionLatestRuns.sessionId, sessions.id))
        .innerJoin(
          scheduleRuns,
          eq(scheduleRuns.id, latestUnresolvedFailureId(scheduleSessionLatestRuns.sessionId, 'failed')),
        )
        .innerJoin(schedules, eq(scheduleRuns.scheduleId, schedules.id))
        .where(and(eq(sessions.status, 'active'), publicScheduleRunWhere()))
        .orderBy(asc(scheduleSessionLatestRuns.sessionId));

      const latestRunIds = new Set([
        ...activeLatestRows.map((row) => row.runId),
        ...recentArchivedRows.map((row) => row.runId),
      ]);
      const unreadOldestFirst = unreadRows.slice().reverse();
      const unreadRunIds = new Set(unreadOldestFirst.map((row) => row.runId));
      const retainedRunIds = new Set([...latestRunIds, ...unreadRunIds]);
      const retainedFailureRows = [...latestFailedRows, ...latestRealFailedRows].filter((row) => {
        if (retainedRunIds.has(row.runId)) return false;
        retainedRunIds.add(row.runId);
        return true;
      });
      const mapCompactActiveRow = (row: (typeof activeLatestRows)[number]): ScheduleSidebarIndexRun | null => {
        if (toScheduleSource(row.scheduleSource) === 'bot') return null;
        const isFailure = row.status === 'failed' || row.status === 'interrupted';
        const recovered = isFailure && Boolean(row.failureRecovered);
        return {
          runId: row.runId,
          scheduleId: row.scheduleId,
          scheduleName: row.scheduleName,
          scheduleStatus: row.scheduleStatus,
          ...(row.scheduleStatus === 'active' && row.nextFireAt != null ? { nextFireAt: row.nextFireAt } : {}),
          ...(row.sessionId != null ? { sessionId: row.sessionId } : {}),
          status: row.status,
          ...(row.readAt != null ? { readAt: row.readAt } : {}),
          ...(row.firedAt != null ? { firedAt: row.firedAt } : {}),
          ...(recovered ? { failureRecovered: true } : {}),
          ...(row.preRunTransientQuiet === 1 ? { preRunTransientQuiet: true as const } : {}),
          ...(isFailure && !recovered ? {
            ...(row.finishedAt != null ? { finishedAt: row.finishedAt } : {}),
            ...(row.failureKind ? { failureKind: row.failureKind } : {}),
            ...(row.status === 'failed' ? {
              ...(row.preRunBlocked === 1 && row.precheckContext ? { precheckContext: readPrecheckContext(JSON.parse(row.precheckContext)) } : {}),
              ...(row.preRunBlocked === 1 ? { preRunBlocked: true as const } : {}),
              ...(truncateCompactScheduleErrorMsg(row.errorMsg) !== undefined
                ? { errorMsg: truncateCompactScheduleErrorMsg(row.errorMsg) }
                : {}),
              ...(row.prCheckDiagnosis ? { prCheckDiagnosis: readPrCheckDiagnosis(JSON.parse(row.prCheckDiagnosis)) } : {}),
              ...missingPluginField(row.missingPlugin),
            } : {}),
          } : {}),
        };
      };
      const mapCompactArchivedRow = (row: (typeof recentArchivedRows)[number]): ScheduleSidebarIndexRun | null => {
        if (toScheduleSource(row.scheduleSource) === 'bot') return null;
        const isFailure = row.status === 'failed' || row.status === 'interrupted';
        const recovered = isFailure && Boolean(row.failureRecovered);
        return {
          runId: row.runId,
          scheduleId: row.scheduleId,
          scheduleName: row.scheduleName,
          scheduleStatus: row.scheduleStatus,
          ...(row.sessionId != null ? { sessionId: row.sessionId } : {}),
          status: row.status,
          ...(row.readAt != null ? { readAt: row.readAt } : {}),
          ...(row.firedAt != null ? { firedAt: row.firedAt } : {}),
          ...(recovered ? { failureRecovered: true } : {}),
          ...(row.preRunTransientQuiet === 1 ? { preRunTransientQuiet: true as const } : {}),
        };
      };
      const mapped: Array<ScheduleSidebarIndexRun | null> = [
        ...unreadOldestFirst.filter((row) => !latestRunIds.has(row.runId)).map(mapCompactActiveRow),
        ...retainedFailureRows.map(mapCompactActiveRow),
        ...runningRows
          .filter((row) => !latestRunIds.has(row.runId))
          .map((row) => mapCompactActiveRow({ ...row, sessionId: null })),
        ...recentArchivedRows.slice().reverse().map(mapCompactArchivedRow),
        ...activeLatestRows.map(mapCompactActiveRow),
      ];
      indexedRuns = mapped.filter((run): run is ScheduleSidebarIndexRun => run !== null);
    } else {
      const projection = {
        runId: scheduleRuns.id,
        scheduleId: schedules.id,
        scheduleName: schedules.name,
        scheduleStatus: schedules.status,
        scheduleSource: schedules.source,
        nextFireAt: schedules.nextFireAt,
        workingDir: schedules.workingDir,
        projectConfigId: schedules.projectConfigId,
        sessionId: scheduleRuns.sessionId,
        status: scheduleRuns.status,
        costAttribution: scheduleRuns.costAttribution,
        readAt: scheduleRuns.readAt,
        firedAt: scheduleRuns.firedAt,
        finishedAt: scheduleRuns.finishedAt,
        canSwitchPluginEngine: canSwitchRunPluginEngine(),
        failureRecovered: failureRecoveredSql('schedule_runs'),
        preRunTransientQuiet: quietPrecheckFailureSql('schedule_runs'),
        failureKind: failureKindSql('schedule_runs'),
        errorMsg: scheduleRuns.errorMsg,
        preRunBlocked: sql<number | null>`CASE WHEN json_valid(schedule_runs.pre_run_hook_result)
          THEN json_extract(schedule_runs.pre_run_hook_result, '$.decision') = 'block'
            AND json_extract(schedule_runs.pre_run_hook_result, '$.status') IN ('failed', 'timed_out') END`,
        precheckContext: sql<string | null>`CASE WHEN json_valid(schedule_runs.pre_run_hook_result)
          THEN CASE WHEN json_type(schedule_runs.pre_run_hook_result, '$.precheckContext') = 'object'
          THEN json_extract(schedule_runs.pre_run_hook_result, '$.precheckContext') END END`,
        prCheckDiagnosis: sql<string | null>`CASE WHEN json_valid(schedule_runs.pre_run_hook_result)
          THEN CASE WHEN json_type(schedule_runs.pre_run_hook_result, '$.prCheckDiagnosis') = 'object'
          THEN json_extract(schedule_runs.pre_run_hook_result, '$.prCheckDiagnosis') END END`,
        missingPlugin: sql<string | null>`CASE WHEN json_valid(schedule_runs.pre_run_hook_result)
          THEN json_extract(schedule_runs.pre_run_hook_result, '$.missingPlugin') END`,
      };
      const latestSessionRows = await db
        .select(projection)
        .from(scheduleSessionLatestRuns)
        .innerJoin(scheduleRuns, eq(scheduleSessionLatestRuns.runId, scheduleRuns.id))
        .innerJoin(schedules, eq(scheduleRuns.scheduleId, schedules.id))
        .where(and(isNotNull(scheduleRuns.sessionId), publicScheduleRunWhere()));
      const unreadRows = await db
        .select(projection)
        .from(scheduleRuns)
        .innerJoin(schedules, eq(scheduleRuns.scheduleId, schedules.id))
        .where(inArray(scheduleRuns.id, recentUnreadRunIds))
        .orderBy(desc(scheduleRuns.firedAt), desc(scheduleRuns.id));
      const runningRows = await db
        .select(projection)
        .from(scheduleRuns)
        .innerJoin(schedules, eq(scheduleRuns.scheduleId, schedules.id))
        .where(and(eq(scheduleRuns.status, 'running'), publicScheduleRunWhere()));
      const latestFailedRows = await db
        .select(projection)
        .from(scheduleSessionLatestRuns)
        .innerJoin(
          scheduleRuns,
          eq(scheduleRuns.id, latestUnresolvedFailureId(scheduleSessionLatestRuns.sessionId)),
        )
        .innerJoin(schedules, eq(scheduleRuns.scheduleId, schedules.id))
        .where(publicScheduleRunWhere());
      const latestRealFailedRows = await db
        .select(projection)
        .from(scheduleSessionLatestRuns)
        .innerJoin(
          scheduleRuns,
          eq(scheduleRuns.id, latestUnresolvedFailureId(scheduleSessionLatestRuns.sessionId, 'failed')),
        )
        .innerJoin(schedules, eq(scheduleRuns.scheduleId, schedules.id))
        .where(publicScheduleRunWhere());
      const latestRunIds = new Set(latestSessionRows.map((row) => row.runId));
      const unreadOldestFirst = unreadRows.slice().reverse();
      const unreadRunIds = new Set(unreadOldestFirst.map((row) => row.runId));
      const retainedRunIds = new Set([...latestRunIds, ...unreadRunIds]);
      const retainedFailureRows = [...latestFailedRows, ...latestRealFailedRows].filter((row) => {
        if (retainedRunIds.has(row.runId)) return false;
        retainedRunIds.add(row.runId);
        return true;
      });
      const rows = [
        ...unreadOldestFirst.filter((row) => !latestRunIds.has(row.runId)),
        ...retainedFailureRows,
        ...runningRows
          .filter((row) => !latestRunIds.has(row.runId))
          .map((row) => ({ ...row, sessionId: null })),
        ...latestSessionRows,
      ];

      indexedRuns = rows.map((row) => ({
        runId: row.runId,
        scheduleId: row.scheduleId,
        scheduleName: row.scheduleName,
        scheduleStatus: row.scheduleStatus,
        scheduleSource: toScheduleSource(row.scheduleSource),
        nextFireAt: row.nextFireAt ?? undefined,
        workingDir: row.workingDir ?? undefined,
        projectConfigId: row.projectConfigId ?? undefined,
        sessionId: row.sessionId ?? undefined,
        status: row.status,
        costAttribution: row.costAttribution ?? undefined,
        readAt: row.readAt ?? undefined,
        firedAt: row.firedAt ?? undefined,
        ...(row.canSwitchPluginEngine && row.sessionId ? { canSwitchPluginEngine: true as const } : {}),
        ...(row.status === 'failed' || row.status === 'interrupted' ? {
          finishedAt: row.finishedAt ?? undefined,
          failureRecovered: Boolean(row.failureRecovered),
          failureKind: row.failureKind,
          ...(row.status === 'failed' && row.preRunBlocked === 1 && row.precheckContext ? { precheckContext: readPrecheckContext(JSON.parse(row.precheckContext)) } : {}),
          ...(row.status === 'failed' && row.preRunBlocked === 1 ? { preRunBlocked: true as const } : {}),
          ...(row.status === 'failed' && row.preRunTransientQuiet === 1 ? { preRunTransientQuiet: true as const } : {}),
          errorMsg: row.errorMsg ?? undefined,
          prCheckDiagnosis: row.prCheckDiagnosis ? readPrCheckDiagnosis(JSON.parse(row.prCheckDiagnosis)) : undefined,
          ...missingPluginField(row.missingPlugin),
        } : {}),
      }));
    }

    const linkedSessionIds = new Set(
      indexedRuns.map((run) => run.sessionId).filter((id): id is string => Boolean(id)),
    );
    const scheduleByLegacyKey = await DrizzleScheduleStorage.listSchedulesByLegacyKey(db);
    const legacySessions =
      scheduleByLegacyKey.size === 0
        ? []
        : compactLegacySessions ?? await selectLegacySidebarSessions(db, false);
    const legacyRuns: ScheduleSidebarIndexRun[] = [];

    for (const session of legacySessions) {
      if (linkedSessionIds.has(session.id)) continue;
      const name = legacyScheduleNameFromSessionTitle(session.title);
      if (!name) continue;
      const schedule = scheduleByLegacyKey.get(
        legacyScheduleKey({
          name,
          workspaceKind: session.workspaceKind,
          workingDir: session.workingDir,
        }),
      );
      if (!schedule) continue;
      if (compact && schedule.source === 'bot') continue;

      legacyRuns.push(compact ? {
        runId: `${LEGACY_SESSION_RUN_ID_PREFIX}${session.id}`,
        scheduleId: schedule.id,
        scheduleName: schedule.name,
        scheduleStatus: schedule.status,
        ...(schedule.status === 'active' && schedule.nextFireAt !== undefined ? { nextFireAt: schedule.nextFireAt } : {}),
        sessionId: session.id,
        status: 'success',
        readAt: session.updatedAt,
      } : {
        runId: `${LEGACY_SESSION_RUN_ID_PREFIX}${session.id}`,
        scheduleId: schedule.id,
        scheduleName: schedule.name,
        scheduleStatus: schedule.status,
        scheduleSource: schedule.source,
        nextFireAt: schedule.nextFireAt,
        workingDir: schedule.workingDir,
        projectConfigId: schedule.projectConfigId,
        sessionId: session.id,
        status: 'success',
        readAt: session.updatedAt,
      });
    }

    const runs = [...indexedRuns, ...legacyRuns].filter((run) => run.scheduleSource !== 'bot');
    if (generation === this.sidebarIndexGeneration) {
      this.sidebarIndexCaches[mode] = { generation, revision, runs };
    }
    return runs;
    }).finally(() => {
      if (this.sidebarIndexInFlights[mode]?.promise === promise) {
        delete this.sidebarIndexInFlights[mode];
      }
    });
    this.sidebarIndexInFlights[mode] = { generation, promise };
    return promise;
  }

  async canSwitchCompletedAutomationSession(sessionId: string): Promise<boolean> {
    const [run] = await this.getDb()
      .select({ eligible: canSwitchRunPluginEngine() })
      .from(scheduleSessionLatestRuns)
      .innerJoin(scheduleRuns, eq(scheduleSessionLatestRuns.runId, scheduleRuns.id))
      .innerJoin(schedules, eq(scheduleRuns.scheduleId, schedules.id))
      .where(and(eq(scheduleSessionLatestRuns.sessionId, sessionId), publicScheduleRunWhere()))
      .limit(1);
    return run?.eligible === true;
  }

  async listCostSummaries(): Promise<ScheduleCostSummary[]> {
    const db = this.getDb();
    const runCostRows = (await db.select().from(scheduleRuns)).map(scheduleRunToCamel);

    const bySchedule = new Map<string, ScheduleTurnCostState>();
    const linkedSessionIds = new Set<string>();
    const linkedScheduleIds = new Set<string>();
    for (const row of runCostRows) {
      linkedScheduleIds.add(row.scheduleId);
      if (row.sessionId) linkedSessionIds.add(row.sessionId);
    }

    const scheduleByLegacyKey = await DrizzleScheduleStorage.listSchedulesByLegacyKey(db);

    const legacySessions = await db
      .select({
        id: sessions.id,
        title: sessions.title,
        workspaceKind: sessions.workspaceKind,
        workingDir: sessions.workingDir,
        totalCostUsd: sessions.totalCostUsd,
      })
      .from(sessions)
      .where(legacyTitleWhere());

    const legacySessionScheduleIds = new Map<string, string>();
    const scanSessionIds = new Set(linkedSessionIds);
    for (const session of legacySessions) {
      const name = legacyScheduleNameFromSessionTitle(session.title);
      if (!name) continue;
      const schedule = scheduleByLegacyKey.get(
        legacyScheduleKey({
          name,
          workspaceKind: session.workspaceKind,
          workingDir: session.workingDir,
        }),
      );
      if (!schedule) continue;
      legacySessionScheduleIds.set(session.id, schedule.id);
      scanSessionIds.add(session.id);
      linkedScheduleIds.add(schedule.id);
    }

    const messageRows: Pick<typeof messages.$inferSelect, 'sessionId' | 'role' | 'agentMeta' | 'createdAt' | 'id'>[] = [];
    for (const sessionIdChunk of chunkArray([...scanSessionIds], SQLITE_IN_CHUNK_SIZE)) {
      messageRows.push(...await db.select({
        sessionId: messages.sessionId,
        role: messages.role,
        agentMeta: messages.agentMeta,
        createdAt: messages.createdAt,
        id: messages.id,
      }).from(messages).where(and(
        inArray(messages.sessionId, sessionIdChunk),
        inArray(messages.role, ['user', 'assistant']),
      )).orderBy(
        messages.sessionId,
        messages.createdAt,
        sql`case ${messages.role} when 'user' then 0 else 1 end`,
        messages.id,
      ));
    }

    let activeSessionId: string | null = null;
    let activeScheduleId: string | null = null;
    const messageCostRunIds = new Set<string>();
    const messageCostByRunId = new Map<string, ScheduleMoneyValues>();
    const legacyMessageCostBySessionId = new Map<string, number>();
    for (const row of messageRows) {
      if (row.sessionId !== activeSessionId) {
        activeSessionId = row.sessionId;
        activeScheduleId = null;
      }
      if (row.role === 'user') {
        activeScheduleId = scheduleOriginFromAgentMeta(row.agentMeta)?.scheduleId ?? null;
      }
      if (row.role !== 'assistant' && row.role !== 'user') continue;
      const turnCost = turnCostFromAgentMeta(row.agentMeta);
      const cost = turnCost.costMoney?.amount ?? 0;
      if (cost <= 0 && !turnCost.estimates.length) continue;
      if (turnCost.legacyProjectedActualAmount > 0) {
        legacyMessageCostBySessionId.set(
          row.sessionId,
          (legacyMessageCostBySessionId.get(row.sessionId) ?? 0) +
            turnCost.legacyProjectedActualAmount,
        );
      }
      const assistantOrigin = scheduleOriginFromAgentMeta(row.agentMeta);
      const assistantScheduleId = assistantOrigin?.scheduleId;
      const assistantRunId = assistantOrigin?.runId;
      const attributedScheduleId = assistantScheduleId ?? activeScheduleId;
      if (!attributedScheduleId || !linkedScheduleIds.has(attributedScheduleId)) {
        continue;
      }
      if (assistantRunId) {
        messageCostRunIds.add(assistantRunId);
        const runCost = messageCostByRunId.get(assistantRunId) ?? emptyScheduleMoneyValues();
        if (turnCost.costMoney) runCost.costValues.push(turnCost.costMoney);
        runCost.estimatedValueValues.push(...turnCost.estimates);
        messageCostByRunId.set(assistantRunId, runCost);
      }
      const entry = bySchedule.get(attributedScheduleId) ?? emptyScheduleTurnCostState();
      entry.sessionIds.add(row.sessionId);
      if (turnCost.costMoney) {
        entry.costValues.push(turnCost.costMoney);
      }
      entry.estimatedValueValues.push(...turnCost.estimates);
      noteLatestCurrency(entry, turnCost.costMoney, row.createdAt);
      noteLatestCurrency(entry, turnCost.estimates[0] ?? null, row.createdAt);
      const sessionCost = entry.sessionCosts.get(row.sessionId) ?? emptyScheduleMoneyValues();
      if (turnCost.costMoney) {
        sessionCost.costValues.push(turnCost.costMoney);
      }
      sessionCost.estimatedValueValues.push(...turnCost.estimates);
      noteLatestCurrency(sessionCost, turnCost.costMoney, row.createdAt);
      noteLatestCurrency(sessionCost, turnCost.estimates[0] ?? null, row.createdAt);
      entry.sessionCosts.set(row.sessionId, sessionCost);
      bySchedule.set(attributedScheduleId, entry);
    }

    const appendRunMoney = (
      entry: ScheduleTurnCostState,
      sessionId: string | undefined,
      costMoney: RegionalMoney | null,
      estimatedValueMoney: RegionalMoney | null,
      at: number,
    ): void => {
      if (costMoney && costMoney.amount > 0) entry.costValues.push(costMoney);
      if (estimatedValueMoney && estimatedValueMoney.amount > 0) {
        entry.estimatedValueValues.push(estimatedValueMoney);
      }
      noteLatestCurrency(entry, costMoney, at);
      noteLatestCurrency(entry, estimatedValueMoney, at);
      if (!sessionId) return;
      entry.sessionIds.add(sessionId);
      const sessionCost = entry.sessionCosts.get(sessionId) ?? emptyScheduleMoneyValues();
      if (costMoney && costMoney.amount > 0) sessionCost.costValues.push(costMoney);
      if (estimatedValueMoney && estimatedValueMoney.amount > 0) {
        sessionCost.estimatedValueValues.push(estimatedValueMoney);
      }
      noteLatestCurrency(sessionCost, costMoney, at);
      noteLatestCurrency(sessionCost, estimatedValueMoney, at);
      entry.sessionCosts.set(sessionId, sessionCost);
    };
    const remainingMoney = (
      total: RegionalMoney | undefined,
      messageValues: readonly RegionalMoney[],
    ): RegionalMoney | null => {
      if (!total || total.amount <= 0) return null;
      if (messageValues.length === 0) return total;
      const messageTotal = addCompatibleRegionalMoney(messageValues, total.currency);
      if (!messageTotal) return total;
      if (messageTotal.currency !== total.currency) return total;
      const amount = Math.max(0, total.amount - messageTotal.amount);
      return amount > 0 ? { ...total, amount } : null;
    };

    for (const run of runCostRows) {
      if (run.costAttribution === 'unavailable' && run.status !== 'running') {
        if (messageCostRunIds.has(run.id)) continue;
        const entry = bySchedule.get(run.scheduleId) ?? emptyScheduleTurnCostState();
        entry.hasUnavailableCost = true;
        appendRunMoney(entry, run.sessionId, null, null, run.firedAt);
        bySchedule.set(run.scheduleId, entry);
        continue;
      }
      if (
        run.costAttribution === 'zero' &&
        run.status !== 'running' &&
        !messageCostRunIds.has(run.id)
      ) {
        const entry = bySchedule.get(run.scheduleId) ?? emptyScheduleTurnCostState();
        appendRunMoney(entry, run.sessionId, null, null, run.firedAt);
        bySchedule.set(run.scheduleId, entry);
        continue;
      }
      if (run.costAttribution === 'direct' || run.costAttribution === 'mixed') {
        const messageCost = messageCostByRunId.get(run.id);
        const costMoney =
          run.costAttribution === 'direct'
            ? (run.costMoney ?? null)
            : remainingMoney(run.costMoney, messageCost?.costValues ?? []);
        const estimates = run.estimatedValueAmounts ?? (run.estimatedValueMoney ? [run.estimatedValueMoney] : []);
        const entry = bySchedule.get(run.scheduleId) ?? emptyScheduleTurnCostState();
        appendRunMoney(entry, run.sessionId, costMoney, null, run.firedAt);
        for (const value of estimates) {
          const remainder = run.costAttribution === 'direct' ? value : remainingMoney(value, messageCost?.estimatedValueValues ?? []);
          if (remainder) appendRunMoney(entry, run.sessionId, null, remainder, run.firedAt);
        }
        bySchedule.set(run.scheduleId, entry);
        continue;
      }
      if (run.costAttribution !== 'exact') continue;
      const messageCost = messageCostByRunId.get(run.id);
      if (messageCost) continue;
      const entry = bySchedule.get(run.scheduleId) ?? emptyScheduleTurnCostState();
      appendRunMoney(
        entry,
        run.sessionId,
        run.costMoney ?? null,
        null,
        run.firedAt,
      );
      for (const value of run.estimatedValueAmounts ?? (run.estimatedValueMoney ? [run.estimatedValueMoney] : [])) {
        appendRunMoney(entry, run.sessionId, null, value, run.firedAt);
      }
      bySchedule.set(run.scheduleId, entry);
    }

    for (const session of legacySessions) {
      const scheduleId = legacySessionScheduleIds.get(session.id);
      if (!scheduleId) continue;

      const entry = bySchedule.get(scheduleId) ?? emptyScheduleTurnCostState();
      entry.sessionIds.add(session.id);
      const cost = Number(session.totalCostUsd ?? 0);
      if (Number.isFinite(cost) && cost > 0) {
        const projectedLegacyCost = legacyUsdMoney(cost);
        const alreadyCountedMessageCost = legacyMessageCostBySessionId.get(session.id) ?? 0;
        const legacyCost = Math.max(0, projectedLegacyCost.amount - alreadyCountedMessageCost);
        const legacyMoney: RegionalMoney = {
          ...projectedLegacyCost,
          amount: legacyCost,
        };
        if (legacyCost > 0) {
          entry.costValues.push(legacyMoney);
          noteLatestCurrency(entry, legacyMoney, 0);
        }
        const sessionCost = entry.sessionCosts.get(session.id) ?? emptyScheduleMoneyValues();
        if (legacyCost > 0) {
          sessionCost.costValues.push(legacyMoney);
          noteLatestCurrency(sessionCost, legacyMoney, 0);
        }
        entry.sessionCosts.set(session.id, sessionCost);
      }
      bySchedule.set(scheduleId, entry);
    }

    return [...bySchedule.entries()].map(([scheduleId, summary]) => {
      const totalMoney =
        addCompatibleRegionalMoney(summary.costValues, summary.latestCurrency) ?? zeroUsageMoney();
      const totalEstimatedValueMoney =
        addCompatibleRegionalMoney(summary.estimatedValueValues, summary.latestCurrency) ??
        zeroUsageMoney('value-estimate');
      const estimateAmounts = sumMoneyByCurrency(summary.estimatedValueValues);
      return {
        scheduleId,
        totalMoney,
        totalEstimatedValueMoney,
        ...(estimateAmounts.length > 1 && { totalEstimatedValueAmounts: estimateAmounts }),
        ...(totalMoney.currency === 'USD' && { totalCostUsd: totalMoney.amount }),
        ...(totalEstimatedValueMoney.currency === 'USD' && { totalEstimatedValueUsd: totalEstimatedValueMoney.amount }),
        ...(summary.hasUnavailableCost ? { hasUnavailableCost: true } : {}),
        sessionCount: summary.sessionIds.size,
        sessions: [...summary.sessionCosts.entries()].map(([sessionId, costs]) => {
          const money =
            addCompatibleRegionalMoney(costs.costValues, costs.latestCurrency) ?? zeroUsageMoney();
          const estimatedMoney =
            addCompatibleRegionalMoney(costs.estimatedValueValues, costs.latestCurrency) ??
            zeroUsageMoney('value-estimate');
          const sessionEstimates = sumMoneyByCurrency(costs.estimatedValueValues);
          return {
            sessionId,
            totalMoney: money,
            totalEstimatedValueMoney: estimatedMoney,
            ...(sessionEstimates.length > 1 && { totalEstimatedValueAmounts: sessionEstimates }),
            ...(money.currency === 'USD' && { totalCostUsd: money.amount }),
            ...(estimatedMoney.currency === 'USD' && { totalEstimatedValueUsd: estimatedMoney.amount }),
          };
        }),
      };
    });
  }

  async deleteRun(id: string, options?: { excludeBotSchedules?: boolean }): Promise<ScheduleRun | null> {
    const db = this.getDb();
    const condition = and(
      eq(scheduleRuns.id, id),
      options?.excludeBotSchedules ? publicScheduleRunWhere() : undefined,
    );
    const [row] = await db.select().from(scheduleRuns).where(condition).limit(1);
    if (!row) return null;
    this.admitWrite();
    await db.delete(scheduleRuns).where(condition);
    this.bumpSidebarIndexCache();
    return scheduleRunToCamel(row);
  }

  async deleteOrphanRuns(): Promise<number> {
    const db = this.getDb();
    this.admitWrite();
    const result = await db
      .delete(scheduleRuns)
      .where(sql`${scheduleRuns.scheduleId} NOT IN (SELECT ${schedules.id} FROM ${schedules})`)
      .run();
    const changes = (result as unknown as { changes?: number }).changes;
    return typeof changes === 'number' ? changes : 0;
  }

  async pruneExpiredSchedules(cutoff: number, limit: number, excludeIds: readonly string[]): Promise<string[]> {
    const db = this.getDb();
    this.admitWrite();
    const ids = await deleteExpiredScheduleBatch(db, cutoff, limit, excludeIds);
    if (ids.length) this.bumpSidebarIndexCache();
    return ids;
  }

  async pruneOldSkippedRuns(olderThanMs: number, keepPerSchedule = 50): Promise<number> {
    const db = this.getDb();
    const keep = Math.max(0, Math.floor(keepPerSchedule));
    const batchSize = 256;
    const rowId = sql<number>`schedule_runs.rowid`;
    let removed = 0;
    const scheduleIds = await db.select({ id: schedules.id }).from(schedules).where(sql`EXISTS (
      SELECT 1 FROM schedule_runs WHERE schedule_id = ${schedules.id} AND fired_at < ${olderThanMs}
    )`);
    for (const { id: scheduleId } of scheduleIds) {
      const readPage = (range: SQL | undefined, limit: number) => db
        .select({ id: scheduleRuns.id, firedAt: scheduleRuns.firedAt, rowId, status: scheduleRuns.status })
        .from(scheduleRuns)
        .where(and(eq(scheduleRuns.scheduleId, scheduleId), range))
        .orderBy(desc(scheduleRuns.firedAt), desc(rowId))
        .limit(limit);
      type Page = Awaited<ReturnType<typeof readPage>>;
      let cursor: Page[number] | undefined;
      let retained: string[] = [];
      for (;;) {
        const tied: Page = cursor ? await readPage(and(
          eq(scheduleRuns.firedAt, cursor.firedAt), sql`${rowId} < ${cursor.rowId}`,
        ), batchSize) : [];
        const page: Page = tied.length === batchSize ? tied : tied.concat(await readPage(
          cursor && lt(scheduleRuns.firedAt, cursor.firedAt), batchSize - tied.length,
        ));
        if (!page.length) break;
        cursor = page[page.length - 1];
        const skipped = page.filter(row => row.status === 'skipped');
        if (skipped.length) {
          const batchIds = JSON.stringify([...new Set([...retained, ...skipped.map(row => row.id)])]);
          const batch = sql`
            WITH batch AS MATERIALIZED (
              SELECT r.id, r.fired_at, ${healthyPrecheckSourceSql('r')} AS recovery_source
              FROM json_each(${batchIds}) AS ids
              CROSS JOIN schedule_runs AS r ON r.id = ids.value
              WHERE r.schedule_id = ${scheduleId} AND r.status = 'skipped'
            )`;
          const protectedIds = sql`
            SELECT id FROM (SELECT id FROM batch ORDER BY fired_at DESC, id DESC LIMIT ${keep})
            UNION
            SELECT id FROM (
              SELECT id, ROW_NUMBER() OVER (PARTITION BY recovery_source ORDER BY fired_at DESC, id DESC) AS rank
              FROM batch WHERE recovery_source IS NOT NULL
            ) WHERE rank = 1`;
          if (skipped.some(row => row.firedAt < olderThanMs)) {
            this.admitWrite();
            const result = await db.delete(scheduleRuns).where(sql`${scheduleRuns.id} IN (
              ${batch} SELECT id FROM batch WHERE fired_at < ${olderThanMs} AND id NOT IN (${protectedIds})
            )`).run();
            if (result.changes) {
              removed += result.changes;
              this.bumpSidebarIndexCache();
            }
          }
          retained = (await db.select({ id: scheduleRuns.id }).from(scheduleRuns)
            .where(sql`${scheduleRuns.id} IN (${batch} ${protectedIds})`)).map(row => row.id);
        }
        if (page.length < batchSize) break;
      }
    }
    return removed;
  }

  async hasRunningRuns(scheduleId?: string): Promise<boolean> {
    const db = this.getDb();
    const [row] = await db
      .select({ id: scheduleRuns.id })
      .from(scheduleRuns)
      .where(
        and(
          eq(scheduleRuns.status, 'running'),
          ...(scheduleId !== undefined ? [eq(scheduleRuns.scheduleId, scheduleId)] : []),
        ),
      )
      .limit(1);
    return Boolean(row);
  }

  async listRunningRunSessionIds(): Promise<Array<string | null>> {
    const db = this.getDb();
    const rows = await db
      .select({ sessionId: scheduleRuns.sessionId })
      .from(scheduleRuns)
      .where(eq(scheduleRuns.status, 'running'));
    return rows.map((row) => row.sessionId ?? null);
  }

  async hasFreshRunningRuns(scheduleId: string, staleBefore: number): Promise<boolean> {
    const [row] = await this.getDb().select({ id: scheduleRuns.id }).from(scheduleRuns)
      .where(and(eq(scheduleRuns.scheduleId, scheduleId), eq(scheduleRuns.status, 'running'),
        or(gte(scheduleRuns.heartbeatAt, staleBefore),
          and(isNull(scheduleRuns.heartbeatAt), gte(scheduleRuns.firedAt, staleBefore)))))
      .limit(1);
    return Boolean(row);
  }

  async hasUnfinishedRuns(scheduleId: string): Promise<boolean> {
    const [row] = await this.getDb()
      .select({ id: scheduleRuns.id })
      .from(scheduleRuns)
      .where(and(eq(scheduleRuns.scheduleId, scheduleId), or(
        eq(scheduleRuns.status, 'running'),
        and(eq(scheduleRuns.status, 'interrupted'), sql`EXISTS (
          SELECT 1 FROM messages m
          WHERE m.session_id = ${scheduleRuns.sessionId} AND m.role = 'user'
            AND CASE WHEN json_valid(m.agent_meta)
              THEN json_extract(m.agent_meta, '$.origin.runId') END = ${scheduleRuns.id}
        )`),
      )))
      .limit(1);
    return Boolean(row);
  }

  async markRunningAsInterrupted(
    staleBefore: number,
    excludeRunIds?: readonly string[],
    opts?: { legacyStaleBefore?: number },
  ): Promise<string[]> {
    const db = this.getDb();
    const now = Date.now();
    const legacyStaleBefore = opts?.legacyStaleBefore ?? staleBefore;
    const excludedRunCondition =
      excludeRunIds && excludeRunIds.length > 0
        ? [notInArray(scheduleRuns.id, [...excludeRunIds])]
        : [];
    const staleRunningCond = () =>
      and(
        eq(scheduleRuns.status, 'running'),
        or(
          and(
            isNotNull(scheduleRuns.heartbeatAt),
            sql`${scheduleRuns.heartbeatAt} < ${staleBefore}`,
          ),
          and(
            isNull(scheduleRuns.heartbeatAt),
            sql`${scheduleRuns.firedAt} < ${legacyStaleBefore}`,
          ),
        ),
        ...excludedRunCondition,
      );
    const projection = { id: scheduleRuns.id, scheduleId: scheduleRuns.scheduleId };
    const [heartbeatRows, legacyRows] = await Promise.all([
      db
        .select(projection)
        .from(scheduleRuns)
        .where(
          and(
            eq(scheduleRuns.status, 'running'),
            isNotNull(scheduleRuns.heartbeatAt),
            sql`${scheduleRuns.heartbeatAt} < ${staleBefore}`,
            ...excludedRunCondition,
          ),
        ),
      db
        .select(projection)
        .from(scheduleRuns)
        .where(
          and(
            eq(scheduleRuns.status, 'running'),
            isNull(scheduleRuns.heartbeatAt),
            sql`${scheduleRuns.firedAt} < ${legacyStaleBefore}`,
            ...excludedRunCondition,
          ),
        ),
    ]);
    const staleRows = [...heartbeatRows, ...legacyRows];
    if (staleRows.length === 0) return [];
    this.admitWrite();
    await db
      .update(scheduleRuns)
      .set({
        status: 'interrupted',
        finishedAt: now,
        errorMsg: 'app restarted',
      })
      .where(
        and(
          inArray(
            scheduleRuns.id,
            staleRows.map((r) => r.id),
          ),
          staleRunningCond(),
        ),
      )
      .run();
    this.bumpSidebarIndexCache();
    return [...new Set(staleRows.map((r) => r.scheduleId))];
  }

  async touchRunHeartbeats(runIds: readonly string[], heartbeatAt: number): Promise<void> {
    if (runIds.length === 0) return;
    this.admitWrite();
    const db = this.getDb();
    await db
      .update(scheduleRuns)
      .set({ heartbeatAt })
      .where(and(inArray(scheduleRuns.id, [...runIds]), eq(scheduleRuns.status, 'running')))
      .run();
  }

  async getUnreadRunCount(): Promise<number> {
    const db = this.getDb();
    const [row] = await db
      .select({ n: sql<number>`count(*)` })
      .from(scheduleRuns)
      .where(and(unreadTerminalRunWhere(), publicScheduleRunWhere()));
    return Number(row?.n ?? 0);
  }

  async markRunRead(runId: string): Promise<string | null> {
    const db = this.getDb();
    const [row] = await db
      .select({
        scheduleId: scheduleRuns.scheduleId,
        status: scheduleRuns.status,
        readAt: scheduleRuns.readAt,
      })
      .from(scheduleRuns)
      .where(eq(scheduleRuns.id, runId))
      .limit(1);
    if (!row) return null;
    if (row.readAt != null) return null;
    if (
      row.status !== 'success' &&
      row.status !== 'failed' &&
      row.status !== 'aborted' &&
      row.status !== 'interrupted'
    ) {
      return null;
    }
    this.admitWrite();
    await db.update(scheduleRuns).set({ readAt: Date.now() }).where(eq(scheduleRuns.id, runId));
    this.bumpSidebarIndexCache();
    return row.scheduleId;
  }

  async markAllUnreadRuns(): Promise<number> {
    this.admitWrite();
    const db = this.getDb();
    const result = await db
      .update(scheduleRuns)
      .set({ readAt: Date.now() })
      .where(and(unreadTerminalRunWhere(), publicScheduleRunWhere()))
      .run();
    const changes = (result as unknown as { changes?: number }).changes;
    const updated = typeof changes === 'number' ? changes : 0;
    if (updated > 0) this.bumpSidebarIndexCache();
    return updated;
  }

  async markAllRunsRead(scheduleId: string): Promise<number> {
    this.admitWrite();
    const db = this.getDb();
    const result = await db
      .update(scheduleRuns)
      .set({ readAt: Date.now() })
      .where(and(eq(scheduleRuns.scheduleId, scheduleId), unreadTerminalRunWhere()))
      .run();
    const changes = (result as unknown as { changes?: number }).changes;
    const updated = typeof changes === 'number' ? changes : 0;
    if (updated > 0) this.bumpSidebarIndexCache();
    return updated;
  }

  private async listLegacySessionRuns(
    db: SchedulerDrizzleDb,
    scheduleId: string,
    linkedSessionIds: ReadonlySet<string>,
    legacyAliases: ReadonlyMap<string, LegacyScheduleSessionAlias>,
  ): Promise<ScheduleRun[]> {
    if (legacyAliases.size === 0) return [];
    const titles = [
      ...new Set([...legacyAliases.values()].map((alias) => legacyScheduleTitle(alias.name))),
    ];

    const rows = await db
      .select({
        id: sessions.id,
        title: sessions.title,
        workspaceKind: sessions.workspaceKind,
        workingDir: sessions.workingDir,
        userSendAt: sessions.userSendAt,
        createdAt: sessions.createdAt,
        updatedAt: sessions.updatedAt,
      })
      .from(sessions)
      .where(and(legacyTitleWhere(), inArray(sessions.title, titles)));

    return rows
      .filter((row) => {
        if (linkedSessionIds.has(row.id)) return false;
        const name = legacyScheduleNameFromSessionTitle(row.title);
        if (!name) return false;
        return legacyAliases.has(
          legacyScheduleKey({
            name,
            workspaceKind: row.workspaceKind,
            workingDir: row.workingDir,
          }),
        );
      })
      .map((row) => legacyRunFromSession(scheduleId, row));
  }

  private async listLegacyAliasesForSchedule(
    db: SchedulerDrizzleDb,
    schedule: Schedule,
  ): Promise<Map<string, LegacyScheduleSessionAlias>> {
    const [fallbackState] = await db
      .select({ enabled: schedules.legacySessionFallback })
      .from(schedules)
      .where(eq(schedules.id, schedule.id))
      .limit(1);
    if (!fallbackState?.enabled) return new Map();

    const directScheduleIdByLegacyKey = await DrizzleScheduleStorage.listDirectScheduleIdsByLegacyKey(db);
    const aliases = new Map<string, LegacyScheduleSessionAlias>();
    const addAlias = (alias: LegacyScheduleSessionAlias) => {
      const key = legacyScheduleKey(alias);
      const directScheduleId = directScheduleIdByLegacyKey.get(key);
      if (directScheduleId && directScheduleId !== schedule.id) return;
      aliases.set(key, alias);
    };
    addAlias({
      name: schedule.name,
      workspaceKind: schedule.workspaceKind,
      workingDir: schedule.workingDir,
    });

    const linkedRows = await db
      .select({
        title: sessions.title,
        workspaceKind: sessions.workspaceKind,
        workingDir: sessions.workingDir,
      })
      .from(scheduleRuns)
      .innerJoin(sessions, eq(scheduleRuns.sessionId, sessions.id))
      .where(and(eq(scheduleRuns.scheduleId, schedule.id), legacyTitleWhere()));

    for (const row of linkedRows) {
      const name = legacyScheduleNameFromSessionTitle(row.title);
      if (!name) continue;
      addAlias({
        name,
        workspaceKind: row.workspaceKind,
        workingDir: row.workingDir,
      });
    }
    return aliases;
  }

  static async archivedPageBindings(
    db: SchedulerDrizzleDb,
    page: ReadonlyArray<Pick<typeof sessions.$inferSelect, 'id' | 'source' | 'title' | 'workspaceKind' | 'workingDir'>>,
  ) {
    const bindings = new Map<string, { id: string; name: string }>();
    for (const ids of chunkArray(page.map(row => row.id), SQLITE_IN_CHUNK_SIZE)) {
      const rows = await db.select({
        sessionId: scheduleSessionLatestRuns.sessionId, id: schedules.id, name: schedules.name,
      }).from(scheduleSessionLatestRuns)
        .innerJoin(scheduleRuns, eq(scheduleRuns.id, scheduleSessionLatestRuns.runId))
        .innerJoin(schedules, eq(schedules.id, scheduleRuns.scheduleId))
        .where(and(inArray(scheduleSessionLatestRuns.sessionId, ids), publicSchedule));
      for (const row of rows) bindings.set(row.sessionId, { id: row.id, name: row.name });
    }
    const unmatchedByKey = new Map<string, { key: LegacyScheduleSessionAlias; sessionIds: string[] }>();
    for (const row of page) {
      if (bindings.has(row.id) || row.source !== 'scheduler') continue;
      const name = legacyScheduleNameFromSessionTitle(row.title ?? '');
      if (!name) continue;
      const key = { name, workspaceKind: row.workspaceKind, workingDir: row.workingDir };
      const legacyKey = legacyScheduleKey(key);
      const entry = unmatchedByKey.get(legacyKey);
      if (entry) entry.sessionIds.push(row.id);
      else unmatchedByKey.set(legacyKey, { key, sessionIds: [row.id] });
    }
    for (const batch of chunkArray([...unmatchedByKey], 100)) {
      const scope = (alias: boolean) => or(...batch.map(([, { key }]) => {
        const table = alias ? sessions : schedules;
        const name = alias ? sql`trim(substr(${sessions.title}, ${LEGACY_SCHEDULE_TITLE_PREFIX.length + 1}), ${LEGACY_TITLE_WHITESPACE})` : schedules.name;
        return and(eq(table.workspaceKind, key.workspaceKind), sql`${name} = ${key.name}`,
          key.workspaceKind === 'dialogue' ? undefined : sql`coalesce(${table.workingDir}, '__no_working_dir__') = ${key.workingDir ?? '__no_working_dir__'}`);
      }));
      const legacy = await DrizzleScheduleStorage.listSchedulesByLegacyKey(db, { direct: scope(false), alias: scope(true) });
      for (const [legacyKey, { sessionIds }] of batch) {
        const schedule = legacy.get(legacyKey);
        if (!schedule || schedule.source === 'bot') continue;
        for (const sessionId of sessionIds) bindings.set(sessionId, { id: schedule.id, name: schedule.name });
      }
    }
    return bindings;
  }

  private static async listSchedulesByLegacyKey(
    db: SchedulerDrizzleDb,
    scope?: { direct?: SQL; alias?: SQL },
  ): Promise<Map<string, LegacyScheduleLookupEntry>> {
    const scheduleByLegacyKey = new Map<string, LegacyScheduleLookupEntry>();
    const [anyFallback] = await db
      .select({ id: schedules.id })
      .from(schedules)
      .where(eq(schedules.legacySessionFallback, true))
      .limit(1);
    if (!anyFallback) return scheduleByLegacyKey;

    const scheduleRows = await db
      .select({
        id: schedules.id,
        name: schedules.name,
        status: schedules.status,
        source: schedules.source,
        nextFireAt: schedules.nextFireAt,
        workspaceKind: schedules.workspaceKind,
        workingDir: schedules.workingDir,
        projectConfigId: schedules.projectConfigId,
        updatedAt: schedules.updatedAt,
      })
      .from(schedules)
      .where(and(eq(schedules.legacySessionFallback, true), scope?.direct))
      .orderBy(desc(schedules.updatedAt));
    const directScheduleIdByLegacyKey = directScheduleIdsByLegacyKey(scheduleRows);

    for (const schedule of scheduleRows) {
      const key = legacyScheduleKey({
        name: schedule.name,
        workspaceKind: schedule.workspaceKind,
        workingDir: schedule.workingDir,
      });
      if (directScheduleIdByLegacyKey.get(key) !== schedule.id) continue;
      if (scheduleByLegacyKey.has(key)) continue;
      scheduleByLegacyKey.set(key, {
        id: schedule.id,
        name: schedule.name,
        status: schedule.status,
        source: toScheduleSource(schedule.source),
        nextFireAt: schedule.nextFireAt ?? undefined,
        workspaceKind: schedule.workspaceKind,
        workingDir: schedule.workingDir ?? undefined,
        projectConfigId: schedule.projectConfigId ?? undefined,
      });
    }

    const linkedLegacyRows = await db
      .select({
        id: schedules.id,
        name: schedules.name,
        status: schedules.status,
        source: schedules.source,
        nextFireAt: schedules.nextFireAt,
        workspaceKind: schedules.workspaceKind,
        workingDir: schedules.workingDir,
        projectConfigId: schedules.projectConfigId,
        sessionTitle: sessions.title,
        sessionWorkspaceKind: sessions.workspaceKind,
        sessionWorkingDir: sessions.workingDir,
        firedAt: scheduleSessionLatestRuns.firedAt,
        updatedAt: schedules.updatedAt,
      })
      .from(scheduleSessionLatestRuns)
      .innerJoin(scheduleRuns, eq(scheduleSessionLatestRuns.runId, scheduleRuns.id))
      .innerJoin(schedules, eq(scheduleRuns.scheduleId, schedules.id))
      .innerJoin(sessions, eq(scheduleSessionLatestRuns.sessionId, sessions.id))
      .where(and(legacyTitleWhere(), eq(schedules.legacySessionFallback, true), scope?.alias))
      .orderBy(desc(scheduleSessionLatestRuns.firedAt), desc(schedules.updatedAt));

    const linkedKeys = new Set<string>();
    for (const row of linkedLegacyRows) {
      const legacyName = legacyScheduleNameFromSessionTitle(row.sessionTitle);
      if (!legacyName) continue;
      const key = legacyScheduleKey({
        name: legacyName,
        workspaceKind: row.sessionWorkspaceKind,
        workingDir: row.sessionWorkingDir,
      });
      if (linkedKeys.has(key)) continue;
      const directScheduleId = directScheduleIdByLegacyKey.get(key);
      if (directScheduleId && directScheduleId !== row.id) continue;
      const existing = scheduleByLegacyKey.get(key);
      if (existing && existing.id !== row.id) continue;
      linkedKeys.add(key);
      scheduleByLegacyKey.set(key, {
        id: row.id,
        name: row.name,
        status: row.status,
        source: toScheduleSource(row.source),
        nextFireAt: row.nextFireAt ?? undefined,
        workspaceKind: row.workspaceKind,
        workingDir: row.workingDir ?? undefined,
        projectConfigId: row.projectConfigId ?? undefined,
      });
    }

    return scheduleByLegacyKey;
  }

  private static async listDirectScheduleIdsByLegacyKey(
    db: SchedulerDrizzleDb,
  ): Promise<Map<string, string>> {
    const scheduleRows = await db
      .select({
        id: schedules.id,
        name: schedules.name,
        workspaceKind: schedules.workspaceKind,
        workingDir: schedules.workingDir,
        updatedAt: schedules.updatedAt,
      })
      .from(schedules)
      .where(eq(schedules.legacySessionFallback, true))
      .orderBy(desc(schedules.updatedAt));
    return directScheduleIdsByLegacyKey(scheduleRows);
  }
}

function directScheduleIdsByLegacyKey(
  fallbackSchedulesByRecency: ReadonlyArray<{
    id: string;
    name: string;
    workspaceKind: Schedule['workspaceKind'];
    workingDir: string | null;
  }>,
): Map<string, string> {
  const directScheduleIdByLegacyKey = new Map<string, string>();
  for (const schedule of fallbackSchedulesByRecency) {
    const key = legacyScheduleKey(schedule);
    if (!directScheduleIdByLegacyKey.has(key)) directScheduleIdByLegacyKey.set(key, schedule.id);
  }
  return directScheduleIdByLegacyKey;
}
