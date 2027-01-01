import { vi } from 'vitest';
import type { OAuthProviderDescriptor } from '@cindy/model-providers';
import { createGenericOAuthService } from '../generic-oauth.js';

export const OAUTH: OAuthProviderDescriptor = {
  authorizeUrl: 'https://auth.acme.example/oauth2/authorize',
  tokenUrl: 'https://auth.acme.example/oauth2/token',
  clientId: 'client-1',
  scopes: 'openid offline_access',
};

export const unavailable = () => new Response('{}', { status: 503 });
export const revoked = () => Response.json({ error: 'invalid_grant' }, { status: 400 });

export function genericLogin(respond: () => Response | Promise<Response>) {
  const stored = new Map<string, string>();
  const send = vi.fn(async () => respond());
  const service = createGenericOAuthService({ fetchImpl: send as unknown as typeof fetch });
  service.configureGenericOAuth({
    storage: {
      read: id => stored.get(id) ?? null,
      readStrict: id => stored.get(id) ?? null,
      write: (id, value) => { stored.set(id, value); return true; },
      remove: id => stored.delete(id) || true,
    },
  });
  const signIn = (refreshToken: string) => {
    stored.set('acme', JSON.stringify({ access_token: 'expired', refresh_token: refreshToken, expires_at: Date.now() - 1 }));
    service.resetGenericOAuthMemoryCache('acme');
  };
  signIn('rt-1');
  return { send, service, signIn, read: () => service.readGenericOAuthAccessToken('acme', OAUTH).catch(() => null) };
}

export const HELD_LOGINS = [
  ['the sign-in service is down', unavailable],
  ['the service wrongly reported the sign-in as revoked', revoked],
] as const;

export async function holdLogin(respond: () => Response) {
  const login = genericLogin(respond);
  await login.read();
  await login.read();
  const held = login.send.mock.calls.length;
  return {
    held,
    renewalsSince: async () => {
      await login.read();
      await login.read();
      return login.send.mock.calls.length - held;
    },
  };
}
