import crypto from 'node:crypto';
import { PluginAuthorApi, type AuthorFetch } from '../plugin-author/api.js';
import type { ContributionRequestScope } from './contributionPrepareCore.js';
import { createReviewReadStateCore, type ReviewReadPorts } from './reviewReadStateCore.js';

export interface ContributionReviewUpdatesPorts {
  publicApi: ReviewReadPorts['publicApi'];
  authorFetch: AuthorFetch;
  defaultTeamApi?(): PluginAuthorApi;
  clientVersion(): string;
  pluginBaseUrl(): string;
  authBaseUrl(): string;
  organizationScope(): { id: string; lease: string } | null;
  ownerKey(): string;
  assertOwner(owner: string): void;
  accountKey(): string;
  passive(): boolean;
  isServerApiError(error: unknown): error is { statusCode: number };
  reviewReadFile(name: string): string;
}

export function createContributionReviewUpdates(ports: ContributionReviewUpdatesPorts) {
  const lease = () => ports.organizationScope()?.lease ?? null;
  const teamApi = (scope?: ContributionRequestScope) => scope ? new PluginAuthorApi({
    fetch: (route, options) => ports.authorFetch(route, {
      ...options, skipAutoRefresh: true, skipSessionInvalidation: true, redirect: 'error',
      beforeHop(base) { scope.assertCurrent(); options?.beforeHop?.(base); },
    }),
    clientVersion: ports.clientVersion,
    pluginBaseUrl: ports.pluginBaseUrl,
    authBaseUrl: ports.authBaseUrl,
    ownerKey: lease,
  }) : ports.defaultTeamApi?.() ?? new PluginAuthorApi({
    fetch: ports.authorFetch,
    pluginBaseUrl: ports.pluginBaseUrl,
    authBaseUrl: ports.authBaseUrl,
    clientVersion: ports.clientVersion,
    ownerKey: lease,
  });
  return createReviewReadStateCore({
    publicApi: ports.publicApi,
    teamApi,
    ownerKey: ports.ownerKey,
    assertOwner: ports.assertOwner,
    organizationScope: ports.organizationScope,
    passive: ports.passive,
    serverStatus: error => ports.isServerApiError(error) ? error.statusCode : undefined,
    file() {
      const account = crypto.createHash('sha256').update(ports.accountKey()).digest('hex');
      return ports.reviewReadFile(`review-read-${account}.v1.json`);
    },
  });
}
