import type { NativeToolMedia } from '@cindy/maker-shared/tool-process-media';
import type { Session } from '@cindy/maker-core';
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
  let persistedOnly = false;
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
  if (event.type === 'text') {
    const td = event.data as { text?: unknown; isFinal?: unknown; isFullText?: unknown } | null;
    // A Host runtime-recovery notice (#4349) is not the worker's reply: it is
    // persisted and broadcast like any assistant text below, but must never be
    // captured as an Orca worker result. Otherwise an error terminal that lacks
    // finalText could fall back to the localized recovery prompt as the "result".
    if (typeof td?.text === 'string' && event.runtimeRecovery !== true) {
      deps.orcaTeamServiceForEvents?.captureWorkerText(session.id, td.text, {
        isFinal: td.isFinal === true,
      });
    }
    const textPhase = (event.data as { phase?: unknown } | null)?.phase;
    // Only a finished public assistant block can leave the task. The input snapshot
    // comes from the coordinator before it applies steering or advances the queue.
    const pluginProgress = progressEligible && td?.isFinal === true
      && ((event.source === 'codex' && textPhase === 'commentary' && td.isFullText === true)
        || (event.source === 'claude-code' && eventAgentMeta?.stopReason === 'tool_use')
        || (event.source === 'pi' && eventAgentMeta?.stopReason === 'toolUse'));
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
    );
    if (persistId) {
      const hasVisibleText = typeof td?.text === 'string' && td.text.trim().length > 0;
      const claudeExplicitNonToolStop =
        event.source === 'claude-code'
        && typeof eventAgentMeta?.stopReason === 'string'
        && eventAgentMeta.stopReason !== 'tool_use';
      // ACP flushes an earlier segment on messageId switch or idle timeout before starting
      // a new segment: promote that prior segment once new visible text arrives.
      if (session.agentKind === 'acp' && progressEligible && hasVisibleText) {
        deps.persistence.promotePluginProgress?.(session.id, progressInput, persistId);
      }
      // Claude Code's live stream emits per-block assistant events with stop_reason=null,
      // and ACP flushes segments without a stop_reason. Track eligible foreground text so
      // the next mid-turn continuation boundary promotes it without mislabeling final replies.
      if (!progressEligible || pluginProgress || !deferredProgressEngine || claudeExplicitNonToolStop) {
        deps.persistence.notePluginProgressCandidate?.(session.id, persistId, null);
      } else if (hasVisibleText) {
        deps.persistence.notePluginProgressCandidate?.(session.id, persistId, progressInput);
      }
    }
    // Codex commentary carries a complete item snapshot. Keep Claude's block
    // confirmations buffered until tool_use so later blocks cannot be written twice.
    // A late Codex snapshot must not flush a newer streaming answer.
    if (pluginProgress && event.source === 'codex' && persistId &&
        deps.persistence.getSessionTextSnapshot(session.id)?.persistId === persistId) {
      flushAssistantBlock(session.id, eventAgentMeta);
    }
    // Pi message_end and ACP segment flushes (AcpUpdateTranslator.flushText,
    // fired before thinking, tool updates, messageId changes, steering,
    // background idle, or prompt end) each carry an authoritative whole
    // assistant segment and reset the translator buffer. Commit the calibrated
    // block now so a later segment in the same turn cannot reuse and overwrite
    // it in memory, and background segments (which have no done) are durable.
    // This closes only the text block; turn completion/usage still waits for done.
    if (
      (event.source === 'pi' || session.agentKind === 'acp')
      && td?.isFinal === true
      && td.isFullText === true
    ) {
      flushAssistantBlock(session.id, eventAgentMeta);
    }
  } else if (event.type === 'tool_use') {
    // tool_use 边界:先 flush 在飞 assistant(保证 assistant 行先于其 tool_use 入队
    // 落库),再落 tool_use 本身,拿回 persistId 盖进 payload。两者都只入队、不阻塞。
    const data = event.data as { toolUseId?: unknown; toolName?: unknown; input?: unknown; acpInputPatch?: unknown };
    const acpTool = session.agentKind === 'acp';
    persistedOnly = acpTool && data.acpInputPatch === true;
    if (!persistedOnly && event.turnScope !== 'background') {
      if (progressEligible && deferredProgressEngine) {
        deps.persistence.promotePluginProgress?.(session.id, progressInput);
      }
      flushAssistantBlock(session.id, eventAgentMeta);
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
  } else if (event.type === 'tool_result_full') {
    const r = onToolResultFullEvent(
      session.id,
      event.data as { toolUseId?: unknown; fullText?: unknown; isError?: unknown },
      eventAgentMeta,
      event.turnScope === 'background' ? 'background' : 'turn',
    );
    persistId = r?.persistId;
    resolvedContent = r?.content;
    const processMedia = (event.data as { processMedia?: NativeToolMedia[] }).processMedia;
    if (r && Array.isArray(processMedia) && processMedia.length) {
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
    // ACP flushes an in-turn assistant segment right before starting a new thinking
    // block for the next reasoning/tool step; promote it immediately so plugins do not
    // wait through a long thinking block to relay progress.
    if (session.agentKind === 'acp' && progressEligible) {
      deps.persistence.promotePluginProgress?.(session.id, progressInput);
    }
    // thinking final/redacted 落库收口 main;clientId=blockId(renderer 同源),无需
    // persistId 回传。start/delta 不落库。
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
  }
  if (event.type === 'agent_task_update') {
    onAgentTaskUpdateEvent(session.id, event.data);
    // Subagent workspace is an observer only: normalize the existing
    // harness event into Cindy's durable record on the same FIFO as chat
    // messages. No launch/control path or provider payload is modified.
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
  return { persistId, resolvedContent, ...(persistedOnly ? { persistedOnly: true } : {}) };
}

export type SessionStreamResult = ReturnType<typeof persistSessionStreamEventCore>;
