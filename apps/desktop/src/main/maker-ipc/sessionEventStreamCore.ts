import type { NativeToolMedia } from '@cindy/maker-shared/tool-process-media';
import type { AgentEvent, Session, UserMessageEventData } from '@cindy/maker-core';
import { commandImageItems } from '../cindy-media/commandImagePaths.js';
import { persistSubagentTaskUpdate } from '../localDb/subagentRuns.js';
import type { broadcastSubagentRunsChanged } from '../localDb/ipc/subagentRuns.js';
import {
  captureSubagentObservationGeneration,
  enqueueSubagentObservationWrite,
} from '../subagentObservationRewindFence.js';

import { createLogger } from '../logger.js';
import type { createMessagePersistence } from '../messagePersistBroadcaster.js';
import { isTerminalTurnErrorEvent } from './sessionTurnActivityTracker.js';
import { type OrcaTeamService } from './orcaTeamService.js';
import type { PreparedSessionEvent } from './sessionEventPreparation.js';
export interface PersistSessionStreamEventDeps {
  readonly orcaTeamServiceForEvents: Pick<OrcaTeamService, 'captureWorkerText'> | null;
  readonly log: Pick<ReturnType<typeof createLogger>, 'warn'>;
}

export function isFullAssistantTextBoundary(
  agentKind: Session['agentKind'],
  event: Pick<AgentEvent, 'source' | 'data'>,
): boolean {
  const text = event.data as { isFinal?: unknown; isFullText?: unknown } | null;
  return text?.isFinal === true && text.isFullText === true
    && (event.source === 'pi' || agentKind === 'acp');
}

export function persistSessionStreamEventCore(
  deps: PersistSessionStreamEventDeps & {
    persistence: ReturnType<typeof createMessagePersistence>;
    broadcastSubagentRunsChanged: typeof broadcastSubagentRunsChanged;
  },
  session: Session,
  prepared: Pick<PreparedSessionEvent, 'event' | 'eventAgentMeta'> & Partial<Pick<PreparedSessionEvent, 'groupLaneInputClientId'>>,
) {
  const {
    enqueueDurableWrite,
    flushAssistantBlock,
    onAssistantTextEvent,
    onAssistantAttemptFailure,
    onAssistantSamplingAccepted,
    onAgentTaskUpdateEvent,
    onThinkingEvent,
    onToolResultEvent,
    onToolResultFullEvent,
    persistToolProcessMedia,
    onToolUseEvent,
  } = deps.persistence;
  const { broadcastSubagentRunsChanged } = deps;
  const { event, eventAgentMeta } = prepared;
  const progressInput = prepared.groupLaneInputClientId ?? '';
  const progressEligible = progressInput.startsWith('plugin-task:')
    && event.turnScope !== 'background' && !event.runtimeRecovery && !eventAgentMeta?.parentUuid
    && !eventAgentMeta?.botPrivateReply && !eventAgentMeta?.botTaskCoordination;
  const deferredProgressEngine = event.source === 'claude-code' || session.agentKind === 'acp';
  let persistId: string | undefined;
  let resolvedContent: string | undefined;
  let toolResultIsError: boolean | undefined;
  let persistedOnly = false;
  if (event.type === 'error' && event.source === 'pi' && event.turnScope !== 'background'
      && isTerminalTurnErrorEvent(event)) {
    const ids = (event.data as { unconfirmedToolUseIds?: unknown })?.unconfirmedToolUseIds;
    if (Array.isArray(ids)) {
      deps.persistence.markPiToolResultsUnconfirmed(
        session.id,
        ids.filter((id): id is string => typeof id === 'string' && id.length > 0),
      );
    }
  }
  if (
    event.source === 'codex' &&
    event.turnScope !== 'background' &&
    (event.type === 'error' || event.type === 'done')
  ) {
    onAssistantAttemptFailure(session.id, event.data);
  }
  if (event.source === 'codex' && event.turnScope !== 'background') {
    const accepted = (
      event.data as { assistantSamplingAccepted?: { agentMessageIds?: unknown } } | null
    )?.assistantSamplingAccepted?.agentMessageIds;
    if (
      (event.type === 'tool_result_full' || event.type === 'tool_result') &&
      Array.isArray(accepted) &&
      accepted.every((id) => typeof id === 'string')
    ) {
      onAssistantSamplingAccepted(session.id, accepted);
    } else if (
      event.type === 'done' ||
      (event.type === 'error' && isTerminalTurnErrorEvent(event))
    ) {
      onAssistantSamplingAccepted(session.id);
    }
  }
  if (event.type === 'user_message') {
    persistedOnly = true;
    deps.persistence.onEngineUserMessage(session.id, event.data as UserMessageEventData);
  } else if (event.type === 'text') {
    const td = event.data as { text?: unknown; isFinal?: unknown; isFullText?: unknown } | null;
    if (typeof td?.text === 'string' && event.runtimeRecovery !== true) {
      deps.orcaTeamServiceForEvents?.captureWorkerText(session.id, td.text, {
        isFinal: td.isFinal === true,
      });
    }
    const textPhase = (event.data as { phase?: unknown } | null)?.phase;
    const pluginProgress = progressEligible && td?.isFinal === true
      && ((event.source === 'codex' && textPhase === 'commentary' && td.isFullText === true)
        || (event.source === 'claude-code' && eventAgentMeta?.stopReason === 'tool_use')
        || (event.source === 'pi' && eventAgentMeta?.stopReason === 'toolUse'));
    const claudeExplicitNonToolStop = event.source === 'claude-code'
      && typeof eventAgentMeta?.stopReason === 'string'
      && eventAgentMeta.stopReason !== 'tool_use';
    const deferredProgressInputId = progressEligible && !pluginProgress && deferredProgressEngine && !claudeExplicitNonToolStop
      ? progressInput : undefined;
    persistId = onAssistantTextEvent(
      session.id,
      event.data as {
        text?: unknown;
        isFinal?: unknown;
        isFullText?: unknown;
        agentMessageId?: unknown;
      },
      pluginProgress ? { ...eventAgentMeta, pluginProgressInputId: progressInput } : eventAgentMeta,
      event.turnScope,
      ...(deferredProgressInputId ? [deferredProgressInputId] as const : [] as const),
    );
    if (pluginProgress && event.source === 'codex' && persistId &&
        deps.persistence.getSessionTextSnapshot(session.id, eventAgentMeta)?.persistId === persistId) {
      flushAssistantBlock(session.id, eventAgentMeta, 'stream');
    }
    if (isFullAssistantTextBoundary(session.agentKind, event)
      && (event.source === 'pi' || (persistId && deps.persistence.getSessionTextSnapshot(session.id, eventAgentMeta)?.persistId === persistId))) {
      flushAssistantBlock(session.id, eventAgentMeta, 'stream');
    }
  } else if (event.type === 'tool_use') {
    const data = event.data as { toolUseId?: unknown; toolName?: unknown; input?: unknown; acpInputPatch?: unknown };
    const acpTool = session.agentKind === 'acp';
    persistedOnly = acpTool && data.acpInputPatch === true;
    if (!persistedOnly && event.turnScope !== 'background') {
      if (progressEligible && deferredProgressEngine) {
        deps.persistence.promotePluginProgress?.(session.id, progressInput);
      }
      flushAssistantBlock(session.id, eventAgentMeta, 'stream');
    }
    persistId = onToolUseEvent(
      session.id,
      data,
      eventAgentMeta,
      event.turnScope === 'background' ? 'background' : 'turn',
      event.backgroundTurnStartedAt,
      event.turnAttemptToken,
      acpTool,
    );
  } else if (event.type === 'tool_result') {
    const r = onToolResultEvent(
      session.id,
      event.data as { summary?: unknown; toolUseIds?: unknown },
      eventAgentMeta,
      event.turnScope === 'background' ? 'background' : 'turn',
    );
    persistId = r?.persistId;
    resolvedContent = r?.content;
    toolResultIsError = r?.toolResultIsError;
  } else if (event.type === 'tool_result_full') {
    const r = onToolResultFullEvent(
      session.id,
      event.data as { toolUseId?: unknown; fullText?: unknown; isError?: unknown },
      eventAgentMeta,
      event.turnScope === 'background' ? 'background' : 'turn',
    );
    persistId = r?.persistId;
    resolvedContent = r?.content;
    toolResultIsError = r?.toolResultIsError;
    const nativeMedia = (event.data as { processMedia?: NativeToolMedia[] }).processMedia;
    const processMedia = [
      ...(Array.isArray(nativeMedia) ? nativeMedia : []),
      ...(r?.commandImages && !session.remoteHostId ? commandImageItems(r.commandImages, session.workDir) : []),
    ];
    if (r && processMedia.length) {
      persistToolProcessMedia(
        session.id,
        r.persistId,
        r.content,
        processMedia,
        {
          workdir: session.workDir,
          remoteHostId: session.remoteHostId,
        },
        event.turnScope === 'background' ? 'background' : 'turn',
      );
    }
  } else if (event.type === 'thinking') {
    if (session.agentKind === 'acp' && progressEligible &&
      (event.data as { stage?: unknown } | null)?.stage === 'start') {
      deps.persistence.promotePluginProgress?.(session.id, progressInput);
    }
    onThinkingEvent(
      session.id,
      event.data as {
        stage?: unknown;
        blockId?: unknown;
        text?: unknown;
        durationMs?: unknown;
      },
      eventAgentMeta,
    );
  } else if (event.type === 'compact_boundary') {
    const scope = event.turnScope === 'background' ? 'background' : 'turn';
    if (scope !== 'background') {
      flushAssistantBlock(session.id, eventAgentMeta);
    }
    persistId = deps.persistence.onCompactBoundaryEvent?.(
      session.id,
      event.data,
      eventAgentMeta,
      scope,
    );
  }
  if (event.type === 'agent_task_update') {
    onAgentTaskUpdateEvent(session.id, event.data);
    const source =
      event.source === 'claude-code' || event.source === 'codex' || event.source === 'pi'
        ? event.source
        : undefined;
    const observedAt = Date.now();
    const generationStamp = captureSubagentObservationGeneration({
      sessionId: session.id,
      data: event.data,
      source,
    });
    if (generationStamp)
      void enqueueSubagentObservationWrite({
        sessionId: session.id,
        stamp: generationStamp,
        enqueue: () =>
          enqueueDurableWrite(`subagent_update:${session.id}`, async (ownerScope) => {
            const persisted = await persistSubagentTaskUpdate(
              session.id,
              event.data,
              source,
              observedAt,
            );
            if (persisted) {
              broadcastSubagentRunsChanged({ sessionId: session.id, ...persisted }, ownerScope);
            }
            return persisted;
          }),
      }).catch((error) => {
        deps.log.warn('Subagent workspace persistence failed', {
          sessionId: session.id,
          error: error instanceof Error ? error.message : String(error),
        });
      });
  }
  return {
    persistId,
    resolvedContent,
    ...(toolResultIsError !== undefined ? { toolResultIsError } : {}),
    ...(persistedOnly ? { persistedOnly: true } : {}),
  };
}

export type SessionStreamResult = ReturnType<typeof persistSessionStreamEventCore>;
