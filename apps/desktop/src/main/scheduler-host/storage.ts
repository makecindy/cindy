import { supplementalConversationEstimates } from '@cindy/maker-shared/usage-cost-details';
/**
 * Phase 2: DrizzleScheduleStorage —— `ScheduleStorage` 接口的 SQLite 实现。
 *
 * 设计要点：
 *   - **构造接收 `getDb: () => DrizzleDb`**，沿用 maker-host / sessions IPC 的 lazy
 *     模式（参见 `localDb/index.ts:35` getDrizzle）。这样 storage 实例可在
 *     localDb 还没 ensureReady 时就 new 出来，调用方法时才解引用 DB。
 *   - **只 import 来自 `@cindy/maker-scheduler` 的 type/interface 或纯 helper 子路径**，
 *     **绝不** import 引擎类（Scheduler / nextRun）。Phase 2 hardrule。
 *   - **storage 不生成 run id**：Plan 明示 id 由 Scheduler 引擎传入 `insertRun(run)`。
 *   - **`update(id, patch)` 找不到 row 时返回 `null`，不 throw**：与 Phase 1 接口
 *     契约一致（参见 Phase 1 changelog L1133）。drizzle 的 update 不会自动 throw，
 *     需要主动 select 验证是否真的命中了行。
 *   - snake↔camel 全部走 `localDb/mapper.ts`，本文件不写字段转换代码。
 */

import { eq, gte, desc, and, isNull, isNotNull, inArray, notInArray, or, sql } from 'drizzle-orm';
import { runAsBackgroundDbRpc } from '../localDb/client/rpcAdmission.js';
import type { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import type { broadcastSessionPatched as BroadcastSessionPatched } from '../localDb/ipc/sessions.js';

import {
  ScheduleClaimLostError,
  type Schedule,
  type ScheduleRun,
  type ScheduleStorage,
  type ListFilter,
  type MrRunObservation,
  type TransientPrecheckOutageState,
} from '@cindy/maker-scheduler';
import {
  isTransientPrecheckHookFailure,
  PERSISTENT_PRECHECK_STDERR_TOKENS,
  TRANSIENT_PRECHECK_ESCALATION_MS,
  TRANSIENT_PRECHECK_STDERR_TOKENS,
} from '@cindy/maker-scheduler/precheck-transient';

import * as schema from '../localDb/schema';
import {
  messages,
  schedules,
  scheduleRuns,
  scheduleSessionLatestRuns,
  sessions,
} from '../localDb/schema';
import { fastModeToStorage } from '@cindy/maker-shared';
import { readPrCheckDiagnosis, scheduleRunMissingPlugin, type PrCheckDiagnosis, type ScheduleMissingPlugin } from '@cindy/maker-shared/schedule-model';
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

export type SchedulerDrizzleDb = BetterSQLite3Database<typeof schema>;

/** SQL counterpart of classifyScheduleFailure, shared by display and recovery. */
function failureKindSql(alias: 'failed' | 'schedule_runs') {
  const row = sql.raw(alias);
  return sql<'precheck' | 'rate-limit' | 'execution'>`CASE
    WHEN CASE WHEN json_valid(${row}.pre_run_hook_result)
      THEN json_extract(${row}.pre_run_hook_result, '$.decision') = 'block' ELSE 0 END THEN CASE
        WHEN lower(json_extract(${row}.pre_run_hook_result, '$.stderr')) LIKE '%rate limit%'
          THEN 'rate-limit' ELSE 'precheck' END
    WHEN substr(${row}.error_msg, 1, 12) = 'pre-run hook' THEN 'precheck'
    ELSE 'execution' END`;
}

/** pre_run_hook_result.missingPlugin is stored JSON; malformed rows simply omit it. */
function missingPluginField(raw: string | null): { missingPlugin?: ScheduleMissingPlugin } {
  if (!raw) return {};
  try {
    const missingPlugin = scheduleRunMissingPlugin({ missingPlugin: JSON.parse(raw) });
    return missingPlugin ? { missingPlugin } : {};
  } catch {
    return {};
  }
}

/** SQL counterpart of isTransientPrecheckHookFailure, shared by outage tracking. */
function transientPrecheckFailureSql(alias: 'failed' | 'schedule_runs') {
  const row = sql.raw(alias);
  const stderrExpr = sql`lower(COALESCE(json_extract(${row}.pre_run_hook_result, '$.stderr'), ''))`;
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
        AND json_extract(${row}.pre_run_hook_result, '$.prCheckDiagnosis.kind') IN ('dns', 'timeout', 'auth', 'rate-limit', 'unknown')
      THEN json_extract(${row}.pre_run_hook_result, '$.prCheckDiagnosis.kind') IN ('dns', 'timeout', 'rate-limit')
      ELSE (NOT (${persistentStderrMatch}) AND (${transientStderrMatch}))
    END
    ELSE 0 END
  )`;
}

/** A success only recovers failures belonging to the same automation; an unbound agent interrupted before its hook completed can also recover after a healthy check. */
function failureRecoveredSql(alias: 'failed' | 'schedule_runs') {
  const row = sql.raw(alias);
  return sql<boolean>`CASE WHEN ${row}.status IN ('failed', 'interrupted') THEN EXISTS (
    SELECT 1 FROM schedule_runs AS recovered
    WHERE recovered.schedule_id = ${row}.schedule_id
      AND recovered.fired_at >= ${row}.fired_at
      AND (recovered.status = 'success' OR (
        (
          ${failureKindSql(alias)} != 'execution'
          OR (${row}.status = 'interrupted' AND ${row}.error_msg = 'app restarted'
            AND (${row}.session_id IS NULL OR trim(${row}.session_id) = '')
            AND ${row}.pre_run_hook_result IS NULL
            AND ${row}.cost_attribution = 'unavailable')
        )
        AND recovered.status IN ('skipped', 'success', 'failed')
        AND CASE WHEN json_valid(recovered.pre_run_hook_result)
          THEN json_extract(recovered.pre_run_hook_result, '$.checkSucceeded') = 1 ELSE 0 END
      ))
      AND (recovered.fired_at > ${row}.fired_at
        OR (recovered.fired_at = ${row}.fired_at AND recovered.id > ${row}.id))
  ) ELSE 0 END`;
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
  prCheckDiagnosis?: PrCheckDiagnosis;
}

export interface ScheduleCostSummary {
  scheduleId: string;
  totalMoney: RegionalMoney;
  totalEstimatedValueMoney: RegionalMoney;
  totalEstimatedValueAmounts?: RegionalMoney[];
  totalCostUsd?: number;
  totalEstimatedValueUsd?: number;
  /** 至少一轮 agent run 无法得到可靠费用。 */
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
  /** 最新一笔金额的币种(按时间戳取最大)——汇总聚合的偏好币种。 */
  latestCurrency?: RegionalMoney['currency'];
  latestCurrencyAt?: number;
}

/**
 * 记录「当前账本币种」:跨币种切换的 schedule 汇总必须偏好最新片段的币种,
 * 静态 USD 偏好会让任意历史 USD 片段把切换后的新币种 run 整段挤出汇总。
 */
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

/**
 * 与 shared addCompatibleRegionalMoney 同语义的本地版(带显式 preferred 参数
 * 的调用点较多故保留):preferred 币种没有任何值时回退第一个 actual-cost 值
 * 的币种——全 CNY(来源真声明)账本绝不能被 USD 偏好清零。
 */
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

// Keep IN (...) bind counts well below SQLite's historical 999 variable limit.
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
const LEGACY_SESSION_RUN_ID_PREFIX = 'legacy-session:';

const unreadTerminalRunWhere = () =>
  sql`${scheduleRuns.readAt} IS NULL AND ${scheduleRuns.status} IN ('success', 'failed', 'aborted', 'interrupted')`;

/** 侧栏未读终态硬上限：红点累计用最近失败，避免随空打次数把远程回包顶过 4MB。 */
const SIDEBAR_UNREAD_RUN_LIMIT = 200;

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

function finitePositiveNumber(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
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
    // Legacy fallback sessions have no schedule_runs.read_at row. Treat them as read
    // so old imported history does not create new attention dots.
    readAt: finishedAt,
  };
}

/** Public automation history must not expose or mutate the routine execution ledger. */
function publicScheduleRunWhere() {
  return sql`${scheduleRuns.scheduleId} NOT IN (SELECT id FROM schedules WHERE source = 'bot')`;
}

/** A finished run can change its own route only when no persistent or routine automation reuses this task. */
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

function stableScheduleJson(value: unknown): string {
  if (value === undefined) return 'null';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableScheduleJson).join(',')}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).filter((k) => record[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${stableScheduleJson(record[k])}`).join(',')}}`;
}

export class DrizzleScheduleStorage implements ScheduleStorage {
  constructor(
    private readonly getDb: () => SchedulerDrizzleDb,
    private readonly broadcastSessionPatched: typeof BroadcastSessionPatched,
    readonly withReplanRequestLimit?: ScheduleStorage['withReplanRequestLimit'],
  ) {}

  private sidebarIndexGeneration = 0;
  private sidebarIndexCache: {
    generation: number;
    revision: string;
    runs: ScheduleSidebarIndexRun[];
  } | null = null;
  private sidebarIndexInFlight: {
    generation: number;
    promise: Promise<ScheduleSidebarIndexRun[]>;
  } | null = null;

  private bumpSidebarIndexCache(): void {
    this.sidebarIndexGeneration += 1;
    this.sidebarIndexCache = null;
    this.sidebarIndexInFlight = null;
  }

  private async readSidebarIndexRevision(): Promise<string> {
    const db = this.getDb();
    const [latest] = await db
      .select({ n: sql<number>`count(*)`.mapWith(Number) })
      .from(scheduleSessionLatestRuns);
    const [runStats] = await db
      .select({
        n: sql<number>`count(*)`.mapWith(Number),
        maxFired: sql<number>`coalesce(max(${scheduleRuns.firedAt}), 0)`.mapWith(Number),
        maxRead: sql<number>`coalesce(max(${scheduleRuns.readAt}), 0)`.mapWith(Number),
        maxFinished: sql<number>`coalesce(max(${scheduleRuns.finishedAt}), 0)`.mapWith(Number),
        running: sql<number>`coalesce(sum(case when ${scheduleRuns.status} = 'running' then 1 else 0 end), 0)`.mapWith(Number),
      })
      .from(scheduleRuns);
    // nextFireAt / status 会被另一 Cindy 进程改（dev/release 双开共用 DB，见 claimDueFire），
    // 本进程 generation 不会 bump。行数和 max(firedAt/readAt) 覆盖不到这些 UPDATE。
    const [scheduleStats] = await db
      .select({
        n: sql<number>`count(*)`.mapWith(Number),
        nextFireSum: sql<number>`coalesce(sum(${schedules.nextFireAt}), 0)`.mapWith(Number),
        nextFireN: sql<number>`coalesce(sum(case when ${schedules.nextFireAt} is not null then 1 else 0 end), 0)`.mapWith(Number),
        activeN: sql<number>`coalesce(sum(case when ${schedules.status} = 'active' then 1 else 0 end), 0)`.mapWith(Number),
        // A different instance can repoint or toggle persistent/routine ownership without changing those totals.
        boundTasks: sql<string>`(SELECT json_group_array(bound.target_session_id) FROM (
          SELECT DISTINCT target_session_id FROM schedules
          WHERE target_session_id IS NOT NULL
            AND (persistent_session = 1 OR COALESCE(source, 'user') = 'bot')
          ORDER BY target_session_id
        ) AS bound)`,
      })
      .from(schedules);
    return [
      latest?.n ?? 0,
      runStats?.n ?? 0,
      runStats?.maxFired ?? 0,
      runStats?.maxRead ?? 0,
      runStats?.maxFinished ?? 0,
      runStats?.running ?? 0,
      scheduleStats?.n ?? 0,
      scheduleStats?.nextFireSum ?? 0,
      scheduleStats?.nextFireN ?? 0,
      scheduleStats?.activeN ?? 0,
      scheduleStats?.boundTasks ?? '[]',
    ].join(':');
  }

  // ---------- Schedule CRUD ----------

  async list(filter?: ListFilter): Promise<Schedule[]> {
    const db = this.getDb();
    const query = db.select().from(schedules);
    const rows = filter?.status
      ? await query.where(eq(schedules.status, filter.status))
      : await query;
    return rows.map(scheduleToCamel);
  }

  async listActive(): Promise<Schedule[]> {
    const db = this.getDb();
    const rows = await db.select().from(schedules).where(eq(schedules.status, 'active'));
    return rows.map(scheduleToCamel);
  }

  async get(id: string): Promise<Schedule | null> {
    const db = this.getDb();
    const [row] = await db.select().from(schedules).where(eq(schedules.id, id)).limit(1);
    return row ? scheduleToCamel(row) : null;
  }

  async insert(s: Schedule): Promise<Schedule> {
    const db = this.getDb();
    const row = scheduleCreateToRow(s);
    await db.insert(schedules).values(row);
    // 返回 round-tripped 版本（确保 timezone/booleans/默认值都按 DB 实际形态回流）
    const inserted = await this.get(s.id);
    if (!inserted) {
      // 理论上不可能：刚插完；防御性 throw 让上层立刻看到
      throw new Error(`DrizzleScheduleStorage: insert verify failed for id=${s.id}`);
    }
    this.bumpSidebarIndexCache();
    return inserted;
  }

  async update(
    id: string,
    patch: Partial<Schedule>,
    expected?: Schedule,
    mode?:
      | 'replan'
      | 'preserve-claim'
      | 'preserve-claim-unsettled'
      | 'reclaim-stale-claim'
      | 'reclaim-stale-claim-no-run'
      | 'expire-without-executed-claim'
      | 'pr-follow-expiry',
    options?: { matchDefinition?: boolean },
  ): Promise<Schedule | null> {
    const db = this.getDb();
    // All ordinary scheduling writes advance scheduleRevision and clear claimedRevision so
    // stale claims and prior replan receipts lose ownership, including pause/resume or same-cron
    // reschedules. Metadata edits and mid-run claim-preserving writes (`preserve-claim` while
    // status='active', manual=0, next_fire_at IS NULL, AND claimed_revision = schedule_revision)
    // keep both scheduleRevision and claimedRevision intact while full CAS still guards every field.
    const changesScheduling = ['status', 'recurring', 'manual', 'cronExpr', 'timezone',
      'intervalMs', 'expireAt', 'lastFiredAt', 'nextFireAt'].some(key => Object.hasOwn(patch, key));
    const preservesClaim =
      (mode === 'preserve-claim' || mode === 'preserve-claim-unsettled')
      && !['status', 'manual', 'cronExpr', 'timezone', 'intervalMs'].some(key => Object.hasOwn(patch, key))
      && patch.nextFireAt === undefined;
    const setObj = {
      ...schedulePatchToRow(patch),
      ...(changesScheduling ? (
        mode === 'replan'
          ? { claimedRevision: null, claimedAt: null }
          : preservesClaim
            ? {
                scheduleRevision: sql`CASE WHEN ${schedules.status} = 'active' AND ${schedules.manual} = 0 AND ${schedules.nextFireAt} IS NULL AND ${schedules.claimedRevision} = ${schedules.scheduleRevision} THEN ${schedules.scheduleRevision} ELSE ${schedules.scheduleRevision} + 1 END`,
                claimedRevision: sql`CASE WHEN ${schedules.status} = 'active' AND ${schedules.manual} = 0 AND ${schedules.nextFireAt} IS NULL AND ${schedules.claimedRevision} = ${schedules.scheduleRevision} THEN ${schedules.claimedRevision} ELSE NULL END`,
                claimedAt: sql`CASE WHEN ${schedules.status} = 'active' AND ${schedules.manual} = 0 AND ${schedules.nextFireAt} IS NULL AND ${schedules.claimedRevision} = ${schedules.scheduleRevision} THEN ${schedules.claimedAt} ELSE NULL END`,
              }
            : {
                scheduleRevision: sql`${schedules.scheduleRevision} + 1`,
                claimedRevision: null,
                claimedAt: null,
              }
      ) : {}),
      // Completion time is a watermark, including ordinary writes after a
      // recovery loses CAS. Compare in the write, never in a prior SELECT.
      ...(patch.lastFinishedAt !== undefined ? {
        lastFinishedAt: sql`MAX(COALESCE(${schedules.lastFinishedAt}, ${patch.lastFinishedAt}), ${patch.lastFinishedAt})`,
      } : {}),
    };
    const expectedRow = expected && options?.matchDefinition ? scheduleCreateToRow(expected) : null;
    const buildWhere = (rawJsonOverrides?: {
      scriptConfig: string | null;
      prTrigger: string | null;
      webhookTrigger: string | null;
    }) => and(
      eq(schedules.id, id),
      // Evaluate the deadline inside SQLite: the request may have stalled in
      // transit long enough for the proposed slot to become overdue.
      mode === 'replan' ? sql`${patch.nextFireAt ?? null} > unixepoch('subsec') * 1000` : undefined,
      expected ? and(
        eq(schedules.scheduleRevision, expected.scheduleRevision ?? 0),
        sql`${schedules.claimedRevision} IS ${expected.claimedRevision ?? null}`,
        mode === 'reclaim-stale-claim' || mode === 'reclaim-stale-claim-no-run'
          ? sql`${schedules.claimedAt} IS ${expected.claimedAt ?? null}`
          : undefined,
        mode === 'preserve-claim-unsettled' && expected.claimedRevision !== undefined
          ? sql`NOT EXISTS (
              SELECT 1 FROM ${scheduleRuns}
              WHERE ${scheduleRuns.scheduleId} = ${schedules.id}
                AND ${scheduleRuns.claimedRevision} = ${expected.claimedRevision}
                AND ${scheduleRuns.status} IN ('success', 'failed', 'skipped')
            )`
          : undefined,
        mode === 'reclaim-stale-claim' && expected.claimedRevision !== undefined
          ? sql`NOT EXISTS (
              SELECT 1 FROM ${scheduleRuns}
              WHERE ${scheduleRuns.scheduleId} = ${schedules.id}
                AND ${scheduleRuns.claimedRevision} = ${expected.claimedRevision}
                AND ${scheduleRuns.status} IN ('running', 'success', 'failed', 'skipped')
            )`
          : undefined,
        mode === 'reclaim-stale-claim-no-run' && expected.claimedRevision !== undefined
          ? sql`NOT EXISTS (
              SELECT 1 FROM ${scheduleRuns}
              WHERE ${scheduleRuns.scheduleId} = ${schedules.id}
                AND ${scheduleRuns.claimedRevision} = ${expected.claimedRevision}
            )`
          : undefined,
        mode === 'expire-without-executed-claim' && expected.claimedRevision !== undefined
          ? (patch.recurring ?? expected.recurring)
            ? sql`NOT EXISTS (
                SELECT 1 FROM ${scheduleRuns}
                WHERE ${scheduleRuns.scheduleId} = ${schedules.id}
                  AND ${scheduleRuns.claimedRevision} = ${expected.claimedRevision}
                  AND ${scheduleRuns.status} IN ('success', 'failed', 'skipped')
              )`
            : sql`NOT EXISTS (
                SELECT 1 FROM ${scheduleRuns}
                WHERE ${scheduleRuns.scheduleId} = ${schedules.id}
                  AND ${scheduleRuns.claimedRevision} = ${expected.claimedRevision}
                  AND ${scheduleRuns.status} IN ('running', 'success', 'failed', 'skipped')
              )`
          : undefined,
        sql`${schedules.lastFiredAt} IS ${expected.lastFiredAt ?? null}`,
        sql`${schedules.nextFireAt} IS ${expected.nextFireAt ?? null}`,
        eq(schedules.status, expected.status),
        eq(schedules.recurring, expected.recurring),
        eq(schedules.manual, expected.manual ?? false),
        eq(schedules.cronExpr, expected.cronExpr),
        eq(schedules.timezone, expected.timezone),
        sql`${schedules.intervalMs} IS ${expected.intervalMs ?? null}`,
        sql`${schedules.expireAt} IS ${expected.expireAt ?? null}`,
        expectedRow ? and(
          eq(schedules.name, expectedRow.name),
          eq(schedules.prompt, expectedRow.prompt),
          sql`${schedules.jobType} IS ${expectedRow.jobType}`,
          sql`${schedules.jobConfig} IS ${expectedRow.jobConfig}`,
          sql`CASE WHEN ${schedules.executionMode} = 'script' THEN 'script' ELSE 'agent' END = ${expectedRow.executionMode}`,
          sql`${schedules.scriptConfig} IS ${rawJsonOverrides ? rawJsonOverrides.scriptConfig : expectedRow.scriptConfig}`,
          rawJsonOverrides
            ? sql`${schedules.prTrigger} IS ${rawJsonOverrides.prTrigger}`
            : sql`NULLIF(${schedules.prTrigger}, '') IS ${expectedRow.prTrigger}`,
          sql`${schedules.webhookTrigger} IS ${rawJsonOverrides ? rawJsonOverrides.webhookTrigger : expectedRow.webhookTrigger}`,
          sql`CASE WHEN ${schedules.source} IN ('project', 'bot') THEN ${schedules.source} ELSE 'user' END = ${expectedRow.source}`,
          sql`${schedules.projectConfigId} IS ${expectedRow.projectConfigId}`,
          sql`${schedules.kind} IS ${expectedRow.kind}`,
          sql`${schedules.agentKind} IS ${expectedRow.agentKind}`,
          sql`${schedules.modelAgentKind} IS ${expectedRow.modelAgentKind}`,
          sql`${schedules.modelAgentDeviceId} IS ${expectedRow.modelAgentDeviceId}`,
          sql`${schedules.model} IS ${expectedRow.model}`,
          sql`${schedules.providerId} IS ${expectedRow.providerId}`,
          sql`${schedules.agentDeviceId} IS ${expectedRow.agentDeviceId}`,
          sql`${schedules.effort} IS ${expectedRow.effort}`,
          sql`${schedules.modelGroup} IS ${expectedRow.modelGroup}`,
          sql`CASE WHEN ${schedules.fastMode} = 2 THEN 2 WHEN ${schedules.fastMode} = 1 THEN 1 ELSE 0 END = ${fastModeToStorage(expectedRow.fastMode)}`,
          sql`CASE WHEN ${schedules.workspaceKind} = 'dialogue' THEN 'dialogue' ELSE 'project' END = ${expectedRow.workspaceKind}`,
          sql`${schedules.inheritedProjectDir} IS ${expectedRow.inheritedProjectDir}`,
          sql`${schedules.workingDir} IS ${expectedRow.workingDir}`,
          sql`CASE WHEN ${schedules.useWorktree} THEN 1 ELSE 0 END = ${expectedRow.useWorktree ? 1 : 0}`,
          sql`${schedules.targetSessionId} IS ${expectedRow.targetSessionId}`,
          sql`CASE WHEN ${schedules.persistentSession} THEN 1 ELSE 0 END = ${expectedRow.persistentSession ? 1 : 0}`,
          sql`CASE WHEN ${schedules.silentWhenIdle} THEN 1 ELSE 0 END = ${expectedRow.silentWhenIdle ? 1 : 0}`,
          sql`NULLIF(${schedules.preRunHookCommand}, '') IS ${expectedRow.preRunHookCommand}`,
          sql`CASE WHEN NULLIF(${schedules.preRunHookCommand}, '') IS NOT NULL THEN ${schedules.preRunHookTimeoutMs} ELSE NULL END IS ${expectedRow.preRunHookTimeoutMs}`,
          sql`${schedules.primaryHostKey} IS ${expectedRow.primaryHostKey}`,
          sql`NULLIF(${schedules.preRunPluginId}, '') IS ${expectedRow.preRunPluginId}`,
          sql`CASE WHEN NULLIF(${schedules.preRunPluginId}, '') IS NOT NULL THEN CASE WHEN ${schedules.preRunPluginOnFailure} IN ('allow', 'skip', 'block') THEN ${schedules.preRunPluginOnFailure} ELSE 'block' END ELSE NULL END IS ${expectedRow.preRunPluginOnFailure}`,
          sql`CASE WHEN ${schedules.notifyDesktop} THEN 1 ELSE 0 END = ${expectedRow.notifyDesktop ? 1 : 0}`,
          sql`CASE WHEN ${schedules.notifyFeishu} THEN 1 ELSE 0 END = ${expectedRow.notifyFeishu ? 1 : 0}`,
          sql`CASE WHEN ${schedules.notifyWecomGroup} THEN 1 ELSE 0 END = ${expectedRow.notifyWecomGroup ? 1 : 0}`,
          eq(schedules.createdAt, expectedRow.createdAt),
          eq(schedules.updatedAt, expectedRow.updatedAt),
          sql`${schedules.lastFinishedAt} IS ${expectedRow.lastFinishedAt}`,
        ) : undefined,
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
    const where = buildWhere();
    if (Object.keys(setObj).length === 0) {
      const [current] = await db.select().from(schedules).where(where).limit(1);
      return current ? scheduleToCamel(current) : null;
    }
    let [updated] = await db.update(schedules).set(setObj).where(where).returning();
    if (!updated && expected && expectedRow) {
      // Legacy rows can carry non-canonical JSON strings (e.g. empty `events: []` or key order)
      // that still normalize identically through `scheduleToCamel`. Verify domain equality via
      // the exact read-side mapper, then retry atomically bound to the raw persisted JSON strings.
      const [rawCurrent] = await db.select().from(schedules).where(eq(schedules.id, id)).limit(1);
      if (rawCurrent) {
        const jsonFormatDiffers =
          rawCurrent.scriptConfig !== expectedRow.scriptConfig ||
          (rawCurrent.prTrigger || null) !== expectedRow.prTrigger ||
          rawCurrent.webhookTrigger !== expectedRow.webhookTrigger;
        if (jsonFormatDiffers && stableScheduleJson(scheduleToCamel(rawCurrent)) === stableScheduleJson(expected)) {
          [updated] = await db
            .update(schedules)
            .set(setObj)
            .where(
              buildWhere({
                scriptConfig: rawCurrent.scriptConfig,
                prTrigger: rawCurrent.prTrigger,
                webhookTrigger: rawCurrent.webhookTrigger,
              }),
            )
            .returning();
        }
      }
    }
    if (!updated) return null;
    this.bumpSidebarIndexCache();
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
    // schedule_runs.schedule_id ON DELETE CASCADE，相关 run 由 SQLite 自动清
    await db.delete(schedules).where(eq(schedules.id, id));
    this.bumpSidebarIndexCache();
  }

  /**
   * 跨进程"认领"一次到点触发(dev / release 双开共用同一 DB 时的互斥核心)。
   * 单条原子 UPDATE ... RETURNING 做 compare-and-swap:仅当任务仍 active 且 next_fire_at
   * 仍等于调用方内存里看到的 expected 值时,把 next_fire_at 置 NULL、schedule_revision + 1
   * 并直接返回本次写入落库的那一行快照(含当时的 prompt / 定义与新修订号),避免写入与
   * 后续 SELECT 之间插入重排/再认领导致旧认领读到新认领的修订号或提示词。
   * 两个进程同时到点只会有一个 UPDATE 命中行;另一个 RETURNING 为空 → 返回 null。
   * 在直连 better-sqlite3 与主进程 drizzleProxy (worker RPC) 下形状一致。
   */
  async claimDueFire(
    id: string,
    expectedNextFireAt: number,
    expectedUpdatedAt?: number,
    claimedAt = Date.now(),
  ): Promise<Schedule | null> {
    const db = this.getDb();
    const [claimed] = await db
      .update(schedules)
      .set({
        nextFireAt: null,
        scheduleRevision: sql`${schedules.scheduleRevision} + 1`,
        claimedRevision: sql`${schedules.scheduleRevision} + 1`,
        claimedAt,
      })
      .where(
        and(
          eq(schedules.id, id),
          eq(schedules.status, 'active'),
          eq(schedules.nextFireAt, expectedNextFireAt),
          expectedUpdatedAt === undefined ? undefined : eq(schedules.updatedAt, expectedUpdatedAt),
        ),
      )
      .returning();
    if (!claimed) return null;
    this.bumpSidebarIndexCache();
    return scheduleToCamel(claimed);
  }

  // ---------- ScheduleRun CRUD ----------

  async insertRun(run: ScheduleRun): Promise<ScheduleRun> {
    const db = this.getDb();
    const values = scheduleRunCreateToRow(run);
    if (run.claimedRevision !== undefined) {
      const [inserted] = await db
        .insert(scheduleRuns)
        .select(
          db
            .select({
              id: sql<string>`${values.id}`.as('id'),
              scheduleId: schedules.id,
              sessionId: sql<string | null>`${values.sessionId ?? null}`.as('session_id'),
              firedAt: sql<number>`${values.firedAt}`.as('fired_at'),
              finishedAt: sql<number | null>`${values.finishedAt ?? null}`.as('finished_at'),
              status: sql<ScheduleRun['status']>`${values.status}`.as('status'),
              errorMsg: sql<string | null>`${values.errorMsg ?? null}`.as('error_msg'),
              costUsd: sql<number>`${values.costUsd ?? 0}`.as('cost_usd'),
              estimatedValueUsd: sql<number>`${values.estimatedValueUsd ?? 0}`.as('estimated_value_usd'),
              costAmount: sql<number>`${values.costAmount ?? 0}`.as('cost_amount'),
              estimatedValueAmount: sql<number>`${values.estimatedValueAmount ?? 0}`.as('estimated_value_amount'),
              otherEstimatedValueAmount: sql<number>`${values.otherEstimatedValueAmount ?? 0}`.as('other_estimated_value_amount'),
              costCurrency: sql<'CNY' | 'USD' | null>`${values.costCurrency ?? null}`.as('cost_currency'),
              costIsApproximate: sql<boolean>`${values.costIsApproximate ? 1 : 0}`.as('cost_is_approximate'),
              costAttribution: sql<NonNullable<ScheduleRun['costAttribution']>>`${values.costAttribution ?? 'exact'}`.as('cost_attribution'),
              resultText: sql<string | null>`${values.resultText ?? null}`.as('result_text'),
              preRunHookResult: sql<string | null>`${values.preRunHookResult ?? null}`.as('pre_run_hook_result'),
              triggerSource: sql<string | null>`${values.triggerSource ?? null}`.as('trigger_source'),
              mrObservation: sql<MrRunObservation | null>`${values.mrObservation ? JSON.stringify(values.mrObservation) : null}`.as('mr_observation'),
              readAt: sql<number | null>`${values.readAt ?? null}`.as('read_at'),
              heartbeatAt: sql<number | null>`${values.heartbeatAt ?? null}`.as('heartbeat_at'),
              claimedRevision: schedules.claimedRevision,
            })
            .from(schedules)
            .where(
              and(
                eq(schedules.id, run.scheduleId),
                eq(schedules.status, 'active'),
                eq(schedules.manual, false),
                isNull(schedules.nextFireAt),
                eq(schedules.claimedRevision, run.claimedRevision),
                eq(schedules.scheduleRevision, run.claimedRevision),
              ),
            ),
        )
        .returning();
      if (!inserted) {
        throw new ScheduleClaimLostError(run.scheduleId, run.claimedRevision);
      }
      this.bumpSidebarIndexCache();
      return scheduleRunToCamel(inserted);
    }
    await db.insert(scheduleRuns).values(values);
    const [row] = await db.select().from(scheduleRuns).where(eq(scheduleRuns.id, run.id)).limit(1);
    if (!row) {
      throw new Error(`DrizzleScheduleStorage: insertRun verify failed for id=${run.id}`);
    }
    this.bumpSidebarIndexCache();
    return scheduleRunToCamel(row);
  }

  async findRunByClaimRevision(scheduleId: string, claimedRevision: number): Promise<ScheduleRun | null> {
    const db = this.getDb();
    const [row] = await db
      .select()
      .from(scheduleRuns)
      .where(
        and(
          eq(scheduleRuns.scheduleId, scheduleId),
          eq(scheduleRuns.claimedRevision, claimedRevision),
        ),
      )
      .orderBy(desc(scheduleRuns.firedAt), desc(scheduleRuns.id))
      .limit(1);
    return row ? scheduleRunToCamel(row) : null;
  }

  async updateRun(id: string, patch: Partial<ScheduleRun>): Promise<ScheduleRun | null> {
    const db = this.getDb();
    const setObj = scheduleRunPatchToRow(patch);
    if (Object.keys(setObj).length === 0) {
      const [row] = await db.select().from(scheduleRuns).where(eq(scheduleRuns.id, id)).limit(1);
      return row ? scheduleRunToCamel(row) : null;
    }
    await db.update(scheduleRuns).set(setObj).where(eq(scheduleRuns.id, id));
    const [row] = await db.select().from(scheduleRuns).where(eq(scheduleRuns.id, id)).limit(1);
    // 联动:run 终态落 finishedAt 时,把绑定 session 的 updatedAt 一并推到该时刻。
    // 侧栏时间轴统一读 sessions.updatedAt,"任务结束"作为一次会话被推进的动作,
    // 必须进入这个时间轴 —— 否则用户看到的会话时间在 run 结束后停在 fire 触发那刻,
    // 与"刚跑完一轮"直觉相悖(schedules.lastFinishedAt / schedule_runs.finishedAt
    // 同一时刻写入,这里挑 run 侧作为唯一联动点,避免 schedule 侧再重复一次)。
    // 例外:静默的瞬时前置检查失败（status='failed' 且生而已读）不推进任务时间，
    // 避免限流／网络抖动把任务顶到列表前面。
    const skipSessionTouch = patch.status === 'failed' && patch.readAt !== undefined;
    if (patch.finishedAt !== undefined && row?.sessionId && !skipSessionTouch) {
      await db
        .update(sessions)
        // 用 MAX 防止倒退：若另一路径（用户发送/clear）在 run 结束前已推进了
        // updatedAt，不应该被 finishedAt 覆盖回旧值。
        .set({ updatedAt: sql`MAX(${sessions.updatedAt}, ${patch.finishedAt})` })
        .where(eq(sessions.id, row.sessionId));
      // 双路广播（webContents.send + device-link tap）让本机和远端 renderer
      // sessionsStore.patchLocal 就地更新 updatedAt，侧栏时间立即跳到"刚跑完"。
      this.broadcastSessionPatched(row.sessionId, {
        updatedAt: new Date(patch.finishedAt).toISOString(),
      });
    }
    if (row) this.bumpSidebarIndexCache();
    return row ? scheduleRunToCamel(row) : null;
  }

  /** Claim only the interrupted turn in the task the user chose to continue.
   * Ordinary user input, completed/cleared turns and another running owner
   * invalidate the claim. Later runs in other tasks do not rewrite this run. */
  async claimInterruptedRun(sessionId: string, heartbeatAt: number): Promise<ScheduleRun | null> {
    const [row] = await this.getDb().update(scheduleRuns).set({
      status: 'running', heartbeatAt, finishedAt: null, errorMsg: null, readAt: null,
    }).where(sql`${scheduleRuns.id} = (
      SELECT r.id FROM schedule_runs r
      JOIN schedules s ON s.id = r.schedule_id
      JOIN sessions t ON t.id = r.session_id
      WHERE r.session_id = ${sessionId}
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
    )`).returning();
    if (row) this.bumpSidebarIndexCache();
    return row ? scheduleRunToCamel(row) : null;
  }

  /** Same failure stays quiet until the existing recovery contract observes success. */
  async hasUnrecoveredMatchingFailure(run: ScheduleRun): Promise<boolean> {
    if (!run.errorMsg) return false;
    let errorMatch = sql`${scheduleRuns.errorMsg} = ${run.errorMsg}`;
    // #10547: claim IDs vary each turn. Keep them in history, but match only
    // the fixed cancellation reason when deciding whether to notify again.
    const cancellation = /^Scheduled turn continuation was cancelled \(reason: (all_wake_tasks_stopped|bridge_aborted|graceful_stop|user_stop|wake_contract_unfulfilled|unknown), continuationId: ([1-9][0-9]*|unknown)\)$/.exec(run.errorMsg);
    if (cancellation && (cancellation[2] === 'unknown' || Number.isSafeInteger(Number(cancellation[2])))) {
      const prefix = `Scheduled turn continuation was cancelled (reason: ${cancellation[1]}, continuationId: `;
      const storedId = sql`substr(${scheduleRuns.errorMsg}, ${prefix.length + 1}, length(${scheduleRuns.errorMsg}) - ${prefix.length + 1})`;
      // Validate stored rows too: do not merge unrelated or malformed errors.
      // Filtering stays in SQLite and retains the existing LIMIT 1 bound.
      errorMatch = sql`substr(${scheduleRuns.errorMsg}, 1, ${prefix.length}) = ${prefix}
        AND substr(${scheduleRuns.errorMsg}, -1) = ')'
        AND (${storedId} = 'unknown' OR (
          ${storedId} NOT GLOB '*[^0-9]*'
          AND substr(${storedId}, 1, 1) BETWEEN '1' AND '9'
          AND CAST(${storedId} AS INTEGER) BETWEEN 1 AND ${Number.MAX_SAFE_INTEGER}
        ))`;
    }
    // 瞬时前置检查故障按 24h 窗口升级兜底提醒：窗口内重复通知照常去重，满 24h 后
    // 不让上一次升级记录吞掉新一轮兜底外发通知；非瞬时故障仍保持恢复前全量去重。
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

  /** Inspect unrecovered transient precheck failures so the scheduler can keep brief outages quiet and escalate after 24 hours. */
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

  /** Any completed run since `since`, whatever started it. */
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
      // 最近的一次在前，便于 UI 抽屉直接展示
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

  /**
   * message agent_meta 是 runId、单段费用与 Token 用量的持久化账本。正常路径已同步更新
   * schedule_runs 费用聚合；这里在读取时用消息账本覆盖费用，并顺手汇总展示所需 Token，
   * 不增加额外查询。legacy run 没有 runId，保持“不可精确拆分”。
   */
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
    // Chunking bind parameters must also bound RPC fan-out for large histories.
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
        // Attributable tokens can arrive without a quote. Preserve the
        // unavailable charge so history can display its token fallback.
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

  /**
   * Sidebar 聚合索引用的轻量 run 列表：
   * - 每个 session 只返回最新的 run 映射，读取量不随同一任务的运行次数增长。
   * - 额外包含全部 running 与未读终态 run，供运行标记对账和未读计数。
   * - 每个 session 保留最近一次尚未恢复的失败/中断，以及最新的真实失败；已读不等于恢复。
   * - 未读旧 run 先返回以累计 session 红点，最新映射最后返回以裁决 Automation 归属。
   * - 非最新 running 不携带 sessionId，只参与运行标记对账。
   * - 内部例行任务在 SQL 内排除，避免未读历史随运行次数累积到公共侧栏内存中。
   */
  async listSidebarIndexRuns(): Promise<ScheduleSidebarIndexRun[]> {
    if (
      this.sidebarIndexInFlight &&
      this.sidebarIndexInFlight.generation === this.sidebarIndexGeneration
    ) {
      return this.sidebarIndexInFlight.promise;
    }
    const generation = this.sidebarIndexGeneration;
    const promise = runAsBackgroundDbRpc(async () => {
    const revision = await this.readSidebarIndexRevision();
    const cached = this.sidebarIndexCache;
    if (
      generation === this.sidebarIndexGeneration &&
      cached &&
      cached.revision === revision
    ) {
      return cached.runs;
    }
    const db = this.getDb();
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
      failureKind: failureKindSql('schedule_runs'),
      errorMsg: scheduleRuns.errorMsg,
      preRunBlocked: sql<number | null>`CASE WHEN json_valid(schedule_runs.pre_run_hook_result)
        THEN json_extract(schedule_runs.pre_run_hook_result, '$.decision') = 'block'
          AND json_extract(schedule_runs.pre_run_hook_result, '$.status') IN ('failed', 'timed_out') END`,
      preRunTransientQuiet: sql<number | null>`CASE WHEN json_valid(schedule_runs.pre_run_hook_result)
        THEN json_extract(schedule_runs.pre_run_hook_result, '$.transientQuiet') = 1 END`,
      prCheckDiagnosis: sql<string | null>`CASE WHEN json_valid(schedule_runs.pre_run_hook_result)
        THEN CASE WHEN json_type(schedule_runs.pre_run_hook_result, '$.prCheckDiagnosis') = 'object'
        THEN json_extract(schedule_runs.pre_run_hook_result, '$.prCheckDiagnosis') END END`,
      missingPlugin: sql<string | null>`CASE WHEN json_valid(schedule_runs.pre_run_hook_result)
        THEN json_extract(schedule_runs.pre_run_hook_result, '$.missingPlugin') END`,
    };
    // LIMIT on the full projection can still parse every unread hook before
    // SQLite sorts. Bound eligible IDs first, then evaluate only those rows.
    const recentUnreadRunIds = db
      .select({ id: scheduleRuns.id })
      .from(scheduleRuns)
      .innerJoin(schedules, eq(scheduleRuns.scheduleId, schedules.id))
      .where(and(unreadTerminalRunWhere(), publicScheduleRunWhere()))
      .orderBy(desc(scheduleRuns.firedAt), desc(scheduleRuns.id))
      .limit(SIDEBAR_UNREAD_RUN_LIMIT);
    // 依次执行而非 Promise.all 并发 5 路：SQLite 单线程执行，并发派发只会占满
    // backgroundInFlight/backgroundQueued 配额并阻塞前台写入插队。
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
        eq(
          scheduleRuns.id,
          sql`(
            SELECT failed.id FROM schedule_runs AS failed
            WHERE failed.session_id = ${scheduleSessionLatestRuns.sessionId}
              AND failed.status IN ('failed', 'interrupted')
              AND NOT ${failureRecoveredSql('failed')}
            ORDER BY failed.fired_at DESC, failed.id DESC LIMIT 1
          )`,
        ),
      )
      .innerJoin(schedules, eq(scheduleRuns.scheduleId, schedules.id))
      .where(publicScheduleRunWhere());
    const latestRealFailedRows = await db
      .select(projection)
      .from(scheduleSessionLatestRuns)
      .innerJoin(
        scheduleRuns,
        eq(
          scheduleRuns.id,
          sql`(
            SELECT failed.id FROM schedule_runs AS failed
            WHERE failed.session_id = ${scheduleSessionLatestRuns.sessionId}
              AND failed.status = 'failed'
              AND NOT ${failureRecoveredSql('failed')}
            ORDER BY failed.fired_at DESC, failed.id DESC LIMIT 1
          )`,
        ),
      )
      .innerJoin(schedules, eq(scheduleRuns.scheduleId, schedules.id))
      .where(publicScheduleRunWhere());
    const latestRunIds = new Set(latestSessionRows.map((row) => row.runId));
    // SQL 按 fired_at 新→旧截 200 条；组装仍把其中较旧的未读放前面，红点累计后再用尾部最新映射裁决归属。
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

    const indexedRuns = rows.map((row) => ({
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
        ...(row.status === 'failed' && row.preRunBlocked === 1 ? { preRunBlocked: true as const } : {}),
        ...(row.status === 'failed' && row.preRunTransientQuiet === 1 ? { preRunTransientQuiet: true as const } : {}),
        errorMsg: row.errorMsg ?? undefined,
        prCheckDiagnosis: row.prCheckDiagnosis ? readPrCheckDiagnosis(JSON.parse(row.prCheckDiagnosis)) : undefined,
        ...missingPluginField(row.missingPlugin),
      } : {}),
    }));

    const linkedSessionIds = new Set(
      indexedRuns.map((run) => run.sessionId).filter((id): id is string => Boolean(id)),
    );
    const scheduleByLegacyKey = await this.listSchedulesByLegacyKey(db);
    const legacySessions =
      scheduleByLegacyKey.size === 0
        ? []
        : await db
            .select({
              id: sessions.id,
              title: sessions.title,
              workspaceKind: sessions.workspaceKind,
              workingDir: sessions.workingDir,
              updatedAt: sessions.updatedAt,
            })
            .from(sessions)
            .where(legacyTitleWhere());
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

      legacyRuns.push({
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
        // Legacy rows have no schedule_runs.read_at. Treat them as read so old
        // history can group under the real schedule without creating new dots.
        readAt: session.updatedAt,
      });
    }

    const runs = [...indexedRuns, ...legacyRuns].filter((run) => run.scheduleSource !== 'bot');
    if (generation === this.sidebarIndexGeneration) {
      this.sidebarIndexCache = { generation, revision, runs };
    }
    return runs;
    }).finally(() => {
      if (this.sidebarIndexInFlight?.promise === promise) {
        this.sidebarIndexInFlight = null;
      }
    });
    this.sidebarIndexInFlight = { generation, promise };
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

  /**
   * Automation 任务总开销：新数据按 scheduler user 消息标记的 turn 归属汇总
   * messages.agent_meta.turnCostUsd；绑定到已有会话时不把整条 session 的历史 cost 算进来。
   * 老数据没有 origin 标记，继续按 legacy schedule session 的总 cost 兜底。
   */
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

    const scheduleByLegacyKey = await this.listSchedulesByLegacyKey(db);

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
        // Same-millisecond user rows establish attribution before assistant costs.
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

    // 纯 tool turn 没有 assistant message 可挂账，费用会直接写在 schedule_runs。
    // 正常消息费用已经进入 message ledger；混合 run 则只补 schedule_runs 快照中
    // 尚未被消息账本覆盖的余量，避免漏记 direct segment 或双计。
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
      // 历史脏数据的币种不一致时保留持久化实际金额，不能让整个 dashboard 抛错。
      if (messageTotal.currency !== total.currency) return total;
      const amount = Math.max(0, total.amount - messageTotal.amount);
      return amount > 0 ? { ...total, amount } : null;
    };

    for (const run of runCostRows) {
      if (run.costAttribution === 'unavailable' && run.status !== 'running') {
        // 消息账本已经给出该 run 的费用时，以账本为准；schedule_runs 快照可由
        // listRuns 的 hydrate 路径自愈，不应把任务误标成“部分费用不可用”。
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
    // 先 select 一次拿到 scheduleId（callers 需要它来定位 'changed' 事件目标 schedule）；
    // 找不到直接返回 null，不抛错（与 update/updateRun 的契约对齐）。
    const condition = and(
      eq(scheduleRuns.id, id),
      options?.excludeBotSchedules ? publicScheduleRunWhere() : undefined,
    );
    const [row] = await db.select().from(scheduleRuns).where(condition).limit(1);
    if (!row) return null;
    await db.delete(scheduleRuns).where(condition);
    this.bumpSidebarIndexCache();
    return scheduleRunToCamel(row);
  }

  async deleteOrphanRuns(): Promise<number> {
    const db = this.getDb();
    // 显式 .run() 才能经 drizzleProxy 拿到 changes(见 claimDueFire 注释)
    const result = await db
      .delete(scheduleRuns)
      .where(sql`${scheduleRuns.scheduleId} NOT IN (SELECT ${schedules.id} FROM ${schedules})`)
      .run();
    const changes = (result as unknown as { changes?: number }).changes;
    return typeof changes === 'number' ? changes : 0;
  }

  /**
   * 是否存在 running 行;传 scheduleId 只查该 schedule 名下(引擎清扫善后的
   * "是否仍有活 run"不变量用,无上限,不受 listRuns 展示条数影响);
   * 不传 = 全局(updater 自动重启的 busy probe 沿用)。
   */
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
        // A live owner may not have committed its input yet. After the stale
        // sweep, only the existing accepted-input ledger consumes the trigger.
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
    // 僵尸判定 = 'running' 且过期:带心跳的行按 heartbeat_at 对 staleBefore;
    // NULL 心跳行(老版本实例写入)按 fired_at 对 legacyStaleBefore(未传则回落
    // staleBefore,即启动清理的兜底语义)。心跳仍新鲜的 running 行属于另一个共库
    // 活实例,绝不能动 —— 曾经的无条件 UPDATE 会把对方 in-flight run 标成
    // interrupted,留下假失败红点与 errorMsg 残留。excludeRunIds(本进程
    // in-flight)无条件排除,自家心跳停摆也不自伤。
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
    // UPDATE 的 WHERE 重查完整僵尸条件而不是只按上面 SELECT 的 id 快照:两步之间
    // owner 实例可能刚好正常收口(status 已翻 success/failed),不能把它改回
    // interrupted。极端竞态下 UPDATE 实际命中可能少于 SELECT,返回的 scheduleIds
    // 至多让调用方多广播一次无害刷新。errorMsg 固定 'app restarted',UI 错误摘要
    // 框直接展示中断原因。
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
    const db = this.getDb();
    // 只动仍是 'running' 的行:run 刚被引擎收口(success/failed/...)的竞态下,
    // 心跳续期不该往终态行上补写。
    await db
      .update(scheduleRuns)
      .set({ heartbeatAt })
      .where(and(inArray(scheduleRuns.id, [...runIds]), eq(scheduleRuns.status, 'running')))
      .run();
  }

  async touchClaimLeases(
    leases: readonly { scheduleId: string; claimedRevision: number }[],
    heartbeatAt: number,
  ): Promise<void> {
    if (leases.length === 0) return;
    const db = this.getDb();
    for (const lease of leases) {
      await db
        .update(schedules)
        .set({ claimedAt: heartbeatAt })
        .where(
          and(
            eq(schedules.id, lease.scheduleId),
            eq(schedules.status, 'active'),
            eq(schedules.manual, false),
            isNull(schedules.nextFireAt),
            eq(schedules.claimedRevision, lease.claimedRevision),
            eq(schedules.scheduleRevision, lease.claimedRevision),
          ),
        )
        .run();
    }
  }

  async confirmClaimDispatch(
    scheduleId: string,
    runId: string,
    claimedRevision: number,
    heartbeatAt: number,
  ): Promise<boolean> {
    const db = this.getDb();
    const [confirmed] = await db
      .update(schedules)
      .set({ claimedAt: heartbeatAt })
      .where(
        and(
          eq(schedules.id, scheduleId),
          eq(schedules.status, 'active'),
          eq(schedules.manual, false),
          isNull(schedules.nextFireAt),
          eq(schedules.claimedRevision, claimedRevision),
          eq(schedules.scheduleRevision, claimedRevision),
          sql`EXISTS (
            SELECT 1 FROM ${scheduleRuns}
            WHERE ${scheduleRuns.id} = ${runId}
              AND ${scheduleRuns.scheduleId} = ${schedules.id}
              AND ${scheduleRuns.claimedRevision} = ${claimedRevision}
              AND ${scheduleRuns.status} = 'running'
          )`,
        ),
      )
      .returning({ id: schedules.id });
    return Boolean(confirmed);
  }

  // ---------- 未读 run 统计 / 标记（sidebar badge 用） ----------

  /**
   * 全局未读 run 数：状态为终态（success/failed/aborted/interrupted）且 read_at IS NULL。
   * 'running' 不计入：跑到一半的不算"用户漏看的结果"。
   * 'interrupted' 计入：app 重启时丢的 run 也需要让用户感知，便于决定是否重跑。
   */
  async getUnreadRunCount(): Promise<number> {
    const db = this.getDb();
    const [row] = await db
      .select({ n: sql<number>`count(*)` })
      .from(scheduleRuns)
      .where(and(unreadTerminalRunWhere(), publicScheduleRunWhere()));
    return Number(row?.n ?? 0);
  }

  /**
   * 把单条 run 标记为已读。仅终态 run（success/failed/aborted）有效，
   * 'running' 调用 = no-op。返回该 run 的 scheduleId（用于事件广播）；
   * run 不存在 / 状态不是终态 / 已经读过 → 返回 null（调用方据此跳过广播）。
   *
   * 选 per-run 而不是 per-schedule：用户只点击查看了这一条 run，
   * 同 schedule 下其他历史 run 不应被自动消化。
   */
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
    await db.update(scheduleRuns).set({ readAt: Date.now() }).where(eq(scheduleRuns.id, runId));
    this.bumpSidebarIndexCache();
    return row.scheduleId;
  }

  /**
   * 把指定 schedule 下所有未读的终态 run 一次性标记为已读。
   * 调用方场景：用户主动 pause / delete 一条 automation —— 既然不再关心后续触发,
   * 历史结果的红点也跟着清掉,避免 sidebar badge 永远停在一个非零数。
   * 仍只覆盖终态 run (与 markRunRead 一致),'running' 不动。
   * 返回实际被更新的行数,调用方据此决定是否需要广播 read 事件。
   */
  /**
   * 把所有 schedule 下的未读终态 run 一次性标记为已读。
   * 用户场景：sidebar 右键 "Automations" → "Mark all as read",
   * 一次清掉全部红点(常见于离线一段时间回来攒了一堆通知不想逐条看)。
   * 仍只覆盖终态 run,'running' 不动。
   * 返回实际被更新的行数,调用方据此决定是否广播事件。
   */
  async markAllUnreadRuns(): Promise<number> {
    const db = this.getDb();
    // 显式 .run() 才能经 drizzleProxy 拿到 changes(见 claimDueFire 注释)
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
    const db = this.getDb();
    // 显式 .run() 才能经 drizzleProxy 拿到 changes(见 claimDueFire 注释)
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

  /**
   * Legacy compatibility: older/deleted automation data can leave scheduler-created
   * sessions without schedule_runs rows. The sidebar can still surface them through
   * source/title grouping; the automation detail should not look empty in that case.
   */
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

    const directScheduleIdByLegacyKey = await this.listDirectScheduleIdsByLegacyKey(db);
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

  private async listSchedulesByLegacyKey(
    db: SchedulerDrizzleDb,
  ): Promise<Map<string, LegacyScheduleLookupEntry>> {
    const directScheduleIdByLegacyKey = await this.listDirectScheduleIdsByLegacyKey(db);
    const scheduleRows = await db
      .select({
        id: schedules.id,
        name: schedules.name,
        legacySessionFallback: schedules.legacySessionFallback,
        status: schedules.status,
        source: schedules.source,
        nextFireAt: schedules.nextFireAt,
        workspaceKind: schedules.workspaceKind,
        workingDir: schedules.workingDir,
        projectConfigId: schedules.projectConfigId,
        updatedAt: schedules.updatedAt,
      })
      .from(schedules)
      .orderBy(desc(schedules.updatedAt));

    const scheduleByLegacyKey = new Map<string, LegacyScheduleLookupEntry>();
    for (const schedule of scheduleRows) {
      const key = legacyScheduleKey({
        name: schedule.name,
        workspaceKind: schedule.workspaceKind,
        workingDir: schedule.workingDir,
      });
      // 只有 migration 显式标记的存量任务允许按名称/目录认领无 runId 的旧会话。
      // 新任务（包括删除后同名重建）只认稳定 scheduleId，不能覆盖实例身份隔离。
      if (!schedule.legacySessionFallback) continue;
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

    // 每个 session 只需要最新一次显式 run 归属来裁决 legacy key。直接扫
    // schedule_runs 会让 Sidebar 查询随 Automation 全历史线性增长；0098 的
    // 投影把这里收敛为每个 session 至多一行。
    const linkedLegacyRows = await db
      .select({
        id: schedules.id,
        name: schedules.name,
        legacySessionFallback: schedules.legacySessionFallback,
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
      .where(legacyTitleWhere())
      .orderBy(desc(scheduleSessionLatestRuns.firedAt), desc(schedules.updatedAt));

    const linkedKeys = new Set<string>();
    for (const row of linkedLegacyRows) {
      if (!row.legacySessionFallback) continue;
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

  private async listDirectScheduleIdsByLegacyKey(
    db: SchedulerDrizzleDb,
  ): Promise<Map<string, string>> {
    const scheduleRows = await db
      .select({
        id: schedules.id,
        name: schedules.name,
        legacySessionFallback: schedules.legacySessionFallback,
        workspaceKind: schedules.workspaceKind,
        workingDir: schedules.workingDir,
        updatedAt: schedules.updatedAt,
      })
      .from(schedules)
      .orderBy(desc(schedules.updatedAt));

    const directScheduleIdByLegacyKey = new Map<string, string>();
    for (const schedule of scheduleRows) {
      // 非兼容的新任务不能抢走真正存量任务的 legacy key 所有权。
      if (!schedule.legacySessionFallback) continue;
      const key = legacyScheduleKey({
        name: schedule.name,
        workspaceKind: schedule.workspaceKind,
        workingDir: schedule.workingDir,
      });
      if (!directScheduleIdByLegacyKey.has(key)) {
        directScheduleIdByLegacyKey.set(key, schedule.id);
      }
    }
    return directScheduleIdByLegacyKey;
  }
}
