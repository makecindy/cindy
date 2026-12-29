import { matchesHostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import type { DocumentRegistration } from '../../assembly/request-document.js';
import type { HostWindowEndorsement } from '../../host-confirmations.js';
import { requireHostWindowBinding } from '../../ipc/document-lifetime.js';
import { createAnalyticsOwner, type AnalyticsOwnerPorts } from './analyticsOwner.js';

export type AnalyticsWindowPorts = Omit<AnalyticsOwnerPorts, 'signedOutDocument'>;

function reject(): never {
  return throwIpcError('PERMISSION_DENIED', 'Original statistics window unavailable');
}

export function createAnalyticsWindowCore(ports: AnalyticsWindowPorts) {
  const stamp = Object.freeze({ ...ports.authority.readOwnerStamp() });
  if (!stamp.dataOwnerId) reject();
  const registrations = new WeakMap<DocumentRegistration, HostWindowEndorsement>();
  const peers = new Map<string, DocumentRegistration>();
  const identities = new WeakMap<DocumentRegistration, string>();
  let closed = false;

  function registered(registration: DocumentRegistration, proof: HostWindowEndorsement) {
    if (closed || registration.signal.aborted || registrations.has(registration) ||
        !matchesHostIpcOwnerStamp(stamp, registration.owner)) return;
    registrations.set(registration, Object.freeze({ ...proof }));
    registration.signal.addEventListener('abort', () => {
      registrations.delete(registration);
      const peer = identities.get(registration);
      if (peer && peers.get(peer) === registration) peers.delete(peer);
    }, { once: true });
  }

  const captureDocument: AnalyticsWindowPorts['captureDocument'] = (ctx, lease) => {
    const binding = requireHostWindowBinding(ctx);
    const scope = ports.captureDocument(ctx, lease) ?? reject();
    const registration = scope.registration;
    const proof = registrations.get(registration);
    if (!proof || binding.windowRole !== proof.windowRole || binding.connectionGeneration !== proof.connectionGeneration ||
        !matchesHostIpcOwnerStamp(registration.owner, stamp) || registration.signal.aborted || closed) reject();
    const peer = ports.peer(registration);
    if (!peer?.trim() || peers.has(peer) && peers.get(peer) !== registration ||
        identities.has(registration) && identities.get(registration) !== peer) reject();
    scope.assertCurrent();
    peers.set(peer, registration);
    identities.set(registration, peer);
    return scope;
  };
  const owner = createAnalyticsOwner({
    get nativeInstance() { return ports.nativeInstance; },
    get authority() { return ports.authority; },
    get analyticsReporter() { return ports.analyticsReporter; },
    admission: () => ports.admission(),
    signedOutDocument: () => null,
    captureDocument,
    peer(registration) {
      const peer = identities.get(registration);
      return !closed && peer && peers.get(peer) === registration && ports.peer(registration) === peer ? peer : null;
    },
  });
  return {
    registered, owner,
    retire() {
      closed = true;
      peers.clear();
      return owner.retire();
    },
  };
}
