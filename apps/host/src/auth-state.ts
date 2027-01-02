import { LOCAL_PROFILE_DATA_OWNER_ID } from '../../desktop/src/main/profile/profileRegistryModel.js';
import type { User as AccountUser } from '../../desktop/src/shared/authUser.js';
import type { HostStartFailureReason, HostUnavailable } from '../../desktop/src/shared/hostStartFailure.js';

export function projectHostAuthState(input: {
  account: { authenticated: boolean; realm: string | null; error?: string };
  accountUser: AccountUser | null;
  owner: string | null;
  mode?: 'local' | 'cloud' | 'signed-out';
  generation: number;
  deviceId: string | null;
  accountDeletionRestored?: boolean;
  unavailable?: HostStartFailureReason | HostUnavailable | null;
}) {
  const { account, accountUser, owner } = input;
  const local = input.mode === 'local' && owner === LOCAL_PROFILE_DATA_OWNER_ID;
  const authenticated = Boolean((input.mode === undefined || input.mode === 'cloud') && owner &&
    owner !== LOCAL_PROFILE_DATA_OWNER_ID && account.authenticated && accountUser && accountUser.id === owner);
  const hostUnavailable = !local && !authenticated && input.unavailable
    ? (typeof input.unavailable === 'string' ? { reason: input.unavailable } : input.unavailable)
    : null;
  return {
    authenticated, isAuthenticated: authenticated, user: authenticated ? accountUser : null,
    realm: local ? null : account.realm, owner: local || authenticated ? owner : null, dataOwnerId: local || authenticated ? owner : null,
    mode: local ? 'local' : authenticated ? 'cloud' : 'signed-out', canEnterApp: local || authenticated,
    ownerGeneration: input.generation, isCanary: false, deviceId: input.deviceId,
    hasAccountDeletionReceipt: false, accountDeletionRestored: authenticated && Boolean(input.accountDeletionRestored),
    credentialStoreUnavailable: !local && Boolean(account.error),
    ...(hostUnavailable ? { hostUnavailable } : {}),
  };
}
