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
  let ready = false;
  let seenReady = false;
  let recovery = 0;
  const valid = (owner: unknown): owner is Stamp => {
    const active = readOwner();
    return !!active?.dataOwnerId && matchesHostIpcOwnerStamp(owner, active);
  };
  return {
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
      pending.clear();
    },
  };
}
