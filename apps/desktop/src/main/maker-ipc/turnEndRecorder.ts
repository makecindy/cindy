import { createHash } from 'node:crypto';

import type { AgentEvent } from '@cindy/maker-core';
import type { MessageSourceDevice } from '@cindy/maker-shared/message-source';
import {
  readTurnEndErrorCode,
  readTurnStopRequestId,
  readTurnStopTrigger,
  type TurnEndRecord,
  type TurnStopTrigger,
} from '@cindy/maker-shared/turn-end';

import {
  isInterruptedTurnDone,
  isTerminalTurnErrorEvent,
  resolveProductTerminalOutcome,
} from './sessionTurnActivityTracker.js';

export interface TurnIdentitySource {
  instanceId: string;
  getTurnGeneration(): number;
}

export interface EndedTurnEvent {
  type?: string;
  data?: unknown;
  turnScope?: string;
  sessionInstanceId?: string;
  sessionTurnGeneration?: number;
  endedAt?: number;
  closed?: boolean;
}

export interface TurnStopNote {
  trigger: TurnStopTrigger;
  device?: MessageSourceDevice;
  requestId?: string;
}

export interface TurnEndRecorderDeps {
  getSession(sessionId: string): TurnIdentitySource | null | undefined;
  save(sessionId: string, record: TurnEndRecord, barrier: Promise<unknown>, anchorAt: number): void;
  log(message: string): void;
  now?(): number;
}

export function readTurnStopNote(opts: unknown, device?: MessageSourceDevice): TurnStopNote {
  const supplied = opts && typeof opts === 'object' ? (opts as Record<string, unknown>) : {};
  const requestId = readTurnStopRequestId(supplied.stopRequestId);
  return {
    trigger: readTurnStopTrigger(supplied.stopTrigger),
    ...(device ? { device } : {}),
    ...(requestId ? { requestId } : {}),
  };
}

function isAgentEvent(event: EndedTurnEvent | undefined): event is EndedTurnEvent & AgentEvent {
  return typeof event?.type === 'string';
}

interface TurnEndEventData {
  replyDelivered?: unknown;
  reason?: unknown;
  silentStop?: unknown;
  aborted?: unknown;
}

function readUnexpectedEndCode(data: TurnEndEventData | null | undefined): string | undefined {
  if (data?.silentStop === true) return 'silent_stop';
  return data?.reason === 'stream_end' ? 'stream_end' : undefined;
}

export function classifyTurnEnd(
  event: EndedTurnEvent | undefined,
  stop: TurnStopNote | undefined,
  endedAt: number,
): TurnEndRecord {
  const agentEvent = isAgentEvent(event) ? event : undefined;
  const data = agentEvent?.data as TurnEndEventData | null | undefined;
  if (stop && data?.replyDelivered !== true) return { reason: 'stopped', endedAt, ...stop };
  if (!agentEvent) return { reason: 'unconfirmed', endedAt };
  const unexpectedEnd = readUnexpectedEndCode(data);
  if (unexpectedEnd) return { reason: 'interrupted', endedAt, errorCode: unexpectedEnd };
  if (isInterruptedTurnDone(agentEvent) || data?.aborted === true) return { reason: 'interrupted', endedAt };
  if (data?.replyDelivered !== true && (
    isTerminalTurnErrorEvent(agentEvent) || resolveProductTerminalOutcome(agentEvent).status === 'error'
  )) {
    const errorCode = readTurnEndErrorCode(data?.reason);
    return { reason: 'error', endedAt, ...(errorCode ? { errorCode } : {}) };
  }
  return { reason: 'completed', endedAt };
}

export function createOrderedTurnEndSaver<Owner = void>(
  captureOwner: () => Owner,
  write: (owner: Owner, sessionId: string, record: TurnEndRecord, anchorAt: number) => Promise<unknown>,
  onFailure: () => void,
): TurnEndRecorderDeps['save'] {
  const tails = new Map<string, Promise<void>>();
  return (sessionId, record, barrier, anchorAt) => {
    const owner = captureOwner();
    const run = () => write(owner, sessionId, record, anchorAt);
    const tail = (tails.get(sessionId) ?? Promise.resolve())
      .then(() => barrier.then(run, run))
      .then(() => undefined, onFailure);
    tails.set(sessionId, tail);
    void tail.then(() => {
      if (tails.get(sessionId) === tail) tails.delete(sessionId);
    });
  };
}

export function createTurnEndRecorder(deps: TurnEndRecorderDeps) {
  const pendingStops = new Map<string, { turnKey: string; notes: TurnStopNote[] }>();
  const recordedTurns = new Map<string, { turnKey: string; provisional: boolean; anchorAt: number }>();

  const currentTurnKey = (sessionId: string, event?: EndedTurnEvent): string | null => {
    if (event?.sessionInstanceId && typeof event.sessionTurnGeneration === 'number') {
      return `${event.sessionInstanceId}:${event.sessionTurnGeneration}`;
    }
    const session = deps.getSession(sessionId);
    return session ? `${session.instanceId}:${session.getTurnGeneration()}` : null;
  };

  return {
    noteStop(sessionId: string, note: TurnStopNote): () => void {
      const turnKey = currentTurnKey(sessionId);
      const recorded = recordedTurns.get(sessionId);
      if (!turnKey || (recorded?.turnKey === turnKey && !recorded.provisional)) return () => {};
      let entry = pendingStops.get(sessionId);
      if (entry?.turnKey !== turnKey) {
        entry = { turnKey, notes: [] };
        pendingStops.set(sessionId, entry);
      }
      const owner = entry;
      owner.notes.push(note);
      return () => {
        const at = owner.notes.indexOf(note);
        if (at >= 0) owner.notes.splice(at, 1);
        if (owner.notes.length === 0 && pendingStops.get(sessionId) === owner) pendingStops.delete(sessionId);
      };
    },

    forgetWithdrawnStop(sessionId: string, instanceId: string, generation: number): void {
      if (pendingStops.get(sessionId)?.turnKey === `${instanceId}:${generation}`) pendingStops.delete(sessionId);
    },

    recordEnd(sessionId: string, event: EndedTurnEvent | undefined, barrier: Promise<unknown>): void {
      if (event?.turnScope === 'background') return;
      const pending = pendingStops.get(sessionId);
      const turnKey = currentTurnKey(sessionId, event) ?? pending?.turnKey;
      if (!turnKey) return;
      const recorded = recordedTurns.get(sessionId);
      const provisional = event?.closed !== true && (typeof event?.type !== 'string' || event.type === 'status');
      const replacesProvisional = recorded?.turnKey === turnKey && recorded.provisional && !provisional;
      if (recorded?.turnKey === turnKey && !replacesProvisional) return;
      const note = pending?.turnKey === turnKey ? pending.notes[0] : undefined;
      if (!provisional) pendingStops.delete(sessionId);
      const record = classifyTurnEnd(event, note, event?.endedAt ?? deps.now?.() ?? Date.now());
      const anchorAt = replacesProvisional && recorded ? recorded.anchorAt : record.endedAt;
      recordedTurns.set(sessionId, { turnKey, provisional, anchorAt });
      deps.log('turn ended ' + JSON.stringify({
        session: createHash('sha256').update(sessionId).digest('hex').slice(0, 12),
        reason: record.reason,
        trigger: record.trigger,
        source: record.device?.platform,
        request: record.requestId,
        errorCode: record.errorCode,
      }));
      try {
        deps.save(sessionId, record, barrier, anchorAt);
      } catch {
        deps.log('turn end record could not be saved');
      }
    },
  };
}
