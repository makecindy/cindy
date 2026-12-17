import type { AgentEvent, TurnPermissionPolicy } from '@cindy/maker-core';
import { PLUGIN_REPLY_NO_REPLY } from '@cindy/maker-shared/message-source';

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
    const generation = session.getTurnGeneration();
    let completed = false;
    let settled = false;
    const settle = (outcome: PeerInboxTurnOutcome) => {
      if (settled) return;
      settled = true;
      if (owner === getCurrentDbClientSnapshot()) outcomeSink?.(messageId, sessionId, outcome);
    };
    const observer = observeHookTurn(session, {
      log,
      onTurnTerminal: (_origin, completion) => {
        const terminal = session.getObservedCurrentTurnTerminal();
        completed = session.getTurnGeneration() === generation && terminal.kind === 'done' && !wasStopped(completion);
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
