import {
  createStandbyGuestsCore, type StandbyGuestsScope, type StandbyLeases,
} from '../agent/wave4/providerShareStandbyGuestsCore.js';

export function createHostStandbyGuests(scope: StandbyGuestsScope, live: () => StandbyGuestsScope | null,
  leases: () => StandbyLeases, now: () => number = Date.now,
  mono: () => number = now === Date.now ? () => performance.now() : now) {
  if (!scope.owner || !scope.device || !scope.endpoint || !scope.signal || scope.signal.aborted ||
    ![live, leases, now, mono, scope.guard, scope.route, scope.enabled, scope.pending, scope.read, scope.replace, scope.cleanup,
      scope.prepare, scope.accept, scope.complete].every(port => typeof port === 'function')) {
    throw new Error('Standby guests require a login and all ports');
  }
  return createStandbyGuestsCore(scope, live, leases, now, mono);
}
