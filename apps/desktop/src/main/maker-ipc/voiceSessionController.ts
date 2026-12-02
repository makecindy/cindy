import path from 'node:path';
import type { VoiceCallLiveQueueItem, VoiceCallLiveSessionState } from '@cindy/maker-core';
import { isAnsweredAsyncQuestionClientId } from '@cindy/maker-shared/interaction';
import {
  isTeammateOwnInboxTask,
  taskInboxSection,
} from '@cindy/maker-shared/live-task-priority';
import type { SessionActivitySnapshot } from '@cindy/maker-shared/session-activity';
import { UI_ACTION_TRIGGER_PREFIX } from '@cindy/maker-shared/synthetic-trigger';
import {
  canEditQueuedMessage,
  type AgentInputQueuedMessage,
} from '../../shared/agentInputQueue.js';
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

export type VoiceVisibleSessionRow = {
  id: string;
  title: string | null;
  status: string;
  source: string;
  workspaceKind: string | null;
  workingDir: string | null;
  projectDir: string | null;
  summary: string | null;
  listPreview: string | null;
  pinnedAt: number | null;
  snoozedUntil: number | null;
  snoozedAt: number | null;
  userSendAt: number | null;
  lastActivityAt: number | null;
  activeTurnStartedAt: number | null;
  lastTurnEndedAt: number | null;
  clearedAt: number | null;
  createdAt: number;
  companionRole: string | null;
  companionName: string | null;
};

const RESERVED_VOICE_QUEUE_CLIENT_PREFIXES = [
  'bot-dm:',
  'bot-group:',
  'bot-authorization-resume:',
  'schedule-delivery:',
] as const;

const CJK_RUN_RE = /[\u3400-\u9fff\uf900-\ufaff]+/g;

function matchesCjkRun(haystack: string, run: string): boolean {
  if (haystack.includes(run)) return true;
  const chars = Array.from(run);
  if (chars.length < 3) return false;
  // Non-overlapping 2-char chunks match natural Chinese compounds where extra
  // words sit in between (e.g. "账单告警" -> ["账单", "告警"] matching "生产环境账单服务告警排查").
  const chunks: string[] = [];
  for (let i = 0; i + 1 < chars.length; i += 2) {
    chunks.push(chars[i] + chars[i + 1]);
  }
  if (chars.length % 2 === 1) {
    chunks.push(chars[chars.length - 2] + chars[chars.length - 1]);
  }
  if (chunks.every((chunk) => haystack.includes(chunk))) return true;
  // Ordered character subsequence with >= 50% adjacent-bigram coverage handles
  // odd-length abbreviations like "移动端卡片" against "移动端语音通话卡片适配".
  let cursor = 0;
  for (const ch of chars) {
    const idx = haystack.indexOf(ch, cursor);
    if (idx < 0) return false;
    cursor = idx + 1;
  }
  let bigramHits = 0;
  for (let i = 0; i + 1 < chars.length; i += 1) {
    if (haystack.includes(chars[i] + chars[i + 1])) bigramHits += 1;
  }
  return bigramHits >= Math.ceil((chars.length - 1) / 2);
}

/**
 * Natural-language task search matcher supporting multi-token queries and
 * non-contiguous CJK compound phrases spoken during live voice calls.
 */
export function matchesVoiceTaskQuery(haystack: string, rawQuery: string): boolean {
  const query = rawQuery.trim().toLowerCase();
  if (!query) return true;
  const normalizedHaystack = haystack.toLowerCase();
  if (normalizedHaystack.includes(query)) return true;
  const tokens = query
    .split(/[\s,，、;；:：/\\|()（）[\]【】\-_]+/)
    .filter(Boolean);
  if (!tokens.length) return true;
  return tokens.every((token) => {
    if (normalizedHaystack.includes(token)) return true;
    const cjkRuns = token.match(CJK_RUN_RE);
    if (!cjkRuns) return false;
    const asciiParts = token
      .replace(CJK_RUN_RE, ' ')
      .split(/\s+/)
      .filter(Boolean);
    return (
      asciiParts.every((part) => normalizedHaystack.includes(part)) &&
      cjkRuns.every((run) => matchesCjkRun(normalizedHaystack, run))
    );
  });
}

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
  createBatchActivityReader?(
    persisted: ReadonlyMap<string, PersistedSessionActivityFacts>,
  ): (sessionId: string) => Promise<SessionActivitySnapshot>;
  getVisibleSessionTarget?(sessionId: string): Promise<{ id: string; title: string | null } | null>;
  openSessionWindow?(sessionId: string): void;
  now?(): number;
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

/**
 * Host-side session controller for live voice calls. Reuses canonical
 * `maker-ipc` activity, steering, graceful-stop, and queue-control boundaries
 * under the call's owner/clear/binding authorization guard.
 */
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
        return {
          phase,
          activeTurnRunning,
          currentActionSummary: activity.currentActionSummary ?? null,
          pendingInteractionCount,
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
              // The coordinator already owns ACK-uncertain input in a paused queue; never enqueue a second copy.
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
              // Revoke desktop composer privilege when text is edited via the voice model.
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
      const limit = Number.isFinite(input.limit)
        ? Math.max(1, Math.min(20, Math.floor(input.limit!)))
        : 10;
      const needle = input.query?.trim().toLowerCase() ?? '';
      const nowMs = (deps.now ?? Date.now)();
      const rows = await deps.queryVisibleSessions();
      const persisted = new Map<string, PersistedSessionActivityFacts>(
        rows.map((row) => [
          row.id,
          {
            status: row.status,
            title: row.title,
            startedAt: row.activeTurnStartedAt,
            endedAt: row.lastTurnEndedAt,
            clearedAt: row.clearedAt,
          },
        ]),
      );
      const readActivity =
        deps.createBatchActivityReader?.(persisted) ??
        ((sessionId: string) => deps.getSessionActivity(sessionId));
      const toIso = (ms: number | null): string | null =>
        ms == null ? null : new Date(ms).toISOString();

      type RankedEntry = {
        item: VoiceTaskListItem;
        rank: number;
        sortAt: number;
        needsAttention: boolean;
        working: boolean;
        inInbox: boolean;
        searchHaystack: string;
      };

      const entries: RankedEntry[] = await Promise.all(
        rows.map(async (row) => {
          const activity = await readActivity(row.id);
          const live = deps.getLiveSession(row.id);
          const control = live?.getTurnControlSnapshot?.();
          const pendingInteraction = (control?.pendingInteractionCount ?? 0) > 0;
          const running = Boolean(
            live?.isTurnRunning() || activity.currentTurnActive || activity.phase === 'running',
          );
          const waiting = pendingInteraction || activity.phase === 'waiting_interaction';
          const errored = activity.phase === 'error' && activity.attention;
          const unread = activity.phase === 'completed' && activity.attention;
          const canonical = row.companionRole === 'canonical';
          const inputAt = canonical
            ? Math.max(row.userSendAt ?? 0, row.lastTurnEndedAt ?? 0) || null
            : row.userSendAt;
          const isTeammateTask =
            !canonical &&
            isTeammateOwnInboxTask({
              source: row.source,
              companion: row.companionRole ? { role: row.companionRole } : null,
              projectDir: row.projectDir,
              workingDir: row.workingDir,
            });
          const section = canonical
            ? waiting || errored || unread
              ? 'inbox'
              : running
                ? 'working'
                : null
            : taskInboxSection(
                {
                  status: row.status,
                  pinnedAt: toIso(row.pinnedAt),
                  snoozedUntil: toIso(row.snoozedUntil),
                  snoozedAt: toIso(row.snoozedAt),
                  userSendAt: toIso(inputAt),
                },
                {
                  waiting: waiting || errored,
                  running,
                  unread,
                  teammate: isTeammateTask,
                },
                nowMs,
              );
          const phase = waiting
            ? 'waiting_interaction'
            : running
              ? 'running'
              : activity.phase || 'idle';
          const needsAttention = waiting || errored || Boolean(activity.attention);
          const dir =
            row.workspaceKind === 'dialogue'
              ? ''
              : (row.projectDir || row.workingDir || '').trim();
          const project = dir ? path.basename(dir) : undefined;
          const title = (
            canonical
              ? row.companionName || row.title || 'Cindy'
              : row.title || row.companionName || 'Untitled task'
          )
            .trim()
            .slice(0, 100);
          const action = (activity.currentActionSummary ?? '').trim().slice(0, 100) || undefined;
          const preview = (row.summary || row.listPreview || '').trim().slice(0, 120) || undefined;
          const sortAt = Math.max(
            row.lastActivityAt ?? 0,
            row.userSendAt ?? 0,
            row.lastTurnEndedAt ?? 0,
            row.createdAt ?? 0,
          );
          const rank = waiting || errored ? 0 : running ? 1 : section === 'inbox' ? 2 : 3;
          const item: VoiceTaskListItem = {
            id: row.id,
            title,
            kind: canonical ? 'companion' : 'task',
            ...(project ? { project } : {}),
            section,
            phase,
            attention: needsAttention,
            ...(input.currentSessionId === row.id ? { isCurrent: true } : {}),
            ...(action ? { action } : {}),
            ...(preview ? { preview } : {}),
          };
          return {
            item,
            rank,
            sortAt,
            needsAttention,
            working: running || section === 'working',
            inInbox: section === 'inbox',
            searchHaystack: `${title} ${project ?? ''} ${preview ?? ''} ${action ?? ''}`.toLowerCase(),
          };
        }),
      );

      const counts = {
        inbox: entries.filter((e) => e.inInbox).length,
        working: entries.filter((e) => e.working).length,
        needsAttention: entries.filter((e) => e.needsAttention).length,
      };

      const viewEntries = entries.filter((entry) => {
        if (view === 'inbox') return entry.inInbox;
        if (view === 'working') return entry.working;
        if (view === 'needs_attention') return entry.needsAttention;
        if (view === 'snoozed') return entry.item.section === 'snoozed';
        return true;
      });
      const filtered = needle
        ? viewEntries.filter((entry) => matchesVoiceTaskQuery(entry.searchHaystack, needle))
        : viewEntries;
      filtered.sort((a, b) => a.rank - b.rank || b.sortAt - a.sortAt);
      const recentInView =
        needle && filtered.length === 0 && viewEntries.length > 0
          ? [...viewEntries]
              .sort((a, b) => a.rank - b.rank || b.sortAt - a.sortAt)
              .slice(0, Math.min(limit, 5))
              .map((e) => e.item)
          : undefined;

      return {
        ok: true,
        view,
        totalMatching: filtered.length,
        counts,
        tasks: filtered.slice(0, limit).map((e) => e.item),
        ...(recentInView ? { queryMatched: false, recentInView } : {}),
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
