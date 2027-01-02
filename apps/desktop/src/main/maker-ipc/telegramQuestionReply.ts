import { isTerminalAgentErrorEvent, type SendOrigin, type Session, type SessionSendOptions, type SessionSendResult, type TurnPermissionPolicy } from '@cindy/maker-core';
import { isProductTurnDoneEvent } from '@cindy/maker-shared/turn-continuation';
import { beginTemporaryImPermission } from '../im/shared/temporaryTurnPermission.js';
import { sanitizeSendOutcomeError } from '../maker-host/send-outcome.js';
import { createLogger } from '../logger.js';
import type { AgentInputQueuedMessage } from '../../shared/agentInputQueue.js';

const log = createLogger('telegram-question');

type AnswerInput = { live(): boolean; stop(): Promise<void> };
type MemberAnswer = AnswerInput & { sessionId?: string; memberId?: string; admit?: () => void; claimed?: AnswerInput };

export class GuestQuestionOwner {
  retired = false;
  private readonly inputs = new Map<MemberAnswer, Promise<void> | undefined>();

  generation = 0;

  constructor(private schedule?: () => void, private isPaused?: () => boolean) {}

  prepare(sessionId: string, origin: SendOrigin, signal: AbortSignal) {
    const controller = new AbortController();
    let preparing = true;
    const cancel = () => { controller.abort(); entry.admit?.(); };
    const entry: MemberAnswer = {
      sessionId, memberId: routes.get(origin)?.memberId,
      live: () => ((preparing || !!entry.admit) && !controller.signal.aborted) || !!entry.claimed?.live(),
      stop: async () => { cancel(); if (entry.claimed?.live()) await entry.claimed.stop(); },
    };
    const admit = () => new Promise<void>(resolve => {
      entry.admit = resolve;
      if (this.schedule) this.schedule();
      else this.advance();
    });
    const waitForDispatch = async (reservation: AbortSignal) => {
      const wake = () => entry.admit?.();
      try {
        while (!reservation.aborted) {
          if (this.retired || controller.signal.aborted || !this.inputs.has(entry)) throw new Error('Question session changed');
          if (!this.isPaused?.()) return;
          reservation.addEventListener('abort', wake, { once: true });
          await admit();
        }
      } finally {
        reservation.removeEventListener('abort', wake);
        entry.admit = undefined;
      }
    };
    this.track(entry);
    if (this.retired || signal.aborted) cancel();
    else signal.addEventListener('abort', cancel, { once: true });
    return {
      ready: controller.signal.aborted ? Promise.resolve() : admit(),
      paused: () => !controller.signal.aborted && this.isPaused?.(),
      admit, signal: controller.signal,
      claim: (accepted: AnswerInput) => { entry.claimed = accepted; },
      bindDispatch: (item: QueuedAnswer) => { item[QUESTION_DISPATCH] = waitForDispatch; },
      release: () => {
        signal.removeEventListener('abort', cancel);
        preparing = false;
        if (!entry.live()) this.inputs.delete(entry);
      },
    };
  }

  track(input: MemberAnswer) {
    this.inputs.set(input, undefined);
  }

  has(memberId?: string) {
    for (const [input, stopping] of this.inputs) {
      if (!stopping && !input.live()) this.inputs.delete(input);
      else if (!memberId || input.memberId === memberId) return true;
    }
    return false;
  }

  advance(sessionId?: string) {
    if (this.retired) return false;
    if (this.isPaused?.()) return this.has();
    let current = sessionId;
    for (const [input, stopping] of this.inputs) {
      if (!stopping && !input.live()) this.inputs.delete(input);
      else if (input.claimed || !input.admit || stopping) current ??= input.sessionId;
    }
    let blocked = false;
    for (const input of this.inputs.keys()) {
      if (!input.admit) continue;
      if (current && current !== input.sessionId) { blocked = true; continue; }
      current = input.sessionId;
      input.admit();
      input.admit = undefined;
    }
    return blocked && !sessionId;
  }

  stopLive() {
    this.generation++;
    const pending: Promise<void>[] = [];
    for (const [input, stopping] of this.inputs) {
      if (stopping) pending.push(stopping);
      else if (!input.live()) this.inputs.delete(input);
      else {
        const task = this.stopInput(input);
        this.inputs.set(input, task);
        pending.push(task);
      }
    }
    if (!pending.length) return;
    return Promise.allSettled(pending).then(results => {
      if (results.some(result => result.status === 'rejected')) throw new Error('IM_ANSWER_STOP_FAILED');
    });
  }

  private async stopInput(input: AnswerInput) {
    try {
      await input.stop();
      this.inputs.delete(input);
    } catch (error) {
      this.inputs.set(input, undefined);
      log.warn('Failed to stop IM answer', sanitizeSendOutcomeError(error));
      throw new Error('IM_ANSWER_STOP_FAILED');
    }
  }

  retire() {
    this.retired = true;
    this.schedule = undefined;
    this.isPaused = undefined;
    return this.stopLive();
  }
}

interface QuestionRoute {
  guestAnswerOwner?: GuestQuestionOwner;
  memberId?: string;
  kind: 'telegram' | 'channel' | 'guest-im';
  activate(session: object, clientId?: string): void | (() => void);
  source?: SendOrigin;
  answerOrigin: SendOrigin;
  permissions?: { session: Session; policy: TurnPermissionPolicy };
  guest?: boolean;
  owner?: boolean;
  group?: boolean;
}
const routes = new WeakMap<SendOrigin, QuestionRoute>();
export const TELEGRAM_QUESTION_ORIGIN = Symbol('telegram-question-origin');
export const QUESTION_DISPATCH = Symbol('question-dispatch');

export function telegramQuestionOrigin(
  activate: (session: object) => void,
  permissions?: QuestionRoute['permissions'],
  options?: { guest?: boolean; group?: boolean },
): SendOrigin {
  const origin: SendOrigin = { kind: 'user', surface: 'im' };
  const route: QuestionRoute = {
    kind: 'telegram',
    activate,
    answerOrigin: { kind: 'user' },
    permissions,
    ...(options?.guest ? { guest: true } : {}),
    ...(options?.group ? { group: true } : {}),
  };
  routes.set(origin, route);
  routes.set(route.answerOrigin, route);
  return origin;
}

export function questionAnswerOwner(origin?: SendOrigin | null) {
  return origin ? routes.get(origin)?.guestAnswerOwner : undefined;
}

export function guestImQuestionOrigin(
  permissions?: QuestionRoute['permissions'],
  guestAnswerOwner?: GuestQuestionOwner,
  memberId?: string,
): SendOrigin {
  const origin: SendOrigin = { kind: 'user', surface: 'im' };
  const route: QuestionRoute = {
    kind: 'guest-im',
    guestAnswerOwner, memberId,
    activate: () => {},
    answerOrigin: { kind: 'user' },
    permissions,
    guest: true,
  };
  routes.set(origin, route);
  routes.set(route.answerOrigin, route);
  return origin;
}

export function channelQuestionAnswerOrigin(source: SendOrigin, activate: QuestionRoute['activate'], owner = false): SendOrigin {
  const answerOrigin: SendOrigin = { kind: 'user' };
  routes.set(answerOrigin, { kind: 'channel', activate, answerOrigin, source, ...(owner ? { owner: true } : {}) });
  return answerOrigin;
}

const ownerDirectImOrigins = new WeakSet<SendOrigin>();
export function ownerDirectImOrigin<T extends SendOrigin>(origin: T): T { ownerDirectImOrigins.add(origin); return origin; }
export function isOwnerDirectImOrigin(origin: SendOrigin | null | undefined): boolean { return !!origin && ownerDirectImOrigins.has(origin); }

export function isOwnerChannelQuestionAnswer(origin: SendOrigin | null | undefined): boolean {
  const route = origin ? routes.get(origin) : undefined;
  return route?.kind === 'telegram' ? route.guest !== true && route.group !== true : route?.owner === true;
}

export function questionSourceTurn(origin: SendOrigin): SendOrigin {
  return routes.get(origin)?.source ?? origin;
}

export function hasChannelQuestionRoute(origin?: SendOrigin | null): origin is SendOrigin {
  return !!origin && routes.has(origin);
}

export function hasTelegramQuestionRoute(origin?: SendOrigin | null): origin is SendOrigin {
  return hasChannelQuestionRoute(origin) && routes.get(origin)?.kind === 'telegram';
}

export function isGuestChannelQuestionOrigin(origin?: SendOrigin | null): boolean {
  return !!origin && routes.get(origin)?.guest === true;
}

export function activateTelegramQuestionReply(origin: SendOrigin | undefined, session: object, clientId?: string) {
  const route = origin && routes.get(origin);
  if (route) return route.source ? route.activate(session, clientId) : route.activate(session);
}

type QueuedAnswer = AgentInputQueuedMessage & {
  [QUESTION_DISPATCH]?: SessionSendOptions['waitForDispatch'];
  [TELEGRAM_QUESTION_ORIGIN]?: Pick<AgentInputQueuedMessage, 'clientId' | 'text' | 'persistedContent'> & { origin: SendOrigin };
};

export function stampTelegramQuestionAnswer(item: QueuedAnswer, origin: SendOrigin): void {
  item[TELEGRAM_QUESTION_ORIGIN] = { origin, clientId: item.clientId, text: item.text, persistedContent: item.persistedContent };
  if (isGuestChannelQuestionOrigin(origin)) {
    item.channelGuestInput = true;
  }
}

export function questionDispatchGuard(item: QueuedAnswer) {
  return item[QUESTION_DISPATCH];
}

export function telegramQuestionAnswerOrigin(item: QueuedAnswer): SendOrigin | undefined {
  const receipt = item[TELEGRAM_QUESTION_ORIGIN];
  if (!receipt || receipt.clientId !== item.clientId || receipt.text !== item.text ||
      receipt.persistedContent !== item.persistedContent || item.files?.length || item.sessionRefs?.length ||
      item.mentions?.length || item.agentReferences?.length || item.contextFiles?.length || item.mergedDeliveryClientIds?.length) return;
  return routes.get(receipt.origin)?.answerOrigin;
}

export function inheritTelegramQuestionRetry(previous: QueuedAnswer, retry: QueuedAnswer): void {
  if (previous.channelGuestInput) retry.channelGuestInput = true;
  if (previous[QUESTION_DISPATCH]) retry[QUESTION_DISPATCH] = previous[QUESTION_DISPATCH];
  const origin = telegramQuestionAnswerOrigin(previous);
  if (origin) stampTelegramQuestionAnswer(retry, origin);
}

export async function withTelegramQuestionPolicy(
  origin: SendOrigin | undefined,
  session: object,
  send: (options: Partial<SessionSendOptions>) => Promise<SessionSendResult>,
): Promise<SessionSendResult> {
  if (questionAnswerOwner(origin)?.retired) throw new Error('Question runtime changed');
  const permissions = origin && routes.get(origin)?.permissions;
  if (!permissions) return send({});
  if (permissions.session !== session) throw new Error('Question runtime changed');
  return withImTurnPermissions(permissions, send);
}

export async function withImTurnPermissions<Result extends SessionSendResult>(
  permissions: { session: Session; policy: TurnPermissionPolicy },
  send: (options: Partial<SessionSendOptions>) => Promise<Result>,
): Promise<Result> {
  let restore = () => {};
  let unsubscribe = () => {};
  let unsubscribeStatus = () => {};
  const cleanup = () => {
    unsubscribe();
    unsubscribeStatus();
    restore();
    restore = () => {};
  };
  try {
    const result = await send({
      turnPermissionPolicy: permissions.policy,
      afterTurnReserved: async () => {
        const generation = permissions.session.getTurnGeneration();
        await beginTemporaryImPermission(permissions.session, cleanup => { restore = cleanup; },
          () => log.warn('temporary question permission cleanup failed'));
        unsubscribe = permissions.session.onEvent(event => {
          const terminal = permissions.session.getObservedCurrentTurnTerminal();
          if (permissions.session.getTurnGeneration() === generation &&
              event.sessionInstanceId === permissions.session.instanceId &&
              event.sessionTurnGeneration === generation && terminal.generation === generation &&
              terminal.kind !== 'none' && event.turnScope !== 'background' && !event.agentMeta?.parentUuid &&
              (isProductTurnDoneEvent(event) || isTerminalAgentErrorEvent(event))) cleanup();
        });
        unsubscribeStatus = permissions.session.onStatusChange(status => {
          if (status === 'closed' || status === 'error') cleanup();
        });
      },
    });
    if (!result.accepted) cleanup();
    return result;
  } catch (error) { cleanup(); throw error; }
}
