import {
  AUTO_REVIEW_DELEGATED_CONTINUATION, AUTO_REVIEW_SOURCE_CONTENT, INHERITED_CAPABILITY_SELECTION, REVIEW_LIVE_DELIVERY,
  type AgentEvent, type Session,
} from '@cindy/maker-core';
import { restoreAutoReviewUserIntent, type AutoReviewHistory } from '../../../desktop/src/main/maker-ipc/autoReviewUserIntent.js';
import { ReviewInputPausedError, type ExclusiveTurnReservation } from './exclusive-turn-dispatch.js';

type Delivery = 'not-sent' | 'unknown' | 'delivered';
type LiveSource = Pick<Session, 'id' | 'sdkSessionId' | 'agentKind' | 'remoteHostId' | 'agentDeviceId' |
  'getTurnGeneration' | 'send'>;
type ReviewDispatch = (
  session: LiveSource, signal: AbortSignal, check: () => void, accept: () => void,
  reserve: (generation: number, observe: (event: AgentEvent) => void) => ExclusiveTurnReservation<LiveSource>,
) => Promise<void>;

interface ReviewInput {
  withReviewTurn(session: LiveSource, signal: AbortSignal, check: () => void, send: ReviewDispatch): Promise<unknown>;
  readAutoReviewHistory(id: string): Promise<AutoReviewHistory>;
}

interface LiveReview {
  session: LiveSource;
  message: string;
  signal: AbortSignal;
  assertCurrent(): void;
  consume(signal: AbortSignal): Promise<'consumed' | 'never-granted' | 'unknown'>;
}

async function withinDeadline<T>(signal: AbortSignal, run: () => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  const cancelled = Promise.withResolvers<never>();
  const abort = () => cancelled.reject(signal.reason);
  signal.addEventListener('abort', abort, { once: true });
  try { return await Promise.race([run(), cancelled.promise]); }
  finally { signal.removeEventListener('abort', abort); }
}

export async function deliverLiveReview(input: ReviewInput, action: LiveReview): Promise<Delivery> {
  const { session } = action;
  const threadId = session.sdkSessionId;
  if (!threadId || threadId === '<pending>' || session.agentKind !== 'codex' || session.remoteHostId || session.agentDeviceId) return 'not-sent';
  const deadline = AbortSignal.any([action.signal, AbortSignal.timeout(30_000)]);
  let generation = session.getTurnGeneration();
  let outcome: Delivery = 'not-sent';
  const current = () => {
    deadline.throwIfAborted();
    action.assertCurrent();
    if (session.sdkSessionId !== threadId || session.getTurnGeneration() !== generation)
      throw new Error('Review source turn changed');
  };
  try {
    await withinDeadline(deadline, () => input.withReviewTurn(session, deadline, current, async (live, signal, check, accept, reserve) => {
      if (live !== session) return;
      const checkBeforeWrite = () => {
        try { check(); }
        catch (error) {
          if (error instanceof ReviewInputPausedError) outcome = 'not-sent';
          throw error;
        }
      };
      check();
      const sent = await live.send(action.message, {
        signal,
        throwOnStartFailure: true,
        [INHERITED_CAPABILITY_SELECTION]: '',
        [AUTO_REVIEW_SOURCE_CONTENT]: '',
        [AUTO_REVIEW_DELEGATED_CONTINUATION]: true,
        resolveAutoReviewUserIntent: async () => restoreAutoReviewUserIntent(await input.readAutoReviewHistory(session.id)),
        onTurnReserved(next) {
          generation = next;
          reserve(next, () => {});
        },
        beforeProviderStart: check,
        async onAccepted(turnSignal) {
          check();
          outcome = 'unknown';
          const grant = await withinDeadline(turnSignal ?? signal, () => action.consume(turnSignal ?? signal));
          if (grant === 'never-granted') outcome = 'not-sent';
          if (grant !== 'consumed') throw new Error('Review transfer grant unavailable');
          outcome = 'not-sent';
          check();
        },
        onDispatching() {
          outcome = 'unknown';
          checkBeforeWrite();
        },
        [REVIEW_LIVE_DELIVERY]: {
          threadId, check: checkBeforeWrite,
          received() {
            outcome = 'delivered';
            accept();
          },
        },
      });
      if (sent.accepted && outcome !== 'not-sent') accept();
    }));
  } catch {
    return outcome;
  }
  return outcome;
}
