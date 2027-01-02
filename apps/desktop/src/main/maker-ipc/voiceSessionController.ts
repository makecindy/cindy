import path from 'node:path';
import {
  inlineUntrusted,
  type VoiceCallLiveQueueItem,
  type VoiceCallLiveSessionState,
  type VoiceCallPendingInteractionSummary,
} from '@cindy/maker-core';
import {
  askQuestionOptions,
  describePermissionAction,
  isAnsweredAsyncQuestionClientId,
  normalizeAskQuestions,
  parseMcpToolName,
  permissionInput,
  permissionToolName,
  type InteractionRequestLike,
} from '@cindy/maker-shared/interaction';
import { scrubToolLoopEvidence } from '../maker-host/tool-loop-reviewer.js';
import {
  buildPersistedActivityFactsMap,
  projectTaskInboxView,
  resolveRunningOrcaLeadIds,
  type ActiveOrcaWorkerRow,
  type TaskInboxRow,
  type TaskInboxViewItem,
} from '../localDb/taskInboxViewCore.js';
import type { AutoRunTiming } from '@cindy/maker-shared/live-task-priority';
import type { SessionActivitySnapshot } from '@cindy/maker-shared/session-activity';
import { UI_ACTION_TRIGGER_PREFIX } from '@cindy/maker-shared/synthetic-trigger';
import {
  canEditQueuedMessage,
  type AgentInputQueuedMessage,
} from '../../shared/agentInputQueue.js';
import { remoteVisibleSessionSql } from '../localDb/ipc/botRemoteVisibility.js';
import { nonTerminalBoundaryMessageSql } from '../localDb/sessionTerminal.js';
import type { ControlSteerOutcome } from './agent-input-coordinator.desktop.js';
import type { PersistedSessionActivityFacts } from './sessionActivityProjection.js';
import type { SessionQueueInspectionEntry } from './sessionQueueInspection.js';
import { revokeTrustedDesktopQueuedOrigin } from './queuedInputOrigin.js';
import {
  createSessionQueueControlService,
  type QueuedSteerOutcome,
} from './sessionQueueControl.js';
import type {
  VoiceOpenTaskResult,
  VoiceSessionController,
  VoiceSessionQueueAction,
  VoiceTaskDispatchInput,
  VoiceTaskDispatchResult,
  VoiceTaskListItem,
  VoiceTaskListResult,
  VoiceTaskListView,
} from '../voice-conversation/taskBridge.js';
import { matchesVoiceTaskQuery } from '../voice-conversation/taskQuery.js';
export { matchesVoiceTaskQuery };

export const VOICE_VISIBLE_SESSIONS_SQL = `SELECT
  s.id,
  s.title,
  s.status,
  s.source,
  s.workspace_kind AS workspaceKind,
  s.working_dir AS workingDir,
  s.project_dir AS projectDir,
  s.summary,
  s.list_preview AS listPreview,
  s.pinned_at AS pinnedAt,
  s.snoozed_until AS snoozedUntil,
  s.snoozed_at AS snoozedAt,
  s.user_send_at AS userSendAt,
  s.last_activity_at AS lastActivityAt,
  s.inbox_handled_at AS inboxHandledAt,
  s.im_channel AS imChannel,
  s.im_bot_context_id AS imBotContextId,
  s.im_user_id AS imUserId,
  s.feishu_bot_app_id AS feishuBotAppId,
  s.feishu_open_id AS feishuOpenId,
  s.active_turn_started_at AS activeTurnStartedAt,
  s.last_turn_ended_at AS lastTurnEndedAt,
  s.cleared_at AS clearedAt,
  s.created_at AS createdAt,
  CASE WHEN tail.role = 'error' AND CASE WHEN json_valid(tail.content)
    THEN json_extract(tail.content, '$.dismissed') IS NOT 1 ELSE 1 END
    THEN tail.created_at END AS terminalErrorAt,
  (SELECT l.role FROM bot_session_links l WHERE l.session_id = s.id LIMIT 1) AS companionRole,
  (SELECT p.display_name FROM bot_profiles p WHERE p.canonical_session_id = s.id LIMIT 1) AS companionName
FROM sessions s
LEFT JOIN messages tail ON tail.rowid = (
  SELECT m.rowid FROM messages m
  WHERE m.session_id = s.id AND m.rewind_at IS NULL
    AND (s.cleared_at IS NULL OR m.created_at > s.cleared_at)
    AND ${nonTerminalBoundaryMessageSql('m')}
  ORDER BY m.created_at DESC, m.rowid DESC LIMIT 1
)
WHERE s.status = 'active'
  AND s.hidden_at IS NULL
  AND ${remoteVisibleSessionSql('s')}
  AND s.source IN ('desktop', 'feishu', 'slack', 'telegram', 'x', 'discord', 'discord-hook', 'wechat', 'dingtalk', 'wecom', 'wecom-hook', 'dingtalk-hook', 'taptap-hook', 'imessage', 'scheduler', 'learn', 'plugin', 'shared', 'bot')
  AND (s.orca_role IS NULL OR s.orca_role != 'worker')`;

export const VOICE_OPEN_TASK_SQL = `SELECT id, title FROM sessions
WHERE id = ? AND status != 'deleted' AND hidden_at IS NULL
  AND (orca_role IS NULL OR orca_role != 'worker')
  AND ${remoteVisibleSessionSql('sessions')}`;

export type VoiceVisibleSessionRow = TaskInboxRow;

const RESERVED_VOICE_QUEUE_CLIENT_PREFIXES = [
  'bot-dm:',
  'bot-group:',
  'bot-authorization-resume:',
  'schedule-delivery:',
] as const;

type LiveSessionLike = {
  isTurnRunning(): boolean;
  getTurnGeneration(): number;
  getTurnControlSnapshot(): { pendingInteractionCount: number };
  capabilities: {
    sameTurnSteer: { supported: boolean };
    abort?: { supported: boolean };
  };
  remoteHostId?: string | null;
};

type DispatchBotResult =
  | {
      ok: true;
      targetSessionId: string;
      wakeKind?: string;
      queuedMessageId?: string;
    }
  | {
      ok: false;
      errorCode?: string;
      message?: string;
    };

type StopSessionTurnResult =
  | { ok: true; status: string; reason?: string }
  | { ok: false; errorCode: string; message: string };

export interface VoiceSessionControllerDeps {
  getSessionActivity(sessionId: string): Promise<SessionActivitySnapshot>;
  getLiveSession(sessionId: string): LiveSessionLike | null | undefined;
  ensureQueueRestored(sessionId: string): Promise<void>;
  isQueueRestored(sessionId: string): boolean;
  isQueuePaused(sessionId: string): boolean;
  getPendingQueue(sessionId: string): AgentInputQueuedMessage[];
  getQueueInspection(sessionId: string): SessionQueueInspectionEntry[];
  getActiveTurnClientId(sessionId: string): string | undefined;
  withSendToSessionLock<T>(sessionId: string, fn: () => Promise<T>): Promise<T>;
  assertExternalInputAllowed(sessionId: string): Promise<void>;
  buildControlInputItem(input: {
    targetSessionId: string;
    clientId: string;
    message: string;
    persistedContent: string;
    autoReviewUserText: VoiceTaskDispatchInput['autoReviewUserText'];
  }): Promise<AgentInputQueuedMessage | null>;
  steerControlInput(
    sessionId: string,
    item: AgentInputQueuedMessage,
    expectedTurn: {
      session: object;
      turnGeneration: number;
      beforeMutation?: () => Promise<void>;
    },
  ): Promise<ControlSteerOutcome>;
  dispatchBotSessionMessage(
    input: Omit<VoiceTaskDispatchInput, 'delivery'>,
  ): Promise<DispatchBotResult>;
  stopSessionTurn(params: {
    targetSessionId: string;
    beforeMutation?: () => Promise<void>;
  }): Promise<StopSessionTurnResult>;
  updateQueuedMessageText(
    sessionId: string,
    expected: AgentInputQueuedMessage,
    text: string,
    finalize?: (updated: AgentInputQueuedMessage) => AgentInputQueuedMessage,
  ): boolean;
  removeQueuedMessage(
    sessionId: string,
    clientId: string,
    expected?: AgentInputQueuedMessage,
  ): boolean;
  steerStoredControlMessage(sessionId: string, clientId: string): Promise<QueuedSteerOutcome>;
  moveStoredControlMessage(
    sessionId: string,
    clientId: string,
    position: number,
  ): number | null | 'locked';
  queryVisibleSessions?(): Promise<VoiceVisibleSessionRow[]>;
  queryFollowingSessionIds?(): Promise<ReadonlySet<string>>;
  queryActiveOrcaWorkersByLead?(
    leadSessionIds?: readonly string[],
  ): Promise<ReadonlyMap<string, readonly ActiveOrcaWorkerRow[]>>;
  queryAutoRunTimings?(): Promise<ReadonlyMap<string, readonly AutoRunTiming[]>>;
  isProjectMuted?(row: VoiceVisibleSessionRow): boolean;
  createBatchActivityReader?(
    persisted: ReadonlyMap<string, PersistedSessionActivityFacts>,
    rows: readonly VoiceVisibleSessionRow[],
  ): (sessionId: string) => Promise<SessionActivitySnapshot>;
  getVisibleSessionTarget?(sessionId: string): Promise<{ id: string; title: string | null } | null>;
  openSessionWindow?(sessionId: string): void;
  getPendingInteractionSummary?(sessionId: string): VoiceCallPendingInteractionSummary | null;
  subscribeActivity?: VoiceSessionController['subscribeActivity'];
  now?(): number;
}

const HOME_PATH_PREFIX_RE =
  /(?:\/(?:Users|home)\/[^/\s"'`<>|;]+|[A-Za-z]:[\\/]Users[\\/][^\\/\s"'`<>|;]+)/g;

function scrubVoiceSummaryText(raw: string): string {
  return scrubToolLoopEvidence(raw).replace(HOME_PATH_PREFIX_RE, '~');
}

function readRawString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function extractSafeBasenames(input: Record<string, unknown>): string[] {
  const names: string[] = [];
  const pushPath = (raw: unknown) => {
    const p = readRawString(raw);
    if (!p) return;
    const base = path.basename(p.replace(/\\/g, '/'));
    if (base && !names.includes(base)) names.push(base);
  };
  pushPath(input.file_path ?? input.path ?? input.notebook_path);
  if (Array.isArray(input.changes)) {
    for (const change of input.changes.slice(0, 4)) {
      if (typeof change === 'string') pushPath(change);
      else if (change && typeof change === 'object') {
        pushPath((change as Record<string, unknown>).path);
      }
    }
  } else if (input.changes && typeof input.changes === 'object') {
    for (const key of Object.keys(input.changes as Record<string, unknown>).slice(0, 4)) {
      pushPath(key);
    }
  }
  return names.slice(0, 4);
}

function extractSafeBrowserSummary(input: Record<string, unknown>): string {
  const inner =
    input.name === 'browser' && input.args && typeof input.args === 'object'
      ? (input.args as Record<string, unknown>)
      : input;
  const action = readRawString(inner.action) || 'browser action';
  const rawUrl = readRawString(inner.url);
  if (rawUrl) {
    try {
      const parsed = new URL(rawUrl);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        return `browser ${action} (${parsed.hostname})`;
      }
    } catch {
    }
  }
  return `browser ${action}`;
}

export function summarizeInteractionRequestForVoice(
  request: InteractionRequestLike & {
    title?: unknown;
    message?: unknown;
    summary?: unknown;
  },
): VoiceCallPendingInteractionSummary | null {
  const requestId =
    typeof request.requestId === 'string' && request.requestId.trim()
      ? inlineUntrusted(request.requestId, 80)
      : '';
  if (!requestId) return null;

  if (request.kind === 'permission') {
    const toolName = permissionToolName(request);
    const input = permissionInput(request);
    const action = describePermissionAction(toolName, input);
    let rawSummary: string;
    if (action.kind === 'command') {
      rawSummary = 'command execution approval';
    } else if (action.kind === 'file-read' || action.kind === 'file-write') {
      const files = extractSafeBasenames(input);
      const verb = action.kind === 'file-read' ? 'read file' : 'edit file';
      rawSummary = files.length
        ? `${verb}: ${scrubVoiceSummaryText(files.join(', '))}`
        : `${verb} approval`;
    } else if (action.kind === 'browser') {
      rawSummary = scrubVoiceSummaryText(extractSafeBrowserSummary(input));
    } else if (action.kind === 'plugin') {
      const innerTool =
        readRawString(input.tool) === 'call_tool' && input.args && typeof input.args === 'object'
          ? readRawString((input.args as Record<string, unknown>).name) || readRawString(input.tool)
          : readRawString(input.tool) || 'action';
      const subject = action.subject || readRawString(input.ghost_id) || 'plugin';
      rawSummary = scrubVoiceSummaryText(`${subject} · ${innerTool}`);
    } else if (action.kind === 'mcp') {
      const mcpTool = parseMcpToolName(toolName)?.tool ?? toolName;
      const innerTool = mcpTool === 'call_tool' ? readRawString(input.name) || mcpTool : mcpTool;
      rawSummary = scrubVoiceSummaryText(
        action.subject ? `${action.subject} · ${innerTool}` : innerTool,
      );
    } else {
      rawSummary = scrubVoiceSummaryText(
        toolName ? `tool permission: ${toolName}` : 'tool permission approval',
      );
    }
    const summary = inlineUntrusted(rawSummary, 160);
    if (!summary) return null;
    return { requestId, kind: 'permission', summary };
  }

  if (request.kind === 'ask_user_question') {
    if (request.delivery === 'async') return null;
    const questions = normalizeAskQuestions(request.questions);
    const first = questions[0];
    if (!first) return null;
    const summary = inlineUntrusted(scrubVoiceSummaryText(first.question), 160);
    if (!summary) return null;
    const options = askQuestionOptions(first)
      .map((choice) => inlineUntrusted(scrubVoiceSummaryText(choice.label), 40))
      .filter(Boolean)
      .slice(0, 4);
    return {
      requestId,
      kind: 'question',
      summary,
      ...(options.length > 0 ? { options } : {}),
    };
  }

  const fallbackText =
    typeof request.summary === 'string' && request.summary.trim()
      ? request.summary
      : typeof request.title === 'string' && request.title.trim()
        ? request.title
        : typeof request.message === 'string' && request.message.trim()
          ? request.message
          : typeof request.kind === 'string' && request.kind.trim()
            ? request.kind
            : '';
  const summary = inlineUntrusted(scrubVoiceSummaryText(fallbackText), 160);
  if (!summary) return null;
  return { requestId, kind: 'confirm', summary };
}

function isHiddenOrInternalQueueItem(item: AgentInputQueuedMessage): boolean {
  if (item.toolsDisabled === true) return true;
  if (item.text.startsWith(UI_ACTION_TRIGGER_PREFIX)) return true;
  if (isAnsweredAsyncQuestionClientId(item.clientId)) return true;
  if (
    item.clientId.startsWith('bot-authorization-resume:') ||
    item.clientId.startsWith('schedule-delivery:')
  ) {
    return true;
  }
  return false;
}

export function authorizeVoiceQueueItem(
  item: AgentInputQueuedMessage,
  action: VoiceSessionQueueAction,
): { ok: true } | { ok: false; message: string; errorCode?: 'UNSUPPORTED_CAPABILITY' } {
  if (isHiddenOrInternalQueueItem(item)) {
    return {
      ok: false,
      errorCode: 'UNSUPPORTED_CAPABILITY',
      message: 'Internal or hidden queued items cannot be managed from voice',
    };
  }
  if (action === 'update' || action === 'cancel') {
    if (
      !canEditQueuedMessage(item) ||
      Boolean(item.botTaskCoordination) ||
      RESERVED_VOICE_QUEUE_CLIENT_PREFIXES.some((prefix) => item.clientId.startsWith(prefix))
    ) {
      return {
        ok: false,
        errorCode: 'UNSUPPORTED_CAPABILITY',
        message: 'This queued message cannot be edited or cancelled from voice',
      };
    }
  }
  return { ok: true };
}

export function createVoiceSessionController(
  deps: VoiceSessionControllerDeps,
): VoiceSessionController {
  const queueControl = createSessionQueueControlService({
    getSnapshot: async (sessionId) => {
      await deps.ensureQueueRestored(sessionId).catch(() => undefined);
      if (!deps.isQueueRestored(sessionId)) {
        return {
          ok: false,
          errorCode: 'UNSUPPORTED_CAPABILITY',
          message: `queue restore incomplete for ${sessionId}`,
        };
      }
      const pendingQueue = deps.getPendingQueue(sessionId);
      const consumingClientIds = deps
        .getQueueInspection(sessionId)
        .filter((entry) => entry.consuming)
        .map((entry) => entry.queuedMessageId);
      return { pendingQueue, consumingClientIds };
    },
    replaceQueuedMessage: () => false,
    removeQueuedMessage: (sessionId, clientId, expected) =>
      deps.removeQueuedMessage(sessionId, clientId, expected),
    steerQueuedMessage: (sessionId, clientId) =>
      deps.steerStoredControlMessage(sessionId, clientId),
    moveQueuedMessage: (sessionId, clientId, position) =>
      deps.moveStoredControlMessage(sessionId, clientId, position),
    holdQueuedMessage: () => undefined,
    releaseQueueHold: () => undefined,
  });

  const canSteerLive = (sessionId: string, live: LiveSessionLike | null | undefined): boolean =>
    Boolean(
      live?.isTurnRunning() &&
        live.capabilities.sameTurnSteer.supported &&
        !live.remoteHostId &&
        !deps.isQueuePaused(sessionId) &&
        (live.getTurnControlSnapshot?.().pendingInteractionCount ?? 0) === 0,
    );

  return {
    subscribeActivity: deps.subscribeActivity,
    async getState(targetSessionId): Promise<VoiceCallLiveSessionState | null> {
      try {
        await deps.ensureQueueRestored(targetSessionId).catch(() => undefined);
        const activity = await deps.getSessionActivity(targetSessionId);
        const live = deps.getLiveSession(targetSessionId);
        const turnRunning = Boolean(live?.isTurnRunning());
        const control = live?.getTurnControlSnapshot?.();
        const pendingInteractionCount =
          control?.pendingInteractionCount ??
          (activity.phase === 'waiting_interaction' ? 1 : 0);
        const activeTurnRunning = Boolean(
          turnRunning || activity.currentTurnActive || activity.phase === 'running',
        );
        const phase =
          pendingInteractionCount > 0
            ? 'waiting_interaction'
            : activeTurnRunning
              ? 'running'
              : activity.phase || 'idle';
        const queuePaused = deps.isQueuePaused(targetSessionId);
        const pendingById = new Map(
          deps.getPendingQueue(targetSessionId).map((item) => [item.clientId, item] as const),
        );
        const queue: VoiceCallLiveQueueItem[] = [];
        for (const entry of deps.getQueueInspection(targetSessionId)) {
          const raw = pendingById.get(entry.queuedMessageId);
          if (raw && isHiddenOrInternalQueueItem(raw)) continue;
          const text = entry.content.trim();
          if (text.startsWith(UI_ACTION_TRIGGER_PREFIX)) continue;
          queue.push({
            id: entry.queuedMessageId,
            position: entry.position,
            consuming: entry.consuming,
            source: entry.source,
            text: text.slice(0, 300),
            editable: raw ? authorizeVoiceQueueItem(raw, 'update').ok : false,
          });
        }
        const pendingInteraction =
          pendingInteractionCount > 0
            ? (deps.getPendingInteractionSummary?.(targetSessionId) ?? null)
            : null;
        return {
          phase,
          activeTurnRunning,
          currentActionSummary: activity.currentActionSummary ?? null,
          pendingInteractionCount,
          ...(pendingInteraction ? { pendingInteraction } : {}),
          canSteer: canSteerLive(targetSessionId, live),
          canStop: Boolean(
            turnRunning && !live?.remoteHostId && live?.capabilities.abort?.supported !== false,
          ),
          queuePaused,
          queue,
        };
      } catch {
        return null;
      }
    },

    async dispatch(input): Promise<VoiceTaskDispatchResult> {
      const beforeMutation = async () => {
        await input.authorizationGuard.validate();
        input.authorizationGuard.assertCurrent();
      };
      let steerFallbackReason: string | undefined;

      if (input.delivery === 'steer') {
        const steerResult = await deps.withSendToSessionLock(
          input.targetSessionId,
          async (): Promise<
            | { handled: true; result: VoiceTaskDispatchResult }
            | { handled: false; fallbackReason?: string }
          > => {
            await beforeMutation();
            await deps.assertExternalInputAllowed(input.targetSessionId);
            const live = deps.getLiveSession(input.targetSessionId);
            if (!live?.isTurnRunning()) {
              return { handled: false };
            }
            if (!live.capabilities.sameTurnSteer.supported || live.remoteHostId) {
              return { handled: false, fallbackReason: 'STEER_UNSUPPORTED' };
            }
            const turnGeneration = live.getTurnGeneration();
            const activeTurnClientId = deps.getActiveTurnClientId(input.targetSessionId);
            const item = await deps.buildControlInputItem({
              targetSessionId: input.targetSessionId,
              clientId: input.clientId,
              message: input.message,
              persistedContent: input.persistedContent,
              autoReviewUserText: input.autoReviewUserText,
            });
            await beforeMutation();
            if (!item) {
              return {
                handled: true,
                result: { ok: false, reason: 'TARGET_UNAVAILABLE' },
              };
            }
            const outcome = await deps.steerControlInput(input.targetSessionId, item, {
              session: live,
              turnGeneration,
              beforeMutation,
            });
            if (outcome === 'steered') {
              return {
                handled: true,
                result: {
                  ok: true,
                  delivery: 'steered',
                  activeTurnRunning: true,
                  canSteer: true,
                  ...(activeTurnClientId ? { activeTurnClientId } : {}),
                },
              };
            }
            if (outcome === 'rejected') {
              return {
                handled: true,
                result: {
                  ok: false,
                  activeTurnRunning: true,
                  canSteer: true,
                  reason: 'DELIVERY_REJECTED',
                },
              };
            }
            if (outcome === 'queued') {
              const inspection = deps.getQueueInspection(input.targetSessionId);
              const entry = inspection.find((q) => q.queuedMessageId === input.clientId);
              return {
                handled: true,
                result: {
                  ok: true,
                  delivery: 'queued',
                  queuedMessageId: input.clientId,
                  queuePosition: entry?.position ?? Math.max(0, inspection.length - 1),
                  activeTurnRunning: true,
                  canSteer: false,
                  reason: 'STEER_UNCERTAIN',
                },
              };
            }
            return { handled: false, fallbackReason: 'STEER_NOT_ATTEMPTED' };
          },
        );
        if (steerResult.handled) return steerResult.result;
        steerFallbackReason = steerResult.fallbackReason;
      }

      const wasRunning = Boolean(deps.getLiveSession(input.targetSessionId)?.isTurnRunning());
      const hadQueue = deps.getPendingQueue(input.targetSessionId).length > 0;
      const dispatchPayload: Omit<VoiceTaskDispatchInput, 'delivery'> = {
        targetSessionId: input.targetSessionId,
        clientId: input.clientId,
        message: input.message,
        persistedContent: input.persistedContent,
        autoReviewUserText: input.autoReviewUserText,
        resumeWithStoredPermissionMode: input.resumeWithStoredPermissionMode,
        authorizationGuard: input.authorizationGuard,
      };
      const res = await deps.dispatchBotSessionMessage(dispatchPayload);
      if (!res.ok) {
        return {
          ok: false,
          reason: res.errorCode ?? res.message ?? 'DISPATCH_FAILED',
        };
      }
      if (res.wakeKind === 'already-active') {
        const live = deps.getLiveSession(input.targetSessionId);
        return {
          ok: true,
          delivery: 'already-active',
          activeTurnRunning: Boolean(live?.isTurnRunning()),
          canSteer: canSteerLive(input.targetSessionId, live),
        };
      }
      const live = deps.getLiveSession(input.targetSessionId);
      const inspection = deps.getQueueInspection(input.targetSessionId);
      const queuedId = res.queuedMessageId ?? input.clientId;
      const entry = inspection.find((q) => q.queuedMessageId === queuedId);
      const runningNow = Boolean(live?.isTurnRunning());
      const startedImmediately =
        res.wakeKind === 'started' ||
        res.wakeKind === 'created' ||
        res.wakeKind === 'resumed' ||
        (!wasRunning && !hadQueue && (!entry || entry.consuming));
      if (startedImmediately) {
        return {
          ok: true,
          delivery: 'started',
          activeTurnRunning: runningNow,
          canSteer: canSteerLive(input.targetSessionId, live),
        };
      }
      return {
        ok: true,
        delivery: 'queued',
        queuedMessageId: queuedId,
        queuePosition: entry?.position ?? Math.max(0, inspection.length - 1),
        activeTurnRunning: runningNow || wasRunning,
        canSteer: canSteerLive(input.targetSessionId, live),
        ...(steerFallbackReason ? { reason: steerFallbackReason } : {}),
      };
    },

    async stopTurn(input) {
      const beforeMutation = async () => {
        await input.authorizationGuard.validate();
        input.authorizationGuard.assertCurrent();
      };
      await beforeMutation();
      const res = await deps.stopSessionTurn({
        targetSessionId: input.targetSessionId,
        beforeMutation,
      });
      if (!res.ok) {
        return {
          ok: false,
          status: res.errorCode === 'UNSUPPORTED_CAPABILITY' ? 'unsupported' : 'failed',
          reason: res.message || res.errorCode,
        };
      }
      if (res.status === 'no-active-turn') {
        return { ok: true, status: 'no_active_turn' };
      }
      if (res.status === 'waiting-for-safe-point') {
        return {
          ok: true,
          status: 'waiting_for_safe_point',
          confirmed: false,
          ...(res.reason ? { reason: res.reason } : {}),
        };
      }
      if (res.status === 'unconfirmed') {
        return {
          ok: true,
          status: 'unconfirmed',
          confirmed: false,
          ...(res.reason ? { reason: res.reason } : {}),
        };
      }
      return {
        ok: true,
        status: 'stopped',
        ...(res.reason ? { reason: res.reason } : {}),
      };
    },

    async manageQueue(input) {
      const beforeMutation = async () => {
        await input.authorizationGuard.validate();
        input.authorizationGuard.assertCurrent();
      };
      await beforeMutation();
      const base = {
        sessionId: input.targetSessionId,
        queuedMessageId: input.queuedMessageId,
        authorize: (item: AgentInputQueuedMessage) => authorizeVoiceQueueItem(item, input.action),
        beforeMutation,
      };
      if (input.action === 'steer') {
        const activeTurnClientId = deps.getActiveTurnClientId(input.targetSessionId);
        const res = await queueControl.steer(base);
        if (!res.ok) {
          return {
            ok: false,
            action: 'steer',
            queuedMessageId: input.queuedMessageId,
            reason: res.message || res.errorCode,
          };
        }
        return {
          ok: true,
          action: 'steer',
          queuedMessageId: res.queuedMessageId,
          delivery: res.delivery,
          ...(res.delivery === 'steered' && activeTurnClientId ? { activeTurnClientId } : {}),
          ...(res.delivery === 'queued' ? { reason: res.reason } : {}),
        };
      }
      if (input.action === 'move') {
        const res = await queueControl.move({
          ...base,
          position: input.position ?? -1,
        });
        if (!res.ok) {
          return {
            ok: false,
            action: 'move',
            queuedMessageId: input.queuedMessageId,
            reason: res.message || res.errorCode,
          };
        }
        return {
          ok: true,
          action: 'move',
          queuedMessageId: res.queuedMessageId,
          position: res.position,
        };
      }
      if (input.action === 'update') {
        const nextText = (input.message ?? '').trim();
        const res = await queueControl.update({
          ...base,
          message: nextText,
          updateText: (expected) =>
            deps.updateQueuedMessageText(input.targetSessionId, expected, nextText, (updated) => {
              revokeTrustedDesktopQueuedOrigin(updated);
              updated.autoReviewUserText = { kind: 'agent-request' };
              return updated;
            }),
        });
        if (!res.ok) {
          return {
            ok: false,
            action: 'update',
            queuedMessageId: input.queuedMessageId,
            reason: res.message || res.errorCode,
          };
        }
        return {
          ok: true,
          action: 'update',
          queuedMessageId: res.queuedMessageId,
        };
      }
      const res = await queueControl.cancel(base);
      if (!res.ok) {
        return {
          ok: false,
          action: 'cancel',
          queuedMessageId: input.queuedMessageId,
          reason: res.message || res.errorCode,
        };
      }
      return {
        ok: true,
        action: 'cancel',
        queuedMessageId: res.queuedMessageId,
      };
    },

    async listTasks(input): Promise<VoiceTaskListResult> {
      const view: VoiceTaskListView = input.view ?? 'all';
      if (!deps.queryVisibleSessions) {
        return {
          ok: false,
          view,
          totalMatching: 0,
          counts: { inbox: 0, working: 0, needsAttention: 0 },
          tasks: [],
          reason: 'TASK_LIST_UNAVAILABLE',
        };
      }
      const [rows, followingSessionIds, autoRunTimings] = await Promise.all([
        deps.queryVisibleSessions(),
        deps.queryFollowingSessionIds ? deps.queryFollowingSessionIds() : Promise.resolve(undefined),
        deps.queryAutoRunTimings?.(),
      ]);
      const activeLeadIds = rows
        .filter((row) => row.status !== 'archived' && row.orcaRole === 'lead')
        .map((row) => row.id);
      const activeWorkersByLead =
        activeLeadIds.length > 0 && deps.queryActiveOrcaWorkersByLead
          ? await deps.queryActiveOrcaWorkersByLead(activeLeadIds)
          : undefined;
      const persisted = buildPersistedActivityFactsMap(rows);
      if (activeWorkersByLead) {
        for (const workers of activeWorkersByLead.values()) {
          for (const worker of workers) {
            if (worker.executionDeviceId != null || persisted.has(worker.sessionId)) continue;
            persisted.set(worker.sessionId, {
              status: 'active',
              title: worker.title,
              startedAt: worker.activeTurnStartedAt,
              endedAt: worker.lastTurnEndedAt,
              clearedAt: worker.clearedAt,
            });
          }
        }
      }
      const readActivity =
        deps.createBatchActivityReader?.(persisted, rows) ??
        ((sessionId: string) => deps.getSessionActivity(sessionId));
      const runningOrcaLeadIds =
        activeWorkersByLead && activeWorkersByLead.size > 0
          ? await resolveRunningOrcaLeadIds(activeWorkersByLead, {
              readActivity,
              getLiveSession: deps.getLiveSession,
            })
          : undefined;
      const projected = await projectTaskInboxView(
        rows,
        {
          view,
          query: input.query,
          limit: input.limit,
          maxLimit: 20,
          defaultLimit: 10,
          currentSessionId: input.currentSessionId,
        },
        {
          readActivity,
          getLiveSession: deps.getLiveSession,
          followingSessionIds,
          runningOrcaLeadIds,
          autoRunTimings,
          isProjectMuted: deps.isProjectMuted,
          now: deps.now,
        },
      );
      const toVoiceItem = (item: TaskInboxViewItem): VoiceTaskListItem => ({
        id: item.id,
        title: item.title,
        kind: item.kind,
        ...(item.project ? { project: item.project } : {}),
        section: item.section,
        phase: item.phase,
        attention: item.attention,
        ...(item.isCurrent ? { isCurrent: true } : {}),
        ...(item.action ? { action: item.action } : {}),
        ...(item.preview ? { preview: item.preview } : {}),
      });
      return {
        ok: true,
        view: projected.view,
        totalMatching: projected.totalMatching,
        counts: {
          inbox: projected.counts.inbox,
          working: projected.counts.working,
          needsAttention: projected.counts.needsAttention,
        },
        tasks: projected.tasks.map(toVoiceItem),
        ...(projected.queryMatched === false && projected.recentInView
          ? { queryMatched: false, recentInView: projected.recentInView.map(toVoiceItem) }
          : {}),
      };
    },

    async openTask(input): Promise<VoiceOpenTaskResult> {
      const beforeMutation = async () => {
        await input.authorizationGuard.validate();
        input.authorizationGuard.assertCurrent();
      };
      await beforeMutation();
      if (!deps.openSessionWindow || !deps.getVisibleSessionTarget) {
        return {
          ok: false,
          sessionId: input.targetSessionId,
          reason: 'OPEN_TASK_UNAVAILABLE',
        };
      }
      const target = await deps.getVisibleSessionTarget(input.targetSessionId);
      await beforeMutation();
      if (!target) {
        return {
          ok: false,
          sessionId: input.targetSessionId,
          reason: 'NOT_FOUND',
        };
      }
      deps.openSessionWindow(target.id);
      return {
        ok: true,
        sessionId: target.id,
        ...(target.title?.trim() ? { title: target.title.trim().slice(0, 100) } : {}),
      };
    },
  };
}
