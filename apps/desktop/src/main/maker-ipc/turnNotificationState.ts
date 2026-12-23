import { randomUUID } from 'node:crypto';
import type { AgentEvent } from '@cindy/maker-core';
import type { MessageSourceSendToSessionHint } from '@cindy/maker-shared/message-source';
import type { AgentInputQueuedMessage } from '../../shared/agentInputQueue.js';
import { isIndependentSchedulerOrigin } from './queuedInputOrigin.js';
import { isSilencedSchedulerTurn } from '../scheduler-host/silent-output.js';
import type { QuietArchiveAttempt } from '../scheduler-host/quietRunArchiveCore.js';

export type TurnNotificationMode = 'notify' | 'silent';

const completionSilenceByEvent = new WeakMap<Pick<AgentEvent, 'turnOrigin' | 'agentMeta'>, boolean>();

export function stampTurnCompletionPolicy(
  registry: (Pick<TurnNotificationRegistry, 'isSilenced' | 'hasQuietArchivePending'> &
    Partial<Pick<TurnNotificationRegistry, 'getActiveRecord'>>) | null | undefined,
  sessionId: string,
  event: AgentEvent,
  originalEvent: AgentEvent = event,
): AgentEvent {
  const record = registry?.getActiveRecord?.(sessionId);
  const sameGeneration = event.sessionTurnGeneration == null || record?.turnGeneration == null ||
    event.sessionTurnGeneration === record.turnGeneration;
  const explicit = sameGeneration ? record?.explicitOverride : undefined;
  const silent = explicit !== 'notify' && (registry?.isSilenced(sessionId, event) ?? isEventMarkedSilentCompletion(event));
  completionSilenceByEvent.set(originalEvent, silent);
  if (!silent && explicit !== 'notify') return event;
  return {
    ...event,
    agentMeta: {
      ...event.agentMeta,
      ...(silent ? { silentCompletion: true, ...(registry?.hasQuietArchivePending(sessionId) ? { quietArchivePending: true } : {}) } : {}),
      ...(explicit ? { turnInboxPolicy: explicit } : {}),
    },
  };
}

export interface QuietTurnArchivePolicy {
  startedAtMs: number;
  createdForSilentDispatch: boolean;
  priorArchivedAt?: number | null;
  userActionsUnchanged?: () => boolean;
}

export interface TurnNotificationRecord {
  sessionId: string;
  mode: TurnNotificationMode;
  explicitOverride?: TurnNotificationMode;
  projectKey?: string | null;
  presetSilent: boolean;
  turnToken: string;
  clientId?: string;
  turnGeneration?: number | null;
  quietArchive?: QuietTurnArchivePolicy;
  canDeferQuietArchive?: boolean;
}

export interface BeginTurnNotificationInput {
  mode: TurnNotificationMode;
  presetSilent?: boolean;
  projectKey?: string | null;
  clientId?: string;
  turnGeneration?: number | null;
  quietArchive?: QuietTurnArchivePolicy;
  preserveExistingForAutoResume?: boolean;
  queuedInput?: Pick<
    AgentInputQueuedMessage,
    'origin' | 'autoResume' | 'sourcePlugin' | 'botTaskCoordination' | 'autoReviewUserText' | 'orcaReportDelivery'
  >;
}

export interface SettledTurnNotification {
  silenced: boolean;
  presetSilent: boolean;
  turnToken?: string;
  quietArchive?: QuietTurnArchivePolicy;
  quietArchiveAttempt?: QuietArchiveAttempt;
}

type QuietArchiveContinuation =
  | { kind: 'scheduler'; clientId: string; policy: QuietTurnArchivePolicy }
  | { kind: 'collaboration'; confirmed: boolean; policy: QuietTurnArchivePolicy };

export type TurnNotificationChangeEvent =
  | { type: 'silenced'; sessionId: string; turnToken: string }
  | { type: 'notified'; sessionId: string; turnToken: string }
  | { type: 'settled'; sessionId: string; turnToken: string; silenced: boolean };

export interface TurnNotificationRegistry {
  beginTurn(sessionId: string, input: BeginTurnNotificationInput): TurnNotificationRecord;
  bindTurnGeneration(sessionId: string, turnGeneration: number | null | undefined): void;
  bindProjectKey(sessionId: string, projectKey: string | null | undefined): void;
  setMode(sessionId: string, mode: TurnNotificationMode): TurnNotificationRecord;
  onUserAction(sessionId: string): void;
  noteUserInteraction(sessionId: string): boolean;
  getActiveRecord(sessionId: string): TurnNotificationRecord | undefined;
  isSilenced(sessionId: string, event?: Pick<AgentEvent, 'turnOrigin' | 'agentMeta' | 'sessionTurnGeneration'>): boolean;
  getInflightSilentToken(sessionId: string): string | null;
  hasQuietArchivePending(sessionId: string): boolean;
  settleTurn(sessionId: string, outcome: 'done' | 'error' | 'aborted', generation?: number): SettledTurnNotification;
  cancelDeferredQuietArchive(sessionId: string): void;
  clearSession(sessionId: string, options?: { preserveDeferredQuietArchive?: boolean }): void;
  clearAll(): void;
  subscribe(listener: (event: TurnNotificationChangeEvent) => void): () => void;
}

export interface TurnNotificationRegistryOptions {
  pendingQueue?: (sessionId: string) => readonly Pick<AgentInputQueuedMessage, 'clientId' | 'silent' | 'origin' | 'orcaReportDelivery'>[];
  createToken?: () => string;
  isProjectKeyMuted?: (projectKey: string) => boolean;
}

function isTrustedOrcaWorkerReport(
  item: Pick<AgentInputQueuedMessage, 'origin' | 'orcaReportDelivery'>,
): boolean {
  const senderSessionId = item.origin?.kind === 'orca' ? item.origin.senderSessionId : undefined;
  const workerId = item.orcaReportDelivery?.workerId;
  return typeof senderSessionId === 'string' && senderSessionId.length > 0
    && typeof workerId === 'string' && workerId.length > 0;
}

export function createTurnNotificationRegistry(
  optionsOrCreateToken?: TurnNotificationRegistryOptions | (() => string),
): TurnNotificationRegistry {
  const createToken =
    typeof optionsOrCreateToken === 'function'
      ? optionsOrCreateToken
      : (optionsOrCreateToken?.createToken ?? (() => `silent-turn:${randomUUID()}`));
  const isProjectKeyMuted =
    typeof optionsOrCreateToken === 'object' ? optionsOrCreateToken?.isProjectKeyMuted : undefined;
  const pendingQueue = typeof optionsOrCreateToken === 'object' ? optionsOrCreateToken.pendingQueue : undefined;
  const continuations = new Map<string, QuietArchiveContinuation>();
  const records = new Map<string, TurnNotificationRecord>();
  const listeners = new Set<(event: TurnNotificationChangeEvent) => void>();

  const resolveMode = (record: TurnNotificationRecord): TurnNotificationMode => {
    if (record.explicitOverride !== undefined) return record.explicitOverride;
    if (record.projectKey && isProjectKeyMuted?.(record.projectKey) === true) return 'silent';
    return record.mode;
  };

  const emit = (event: TurnNotificationChangeEvent): void => {
    for (const listener of listeners) {
      try {
        listener(event);
      } catch {
      }
    }
  };

  return {
    beginTurn(sessionId, input) {
      const existing = records.get(sessionId);
      if (input.preserveExistingForAutoResume && existing) {
        const preserved: TurnNotificationRecord = {
          ...existing,
          ...(input.clientId !== undefined ? { clientId: input.clientId } : {}),
          ...(input.turnGeneration !== undefined ? { turnGeneration: input.turnGeneration } : {}),
          ...(input.projectKey !== undefined ? { projectKey: input.projectKey } : {}),
        };
        records.set(sessionId, preserved);
        return preserved;
      }
      const next = continuations.get(sessionId);
      continuations.delete(sessionId);
      const { queuedInput } = input;
      const origin = queuedInput?.origin;
      const request = queuedInput?.autoReviewUserText;
      const presetSilent = input.mode === 'silent' && input.presetSilent;
      const ordinaryHandoff = presetSilent && origin?.kind === 'session' &&
        !origin.pluginReply && !origin.groupRequest && !origin.groupThread &&
        !queuedInput?.sourcePlugin && !queuedInput?.botTaskCoordination &&
        !queuedInput?.autoResume && (request === undefined || (typeof request === 'object' && request?.kind === 'agent-request'));
      const workerReport = origin?.kind === 'orca' && queuedInput?.orcaReportDelivery !== undefined;
      let quietArchive = input.quietArchive;
      if (!quietArchive && next?.kind === 'collaboration' && next.confirmed && (ordinaryHandoff || workerReport)) {
        continuations.set(sessionId, { ...next });
        if (ordinaryHandoff) quietArchive = next.policy;
      } else if (!quietArchive && next?.kind === 'scheduler' && presetSilent && next.clientId === input.clientId) {
        quietArchive = next.policy;
      }
      const canDeferQuietArchive = ordinaryHandoff && quietArchive?.createdForSilentDispatch &&
        quietArchive.priorArchivedAt == null;
      if (quietArchive?.userActionsUnchanged && !canDeferQuietArchive) quietArchive = undefined;
      const wasSilent = existing ? resolveMode(existing) === 'silent' : false;
      const projectKey = input.projectKey !== undefined ? input.projectKey : existing?.projectKey;
      const record: TurnNotificationRecord = {
        sessionId,
        mode: input.mode,
        ...(input.mode === 'silent' ? { explicitOverride: 'silent' as const } : {}),
        ...(projectKey !== undefined ? { projectKey } : {}),
        presetSilent: input.presetSilent === true,
        turnToken: createToken(),
        ...(input.clientId !== undefined ? { clientId: input.clientId } : {}),
        ...(input.turnGeneration !== undefined ? { turnGeneration: input.turnGeneration } : {}),
        ...(quietArchive ? { quietArchive: { ...quietArchive } } : {}),
        ...(canDeferQuietArchive ? { canDeferQuietArchive: true } : {}),
      };
      records.set(sessionId, record);
      const nowSilent = resolveMode(record) === 'silent';
      if (nowSilent) {
        emit({ type: 'silenced', sessionId, turnToken: record.turnToken });
      } else if (wasSilent && existing) {
        emit({ type: 'notified', sessionId, turnToken: existing.turnToken });
      }
      return record;
    },

    bindTurnGeneration(sessionId, turnGeneration) {
      if (typeof turnGeneration !== 'number') return;
      const record = records.get(sessionId);
      if (!record) return;
      record.turnGeneration = turnGeneration;
    },

    bindProjectKey(sessionId, projectKey) {
      if (projectKey === undefined) return;
      const existing = records.get(sessionId);
      if (existing) {
        if (existing.projectKey === undefined) {
          existing.projectKey = projectKey;
        }
        return;
      }
      if (!projectKey) return;
      const created: TurnNotificationRecord = {
        sessionId,
        mode: 'notify',
        projectKey,
        presetSilent: false,
        turnToken: createToken(),
      };
      records.set(sessionId, created);
      if (resolveMode(created) === 'silent') {
        emit({ type: 'silenced', sessionId, turnToken: created.turnToken });
      }
    },

    setMode(sessionId, mode) {
      if (mode === 'notify') continuations.delete(sessionId);
      const existing = records.get(sessionId);
      if (existing) {
        const before = resolveMode(existing);
        existing.mode = mode;
        existing.explicitOverride = mode;
        if (mode === 'notify') {
          existing.quietArchive = undefined;
        }
        if (before !== mode) {
          emit({
            type: mode === 'silent' ? 'silenced' : 'notified',
            sessionId,
            turnToken: existing.turnToken,
          });
        }
        return existing;
      }
      const created: TurnNotificationRecord = {
        sessionId,
        mode,
        explicitOverride: mode,
        presetSilent: false,
        turnToken: createToken(),
      };
      records.set(sessionId, created);
      if (mode === 'silent') {
        emit({ type: 'silenced', sessionId, turnToken: created.turnToken });
      }
      return created;
    },

    onUserAction(sessionId) {
      continuations.delete(sessionId);
      const existing = records.get(sessionId);
      if (!existing) return;
      const wasSilent = resolveMode(existing) === 'silent';
      existing.mode = 'notify';
      existing.explicitOverride = undefined;
      existing.quietArchive = undefined;
      const stillSilent = resolveMode(existing) === 'silent';
      if (wasSilent && !stillSilent) {
        emit({ type: 'notified', sessionId, turnToken: existing.turnToken });
      }
    },

    noteUserInteraction(sessionId) {
      continuations.delete(sessionId);
      const record = records.get(sessionId);
      if (!record?.presetSilent) return false;
      record.quietArchive = undefined;
      return true;
    },

    getActiveRecord(sessionId) {
      return records.get(sessionId);
    },

    isSilenced(sessionId, event) {
      if (event && isEventMarkedSilentCompletion(event)) return true;
      const record = records.get(sessionId);
      if (!record || resolveMode(record) !== 'silent') return false;
      if (
        event?.sessionTurnGeneration !== undefined &&
        record.turnGeneration !== undefined &&
        record.turnGeneration !== null &&
        event.sessionTurnGeneration !== record.turnGeneration
      ) {
        return false;
      }
      return true;
    },

    getInflightSilentToken(sessionId) {
      const record = records.get(sessionId);
      return record && resolveMode(record) === 'silent' ? record.turnToken : null;
    },

    hasQuietArchivePending(sessionId) {
      const record = records.get(sessionId);
      return record !== undefined && resolveMode(record) === 'silent' && record.quietArchive !== undefined;
    },

    settleTurn(sessionId, outcome, generation) {
      const record = records.get(sessionId);
      if (!record || (generation !== undefined && record.turnGeneration != null && record.turnGeneration !== generation)) {
        return { silenced: false, presetSilent: false };
      }
      records.delete(sessionId);
      const silenced = outcome === 'done' && resolveMode(record) === 'silent';
      if (outcome !== 'done') continuations.delete(sessionId);
      const next = continuations.get(sessionId);
      const confirmed = next?.kind === 'collaboration' && next.confirmed;
      let quietArchive = silenced ? record.quietArchive : undefined;
      const queue = quietArchive && pendingQueue?.(sessionId);
      if (quietArchive && queue?.length) {
        if (!confirmed && !quietArchive.userActionsUnchanged && queue.every(item => item.silent && isIndependentSchedulerOrigin(item.origin))) {
          continuations.set(sessionId, { kind: 'scheduler', clientId: queue[0].clientId, policy: quietArchive });
        } else if (!confirmed && record.canDeferQuietArchive && queue.every(isTrustedOrcaWorkerReport)) {
          continuations.set(sessionId, { kind: 'collaboration', confirmed: true, policy: quietArchive });
        }
        quietArchive = undefined;
      }
      let quietArchiveAttempt: QuietArchiveAttempt | undefined;
      if (quietArchive && record.canDeferQuietArchive) {
        const candidate = { kind: 'collaboration' as const, confirmed, policy: quietArchive };
        continuations.set(sessionId, candidate);
        const isCurrent = () => continuations.get(sessionId) === candidate;
        quietArchiveAttempt = {
          afterCollaboration: confirmed,
          ...(quietArchive.userActionsUnchanged ? { userActionsUnchanged: quietArchive.userActionsUnchanged } : {}),
          isCurrent,
          finish(result) {
            if (!isCurrent()) return;
            if (result === 'collaboration') candidate.confirmed = true;
            else if (result === 'archived' || !candidate.confirmed) continuations.delete(sessionId);
          },
        };
      }
      emit({ type: 'settled', sessionId, turnToken: record.turnToken, silenced });
      return {
        silenced,
        presetSilent: record.presetSilent,
        turnToken: record.turnToken,
        ...(quietArchive ? { quietArchive } : {}),
        ...(quietArchiveAttempt ? { quietArchiveAttempt } : {}),
      };
    },

    cancelDeferredQuietArchive(sessionId) {
      if (continuations.get(sessionId)?.kind === 'collaboration') continuations.delete(sessionId);
      const record = records.get(sessionId);
      if (record?.canDeferQuietArchive) record.quietArchive = undefined;
    },

    clearSession(sessionId, options) {
      const next = continuations.get(sessionId);
      if (options?.preserveDeferredQuietArchive && next?.kind === 'collaboration' && next.confirmed) {
        continuations.set(sessionId, { ...next });
      } else {
        continuations.delete(sessionId);
      }
      const record = records.get(sessionId);
      if (!record) return;
      records.delete(sessionId);
      emit({ type: 'settled', sessionId, turnToken: record.turnToken, silenced: false });
    },

    clearAll() {
      continuations.clear();
      const prev = [...records.values()];
      records.clear();
      for (const record of prev) {
        emit({ type: 'settled', sessionId: record.sessionId, turnToken: record.turnToken, silenced: false });
      }
    },

    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

export function isEventMarkedSilentCompletion(
  event: Pick<AgentEvent, 'turnOrigin' | 'agentMeta'> | undefined,
): boolean {
  if (!event || event.agentMeta?.turnInboxPolicy === 'notify') return false;
  return event.agentMeta?.silentCompletion === true || isSilencedSchedulerTurn(event.turnOrigin);
}

export function isPresetSilentTurn(
  registry: Partial<Pick<TurnNotificationRegistry, 'getActiveRecord'>> | null | undefined,
  sessionId: string,
  event?: Pick<AgentEvent, 'turnOrigin' | 'sessionTurnGeneration'>,
): boolean {
  if (event && isSilencedSchedulerTurn(event.turnOrigin)) return true;
  const record = registry?.getActiveRecord?.(sessionId);
  if (!record || !record.presetSilent) return false;
  if (
    event?.sessionTurnGeneration !== undefined &&
    record.turnGeneration !== undefined &&
    record.turnGeneration !== null &&
    event.sessionTurnGeneration !== record.turnGeneration
  ) {
    return false;
  }
  return true;
}

let turnSilenceProbe: ((sessionId: string) => boolean) | null = null;

export function setTurnSilenceProbe(probe: ((sessionId: string) => boolean) | null): void {
  turnSilenceProbe = probe;
}

export function isTurnSilencedByProbe(sessionId: string): boolean {
  return turnSilenceProbe?.(sessionId) === true;
}

export function isSilencedTurnEvent(
  sessionId: string,
  event: Pick<AgentEvent, 'turnOrigin' | 'agentMeta'> | undefined,
): boolean {
  const captured = event && completionSilenceByEvent.get(event);
  if (captured !== undefined) return captured;
  if (event?.agentMeta?.turnInboxPolicy === 'notify') return false;
  return isEventMarkedSilentCompletion(event) || isTurnSilencedByProbe(sessionId);
}

export function buildSilentTurnWireNote(
  hint?: Pick<MessageSourceSendToSessionHint, 'agentKind'>,
): string {
  const notifyCall = hint?.agentKind === 'pi'
    ? 'cindy_mcp_call_tool，server="cindy_helper"，tool="call_tool"，args={"name":"notify_current_turn","args":{}}'
    : 'cindy_helper 的 call_tool({ name: "notify_current_turn", args: {} })';
  return (
    '[静默轮次] 本轮默认静默：正常完成后不通知用户、不产生未读提醒，也不会把本任务放入收件箱「待处理」' +
    '（对话记录仍保留）。若确认本轮有需要用户关注或处理的结果，请调用 ' +
    `${notifyCall} 主动恢复提醒；出错或需要用户交互时仍会自动提醒。`
  );
}
