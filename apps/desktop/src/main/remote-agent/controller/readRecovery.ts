import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';

import { parseRemoteAgentPollResult, parseRemoteAgentStreamItem, type ProviderShareReceived } from '@cindy/device-link';
import { isTerminalAgentErrorEvent, type AgentEvent } from '@cindy/maker-core';
import { stripInternalWebCitations } from '@cindy/maker-shared/internal-citation';
import { isProductTurnDoneEvent } from '@cindy/maker-shared/turn-continuation';
import type { RemoteAgentInvoke } from './poller';
import type { RemoteEventProjection } from './eventProjection';

export const MAX_REMOTE_READ_PARTIAL_BYTES = 1024 * 1024;
const MAX_REMOTE_READ_TERMINAL_REPLY_CHARS = 8192;

export interface RemoteRunReadPosition {
  cursor: number;
  partialLine?: string | null;
}

export interface RemoteRunReadCheckpoint extends RemoteRunReadPosition {
  runId: string;
  nativeId: string;
  deviceId: string;
  target: string;
  shareIdentity?: string;
  readFailed?: true;
  readOutcome?: TerminalReadOutcome;
  assistant?: RecoveredAssistant;
  lastReplyClientId?: string;
  terminalReply?: string;
  terminalReplyHash?: string;
}

interface RecoveredAssistant {
  clientId: string;
  nativeId?: string;
}

export interface RecoveredRemoteEvent {
  offset: number;
  projectionIndex?: number;
  event: AgentEvent;
}

type PersistRemoteReadPage = (
  position: RemoteRunReadCheckpoint,
  events: readonly RecoveredRemoteEvent[],
) => Promise<RemoteRunReadCheckpoint>;

export interface RemoteRunResumePin extends RemoteRunReadCheckpoint {
  sessionId: string;
}

export const remoteRunResume = new AsyncLocalStorage<RemoteRunResumePin | undefined>();

const resumePins = new WeakMap<object, RemoteRunResumePin>();

export function bindRemoteRunResume(options: object, pin: RemoteRunResumePin): void {
  resumePins.set(options, pin);
}

export function readRemoteRunResume(options: object): RemoteRunResumePin | undefined {
  return resumePins.get(options);
}

export function remoteReadShareIdentity(share: ProviderShareReceived): string {
  return createHash('sha256').update(JSON.stringify([
    share.shareId, share.memberId, share.providerId, share.hostDeviceId, share.status,
  ])).digest('hex');
}

export function isRemoteRunReadCheckpoint(value: unknown): value is RemoteRunReadCheckpoint {
  if (!value || typeof value !== 'object') return false;
  const checkpoint = value as Partial<RemoteRunReadCheckpoint>;
  const assistant = checkpoint.assistant;
  return (checkpoint.readOutcome === undefined || ['completed', 'ended', 'failed', 'cancelled', 'invalid', 'unresolved-request'].includes(checkpoint.readOutcome))
    && (checkpoint.readFailed === undefined || checkpoint.readFailed === true)
    && (assistant === undefined || (!!assistant && typeof assistant.clientId === 'string'
      && assistant.clientId.length > 0 && assistant.clientId.length <= 128
      && (assistant.nativeId === undefined || (typeof assistant.nativeId === 'string' && assistant.nativeId.length <= 512))))
    && (checkpoint.lastReplyClientId === undefined || (typeof checkpoint.lastReplyClientId === 'string' &&
      checkpoint.lastReplyClientId.length > 0 && checkpoint.lastReplyClientId.length <= 128))
    && (checkpoint.terminalReply === undefined || (checkpoint.readOutcome === 'completed' &&
      typeof checkpoint.terminalReply === 'string' && checkpoint.terminalReply.length <= MAX_REMOTE_READ_TERMINAL_REPLY_CHARS))
    && (checkpoint.terminalReplyHash === undefined || (checkpoint.terminalReply?.length === MAX_REMOTE_READ_TERMINAL_REPLY_CHARS &&
      typeof checkpoint.terminalReplyHash === 'string' && /^[a-f0-9]{64}$/.test(checkpoint.terminalReplyHash)))
    && typeof checkpoint.runId === 'string' && /^[0-9a-f-]{36}$/.test(checkpoint.runId)
    && typeof checkpoint.cursor === 'number' && Number.isSafeInteger(checkpoint.cursor) && checkpoint.cursor >= 0
    && (checkpoint.partialLine === undefined || checkpoint.partialLine === null
      || (typeof checkpoint.partialLine === 'string'
        && checkpoint.partialLine.length <= 4 * Math.ceil(MAX_REMOTE_READ_PARTIAL_BYTES / 3)
        && Buffer.byteLength(checkpoint.partialLine, 'base64') <= MAX_REMOTE_READ_PARTIAL_BYTES))
    && (checkpoint.shareIdentity === undefined || /^[a-f0-9]{64}$/.test(checkpoint.shareIdentity))
    && [checkpoint.deviceId, checkpoint.nativeId, checkpoint.target]
      .every(id => typeof id === 'string' && id.length > 0 && id.length <= 512);
}

type TerminalReadOutcome = 'completed' | 'ended' | 'failed' | 'cancelled' | 'invalid' | 'unresolved-request';

export function createRemoteRunReader(
  checkpoint: RemoteRunReadCheckpoint, projection?: RemoteEventProjection, retainTerminalReply = false,
) {
  let position = checkpoint;
  return async (invoke: RemoteAgentInvoke, persistPage?: PersistRemoteReadPage): Promise<TerminalReadOutcome | 'pending'> => {
    if (position.readOutcome) return position.readOutcome;
    if (position.partialLine === null) return 'invalid';
    const prefix = position.partialLine ? Buffer.from(position.partialLine, 'base64') : Buffer.alloc(0);
    if (prefix.includes(0x0a) || prefix.length > position.cursor) return 'invalid';
    const { runId, cursor } = position;
    const result = parseRemoteAgentPollResult(await invoke([{
      op: 'poll', runs: [{ runId, cursor }], waitMs: 0,
    }]));
    const run = result.runs.find(item => item.runId === runId);
    if (!run) return 'pending';
    const data = Buffer.from(run.data ?? '', 'base64');
    if (!run.missing && ((run.from ?? cursor) !== cursor || cursor + data.length !== run.cursor)) return 'invalid';
    if (!run.missing && !data.length && !run.done) return 'pending';

    const bytes = prefix.length && data.length ? Buffer.concat([prefix, data]) : data;
    const sourceEvents: RecoveredRemoteEvent[] = [];
    const events: RecoveredRemoteEvent[] = [];
    const nextProjection = projection?.fork();
    const append = (offset: number, projected: readonly AgentEvent[]) => {
      for (const [projectionIndex, event] of projected.entries()) {
        if (event.turnScope === 'background') continue;
        events.push({ offset, ...(projectionIndex ? { projectionIndex } : {}), event });
      }
    };
    let readFailed = position.readFailed;
    const requests = new Map<string, { offset: number; eventCount: number; readFailed?: true }>();
    let readOutcome: TerminalReadOutcome | undefined = run.missing ? 'ended' : undefined;
    let start = 0;
    let terminalOffset = cursor;
    let terminalReply: string | undefined;
    let terminalReplyHash: string | undefined;
    while (!readOutcome) {
      const end = bytes.indexOf(0x0a, start);
      if (end < 0) break;
      const offset = cursor - prefix.length + start;
      const item = parseRemoteAgentStreamItem(bytes.toString('utf8', start, end));
      start = end + 1;
      if (item?.t === 'request') {
        if (!requests.has(item.requestId)) requests.set(item.requestId, { offset, eventCount: sourceEvents.length, readFailed });
      } else if (item?.t === 'cancel') {
        requests.delete(item.requestId);
      } else if (item?.t === 'closed') {
        terminalOffset = offset;
        readOutcome = item.reason === 'controller-gone' ? 'ended' : 'invalid';
      } else if (item?.t === 'event') {
        const event = item.event as AgentEvent | undefined;
        if (!event || event.turnScope === 'background') continue;
        const outcome = event.data as { cancelled?: unknown; status?: unknown; result?: unknown } | undefined;
        if (isTerminalAgentErrorEvent(event)) readFailed = true;
        if (isProductTurnDoneEvent(event)) {
          terminalOffset = offset;
          if (outcome?.cancelled === true || outcome?.status === 'cancelled') readOutcome = 'cancelled';
          else {
            readOutcome = readFailed || outcome?.status === 'failed' ? 'failed' : 'completed';
            if (retainTerminalReply && readOutcome === 'completed' && typeof outcome?.result === 'string') {
              const text = stripInternalWebCitations(outcome.result).trim();
              terminalReply = text.slice(-MAX_REMOTE_READ_TERMINAL_REPLY_CHARS) || undefined;
              if (text.length > MAX_REMOTE_READ_TERMINAL_REPLY_CHARS) {
                terminalReplyHash = createHash('sha256').update(text).digest('hex');
              }
            }
          }
        } else {
          sourceEvents.push({ offset, event });
        }
      }
    }
    const tail = bytes.subarray(start);
    const unresolved = !readOutcome && requests.values().next().value;
    let nextCursor = run.missing ? cursor : run.cursor;
    let partialLine = tail.length ? tail.toString('base64') : undefined;
    if (unresolved) {
      sourceEvents.length = unresolved.eventCount;
      nextCursor = Math.max(cursor, unresolved.offset);
      partialLine = unresolved.offset < cursor ? position.partialLine ?? undefined : undefined;
      readFailed = unresolved.readFailed;
      terminalOffset = unresolved.offset;
      readOutcome = 'unresolved-request';
    }
    if (run.done && !readOutcome) readOutcome = 'invalid';
    if (!readOutcome && tail.length > MAX_REMOTE_READ_PARTIAL_BYTES) readOutcome = 'invalid';
    const next: RemoteRunReadCheckpoint = {
      ...position,
      cursor: nextCursor,
      partialLine: !readOutcome || unresolved ? partialLine : undefined,
      readFailed,
      readOutcome,
      ...(terminalReply ? { terminalReply } : {}),
      ...(terminalReplyHash ? { terminalReplyHash } : {}),
    };
    for (const { offset, event } of sourceEvents) append(offset, nextProjection?.project(event) ?? [event]);
    if (nextProjection && readOutcome && readOutcome !== 'invalid') {
      append(terminalOffset, nextProjection.flush());
    }
    position = persistPage && readOutcome !== 'invalid' ? await persistPage(next, events) : next;
    projection = readOutcome ? undefined : nextProjection;
    return readOutcome ?? 'pending';
  };
}
