import { serializeAuthSessionRecord } from '@cindy/auth-client';
import { AUTH_SESSION_KEY } from '../../../desktop/src/main/authCredentialKeys.ts';

const membership = {
  id: process.env.CINDY_TEST_SIGNED_IN_OWNER, kind: 'personal', role: 'owner', displayName: 'Fixture', email: null, orgId: null, orgName: null,
};

export class SafeStorageUnavailableError extends Error {}

export async function createCredentialStore() {
  const records = new Map([[AUTH_SESSION_KEY, serializeAuthSessionRecord('global', 'fixture-refresh')]]);
  return {
    read: (key: string) => records.get(key) ?? null,
    write: (key: string, value: string) => { records.set(key, value); },
    remove: (key: string) => { records.delete(key); },
  };
}

export async function hostAuthFetch(input: string | URL | Request, _init?: RequestInit, beforeDispatch?: () => void) {
  const { pathname } = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
  beforeDispatch?.();
  if (pathname === '/api/auth/refresh') return Response.json({ accessToken: process.env.CINDY_TEST_ACCESS_TOKEN ?? 'fixture-access', refreshToken: 'fixture-refresh', membership });
  if (pathname === '/api/me') return Response.json({ membership, passportId: 'fixture-passport', identities: [membership] });
  throw new Error('Unexpected authentication request in the signed-in account fixture');
}
