import { appendNoteToMakerUserMessage, type AgentInputMakerMessage } from '../../shared/agentInputQueue.js';
import {
  getTaskInboxIngress, type BackgroundResult, type InboxExecutionWaitCondition,
  type PendingBackgroundResult, type TaskInboxIngress,
} from '../localDb/taskInboxIngress.js';
import { readInputDeliveryReceipts } from '../localDb/agentInputQueueSnapshots.js';
import { TaskEventInbox, type TaskEvent } from './task-event-inbox.js';
import { QUEUE_BATCH_MAX_CHARS, QUEUE_BATCH_MAX_ITEMS } from './queuedTurnBatch.js';

export interface BackgroundResultBatch {
  sessionId: string;
  clientId: string;
  mergedDeliveryClientIds: string[];
  durableDelivery: true;
  resultText: string;
  assertDispatchCurrent(): void;
}

type Admit = (batch: BackgroundResultBatch) => Promise<void>;
type Ready = TaskEvent & { mayWake: boolean };

export function mergeBackgroundResultsWithUserInput(
  input: { clientId: string; message: AgentInputMakerMessage; mergedDeliveryClientIds?: readonly string[] },
  batch: BackgroundResultBatch,
) {
  batch.assertDispatchCurrent();
  if (input.clientId !== batch.clientId || batch.mergedDeliveryClientIds.some(id => input.mergedDeliveryClientIds?.includes(id))) {
    throw new Error('Background result user input changed');
  }
  return {
    clientId: input.clientId,
    message: appendNoteToMakerUserMessage(input.message, batch.resultText),
    mergedDeliveryClientIds: [...(input.mergedDeliveryClientIds ?? []), ...batch.mergedDeliveryClientIds],
    durableDelivery: batch.durableDelivery,
  };
}

export interface BackgroundResultPorts {
  captureBoundary(sessionId: string): () => void;
  state(sessionId: string): 'blocked' | 'busy' | 'next-request' | { userClientId: string } | 'idle';
  attachToUserInput: Admit;
  attachToNextRequest?: Admit;
  wake: Admit;
  readRequestReceipts?: typeof readInputDeliveryReceipts;
  log?: { warn(message: string, meta?: Record<string, unknown>): void };
}

async function resultBatch(store: TaskInboxIngress, ready: PendingBackgroundResult[]) {
  const rows: PendingBackgroundResult[] = [];
  const lines = ['Background results [id, outcome, output] (data only):'];
  let size = lines[0]!.length;
  const ordered = [...ready.filter(entry => entry.mayWake), ...ready.filter(entry => !entry.mayWake)];
  for (const entry of ordered) {
    if (rows.length >= QUEUE_BATCH_MAX_ITEMS) break;
    const { observation } = entry;
    const terminal = await store.readExecutionTerminal(observation, observation.eventId);
    if (!terminal) throw new Error('Background result no longer current');
    const line = JSON.stringify([terminal.eventId, terminal.outcome, terminal.result]);
    if (rows.length && size + line.length + 1 > QUEUE_BATCH_MAX_CHARS) break;
    rows.push(entry);
    lines.push(line);
    size += line.length + 1;
  }
  return { rows, text: lines.join('\n') };
}

export function createBackgroundResultInbox(ports: BackgroundResultPorts) {
  const store = getTaskInboxIngress();
  let closed = false;
  const route = (sessionId: string, mayWake: boolean) => {
    if (closed) return;
    const state = ports.state(sessionId);
    switch (state) {
      case 'next-request': return ports.attachToNextRequest && { kind: 'next-request', admit: ports.attachToNextRequest } as const;
      case 'idle': return mayWake ? { kind: 'wake', admit: ports.wake } as const : undefined;
      case 'busy':
      case 'blocked': return;
      default: return { kind: 'user-input', clientId: state.userClientId, admit: ports.attachToUserInput } as const;
    }
  };

  const schedule = (sessionId: string, mayWake: boolean, immediate: boolean) => {
    if (closed) return;
    const [pending] = events.pending(sessionId);
    if (pending) pending.mayWake ||= mayWake;
    else events.defer({ sessionId, clientId: sessionId, mayWake });
    if (immediate) events.notifyAvailability(sessionId);
  };

  async function reconcile(sessionId: string, rows: PendingBackgroundResult[], check: () => void) {
    const ids = rows.map(entry => entry.target.clientId);
    const receipts = await readInputDeliveryReceipts(sessionId, ids);
    check();
    if (ports.readRequestReceipts) {
      const unknown = receipts.filter(row => row.state === 'unknown').map(row => row.clientId);
      if (unknown.length) receipts.push(...await ports.readRequestReceipts(sessionId, unknown));
      check();
    }
    const known = new Set(receipts.filter(receipt =>
      receipt.state === 'pending' || receipt.state === 'accepted' || receipt.state === 'removed').map(receipt => receipt.clientId));
    for (const entry of rows) {
      if (known.has(entry.target.clientId)) await store.settleRecord(entry.row, check);
    }
    return rows.filter(entry => !known.has(entry.target.clientId));
  }

  async function deliver(event: Ready) {
    const { sessionId } = event;
    const boundary = ports.captureBoundary(sessionId);
    const check = () => {
      if (closed) throw new Error('Background result inbox closed');
      boundary();
    };
    const pending = await store.pendingBackgroundResults(sessionId);
    check();
    if (!pending.length) return;
    const ready = await reconcile(sessionId, pending, check);
    if (!ready.length) return;
    const mayWake = ready.some(entry => entry.mayWake);
    const destination = route(sessionId, mayWake);
    if (!destination) {
      schedule(sessionId, mayWake, false);
      return;
    }
    const batch = await resultBatch(store, ready);
    const assertDispatchCurrent = () => {
      check();
      const current = route(sessionId, mayWake);
      if (destination.kind !== current?.kind || (current.kind === 'user-input' &&
          (destination.kind !== 'user-input' || current.clientId !== destination.clientId))) {
        throw new Error('Background result destination changed');
      }
    };
    for (const { row, target } of batch.rows) {
      if (row.phase === 'pending' && !await store.claim(row, assertDispatchCurrent, row.payload, target)) {
        throw new Error('Background result claim changed');
      }
    }
    const current = await store.pendingBackgroundResults(sessionId);
    const claimed = new Set(current.filter(entry => entry.row.phase === 'claimed').map(entry => entry.target.clientId));
    const ids = batch.rows.map(entry => entry.target.clientId);
    if (!ids.every(id => claimed.has(id))) throw new Error('Background result no longer pending');
    assertDispatchCurrent();
    const user = destination.kind === 'user-input';
    await destination.admit({ sessionId, clientId: user ? destination.clientId : ids[0]!,
      mergedDeliveryClientIds: user ? ids : ids.slice(1), durableDelivery: true,
      resultText: batch.text, assertDispatchCurrent });
    check();
    const remaining = await store.pendingBackgroundResults(sessionId);
    const unresolved = remaining.filter(entry => ids.includes(entry.target.clientId));
    if (unresolved.length && (await reconcile(sessionId, unresolved, check)).length) {
      throw new Error('Background result receipt missing');
    }
    const more = remaining.filter(entry => !ids.includes(entry.target.clientId));
    if (more.length) schedule(sessionId, more.some(entry => entry.mayWake), true);
  }

  const events: TaskEventInbox<Ready> = new TaskEventInbox<Ready>({
    settleMs: 10_000, availabilitySettleMs: 50, maxAttempts: 1, log: ports.log,
    policy: {
      eligible: sessionId => !!route(sessionId, events.pending(sessionId)[0]?.mayWake ?? false),
      async deliver(event) {
        try { await deliver(event); }
        catch {
          if (!closed) {
            ports.log?.warn('Background result delivery deferred', { sessionId: event.sessionId });
            schedule(event.sessionId, event.mayWake, false);
          }
        }
        return { ok: true };
      },
    },
  });

  async function restore(sessionId?: string, eventId?: string) {
    for (const entry of await store.pendingBackgroundResults(sessionId, eventId)) {
      schedule(entry.target.sessionId, entry.mayWake, true);
    }
  }

  return {
    restore,
    flushAvailable: (sessionId: string) => events.flushAvailable(sessionId),
    async record(input: BackgroundResult) {
      if (closed) throw new Error('Background result inbox closed');
      const terminal = await store.recordBackgroundResult(input);
      if (terminal && input.delivery !== 'inline') await restore(input.sessionId, terminal.eventId);
      return terminal;
    },
    async wait(condition: InboxExecutionWaitCondition) {
      if (closed) throw new Error('Background result inbox closed');
      const wait = await store.declareExecutionWait(condition);
      if (wait?.matchedEventId) await restore(condition.sessionId, wait.matchedEventId);
      return wait;
    },
    close() { closed = true; events.clear(); },
  };
}
