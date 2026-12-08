import type { User as AccountUser } from '../../desktop/src/shared/authUser.js';
import type { HostStartFailureReason } from '../../desktop/src/shared/hostStartFailure.js';

export function projectHostAuthState(input: {
  account: { authenticated: boolean; realm: string | null; error?: string };
  accountUser: AccountUser | null;
  owner: string | null;
  generation: number;
  deviceId: string | null;
  unavailable?: HostStartFailureReason | null;
}) {
  const { account, accountUser, owner } = input;
  const authenticated = Boolean(account.authenticated && accountUser && accountUser.id === owner);
  return {
    authenticated, isAuthenticated: authenticated, user: authenticated ? accountUser : null,
    realm: account.realm, owner, dataOwnerId: authenticated ? owner : null,
    mode: authenticated ? 'cloud' : 'signed-out', canEnterApp: authenticated,
    ownerGeneration: input.generation, isCanary: false, deviceId: input.deviceId,
    hasAccountDeletionReceipt: false, accountDeletionRestored: false,
    credentialStoreUnavailable: Boolean(account.error),
    ...(!authenticated && input.unavailable ? { hostUnavailable: { reason: input.unavailable } } : {}),
  };
}
