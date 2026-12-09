import { randomUUID } from 'node:crypto';
import { matchesHostIpcOwnerStamp, type HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';

const host = randomUUID();
let sequence = 0;

export function nextHostProjectionVersion() {
  return { host, sequence: ++sequence };
}

export class HostTurnErrorReceipts {
  private readonly current = new WeakMap<object, { instance: string; reservation?: { row: string; owner: HostIpcOwnerStamp }; persistId?: string; committedOwner?: HostIpcOwnerStamp }>();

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

  commit(session: object | undefined, instance: unknown, persistId: string, owner?: HostIpcOwnerStamp): boolean {
    const entry = session && this.current.get(session);
    if (!entry || entry.instance !== instance || !persistId) return false;
    entry.persistId = persistId;
    entry.committedOwner = owner;
    return true;
  }

  reserve(session: object | undefined, instance: string, persistId: string, owner: HostIpcOwnerStamp): boolean {
    const entry = session && this.current.get(session);
    if (!entry || entry.instance !== instance) return false;
    entry.reservation = { row: persistId, owner };
    return true;
  }

  reservedRow(session: object | undefined, instance: unknown, owner: HostIpcOwnerStamp): string | undefined {
    const entry = session && this.current.get(session);
    return entry?.instance === instance && entry?.reservation && matchesHostIpcOwnerStamp(entry.reservation.owner, owner)
      ? entry.reservation.row : undefined;
  }

  read(session: object | undefined, instance: unknown, owner?: HostIpcOwnerStamp): string | undefined {
    const entry = session && this.current.get(session);
    return entry && entry.instance === instance && (!entry.committedOwner || (owner && matchesHostIpcOwnerStamp(entry.committedOwner, owner)))
      ? entry.persistId : undefined;
  }
}
