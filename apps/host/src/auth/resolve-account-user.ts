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
  profile: () => string;
  packageRegion: () => HostRegion;
  adoptedDesktopIdentity?: () => boolean;
  assertWritable?: () => void;
  stale: () => boolean;
  dispatchProfile: () => number;
  clearAccount: () => void;
  mismatch: () => Error;
  setToken: (token: string) => void;
  setDevice: (id: string, canRegister: () => boolean) => void;
  fetch: typeof hostAuthFetch;
  signal?: AbortSignal;
  inFlightSignal?: AbortSignal;
}, runtime = accountRuntime) {
  const { realm, profile, packageRegion, stale } = options;
  if (stale()) return null;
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
  options.assertWritable?.();
  const adopted = options.adoptedDesktopIdentity?.() === true;
  const deviceId = resolveSessionDevice(store.read(AUTH_SESSION_KEY), physical, undefined, { adopted });
  const client = new runtime.CindyAuthClient({
    baseUrl: options.baseUrl, region: realm, deviceId, clientType: 'desktop',
    fetch: (input, init) => options.fetch(input, init, init?.method === 'GET' ? onProfileDispatch : undefined),
  });
  if (stale()) return null;
  const { sessionToken } = await runtime.refreshHostSession({
    store,
    refresh: token => client.refresh(token, { signal: options.inFlightSignal ?? options.signal }),
    withVaultLock: runtime.hostAccountVaultLock(profile()),
    buildRegion: packageRegion(),
    assertWritable: options.assertWritable,
    signal: options.signal,
  });
  if (stale()) return null;
  const me = await client.getMe(sessionToken, { signal: options.signal });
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
  options.setToken(sessionToken);
  options.setDevice(deviceId, () => canRegisterHostDevice(
    store.read(AUTH_SESSION_KEY),
    physical,
    undefined,
    { adopted },
  ));
  return { ...mapMembershipToAuthUser(membership, me.passportId), orgSlug: decodeAccessTokenOrgSlug(sessionToken), authEpoch: options.epoch, sequence };
}
