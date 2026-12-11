import {
  PLUGIN_OAUTH_CHANNEL,
  parsePluginOauthPeerIdentity,
  pluginOauthIdentityDeadline,
  type InvokeResultPayload,
} from '@cindy/device-link';
import type { OauthIdentityScope } from './identityStore.js';

export class RemotePluginOauthUnsupportedError extends Error {
  constructor() {
    super('REMOTE_PLUGIN_OAUTH_UNSUPPORTED');
    this.name = 'RemotePluginOauthUnsupportedError';
  }
}

export async function resolveOauthPeerIdentity(
  deps: {
    scope(): OauthIdentityScope | null;
    invoke(deviceId: string, channel: string, args: unknown[]): Promise<InvokeResultPayload>;
    now?: () => number;
  },
  deviceId: string,
  assertCurrent: () => void,
) {
  assertCurrent();
  const scope = deps.scope();
  if (!scope || scope.deviceId === deviceId) throw new Error('OAUTH_IDENTITY_UNAVAILABLE');
  const requestedAt = deps.now?.() ?? Date.now();
  const response = await deps.invoke(deviceId, PLUGIN_OAUTH_CHANNEL, [
    { op: 'identity', version: 3 },
  ]);
  assertCurrent();
  const current = deps.scope();
  if (
    !current ||
    current.realm !== scope.realm ||
    current.membershipId !== scope.membershipId ||
    current.deviceId !== scope.deviceId
  )
    throw new Error('OAUTH_IDENTITY_UNAVAILABLE');
  if (!response.ok) {
    if (response.error.code === 'CHANNEL_NOT_ALLOWED')
      throw new RemotePluginOauthUnsupportedError();
    throw new Error('OAUTH_IDENTITY_UNAVAILABLE');
  }
  const value = parsePluginOauthPeerIdentity(response.result);
  if (
    value.deviceId !== deviceId ||
    value.membershipId !== scope.membershipId ||
    value.realm !== scope.realm
  )
    throw new Error('OAUTH_IDENTITY_UNAVAILABLE');
  return {
    ...value,
    expiresAtMs: pluginOauthIdentityDeadline(value, requestedAt, deps.now?.() ?? Date.now()),
  };
}
