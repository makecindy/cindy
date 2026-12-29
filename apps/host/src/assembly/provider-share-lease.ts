import { createShareLeaseCore, type ShareLeaseScope } from '../agent/wave4/providerShareLeaseCore.js';

export function createHostShareLease(scope: ShareLeaseScope, live: () => ShareLeaseScope | null,
  clock?: { wall(): number; mono(): number }) {
  if (!scope.owner || !scope.device || scope.signal.aborted || ![scope.control, scope.provider, scope.fence, scope.proof,
    scope.check, scope.running, scope.origin, scope.receive, scope.suppress, scope.availability?.prepare,
    scope.availability?.accept, scope.availability?.complete, live].every(port => typeof port === 'function')) {
    throw new Error('Share leases require a login and all ports');
  }
  return createShareLeaseCore(scope, live, clock);
}
