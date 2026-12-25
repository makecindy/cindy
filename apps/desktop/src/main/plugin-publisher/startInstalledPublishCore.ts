import { request } from 'undici';
import type { PutLocalFileOptions } from './putObject.js';
import type { ApiFetchOptions } from '../serverApiClient.js';
import { ConnectionTokenProvider, type IssuedConnectionToken } from '../cindy-brain/connectionTokenProvider.js';
import { PluginAuthorApi, type AuthorFetch } from '../plugin-author/api.js';
import type { PluginPublisherApi, PluginPublisherApiDeps } from './api.js';
import type { PluginPublisherIdentity } from './types.js';
import { loadPublisherAudienceContext } from './audienceContext.js';
import type { ContributionInstallationBinding, PreparedPluginContribution } from '../../shared/pluginContributions.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import type { PluginPublisherSourceBinding } from './orchestrator.js';

export async function startInstalledPublish<T>(input: {
  instanceId: string;
  expected?: ContributionInstallationBinding;
  assertCurrent(): void;
  sourceKind(id: string, expected?: ContributionInstallationBinding): string;
  prepare(id: string, expected?: ContributionInstallationBinding): Promise<PreparedPluginContribution>;
  pin(id: string): string;
  start(file: string, binding: PluginPublisherSourceBinding): T;
  release(id: string): Promise<void>;
}) {
  input.assertCurrent();
  if (input.sourceKind(input.instanceId, input.expected) !== 'local')
    throwIpcError('PERMISSION_DENIED', 'Only local plugin installations can be published to the organization');
  const prepared = await input.prepare(input.instanceId, input.expected);
  let released: Promise<void> | undefined;
  const release = () => released ??= input.release(prepared.preparedId);
  try {
    input.assertCurrent();
    return input.start(input.pin(prepared.preparedId), {
      manifestId: prepared.ghostId, packageSha256: prepared.sha256,
      assertCurrent: input.assertCurrent, onTerminal: release,
    });
  } catch (error) {
    await release();
    throw error;
  }
}

export function installedPublishNetwork(assertCurrent: () => void, identity: PluginPublisherIdentity, ports: {
  fetch: AuthorFetch;
  pluginBaseUrl(): string;
  authBaseUrl(): string;
  clientVersion(): string;
  ownerKey(): string | null;
  audience: string;
  publisher(deps: PluginPublisherApiDeps): PluginPublisherApi;
}) {
  async function fetchCurrent<T>(route: string, options: ApiFetchOptions): Promise<T> {
    assertCurrent();
    const result = await ports.fetch<T>(route, {
      ...options, skipAutoRefresh: true, skipSessionInvalidation: true,
      beforeHop(base) { assertCurrent(); options.beforeHop?.(base); },
    });
    assertCurrent();
    return result;
  }
  const { pluginBaseUrl, authBaseUrl, clientVersion, ownerKey } = ports;
  const tokens = new ConnectionTokenProvider({
    issue: audience => fetchCurrent<IssuedConnectionToken>('/api/auth/connections/token', {
      method: 'POST', body: { audience }, baseUrl: authBaseUrl, timeoutMs: 15_000, redactErrorDetails: true,
    }),
  });
  const audienceKey = { membershipId: identity.membershipId, audience: ports.audience };
  const api = ports.publisher({
    getClientVersion: clientVersion,
    getToken: () => { assertCurrent(); return tokens.getToken(audienceKey); },
    invalidateToken: () => { assertCurrent(); tokens.invalidate(audienceKey); },
    fetchImpl: (route, options) => fetchCurrent(route, { ...options, baseUrl: pluginBaseUrl }),
  });
  const author = new PluginAuthorApi({ fetch: fetchCurrent, pluginBaseUrl, authBaseUrl, clientVersion, ownerKey });
  return { api, identity: () => { assertCurrent(); return identity; },
    audienceContext: (input: { ghostId: string }, signal: AbortSignal) => loadPublisherAudienceContext({ api: author }, input, signal) };
}

export function captureInstalledPublisher(ports: {
  publisher(): PluginPublisherIdentity | null;
  owner(): string | null;
  pending(): boolean;
  document(): () => boolean;
}) {
  const publisher = ports.publisher();
  if (!publisher) throwIpcError('PERMISSION_DENIED', '需要组织身份才能发布到团队共享');
  if (!publisher.orgSlug) throwIpcError('ACCOUNT_REAUTH_REQUIRED', 'Refresh the login session and retry');
  const orgSlug = publisher.orgSlug;
  const owner = ports.owner(), documentCurrent = ports.document();
  const assertCurrent = () => {
    if (!owner || owner !== ports.owner() || ports.pending()) throwIpcError('OWNER_CHANGED', 'Publishing account changed');
    if (ports.publisher()?.orgSlug !== orgSlug) throwIpcError('ACCOUNT_REAUTH_REQUIRED', 'Publishing organization namespace changed');
    if (!documentCurrent()) throwIpcError('CONNECTION_CANCELLED', 'Publishing document changed');
  };
  return { publisher, orgSlug, assertCurrent };
}

export function guardedUploadRequest(assertCurrent: () => void): NonNullable<PutLocalFileOptions['requestImpl']> {
  return (url, init) => {
    assertCurrent();
    return request(url, { ...init, maxRedirections: 0 } as Parameters<typeof request>[1]);
  };
}
