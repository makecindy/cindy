import { realpathSync } from 'node:fs';
import { ownerScopedPath } from '../../../../desktop/src/main/dataOwnerPath.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import type { HostAssemblySources } from '../context.js';
import type { SharedWiringServices } from './services.js';

export type Wave4MarketServices = Pick<SharedWiringServices,
  'profileDir' | 'admission' | 'sessionControlAdmission' | 'readSessionOwnerStamp' | 'taskWriteAdmission' | 'captureWave4'
>;

function unavailable(): never {
  throwIpcError('PRECONDITION_FAILED', 'The original market profile is unavailable');
}

export function wireWave4Market(ports: Wave4MarketServices) {
  return {
    captureMarketOperation(request, channel) {
      const operation = ports.captureWave4(request)?.operation('accountMarket', channel);
      return operation ?? unavailable();
    },
    captureMarketRead() {
      const lease = ports.admission;
      const admission = ports.sessionControlAdmission;
      const session = admission?.current();
      const owner = ports.readSessionOwnerStamp()?.dataOwnerId;
      const profile = realpathSync.native(ports.profileDir);
      if (!lease || !admission || !session || !owner || lease.profile !== profile || session.profile !== profile || admission.profile !== profile)
        return unavailable();
      const delivery = {
        profile,
        assertCurrent() {
          if (ports.admission !== lease || ports.sessionControlAdmission !== admission ||
              admission.current() !== session || realpathSync.native(ports.profileDir) !== profile) unavailable();
          const original = lease as typeof lease & { assertDeliveryCurrent?(): void };
          if (typeof original.assertDeliveryCurrent === 'function') original.assertDeliveryCurrent();
          else original.assertCurrent();
        },
      };
      return {
        sessionControl: { profile, current: () => delivery },
        readOwner: ports.readSessionOwnerStamp,
        holdGeneration() {
          ports.taskWriteAdmission.assertWritable();
          session.assertCurrent();
          return ports.taskWriteAdmission.profileHoldGeneration();
        },
        marketDirectory: () => ownerScopedPath(profile, owner, 'plugin-market'),
      };
    },
  } satisfies Pick<HostAssemblySources, 'captureMarketRead' | 'captureMarketOperation'>;
}
