import { matchesHostIpcOwnerStamp, type HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import type { HostConnectionState } from '@cindy/maker-shared/host-event-stream';
import { throwIpcError } from './utils/ipcValidate.js';

type Stamp = HostIpcOwnerStamp;
export async function deliverOrcaMemberRead<T>(readOwner: () => Stamp | null, signal: AbortSignal, invoke: () => Promise<T>) {
  const owner = readOwner();
  const check = () => {
    signal.throwIfAborted();
    const current = readOwner();
    if (!owner?.dataOwnerId || !current || !matchesHostIpcOwnerStamp(owner, current)) {
      throwIpcError('OWNER_CHANGED', 'Orca member account changed');
    }
  };
  check();
  const result = await invoke();
  check();
  return result;
}

export function createOrcaMemberRefresh(
  readOwner: () => Stamp | null, send: (leads: string[] | null, owner: Stamp) => void,
) {
  const pending = new Map<string, Stamp>();
  type InitialRead = { leads: Set<string>; owner: Stamp; notify: typeof send; forget(): void };
  const initialReads = new Map<AbortSignal, InitialRead>();
  let ready = false;
  let seenReady = false;
  let recovery = 0;
  const valid = (owner: unknown): owner is Stamp => {
    const active = readOwner();
    return !!active?.dataOwnerId && matchesHostIpcOwnerStamp(owner, active);
  };
  return {
    observeListRead(ids: unknown, signal: AbortSignal, notify: typeof send) {
      if (seenReady || signal.aborted) return;
      const owner = readOwner();
      if (!owner?.dataOwnerId) return;
      const leads = Array.isArray(ids) ? ids : [ids];
      if (!leads.length || leads.length > 200 || !leads.every(id => typeof id === 'string' && id.trim())) return;
      let read = initialReads.get(signal);
      if (read && !matchesHostIpcOwnerStamp(owner, read.owner)) {
        read.forget();
        read = undefined;
      }
      if (!read) {
        const forget = () => {
          signal.removeEventListener('abort', forget);
          initialReads.delete(signal);
        };
        read = { leads: new Set(), owner, notify, forget };
        initialReads.set(signal, read);
        signal.addEventListener('abort', forget, { once: true });
      }
      for (const id of leads) read.leads.add(id);
    },
    event(lead: string, owner: unknown) {
      if (!valid(owner)) return false;
      if (ready) send([lead], owner);
      else pending.set(lead, owner);
      return true;
    },
    state(state: HostConnectionState, subscription: Stamp | undefined) {
      if (state.status !== 'connected') {
        ready = false;
        pending.clear();
        return;
      }
      if (ready) return;
      ready = true;
      const full = state.recovery > recovery && (seenReady || state.reason !== 'initial');
      recovery = state.recovery;
      seenReady = true;
      if (valid(subscription)) {
        const leads = [...pending].filter(([, owner]) => valid(owner)).map(([lead]) => lead);
        if (full || leads.length) send(full ? null : leads, subscription);
      }
      for (const read of initialReads.values()) {
        read.forget();
        if (!full && valid(subscription) && matchesHostIpcOwnerStamp(subscription, read.owner)) {
          const missed = [...read.leads].filter(id => !valid(pending.get(id)));
          if (missed.length) read.notify(missed, subscription);
        }
      }
      pending.clear();
    },
  };
}
