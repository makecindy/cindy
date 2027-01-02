import type { createMessage as createDbMessageType } from '../localDb/ipc/messages.js';
import { isAutomaticInputOriginKind } from '../../shared/agentInputQueue.js';
import { findLatestAssistantTranscriptUuid } from './latestAssistantTranscriptUuid.js';
import { isAutoResumeUserMessage } from './interruptedTurnAutoResume.js';
import type { AutoResumeBookkeeping } from './autoResumeBookkeeping.js';
import type { InterruptedTurnAutoResumeGuard } from './interruptedTurnAutoResume.js';
import type { SilentStopAutoResumeGuard } from './silentStopAutoResume.js';

type CreateDbMessage = typeof createDbMessageType;
export type UserMessageDurableWriteOptions = NonNullable<Parameters<CreateDbMessage>[2]> & {
  ownReconnectRecoverySignal?: AbortSignal;
  skipTurnLifecycle?: true;
};
export type UserMessageDurableWrite = (
  sessionId: Parameters<CreateDbMessage>[0],
  message: Parameters<CreateDbMessage>[1],
  opts?: UserMessageDurableWriteOptions,
) => ReturnType<CreateDbMessage>;
type DurableWriteOwnerScope = NonNullable<Parameters<CreateDbMessage>[2]>['broadcastOwnerScope'];

export interface UserMessageDurableWritePorts {
  autoResumeBookkeeping: Pick<AutoResumeBookkeeping, 'registerPendingOutcome' | 'releasePendingOutcome'>;
  silentStopAutoResumeGuard: Pick<SilentStopAutoResumeGuard, 'noteUserSend'>;
  interruptedTurnAutoResumeGuard: Pick<InterruptedTurnAutoResumeGuard, 'noteUserSend' | 'noteAutomaticTurn'>;
  usageLimitAutoResume: { noteUserAction(sessionId: string): void };
  startFallbackTurn(sessionId: string): void;
  getProviderGroupService(): {
    noteUserAction(
      sessionId: string,
      ownReconnectRecoverySignal?: AbortSignal,
      options?: { preserveModelUnavailable?: boolean },
    ): void;
  } | null | undefined;
  enqueueDurableWrite<T>(label: string, write: (ownerScope: DurableWriteOwnerScope) => Promise<T>): Promise<T>;
  getLastAssistantTranscriptUuid(sessionId: string): string | undefined;
  getSessionDbAgentKind(sessionId: string): Parameters<CreateDbMessage>[1]['agentKind'] | undefined;
  createDbMessage: CreateDbMessage;
}

export function autoResumeAttemptTokenFromAgentMeta(agentMeta: unknown): number | null {
  if (!agentMeta || typeof agentMeta !== 'object') return null;
  const info = (agentMeta as { autoResumeInfo?: unknown }).autoResumeInfo;
  if (!info || typeof info !== 'object') return null;
  const value = (info as { sessionTotal?: unknown }).sessionTotal;
  return typeof value === 'number' ? value : null;
}

export function createUserMessageDurableWrite({
  autoResumeBookkeeping, silentStopAutoResumeGuard, interruptedTurnAutoResumeGuard, usageLimitAutoResume, startFallbackTurn,
  getProviderGroupService, enqueueDurableWrite, getLastAssistantTranscriptUuid, getSessionDbAgentKind, createDbMessage,
}: UserMessageDurableWritePorts): UserMessageDurableWrite {
  return async (sessionId, message, { ownReconnectRecoverySignal, skipTurnLifecycle, ...opts } = {}) => {
    if (!skipTurnLifecycle) {
      if (isAutoResumeUserMessage(message.agentMeta)) {
        const attemptToken = autoResumeAttemptTokenFromAgentMeta(message.agentMeta);
        if (attemptToken !== null) {
          autoResumeBookkeeping.registerPendingOutcome(sessionId, attemptToken, message.clientId);
        }
      } else {
        const origin =
          message.agentMeta && typeof message.agentMeta === 'object'
            ? (message.agentMeta as { origin?: unknown }).origin
            : undefined;
        const originKind =
          origin && typeof origin === 'object' ? (origin as { kind?: unknown }).kind : undefined;
        const isAutomaticPrompt = isAutomaticInputOriginKind(originKind);
        startFallbackTurn(sessionId);
        silentStopAutoResumeGuard.noteUserSend(sessionId);
        if (isAutomaticPrompt) {
          interruptedTurnAutoResumeGuard.noteAutomaticTurn(sessionId);
        } else {
          interruptedTurnAutoResumeGuard.noteUserSend(sessionId);
          usageLimitAutoResume.noteUserAction(sessionId);
          getProviderGroupService()?.noteUserAction(sessionId, ownReconnectRecoverySignal, { preserveModelUnavailable: true });
        }
      }
    }
    const releasePendingOutcomeOnFailure = () => {
      if (skipTurnLifecycle || !isAutoResumeUserMessage(message.agentMeta)) return;
      const attemptToken = autoResumeAttemptTokenFromAgentMeta(message.agentMeta);
      if (attemptToken !== null) {
        autoResumeBookkeeping.releasePendingOutcome(sessionId, attemptToken, message.clientId);
      }
    };
    try {
      return await enqueueDurableWrite(`user:${sessionId}:${message.clientId}`, async (ownerScope) => {
        const hasTranscriptParent =
          typeof message.agentMeta?.transcriptParentUuid === 'string' &&
          message.agentMeta.transcriptParentUuid.length > 0;
        const transcriptParentUuid = hasTranscriptParent || skipTurnLifecycle
          ? undefined
          : getLastAssistantTranscriptUuid(sessionId)
            ?? await Promise.resolve().then(() => findLatestAssistantTranscriptUuid(sessionId)).catch(() => undefined);
        const enrichedMessage =
          transcriptParentUuid && !hasTranscriptParent
            ? { ...message, agentMeta: { ...message.agentMeta, transcriptParentUuid } }
            : message;
        const agentKind = getSessionDbAgentKind(sessionId);
        const scopedOpts = {
          ...opts,
          broadcastOwnerScope: ownerScope,
        };
        return createDbMessage(
          sessionId,
          agentKind ? { ...enrichedMessage, agentKind } : enrichedMessage,
          scopedOpts,
        );
      });
    } catch (err) {
      releasePendingOutcomeOnFailure();
      throw err;
    }
  };
}
