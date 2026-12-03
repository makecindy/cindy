/**
 * Host Device Link registration for Maker observability, context control, and side-chat channels.
 *
 * Read-only channels remain available while a Desktop holds this profile (coexistence plan A);
 * write channels (`maker:compact-session`, `maker:input:compact`, `maker:set-context-window-budget`,
 * `maker:side-chat:v1`, and linked side-chat archive) refuse writes while held.
 */
import { and, count, eq } from 'drizzle-orm';
import {
  DL_HISTORY_QUERY_CHANNEL,
  isScopedPeer,
  remoteAgentErrorCode,
} from '@cindy/device-link';
import type { AgentKind, Catalog } from '@cindy/model-providers';
import type { ContextUsageData } from '@cindy/maker-core';
import type { BackgroundTaskOutputTailResult } from '../../desktop/src/shared/backgroundTaskOutput.js';
import type { Session } from '../../desktop/src/renderer/lib/ccAgent.types.js';
import { dbToMakerAgentKind } from '../../desktop/src/shared/agentKindConversion.js';
import { isIpcError } from '../../desktop/src/shared/ipc-errors.js';
import { isPluginEngineKind } from '../../desktop/src/shared/pluginEngines.js';
import {
  normalizeSessionContextWindowBoundsRoute,
  type SessionContextWindowBounds,
} from '../../desktop/src/shared/sessionContextWindowBounds.js';
import {
  MAX_CONTEXT_WINDOW_BUDGET,
  MIN_CONTEXT_WINDOW_BUDGET,
} from '../../desktop/src/shared/sessionContextWindowBudget.js';
import { readSessionBackgroundTaskOutputTail } from '../../desktop/src/main/background-task-output/reader.js';
import { getDeviceLinkInvokeContext } from '../../desktop/src/main/device-link/invoke-context.js';
import { getDbClient } from '../../desktop/src/main/localDb/client/current.js';
import { createDefaultHistoryQueryHandler } from '../../desktop/src/main/localDb/ipc/historyQueryCore.js';
import { sessionToCamel } from '../../desktop/src/main/localDb/mapper.js';
import { messages, orcaTeams, sessions } from '../../desktop/src/main/localDb/schema.js';
import { readSessionSource } from '../../desktop/src/main/localDb/sessionDispatchSnapshot.js';
import { withSessionRouteLock } from '../../desktop/src/main/localDb/sessionRouteLock.js';
import { cleanupSessionRuntimeForTerminalStatus } from '../../desktop/src/main/localDb/sessionRuntimeCleanup.js';
import { createLogger } from '../../desktop/src/main/logger.js';
import { getActiveCatalog } from '../../desktop/src/main/maker-host/active-catalog.js';
import { getClaudeSessionBackgroundActivity } from '../../desktop/src/main/maker-host/claude-session-background-activity.js';
import { getMemorySettingsStore, readMemorySettings } from '../../desktop/src/main/maker-host/memory-settings-store.js';
import {
  isSessionContextWindowBudgetCustomized,
  readSessionContextWindowBudget,
} from '../../desktop/src/main/maker-host/session-context-budget-store.js';
import { getSessionProvider } from '../../desktop/src/main/maker-host/session-provider-store.js';
import { MAKER_INVOKE } from '../../desktop/src/main/maker-ipc/channels.js';
import { withSendToSessionLock } from '../../desktop/src/main/maker-ipc/sendToSessionLock.js';
import {
  snapshotSessionBackgroundTasks,
  type SessionBackgroundTasksSource,
} from '../../desktop/src/main/maker-ipc/sessionBackgroundTasksSnapshot.js';
import { createSharedTaskContextUsageGuard } from '../../desktop/src/main/maker-ipc/sharedTaskContextUsage.js';
import { listSideChats } from '../../desktop/src/main/maker-orchestration/side-chat-list.js';
import { requireString, throwIpcError } from '../../desktop/src/main/utils/ipcValidate.js';

const log = createLogger('host-device-link-maker-observability');
const SIDE_CHAT_UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export interface LiveSessionObservability extends SessionBackgroundTasksSource {
  agentKind?: string;
  remoteHostId?: string | null;
  getContextUsage?(): Promise<ContextUsageData>;
}

export type SessionContextWindowBoundsResolver = (input: {
  catalog: Pick<Catalog, 'providers'>;
  agent: AgentKind;
  providerId: string | null | undefined;
  modelId: string;
  budget?: number | null;
  budgetCustomized?: boolean;
}) => SessionContextWindowBounds | null;

export interface HostMakerObservabilityPorts {
  /** Live session lookup for background task snapshots, output tail, and context usage. */
  getLiveSession?(sessionId: string): LiveSessionObservability | undefined;
  /** Active sessions list (used to exclude SSH remote sessions from local output tail reads). */
  listActiveSessions?(): ReadonlyArray<{ id: string; remoteHostId?: string | null }>;
  /** Lazy restore for cold Claude Code context-usage queries when the profile is not held. */
  restoreClaudeSessionForContextUsage?(sessionId: string, assertCurrent: () => Promise<void>): Promise<LiveSessionObservability | undefined>;
  /** Agent native + Maker memory status reader (`maker:memory:get`). */
  getAgentMemoryStatus?(agentKind: 'claude-code' | 'codex' | 'pi'): Promise<unknown>;
  /** Persisted memory settings reader (`maker:memory:get-settings`). Defaults to shared store. */
  readMemorySettings?(): unknown;
  /** Session context window bounds resolver (`maker:get-context-window-bounds`). */
  resolveSessionContextWindowBounds?: SessionContextWindowBoundsResolver;
  /** History discovery/search handler (`local-db:history:query`). Defaults to DB readers. */
  queryHistory?(value: unknown): Promise<unknown>;
  /** Manual session compaction (`maker:compact-session`). */
  compactSession?(
    sessionId: string,
    instructions?: string,
    beforeMutation?: () => Promise<void>,
    beforeDelivery?: () => Promise<void>,
  ): Promise<unknown>;
  /** Claude Code `/compact` through the input queue (`maker:input:compact`). */
  compactInput?(
    sessionId: string,
    createOpts: unknown,
    opts?: unknown,
    beforeMutation?: () => Promise<void>,
  ): Promise<unknown>;
  /** Review-task settings lock check (`maker:set-context-window-budget`). Defaults to DB source check. */
  assertReviewSettingsUnlocked?(sessionId: string): Promise<void>;
  /** Session context window budget write (`maker:set-context-window-budget`). */
  setContextWindowBudget?(sessionId: string, budget: number | null, assertWriteAllowed?: () => void): Promise<void>;
  /** Side-chat creation (`maker:side-chat:v1`). */
  createSideChat?(
    sourceSessionId: string,
    childId: string | undefined,
    options: { assertCurrent: () => Promise<void>; beforeNativeWrite: () => Promise<void> },
  ): Promise<Session>;
  /** Linked side-chat archive runtime & Orca cleanup (`local-db:sessions:patch-meta`). */
  finishSideChatArchive?(sessionId: string, assertCurrent: () => Promise<void>): Promise<void>;
}

export interface HostMakerObservabilityContext {
  register(channel: string, handler: (args: unknown[]) => unknown): void;
  assertCurrent(): void;
  refuseWhileHeld(): void;
  assertSameAccountHistoryAccess(): void;
  captureControllerAccess(controllerDeviceId: string, write: boolean): () => void;
  publish?(event: Record<string, unknown>): void;
  updateSessionBudget(sessionId: string, budget: number | null, assertAccess?: () => void): Promise<void>;
}

function assertOwnedSameAccountCaller(channel: string) {
  const context = getDeviceLinkInvokeContext();
  if (!context || context.channel !== channel || !context.controllerDeviceId || context.sharedTask || isScopedPeer(context.controllerDeviceId)) {
    throwIpcError('PERMISSION_DENIED', 'This action requires the task owner');
  }
  return context;
}

function assertSameAccountWriteCaller(
  ctx: Pick<HostMakerObservabilityContext, 'assertCurrent' | 'refuseWhileHeld' | 'captureControllerAccess'>,
) {
  const caller = getDeviceLinkInvokeContext();
  if (!caller || caller.sharedTask || isScopedPeer(caller.controllerDeviceId)) {
    throwIpcError('PERMISSION_DENIED', 'Same-account controller required');
  }
  const assertAccess = ctx.captureControllerAccess(caller.controllerDeviceId, true);
  assertAccess();
  return assertAccess;
}

async function selectSessionWithCount(
  drizzle: ReturnType<typeof getDbClient>['drizzle'],
  sessionId: string,
) {
  const [row] = await drizzle.select().from(sessions).where(eq(sessions.id, sessionId)).limit(1);
  if (!row) return null;
  const [counts] = await drizzle.select({ total: count() }).from(messages).where(eq(messages.sessionId, sessionId));
  return { ...row, messageCount: counts?.total ?? 0 };
}

/**
 * Registers the Maker observability, context control, and side-chat Device Link channels on the Node Host.
 */
export function registerHostMakerObservabilityChannels(
  ctx: HostMakerObservabilityContext,
  ports: HostMakerObservabilityPorts = {},
): void {
  const queryHistory = ports.queryHistory ?? createDefaultHistoryQueryHandler();

  // ── Read-only observability (allowed while profile is held) ──────────────

  ctx.register(MAKER_INVOKE.SESSION_BACKGROUND_ACTIVITY, ([sessionId]) => {
    ctx.assertCurrent();
    if (typeof sessionId !== 'string') throwIpcError('INVALID_PARAMS', 'sessionId required');
    return { active: getClaudeSessionBackgroundActivity(sessionId) };
  });

  ctx.register(MAKER_INVOKE.LIST_SESSION_BACKGROUND_TASKS, ([sessionId]) => {
    ctx.assertCurrent();
    if (typeof sessionId !== 'string') throwIpcError('INVALID_PARAMS', 'sessionId required');
    return snapshotSessionBackgroundTasks(ports.getLiveSession?.(sessionId));
  });

  ctx.register(MAKER_INVOKE.READ_BACKGROUND_TASK_OUTPUT_TAIL, async ([sessionId, taskId]) => {
    ctx.assertCurrent();
    if (typeof sessionId !== 'string' || !sessionId) {
      return { ok: false, reason: 'forbidden' } as const;
    }
    let result: BackgroundTaskOutputTailResult;
    try {
      let live: LiveSessionObservability | undefined;
      if (ports.listActiveSessions) {
        const active = ports.listActiveSessions().find((x) => x.id === sessionId);
        live = active && !active.remoteHostId ? ports.getLiveSession?.(sessionId) : undefined;
      } else {
        const candidate = ports.getLiveSession?.(sessionId);
        live = candidate && !candidate.remoteHostId ? candidate : undefined;
      }
      result = await readSessionBackgroundTaskOutputTail(live, taskId);
    } catch {
      result = { ok: false, reason: 'read_failed' };
    }
    ctx.assertCurrent();
    return result;
  });

  ctx.register(DL_HISTORY_QUERY_CHANNEL, async ([value]) => {
    ctx.assertCurrent();
    const context = getDeviceLinkInvokeContext();
    if (!context || context.sharedTask || context.channel !== DL_HISTORY_QUERY_CHANNEL || isScopedPeer(context.controllerDeviceId)) {
      throwIpcError('PERMISSION_DENIED', 'An authorized device link is required');
    }
    ctx.assertSameAccountHistoryAccess();
    const result = await queryHistory(value);
    ctx.assertCurrent();
    return result;
  });

  ctx.register(MAKER_INVOKE.MEMORY_GET, async ([agentKind]) => {
    ctx.assertCurrent();
    if (agentKind !== 'claude-code' && agentKind !== 'codex' && agentKind !== 'pi') {
      throwIpcError(
        'INVALID_PARAMS',
        `agentKind required (claude-code | codex | pi), got ${String(agentKind)}`,
      );
    }
    if (!ports.getAgentMemoryStatus) {
      throwIpcError('PRECONDITION_FAILED', 'Agent runtime is unavailable');
    }
    const status = await ports.getAgentMemoryStatus(agentKind);
    ctx.assertCurrent();
    return status;
  });

  ctx.register(MAKER_INVOKE.MEMORY_GET_SETTINGS, () => {
    ctx.assertCurrent();
    if (ports.readMemorySettings) return ports.readMemorySettings();
    getMemorySettingsStore().invalidateIfChanged();
    return readMemorySettings();
  });

  ctx.register(MAKER_INVOKE.GET_CONTEXT_USAGE, async ([sessionId, createOpts]) => {
    ctx.assertCurrent();
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      throwIpcError('INVALID_PARAMS', 'sessionId required');
    }
    const caller = getDeviceLinkInvokeContext();
    const sharedTask = caller?.sharedTask;
    const sharedTaskAccess = createSharedTaskContextUsageGuard(sharedTask, sessionId);
    const assertControllerAccess = caller && !sharedTask && !isScopedPeer(caller.controllerDeviceId)
      ? ctx.captureControllerAccess(caller.controllerDeviceId, false)
      : undefined;
    assertControllerAccess?.();
    sharedTaskAccess.assertCurrent();
    let sess = ports.getLiveSession?.(sessionId);
    if (!sess) {
      const wantsLazyStart = Boolean(createOpts) || Boolean(sharedTask);
      if (!wantsLazyStart) {
        throwIpcError('NOT_FOUND', `Session ${sessionId} is not running`);
      }
      const [row] = await getDbClient().drizzle
        .select({ agentKind: sessions.agentKind, remoteHostId: sessions.remoteHostId })
        .from(sessions)
        .where(eq(sessions.id, sessionId))
        .limit(1);
      ctx.assertCurrent();
      assertControllerAccess?.();
      sharedTaskAccess.assertCurrent();
      if (!row) {
        throwIpcError('NOT_FOUND', `Session ${sessionId} is not running`);
      }
      if (row.agentKind !== 'cc') {
        const displayKind = row.agentKind === 'acp' ? 'acp' : dbToMakerAgentKind(row.agentKind);
        throwIpcError('UNSUPPORTED_CAPABILITY', `Agent ${displayKind} does not support context usage`);
      }
      if (row.remoteHostId || !ports.restoreClaudeSessionForContextUsage) {
        throwIpcError('NOT_FOUND', `Session ${sessionId} is not running`);
      }
      // Spawning a cold Claude CLI runtime writes profile state; refuse while a Desktop holds it.
      ctx.refuseWhileHeld();
      const check = async () => {
        ctx.assertCurrent();
        ctx.refuseWhileHeld();
        assertControllerAccess?.();
        sharedTaskAccess.assertCurrent();
      };
      try {
        sess = await ports.restoreClaudeSessionForContextUsage(sessionId, check);
        await check();
      } catch (err) {
        if (isIpcError(err)) throw err;
        throwIpcError('INTERNAL', err instanceof Error ? err.message : 'context usage lazy create failed');
      }
      if (!sess) {
        throwIpcError('NOT_FOUND', `Session ${sessionId} is not running`);
      }
    }
    if (sess.agentKind !== 'claude-code' && sess.agentKind !== 'pi' && sess.agentKind !== 'acp') {
      throwIpcError('UNSUPPORTED_CAPABILITY', `Agent ${sess.agentKind} does not support context usage`);
    }
    if (typeof sess.getContextUsage !== 'function') {
      throwIpcError('UNSUPPORTED_CAPABILITY', `Agent ${sess.agentKind} does not support context usage`);
    }
    try {
      const usage = await sess.getContextUsage();
      ctx.assertCurrent();
      assertControllerAccess?.();
      sharedTaskAccess.assertCurrent();
      return usage;
    } catch (err) {
      if (isIpcError(err)) throw err;
      if (err instanceof Error && err.name === 'NotSupportedError') {
        throwIpcError('UNSUPPORTED_CAPABILITY', err.message);
      }
      throwIpcError('INTERNAL', err instanceof Error ? err.message : 'context usage query failed');
    }
  });

  ctx.register(MAKER_INVOKE.GET_CONTEXT_WINDOW_BOUNDS, async ([sessionId, route]) => {
    ctx.assertCurrent();
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      throwIpcError('INVALID_PARAMS', 'sessionId required');
    }
    const requestedRoute = normalizeSessionContextWindowBoundsRoute(route);
    const [row] = await getDbClient().drizzle
      .select({
        agentKind: sessions.agentKind,
        model: sessions.model,
        providerId: sessions.providerId,
      })
      .from(sessions)
      .where(eq(sessions.id, sessionId))
      .limit(1);
    ctx.assertCurrent();
    if (!requestedRoute && isPluginEngineKind(row?.agentKind)) return null;
    const agent = requestedRoute
      ? requestedRoute.agent!
      : dbToMakerAgentKind(row?.agentKind);
    const providerId = requestedRoute
      ? (requestedRoute.providerId ?? null)
      : (getSessionProvider(sessionId) ?? row?.providerId ?? null);
    const modelId = requestedRoute?.model ?? row?.model ?? null;
    if (!modelId || !ports.resolveSessionContextWindowBounds) return null;
    return ports.resolveSessionContextWindowBounds({
      catalog: getActiveCatalog(),
      agent,
      providerId,
      modelId,
      budget: readSessionContextWindowBudget(sessionId),
      budgetCustomized: isSessionContextWindowBudgetCustomized(sessionId),
    });
  });

  ctx.register(MAKER_INVOKE.SIDE_CHAT_LIST, async ([sourceSessionId]) => {
    ctx.assertCurrent();
    assertOwnedSameAccountCaller(MAKER_INVOKE.SIDE_CHAT_LIST);
    const sid = requireString(sourceSessionId, 'sourceSessionId');
    const rows = await listSideChats(sid);
    ctx.assertCurrent();
    return rows;
  });

  // ── Context compaction & budget (write — refused while profile is held) ──

  ctx.register(MAKER_INVOKE.COMPACT_SESSION, async ([sessionId, instructions]) => {
    ctx.assertCurrent();
    ctx.refuseWhileHeld();
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      throwIpcError('INVALID_PARAMS', 'sessionId required');
    }
    if (instructions !== undefined && typeof instructions !== 'string') {
      throwIpcError('INVALID_PARAMS', 'instructions must be a string when provided');
    }
    const assertAccess = assertSameAccountWriteCaller(ctx);
    if (!ports.compactSession) {
      throwIpcError('PRECONDITION_FAILED', 'Compaction is unavailable');
    }
    const check = async () => { assertAccess(); };
    const result = await ports.compactSession(sessionId, instructions, check, check);
    assertAccess();
    return result;
  });

  ctx.register(MAKER_INVOKE.INPUT_COMPACT, async ([sessionId, createOpts, opts]) => {
    ctx.assertCurrent();
    ctx.refuseWhileHeld();
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      throwIpcError('INVALID_PARAMS', 'sessionId required');
    }
    if (!createOpts || typeof createOpts !== 'object') {
      throwIpcError('INVALID_PARAMS', 'createOpts required');
    }
    if ((createOpts as { agentKind?: unknown }).agentKind !== 'claude-code') {
      throwIpcError('INVALID_PARAMS', 'compact only supports claude-code sessions');
    }
    const assertAccess = assertSameAccountWriteCaller(ctx);
    if (!ports.compactInput) {
      throwIpcError('PRECONDITION_FAILED', 'Input compaction is unavailable');
    }
    // Re-verify controller authorization when a queued /compact later reaches dispatch.
    const result = await ports.compactInput(sessionId, createOpts, opts, async () => {
      assertAccess();
    });
    assertAccess();
    return result;
  });

  const assertReviewUnlocked = ports.assertReviewSettingsUnlocked ?? (async (sessionId: string) => {
    if ((await readSessionSource(sessionId)) === 'review') {
      throwIpcError('UNSUPPORTED_CAPABILITY', 'Review task settings are fixed to the source task');
    }
  });

  ctx.register(MAKER_INVOKE.SET_CONTEXT_WINDOW_BUDGET, async ([sessionId, budget]) => {
    ctx.assertCurrent();
    ctx.refuseWhileHeld();
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      throwIpcError('INVALID_PARAMS', 'sessionId required');
    }
    if (
      budget !== null &&
      (typeof budget !== 'number' ||
        !Number.isFinite(budget) ||
        !Number.isInteger(budget) ||
        budget < MIN_CONTEXT_WINDOW_BUDGET ||
        budget > MAX_CONTEXT_WINDOW_BUDGET)
    ) {
      throwIpcError(
        'INVALID_PARAMS',
        `context window budget must be null or an integer within [${MIN_CONTEXT_WINDOW_BUDGET}, ${MAX_CONTEXT_WINDOW_BUDGET}]`,
      );
    }
    const assertAccess = assertSameAccountWriteCaller(ctx);
    await withSendToSessionLock(sessionId, async () => {
      assertAccess();
      await assertReviewUnlocked(sessionId);
      assertAccess();
      if (ports.setContextWindowBudget) {
        await ports.setContextWindowBudget(sessionId, budget, assertAccess);
      } else {
        await ctx.updateSessionBudget(sessionId, budget, assertAccess);
      }
      assertAccess();
    });
  });

  // ── Side-chat creation (write — refused while profile is held) ───────────

  ctx.register(MAKER_INVOKE.SIDE_CHAT, async ([input]) => {
    ctx.assertCurrent();
    const caller = assertOwnedSameAccountCaller(MAKER_INVOKE.SIDE_CHAT);
    const assertAccess = ctx.captureControllerAccess(caller.controllerDeviceId, true);
    assertAccess();
    const request = typeof input === 'object' && input !== null ? input as Record<string, unknown> : null;
    const sid = requireString(request ? request.parentSessionId : input, 'sourceSessionId');
    const childId = request ? requireString(request.childId, 'childId') : undefined;
    if (childId !== undefined && !SIDE_CHAT_UUID_V4_RE.test(childId)) {
      throwIpcError('INVALID_PARAMS', 'Invalid side chat ID');
    }
    if (!ports.createSideChat) {
      throwIpcError('UNSUPPORTED_CAPABILITY', 'Side chat creation is unavailable');
    }
    try {
      const check = async () => { assertAccess(); };
      const session = await ports.createSideChat(sid, childId, {
        assertCurrent: check,
        beforeNativeWrite: check,
      });
      assertAccess();
      ctx.publish?.({ type: 'session_created', sessionId: session.id, session });
      return session;
    } catch (error) {
      if (isIpcError(error)) throw error;
      const code = (error as { code?: string }).code;
      const message = error instanceof Error ? error.message : String(error);
      log.warn('side chat creation failed', { sourceSessionId: sid, code, error: message });
      if (code === 'SOURCE_NOT_FOUND') throwIpcError('NOT_FOUND', 'Source task is unavailable');
      if (code === 'REMOTE_NOT_SUPPORTED') throwIpcError('UNSUPPORTED_CAPABILITY', 'Native history is on another execution host');
      if (code === 'NO_PRIOR_ASSISTANT' || code === 'SOURCE_NEVER_RAN') {
        throwIpcError('NO_PRIOR_ASSISTANT', 'Wait for the first completed reply');
      }
      const remoteCode = remoteAgentErrorCode(message);
      throwIpcError('PRECONDITION_FAILED', remoteCode
        ? `[${remoteCode}] Could not create a side chat from this history`
        : 'Could not create a side chat from this history');
    }
  });
}

/**
 * Linked side-chat archive (`local-db:sessions:patch-meta` with `archiveSideChatParentId`),
 * matching Desktop's `archiveLinkedSideChatInDb` fencing, durable close-pending rollover,
 * runtime/Orca cleanup, and profile-hold write refusal.
 */
export async function archiveLinkedSideChatOnHost(
  sessionId: string,
  parentId: string,
  ctx: Pick<HostMakerObservabilityContext, 'assertCurrent' | 'refuseWhileHeld' | 'captureControllerAccess' | 'publish'>,
  finishSideChatArchive?: HostMakerObservabilityPorts['finishSideChatArchive'],
): Promise<ReturnType<typeof sessionToCamel>> {
  ctx.assertCurrent();
  const assertAccess = assertSameAccountWriteCaller(ctx);
  if (!finishSideChatArchive) {
    throwIpcError('UNSUPPORTED_CAPABILITY', 'Linked follow-up archive is unavailable');
  }
  const client = getDbClient();
  const assertArchiveCurrent = () => {
    if (getDbClient() !== client) throwIpcError('PRECONDITION_FAILED', 'Session owner changed');
    assertAccess();
  };
  assertArchiveCurrent();
  const readActiveTeam = () => client.drizzle.select({
    status: sessions.status, updatedAt: sessions.updatedAt, teamId: orcaTeams.id,
  }).from(sessions)
    .leftJoin(orcaTeams, and(eq(orcaTeams.leadSessionId, sessions.id), eq(orcaTeams.status, 'active')))
    .where(eq(sessions.id, sessionId))
    .limit(1);
  const [requested] = await readActiveTeam();
  // Phase 1 (under the Lead route lock): validate, fence, and durably commit status='archived'
  // with sideChatClosePending=true. Release the route lock BEFORE running runtime/Orca cleanup so
  // a concurrent `orca.endTeam(sessionId)` waiting for this route lock cannot AB/BA deadlock.
  const alreadyArchived = await withSessionRouteLock(sessionId, async () => {
    assertArchiveCurrent();
    const row = await selectSessionWithCount(client.drizzle, sessionId);
    assertArchiveCurrent();
    if (!row || row.source !== 'side-chat' || !row.sideChatPromoted || row.parentSessionId !== parentId
      || (row.status !== 'active' && row.status !== 'archived')) {
      throwIpcError('PRECONDITION_FAILED', 'The linked follow-up no longer matches this tab');
    }
    const [current] = await readActiveTeam();
    assertArchiveCurrent();
    if (current && row.status === 'archived' && !row.sideChatClosePending && !current.teamId) {
      return sessionToCamel(row);
    }
    const sameTeam = current && (requested?.teamId === current.teamId
      || (row.sideChatClosePending && current.teamId === null));
    if (!requested || !sameTeam || (!row.sideChatClosePending
      && (requested.status !== row.status || requested.updatedAt !== row.updatedAt))) {
      throwIpcError('PRECONDITION_FAILED', 'The follow-up changed while closing. Review and try again.');
    }
    assertArchiveCurrent();
    await client.drizzle.update(sessions).set({ pinnedAt: null, summary: null }).where(eq(sessions.id, sessionId));
    assertArchiveCurrent();
    await client.tx('sessions.setTerminalStatus', {
      sessionId,
      status: 'archived',
      sideChatCloseParentId: parentId,
    });
    assertArchiveCurrent();
    cleanupSessionRuntimeForTerminalStatus(sessionId, 'archived');
    return null;
  });
  if (alreadyArchived) return alreadyArchived;

  // Phase 2 (unlocked): sideChatClosePending=true is already durable as the fence;
  // close the live runtime and end any active Orca team without holding the Lead route lock.
  await finishSideChatArchive(sessionId, async () => { assertArchiveCurrent(); });

  // Phase 3 (under the Lead route lock): clear the durable pending marker and broadcast.
  return withSessionRouteLock(sessionId, async () => {
    assertArchiveCurrent();
    const cleared = await client.drizzle.update(sessions)
      .set({ sideChatClosePending: false, orcaRole: null })
      .where(and(
        eq(sessions.id, sessionId),
        eq(sessions.status, 'archived'),
        eq(sessions.sideChatClosePending, true),
      ))
      .run();
    const finalRow = await selectSessionWithCount(client.drizzle, sessionId);
    assertArchiveCurrent();
    if (cleared.changes !== 1) {
      // Idempotent overlap: a concurrent linked side-chat archive already cleared the
      // pending marker and finalized the archived row (rather than restoring it to active).
      if (finalRow && finalRow.status === 'archived' && !finalRow.sideChatClosePending) {
        return sessionToCamel(finalRow);
      }
      throwIpcError('PRECONDITION_FAILED', 'The follow-up archive changed during cleanup');
    }
    if (!finalRow) throwIpcError('NOT_FOUND', 'Session 不存在');
    const result = sessionToCamel(finalRow);
    ctx.publish?.({
      type: 'session_changed',
      action: 'update',
      sessionId,
      patch: {
        status: 'archived',
        pinnedAt: null,
        summary: null,
        snoozedUntil: result.snoozedUntil,
        snoozedAt: result.snoozedAt,
        archivedAt: result.archivedAt,
      },
      status: finalRow.status,
    });
    return result;
  });
}
