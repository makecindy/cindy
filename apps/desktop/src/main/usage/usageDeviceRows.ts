import { parseProviderYears, type ProviderYears } from '@cindy/maker-shared/recap-connections';
import { randomUUID } from 'node:crypto';
import { gzip as gzipCb, gunzip as gunzipCb } from 'node:zlib';
import { promisify } from 'node:util';

import { providerYears } from './recapProviderYears.js';
import { normalizeRegionalMoney, type RegionalMoney } from '../../shared/regionalMoney.js';
import type { DailyModelUsageRow } from '../localDb/dailyModelUsage.js';
import type { DailySessionUsageRow, UsageTaskMeta } from '../localDb/dailySessionUsage.js';

const gzipAsync = promisify(gzipCb);
const gunzipAsync = promisify(gunzipCb);

export const USAGE_DEVICE_ROWS_FORMAT = 'usage-device-rows-v1';
const MAX_ROWS_GZ_BASE64_BYTES = 1_500_000;
const MAX_ROWS_JSON_BYTES = 32 * 1024 * 1024;
const DAY_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;

export interface UsageSpendDayRow {
  day: string;
  monies: RegionalMoney[];
}

export interface UsageDeviceRows {
  providerYears?: ProviderYears;
  spendDays: UsageSpendDayRow[];
  modelRows: DailyModelUsageRow[];
  sessionRows: DailySessionUsageRow[];
  tasks: UsageTaskMeta[];
}

export interface UsageTaskDelta {
  removedTaskIds: string[];
}

export interface UsageTaskDeltaCache {
  encode(
    scopeKey: string,
    requestedBase: string | null | undefined,
    visibleTasks: readonly UsageTaskMeta[],
  ): {
    tasks: UsageTaskMeta[];
    tasksToken: string;
    tasksDelta?: UsageTaskDelta;
  };
}

export type UsageDeviceRowsResponse =
  | {
      format: typeof USAGE_DEVICE_ROWS_FORMAT;
      todayKey: string;
      sinceDay: string | null;
      rowsGz: string;
      tasksToken?: string;
      tasksDelta?: UsageTaskDelta;
    }
  | { format: typeof USAGE_DEVICE_ROWS_FORMAT; oversize: true };

export interface UsageDeviceRowsReaderDeps {
  getProviderYears?(): ProviderYears | undefined;
  getAllSpendDays(sinceDay?: string): Promise<UsageSpendDayRow[]>;
  getModelUsageSince(sinceDayKey: string): Promise<DailyModelUsageRow[]>;
  getSessionUsageSince(
    sinceDayKey: string,
  ): Promise<{ rows: DailySessionUsageRow[]; tasks: UsageTaskMeta[] }>;
  remoteVisibleTaskIds(sessionIds: readonly string[]): Promise<ReadonlySet<string>>;
  todayKey(): string;
  taskDeltaCache?: UsageTaskDeltaCache;
  scopeKey?(): string;
}

const MAX_TASK_DELTA_SNAPSHOTS = 16;

function isTaskBaseToken(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 128;
}

export function createUsageTaskDeltaCache(maxSnapshots = MAX_TASK_DELTA_SNAPSHOTS): UsageTaskDeltaCache {
  const limit = Math.max(1, maxSnapshots);
  const entries = new Map<string, { scopeKey: string; token: string; byId: Map<string, string> }>();

  return {
    encode(scopeKey, requestedBase, visibleTasks) {
      const currentById = new Map<string, string>();
      for (const task of visibleTasks) {
        currentById.set(task.sessionId, JSON.stringify(task));
      }
      let latest: { scopeKey: string; token: string; byId: Map<string, string> } | undefined;
      for (const entry of entries.values()) {
        if (entry.scopeKey === scopeKey) latest = entry;
      }
      let token: string;
      let storedById: Map<string, string>;
      if (
        latest &&
        latest.byId.size === currentById.size &&
        [...currentById.entries()].every(([id, serialized]) => latest.byId.get(id) === serialized)
      ) {
        token = latest.token;
        storedById = latest.byId;
      } else {
        token = randomUUID();
        storedById = currentById;
      }
      const baseKey = isTaskBaseToken(requestedBase) ? `${scopeKey}\u0000${requestedBase}` : null;
      const base = baseKey ? entries.get(baseKey) : undefined;
      const currentKey = `${scopeKey}\u0000${token}`;
      entries.delete(currentKey);
      entries.set(currentKey, { scopeKey, token, byId: storedById });
      while (entries.size > limit) {
        const oldest = entries.keys().next().value;
        if (oldest === undefined) break;
        entries.delete(oldest);
      }
      if (!base) {
        return { tasks: [...visibleTasks], tasksToken: token };
      }
      if (base.token === token) {
        return { tasks: [], tasksToken: token, tasksDelta: { removedTaskIds: [] } };
      }
      const tasks = visibleTasks.filter(
        (task) => base.byId.get(task.sessionId) !== currentById.get(task.sessionId),
      );
      const removedTaskIds = [...base.byId.keys()].filter((id) => !currentById.has(id));
      return { tasks, tasksToken: token, tasksDelta: { removedTaskIds } };
    },
  };
}

export function isDayKey(value: unknown): value is string {
  return typeof value === 'string' && DAY_KEY_RE.test(value);
}

export interface UsageDeviceRowsRequest {
  sinceDay: string | null;
  tasksBase?: string | null;
  modelsOnly?: boolean;
}

export function parseUsageDeviceRowsRequest(arg: unknown): UsageDeviceRowsRequest | null {
  if (arg === undefined || arg === null) return { sinceDay: null };
  if (typeof arg !== 'object' || Array.isArray(arg)) return null;
  const raw = arg as { sinceDay?: unknown; tasksBase?: unknown; modelsOnly?: unknown };
  const sinceDay = raw.sinceDay;
  if (sinceDay !== undefined && sinceDay !== null && !isDayKey(sinceDay)) return null;
  const tasksBase = isTaskBaseToken(raw.tasksBase) ? raw.tasksBase : undefined;
  return {
    sinceDay: sinceDay ?? null,
    ...(tasksBase ? { tasksBase } : {}),
    ...(raw.modelsOnly === true ? { modelsOnly: true } : {}),
  };
}

export async function readUsageDeviceRows(
  deps: UsageDeviceRowsReaderDeps,
  request: UsageDeviceRowsRequest,
): Promise<UsageDeviceRowsResponse> {
  const todayKey = deps.todayKey();
  const recorded = deps.getProviderYears?.();
  const sinceDay = request.sinceDay;
  const [spendDays, modelRows, sessionUsage] = await Promise.all([
    request.modelsOnly ? [] : deps.getAllSpendDays(sinceDay ?? undefined),
    deps.getModelUsageSince(sinceDay ?? '0000-01-01'),
    request.modelsOnly ? { tasks: [], rows: [] } : deps.getSessionUsageSince(sinceDay ?? '0000-01-01'),
  ]);
  const visible = request.modelsOnly ? new Set<string>() : await deps.remoteVisibleTaskIds(sessionUsage.tasks.map((task) => task.sessionId));
  const visibleTasks = sessionUsage.tasks.filter((task) => visible.has(task.sessionId));
  const encodedTasks = !request.modelsOnly && deps.taskDeltaCache
    ? deps.taskDeltaCache.encode(
        deps.scopeKey?.() ?? 'default',
        sinceDay ? request.tasksBase : null,
        visibleTasks,
      )
    : { tasks: visibleTasks, tasksToken: undefined, tasksDelta: undefined };
  const rows = {
    spendDays: sinceDay ? spendDays.filter((row) => row.day >= sinceDay) : spendDays,
    modelRows: request.modelsOnly
      ? modelRows.map(({ day, agentKind, model, inputTokens, outputTokens, cacheReadTokens, cacheCreateTokens }) =>
          ({ day, agentKind, model, inputTokens, outputTokens, cacheReadTokens, cacheCreateTokens }))
      : modelRows,
    sessionRows: sessionUsage.rows.filter((row) => visible.has(row.sessionId)),
    tasks: encodedTasks.tasks,
  };
  const years = parseProviderYears(request.modelsOnly ? providerYears(modelRows, todayKey, recorded) : recorded);
  const encode = async (summary?: ProviderYears) => {
    const json = Buffer.from(JSON.stringify({ ...rows, providerYears: summary }), 'utf8');
    if (json.length > MAX_ROWS_JSON_BYTES) return null;
    const compressed = (await gzipAsync(json)).toString('base64');
    return compressed.length <= MAX_ROWS_GZ_BASE64_BYTES ? compressed : null;
  };
  const rowsGz = (years ? await encode(years) : null) ?? await encode();
  if (!rowsGz) {
    return { format: USAGE_DEVICE_ROWS_FORMAT, oversize: true };
  }
  return {
    format: USAGE_DEVICE_ROWS_FORMAT,
    todayKey,
    sinceDay,
    rowsGz,
    ...(encodedTasks.tasksToken ? { tasksToken: encodedTasks.tasksToken } : {}),
    ...(encodedTasks.tasksDelta ? { tasksDelta: encodedTasks.tasksDelta } : {}),
  };
}

const MAX_DATE_MS = 8.64e15;

export function isUnixMs(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= MAX_DATE_MS;
}

function finiteNonNegative(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

function isAgentKind(value: unknown): value is DailyModelUsageRow['agentKind'] {
  return (
    value === 'claude-code' ||
    value === 'codex' ||
    value === 'pi' ||
    value === 'acp' ||
    value === 'media' ||
    value === 'auxiliary'
  );
}

export function sanitizeUsageDeviceRows(value: unknown): UsageDeviceRows | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = value as {
    providerYears?: unknown;
    spendDays?: unknown;
    modelRows?: unknown;
    sessionRows?: unknown;
    tasks?: unknown;
  };
  if (!Array.isArray(raw.spendDays) || !Array.isArray(raw.modelRows)) return null;
  const spendDays: UsageSpendDayRow[] = [];
  for (const row of raw.spendDays as Array<{ day?: unknown; monies?: unknown }>) {
    if (!row || !isDayKey(row.day) || !Array.isArray(row.monies)) continue;
    const monies = row.monies
      .map((money) => normalizeRegionalMoney(money))
      .filter((money): money is RegionalMoney => Boolean(money && money.amount > 0));
    if (monies.length > 0) spendDays.push({ day: row.day, monies });
  }
  const modelRows: DailyModelUsageRow[] = [];
  for (const row of raw.modelRows as Array<Partial<DailyModelUsageRow>>) {
    if (!row || !isDayKey(row.day) || !isAgentKind(row.agentKind)) continue;
    if (typeof row.model !== 'string' || row.model.length === 0 || row.model.length > 256) continue;
    const money = normalizeRegionalMoney(row.money);
    if (!money) continue;
    modelRows.push({
      day: row.day,
      agentKind: row.agentKind,
      ...(row.requestCount !== undefined
        ? { requestCount: finiteNonNegative(row.requestCount) }
        : {}),
      ...(isShortString(row.source) ? { source: row.source } : {}),
      ...(isShortString(row.providerId) ? { providerId: row.providerId } : {}),
      ...(row.agentKind === 'acp' && isShortString(row.engineName) ? { engineName: row.engineName } : {}),
      ...(row.agentKind === 'acp' && row.acpMissingPrice === true ? { acpMissingPrice: true } : {}),
      ...(row.agentKind === 'acp' && row.cacheUsageUnavailable === true ? { cacheUsageUnavailable: true } : {}),
      model: row.model,
      money,
      inputTokens: finiteNonNegative(row.inputTokens),
      outputTokens: finiteNonNegative(row.outputTokens),
      cacheReadTokens: finiteNonNegative(row.cacheReadTokens),
      cacheCreateTokens: finiteNonNegative(row.cacheCreateTokens),
    });
  }
  const sessionRows: DailySessionUsageRow[] = [];
  for (const row of (Array.isArray(raw.sessionRows) ? raw.sessionRows : []) as Array<
    Partial<DailySessionUsageRow>
  >) {
    if (!row || !isDayKey(row.day) || !isShortString(row.sessionId)) continue;
    const tokens = finiteNonNegative(row.tokens);
    if (tokens > 0) sessionRows.push({ day: row.day, sessionId: row.sessionId, tokens,
      ...(row.auxiliaryTokens !== undefined ? { auxiliaryTokens: Math.min(tokens, finiteNonNegative(row.auxiliaryTokens)) } : {}),
    });
  }
  const tasks: UsageTaskMeta[] = [];
  for (const task of (Array.isArray(raw.tasks) ? raw.tasks : []) as Array<Partial<UsageTaskMeta>>) {
    if (!task || !isShortString(task.sessionId)) continue;
    tasks.push({
      sessionId: task.sessionId,
      title: typeof task.title === 'string' ? task.title.slice(0, 500) : '',
      model: typeof task.model === 'string' ? task.model.slice(0, 256) : '',
      providerId: isShortString(task.providerId) ? task.providerId : null,
      source: isShortString(task.source) ? task.source : null,
      contextTokens: finiteNonNegative(task.contextTokens),
      contextWindow: finiteNonNegative(task.contextWindow),
      lastActiveAt: isUnixMs(task.lastActiveAt) ? task.lastActiveAt : 0,
    });
  }
  const providerYears = parseProviderYears(raw.providerYears);
  return { spendDays, modelRows, sessionRows, tasks, ...(providerYears ? { providerYears } : {}) };
}

function isShortString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 256;
}

export async function decodeUsageDeviceRowsResponse(
  value: unknown,
): Promise<
  | {
      kind: 'rows';
      todayKey: string;
      sinceDay: string | null;
      rows: UsageDeviceRows;
      tasksToken?: string;
      tasksDelta?: UsageTaskDelta;
    }
  | { kind: 'oversize' }
  | null
> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const response = value as Record<string, unknown>;
  if (response.format !== USAGE_DEVICE_ROWS_FORMAT) return null;
  if (response.oversize === true) return { kind: 'oversize' };
  if (!isDayKey(response.todayKey) || typeof response.rowsGz !== 'string') return null;
  const sinceDay = response.sinceDay === null ? null : response.sinceDay;
  if (sinceDay !== null && !isDayKey(sinceDay)) return null;
  const tasksToken = isTaskBaseToken(response.tasksToken) ? response.tasksToken : undefined;
  let tasksDelta: UsageTaskDelta | undefined;
  if (response.tasksDelta && typeof response.tasksDelta === 'object' && !Array.isArray(response.tasksDelta)) {
    const rawRemoved = (response.tasksDelta as { removedTaskIds?: unknown }).removedTaskIds;
    if (Array.isArray(rawRemoved)) {
      tasksDelta = { removedTaskIds: rawRemoved.filter(isShortString) };
    }
  }
  try {
    const json = await gunzipAsync(Buffer.from(response.rowsGz, 'base64'), {
      maxOutputLength: MAX_ROWS_JSON_BYTES,
    });
    const rows = sanitizeUsageDeviceRows(JSON.parse(json.toString('utf8')));
    return rows
      ? {
          kind: 'rows',
          todayKey: response.todayKey,
          sinceDay,
          rows,
          ...(tasksToken ? { tasksToken } : {}),
          ...(tasksDelta ? { tasksDelta } : {}),
        }
      : null;
  } catch {
    return null;
  }
}
