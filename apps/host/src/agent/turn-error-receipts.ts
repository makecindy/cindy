import { randomUUID } from 'node:crypto';

const host = randomUUID();
let sequence = 0;

export function nextHostProjectionVersion() {
  return { host, sequence: ++sequence };
}

export class HostTurnErrorReceipts {
  private readonly current = new WeakMap<object, { instance: string; persistId?: string }>();

  observe(session: object): string {
    const entry = { instance: randomUUID() };
    this.current.set(session, entry);
    return entry.instance;
  }

  clear(session: object): void {
    this.current.delete(session);
  }

  has(session: object | undefined, instance: unknown): boolean {
    const entry = session && this.current.get(session);
    return Boolean(entry && entry.instance === instance);
  }

  commit(session: object | undefined, instance: unknown, persistId: string): boolean {
    const entry = session && this.current.get(session);
    if (!entry || entry.instance !== instance || !persistId) return false;
    entry.persistId = persistId;
    return true;
  }

  read(session: object | undefined, instance: unknown): string | undefined {
    const entry = session && this.current.get(session);
    return entry && entry.instance === instance ? entry.persistId : undefined;
  }
}
