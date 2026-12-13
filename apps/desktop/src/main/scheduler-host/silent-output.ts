import type { AgentEvent, SendOrigin } from '@cindy/maker-core';
import type { Schedule } from '@cindy/maker-scheduler';
import { BOT_GROUP_NO_REPLY_SENTINEL, isBotGroupNoReplyPrefix } from '../../shared/botGroupChat.js';
import { isTurnContinuationBoundaryEvent } from '@cindy/maker-shared/turn-continuation';
import { isSuccessfulAssistantReplyDoneData } from '../cindy-brain/assistantReplyHook.js';

let silencedRunProbe: ((runId: string) => boolean) | null = null;

export function setSilencedRunProbe(probe: ((runId: string) => boolean) | null): void {
  silencedRunProbe = probe;
}

export function isSilencedSchedulerTurn(origin: SendOrigin | undefined): boolean {
  return (
    origin?.kind === 'scheduler' &&
    typeof origin.runId === 'string' &&
    silencedRunProbe?.(origin.runId) === true
  );
}

export function hidesScheduledTranscript(
  schedule: Pick<Schedule, 'source' | 'silentWhenIdle'> & Partial<Pick<Schedule, 'id'>>,
): boolean {
  return schedule.source === 'bot' && schedule.silentWhenIdle === true && !schedule.id?.startsWith('routine-');
}

const quietRuns = new Map<string, string>();
const visibleRuns = new Set<string>();

export function beginQuietScheduledOutput(scheduleId: string, runId: string): () => void {
  quietRuns.set(runId, scheduleId);
  return () => {
    if (quietRuns.get(runId) === scheduleId) quietRuns.delete(runId);
    visibleRuns.delete(runId);
  };
}

export function revealScheduledOutput(origin: SendOrigin | undefined): void {
  if (origin?.kind === 'scheduler' && origin.runId
    && quietRuns.get(origin.runId) === origin.scheduleId) visibleRuns.add(origin.runId);
}

export function hasVisibleScheduledOutput(runId: string): boolean {
  return visibleRuns.has(runId);
}

export function isQuietScheduledOutput(event: AgentEvent): boolean {
  const origin = event.turnOrigin;
  return (
    origin?.kind === 'scheduler' &&
    typeof origin.runId === 'string' &&
    !visibleRuns.has(origin.runId) &&
    quietRuns.get(origin.runId) === origin.scheduleId
  );
}

export function projectQuietScheduledOutput(event: AgentEvent): AgentEvent | null {
  if (!isQuietScheduledOutput(event)) return event;
  switch (event.type) {
    case 'text':
    case 'thinking':
    case 'tool_use':
    case 'tool_result':
    case 'tool_result_full':
    case 'image':
    case 'agent_task_update':
      return null;
    case 'done': {
      const data = event.data && typeof event.data === 'object' ? event.data : {};
      return { ...event, data: { ...data, result: '', finalText: '' } };
    }
    default:
      return event;
  }
}

interface GroupOutput {
  scheduleId: string;
  pending?: AgentEvent;
  messageId?: string;
  visible?: boolean;
  marker?: boolean;
  visibleCodexDrafts?: Set<string>;
}

const groupOutputs = new Map<string, GroupOutput>();

export function beginScheduledGroupOutput(scheduleId: string, runId: string): () => void {
  const output = { scheduleId };
  groupOutputs.set(runId, output);
  return () => {
    if (groupOutputs.get(runId) === output) groupOutputs.delete(runId);
  };
}

export function projectScheduledGroupOutput(event: AgentEvent, flush: (pending: AgentEvent) => void): AgentEvent | null {
  const origin = event.turnOrigin;
  if (origin?.kind !== 'scheduler' || !origin.runId || event.turnScope === 'background'
    || event.agentMeta?.parentUuid || event.standaloneText || event.runtimeRecovery || event.hostProjection) return event;
  const output = groupOutputs.get(origin.runId);
  if (!output || output.scheduleId !== origin.scheduleId) return event;
  const data = event.data as Record<string, unknown> | null;
  const pending = output.pending;
  const prefix = (pending?.data as { text?: string } | undefined)?.text ?? '';
  const boundary = () => {
    output.pending = undefined;
    output.visible = false;
    output.marker = false;
    if (pending && prefix.trim() !== BOT_GROUP_NO_REPLY_SENTINEL) flush(pending);
  };
  if (event.type === 'text' && typeof data?.text === 'string') {
    const messageId = typeof data.agentMessageId === 'string' ? data.agentMessageId : undefined;
    const changed = messageId && output.messageId && output.messageId !== messageId;
    if (changed) boundary();
    output.messageId = messageId;
    const final = data.isFinal === true;
    const text = final || changed || data.isFullText === true ? data.text : prefix + data.text;
    const candidate = (!output.visible || final || data.isFullText === true)
      && data.phase !== 'commentary' && isBotGroupNoReplyPrefix(text);
    output.pending = undefined;
    output.marker = candidate && text.trim() === BOT_GROUP_NO_REPLY_SENTINEL;
    output.visible = !final && !candidate;
    const next = text === data.text ? event : { ...event, data: { ...data, text } };
    if (candidate && !final) {
      output.pending = next;
      return null;
    }
    if (event.source === 'codex' && messageId) {
      if (final) {
        const draftWasVisible = output.visibleCodexDrafts?.delete(messageId);
        if (output.marker && draftWasVisible && data.isFullText === true) {
          return { ...event, data: { ...data, text: '' } };
        }
      } else {
        (output.visibleCodexDrafts ??= new Set()).add(messageId);
      }
    }
    return output.marker ? null : next;
  }
  if (event.type === 'done') {
    const result = typeof data?.result === 'string' ? data.result : data?.finalText;
    const marker = typeof result === 'string' ? result.trim() === BOT_GROUP_NO_REPLY_SENTINEL : output.marker;
    boundary();
    output.visibleCodexDrafts?.clear();
    const status = (data?.raw as { status?: unknown } | undefined)?.status;
    const failed = event.source === 'codex' && (status === 'failed' || status === 'cancelled' || status === 'interrupted');
    if (marker && !failed && isSuccessfulAssistantReplyDoneData(data) && data?.cancelled !== true
      && data?.status !== 'aborted' && !data?.silentStop && !isTurnContinuationBoundaryEvent(event)) {
      return { ...event, data: { ...data, result: '', finalText: '' },
        agentMeta: { ...event.agentMeta, silentCompletion: true } };
    }
  } else if (event.type === 'status' && data?.isRunning === false && output.marker) {
    return { ...event, agentMeta: { ...event.agentMeta, silentCompletion: true } };
  } else if (event.type === 'tool_use' || event.type === 'error') {
    boundary();
  }
  return event;
}
