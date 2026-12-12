import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { z } from 'zod';
import * as wire from '../../shared/pluginContributionContract.js';
import type { ContributionReleaseView, MyPluginFilter, MyPluginLocalInstallation, MyPluginView } from '../../shared/pluginContributions.js';
import { ghostPermissionItems, validateStoredGhostManifest } from '../../shared/ghost.js';
import { createServerApiClient, RequestNotSentError, ServerApiError, type ServerApiClientPorts } from '../serverApiClient.js';
import { throwIpcError } from '../utils/ipcValidate.js';

interface Authorization { subject: wire.ContributionSubject; token: string; baseUrl: string }
export interface ContributionQueryPorts {
  authorize(refresh?: boolean): Promise<Authorization>;
  assertCurrent(): void;
  assertWritableInstance(): void;
  intentDirectory(): string;
  installation(plugin: wire.MyPluginSummary): MyPluginLocalInstallation;
  clientVersion: string;
  transport: Omit<ServerApiClientPorts, 'fetch'> & {
    outboundFetch(url: Parameters<typeof fetch>[0], init: RequestInit | undefined, beforeDispatch: () => void): Promise<Response>;
  };
}
type Release = { releaseId: string; sha256: string; revision: string };
function segment(id: string) {
  if (!id || id === '.' || id === '..' || id.length > 256) throwIpcError('INVALID_PARAMS', 'Invalid contribution id');
  return encodeURIComponent(id);
}

function releaseView(
  value: wire.SubmissionView,
  content: wire.SubmissionContent | null,
): ContributionReleaseView {
  const parsed = content ? validateStoredGhostManifest(content.manifest) : null;
  return {
    submissionId: value.submissionId,
    releaseId: value.releaseId,
    version: value.version,
    sha256: value.revision.sha256,
    revision: value.revision.displayUpdatedAt,
    revisionState: value.revisionState,
    reviewStatus: value.reviewStatus,
    submittedAt: value.submittedAt,
    approvedAt: value.approvedAt,
    cancelledAt: value.cancelledAt,
    canCancelReview: value.actions?.canCancelReview ?? false,
    reviewedAt: value.decidedAt,
    reason: value.reason,
    source: value.source ?? value.publishSource,
    content: content
      ? {
        name: content.manifest.name,
        description: content.manifest.description ?? '',
        iconUrl: content.icon?.url ?? null,
        permissions: parsed?.ok ? ghostPermissionItems(parsed.manifest) : [],
        manifestView: content.manifestView,
      }
      : null,
  };
}
function pluginView(
  value: wire.MyPluginSummary,
  local: MyPluginLocalInstallation,
  content: wire.SubmissionContent | null = null,
): MyPluginView {
  return {
    pluginId: value.pluginId,
    name: value.name,
    displayAuthor: value.displayAuthor ?? null,
    authorSettings: value.authorSettings ?? null,
    publisherKind: value.publisherKind ?? null,
    iconUrl: value.icon?.url ?? null,
    updatedAt: value.updatedAt,
    market: {
      state: value.market.available
        ? 'available'
        : (value.market.unavailableReason ?? 'release_unavailable'),
      version: value.market.currentRelease?.version ?? null,
      releaseId: value.market.currentRelease?.releaseId ?? null,
      reason: value.market.reason ?? null,
    },
    latestSubmission: value.latestSubmission ? releaseView(value.latestSubmission, content) : null,
    actions: { submitUpdate: value.publisherKind !== 'official' && value.actions.canSubmit, viewMarket: value.actions.canViewMarket },
    localInstallation: local,
    localInstanceId: local.state === 'installed' ? local.instanceId : null,
    localVersion: local.state === 'installed' ? local.version : null,
  };
}

export function createContributionQueryCore(ports: ContributionQueryPorts) {
  const send = createServerApiClient({
    ...ports.transport, fetch(url, init) {
      const admit = (init as RequestInit & { beforeDispatch(): void }).beforeDispatch;
      return ports.transport.outboundFetch(url, init, () => {
        try { init?.signal?.throwIfAborted(); admit(); }
        catch (error) { throw new RequestNotSentError(error); }
      });
    }
  });
  async function request<S extends z.ZodTypeAny>(schema: S, route: string,
    mutation?: { body: unknown; claim(subject: wire.ContributionSubject): void; settleRejection(): void }): Promise<z.infer<S>> {
    ports.assertCurrent();
    const initial = await ports.authorize();
    ports.assertCurrent();
    async function attempt(auth: Authorization) {
      if (auth.baseUrl !== initial.baseUrl || auth.subject.authority !== initial.subject.authority || auth.subject.membershipId !== initial.subject.membershipId)
        throwIpcError('OWNER_CHANGED', 'Contribution account changed');
      const check = () => {
        ports.assertCurrent();
        if (mutation) ports.assertWritableInstance();
      };
      let reserved = false;
      return send<unknown>('/api/plugin-contributions' + route, {
        baseUrl: auth.baseUrl, token: auth.token, headers: { 'x-cindy-version': ports.clientVersion }, method: mutation ? 'POST' : 'GET',
        body: mutation?.body, redirect: 'error', cache: 'no-store', timeoutMs: 20_000, skipAutoRefresh: true, skipSessionInvalidation: true,
        redactErrorDetails: true, allowedRedactedErrorCodes: [...wire.CONTRIBUTION_ERROR_CODES, 'TOKEN_EXPIRED', 'UNAUTHORIZED', 'INVALID_TOKEN'],
        logLabel: '/api/plugin-contributions', beforeHop: check,
        beforeDispatch() {
          check();
          if (mutation && !reserved) {
            mutation.claim(auth.subject);
            reserved = true;
          }
        },
      });
    }
    let raw: unknown;
    try { raw = await attempt(initial); }
    catch (error) {
      try {
        if (mutation && error instanceof ServerApiError && [400, 401, 403, 422].includes(error.statusCode))
          mutation.settleRejection();
      } finally { ports.assertCurrent(); }
      if (error instanceof RequestNotSentError) throw error.cause;
      if (mutation || !(error instanceof ServerApiError) || error.statusCode !== 401
        || !['TOKEN_EXPIRED', 'UNAUTHORIZED', 'INVALID_TOKEN'].includes(error.code)) throw error;
      const refreshed = await ports.authorize(true);
      ports.assertCurrent();
      raw = await attempt(refreshed);
    }
    ports.assertCurrent();
    const result = schema.parse(raw);
    const subject = wire.contributionSubject.parse((result as { subject?: unknown }).subject);
    if (subject.authority !== initial.subject.authority || subject.membershipId !== initial.subject.membershipId)
      throwIpcError('OWNER_CHANGED', 'Contribution response subject mismatch');
    return result;
  }
  const releases = (id: string, cursor?: string) => request(wire.myPluginReleases,
    '/plugins/' + segment(id) + '/releases?' + new URLSearchParams({ limit: '50', ...(cursor ? { cursor } : {}) }));
  async function findRelease(pluginId: string, release: Release) {
    const seen = new Set<string>();
    let cursor: string | undefined;
    do {
      const page = await releases(pluginId, cursor);
      ports.assertCurrent();
      const item = page.releases.find(r => r.releaseId === release.releaseId);
      if (item) {
        if (item.revision.sha256 !== release.sha256 || item.revision.displayUpdatedAt !== release.revision)
          throwIpcError('PRECONDITION_FAILED', 'Review revision changed');
        return { item, subject: page.subject };
      }
      cursor = page.nextCursor ?? undefined;
      if (cursor && seen.has(cursor)) throwIpcError('PRECONDITION_FAILED', 'Release pagination did not advance');
      if (cursor) seen.add(cursor);
    } while (cursor);
    throwIpcError('NOT_FOUND', 'Plugin version not found');
  }
  return {
    async listMyPlugins(input: { query: string; filter: MyPluginFilter; cursor?: string }) {
      const filter = ({ needs_action: 'action_required', published: 'listed' } as Record<string, string>)[input.filter] ?? input.filter;
      const result = await request(wire.myPluginList, '/plugins?' + new URLSearchParams({
        query: input.query.trim(), filter, limit: '20', ...(input.cursor ? { cursor: input.cursor } : {}),
      }));
      ports.assertCurrent();
      return {
        queriedAt: result.queriedAt, nextCursor: result.nextCursor,
        plugins: result.plugins.map(p => ({ ...pluginView(p, ports.installation(p)), description: p.description }))
      };
    },
    async myPluginDetail(id: string, cursor?: string) {
      const route = '/plugins/' + segment(id);
      const result = await request(wire.myPluginDetail, route);
      ports.assertCurrent();
      const history = cursor ? await request(wire.myPluginHistory, route + '/history?' + new URLSearchParams({ cursor, limit: '20' })) : result.history;
      ports.assertCurrent();
      return {
        plugin: pluginView(result.plugin, ports.installation(result.plugin), result.latestSubmissionContent),
        queriedAt: result.queriedAt, history: history.events, nextCursor: history.nextCursor
      };
    },
    async myPluginSubmission(id: string, submission: string) {
      const result = await request(wire.mySubmissionDetail, '/plugins/' + segment(id) + '/submissions/' + segment(submission));
      ports.assertCurrent();
      return {
        ...releaseView(result.submission, result.content), uploadedSha256: result.receipt.uploadedPackage.sha256,
        uploadedSizeBytes: result.receipt.uploadedPackage.sizeBytes
      };
    },
    async myPluginReleases(id: string, cursor?: string) {
      const result = await releases(id, cursor);
      ports.assertCurrent();
      return { releases: result.releases.map(r => releaseView(r, null)), queriedAt: result.queriedAt, nextCursor: result.nextCursor };
    },
    async cancelPluginReview(id: string, release: Release) {
      ports.assertWritableInstance();
      const { item: current, subject } = await findRelease(id, release);
      ports.assertCurrent();
      const expectedRelease = wire.releaseRevision.parse({ releaseId: release.releaseId, sha256: release.sha256, displayUpdatedAt: release.revision });
      const hash = createHash('sha256').update(JSON.stringify([subject.authority, subject.membershipId, id, expectedRelease])).digest('hex');
      const directory = ports.intentDirectory();
      const marker = path.join(directory, hash);
      const confirmed = (item: wire.SubmissionView) => {
        ports.assertCurrent();
        ports.assertWritableInstance();
        fs.rmSync(marker, { force: true });
        return releaseView(item, null);
      };
      if (current.reviewStatus === 'cancelled') return confirmed(current);
      if (current.reviewStatus !== 'pending' || !current.actions?.canCancelReview)
        throwIpcError('PRECONDITION_FAILED', 'Review cannot be cancelled');
      let claimedMarker: fs.BigIntStats | undefined;
      let definitivelyRejected = false;
      try {
        const result = await request(wire.cancelledReview, '/plugins/' + segment(id) + '/releases/' + segment(release.releaseId) + '/cancel-review', {
          body: { expectedRelease }, claim(active) {
            if (active.authority !== subject.authority || active.membershipId !== subject.membershipId)
              throwIpcError('OWNER_CHANGED', 'Contribution account changed');
            fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
            let fd: number;
            try { fd = fs.openSync(marker, 'wx', 0o600); }
            catch (error) {
              if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
              throwIpcError('RESULT_UNKNOWN', 'Awaiting confirmation of the previous cancellation');
            }
            try { claimedMarker = fs.fstatSync(fd, { bigint: true }); }
            finally { fs.closeSync(fd); }
          },
          settleRejection() {
            definitivelyRejected = true;
            if (!claimedMarker) return;
            ports.assertWritableInstance();
            const named = fs.lstatSync(marker, { bigint: true, throwIfNoEntry: false });
            if (named?.isFile() && named.ino !== 0n && named.dev === claimedMarker.dev &&
              named.ino === claimedMarker.ino && named.birthtimeNs === claimedMarker.birthtimeNs)
              fs.rmSync(marker, { force: true });
          },
        });
        ports.assertCurrent();
        if (result.pluginId !== id || result.submission.releaseId !== release.releaseId || result.submission.reviewStatus !== 'cancelled')
          throwIpcError('RESULT_UNKNOWN', 'Cancellation has not been confirmed');
        return confirmed(result.submission);
      } catch (error) {
        ports.assertCurrent();
        if (!claimedMarker || definitivelyRejected) throw error;
        const latest = await findRelease(id, release);
        ports.assertCurrent();
        if (latest.subject.authority !== subject.authority || latest.subject.membershipId !== subject.membershipId)
          throwIpcError('OWNER_CHANGED', 'Contribution account changed');
        if (latest.item.reviewStatus !== 'cancelled') throwIpcError('RESULT_UNKNOWN', 'Cancellation has not been confirmed');
        return confirmed(latest.item);
      }
    },
  };
}
