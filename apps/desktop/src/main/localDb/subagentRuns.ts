import { createId } from '@paralleldrive/cuid2';
import {
  PI_DURABLE_SUBAGENT_CAPABILITIES,
  SUBAGENT_PR1_CAPABILITIES,
  type SubagentActivityEntry,
  type SubagentCapabilities,
  type SubagentProvider,
  type SubagentRun,
  type SubagentRunDetail,
  type SubagentRunStatus,
  type SubagentTranscriptEntry,
} from '@cindy/maker-shared/subagent-workspace';
import { parseMessageToolUse } from '@cindy/maker-shared/message-normalize';
import { normalizeSubagentObservation } from '@cindy/maker-shared/subagent-observation';
import {
  isSubagentResultError,
  normalizeAgentTaskUpdate,
  reportedSubagentActivity,
  subagentSpawnResultIndicatesRunning,
  type AgentTaskUpdate,
} from '@cindy/maker-shared/agent-task';
import { and, desc, eq, gt, inArray, isNull, lt, ne, notInArray, or, sql, type SQL } from 'drizzle-orm';

import { getDbClient } from './client/current.js';
import { parseStoredContent } from './mapper.js';
import { messages, sessions, subagentRunAliases, subagentRuns } from './schema.js';

import { persistSubagentTranscript } from './subagentTranscriptStore.js';

const MAX_ALIAS_COUNT = 128;
const MAX_PROVIDER_RUN_IDS = 64;
const MAX_INDEXED_ALIAS_COUNT = MAX_ALIAS_COUNT + MAX_PROVIDER_RUN_IDS;
const MAX_ACTIVITY_ENTRIES = 200;
const MAX_RETURNED_RESULT_BYTES = 256 * 1024;
const DEFAULT_LIST_PAGE_SIZE = 50;
const MAX_LIST_PAGE_SIZE = 100;
const PARENT_CLOCK_SLACK_MS = 5_000;
const ROWS_BEFORE_START = 500;
const ROWS_BEFORE_UPDATE = 2_000;

const TEXT_LIMITS = {
  id: 512,
  title: 240,
  description: 8 * 1024,
  summary: 8 * 1024,
  model: 240,
  reasoningEffort: 80,
  activitySummary: 2 * 1024,
  lastToolName: 240,
} as const;

type SubagentRunRow = typeof subagentRuns.$inferSelect;

export interface PersistSubagentTaskUpdateResult {
  runId: string;
  created: boolean;
  firstForSession: boolean;
}

export interface VisibleSubagentObservationIdentity {
  provider: SubagentProvider;
  identities: string[];
}

function sliceWithoutDanglingSurrogate(value: string, end: number): string {
  let boundedEnd = end;
  if (boundedEnd > 0) {
    const last = value.charCodeAt(boundedEnd - 1);
    if (last >= 0xd800 && last <= 0xdbff) boundedEnd -= 1;
  }
  return value.slice(0, boundedEnd);
}

function boundedText(value: string | null | undefined, max: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return trimmed.length <= max ? trimmed : `${sliceWithoutDanglingSurrogate(trimmed, max - 1)}…`;
}

function boundedNumber(value: number | undefined): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.min(Number.MAX_SAFE_INTEGER, Math.floor(value))
    : undefined;
}

function boundedCost(value: number | undefined): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function flagInt(value: number | null | undefined): number | null {
  return value === 1 ? 1 : value === 0 ? 0 : null;
}

function returnedResultValues(
  data: unknown,
  terminalStatus: boolean,
  existing?: SubagentRunRow,
  reset = false,
): {
  returnedResult: string | null;
  returnedResultEmpty: number | null;
  returnedResultTruncated: number | null;
} {
  const prior = reset ? undefined : existing;
  if (prior && (prior.returnedResult !== null || prior.returnedResultEmpty === 1)) {
    return {
      returnedResult: prior.returnedResult,
      returnedResultEmpty: flagInt(prior.returnedResultEmpty),
      returnedResultTruncated: flagInt(prior.returnedResultTruncated),
    };
  }
  const unchanged = {
    returnedResult: prior?.returnedResult ?? null,
    returnedResultEmpty: flagInt(prior?.returnedResultEmpty),
    returnedResultTruncated: flagInt(prior?.returnedResultTruncated),
  };
  if (!terminalStatus || !data || typeof data !== 'object' || Array.isArray(data)) {
    return unchanged;
  }
  const raw = data as Record<string, unknown>;
  const explicitEmpty = raw.returnedResultEmpty === true || raw.returnedResultEmpty === 1;
  if (typeof raw.returnedResult !== 'string' && !explicitEmpty) return unchanged;
  const source = typeof raw.returnedResult === 'string' ? raw.returnedResult : '';
  const bounded = truncateUtf8(source, MAX_RETURNED_RESULT_BYTES);
  const empty = explicitEmpty || bounded.value.trim().length === 0;
  return {
    returnedResult: bounded.value.length > 0 ? bounded.value : null,
    returnedResultEmpty: empty ? 1 : 0,
    returnedResultTruncated:
      bounded.truncated || raw.returnedResultTruncated === true || raw.returnedResultTruncated === 1
        ? 1
        : 0,
  };
}

function parseStringArray(raw: string): string[] {
  try {
    const value: unknown = JSON.parse(raw);
    if (!Array.isArray(value)) return [];
    return value.filter((item): item is string => typeof item === 'string' && item.length > 0);
  } catch {
    return [];
  }
}

function parseActivity(raw: string): SubagentActivityEntry[] {
  try {
    const value: unknown = JSON.parse(raw);
    if (!Array.isArray(value)) return [];
    return value.filter((item): item is SubagentActivityEntry => {
      if (!item || typeof item !== 'object') return false;
      const entry = item as Partial<SubagentActivityEntry>;
      return (
        typeof entry.sequence === 'number' &&
        typeof entry.occurredAt === 'number' &&
        (entry.status === 'running' ||
          entry.status === 'completed' ||
          entry.status === 'failed' ||
          entry.status === 'stopped') &&
        (entry.kind === 'started' ||
          entry.kind === 'progress' ||
          entry.kind === 'message' ||
          entry.kind === 'question' ||
          entry.kind === 'decision' ||
          entry.kind === 'resumed' ||
          entry.kind === 'steered' ||
          entry.kind === 'completed' ||
          entry.kind === 'failed' ||
          entry.kind === 'stopped')
      );
    });
  } catch {
    return [];
  }
}

type AcpMetricEpochState = {
  current: string;
  seen: Record<string, { baseDurationMs: number; baseToolUses: number }>;
  priorToolKeys?: string[];
  toolKeys?: string[];
};
const MAX_ACP_METRIC_EPOCHS = 16;
const MAX_ACP_TOOL_KEYS = 512;
const ACP_TOOL_KEY_PATTERN = /^[0-9a-f]{16}$/;
const RESERVED_EPOCH_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function isRecordObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function addClamped(base: number, delta: number): number {
  return Math.min(Number.MAX_SAFE_INTEGER, base + delta);
}

function parseAcpToolKeys(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out = new Set<string>();
  for (const item of raw) {
    if (typeof item === 'string' && ACP_TOOL_KEY_PATTERN.test(item)) {
      out.add(item);
      if (out.size >= MAX_ACP_TOOL_KEYS) break;
    }
  }
  return [...out];
}

function mergeAcpToolKeys(priorKeys: readonly string[], incomingKeys: readonly string[]): string[] {
  if (incomingKeys.length === 0) return priorKeys.length > MAX_ACP_TOOL_KEYS ? priorKeys.slice(-MAX_ACP_TOOL_KEYS) : [...priorKeys];
  const merged = new Set<string>(priorKeys);
  for (const key of incomingKeys) merged.add(key);
  const arr = [...merged];
  return arr.length > MAX_ACP_TOOL_KEYS ? arr.slice(-MAX_ACP_TOOL_KEYS) : arr;
}

function computeEpochToolUses(
  baseToolUses: number,
  priorKeys: readonly string[],
  incomingToolUses: number | undefined,
  incomingToolKeys: readonly string[],
  fallbackToolUses: number | null,
): { toolUses: number | null; toolKeys: string[] } {
  if (incomingToolUses === undefined) {
    return { toolUses: fallbackToolUses, toolKeys: mergeAcpToolKeys(priorKeys, incomingToolKeys) };
  }
  if (incomingToolKeys.length === 0) {
    return { toolUses: addClamped(baseToolUses, incomingToolUses), toolKeys: [...priorKeys] };
  }
  const priorSet = new Set(priorKeys);
  let newCount = 0;
  for (const key of incomingToolKeys) {
    if (!priorSet.has(key)) newCount += 1;
  }
  const untracked = Math.max(0, incomingToolUses - incomingToolKeys.length);
  return {
    toolUses: addClamped(baseToolUses, newCount + untracked),
    toolKeys: mergeAcpToolKeys(priorKeys, incomingToolKeys),
  };
}

function parseAcpMetricState(raw: string | undefined): AcpMetricEpochState | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecordObject(parsed)) return null;
    const state = parsed._acpMetrics;
    if (!isRecordObject(state)) return null;
    if (typeof state.current !== 'string' || !state.current) return null;
    if (RESERVED_EPOCH_KEYS.has(state.current)) return null;
    if (!isRecordObject(state.seen)) return null;
    const seen: Record<string, { baseDurationMs: number; baseToolUses: number }> = {};
    for (const [key, val] of Object.entries(state.seen)) {
      if (!key || RESERVED_EPOCH_KEYS.has(key) || !isRecordObject(val)) continue;
      const baseDurationMs = boundedNumber(typeof val.baseDurationMs === 'number' ? val.baseDurationMs : undefined);
      const baseToolUses = boundedNumber(typeof val.baseToolUses === 'number' ? val.baseToolUses : undefined);
      if (baseDurationMs !== undefined && baseToolUses !== undefined) {
        seen[key] = { baseDurationMs, baseToolUses };
      }
    }
    const priorToolKeys = parseAcpToolKeys(state.priorToolKeys);
    const toolKeys = parseAcpToolKeys(state.toolKeys);
    return {
      current: state.current,
      seen,
      ...(priorToolKeys.length ? { priorToolKeys } : {}),
      ...(toolKeys.length ? { toolKeys } : {}),
    };
  } catch {
    return null;
  }
}

function resolveAcpMetricValues(
  data: unknown,
  update: AgentTaskUpdate,
  existing: SubagentRunRow | undefined,
  resumed: boolean,
): {
  durationMs: number | null;
  toolUses: number | null;
  acpMetrics: AcpMetricEpochState | null;
} {
  const incomingDuration = boundedNumber(update.usage?.durationMs);
  const incomingToolUses = boundedNumber(update.usage?.toolUses);
  const incomingToolKeys =
    update.provider === 'acp' && isRecordObject(data) ? parseAcpToolKeys(data.acpToolUseKeys) : [];
  const prevState = parseAcpMetricState(existing?.capabilities);
  const rawEpoch = update.provider === 'acp' && isRecordObject(data) ? data.acpMetricEpoch : undefined;
  const candidateEpoch = typeof rawEpoch === 'string' ? boundedText(rawEpoch, TEXT_LIMITS.id) : undefined;
  const epoch = candidateEpoch && !RESERVED_EPOCH_KEYS.has(candidateEpoch) ? candidateEpoch : undefined;
  if (!epoch || (incomingDuration === undefined && incomingToolUses === undefined)) {
    return {
      durationMs: incomingDuration ?? (resumed ? null : existing?.durationMs ?? null),
      toolUses: incomingToolUses ?? (resumed ? null : existing?.toolUses ?? null),
      acpMetrics: prevState,
    };
  }
  if (prevState && Object.prototype.hasOwnProperty.call(prevState.seen, epoch)) {
    if (prevState.current !== epoch) {
      return {
        durationMs: existing?.durationMs ?? null,
        toolUses: existing?.toolUses ?? null,
        acpMetrics: prevState,
      };
    }
    const base = prevState.seen[epoch];
    if (!base) {
      return {
        durationMs: existing?.durationMs ?? null,
        toolUses: existing?.toolUses ?? null,
        acpMetrics: prevState,
      };
    }
    const priorToolKeys = prevState.priorToolKeys ?? [];
    const computedTools = computeEpochToolUses(
      base.baseToolUses,
      priorToolKeys,
      incomingToolUses,
      incomingToolKeys,
      existing?.toolUses ?? null,
    );
    return {
      durationMs: incomingDuration === undefined ? existing?.durationMs ?? null : addClamped(base.baseDurationMs, incomingDuration),
      toolUses: computedTools.toolUses,
      acpMetrics: {
        current: prevState.current,
        seen: prevState.seen,
        ...(priorToolKeys.length ? { priorToolKeys } : {}),
        ...(computedTools.toolKeys.length ? { toolKeys: computedTools.toolKeys } : {}),
      },
    };
  }
  const baseDurationMs = existing?.durationMs ?? 0;
  const baseToolUses = existing?.toolUses ?? 0;
  const priorToolKeys = prevState?.toolKeys ?? [];
  const nextSeen = { ...(prevState?.seen ?? {}) };
  nextSeen[epoch] = { baseDurationMs, baseToolUses };
  const keys = Object.keys(nextSeen);
  if (keys.length > MAX_ACP_METRIC_EPOCHS) {
    for (const oldKey of keys.slice(0, keys.length - MAX_ACP_METRIC_EPOCHS)) {
      delete nextSeen[oldKey];
    }
  }
  const computedTools = computeEpochToolUses(
    baseToolUses,
    priorToolKeys,
    incomingToolUses,
    incomingToolKeys,
    existing?.toolUses ?? null,
  );
  return {
    durationMs: incomingDuration === undefined ? existing?.durationMs ?? null : addClamped(baseDurationMs, incomingDuration),
    toolUses: computedTools.toolUses,
    acpMetrics: {
      current: epoch,
      seen: nextSeen,
      ...(priorToolKeys.length ? { priorToolKeys } : {}),
      ...(computedTools.toolKeys.length ? { toolKeys: computedTools.toolKeys } : {}),
    },
  };
}

function parseCapabilities(raw: string): SubagentCapabilities {
  let value: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      value = parsed as Record<string, unknown>;
    }
  } catch {
  }
  const parentContext =
    value.parentContext === 'none'
    || value.parentContext === 'snapshot'
    || value.parentContext === 'live'
      ? value.parentContext
      : 'unknown';
  return {
    ...(reportedSubagentActivity(value.reportedActivity) ? { reportedActivity: reportedSubagentActivity(value.reportedActivity) } : {}),
    viewActivity: value.viewActivity === true,
    viewReturnedResult: value.viewReturnedResult === true,
    viewFullTranscript: value.viewFullTranscript === true,
    resume: value.resume === true,
    steer: value.steer === true,
    stop: value.stop === true,
    parentContext,
  };
}

function finiteTime(value: string | undefined, fallback: number): number {
  if (!value) return fallback;
  const parsed = Date.parse(value);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : fallback;
}

function mergeUnique(
  values: readonly string[],
  incoming: readonly (string | undefined)[],
  max: number,
): string[] {
  const out = new Set(values);
  for (const raw of incoming) {
    const value = boundedText(raw, TEXT_LIMITS.id);
    if (value) out.add(value);
  }
  return out.size <= max ? [...out] : [...out].slice(-max);
}

const TERMINAL_SUBAGENT_STATUSES: readonly SubagentRunStatus[] = [
  'completed',
  'failed',
  'stopped',
];

function terminal(status: SubagentRunStatus): boolean {
  return TERMINAL_SUBAGENT_STATUSES.includes(status);
}

function isActiveDurableRow(row: Pick<SubagentRunRow, 'status' | 'capabilities'>): boolean {
  return !terminal(row.status) && parseCapabilities(row.capabilities).stop;
}

function activeDurableRun(): SQL {
  return and(
    notInArray(subagentRuns.status, [...TERMINAL_SUBAGENT_STATUSES]),
    sql`(json_valid(${subagentRuns.capabilities}) = 1
      AND json_extract(${subagentRuns.capabilities}, '$.stop') IS 1)`,
  )!;
}

function clearBoundary(clearedAt: number | null): SQL[] {
  if (clearedAt === null) return [];
  return [or(gt(subagentRuns.startedAt, clearedAt), activeDurableRun())!];
}

function rewindBoundary(): SQL[] {
  return [or(isNull(subagentRuns.rewindAt), activeDurableRun())!];
}

function initialCapabilities(update: AgentTaskUpdate): Readonly<SubagentCapabilities> {
  return update.provider === 'pi' && update.taskType === 'pi_subagent'
    ? PI_DURABLE_SUBAGENT_CAPABILITIES
    : SUBAGENT_PR1_CAPABILITIES;
}

function isPiDurableAuthority(update: AgentTaskUpdate): boolean {
  return update.provider === 'pi' && update.taskType === 'pi_subagent';
}

function capabilitiesForUpdate(
  update: AgentTaskUpdate,
  data: unknown,
  children: string[],
  existing?: SubagentRunRow,
): SubagentCapabilities {
  if (update.provider === 'pi' && update.taskType === 'pi_subagent_diagnostic') {
    return { ...SUBAGENT_PR1_CAPABILITIES };
  }
  const current = existing && !isPiDurableAuthority(update)
    ? parseCapabilities(existing.capabilities)
    : { ...initialCapabilities(update) };
  if (!data || typeof data !== 'object' || Array.isArray(data)) return current;
  if (update.provider === 'acp' && update.reportedActivity) current.reportedActivity = update.reportedActivity;
  const entries = (data as Record<string, unknown>).subagentTranscript;
  if ((update.provider === 'codex' || update.provider === 'acp') && Array.isArray(entries) && entries.some(entry => children.includes(entry?.childId))) {
    current.viewFullTranscript = true;
  }
  const context = (data as Record<string, unknown>).subagentParentContext;
  return context === 'none' || context === 'snapshot' || context === 'live'
    ? { ...current, parentContext: context }
    : current;
}

function mergeStatus(
  previous: SubagentRunStatus | undefined,
  next: SubagentRunStatus,
  provider: SubagentProvider,
  resume = false,
  authoritative = false,
): SubagentRunStatus {
  if (!previous || resume || authoritative) return next;
  if (previous === 'failed' || previous === 'stopped') return previous;
  if (previous === 'completed' && next === 'running' && provider !== 'codex') return previous;
  return next;
}

function activityKind(
  status: SubagentRunStatus,
  created: boolean,
  resumed = false,
): SubagentActivityEntry['kind'] {
  if (resumed) return 'resumed';
  if (created && status === 'running') return 'started';
  if (status === 'completed') return 'completed';
  if (status === 'failed') return 'failed';
  if (status === 'stopped') return 'stopped';
  return 'progress';
}

function appendActivity(
  current: SubagentActivityEntry[],
  update: AgentTaskUpdate,
  status: SubagentRunStatus,
  occurredAt: number,
  created: boolean,
  resumed = false,
): SubagentActivityEntry[] {
  const toolDetail = update.provider === 'codex' ? update.lastToolSummary : undefined;
  const summary = boundedText(update.summary ?? toolDetail ?? update.description, TEXT_LIMITS.activitySummary);
  const lastToolName = boundedText(update.lastToolName, TEXT_LIMITS.lastToolName);
  const kind = activityKind(status, created, resumed);
  const previous = current.at(-1);
  if (
    previous
    && update.provider === 'pi'
    && previous.kind === kind
    && previous.status === status
  ) {
    const replacement: SubagentActivityEntry = {
      ...previous,
      ...(summary ? { summary } : {}),
      ...(lastToolName ? { lastToolName } : {}),
      occurredAt,
    };
    return [...current.slice(0, -1), replacement];
  }
  if (
    previous &&
    previous.kind === kind &&
    previous.status === status &&
    previous.summary === summary &&
    previous.lastToolName === lastToolName
  ) {
    return current;
  }
  const next: SubagentActivityEntry = {
    sequence: (previous?.sequence ?? 0) + 1,
    kind,
    status,
    ...(summary ? { summary } : {}),
    ...(lastToolName ? { lastToolName } : {}),
    occurredAt,
  };
  return [...current, next].slice(-MAX_ACTIVITY_ENTRIES);
}

function rowToRun(row: SubagentRunRow, localArtifacts = true): SubagentRun {
  const usage = {
    ...(row.totalTokens !== null ? { totalTokens: row.totalTokens } : {}),
    ...(row.toolUses !== null ? { toolUses: row.toolUses } : {}),
    ...(row.durationMs !== null ? { durationMs: row.durationMs } : {}),
    ...(row.provider === 'pi' && row.costUsd !== null ? { costUsd: row.costUsd } : {}),
  };
  return {
    id: row.id,
    parentSessionId: row.sessionId,
    provider: row.provider,
    logicalAgentId: row.logicalAgentId,
    ...(row.parentToolUseId ? { parentToolUseId: row.parentToolUseId } : {}),
    identityAliases: parseStringArray(row.aliases),
    providerRunIds: parseStringArray(row.providerRunIds),
    status: row.status,
    ...(row.title ? { title: row.title } : {}),
    ...(row.description ? { description: row.description } : {}),
    ...(row.summary ? { summary: row.summary } : {}),
    ...(row.model ? { model: row.model } : {}),
    ...(row.reasoningEffort ? { reasoningEffort: row.reasoningEffort } : {}),
    ...(Object.keys(usage).length > 0 ? { usage } : {}),
    capabilities: localArtifacts
      ? parseCapabilities(row.capabilities)
      : {
          ...parseCapabilities(row.capabilities),
          viewFullTranscript: (row.provider === 'codex' || row.provider === 'acp') && parseCapabilities(row.capabilities).viewFullTranscript,
          resume: false,
          steer: false,
          stop: false,
        },
    startedAt: row.startedAt,
    updatedAt: row.updatedAt,
    ...(row.endedAt !== null ? { endedAt: row.endedAt } : {}),
  };
}

async function matchingRow(
  sessionId: string,
  provider: SubagentProvider,
  incomingAliases: string[],
  clearedAt: number | null,
  parentToolUseId: string | undefined,
): Promise<SubagentRunRow | undefined> {
  if (incomingAliases.length === 0) return undefined;
  const db = getDbClient().drizzle;
  const visibility = [
    eq(subagentRuns.sessionId, sessionId),
    eq(subagentRuns.provider, provider),
    ...rewindBoundary(),
    provider === 'acp' || provider === 'codex'
      ? or(isNull(subagentRuns.deletedAt), parentToolUseId
          ? eq(subagentRuns.parentToolUseId, parentToolUseId) : isNull(subagentRuns.parentToolUseId))
      : isNull(subagentRuns.deletedAt),
    ...clearBoundary(clearedAt),
  ];
  const [indexed] = await db
    .select({ run: subagentRuns })
    .from(subagentRunAliases)
    .innerJoin(subagentRuns, eq(subagentRunAliases.runId, subagentRuns.id))
    .where(
      and(
        eq(subagentRunAliases.sessionId, sessionId),
        eq(subagentRunAliases.provider, provider),
        inArray(subagentRunAliases.alias, incomingAliases),
        ...visibility,
      ),
    )
    .orderBy(desc(subagentRuns.startedAt), desc(subagentRuns.id))
    .limit(1);
  if (indexed) return indexed.run;

  const [direct] = await db
    .select()
    .from(subagentRuns)
    .where(
      and(
        ...visibility,
        or(
          inArray(subagentRuns.logicalAgentId, incomingAliases),
          inArray(subagentRuns.parentToolUseId, incomingAliases),
        ),
      ),
    )
    .orderBy(desc(subagentRuns.startedAt), desc(subagentRuns.id))
    .limit(1);
  return direct;
}

async function persistAliasProjection(
  row: SubagentRunRow | { id: string; sessionId: string; provider: SubagentProvider },
  aliases: string[],
  now: number,
): Promise<void> {
  if (aliases.length === 0) return;
  await getDbClient()
    .drizzle.insert(subagentRunAliases)
    .values(
      aliases.map((alias) => ({
        sessionId: row.sessionId,
        provider: row.provider,
        alias,
        runId: row.id,
        createdAt: now,
      })),
    )
    .onConflictDoNothing();
}

export async function persistSubagentTaskUpdate(
  sessionId: string,
  data: unknown,
  source?: SubagentProvider,
  observedAt = Date.now(),
): Promise<PersistSubagentTaskUpdateResult | null> {
  const update = normalizeAgentTaskUpdate(data, source);
  const markedObservation =
    data && typeof data === 'object' && !Array.isArray(data)
      ? normalizeSubagentObservation((data as Record<string, unknown>).subagentObservation)
      : null;
  const codexSummaryEnrichment =
    !markedObservation &&
    source === 'codex' &&
    update?.provider === 'codex' &&
    update.status === 'completed' &&
    Boolean(update.summary);
  const observation =
    markedObservation ??
    (codexSummaryEnrichment && update
      ? {
          kind: 'progress' as const,
          logicalSubagentId: update.taskId,
          ...(update.parentToolUseId ? { parentToolUseId: update.parentToolUseId } : {}),
        }
      : null);
  if (
    !update ||
    !observation ||
    update.taskType === 'local_bash' ||
    update.taskType === 'local_workflow' ||
    (observation.kind === 'terminal' && !terminal(update.status)) ||
    (observation.kind === 'progress' && terminal(update.status) && !codexSummaryEnrichment)
  ) {
    return null;
  }

  const db = getDbClient().drizzle;
  const [session] = await db
    .select({ id: sessions.id, status: sessions.status, clearedAt: sessions.clearedAt })
    .from(sessions)
    .where(eq(sessions.id, sessionId))
    .limit(1);
  if (!session || session.status === 'deleted') return null;

  const incomingIdentityAliases = mergeUnique(
    [],
    [
      observation.logicalSubagentId,
      observation.parentToolUseId,
      ...(observation.identityAliases ?? []),
    ],
    MAX_ALIAS_COUNT,
  );
  const incomingProviderRunIds = observation.kind === 'spawn'
    ? mergeUnique([], observation.providerRunIds ?? [], MAX_PROVIDER_RUN_IDS)
    : [];
  const lookupAliases = mergeUnique(
    incomingIdentityAliases,
    incomingProviderRunIds,
    MAX_INDEXED_ALIAS_COUNT,
  );
  const existing = await matchingRow(sessionId, update.provider, lookupAliases, session.clearedAt, observation.parentToolUseId);
  if (existing?.deletedAt != null) return null;
  if (
    session.clearedAt !== null
    && update.createdAt
    && finiteTime(update.createdAt, Number.MAX_SAFE_INTEGER) <= session.clearedAt
    && !(existing && isActiveDurableRow(existing))
  ) return null;
  if (!existing && observation.kind !== 'spawn') return null;
  if (
    !existing
    && update.provider === 'pi'
    && (update.taskType === 'pi_subagent' || update.taskType === 'pi_subagent_diagnostic')
    && update.createdAt
    && observation.parentToolUseId
  ) {
    const startedAt = finiteTime(update.createdAt, observedAt);
    const visibleParents = await visibleParentToolUseIds(
      sessionId,
      [{
        parentToolUseId: observation.parentToolUseId,
        startedAt,
        updatedAt: finiteTime(update.updatedAt, startedAt),
      }],
      session.clearedAt,
    );
    if (!visibleParents.has(observation.parentToolUseId)) return null;
  }
  const now = Number.isSafeInteger(observedAt) && observedAt >= 0 ? observedAt : Date.now();
  const updatedAt = finiteTime(update.updatedAt, now);
  if (codexSummaryEnrichment) {
    const summary = boundedText(update.summary, TEXT_LIMITS.summary);
    if (!existing || !summary) return null;
    const activity = appendActivity(
      parseActivity(existing.activity),
      { ...update, status: existing.status },
      existing.status,
      updatedAt,
      false,
    );
    await db
      .update(subagentRuns)
      .set({
        summary,
        activity: JSON.stringify(activity),
        updatedAt: Math.max(existing.updatedAt, updatedAt),
      })
      .where(and(eq(subagentRuns.id, existing.id), isNull(subagentRuns.deletedAt)));
    return { runId: existing.id, created: false, firstForSession: false };
  }
  const existingProviderRunIds = existing ? parseStringArray(existing.providerRunIds) : [];
  const isPiDurable = update.provider === 'pi' && update.taskType === 'pi_subagent';
  const resumed = Boolean(update.provider === 'acp' && observation.kind === 'spawn' && update.status === 'running' && existing && terminal(existing.status)) || Boolean(
    isPiDurable
    && existing
    && terminal(existing.status)
    && observation.kind === 'spawn'
    && incomingProviderRunIds.some((id) => !existingProviderRunIds.includes(id)),
  );
  const startedAt = existing?.startedAt ?? finiteTime(update.createdAt, updatedAt);
  const status = mergeStatus(
    existing?.status,
    update.status,
    update.provider,
    resumed,
    isPiDurableAuthority(update),
  );
  const aliases = mergeUnique(
    existing ? parseStringArray(existing.aliases) : [],
    incomingIdentityAliases,
    MAX_ALIAS_COUNT,
  );
  const trackerChildren = source === 'codex' && existing?.parentToolUseId === observation.parentToolUseId &&
    existing && update.provider === 'codex' ? (data as Record<string, unknown>).subagentTranscriptChildren : undefined;
  const providerRunIds = mergeUnique(
    existingProviderRunIds,
    Array.isArray(trackerChildren)
      ? [...incomingProviderRunIds, ...trackerChildren.filter((id): id is string => typeof id === 'string')]
      : incomingProviderRunIds,
    MAX_PROVIDER_RUN_IDS,
  );
  let activity = appendActivity(
    existing ? parseActivity(existing.activity) : [],
    update,
    status,
    updatedAt,
    !existing,
    resumed,
  );
  if (resumed && terminal(status)) {
    activity = appendActivity(activity, update, status, updatedAt, false);
  }
  const parentToolUseId =
    boundedText(observation.parentToolUseId, TEXT_LIMITS.id) ??
    existing?.parentToolUseId ??
    null;
  const metricValues = resolveAcpMetricValues(data, update, existing, resumed);
  const values = {
    parentToolUseId,
    aliases: JSON.stringify(aliases),
    providerRunIds: JSON.stringify(providerRunIds),
    status,
    title: boundedText(update.title, TEXT_LIMITS.title) ?? existing?.title ?? null,
    description:
      boundedText(update.description, TEXT_LIMITS.description) ?? existing?.description ?? null,
    summary:
      boundedText(update.summary, TEXT_LIMITS.summary) ?? (resumed ? null : existing?.summary ?? null),
    model:
      update.model === null
        ? null
        : (boundedText(update.model, TEXT_LIMITS.model) ?? existing?.model ?? null),
    reasoningEffort: update.provider === 'acp' && update.reasoningEffort === ''
      ? null
      : (boundedText(update.reasoningEffort, TEXT_LIMITS.reasoningEffort) ?? existing?.reasoningEffort ?? null),
    totalTokens:
      boundedNumber(update.usage?.totalTokens) ?? (resumed ? null : existing?.totalTokens ?? null),
    toolUses: metricValues.toolUses,
    durationMs: metricValues.durationMs,
    costUsd: isPiDurable
      ? boundedCost(update.usage?.costUsd) ?? (resumed ? null : existing?.costUsd ?? null)
      : existing?.costUsd ?? null,
    capabilities: JSON.stringify(
      metricValues.acpMetrics
        ? { ...capabilitiesForUpdate(update, data, providerRunIds, existing), _acpMetrics: metricValues.acpMetrics }
        : capabilitiesForUpdate(update, data, providerRunIds, existing),
    ),
    activity: JSON.stringify(activity),
    ...(isPiDurable
      ? returnedResultValues(data, terminal(status), existing, resumed)
      : returnedResultValues(undefined, false, existing)),
    startedAt,
    updatedAt: Math.max(existing?.updatedAt ?? 0, updatedAt),
    endedAt: terminal(status) ? (resumed ? updatedAt : existing?.endedAt ?? updatedAt) : null,
  };

  if (existing) {
    await persistAliasProjection(
      existing,
      mergeUnique(aliases, providerRunIds, MAX_INDEXED_ALIAS_COUNT),
      now,
    );
    await db.update(subagentRuns).set({
      ...values,
      startedAt: undefined,
      parentToolUseId: parentToolUseId === existing.parentToolUseId ? undefined : parentToolUseId,
    }).where(and(eq(subagentRuns.id, existing.id), isNull(subagentRuns.deletedAt)));
    if (update.provider === 'acp' || update.provider === 'codex') await persistSubagentTranscript(existing.id, (data as Record<string, unknown>).subagentTranscript, providerRunIds);
    return { runId: existing.id, created: false, firstForSession: false };
  }

  const [visibleBefore] = await db
    .select({ id: subagentRuns.id })
    .from(subagentRuns)
    .where(
      and(
        eq(subagentRuns.sessionId, sessionId),
        ...rewindBoundary(),
        isNull(subagentRuns.deletedAt),
        ...clearBoundary(session.clearedAt),
      ),
    )
    .limit(1);
  const id = createId();
  await db.insert(subagentRuns).values({
    id,
    sessionId,
    provider: update.provider,
    logicalAgentId: observation.logicalSubagentId,
    ...values,
  });
  await persistAliasProjection(
    { id, sessionId, provider: update.provider },
    mergeUnique(aliases, providerRunIds, MAX_INDEXED_ALIAS_COUNT),
    now,
  );
  if (update.provider === 'acp' || update.provider === 'codex') await persistSubagentTranscript(id, (data as Record<string, unknown>).subagentTranscript, providerRunIds);
  return { runId: id, created: true, firstForSession: !visibleBefore };
}

async function readableSession(sessionId: string): Promise<{
  clearedAt: number | null;
  remoteHostId: string | null;
} | null> {
  const [session] = await getDbClient()
    .drizzle.select({ clearedAt: sessions.clearedAt, remoteHostId: sessions.remoteHostId })
    .from(sessions)
    .where(and(eq(sessions.id, sessionId), ne(sessions.status, 'deleted')))
    .limit(1);
  return session ?? null;
}

export async function listVisibleSubagentObservationIdentities(
  sessionId: string,
): Promise<VisibleSubagentObservationIdentity[]> {
  const session = await readableSession(sessionId);
  if (!session) return [];
  const rows = await getDbClient()
    .drizzle.select({
      provider: subagentRuns.provider,
      logicalAgentId: subagentRuns.logicalAgentId,
      parentToolUseId: subagentRuns.parentToolUseId,
      aliases: subagentRuns.aliases,
      providerRunIds: subagentRuns.providerRunIds,
    })
    .from(subagentRuns)
    .where(
      and(
        eq(subagentRuns.sessionId, sessionId),
        ...rewindBoundary(),
        isNull(subagentRuns.deletedAt),
        ...clearBoundary(session.clearedAt),
      ),
    );
  return rows.map((row) => ({
    provider: row.provider,
    identities: mergeUnique(
      parseStringArray(row.aliases),
      [
        row.logicalAgentId,
        row.parentToolUseId ?? undefined,
        ...parseStringArray(row.providerRunIds),
      ],
      MAX_INDEXED_ALIAS_COUNT,
    ),
  }));
}

interface ParentToolUseHint {
  parentToolUseId: string;
  startedAt: number;
  updatedAt: number;
}

async function everyParentIsNearby(
  sessionId: string,
  hints: ParentToolUseHint[],
  clearedAt: number | null,
): Promise<boolean> {
  const hint = (key: keyof ParentToolUseHint) => sql`json_extract(hint.value, ${`$.${key}`})`;
  const nearby = (time: SQL, rowLimit: number) => sql`(
    select 1 from (
      select role, tool_use_id, rewind_at from messages
      where session_id = ${sessionId} and created_at <= ${time} + ${PARENT_CLOCK_SLACK_MS}
        ${clearedAt === null ? sql`` : sql`and created_at > ${clearedAt}`}
      order by created_at desc limit ${rowLimit}
    ) where role = 'tool_use' and tool_use_id = ${hint('parentToolUseId')} and rewind_at is null limit 1
  )`;
  const notNearby = await getDbClient()
    .drizzle.select({ found: sql<number>`1` })
    .from(sql`json_each(${JSON.stringify(hints)}) as hint`)
    .where(sql`coalesce(
      ${nearby(hint('startedAt'), ROWS_BEFORE_START)},
      ${nearby(hint('updatedAt'), ROWS_BEFORE_UPDATE)}
    ) is null`)
    .limit(1);
  return notNearby.length === 0;
}

async function visibleParentToolUseIds(
  sessionId: string,
  hints: ParentToolUseHint[],
  clearedAt: number | null,
): Promise<ReadonlySet<string>> {
  const candidates = [...new Set(hints.map(({ parentToolUseId }) => parentToolUseId))];
  if (candidates.length === 0 || await everyParentIsNearby(sessionId, hints, clearedAt)) {
    return new Set(candidates);
  }
  const rows = await getDbClient()
    .drizzle.selectDistinct({ toolUseId: messages.toolUseId })
    .from(messages)
    .where(
      and(
        eq(messages.sessionId, sessionId),
        eq(messages.role, 'tool_use'),
        inArray(messages.toolUseId, candidates),
        isNull(messages.rewindAt),
        ...(clearedAt === null ? [] : [gt(messages.createdAt, clearedAt)]),
      ),
    );
  return new Set(rows.flatMap(({ toolUseId }) => (toolUseId ? [toolUseId] : [])));
}

async function rowsWithVisibleParent(
  sessionId: string,
  rows: SubagentRunRow[],
  clearedAt: number | null,
): Promise<SubagentRunRow[]> {
  const hints = rows.flatMap((row) => row.parentToolUseId && !isActiveDurableRow(row)
    ? [{ parentToolUseId: row.parentToolUseId, startedAt: row.startedAt, updatedAt: row.updatedAt }]
    : []);
  const visibleParents = await visibleParentToolUseIds(sessionId, hints, clearedAt);
  return rows.filter((row) =>
    !row.parentToolUseId || isActiveDurableRow(row) || visibleParents.has(row.parentToolUseId));
}

interface SubagentListCursor {
  startedAt: number;
  id: string;
}

function encodeCursor(row: Pick<SubagentRunRow, 'startedAt' | 'id'>): string {
  return Buffer.from(JSON.stringify({ startedAt: row.startedAt, id: row.id }), 'utf8').toString(
    'base64url',
  );
}

function decodeCursor(raw: string | undefined): SubagentListCursor | null {
  if (!raw) return null;
  if (raw.length > 512) throw new Error('invalid Subagent list cursor');
  try {
    const value: unknown = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
    if (!value || typeof value !== 'object') throw new Error('invalid');
    const cursor = value as Partial<SubagentListCursor>;
    if (
      typeof cursor.startedAt !== 'number' ||
      !Number.isSafeInteger(cursor.startedAt) ||
      cursor.startedAt < 0 ||
      typeof cursor.id !== 'string' ||
      cursor.id.length === 0 ||
      cursor.id.length > TEXT_LIMITS.id
    ) {
      throw new Error('invalid');
    }
    return { startedAt: cursor.startedAt, id: cursor.id };
  } catch {
    throw new Error('invalid Subagent list cursor');
  }
}

export async function listSubagentRuns(
  sessionId: string,
  options: { cursor?: string; limit?: number; providers?: SubagentProvider[] } = {},
): Promise<{ runs: SubagentRun[]; nextCursor?: string } | null> {
  const session = await readableSession(sessionId);
  if (!session) return null;
  const db = getDbClient().drizzle;
  const cursor = decodeCursor(options.cursor);
  const requestedLimit =
    typeof options.limit === 'number' && Number.isFinite(options.limit)
      ? Math.floor(options.limit)
      : DEFAULT_LIST_PAGE_SIZE;
  const pageSize = Math.min(MAX_LIST_PAGE_SIZE, Math.max(1, requestedLimit));
  const baseConditions = [
    eq(subagentRuns.sessionId, sessionId),
    ...rewindBoundary(),
    isNull(subagentRuns.deletedAt),
    ...(options.providers ? [inArray(subagentRuns.provider, options.providers)] : []),
  ];
  baseConditions.push(...clearBoundary(session.clearedAt));
  const visibleRows: SubagentRunRow[] = [];
  let scanCursor = cursor;
  let exhausted = false;
  while (visibleRows.length <= pageSize && !exhausted) {
    const conditions = [...baseConditions];
    if (scanCursor) {
      conditions.push(
        or(
          lt(subagentRuns.startedAt, scanCursor.startedAt),
          and(
            eq(subagentRuns.startedAt, scanCursor.startedAt),
            lt(subagentRuns.id, scanCursor.id),
          ),
        )!,
      );
    }
    const batch = await db
      .select()
      .from(subagentRuns)
      .where(and(...conditions))
      .orderBy(desc(subagentRuns.startedAt), desc(subagentRuns.id))
      .limit(pageSize + 1);
    if (batch.length === 0) break;
    visibleRows.push(...await rowsWithVisibleParent(sessionId, batch, session.clearedAt));
    const lastScanned = batch[batch.length - 1];
    scanCursor = { startedAt: lastScanned.startedAt, id: lastScanned.id };
    exhausted = batch.length < pageSize + 1;
  }
  const page = visibleRows.slice(0, pageSize);
  const runs = page.map((row) => rowToRun(row, session.remoteHostId === null));
  return {
    runs,
    ...(visibleRows.length > pageSize && page.length > 0
      ? { nextCursor: encodeCursor(page[page.length - 1]) }
      : {}),
  };
}

function parseMessageText(raw: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === 'string' && parsed.trim() ? parsed : undefined;
  } catch {
    return raw.trim() ? raw : undefined;
  }
}

function truncateUtf8(value: string, maxBytes: number): { value: string; truncated: boolean } {
  if (Buffer.byteLength(value, 'utf8') <= maxBytes) return { value, truncated: false };
  let low = 0;
  let high = value.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (Buffer.byteLength(value.slice(0, middle), 'utf8') <= maxBytes) low = middle;
    else high = middle - 1;
  }
  return { value: sliceWithoutDanglingSurrogate(value, low), truncated: true };
}

async function resolveDetailRow(
  sessionId: string,
  provider: SubagentProvider,
  identifier: string,
  clearedAt: number | null,
): Promise<SubagentRunRow | undefined> {
  const db = getDbClient().drizzle;
  const visibility = [
    eq(subagentRuns.sessionId, sessionId),
    eq(subagentRuns.provider, provider),
    ...rewindBoundary(),
    isNull(subagentRuns.deletedAt),
    ...clearBoundary(clearedAt),
  ];
  const [direct] = await db
    .select()
    .from(subagentRuns)
    .where(and(eq(subagentRuns.id, identifier), ...visibility))
    .limit(1);
  if (direct) return direct;

  const [aliased] = await db
    .select({ run: subagentRuns })
    .from(subagentRunAliases)
    .innerJoin(subagentRuns, eq(subagentRunAliases.runId, subagentRuns.id))
    .where(
      and(
        eq(subagentRunAliases.sessionId, sessionId),
        eq(subagentRunAliases.provider, provider),
        eq(subagentRunAliases.alias, identifier),
        ...visibility,
      ),
    )
    .orderBy(desc(subagentRuns.updatedAt), desc(subagentRuns.id))
    .limit(1);
  return aliased?.run;
}

export async function getSubagentRunDetail(
  sessionId: string,
  provider: SubagentProvider,
  runIdOrAlias: string,
): Promise<SubagentRunDetail | null | undefined> {
  const session = await readableSession(sessionId);
  if (!session) return undefined;
  const normalizedIdentifier = boundedText(runIdOrAlias, TEXT_LIMITS.id);
  if (!normalizedIdentifier) return null;
  const row = await resolveDetailRow(sessionId, provider, normalizedIdentifier, session.clearedAt);
  if (!row || (await rowsWithVisibleParent(sessionId, [row], session.clearedAt)).length === 0) return null;

  const run = rowToRun(row, session.remoteHostId === null);
  let returnedResult: string | undefined;
  let returnedResultTruncated = false;
  if (
    row.provider === 'pi' &&
    run.capabilities.viewReturnedResult &&
    terminal(row.status) &&
    (row.returnedResult !== null || row.returnedResultEmpty === 1)
  ) {
    if (row.returnedResult) {
      const bounded = truncateUtf8(row.returnedResult, MAX_RETURNED_RESULT_BYTES);
      returnedResult = bounded.value;
      returnedResultTruncated = row.returnedResultTruncated === 1 || bounded.truncated;
    }
  } else if (
    run.capabilities.viewReturnedResult &&
    (
      (row.provider === 'codex' && row.status === 'completed')
      || (row.provider === 'acp' && terminal(row.status))
    ) &&
    row.summary
  ) {
    const bounded = truncateUtf8(row.summary, MAX_RETURNED_RESULT_BYTES);
    returnedResult = bounded.value;
    returnedResultTruncated = bounded.truncated;
  } else if (
    run.capabilities.viewReturnedResult &&
    (row.provider === 'pi' || row.provider === 'claude-code') &&
    row.parentToolUseId &&
    terminal(row.status)
  ) {
    const [result] = await getDbClient()
      .drizzle.select({ content: messages.content })
      .from(messages)
      .where(
        and(
          eq(messages.sessionId, sessionId),
          eq(messages.role, 'tool_result'),
          eq(messages.toolUseId, row.parentToolUseId),
          isNull(messages.rewindAt),
          ...(session.clearedAt !== null ? [gt(messages.createdAt, session.clearedAt)] : []),
        ),
      )
      .orderBy(desc(messages.createdAt))
      .limit(1);
    const text = result ? parseMessageText(result.content) : undefined;
    const receiptToolName = row.provider === 'pi' ? 'subagent' : 'Agent';
    const returnedText = subagentSpawnResultIndicatesRunning(receiptToolName, text)
      ? row.summary ?? undefined
      : text;
    if (returnedText) {
      const bounded = truncateUtf8(returnedText, MAX_RETURNED_RESULT_BYTES);
      returnedResult = bounded.value;
      returnedResultTruncated = bounded.truncated;
    }
  }

  return {
    ...run,
    activity: run.capabilities.viewActivity ? parseActivity(row.activity) : [],
    ...(returnedResult ? { returnedResult } : {}),
    ...(returnedResultTruncated ? { returnedResultTruncated: true } : {}),
  };
}

export async function getCodexSubagentParentThread(run: SubagentRunDetail): Promise<string | undefined> {
  if (!run.parentToolUseId) return;
  const [parent] = await getDbClient().drizzle.select({
    sdkId: sessions.sdkSessionId, kind: sessions.agentKind, meta: messages.agentMeta,
  }).from(messages).innerJoin(sessions, eq(messages.sessionId, sessions.id))
    .where(and(eq(sessions.id, run.parentSessionId), isNull(sessions.remoteHostId), eq(messages.toolUseId, run.parentToolUseId),
      eq(messages.role, 'tool_use'), isNull(messages.rewindAt)))
    .orderBy(desc(messages.createdAt)).limit(1);
  if (!parent) return;
  let metadata;
  try { metadata = JSON.parse(parent.meta ?? '{}'); } catch { }
  const id = metadata?.sdkSessionId ?? metadata?.threadId ?? (parent.kind === 'codex' ? parent.sdkId : undefined);
  return typeof id === 'string' ? id : undefined;
}

export async function readClaudeSubagentTranscript(run: SubagentRunDetail, cursor?: string, limit = 50) {
  const session = await readableSession(run.parentSessionId);
  if (!session || !run.parentToolUseId) return { supported: false, entries: [] };
  const after = Number(cursor ?? 0);
  if (!Number.isSafeInteger(after) || after < 0) throw new Error('Invalid transcript cursor');
  const index = sql<number>`messages.rowid`;
  const rows = await getDbClient().drizzle.select({
    index, id: messages.id, role: messages.role, content: messages.content, toolId: messages.toolUseId, time: messages.createdAt,
  }).from(messages).where(and(
    eq(messages.sessionId, run.parentSessionId), isNull(messages.rewindAt),
    ...(session.clearedAt !== null ? [gt(messages.createdAt, session.clearedAt)] : []),
    or(isNull(messages.agentKind), eq(messages.agentKind, 'cc')),
    inArray(messages.role, ['assistant', 'user', 'tool_use', 'tool_result']),
    sql`(CASE WHEN json_valid(${messages.agentMeta}) THEN json_extract(${messages.agentMeta}, '$.parentUuid') END) = ${run.parentToolUseId}`,
    gt(index, after),
  )).orderBy(index).limit(limit + 1);
  const page = rows.slice(0, limit);
  const tailCursor = String(page.at(-1)?.index ?? after);
  const entries: SubagentTranscriptEntry[] = page.flatMap((row): SubagentTranscriptEntry[] => {
    const content = parseStoredContent(row.role, row.content);
    const base = { id: row.id, sequence: row.index, occurredAt: row.time };
    if (row.role === 'tool_use') {
      const tool = parseMessageToolUse({ role: row.role, content, toolUseId: row.toolId });
      if (!tool) return [];
      return [{ ...base, role: 'tool', toolName: tool.toolName, content: tool.toolName,
        toolCallId: row.toolId ?? undefined, toolPhase: 'start', toolInputJson: truncateUtf8(JSON.stringify(tool.input ?? {}), 16384).value }];
    }
    const fields = content && typeof content === 'object' ? content as Record<string, unknown> : undefined;
    const text = typeof content === 'string' ? content : Array.isArray(content)
      ? content.filter(block => block?.type === 'text').map(block => block.text).join('\n')
      : fields?.text ?? fields?.content ?? '';
    if (typeof text !== 'string') return [];
    if (row.role === 'tool_result') return [{ ...base, role: 'tool', toolCallId: row.toolId ?? undefined, toolPhase: 'end',
      content: truncateUtf8(text, 16384).value, isError: fields?.isError === true || isSubagentResultError(text) }];
    return [{ ...base, role: row.role === 'user' ? 'parent' : 'subagent', content: text }];
  });
  return { supported: true, entries, tailCursor, ...(rows.length > limit ? { nextCursor: tailCursor } : {}) };
}
