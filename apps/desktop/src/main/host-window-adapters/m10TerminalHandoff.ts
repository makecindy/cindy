import { randomUUID } from 'node:crypto';
import type { ExitInfo } from '../terminal/ptyManager.js';
import { throwIpcError } from '../utils/ipcValidate.js';

export type TerminalOutput = { generation: number; instance: string } & ({ chunk: string } | { exit: ExitInfo });

export interface TerminalDocument {
  document: object;
  owner: string;
  ownerGeneration: number;
  signal: AbortSignal;
  assertCurrent(): void;
}

export interface TerminalDestination extends TerminalDocument {
  deliver(event: TerminalOutput): void;
}

export interface TerminalTicket {
  id: string;
  generation: number;
  deviceId: string;
}

export interface TerminalWindowPort {
  select(opener: TerminalDocument, deviceId: string, signal: AbortSignal): Promise<TerminalDestination>;
  present(target: object, ticket: Readonly<TerminalTicket>, signal: AbortSignal): Promise<void>;
}

function stale(): never {
  return throwIpcError('PRECONDITION_FAILED', 'Terminal document changed');
}

export function createM10TerminalHandoff(windows: TerminalWindowPort) {
  const pending = new Map<string, (document: object, ticket: TerminalTicket) => boolean>();
  const bindings = new WeakMap<object, AbortController>();
  let sequence = 0;

  function claim(document: object, ticket: TerminalTicket) {
    return pending.get(ticket.id)?.(document, ticket) ?? false;
  }

  async function handoff(opener: TerminalDocument, deviceId: string, lifetime: AbortSignal) {
    const origin = AbortSignal.any([opener.signal, lifetime]);
    origin.throwIfAborted();
    opener.assertCurrent();
    const destination = await windows.select(opener, deviceId, origin);
    const { document, owner, ownerGeneration } = destination;
    const retirement = new AbortController();
    const signal = AbortSignal.any([origin, destination.signal, retirement.signal]);
    const check = () => {
      signal.throwIfAborted();
      opener.assertCurrent();
      destination.assertCurrent();
      if (!document || document === opener.document || owner !== opener.owner ||
          ownerGeneration !== opener.ownerGeneration || destination.document !== document ||
          destination.owner !== owner || destination.ownerGeneration !== ownerGeneration) stale();
    };
    check();
    const ticket = Object.freeze({ id: randomUUID(), deviceId, generation: ++sequence });
    let claimed = false;
    pending.set(ticket.id, (sender, attempt) => {
      if (claimed || sender !== document || attempt.deviceId !== deviceId || attempt.generation !== ticket.generation) return false;
      check();
      pending.delete(ticket.id);
      claimed = true;
      const prior = bindings.get(document);
      bindings.set(document, retirement);
      prior?.abort();
      return true;
    });
    const remove = () => pending.delete(ticket.id);
    signal.addEventListener('abort', remove, { once: true });
    try {
      await windows.present(document, ticket, signal);
      check();
      if (!claimed || bindings.get(document) !== retirement) stale();
      return {
        document, owner, ownerGeneration, signal, deviceId, generation: ticket.generation,
        assertCurrent: check,
        deliver(event: TerminalOutput) {
          check();
          if (event.generation !== ticket.generation) stale();
          destination.deliver(event);
        },
      };
    } catch (error) {
      retirement.abort();
      throw error;
    } finally {
      signal.removeEventListener('abort', remove);
      remove();
    }
  }

  return { claim, handoff };
}

export function terminalInputEvents(
  target: TerminalDocument,
  generation: number,
  instance: string,
  send: {
    write(sender: object, generation: number, instance: string, data: unknown): void;
    resize(sender: object, generation: number, instance: string, cols: unknown, rows: unknown): void;
  },
) {
  const { document } = target;
  function accepts(sender: object, epoch: unknown) {
    if (sender !== document || target.signal.aborted || target.document !== document || epoch !== generation) return false;
    try { target.assertCurrent(); return true; } catch { return false; }
  }
  return {
    write(sender: object, epoch: unknown, data: unknown) {
      if (accepts(sender, epoch)) send.write(document, generation, instance, data);
    },
    resize(sender: object, epoch: unknown, cols: unknown, rows: unknown) {
      if (accepts(sender, epoch)) send.resize(document, generation, instance, cols, rows);
    },
  };
}
