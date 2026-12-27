import { createRequire } from 'node:module';
import { CindyAuthClient } from '@cindy/auth-client';
import { AUTH_SESSION_KEY } from '../../../desktop/src/main/authCredentialKeys.js';
import { decodeAccessTokenOrgSlug } from '../../../desktop/src/main/authTokenClaims.js';
import { resolveRuntimeDeviceId } from '../../../desktop/src/main/deviceId.js';
import { mapMembershipToAuthUser } from '../../../desktop/src/shared/authUser.js';
import type { hostAuthFetch } from '../auth-fetch.mjs';
import { createCredentialStore } from '../credentials/store.mjs';
import { canRegisterHostDevice, resolveSessionDevice } from './device-identity.mjs';
import { hostAccountVaultLock, refreshHostSession } from './refresh.mjs';
import { assertHostSessionRegion, type HostRegion } from './region-policy.js';

const accountRuntime = {
  createCredentialStore, CindyAuthClient, refreshHostSession, hostAccountVaultLock,
  machineId: (): (() => string) => createRequire(import.meta.url)('node-machine-id').machineIdSync,
};

export async function resolveAccountUser(options: {
  realm: HostRegion;
  epoch: number;
  baseUrl: string;
  expectedOwner: string | null;
  lastAcceptedRefreshToken: string | null;
  profile: () => string;
  packageRegion: () => HostRegion;
  stale: () => boolean;
  dispatchProfile: () => number;
  clearAccount: () => void;
  mismatch: () => Error;
  setToken: (token: string, refreshToken: string | null) => void;
  setDevice: (id: string, canRegister: () => boolean) => void;
  fetch: typeof hostAuthFetch;
}, runtime = accountRuntime) {
  const { realm, profile, packageRegion, stale } = options;
  let sequence = 0;
  const onProfileDispatch = () => {
    if (stale()) throw new Error('Active account changed before reading its profile');
    sequence = options.dispatchProfile();
  };
  const store = await runtime.createCredentialStore({
    userDataDir: profile(),
    keyringApplication: process.env.CINDY_HOST_KEYRING_APPLICATION?.trim() || undefined,
  });
  const machineId = runtime.machineId();
  const physical = () => resolveRuntimeDeviceId(machineId, '', profile());
  const deviceId = resolveSessionDevice(store.read(AUTH_SESSION_KEY), physical);
  const client = new runtime.CindyAuthClient({
    baseUrl: options.baseUrl, region: realm, deviceId, clientType: 'desktop',
    fetch: (input, init) => options.fetch(input, init, init?.method === 'GET' ? onProfileDispatch : undefined),
  });
  let renewedToken: string | null = null;
  const { sessionToken } = await runtime.refreshHostSession({
    store, withVaultLock: runtime.hostAccountVaultLock(profile()), buildRegion: packageRegion(),
    expectedAccount: options.expectedOwner
      ? { ownerId: options.expectedOwner, realm, lastAcceptedRefreshToken: options.lastAcceptedRefreshToken }
      : undefined,
    async refresh(token) {
      const pair = await client.refresh(token);
      renewedToken = pair.refreshToken || token;
      return pair;
    },
  });
  if (stale()) return null;
  const me = await client.getMe(sessionToken);
  if (stale()) return null;
  const membership = me?.membership;
  if (!membership || typeof membership.id !== 'string' || !membership.id) return null;
  try {
    assertHostSessionRegion({ packageRegion: packageRegion(), sessionRealm: realm, membershipKind: membership.kind });
  } catch (error) {
    if (stale()) return null;
    options.clearAccount();
    throw error;
  }
  if (options.expectedOwner && options.expectedOwner !== membership.id) throw options.mismatch();
  if (stale()) return null;
  options.setToken(sessionToken, renewedToken);
  options.setDevice(deviceId, () => canRegisterHostDevice(store.read(AUTH_SESSION_KEY), physical));
  return { ...mapMembershipToAuthUser(membership, me.passportId), orgSlug: decodeAccessTokenOrgSlug(sessionToken), authEpoch: options.epoch, sequence };
}
