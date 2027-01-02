import { createHash } from 'node:crypto';
import type { ContributionRequestScope } from './contributionPrepareCore.js';
import type { DiscussionPage, ReviewFeedback } from '@cindy/plugin-protocol';
import { PluginMarketApi } from '../plugin-market/api.js';
import type { z } from 'zod';
import * as wire from '../../shared/pluginContributionContract.js';
import type { ApiFetchOptions } from '../serverApiClient.js';
import { throwIpcError } from '../utils/ipcValidate.js';

export type AuthorReply = { pluginId: string; id: string; revision: string; text: string; anonymous?: boolean };
export type AuthorReplyApproval = (review: string, pluginName: string | undefined, role: 'author' | 'reviewer' | 'user', anonymous?: boolean) => Promise<boolean>;
export type ReviewReadQuery =
  | { action: 'inbox'; watch?: string }
  | { action: 'list'; pluginId: string; cursor?: string; textOnly?: boolean; unreplied?: boolean; sort?: 'latest' | 'activity'; limit?: number; includeThreads?: boolean }
  | { action: 'mine'; pluginId: string }
  | { action: 'thread'; pluginId: string; reviewId: string; before?: string; after?: string; recent?: boolean };
export type ReviewMarkReadInput = { pluginId: string; kind: 'review' | 'reply' };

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

function replyMessageId(parts: readonly (string | boolean | undefined)[]): string {
  const bytes = createHash('sha256').update(JSON.stringify(parts)).digest().subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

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

  private reviewMarket() {
    const market = new PluginMarketApi((path, options) => this.ports.serverFetch(path, {
      ...options, baseUrl: this.endpoint, redirect: 'error', beforeHop: this.assertCurrent,
      redactErrorDetails: true, logLabel: '/api/plugins/reviews/feedback',
    }), this.ports.appVersion);
    const context = async () => {
      await this.assertCaller?.();
      const { token } = await this.authorize();
      this.assertCurrent();
      return { token, assertCurrent: this.assertCurrent };
    };
    return { market, context };
  }

  private replyMeta(entry?: ReviewFeedback) {
    if (!entry || (!entry.canReply && entry.kind !== 'review' && entry.kind !== 'reply')) return {};
    const can_reply_as = entry.kind === 'review' ? 'author' : entry.kind === 'reply' ? 'reviewer' : 'user';
    if (entry.thread?.after) return { can_reply_as };
    const head = entry.thread?.items.filter(item => item.status === 'approved').at(-1)?.id ?? entry.revision;
    return {
      can_reply_as,
      reply_ref: `${entry.pluginId}.${entry.id}.${head}`,
    };
  }

  async readReviews(query: ReviewReadQuery): Promise<Record<string, unknown>> {
    const { market, context } = this.reviewMarket();
    if (query.action === 'inbox') {
      const watch = query.watch ?? '-';
      const rows = await market.feedback(null, [], await context(), { watch });
      if (rows === null) return { unchanged: true, watch, items: [] };
      return {
        unchanged: false,
        watch: rows[0]?.stamp ?? '-',
        items: rows.map(row => ({
          plugin_id: row.pluginId,
          ...(row.name ? { plugin_name: row.name } : {}),
          review_id: row.id,
          kind: row.kind,
          revision: row.revision,
        })),
      };
    }
    if (query.action === 'mine') {
      const result = await market.myReview(query.pluginId, await context());
      const review = result.review;
      let feedback: ReviewFeedback | undefined;
      if (review && review.text.trim() && (!review.textModerationStatus || review.textModerationStatus === 'approved')) {
        const rows = await market.feedback(query.pluginId, [review.id], await context());
        feedback = rows?.find(row => row.pluginId === query.pluginId && row.id === review.id);
      }
      return {
        review: review ? { ...review, ...(feedback?.thread ? { thread: feedback.thread } : {}), ...this.replyMeta(feedback) } : null,
        author_preview: result.authorPreview,
      };
    }
    if (query.action === 'thread') {
      const page: DiscussionPage | undefined = query.before ? { before: query.before }
        : query.after ? { after: query.after }
        : query.recent === false ? undefined : { recent: true };
      const rows = await market.feedback(query.pluginId, [query.reviewId], await context(), page);
      const current = rows?.find(row => row.pluginId === query.pluginId && row.id === query.reviewId);
      if (!current) return { found: false, thread: null };
      return {
        found: true,
        plugin_id: current.pluginId,
        ...(current.name ? { plugin_name: current.name } : {}),
        review_id: current.id,
        ...(current.text !== undefined ? { review_text: current.text, stars: current.stars, version: current.version } : {}),
        ...(current.updatedAt ? { updated_at: current.updatedAt } : {}),
        thread: current.thread ?? null,
        ...this.replyMeta(current),
      };
    }
    const page = await market.reviews(query.pluginId, query.cursor ?? null, await context(), query.textOnly, {
      unreplied: query.unreplied,
      sort: query.sort,
      limit: query.limit,
    });
    const feedbackById = new Map<string, ReviewFeedback>();
    if (query.includeThreads !== false) {
      const writtenIds = page.items.filter(item => item.text.trim()).map(item => item.id).slice(0, 50);
      if (writtenIds.length) {
        const rows = await market.feedback(query.pluginId, writtenIds, await context());
        for (const row of rows ?? []) {
          if (row.pluginId === query.pluginId) feedbackById.set(row.id, row);
        }
      }
    }
    return {
      plugin_id: query.pluginId,
      summary: page.summary,
      ...(page.textCount !== undefined ? { text_count: page.textCount } : {}),
      ...(page.unrepliedCount !== undefined ? { unreplied_count: page.unrepliedCount } : {}),
      next_cursor: page.nextCursor,
      items: page.items.map(item => {
        const entry = feedbackById.get(item.id);
        return {
          ...item,
          ...(entry?.thread ? { thread: entry.thread } : {}),
          ...this.replyMeta(entry),
        };
      }),
    };
  }

  async markReviewRead(input: ReviewMarkReadInput): Promise<boolean> {
    const { market, context } = this.reviewMarket();
    return market.writeFeedback({ action: 'read', pluginId: input.pluginId, kind: input.kind }, await context());
  }

  async replyToReview(input: AuthorReply, approve: AuthorReplyApproval) {
    const { market, context } = this.reviewMarket();
    const rows = await market.feedback(input.pluginId, [input.id], await context(), { recent: true });
    const current = rows?.find(row => row.pluginId === input.pluginId && row.id === input.id);
    const head = current?.thread ? (current.thread.items.filter(item => item.status === 'approved').at(-1)?.id ?? current.revision) : current?.revision;
    const canReply = Boolean(current?.canReply || current?.kind === 'review' || current?.kind === 'reply');
    if (!current || !canReply || !current.text || !current.thread || head !== input.revision) {
      throwIpcError('CONTRIBUTION_REVISION_STALE', 'Reopen or refresh the review before replying');
    }
    const role = current.kind === 'review' ? 'author' : current.kind === 'reply' ? 'reviewer' : 'user';
    const anonymous = role === 'user' ? (input.anonymous ?? true) : undefined;
    if (!await approve(current.text, current.name, role, anonymous)) return false;
    const writeContext = await context();
    const messageId = replyMessageId([
      this.subject?.authority ?? '',
      this.subject?.membershipId ?? '',
      input.pluginId,
      input.id,
      current.thread.revision,
      head,
      role,
      anonymous,
      input.text,
    ]);
    return market.writeFeedback({
      pluginId: input.pluginId,
      id: input.id,
      text: input.text,
      action: 'message',
      messageId,
      revision: current.thread.revision,
      expectedHead: head,
      ...(anonymous === undefined ? {} : { anonymous }),
    }, writeContext);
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
