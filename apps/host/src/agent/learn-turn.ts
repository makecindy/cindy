import { addAbortListener } from 'node:events';
import { isTerminalAgentErrorEvent, type AgentEvent, type Session } from '@cindy/maker-core';
import { isTurnContinuationBoundaryEvent } from '@cindy/maker-shared/turn-continuation';
import type { LearnTurnDriver } from '../../../desktop/src/main/learn-host/controllerCore.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import type { ExclusiveTurnReservation } from './exclusive-turn-dispatch.js';

type LearnEngine = Pick<Session, 'id' | 'instanceId' | 'send'>;
type Receipt = ExclusiveTurnReservation<LearnEngine>;
type Dispatch = (
  session: LearnEngine,
  signal: AbortSignal,
  check: () => void,
  accept: () => void,
  reserve: (generation: number, observe: (event: AgentEvent, phase?: 'segment' | 'settled-segment') => void) => Receipt,
) => Promise<Receipt | undefined>;

interface LearnInput {
  withLearnTurn(id: string, signal: AbortSignal, check: () => void, dispatch: Dispatch): Promise<Receipt | undefined>;
  drainLearnTurn(receipt: Receipt): Promise<void>;
  learnRevisionActive(...args: Parameters<LearnTurnDriver['revisionActive']>): boolean;
  learnRevisionSettled(...args: Parameters<LearnTurnDriver['revisionSettled']>): Promise<boolean>;
  discardLearnRevision(
    session: Parameters<LearnTurnDriver['discardRevision']>[0],
    check: () => void,
    discard: () => Promise<void>,
  ): Promise<void>;
}

export function createHostLearnTurnDriver(input: LearnInput, assertWritable: () => void): LearnTurnDriver {
  return {
    revisionActive: (session, event) => input.learnRevisionActive(session, event),
    async retireRevision(session) {
      if (!('close' in session) || typeof session.close !== 'function') {
        throwIpcError('PRECONDITION_FAILED', 'Learn revision session closure cannot be confirmed');
      }
      await session.close();
    },
    discardRevision: (session, discard, assertAuthorized) => input.discardLearnRevision(session, () => {
      assertWritable();
      assertAuthorized?.();
    }, discard),
    async revisionSettled(session, event) {
      if (!await input.learnRevisionSettled(session, event)) return false;
      assertWritable();
      return true;
    },
    start(expectedSession, { message, persist, observe }) {
      const controller = new AbortController();
      let reserved: Receipt | undefined;
      let dispatched = false;
      let terminal: AgentEvent | undefined;
      const receive = (event: AgentEvent, phase?: 'segment' | 'settled-segment') => {
        if (phase === 'segment' || terminal) return;
        if ((event.type === 'done' && !isTurnContinuationBoundaryEvent(event)) || isTerminalAgentErrorEvent(event)) {
          terminal = event;
        } else {
          observe(event);
        }
      };

      const dispatch = input.withLearnTurn(expectedSession.id, controller.signal, assertWritable,
        async (session, signal, check, accept, reserve) => {
          if (!Object.is(session, expectedSession)) throwIpcError('PRECONDITION_FAILED', 'Learn session was replaced');
          check();
          const response = await session.send(message, {
            signal,
            beforeProviderStart: check,
            onTurnReserved: generation => { reserved = reserve(generation, receive); },
            onAccepted: async () => {
              check();
              await persist(check);
              check();
            },
            onDispatching: () => { check(); dispatched = true; },
          });
          if (!response.accepted) return undefined;
          accept();
          return reserved;
        });

      const done = (async () => {
        const receipt = await dispatch;
        controller.signal.throwIfAborted();
        if (!receipt) throwIpcError('PRECONDITION_FAILED', 'Learn turn was not dispatched');
        await untilCancelled(receipt.settled, controller.signal);
        await untilCancelled(receipt.drained, controller.signal);
        assertWritable();
        if (!terminal) throwIpcError('PRECONDITION_FAILED', 'Learn turn ended without a provider result');
        return terminal;
      })();
      let stopping: Promise<void> | undefined;
      return {
        done,
        stop() {
          return stopping ??= (async () => {
            controller.abort();
            if (reserved && dispatched) await input.drainLearnTurn(reserved);
            await dispatch.catch(() => undefined);
          })().catch(error => {
            stopping = undefined;
            throw error;
          });
        },
      };
    },
  };
}

async function untilCancelled(work: Promise<void>, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  const cancelled = Promise.withResolvers<never>();
  const listener = addAbortListener(signal, () => cancelled.reject(signal.reason));
  try { await Promise.race([work, cancelled.promise]); }
  finally { listener[Symbol.dispose](); }
}
