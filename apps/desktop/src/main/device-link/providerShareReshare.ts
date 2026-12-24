import { providerShareGuestAccess } from './providerShareHost.js';
import {
  isProviderShareReshareApproved, normalizeProviderShareReshareFile,
  readProviderShareReshares, syncProviderShareReshare,
} from './providerShareReshareStore.js';
import {
  createProviderShareReshareSync, providerShareResharePeerOf, type ProviderShareReshareEvents,
} from './providerShareReshareSyncCore.js';

export { providerShareResharePeerOf, type ProviderShareReshareEvents } from './providerShareReshareSyncCore.js';
export {
  decideProviderShareReshare,
  isProviderShareReshareApproved,
  listProviderShareReshares,
  pruneProviderShareReshares,
  syncProviderShareReshare,
  type ProviderShareResharePeer,
  type ProviderShareReshareRecord,
  type ProviderShareReshareSyncResult,
} from './providerShareReshareStore.js';

let events: ProviderShareReshareEvents | null = null;
let revision = 0;
const execution = createProviderShareReshareSync(controller => {
  const epoch = revision;
  const check = () => {
    if (epoch !== revision || !providerShareGuestAccess(controller)) {
      throw new Error('[REMOTE_AGENT_INVALID] reshare is only for shared users');
    }
  };
  return {
    revision: epoch,
    check, confirm: check,
    read: () => readProviderShareReshares(),
    sync: (peer, entries) => syncProviderShareReshare(peer, entries, Date.now(), check),
    published(synced) {
      if (epoch !== revision) return;
      if (synced.droppedApproved.length > 0) events?.revoked(synced.droppedApproved);
      if (synced.added.length > 0) events?.requested(synced.added);
      else if (synced.changed) events?.changed();
    },
  };
});

export function setProviderShareReshareEvents(next: ProviderShareReshareEvents | null): void {
  events = next;
  if (!next) {
    revision++;
    execution.clear();
  }
}

export const handleProviderShareReshare = execution.sync;

export function providerShareReshareAllows(controller: string, key: string | undefined): boolean {
  const peer = providerShareResharePeerOf(controller);
  return !!peer && isProviderShareReshareApproved(peer, key);
}

export const __testing = { normalize: normalizeProviderShareReshareFile };
