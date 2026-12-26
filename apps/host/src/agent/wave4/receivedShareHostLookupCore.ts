import { isScopedPeer, type ProviderShareReceived } from '@cindy/device-link';
import {
  getActiveAppSession,
  getActiveDataOwnerPushStamp,
  isAppSessionBoundaryPending,
} from '../../../../desktop/src/main/appSessionState.js';
import { parseProviderShareAgentDeviceId } from '../../../../desktop/src/main/device-link/providerShareGuestCore.js';
import { getCurrentDbClientSnapshot } from '../../../../desktop/src/main/localDb/client/current.js';
import type { DataOwnerPushStamp } from '../../../../desktop/src/shared/dataOwnerPush.js';
import type { createHostDeviceLink } from '../../device-link.js';
import { captureCatalogPolicy } from './providerCatalogPolicyCore.js';
import type { HostReceivedShareAccess } from './providerShareAccessCore.js';
import type { ProviderDirectoryServices } from './receivedCatalogCore.js';

const MAX_HOST_DEVICE_ID_LENGTH = 256;

export interface ReceivedShareHostSession {
  readonly access: {
    readonly receivedShares: () => Pick<HostReceivedShareAccess, 'list' | 'removed'> | null;
  };
  readonly authority: {
    readonly current: () => boolean;
  };
  readonly ownerStamp: () => DataOwnerPushStamp;
  readonly passportId?: () => string | null | undefined;
}

export interface ReceivedShareHostLookupDeps {
  readonly services: Pick<
    ProviderDirectoryServices,
    'account' | 'accountUser' | 'currentDeviceId' | 'hostWriteRefusal' | 'sessionControlAdmission'
  >;
  readonly deviceLink: () => Pick<ReturnType<typeof createHostDeviceLink>, 'getSelfDeviceId' | 'state'> | null;
  readonly realm: 'cn' | 'global';
  readonly profile: string;
  readonly verifyRoot: () => void;
  readonly shareSession: () => ReceivedShareHostSession | null | undefined;
}

interface PinnedPassport {
  readonly db: object;
  readonly ownerId: string;
  readonly ownerGeneration: number;
  readonly passportId: string | null;
}

function normalizePassportId(value: string | null | undefined): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function validHostDeviceId(value: unknown): value is string {
  return (
    typeof value === 'string'
    && value.length > 0
    && value.length <= MAX_HOST_DEVICE_ID_LENGTH
    && value.trim() === value
    && !isScopedPeer(value)
  );
}

export function createReceivedShareHostLookup(
  deps: ReceivedShareHostLookupDeps,
): (shareId: string) => string | null {
  let pinnedPassport: PinnedPassport | null = null;

  return (shareId: string): string | null => {
    try {
      if (typeof shareId !== 'string' || !shareId || parseProviderShareAgentDeviceId(`share:${shareId}`) !== shareId) {
        return null;
      }
      deps.verifyRoot();
      const link = deps.deviceLink();
      const device = deps.services.currentDeviceId;
      const control = deps.services.sessionControlAdmission;
      const session = control?.current();
      const db = getCurrentDbClientSnapshot();
      const appSession = getActiveAppSession();
      const activeStamp = getActiveDataOwnerPushStamp();
      const accountUser = deps.services.accountUser;
      const passportId = accountUser?.passportId;
      const presentPassport = normalizePassportId(passportId);
      if (
        !link
        || !device
        || !control
        || !session
        || session.profile !== deps.profile
        || !db
        || !db.userId
        || link.getSelfDeviceId() !== device
        || link.state().status !== 'online'
        || deps.services.account.realm !== deps.realm
        || !deps.services.account.authenticated
        || accountUser?.id !== db.userId
        || appSession.mode !== 'cloud'
        || appSession.dataOwnerId !== db.userId
        || activeStamp.dataOwnerId !== db.userId
        || isAppSessionBoundaryPending()
        || deps.services.hostWriteRefusal()
      ) {
        return null;
      }
      if (
        pinnedPassport
        && pinnedPassport.db === db
        && pinnedPassport.ownerId === activeStamp.dataOwnerId
        && pinnedPassport.ownerGeneration === activeStamp.ownerGeneration
      ) {
        if (pinnedPassport.passportId === null) {
          if (presentPassport !== null) {
            pinnedPassport = {
              db,
              ownerId: activeStamp.dataOwnerId,
              ownerGeneration: activeStamp.ownerGeneration,
              passportId: presentPassport,
            };
          }
        } else if (presentPassport !== pinnedPassport.passportId) {
          return null;
        }
      } else {
        pinnedPassport = {
          db,
          ownerId: activeStamp.dataOwnerId,
          ownerGeneration: activeStamp.ownerGeneration,
          passportId: presentPassport,
        };
      }
      session.assertCurrent();
      const source = deps.shareSession();
      if (!source || !source.authority?.current?.()) return null;
      const expectedPassport = source.passportId ? normalizePassportId(source.passportId()) : null;
      if (expectedPassport !== null && presentPassport !== expectedPassport) return null;
      const stamp = source.ownerStamp?.();
      if (!stamp || stamp.dataOwnerId !== activeStamp.dataOwnerId || stamp.ownerGeneration !== activeStamp.ownerGeneration) {
        return null;
      }
      const received = source.access?.receivedShares?.();
      if (!received || received.removed(shareId)) return null;
      const rows = received.list();
      let matched: ProviderShareReceived | null = null;
      for (const row of rows) {
        if (row.shareId !== shareId) continue;
        if (matched) return null;
        matched = row;
      }
      if (!matched || matched.owner.region !== deps.realm || matched.status !== 'active' || !validHostDeviceId(matched.hostDeviceId)) {
        return null;
      }
      const policy = captureCatalogPolicy(session.profile);
      if (!policy.enabled(matched)) return null;
      policy.check();
      session.assertCurrent();
      deps.verifyRoot();
      const tailAppSession = getActiveAppSession();
      const tailStamp = getActiveDataOwnerPushStamp();
      const tailSourceStamp = source.ownerStamp?.();
      if (
        deps.deviceLink() !== link
        || link.getSelfDeviceId() !== device
        || link.state().status !== 'online'
        || deps.services.currentDeviceId !== device
        || deps.services.sessionControlAdmission !== control
        || control.current() !== session
        || getCurrentDbClientSnapshot() !== db
        || deps.services.account.realm !== deps.realm
        || !deps.services.account.authenticated
        || deps.services.accountUser?.id !== db.userId
        || deps.services.accountUser?.passportId !== passportId
        || tailAppSession.mode !== 'cloud'
        || tailAppSession.dataOwnerId !== db.userId
        || isAppSessionBoundaryPending()
        || tailStamp.dataOwnerId !== activeStamp.dataOwnerId
        || tailStamp.ownerGeneration !== activeStamp.ownerGeneration
        || !tailSourceStamp
        || tailSourceStamp.dataOwnerId !== activeStamp.dataOwnerId
        || tailSourceStamp.ownerGeneration !== activeStamp.ownerGeneration
        || (expectedPassport !== null && normalizePassportId(source.passportId?.()) !== expectedPassport)
        || deps.services.hostWriteRefusal()
        || !source.authority.current()
      ) {
        return null;
      }
      return matched.hostDeviceId;
    } catch {
      return null;
    }
  };
}
