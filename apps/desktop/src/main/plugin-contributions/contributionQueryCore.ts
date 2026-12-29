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
const activeCancellations = new Set<string>();

function cancellationProof(file: string, releaseId: string, identity: fs.BigIntStats, nonce: string) {
  const digest = createHash('sha256').update(JSON.stringify([
    path.basename(file), releaseId, identity.dev.toString(), identity.ino.toString(), identity.birthtimeNs.toString(), nonce,
  ])).digest('hex');
  return JSON.stringify({ kind: 'cindy.cancel-review.v1', releaseId, nonce, digest });
}

function sameIntentVersion(a: fs.BigIntStats | undefined, b: fs.BigIntStats): boolean {
  return Boolean(a?.isFile() && a.nlink === 1n && a.ino !== 0n && a.dev === b.dev && a.ino === b.ino &&
    a.birthtimeNs === b.birthtimeNs && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs);
}

function readCancellationProof(file: string, releaseId: string, expected: fs.BigIntStats) {
  if (!expected.isFile() || expected.size <= 0n || expected.size > 4096n) return;
  try {
    const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
    try {
      if (!sameIntentVersion(fs.fstatSync(fd, { bigint: true }), expected)) return;
      const bytes = Buffer.alloc(Number(expected.size) + 1);
      if (fs.readSync(fd, bytes, 0, bytes.length, 0) !== bytes.length - 1) return;
      const proof = bytes.toString('utf8', 0, bytes.length - 1);
      const { nonce } = JSON.parse(proof);
      if (typeof nonce !== 'string' || !/^[0-9a-f-]{36}$/.test(nonce)) return;
      if (proof === cancellationProof(file, releaseId, expected, nonce)) return proof;
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return;
  }
}

export interface ContributionQueryPorts {
  strict?: {
    subject: wire.ContributionSubject;
    signal: AbortSignal;
    assertDispatch(token: string): void;
  };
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

export function releaseView(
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
export function pluginView(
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
      ...(value.market.currentRelease?.name ? { name: value.market.currentRelease.name } : {}),
      version: value.market.currentRelease?.version ?? null,
      releaseId: value.market.currentRelease?.releaseId ?? null,
      reason: value.market.reason ?? null,
    },
    latestSubmission: value.latestSubmission ? releaseView(value.latestSubmission, content) : null,
    actions: { submitUpdate: value.publisherKind !== 'official' && value.actions.canSubmit, viewMarket: value.actions.canViewMarket },
    ...(value.delistRequest && value.publisherKind === 'personal' ? { delistRequest: value.delistRequest } : {}),
    ...(value.actions.canDelist && value.listingRevision && value.publisherKind === 'personal'
      ? { listingRevision: value.listingRevision } : {}),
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
        ports.strict?.assertDispatch(auth.token);
      };
      let reserved = false;
      return send<unknown>('/api/plugin-contributions' + route, {
        baseUrl: auth.baseUrl, token: auth.token, headers: { 'x-cindy-version': ports.clientVersion }, method: mutation ? 'POST' : 'GET',
        body: mutation?.body, redirect: 'error', cache: 'no-store', timeoutMs: 20_000, skipAutoRefresh: true, skipSessionInvalidation: true,
        redactErrorDetails: true, allowedRedactedErrorCodes: [...wire.CONTRIBUTION_ERROR_CODES, 'TOKEN_EXPIRED', 'UNAUTHORIZED', 'INVALID_TOKEN'],
        ...(ports.strict && { signal: ports.strict.signal }),
        logLabel: '/api/plugin-contributions', beforeHop: check,
        beforeDispatch() {
          check();
          if (mutation && !reserved) {
            mutation.claim(auth.subject);
            reserved = true;
            if (ports.strict) check();
          }
        },
      });
    }
    let raw: unknown;
    try { raw = await attempt(initial); }
    catch (error) {
      try {
        if (mutation && ((error instanceof ServerApiError && [400, 401, 403, 422].includes(error.statusCode)) ||
              (ports.strict && error instanceof RequestNotSentError)))
          mutation.settleRejection();
      } finally { ports.assertCurrent(); }
      if (error instanceof RequestNotSentError) throw error.cause;
      if (mutation || !(error instanceof ServerApiError) || error.statusCode !== 401
        || !['TOKEN_EXPIRED', 'UNAUTHORIZED', 'INVALID_TOKEN'].includes(error.code)) throw error;
      if (ports.strict) ports.assertWritableInstance();
      const refreshed = await ports.authorize(true);
      ports.assertCurrent();
      raw = await attempt(refreshed);
    }
    ports.assertCurrent();
    const result = schema.parse(raw);
    const subject = wire.contributionSubject.parse((result as { subject?: unknown }).subject);
    if (subject.authority !== initial.subject.authority || subject.membershipId !== initial.subject.membershipId)
      throwIpcError('OWNER_CHANGED', 'Contribution response subject mismatch');
    if (ports.strict && /^\/plugins\/[^/]+\/submissions\//.test(route)) {
      const { receipt, submission } = wire.mySubmissionDetail.parse(result);
      if (route !== '/plugins/' + segment(receipt.pluginId) + '/submissions/' + segment(receipt.submissionId) ||
          submission.submissionId !== receipt.submissionId || submission.releaseId !== receipt.releaseId ||
          submission.revision.releaseId !== receipt.releaseId || receipt.releaseRevision.releaseId !== receipt.releaseId)
        throwIpcError('PRECONDITION_FAILED', 'Contribution submission changed');
    }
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
        if (item.revision.sha256 !== release.sha256 || (ports.strict && item.revision.releaseId !== release.releaseId) ||
            (item.revision.displayUpdatedAt !== release.revision && !(ports.strict && item.reviewStatus === 'cancelled')))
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
    async delistPlugin(input: wire.DelistRequest) {
      const { pluginId, ...body } = wire.delistRequest.parse(input);
      ports.assertWritableInstance();
      const route = '/plugins/' + segment(pluginId) + '/delist';
      let result: z.infer<typeof wire.delistReceipt>;
      try {
        result = await request(wire.delistReceipt, route, {
          body, claim: () => ports.assertCurrent(), settleRejection: () => ports.assertCurrent(),
        });
      } catch (error) {
        if (!(error instanceof ServerApiError) || (error.statusCode > 0 && error.statusCode < 500 && error.statusCode !== 408)) throw error;
        ports.assertCurrent();
        try {
          result = await request(wire.delistReceipt, route + '/' + segment(body.idempotencyKey));
        } catch {
          ports.assertCurrent();
          throwIpcError('RESULT_UNKNOWN', 'Delisting receipt not confirmed');
        }
      }
      ports.assertCurrent();
      if (result.pluginId !== pluginId) throwIpcError('PRECONDITION_FAILED', 'Unexpected delisting receipt');
      return { status: result.status, version: result.version, eventId: result.eventId, submittedAt: result.submittedAt };
    },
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
      const { strict } = ports;
      const parseRelease = () => wire.releaseRevision.parse({ releaseId: release.releaseId, sha256: release.sha256, displayUpdatedAt: release.revision });
      const intent = (actor: wire.ContributionSubject, expectedRelease: ReturnType<typeof parseRelease>) => path.join(ports.intentDirectory(),
        createHash('sha256').update(JSON.stringify([actor.authority, actor.membershipId, id, expectedRelease])).digest('hex'));
      const requested = strict && parseRelease();
      const original = strict && requested && intent(strict.subject, requested);
      if (original) {
        if (activeCancellations.has(original)) throwIpcError('RESULT_UNKNOWN', 'Cancellation is already in progress');
        activeCancellations.add(original);
      }
      try {
        const inspect = (file: string) => fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
        const previous = original ? inspect(original) : undefined;
        let proof = original && previous ? readCancellationProof(original, release.releaseId, previous) : undefined;
        const { item: current, subject } = await findRelease(id, release);
        ports.assertCurrent();
        const expectedRelease = requested ?? parseRelease();
        const marker = intent(subject, expectedRelease);
        if (original && original !== marker) throwIpcError('OWNER_CHANGED', 'Contribution subject changed');
        const directory = path.dirname(marker);
        let claimedMarker: fs.BigIntStats | undefined;
        let incompleteMarker: fs.BigIntStats | undefined;
        const unchanged = (expected: fs.BigIntStats) => proof !== undefined &&
          readCancellationProof(marker, release.releaseId, expected) === proof && sameIntentVersion(inspect(marker), expected);
        const matchesIncomplete = (expected: fs.BigIntStats) => {
          if (!sameIntentVersion(inspect(marker), expected)) return false;
          if (expected.size === 0n) return true;
          if (proof === undefined) return false;
          const expectedBytes = Buffer.from(proof, 'utf8');
          if (expected.size > BigInt(expectedBytes.length)) return false;
          try {
            const fd = fs.openSync(marker, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
            try {
              if (!sameIntentVersion(fs.fstatSync(fd, { bigint: true }), expected)) return false;
              const length = Number(expected.size);
              const bytes = Buffer.alloc(length + 1);
              if (fs.readSync(fd, bytes, 0, bytes.length, 0) !== length) return false;
              return bytes.subarray(0, length).equals(expectedBytes.subarray(0, length));
            } finally {
              fs.closeSync(fd);
            }
          } catch {
            return false;
          }
        };
        const settle = (expected: fs.BigIntStats | undefined, verify: (target: fs.BigIntStats) => boolean = unchanged) => {
          if (!expected) return;
          try {
            ports.assertWritableInstance();
            if (!verify(expected)) return;
            ports.assertWritableInstance();
            fs.rmSync(marker, { force: true });
          } catch {
            ports.assertCurrent();
          }
        };
        const confirmed = (item: wire.SubmissionView) => {
          ports.assertCurrent();
          if (strict) settle(claimedMarker ?? previous);
          else {
            ports.assertWritableInstance();
            fs.rmSync(marker, { force: true });
          }
          return releaseView(item, null);
        };
        if (current.reviewStatus === 'cancelled') return confirmed(current);
        if (previous) throwIpcError('RESULT_UNKNOWN', 'Awaiting confirmation of the previous cancellation');
        if (current.reviewStatus !== 'pending' || !current.actions?.canCancelReview)
          throwIpcError('PRECONDITION_FAILED', 'Review cannot be cancelled');
        let definitivelyRejected = false;
        try {
          const result = await request(wire.cancelledReview, '/plugins/' + segment(id) + '/releases/' + segment(release.releaseId) + '/cancel-review', {
            body: { expectedRelease }, claim(active) {
              if (active.authority !== subject.authority || active.membershipId !== subject.membershipId)
                throwIpcError('OWNER_CHANGED', 'Contribution account changed');
              fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
              if (strict) ports.assertWritableInstance();
              let fd: number;
              try { fd = fs.openSync(marker, 'wx', 0o600); }
              catch (error) {
                if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
                throwIpcError('RESULT_UNKNOWN', 'Awaiting confirmation of the previous cancellation');
              }
              let created: fs.BigIntStats | undefined;
              try {
                created = fs.fstatSync(fd, { bigint: true });
                if (strict) {
                  incompleteMarker = created;
                  proof = cancellationProof(marker, release.releaseId, created, crypto.randomUUID());
                  ports.assertWritableInstance();
                  fs.writeFileSync(fd, proof, 'utf8');
                  fs.fsyncSync(fd);
                }
                claimedMarker = fs.fstatSync(fd, { bigint: true });
                incompleteMarker = undefined;
              } catch (error) {
                if (strict) {
                  try { incompleteMarker = fs.fstatSync(fd, { bigint: true }); }
                  catch { incompleteMarker = created; }
                }
                throw error;
              } finally { fs.closeSync(fd); }
              if (strict && !unchanged(claimedMarker)) throwIpcError('PRECONDITION_FAILED', 'Cancellation intent changed');
            },
            settleRejection() {
              definitivelyRejected = true;
              if (strict) return claimedMarker ? settle(claimedMarker) : settle(incompleteMarker, matchesIncomplete);
              if (!claimedMarker) return;
              ports.assertWritableInstance();
              const named = fs.lstatSync(marker, { bigint: true, throwIfNoEntry: false });
              if (named?.isFile() && named.ino !== 0n && named.dev === claimedMarker.dev &&
                named.ino === claimedMarker.ino && named.birthtimeNs === claimedMarker.birthtimeNs)
                fs.rmSync(marker, { force: true });
            },
          });
          ports.assertCurrent();
          if (strict && (result.submission.revision.releaseId !== release.releaseId || result.submission.revision.sha256 !== release.sha256 ||
              result.submission.submissionId !== current.submissionId)) {
            throwIpcError('RESULT_UNKNOWN', 'Cancellation receipt did not match the requested release');
          }
          if (result.pluginId !== id || result.submission.releaseId !== release.releaseId || result.submission.reviewStatus !== 'cancelled')
            throwIpcError('RESULT_UNKNOWN', 'Cancellation has not been confirmed');
          return confirmed(result.submission);
        } catch (error) {
          ports.assertCurrent();
          if (!claimedMarker || definitivelyRejected) throw error;
          if (strict && error instanceof Error && 'code' in error &&
              (error.code === 'RESULT_UNKNOWN' || error.code === 'OWNER_CHANGED')) throw error;
          const latest = await findRelease(id, release).catch(failure => {
            if (!strict) throw failure;
            ports.assertCurrent();
            throwIpcError('RESULT_UNKNOWN', 'Cancellation could not be reconciled');
          });
          if (strict && latest.item.submissionId !== current.submissionId)
            throwIpcError('RESULT_UNKNOWN', 'Cancellation submission changed');
          ports.assertCurrent();
          if (latest.subject.authority !== subject.authority || latest.subject.membershipId !== subject.membershipId)
            throwIpcError('OWNER_CHANGED', 'Contribution account changed');
          if (latest.item.reviewStatus !== 'cancelled') throwIpcError('RESULT_UNKNOWN', 'Cancellation has not been confirmed');
          return confirmed(latest.item);
        }
      } finally {
        if (original) activeCancellations.delete(original);
      }
    },
  };
}
