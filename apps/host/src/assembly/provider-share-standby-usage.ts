import {
  createStandbyUsageCore, createStandbyUsageStore, type StandbyUsageScope,
} from '../agent/wave4/providerShareStandbyUsageCore.js';
import type { StandbyFileIo } from '../agent/wave4/providerShareStandbyFileCore.js';

export type HostStandbyUsageScope = StandbyUsageScope & { io: StandbyFileIo };

export function createHostStandbyUsage(scope: HostStandbyUsageScope, live: () => HostStandbyUsageScope | null,
  now: () => number = Date.now) {
  if (!scope.owner || !scope.device || !scope.endpoint || !scope.signal || scope.signal.aborted || !scope.io ||
    ![live, now, scope.guard, scope.routes, scope.send, scope.io.stamp, scope.io.read, scope.io.write]
      .every(port => typeof port === 'function')) {
    throw new Error('Standby usage requires a login and all ports');
  }
  return createStandbyUsageCore(scope, live, createStandbyUsageStore(scope.io), now);
}
