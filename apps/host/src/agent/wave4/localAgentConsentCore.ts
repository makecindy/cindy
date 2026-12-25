import { randomUUID } from 'node:crypto';
import type { LocalAgentPrompt } from '../../../../desktop/src/main/local-agent/serviceCore.js';
import {
  isLocalAgentConfirmationAnswer,
  isLocalAgentConfirmationApproved,
  type LocalAgentConfirmationAnswer,
} from '../../../../desktop/src/shared/localAgent.js';
import type { DocumentRegistration } from '../../assembly/request-document.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';

type Prompt = LocalAgentPrompt & { ticket: string };
type Origin = {
  registration: DocumentRegistration;
  signal: AbortSignal;
  current(): boolean;
};

export function createLocalAgentConsent() {
  let waiter: { origin: Origin; send(value: Prompt | boolean): void } | undefined;
  let pending: { origin: Origin; ticket: string; decide(answer: LocalAgentConfirmationAnswer): void } | undefined;
  let dirty = false;
  return {
    changed() {
      if (waiter) waiter.send(true);
      else dirty = true;
    },
    async next(origin: Origin, request: AbortSignal) {
      if (waiter || pending || !origin.current()) throwIpcError('PRECONDITION_FAILED', 'Confirmation already active');
      if (dirty) {
        dirty = false;
        return true;
      }
      const result = Promise.withResolvers<Prompt | boolean>();
      const stop = () => result.resolve(false);
      const timer = setTimeout(stop, 15_000);
      waiter = { origin, send: result.resolve };
      const life = AbortSignal.any([request, origin.signal]);
      life.addEventListener('abort', stop, { once: true });
      try {
        return await result.promise;
      } finally {
        clearTimeout(timer);
        life.removeEventListener('abort', stop);
        if (waiter?.origin === origin) waiter = undefined;
      }
    },
    async confirm(copy: LocalAgentPrompt, signal: AbortSignal, register: (check: () => boolean) => void,
      source?: DocumentRegistration): Promise<LocalAgentConfirmationAnswer> {
      const listener = waiter;
      if (!listener || pending || signal.aborted) return false;
      const { origin } = listener;
      if ((source && source !== origin.registration) || !origin.current()) return false;
      const ticket = randomUUID();
      const active = () => !signal.aborted && !origin.signal.aborted && origin.current();
      const result = Promise.withResolvers<LocalAgentConfirmationAnswer>();
      const end = AbortSignal.any([signal, origin.signal, AbortSignal.timeout(120_000)]);
      const stop = () => result.resolve(false);
      end.addEventListener('abort', stop, { once: true });
      const entry = { origin, ticket, decide: result.resolve };
      pending = entry;
      waiter = undefined;
      listener.send({ ...copy, ticket });
      try {
        const decision = await result.promise;
        if (!isLocalAgentConfirmationApproved(decision) || !active()) return false;
        register(active);
        return decision;
      } finally {
        end.removeEventListener('abort', stop);
        if (pending === entry) pending = undefined;
      }
    },
    withdraw(origin: Origin, ticket: string) {
      const target = pending;
      if (!ticket || !target || target.origin !== origin || target.ticket !== ticket) return;
      pending = undefined;
      target.ticket = '';
      target.decide(false);
    },
    answer(registration: DocumentRegistration, ticket: string, response: LocalAgentConfirmationAnswer) {
      const target = pending;
      if (!ticket || !target || target.origin.registration !== registration || target.ticket !== ticket ||
          !isLocalAgentConfirmationAnswer(response)) return false;
      const active = target.origin.current();
      target.ticket = '';
      target.decide(active ? response : false);
      return active;
    },
  };
}
