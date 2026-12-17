import type { AgentEvent, Session, TurnPermissionPolicy } from '@cindy/maker-core';
import { PLUGIN_REPLY_NO_REPLY } from '@cindy/maker-shared/message-source';

import type { AgentInputQueuedMessage } from '../../shared/agentInputQueue.js';
import { observeHookTurn } from '../hook-control/turnObserver.js';
import { channelGuestForceConfirmToolCall } from '../im/shared/channelToolPolicy.js';
import { readImRuntimePorts } from '../im/shared/runtimePorts.js';
import { getCurrentDbClientSnapshot } from '../localDb/client/current.js';
import { createLogger } from '../logger.js';

const log = createLogger('peer-inbox-turn');

export type PeerInboxTurnOutcome =
  | { kind: 'reply'; text: string }
  | { kind: 'no_reply' }
  | { kind: 'failed' };

type OutcomeSink = (messageId: string, sessionId: string, outcome: PeerInboxTurnOutcome) => void;

let outcomeSink: OutcomeSink | undefined;
const peerTurns = new WeakMap<Session, (generation: number) => {
  policy: TurnPermissionPolicy;
  adopt(generation: number): void;
} | undefined>();

export function discardPeerInboxQueuedInput(sessionId: string, item: AgentInputQueuedMessage): void {
  if (item.peerInbox) outcomeSink?.(item.peerInbox.messageId, sessionId, { kind: 'failed' });
}

export function peerInboxSilentStopContinuation(session: Session, generation: number) {
  return peerTurns.get(session)?.(generation);
}

export function bindPeerInboxTurnOutcome(sink: OutcomeSink): () => void {
  outcomeSink = sink;
  return () => { if (outcomeSink === sink) outcomeSink = undefined; };
}

export function createPeerInboxTurnPermissionPolicy(messageId: string): TurnPermissionPolicy {
  return {
    origin: { kind: 'im', channel: 'cindy', taskId: messageId },
    autoReviewContext: { requesterAuthority: 'guest', source: 'direct' },
    confirmationSurface: 'desktop',
    confirmationTimeoutMs: 30 * 60_000,
    forceConfirmToolCall: channelGuestForceConfirmToolCall,
  };
}

export function peerInboxOutcomeFromFinalText(final: string): PeerInboxTurnOutcome {
  const text = final.trim();
  return !text || text === PLUGIN_REPLY_NO_REPLY ? { kind: 'no_reply' } : { kind: 'reply', text };
}

function wasStopped(completion: AgentEvent | undefined): boolean {
  const data = completion?.data as { aborted?: unknown; interrupted?: unknown; cancelled?: unknown } | null | undefined;
  return data?.aborted === true || data?.interrupted === true || data?.cancelled === true;
}

export function observePeerInboxReply(sessionId: string, messageId: string) {
  const owner = getCurrentDbClientSnapshot();
  return (instance: object): (() => void) | undefined => {
    const ports = readImRuntimePorts();
    const session = ports.maker().getSession(sessionId);
    if (!session || session !== instance || owner !== getCurrentDbClientSnapshot()) return undefined;
    let generation = session.getTurnGeneration();
    let completed = false;
    let settled = false;
    const continuation = (previous: number) => previous === generation && owner === getCurrentDbClientSnapshot()
      ? {
        policy: createPeerInboxTurnPermissionPolicy(messageId),
        adopt: (reserved: number) => { generation = reserved; },
      }
      : undefined;
    peerTurns.set(session, continuation);
    const settle = (outcome: PeerInboxTurnOutcome) => {
      if (settled) return;
      settled = true;
      if (peerTurns.get(session) === continuation) peerTurns.delete(session);
      if (owner === getCurrentDbClientSnapshot()) outcomeSink?.(messageId, sessionId, outcome);
    };
    const observer = observeHookTurn({
      id: session.id,
      onStatusChange: listener => session.onStatusChange(listener),
      beginTurnContinuationWait: id => session.beginTurnContinuationWait(id),
      onTurnContinuationChange: listener => session.onTurnContinuationChange(listener),
      onEvent: listener => session.onEvent(event => {
        const eventGeneration = event.sessionTurnGeneration;
        if (event.turnScope === 'background' || eventGeneration === undefined || eventGeneration < generation) return;
        if (eventGeneration > generation) {
          observer.stop();
          settle({ kind: 'failed' });
          return;
        }
        listener(event);
      }),
    }, {
      log,
      onTurnTerminal: (_origin, completion) => {
        const terminal = session.getObservedCurrentTurnTerminal();
        completed = terminal.generation === generation && terminal.kind === 'done' && !wasStopped(completion);
      },
      onSilentStopSettled: (...args) => ports.sessionControl.onSilentStopSettled(...args),
    });
    void observer.finished.then(() => {
      if (!completed || observer.errorReason || ports.maker().getSession(sessionId) !== session) {
        settle({ kind: 'failed' });
        return;
      }
      settle(peerInboxOutcomeFromFinalText(observer.presenter.progressBody().trim() || observer.finalText()));
    }).catch(() => settle({ kind: 'failed' }));
    return () => {
      observer.stop();
      settle({ kind: 'failed' });
    };
  };
}
