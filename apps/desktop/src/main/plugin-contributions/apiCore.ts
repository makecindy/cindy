import type { ContributionRequestScope } from './contributionPrepareCore.js';
import type { z } from 'zod';
import * as wire from '../../shared/pluginContributionContract.js';
import type { ApiFetchOptions } from '../serverApiClient.js';
import { throwIpcError } from '../utils/ipcValidate.js';

export interface ContributionApiUser {
  id: string;
  membershipKind?: string | null;
}

export interface ContributionIssuerResponse {
  ok: boolean;
  json(): Promise<unknown>;
}

export interface ContributionApiPorts {
  ownerKey(): string;
  assertOwner(owner: string): void;
  endpoint(): string;
  authEndpoint(): string;
  accessToken(): string | null | undefined;
  user(): ContributionApiUser | null | undefined;
  issuerFetch(url: string, init: { signal: AbortSignal; redirect: 'error' }): Promise<ContributionIssuerResponse>;
  serverFetch<T>(path: string, options: ApiFetchOptions): Promise<T>;
  isServerApiError(error: unknown): error is { code: string; statusCode: number };
  appVersion(): string;
}

const issuerCache = new Map<string, { issuer: string; until: number }>();

async function trustedIssuer(ports: ContributionApiPorts, endpoint: string): Promise<string> {
  const cached = issuerCache.get(endpoint);
  if (cached && cached.until > Date.now()) return cached.issuer;
  const response = await ports.issuerFetch(
    `${endpoint.replace(/\/+$/, '')}/.well-known/openid-configuration`,
    {
      signal: AbortSignal.timeout(15_000),
      redirect: 'error',
    },
  );
  if (!response.ok)
    throwIpcError('PRECONDITION_FAILED', 'Unable to resolve trusted contribution issuer');
  const value: unknown = await response.json();
  const issuer = value && typeof value === 'object' && 'issuer' in value ? value.issuer : null;
  if (typeof issuer !== 'string' || !/^https?:\/\//.test(issuer))
    throwIpcError('PRECONDITION_FAILED', 'Invalid trusted issuer configuration');
  issuerCache.set(endpoint, { issuer, until: Date.now() + 300_000 });
  return issuer;
}

export class ContributionApiCore {
  readonly owner: string;
  private readonly endpoint: string;
  private readonly authEndpoint: string;
  private subject: wire.ContributionSubject | null = null;

  constructor(
    private readonly ports: ContributionApiPorts,
    private readonly assertCaller?: () => Promise<void>,
    private readonly scope?: ContributionRequestScope,
  ) {
    this.owner = ports.ownerKey();
    this.endpoint = ports.endpoint();
    this.authEndpoint = ports.authEndpoint();
  }

  readonly assertCurrent = () => {
    this.scope?.assertCurrent();
    this.ports.assertOwner(this.owner);
  };

  async authorize(renew = false) {
    this.assertCurrent();
    if (renew) {
      if (!this.scope?.refresh || !await this.scope.refresh())
        throwIpcError('ACCOUNT_REAUTH_REQUIRED', 'Refresh the login session and retry');
      this.assertCurrent();
    }
    const token = await this.token();
    this.assertCurrent();
    return { token, baseUrl: this.endpoint, subject: this.subject! };
  }

  private async token(): Promise<string> {
    this.ports.assertOwner(this.owner);
    const token = this.ports.accessToken();
    if (!token) throwIpcError('ACCOUNT_REAUTH_REQUIRED', 'Login required');
    const issuer = await trustedIssuer(this.ports, this.authEndpoint);
    this.ports.assertOwner(this.owner);
    let claims: { iss?: string; sub?: string; ctx?: string };
    try {
      claims = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
    } catch {
      throwIpcError('ACCOUNT_REAUTH_REQUIRED', 'Invalid account session');
    }
    if (
      claims.iss !== issuer ||
      typeof claims.sub !== 'string' ||
      claims.sub !== this.ports.user()?.id ||
      claims.ctx !== this.ports.user()?.membershipKind
    ) {
      throwIpcError('ACCOUNT_REAUTH_REQUIRED', 'Account session issuer or identity mismatch');
    }
    this.subject = { authority: issuer, membershipId: claims.sub };
    return token;
  }

  async request<S extends z.ZodTypeAny>(
    route: string,
    schema: S,
    method = 'GET',
    body?: unknown,
    headers?: Record<string, string>,
    expectedErrors?: Array<{ status: number; code?: string }>,
  ): Promise<z.infer<S>> {
    const run = async (renew = false) => {
      this.scope?.assertCurrent();
      const { token } = await this.authorize(renew);
      this.scope?.assertCurrent();
      this.ports.assertOwner(this.owner);
      await this.assertCaller?.();
      this.assertCurrent();
      const value = await this.ports.serverFetch<unknown>(`/api/plugin-contributions${route}`, {
        baseUrl: this.endpoint,
        token,
        beforeHop: this.assertCurrent,
        redirect: 'error',
        method,
        body,
        headers: { ...headers, 'x-cindy-version': this.ports.appVersion() },
        cache: 'no-store',
        timeoutMs: 20_000,
        skipAutoRefresh: true,
        skipSessionInvalidation: true,
        redactErrorDetails: true,
        logLabel: '/api/plugin-contributions',
        ...(expectedErrors ? { expectedErrors } : {}),
        allowedRedactedErrorCodes: [
          ...wire.CONTRIBUTION_ERROR_CODES,
          'UNAUTHORIZED',
          'INVALID_TOKEN',
          'TOKEN_EXPIRED',
        ],
      });
      this.ports.assertOwner(this.owner);
      this.scope?.assertCurrent();
      const parsed = schema.safeParse(value);
      if (!parsed.success) throwIpcError('PRECONDITION_FAILED', 'Invalid contribution response');
      const result = parsed.data;
      const subject = wire.contributionSubject.safeParse((result as { subject?: unknown }).subject);
      if (
        !subject.success ||
        subject.data.authority !== this.subject?.authority ||
        subject.data.membershipId !== this.subject?.membershipId
      ) {
        throwIpcError('OWNER_CHANGED', 'Contribution response subject mismatch');
      }
      return result;
    };
    try {
      return await run();
    } catch (error) {
      this.ports.assertOwner(this.owner);
      if (
        this.ports.isServerApiError(error) &&
        error.statusCode === 401 &&
        ['UNAUTHORIZED', 'INVALID_TOKEN', 'TOKEN_EXPIRED'].includes(error.code)
      ) {
        return run(true);
      }
      throw error;
    }
  }

  preflight(input: { pluginId: string | null; ghostId: string; version: string; hasReleaseNotes: boolean }) {
    return this.request(
      `/preflight?${new URLSearchParams({ ghostId: input.ghostId, version: input.version, hasReleaseNotes: String(input.hasReleaseNotes), ...(input.pluginId ? { pluginId: input.pluginId } : {}) })}`,
      wire.contributionPreflight,
    );
  }
  cancelReview(pluginId: string, expectedRelease: z.infer<typeof wire.releaseRevision>) {
    return this.request(
      `/plugins/${encodeURIComponent(pluginId)}/releases/${encodeURIComponent(expectedRelease.releaseId)}/cancel-review`,
      wire.cancelledReview,
      'POST',
      { expectedRelease },
    );
  }
  prepare(body: wire.ContributionRequest, key: string) {
    return this.request(
      '/prepare',
      wire.preparedResponse,
      'POST',
      wire.contributionRequest.parse(body),
      { 'Idempotency-Key': key },
    );
  }
  commit(id: string) {
    return this.request(
      `/operations/${encodeURIComponent(id)}/commit`,
      wire.commitResponse,
      'POST',
      {},
    );
  }
  operation(id: string) {
    return this.request(`/operations/${encodeURIComponent(id)}`, wire.contributionOperation);
  }
  changes() {
    return this.request('/changes', wire.contributionChanges);
  }
  reviewReads() {
    return this.request('/review-reads', wire.contributionReviewReads, 'GET', undefined, undefined, [{ status: 404 }, { status: 405 }]);
  }
  markReviewReads(reads: wire.ContributionReviewReadInput[]) {
    return this.request('/review-reads', wire.contributionReviewReads, 'PUT', { reads }, undefined, [{ status: 404 }, { status: 405 }]);
  }
  list(input: { query: string; filter: string; cursor?: string }) {
    const params = new URLSearchParams({
      query: input.query.trim(),
      filter: input.filter,
      limit: '20',
    });
    if (input.cursor) params.set('cursor', input.cursor);
    return this.request(`/plugins?${params}`, wire.myPluginList);
  }
  detail(id: string) {
    return this.request(`/plugins/${encodeURIComponent(id)}`, wire.myPluginDetail);
  }
  setAnonymity(id: string, anonymous: boolean) {
    return this.request(`/plugins/${encodeURIComponent(id)}/author-settings`, wire.myPluginDetail, 'PATCH', { anonymous });
  }
  history(id: string, cursor: string) {
    return this.request(
      `/plugins/${encodeURIComponent(id)}/history?${new URLSearchParams({ cursor, limit: '20' })}`,
      wire.myPluginHistory,
    );
  }
  releases(id: string, version?: string, cursor?: string) {
    return this.request(
      `/plugins/${encodeURIComponent(id)}/releases?${new URLSearchParams({ ...(version ? { version } : {}), ...(cursor ? { cursor } : {}), limit: '50' })}`,
      wire.myPluginReleases,
    );
  }
  submission(pluginId: string, submissionId: string) {
    return this.request(
      `/plugins/${encodeURIComponent(pluginId)}/submissions/${encodeURIComponent(submissionId)}`,
      wire.mySubmissionDetail,
    );
  }
}
