import type { SessionSendOptions, SessionSendResult, UserMessage } from '@cindy/maker-core';
import type { AgentInputQueuedMessage } from '../../shared/agentInputQueue.js';
import { resolveExecutionActorFromTurnContext } from '../policy/executionPolicyBridgeCore.js';

export interface DirectTurnInput extends Partial<Pick<AgentInputQueuedMessage,
  'origin' | 'sourcePlugin' | 'sharedTaskAuthor' | 'feishuGuestScope' | 'peerInbox' | 'channelGuestInput'
  | 'botTaskCoordination'>> {
  clientId: string;
  autoReviewUserText?: unknown;
}

export interface TrackedDirectTurn extends DirectTurnInput {
  automatic: boolean;
}

export interface DirectTurnTracker {
  getInputAbortSignal(sessionId: string): AbortSignal;
  trackDirectTurn(runtime: object, generation: number, input: TrackedDirectTurn, signal: AbortSignal): () => void;
}

interface DirectTurnSession {
  id: string;
  getTurnGeneration?: () => number;
  send(message: UserMessage, opts?: SessionSendOptions): Promise<SessionSendResult>;
}

export function orcaWorkerReadyInput(sessionId: string): DirectTurnInput {
  return { clientId: `orca-worker-ready:${sessionId}`, origin: { kind: 'orca', senderLabel: 'Cindy' } };
}

function directTurnActor(sessionId: string, input: DirectTurnInput) {
  return resolveExecutionActorFromTurnContext({
    sessionId,
    sharedTaskGuest: Boolean(input.sharedTaskAuthor),
    peerInboxGuest: Boolean(input.peerInbox),
    feishuGuest: Boolean(input.feishuGuestScope),
    channelGuest: input.channelGuestInput === true,
    originKind: input.origin?.kind,
    sourcePlugin: Boolean(input.sourcePlugin),
    forwardedRequest: input.autoReviewUserText
      ? typeof input.autoReviewUserText === 'object'
      : input.origin?.kind === 'session',
  });
}

export async function sendDirectTurn(
  tracker: DirectTurnTracker | undefined,
  session: DirectTurnSession,
  message: UserMessage,
  input: DirectTurnInput,
  opts: SessionSendOptions,
): Promise<SessionSendResult> {
  const executionActor = directTurnActor(session.id, input);
  const signal = tracker?.getInputAbortSignal(session.id);
  let release: (() => void) | undefined;
  try {
    const result = await session.send(message, {
      ...opts,
      executionActor,
      onDispatching: () => {
        opts.onDispatching?.();
        const generation = session.getTurnGeneration?.();
        if (tracker && signal && generation !== undefined) {
          release = tracker.trackDirectTurn(session, generation,
            { ...input, automatic: executionActor.kind !== 'owner' }, signal);
        }
      },
    });
    if (!result.accepted) release?.();
    return result;
  } catch (error) {
    release?.();
    throw error;
  }
}
