import {
  REMOTE_AGENT_MODEL_REQUEST_MAX_INFLIGHT,
  REMOTE_AGENT_MODEL_REQUEST_VERSION,
  REMOTE_AGENT_PLUGIN_ENGINE_KIND,
  type RemoteAgentEngineKind,
  type RemoteAgentModelRequest,
  type RemoteAgentModelRequestGrant,
  type RemoteAgentModelRequestOutcome,
  type RemoteAgentReply,
} from '@cindy/device-link';
import { TurnDispatchRejectedError } from '@cindy/maker-core';

import {
  REMOTE_MODEL_REQUEST_TIMEOUT_MS,
  REMOTE_MODEL_REQUEST_TURN_TIMEOUT_MS,
  parseRemoteModelRequestEnvelope,
} from '../../../shared/remoteModelRequest.js';
import { createWaitBudget } from '../../cindy-brain/runtimeControl.js';
import {
  ModelRequestExchangeError,
  decodeModelRequestBody,
  encodeModelRequestBody,
  modelRequestAgentKind,
  type RemoteModelRequestSessionPort,
  type RemoteModelRequestUnsupportedReason,
} from '../modelRequest.js';

const MAX_TURNS = 8;
const MAX_REMEMBERED_REQUESTS = 256;

type WaitBudget = ReturnType<typeof createWaitBudget>;

interface Turn {
  order: number;
  budget: WaitBudget;
}

interface ActiveReview {
  turn: Turn;
  abort: AbortController;
}

export interface RemoteModelRequestResponder {
  connected(supported: boolean): void;
  openGrant(signal?: AbortSignal): Promise<RemoteAgentModelRequestGrant | undefined>;
  turnGrant(signal?: AbortSignal): Promise<RemoteAgentModelRequestGrant | undefined>;
  answer(request: RemoteAgentModelRequest, signal: AbortSignal, isCurrent: () => boolean): Promise<RemoteAgentReply>;
  beginRouteSwitch(): () => void;
  routeUnsupported(): void;
  interrupt(): void;
  close(): void;
}

function refusal(code: string): RemoteAgentReply {
  return { type: 'error', error: { code: `MODEL_REQUEST_${code}`, message: 'The model request was not reviewed.' } };
}

export function createRemoteModelRequestResponder(deps: {
  sessionId: string;
  kind: RemoteAgentEngineKind;
  port: RemoteModelRequestSessionPort;
  isPermitted(): boolean;
  readProviderId(): string | null;
  newId(): string;
}): RemoteModelRequestResponder {
  const now = () => performance.now();
  const turns = new Map<string, Turn>();
  const active = new Set<ActiveReview>();
  const answers = new Map<string, Promise<RemoteAgentReply>>();
  let nextOrder = 0;
  let supported = false;
  let latestRoute = 0;
  let routeSwitches = 0;
  let closed = false;

  function discard(matches: (review: ActiveReview) => boolean = () => true): void {
    for (const review of active) if (matches(review)) review.abort.abort();
  }

  function expireAnswers(): void {
    for (const key of answers.keys()) answers.set(key, Promise.resolve(refusal('EXPIRED')));
  }

  function retireBefore(order: number): void {
    for (const [generation, turn] of turns) if (turn.order < order) turns.delete(generation);
    discard((review) => review.turn.order < order);
  }

  async function grant(signal: AbortSignal | undefined, requireSupport: boolean): Promise<RemoteAgentModelRequestGrant | undefined> {
    const onFailure = await deps.port.failurePolicy(deps.sessionId, signal, deps.kind === REMOTE_AGENT_PLUGIN_ENGINE_KIND);
    signal?.throwIfAborted();
    if (closed || !onFailure) return undefined;
    const unsupported: RemoteModelRequestUnsupportedReason | undefined =
      !supported ? 'peer-too-old' : !deps.isPermitted() ? 'not-permitted' : undefined;
    if (unsupported) {
      if (!requireSupport) return undefined;
      deps.port.onUnsupported?.(deps.sessionId, unsupported);
      if (onFailure === 'allow') return undefined;
      throw new TurnDispatchRejectedError('The selected plugin must review model requests, but the computer running this task does not support or allow it.');
    }
    const generation = deps.newId();
    nextOrder += 1;
    turns.set(generation, { order: nextOrder, budget: createWaitBudget(REMOTE_MODEL_REQUEST_TURN_TIMEOUT_MS, now) });
    if (turns.size > MAX_TURNS) retireBefore(nextOrder - MAX_TURNS + 1);
    return { version: REMOTE_AGENT_MODEL_REQUEST_VERSION, generation, onFailure };
  }

  async function review(request: RemoteAgentModelRequest, providerId: string | null,
    signal: AbortSignal, deadline: number): Promise<RemoteAgentModelRequestOutcome> {
    const body = await decodeModelRequestBody(request.body);
    signal.throwIfAborted();
    const verdict = await deps.port.run({
      sessionId: deps.sessionId,
      providerId,
      envelope: parseRemoteModelRequestEnvelope({
        requestId: request.requestId,
        requestStartedAt: request.requestStartedAt,
        generation: request.generation,
        budgetMs: deadline - now(),
        agentKind: modelRequestAgentKind(deps.kind),
        request: body.request,
        retained: body.retained,
      }),
      signal,
    });
    signal.throwIfAborted();
    return verdict.action === 'transform'
      ? { action: 'transform', body: await encodeModelRequestBody(verdict.request) }
      : verdict;
  }

  async function reply(request: RemoteAgentModelRequest, turn: Turn, budgetMs: number,
    signal: AbortSignal, assertCurrent: () => void): Promise<RemoteAgentReply> {
    const entry: ActiveReview = { turn, abort: new AbortController() };
    const timeout = new AbortController();
    const bounded = AbortSignal.any([signal, entry.abort.signal, timeout.signal]);
    const stopped = Promise.withResolvers<never>();
    const stop = () => stopped.reject(new ModelRequestExchangeError(timeout.signal.aborted ? 'TIMEOUT' : 'CANCELLED'));
    bounded.addEventListener('abort', stop, { once: true });
    if (bounded.aborted) stop();
    const timer = setTimeout(() => timeout.abort(), budgetMs);
    const finish = turn.budget.start();
    const providerId = deps.readProviderId();
    active.add(entry);
    try {
      const outcome = await Promise.race([stopped.promise, review(request, providerId, bounded, now() + budgetMs)]);
      assertCurrent();
      if (deps.readProviderId() !== providerId) throw new ModelRequestExchangeError('ROUTE_CHANGED');
      return {
        type: 'model-request',
        version: REMOTE_AGENT_MODEL_REQUEST_VERSION,
        requestId: request.requestId,
        generation: request.generation,
        outcome,
      };
    } catch (error) {
      return refusal(error instanceof ModelRequestExchangeError ? error.code : 'UNAVAILABLE');
    } finally {
      clearTimeout(timer);
      bounded.removeEventListener('abort', stop);
      active.delete(entry);
      finish();
    }
  }

  function remember(key: string, answer: Promise<RemoteAgentReply>, budgetMs: number): void {
    answers.set(key, answer);
    const timer = setTimeout(() => {
      if (answers.get(key) === answer) answers.set(key, Promise.resolve(refusal('EXPIRED')));
    }, budgetMs);
    (timer as { unref?: () => void }).unref?.();
    while (answers.size > MAX_REMEMBERED_REQUESTS) answers.delete(answers.keys().next().value!);
  }

  return {
    connected(next) {
      supported = next;
      latestRoute = 0;
      discard();
      turns.clear();
      answers.clear();
    },
    openGrant: (signal) => grant(signal, false),
    turnGrant: (signal) => grant(signal, true),
    async answer(request, signal, isCurrent) {
      const turn = turns.get(request.generation);
      if (!turn) return refusal('EXPIRED');
      const assertCurrent = () => {
        if (closed || !isCurrent() || turns.get(request.generation) !== turn) throw new ModelRequestExchangeError('EXPIRED');
        if (!deps.isPermitted()) throw new ModelRequestExchangeError('NOT_PERMITTED');
        if (routeSwitches > 0 || request.routeGeneration < latestRoute) throw new ModelRequestExchangeError('ROUTE_CHANGED');
      };
      try { assertCurrent(); }
      catch (error) { return refusal((error as ModelRequestExchangeError).code); }
      retireBefore(turn.order);
      if (request.routeGeneration > latestRoute) {
        latestRoute = request.routeGeneration;
        discard();
      }
      const key = `${request.generation}:${request.routeGeneration}:${request.requestId}`;
      const repeated = answers.get(key);
      if (repeated) return repeated;
      const budgetMs = Math.floor(Math.min(request.budgetMs, REMOTE_MODEL_REQUEST_TIMEOUT_MS, turn.budget.remaining()));
      if (budgetMs <= 0) return refusal('BUDGET_EXHAUSTED');
      if (active.size >= REMOTE_AGENT_MODEL_REQUEST_MAX_INFLIGHT) return refusal('BUSY');
      const answer = reply(request, turn, budgetMs, signal, assertCurrent);
      remember(key, answer, budgetMs);
      return answer;
    },
    beginRouteSwitch() {
      routeSwitches += 1;
      discard();
      expireAnswers();
      let ended = false;
      return () => {
        if (ended) return;
        ended = true;
        routeSwitches -= 1;
      };
    },
    routeUnsupported() {
      if (!closed) deps.port.onUnsupported?.(deps.sessionId, 'route');
    },
    interrupt() {
      discard();
      expireAnswers();
      retireBefore(nextOrder);
    },
    close() {
      closed = true;
      discard();
      turns.clear();
      answers.clear();
    },
  };
}
