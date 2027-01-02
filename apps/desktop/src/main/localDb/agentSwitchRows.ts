import { assertModelChoiceCurrent, landedModelChoiceFields, sessionChoiceCommitPredicate, type SessionModelChoiceCommit } from './sessionModelChoice.js';
import { createId } from '@paralleldrive/cuid2';
import { and, desc, eq, gt, isNull, sql } from 'drizzle-orm';
import { getCurrentDbClientSnapshot, getDbClient } from './client/current.js';
import { HISTORY_SESSION_WRITES_TABLE } from './historySessionWrites.js';
import { messages, sessions } from './schema.js';
import { messageRowid } from './retriedUserTurnSupersede.js';
import { messageToCamel, persistableSessionEffort, projectSessionRuntimeFields } from './mapper.js';
import { dbToMakerEngineKind, isPluginEngineKind, normalizeDbAgentKind, type DbEngineKind } from '../../shared/agentKindConversion.js';
import { isProviderShareAgentDeviceId } from '../../shared/providerShare.js';
import { throwIpcError } from '../utils/ipcValidate.js';

type OwnerBroadcastScope = ReturnType<typeof import('../device-link/broadcast-tap.js').captureDataOwnerBroadcastScope>;

export type AgentSwitchRowPatch = {
    agentKind: DbEngineKind;
    model: string;
    providerId: string | null | undefined;
    sdkSessionId?: string | null;
    effort?: string;
    fastMode?: boolean | 'ultrafast';
    contextWindow?: number | null;
    contextTokens?: number;
    agentDeviceId?: string | null;
    permissionMode?: string;
  };

export interface AgentSwitchRowPorts<OwnerScope> {
  captureOwnerScope(): OwnerScope;
  isOwnerScopeCurrent(scope: OwnerScope): boolean;
  broadcastSessionPatched(sessionId: string, patch: Record<string, unknown>, ownerScope: OwnerScope): void;
  notifyLiveRoute?(
    sessionId: string,
    route: { agentKind?: string; providerId?: string | null },
    isCurrent?: () => boolean,
  ): void;
}

export interface AgentSwitchFallbackPorts<OwnerScope> extends AgentSwitchRowPorts<OwnerScope> {
  rebroadcastAgentSwitchBoundary(sessionId: string, boundaryClientId: string, ownerScope: OwnerScope): Promise<void>;
  log: { warn(message: string, meta?: Record<string, unknown>): void };
}

export function agentDeviceRouteFields(deviceId: string | null | undefined) {
  if (deviceId === undefined) return {};
  const previous = sessions.agentDeviceId;
  const origin = sessions.orcaRemoteLead;
  return {
    agentDeviceId: deviceId,
    orcaRemoteLead: sql`CASE
      WHEN json_valid(${origin}) AND ${previous} IS NOT NULL AND ${previous} IS NOT ${deviceId}
        AND json_extract(${origin}, '$.releasedAt') IS NULL
        AND NOT EXISTS (SELECT 1 FROM json_each(${origin}, '$.previousProviderDevices') WHERE value = ${previous})
      THEN json_insert(json_insert(${origin}, '$.previousProviderDevices', json('[]')),
        '$.previousProviderDevices[#]', ${previous})
      ELSE ${origin} END`,
  };
}

export async function persistProviderGroupRouteRow(sessionId: string, route: { agentDeviceId: string | null; providerId: string | null }) {
  await getDbClient().drizzle.update(sessions)
    .set({ ...agentDeviceRouteFields(route.agentDeviceId), providerId: route.providerId, updatedAt: Date.now() })
    .where(eq(sessions.id, sessionId));
}

export interface AgentSwitchWriteAdmission {
  assertCurrent?: () => void;
  assertDeliveryCurrent?: () => void;
}

function buildAgentSwitchRowUpdate(
  sessionId: string,
  patch: AgentSwitchRowPatch,
  modelChoiceCommit?: SessionModelChoiceCommit,
) {
  const db = getDbClient().drizzle;
  const nextSdkSessionId = patch.sdkSessionId ?? null;
  const contextTokens = nextSdkSessionId === null ? 0 : patch.contextTokens;
  const setObj: Partial<typeof sessions.$inferInsert> = {
    agentKind: patch.agentKind,
    model: patch.model,
    sdkSessionId: nextSdkSessionId,
    ...(contextTokens !== undefined ? { contextTokens } : {}),
    updatedAt: Date.now(),
  };
  if (patch.providerId !== undefined) setObj.providerId = patch.providerId;
  const persistableEffort = isPluginEngineKind(patch.agentKind) && patch.effort === ''
    ? ('' as typeof sessions.$inferInsert['effort'])
    : persistableSessionEffort(patch.effort);
  if (persistableEffort !== undefined) {
    setObj.effort = persistableEffort;
  }
  if (patch.fastMode !== undefined) setObj.fastMode = patch.fastMode;
  if (patch.permissionMode !== undefined) {
    setObj.permissionMode = patch.permissionMode as NonNullable<typeof sessions.$inferInsert['permissionMode']>;
  }
  if (typeof patch.contextWindow === 'number' && patch.contextWindow > 0) {
    setObj.contextWindow = Math.floor(patch.contextWindow);
  }
  if (modelChoiceCommit) Object.assign(setObj, landedModelChoiceFields(modelChoiceCommit));
  const returningShape = {
    id: sessions.id, agentKind: sessions.agentKind, model: sessions.model,
    agentDeviceId: sessions.agentDeviceId,
    providerId: sessions.providerId, effort: sessions.effort, fastMode: sessions.fastMode,
    scheduledModelBaseline: sessions.scheduledModelBaseline,
  };
  const update = db.update(sessions).set({ ...setObj, ...agentDeviceRouteFields(patch.agentDeviceId) })
    .where(modelChoiceCommit ? sessionChoiceCommitPredicate(sessionId, modelChoiceCommit) : eq(sessions.id, sessionId));
  const readCommitted = () => db.select(returningShape).from(sessions).where(eq(sessions.id, sessionId)).limit(1);
  return { update, returningShape, readCommitted, nextSdkSessionId, contextTokens, persistableEffort };
}

type CommittedAgentSwitchRow = Awaited<ReturnType<ReturnType<typeof buildAgentSwitchRowUpdate>['readCommitted']>>[number];

function agentSwitchPatchedFields(
  patch: AgentSwitchRowPatch,
  nextSdkSessionId: string | null,
  contextTokens: number | undefined,
  persistableEffort: ReturnType<typeof persistableSessionEffort> | '',
  committed: CommittedAgentSwitchRow,
): Record<string, unknown> {
  return {
    agentKind: patch.agentKind,
    model: patch.model,
    sdkSessionId: nextSdkSessionId,
    ...(contextTokens !== undefined ? { contextTokens } : {}),
    ...(patch.providerId !== undefined ? { providerId: patch.providerId } : {}),
    ...(patch.agentDeviceId !== undefined ? { agentDeviceId: patch.agentDeviceId } : {}),
    ...(persistableEffort !== undefined ? { effort: persistableEffort } : {}),
    ...(patch.fastMode !== undefined ? { fastMode: patch.fastMode } : {}),
    ...(patch.permissionMode !== undefined ? { permissionMode: patch.permissionMode } : {}),
    ...(typeof patch.contextWindow === 'number' && patch.contextWindow > 0
      ? { contextWindow: Math.floor(patch.contextWindow) }
      : {}),
    ...projectSessionRuntimeFields({
      ...committed,
      agentKind: (isPluginEngineKind(committed.agentKind) ? committed.agentKind : normalizeDbAgentKind(committed.agentKind)) as Parameters<typeof projectSessionRuntimeFields>[0]['agentKind'],
    }),
  };
}

export async function applyAgentSwitchToSessionRowWithPorts<OwnerScope>(
  sessionId: string,
  patch: AgentSwitchRowPatch,
  { captureOwnerScope, isOwnerScopeCurrent, broadcastSessionPatched, notifyLiveRoute }: AgentSwitchRowPorts<OwnerScope>,
  modelChoiceCommit?: SessionModelChoiceCommit,
  admission?: AgentSwitchWriteAdmission,
): Promise<void> {
  const ownerScope = captureOwnerScope();
  const client = getDbClient();
  const { update, returningShape, readCommitted, nextSdkSessionId, contextTokens, persistableEffort } =
    buildAgentSwitchRowUpdate(sessionId, patch, modelChoiceCommit);
  const assertDelivery = () => (admission?.assertDeliveryCurrent ?? admission?.assertCurrent)?.();
  let committed: CommittedAgentSwitchRow | undefined;
  if (admission?.assertCurrent) {
    const { sql: updateSql, params } = update.toSQL();
    const result = await client.exec(updateSql, params, admission.assertCurrent);
    if (modelChoiceCommit) assertModelChoiceCurrent(result.changes === 1);
    if (result.changes === 0) return;
    assertDelivery();
    [committed] = await readCommitted();
  } else {
    [committed] = await update.returning(returningShape);
    if (modelChoiceCommit) assertModelChoiceCurrent(!!committed);
  }
  assertDelivery();
  if (!committed || !isOwnerScopeCurrent(ownerScope)) return;
  notifyLiveRoute?.(
    sessionId,
    { agentKind: committed.agentKind, providerId: committed.providerId ?? null },
    () => isOwnerScopeCurrent(ownerScope),
  );
  broadcastSessionPatched(
    sessionId,
    agentSwitchPatchedFields(patch, nextSdkSessionId, contextTokens, persistableEffort, committed),
    ownerScope,
  );
}

export const AGENT_SWITCH_WITH_BOUNDARY_NOTES = Object.freeze({
  atomic: 'The route row and its agent_switch boundary commit in one transaction, so a failure leaves neither and a crash after commit still finds the handoff on disk.',
  broadcast: 'Broadcasts run only after commit and never undo it; a lost broadcast is repaired by the next session read.',
});

export async function applyAgentSwitchWithBoundaryAtomicallyWithPorts<OwnerScope>(
  sessionId: string,
  patch: AgentSwitchRowPatch,
  content: unknown,
  { captureOwnerScope, isOwnerScopeCurrent, broadcastSessionPatched, notifyLiveRoute, rebroadcastAgentSwitchBoundary, log }: AgentSwitchFallbackPorts<OwnerScope>,
  admission?: AgentSwitchWriteAdmission,
): Promise<string> {
  const ownerScope = captureOwnerScope();
  let boundaryContent: string;
  try {
    boundaryContent = JSON.stringify(content);
  } catch {
    throwIpcError('INVALID_PARAMS', 'agent switch boundary content must be JSON serializable');
  }
  const { update, readCommitted, nextSdkSessionId, contextTokens, persistableEffort } = buildAgentSwitchRowUpdate(sessionId, patch);
  const row = update.toSQL();
  const boundaryClientId = `agent-switch:${createId()}`;
  const txArgs = {
    sessionId,
    row: { sql: row.sql, params: row.params },
    boundary: { id: createId(), clientId: boundaryClientId, content: boundaryContent, createdAt: Date.now() },
  };
  if (admission?.assertCurrent) {
    await getDbClient().tx('session.agentSwitchWithBoundary', txArgs, undefined, admission.assertCurrent);
  } else {
    await getDbClient().tx('session.agentSwitchWithBoundary', txArgs);
  }
  (admission?.assertDeliveryCurrent ?? admission?.assertCurrent)?.();
  const [committed] = await readCommitted();
  if (!committed || !isOwnerScopeCurrent(ownerScope)) return boundaryClientId;
  notifyLiveRoute?.(
    sessionId,
    { agentKind: committed.agentKind, providerId: committed.providerId ?? null },
    () => isOwnerScopeCurrent(ownerScope),
  );
  broadcastSessionPatched(sessionId, agentSwitchPatchedFields(patch, nextSdkSessionId, contextTokens, persistableEffort, committed), ownerScope);
  await rebroadcastAgentSwitchBoundary(sessionId, boundaryClientId, ownerScope).catch((err) => {
    log.warn('agent-switch boundary broadcast failed after atomic commit', {
      sessionId,
      boundaryClientId,
      err: err instanceof Error ? err.message : String(err),
    });
  });
  return boundaryClientId;
}

export async function applyAgentSwitchResumeFallbackAtomicallyWithPorts<OwnerScope>(
  sessionId: string,
  boundaryClientId: string,
  content: unknown,
  { captureOwnerScope, isOwnerScopeCurrent, broadcastSessionPatched, rebroadcastAgentSwitchBoundary, log }: AgentSwitchFallbackPorts<OwnerScope>,
  admission?: AgentSwitchWriteAdmission,
): Promise<void> {
  const ownerScope = captureOwnerScope();
  let boundaryContent: string;
  try {
    boundaryContent = JSON.stringify(content);
  } catch {
    throwIpcError('INVALID_PARAMS', 'agent switch boundary content must be JSON serializable');
  }
  const txArgs = {
    sessionId,
    boundaryClientId,
    boundaryContent,
    updatedAt: Date.now(),
  };
  if (admission?.assertCurrent) {
    await getDbClient().tx('session.agentSwitchFallback', txArgs, undefined, admission.assertCurrent);
  } else {
    await getDbClient().tx('session.agentSwitchFallback', txArgs);
  }
  (admission?.assertDeliveryCurrent ?? admission?.assertCurrent)?.();
  if (!isOwnerScopeCurrent(ownerScope)) return;
  broadcastSessionPatched(sessionId, { sdkSessionId: null, contextTokens: 0 }, ownerScope);
  await rebroadcastAgentSwitchBoundary(sessionId, boundaryClientId, ownerScope).catch((err) => {
    log.warn('agent-switch fallback boundary broadcast failed', {
      sessionId,
      boundaryClientId,
      err: err instanceof Error ? err.message : String(err),
    });
  });
}

export interface ParkedEngineSession {
  sdkSessionId: string;
  watermarkCreatedAt: number;
  watermarkRowid: number;
  parkedContextTokens?: number | null;
  parkedProviderId?: string | null;
  parkedNativeResumeSupported?: boolean;
}

function readUnconsumedParkedReplayWatermark(
  content: string,
  sdkSessionId: string,
  targetDbKind: DbEngineKind,
  targetProviderId?: string | null,
) {
  try {
    const boundary = JSON.parse(content) as {
      resumed?: unknown;
      consumed?: unknown;
      toAgentKind?: unknown;
      toProviderId?: unknown;
      parkedReplayWatermark?: { sdkSessionId?: unknown; createdAt?: unknown; rowid?: unknown; contextTokens?: unknown };
    } | null;
    const cursor = boundary?.parkedReplayWatermark;
    if (boundary?.resumed !== true || boundary.consumed !== false || cursor?.sdkSessionId !== sdkSessionId) return null;
    if (boundary.toAgentKind !== targetDbKind || (targetDbKind === 'acp' && boundary.toProviderId !== targetProviderId)) return null;
    if (typeof cursor.createdAt !== 'number' || !Number.isSafeInteger(cursor.createdAt) ||
      typeof cursor.rowid !== 'number' || !Number.isSafeInteger(cursor.rowid) || cursor.rowid <= 0) return null;
    return {
      createdAt: cursor.createdAt,
      rowid: cursor.rowid,
      contextTokens: typeof cursor.contextTokens === 'number' && Number.isFinite(cursor.contextTokens) && cursor.contextTokens >= 0
        ? cursor.contextTokens : undefined,
    };
  } catch {
    return null;
  }
}

function boundaryRolePredicate() {
  return sql`${messages.role} IN ('context_rebuild', 'agent_switch')`;
}

export async function findParkedEngineSession(
  sessionId: string,
  targetDbKind: DbEngineKind,
  fromAgentDeviceId?: string | null,
  targetProviderId?: string | null,
): Promise<ParkedEngineSession | null> {
  if (targetDbKind === 'acp' && (typeof targetProviderId !== 'string' || targetProviderId.length === 0)) {
    return null;
  }
  const db = getDbClient().drizzle;
  const [sessRow] = await db
    .select({ clearedAt: sessions.clearedAt })
    .from(sessions)
    .where(eq(sessions.id, sessionId))
    .limit(1);
  const clearedAt = sessRow?.clearedAt ?? null;
  const afterClear = clearedAt === null ? undefined : gt(messages.createdAt, clearedAt);
  const [contextRebuild] = await db
    .select({ rowid: messageRowid, createdAt: messages.createdAt })
    .from(messages)
    .where(and(eq(messages.sessionId, sessionId), boundaryRolePredicate(), eq(messages.role, 'context_rebuild'), afterClear))
    .orderBy(desc(messages.createdAt), desc(messageRowid))
    .limit(1);
  const rows = await db
    .select({
      rowid: messageRowid,
      content: messages.content,
      createdAt: messages.createdAt,
    })
    .from(messages)
    .where(
      and(
        eq(messages.sessionId, sessionId),
        boundaryRolePredicate(),
        eq(messages.role, 'agent_switch'),
        isNull(messages.rewindAt),
        afterClear,
      ),
    )
    .orderBy(desc(messages.createdAt), desc(messageRowid))
    .limit(50);
  let deviceMovedAfterBoundary = false;
  for (const [index, row] of rows.entries()) {
    let parsed: {
      fromAgentKind?: unknown;
      fromSdkSessionId?: unknown;
      fromAgentDeviceId?: unknown;
      toAgentDeviceId?: unknown;
      fromContextTokens?: unknown;
      fromProviderId?: unknown;
      fromNativeResumeSupported?: unknown;
    };
    try {
      parsed = JSON.parse(row.content) as typeof parsed;
    } catch {
      continue;
    }
    const matchesTarget = targetDbKind === 'acp'
      ? parsed.fromAgentKind === 'acp' && parsed.fromProviderId === targetProviderId
      : parsed.fromAgentKind === targetDbKind;
    if (!matchesTarget) {
      if (parsed.toAgentDeviceId !== undefined) deviceMovedAfterBoundary = true;
      continue;
    }
    if (fromAgentDeviceId !== undefined) {
      const boundaryDeviceId = parsed.fromAgentDeviceId === null
        ? null
        : typeof parsed.fromAgentDeviceId === 'string'
          ? parsed.fromAgentDeviceId
          : undefined;
      if (deviceMovedAfterBoundary
        && (boundaryDeviceId === undefined || isProviderShareAgentDeviceId(boundaryDeviceId))) {
        return null;
      }
      if (boundaryDeviceId !== undefined && boundaryDeviceId !== fromAgentDeviceId) return null;
    }
    if (parsed.fromNativeResumeSupported === false) {
      return null;
    }
    if (typeof parsed.fromSdkSessionId !== 'string' || parsed.fromSdkSessionId.length === 0) {
      return null;
    }
    const arrival = rows[index + 1];
    const pendingReplay = arrival && readUnconsumedParkedReplayWatermark(
      arrival.content, parsed.fromSdkSessionId, targetDbKind, targetProviderId,
    );
    const watermark = pendingReplay ?? row;
    if (arrival && pendingReplay && (
      (clearedAt !== null && pendingReplay.createdAt <= clearedAt) ||
      pendingReplay.createdAt > arrival.createdAt ||
      (pendingReplay.createdAt === arrival.createdAt && pendingReplay.rowid >= arrival.rowid)
    )) return null;
    if (
      contextRebuild &&
      (contextRebuild.createdAt > watermark.createdAt ||
        (contextRebuild.createdAt === watermark.createdAt && contextRebuild.rowid > watermark.rowid))
    ) return null;
    const departureContextTokens =
      typeof parsed.fromContextTokens === 'number' &&
      Number.isFinite(parsed.fromContextTokens) &&
      parsed.fromContextTokens >= 0
        ? parsed.fromContextTokens
        : undefined;
    const parkedContextTokens = pendingReplay?.contextTokens ?? departureContextTokens;
    const parkedProviderId =
      parsed.fromProviderId === null
        ? null
        : typeof parsed.fromProviderId === 'string'
          ? parsed.fromProviderId
          : undefined;
    const parkedNativeResumeSupported =
      typeof parsed.fromNativeResumeSupported === 'boolean'
        ? parsed.fromNativeResumeSupported
        : undefined;
    return {
      sdkSessionId: parsed.fromSdkSessionId,
      watermarkCreatedAt: watermark.createdAt,
      watermarkRowid: watermark.rowid,
      ...(parkedContextTokens !== undefined ? { parkedContextTokens } : {}),
      ...(parkedProviderId !== undefined ? { parkedProviderId } : {}),
      ...(parkedNativeResumeSupported !== undefined ? { parkedNativeResumeSupported } : {}),
    };
  }
  return null;
}

export async function rebroadcastAgentSwitchBoundaryWith(
  ports: {
    isOwnerBroadcastScopeCurrent: (scope: OwnerBroadcastScope | null | undefined) => boolean;
    broadcastMessageRow: (sessionId: string, message: ReturnType<typeof messageToCamel>, ownerScope?: OwnerBroadcastScope | null) => void;
  },
  sessionId: string,
  boundaryClientId: string,
  ownerScope: OwnerBroadcastScope | null,
): Promise<void> {
  const { isOwnerBroadcastScopeCurrent, broadcastMessageRow } = ports;
  const db = getDbClient().drizzle;
  const [row] = await db
    .select()
    .from(messages)
    .where(and(eq(messages.sessionId, sessionId), eq(messages.clientId, boundaryClientId)))
    .limit(1);
  if (row && isOwnerBroadcastScopeCurrent(ownerScope)) {
    broadcastMessageRow(sessionId, messageToCamel(row), ownerScope);
  }
}

export type PersistedAgentSwitchActor =
  | 'user'
  | 'agent'
  | 'fallback'
  | 'model-group'
  | 'provider-group'
  | 'config-sync'
  | 'scheduler'
  | 'unknown';

export interface PersistedAgentSwitchRouteChange {
  at: string;
  by: PersistedAgentSwitchActor;
  reason: string | null;
  from: {
    agentKind: 'claude-code' | 'codex' | 'pi' | 'acp';
    model: string | null;
    providerId: string | null;
    agentDeviceId: string | null;
  };
  to: {
    agentKind: 'claude-code' | 'codex' | 'pi' | 'acp';
    model: string | null;
    providerId: string | null;
    agentDeviceId: string | null;
  };
}

const VALID_SWITCH_ACTORS = new Set<PersistedAgentSwitchActor>([
  'user',
  'agent',
  'fallback',
  'model-group',
  'provider-group',
  'config-sync',
  'scheduler',
  'unknown',
]);
const SAFE_SWITCH_REASON = /^[A-Za-z0-9_.:-]{1,64}$/;

const AGENT_SWITCH_ATTRIBUTION_CACHE_LIMIT = 512;
let agentSwitchAttributionCaches = new WeakMap<
  object,
  Map<string, PersistedAgentSwitchRouteChange | null>
>();
let cacheInvalidationEpoch = 0;

function cloneAgentSwitchAttribution(
  value: PersistedAgentSwitchRouteChange | null,
): PersistedAgentSwitchRouteChange | null {
  return value
    ? { ...value, from: { ...value.from }, to: { ...value.to } }
    : null;
}

async function readAgentSwitchSessionRevision(
  sessionId: string,
  dbClient: ReturnType<typeof getDbClient>,
): Promise<string | null> {
  let snapshot: ReturnType<typeof getCurrentDbClientSnapshot> = null;
  try {
    snapshot = typeof getCurrentDbClientSnapshot === 'function' ? getCurrentDbClientSnapshot() : null;
  } catch {
    return null;
  }
  if (
    !snapshot ||
    (snapshot.client !== dbClient && snapshot.client.drizzle !== dbClient.drizzle) ||
    typeof snapshot.client.query !== 'function'
  ) {
    return null;
  }
  try {
    const [row] = await snapshot.client.query<{
      version: number;
      changes: number;
      sessionVersion: number;
    }>(
      `SELECT data_version AS version, total_changes() AS changes,
        COALESCE((SELECT version FROM temp.${HISTORY_SESSION_WRITES_TABLE} WHERE session_id = ?), 0) AS sessionVersion
      FROM pragma_data_version`,
      [sessionId],
    );
    if (!row) return null;
    return `${snapshot.clientEpoch}:${row.version}:s${row.sessionVersion}`;
  } catch {
    try {
      const [row] = await snapshot.client.query<{ version: number; changes: number }>(
        'SELECT data_version AS version, total_changes() AS changes FROM pragma_data_version',
      );
      if (!row) return null;
      return `${snapshot.clientEpoch}:${row.version}:c${row.changes}`;
    } catch {
      return null;
    }
  }
}

export function invalidateAgentSwitchAttributionCache(db?: object): void {
  cacheInvalidationEpoch += 1;
  if (db) {
    agentSwitchAttributionCaches.delete(db);
    return;
  }
  agentSwitchAttributionCaches = new WeakMap();
}

export function resetAgentSwitchAttributionCacheForTests(): void {
  invalidateAgentSwitchAttributionCache();
}

export async function readLatestAgentSwitchAttribution(
  sessionId: string,
  options?: { clearedAt?: number | null },
): Promise<PersistedAgentSwitchRouteChange | null> {
  const dbClient = getDbClient();
  const db = dbClient.drizzle;
  const hasExplicitClearedAt = options !== undefined && 'clearedAt' in options;
  const startEpoch = cacheInvalidationEpoch;
  const revision = await readAgentSwitchSessionRevision(sessionId, dbClient);
  let dbCache = revision ? agentSwitchAttributionCaches.get(db) : undefined;
  const cacheKey = revision
    ? `${revision}|${sessionId}|${hasExplicitClearedAt ? String(options?.clearedAt ?? null) : 'auto'}`
    : null;
  if (cacheKey && cacheInvalidationEpoch === startEpoch && dbCache?.has(cacheKey)) {
    const cached = dbCache.get(cacheKey) ?? null;
    dbCache.delete(cacheKey);
    dbCache.set(cacheKey, cached);
    return cloneAgentSwitchAttribution(cached);
  }
  const writeCache = (value: PersistedAgentSwitchRouteChange | null) => {
    if (!cacheKey || cacheInvalidationEpoch !== startEpoch) return;
    dbCache ??= agentSwitchAttributionCaches.get(db);
    if (!dbCache) {
      dbCache = new Map();
      agentSwitchAttributionCaches.set(db, dbCache);
    }
    if (dbCache.size >= AGENT_SWITCH_ATTRIBUTION_CACHE_LIMIT) {
      const oldest = dbCache.keys().next().value;
      if (oldest !== undefined) dbCache.delete(oldest);
    }
    dbCache.set(cacheKey, cloneAgentSwitchAttribution(value));
  };

  let clearedAt: number | null;
  if (hasExplicitClearedAt) {
    clearedAt = options?.clearedAt ?? null;
  } else {
    const [sessRow] = await db
      .select({ clearedAt: sessions.clearedAt })
      .from(sessions)
      .where(eq(sessions.id, sessionId))
      .limit(1);
    clearedAt = sessRow?.clearedAt ?? null;
  }
  const afterClear = clearedAt === null ? undefined : gt(messages.createdAt, clearedAt);
  const [row] = await db
    .select({
      content: messages.content,
      createdAt: messages.createdAt,
    })
    .from(messages)
    .where(
      and(
        eq(messages.sessionId, sessionId),
        boundaryRolePredicate(),
        eq(messages.role, 'agent_switch'),
        isNull(messages.rewindAt),
        afterClear,
      ),
    )
    .orderBy(desc(messages.createdAt), desc(messageRowid))
    .limit(1);
  if (!row) {
    writeCache(null);
    return null;
  }
  let parsed: Record<string, unknown>;
  try {
    const raw = JSON.parse(row.content) as unknown;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      writeCache(null);
      return null;
    }
    parsed = raw as Record<string, unknown>;
  } catch {
    writeCache(null);
    return null;
  }
  const parseDbKind = (value: unknown): DbEngineKind | null => {
    if (value === 'cc' || value === 'codex' || value === 'pi' || value === 'acp') return value;
    if (value === 'claude-code') return 'cc';
    return null;
  };
  const fromKind = parseDbKind(parsed.fromAgentKind);
  const toKind = parseDbKind(parsed.toAgentKind);
  if (!fromKind || !toKind) {
    writeCache(null);
    return null;
  }
  const optStr = (value: unknown): string | null =>
    typeof value === 'string' && value.trim() ? value.trim() : null;
  const fromDeviceId = optStr(parsed.fromAgentDeviceId);
  const toDeviceId =
    parsed.toAgentDeviceId === undefined ? fromDeviceId : optStr(parsed.toAgentDeviceId);
  const attr =
    parsed.attribution && typeof parsed.attribution === 'object' && !Array.isArray(parsed.attribution)
      ? (parsed.attribution as { at?: unknown; by?: unknown; reason?: unknown })
      : null;
  const rawBy = typeof attr?.by === 'string' ? (attr.by as PersistedAgentSwitchActor) : null;
  const by: PersistedAgentSwitchActor =
    rawBy && VALID_SWITCH_ACTORS.has(rawBy)
      ? rawBy
      : parsed.switchReason === 'quota-rebalance'
        ? 'provider-group'
        : 'unknown';
  const rawReason = optStr(attr?.reason) ?? optStr(parsed.switchReason);
  const reason = rawReason && SAFE_SWITCH_REASON.test(rawReason) ? rawReason : null;
  const at =
    typeof attr?.at === 'string' && Number.isFinite(Date.parse(attr.at))
      ? attr.at
      : new Date(row.createdAt).toISOString();
  const result: PersistedAgentSwitchRouteChange = {
    at,
    by,
    reason,
    from: {
      agentKind: dbToMakerEngineKind(fromKind),
      model: optStr(parsed.fromModel),
      providerId: optStr(parsed.fromProviderId),
      agentDeviceId: fromDeviceId,
    },
    to: {
      agentKind: dbToMakerEngineKind(toKind),
      model: optStr(parsed.toModel),
      providerId: optStr(parsed.toProviderId),
      agentDeviceId: toDeviceId,
    },
  };
  writeCache(result);
  return result;
}
