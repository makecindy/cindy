import {
  REMOTE_AGENT_MODEL_REQUEST_MAX_INFLIGHT,
  REMOTE_AGENT_MODEL_REQUEST_VERSION,
  type RemoteAgentModelRequest,
  type RemoteAgentModelRequestGrant,
  type RemoteAgentModelRequestReply,
  type RemoteAgentReply,
} from '@cindy/device-link';

import type { RemoteModelRequestFailureAction, RemoteModelRequestVerdict } from '../../../shared/remoteModelRequest.js';
import {
  ModelRequestExchangeError,
  decodeModelRequestBody,
  encodeModelRequestBody,
  type RemoteModelRequestChannel,
} from '../modelRequest.js';

const MAX_GENERATIONS = 8;
const MAX_UNREAD_BYTES = 16 * 1024 * 1024;

export interface HostModelRequestBroker {
  channel: RemoteModelRequestChannel;
  isPermitted(): boolean;
  activate(grant: RemoteAgentModelRequestGrant | undefined): void;
  routeChanged(): void;
  forward(request: RemoteAgentModelRequest, signal: AbortSignal): Promise<RemoteAgentReply>;
  close(): void;
}

export function createHostModelRequestBroker(deps: {
  trust: 'owner' | 'guest';
  exchange(request: RemoteAgentModelRequest, signal: AbortSignal): Promise<RemoteAgentReply>;
  isRunCurrent(): boolean;
  isPermitted(): boolean;
  unreadBytes(): number;
  onUnavailable?(code: string): void;
}): HostModelRequestBroker {
  const generations = new Set<string>();
  let current: RemoteAgentModelRequestGrant | undefined;
  let routeGeneration = 0;
  let inflight = 0;
  let closed = false;
  let admittedFailure: RemoteModelRequestFailureAction | null = null;

  const isLive = () => !closed && deps.isRunCurrent();

  async function deliver<T>(
    generation: string,
    signal: AbortSignal,
    prepare: () => RemoteAgentModelRequest | Promise<RemoteAgentModelRequest>,
    accept: (reply: RemoteAgentModelRequestReply) => T | Promise<T>,
    assertScope?: () => void,
  ): Promise<T> {
    const assertDeliverable = () => {
      signal.throwIfAborted();
      if (!isLive() || !generations.has(generation)) throw new ModelRequestExchangeError('EXPIRED');
      if (!deps.isPermitted()) throw new ModelRequestExchangeError('NOT_PERMITTED');
      assertScope?.();
    };
    assertDeliverable();
    if (inflight >= REMOTE_AGENT_MODEL_REQUEST_MAX_INFLIGHT || deps.unreadBytes() > MAX_UNREAD_BYTES) {
      throw new ModelRequestExchangeError('BUSY');
    }
    inflight += 1;
    try {
      const request = await prepare();
      assertDeliverable();
      const reply = await deps.exchange(request, signal);
      assertDeliverable();
      if (reply.type !== 'model-request') throw new ModelRequestExchangeError('UNAVAILABLE');
      if (reply.requestId !== request.requestId || reply.generation !== generation) {
        throw new ModelRequestExchangeError('MISMATCH');
      }
      const accepted = await accept(reply);
      assertDeliverable();
      return accepted;
    } finally {
      inflight -= 1;
    }
  }

  return {
    channel: {
      trust: deps.trust,
      guestDeliveryAllowed: () => current !== undefined && deps.isPermitted(),
      isCurrent: isLive,
      turn: () => current ? { generation: current.generation, onFailure: current.onFailure } : null,
      lapsedFailureAction: () => admittedFailure && !(isLive() && deps.isPermitted()) ? admittedFailure : null,
      async exchange(envelope, signal): Promise<RemoteModelRequestVerdict> {
        const route = routeGeneration;
        const deadline = performance.now() + envelope.budgetMs;
        try {
          return await deliver(envelope.generation, signal, async () => {
            const body = await encodeModelRequestBody({
              request: envelope.request,
              ...(envelope.retained ? { retained: envelope.retained } : {}),
            });
            const budgetMs = Math.floor(deadline - performance.now());
            if (budgetMs <= 0) throw new ModelRequestExchangeError('TIMEOUT');
            return {
              type: 'model-request',
              version: REMOTE_AGENT_MODEL_REQUEST_VERSION,
              requestId: envelope.requestId,
              requestStartedAt: envelope.requestStartedAt,
              generation: envelope.generation,
              routeGeneration: route,
              budgetMs,
              body,
            };
          }, async ({ outcome }): Promise<RemoteModelRequestVerdict> => outcome.action === 'transform'
            ? { action: 'transform', request: await decodeModelRequestBody(outcome.body) }
            : outcome, () => {
            if (current?.generation !== envelope.generation) throw new ModelRequestExchangeError('EXPIRED');
            if (route !== routeGeneration) throw new ModelRequestExchangeError('ROUTE_CHANGED');
          });
        } catch (error) {
          deps.onUnavailable?.(error instanceof ModelRequestExchangeError ? error.code
            : signal.aborted ? 'CANCELLED' : 'UNAVAILABLE');
          throw error;
        }
      },
    },
    isPermitted: deps.isPermitted,
    activate(grant) {
      if (closed) return;
      current = grant;
      admittedFailure = grant?.onFailure ?? null;
      if (!grant) {
        generations.clear();
        return;
      }
      generations.add(grant.generation);
      while (generations.size > MAX_GENERATIONS) generations.delete(generations.values().next().value!);
    },
    routeChanged() {
      routeGeneration += 1;
    },
    forward: (request, signal) => deliver(request.generation,
      AbortSignal.any([signal, AbortSignal.timeout(request.budgetMs)]), () => request, (reply) => reply),
    close() {
      closed = true;
      current = undefined;
      generations.clear();
    },
  };
}
