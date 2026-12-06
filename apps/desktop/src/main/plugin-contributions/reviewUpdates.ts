import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import type {
  AuthorHistoryEvent,
  ContributionChanges,
  ContributionReviewReadInput,
  MyPluginSummary,
  SubmissionView,
} from '../../shared/pluginContributionContract.js';
import type { PluginReviewUpdate } from '../../shared/pluginContributions.js';
import { ownerScopedUserDataPath } from '../appSessionState.js';
import { isPassiveSharedUserDataInstance } from '../authManager.js';
import { ServerApiError } from '../serverApiClient.desktop.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { ORGANIZATION_REVIEW_ID_PREFIX, type OrganizationReviewSnapshot } from '../../shared/pluginAuthor.js';
import { createPluginAuthorApi, pluginAuthorOwnerKey } from '../plugin-author/host.js';
import { createOrganizationReviewUpdates } from '../plugin-author/reviewUpdates.js';
import { ContributionApi } from './api.js';
import { assertContributionOwner, contributionAccountKey, contributionOwnerKey } from './prepared.js';

type Decision = Omit<PluginReviewUpdate, 'unread'>;
type ReviewCache = {
  owner: string;
  token: Pick<ContributionChanges, 'changedAt' | 'eventCount' | 'readUpdatedAt'>;
  entries: Map<string, Decision | null>;
};
type ServerReadsCache = {
  owner: string;
  readUpdatedAt: string | null;
  reads: Record<string, string>;
};
type ServerReadsResponse = {
  readUpdatedAt: string | null;
  reads: Record<string, string>;
};

const MAX_REVIEW_READ_BATCH = 100;
let cache: ReviewCache | null = null;
let inFlight: { owner: string; task: Promise<PluginReviewUpdate[]> } | null = null;
let teamInFlight: { owner: string; task: Promise<OrganizationReviewSnapshot> } | null = null;
let publicServerReads: ServerReadsCache | null = null;
let teamServerReads: ServerReadsCache | null = null;
const readSchema = z.object({ version: z.literal(1), read: z.record(z.string(), z.string()) });
// Organization plugins (#1541) join the same list and read markers under the `org:` prefix.
const organization = createOrganizationReviewUpdates({ api: createPluginAuthorApi, ownerKey: pluginAuthorOwnerKey });

function readFile(): string {
  const account = crypto.createHash('sha256').update(contributionAccountKey()).digest('hex');
  return ownerScopedUserDataPath('plugin-contributions', `review-read-${account}.v1.json`);
}
function readMarkers(file: string): Record<string, string> {
  try { return readSchema.parse(JSON.parse(fs.readFileSync(file, 'utf8'))).read; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' || error instanceof SyntaxError || error instanceof z.ZodError) return {};
    throw error;
  }
}
function writeMarkers(file: string, read: Record<string, string>): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${crypto.randomUUID()}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify({ version: 1, read }), { mode: 0o600 });
  fs.renameSync(temporary, file);
}
function prefixReads(slice: 'public' | 'team', reads: Record<string, string>): Record<string, string> {
  if (slice === 'public') return { ...reads };
  const prefixed: Record<string, string> = {};
  for (const [pluginId, key] of Object.entries(reads)) {
    prefixed[`${ORGANIZATION_REVIEW_ID_PREFIX}${pluginId}`] = key;
  }
  return prefixed;
}
function rawPluginId(slice: 'public' | 'team', pluginId: string): string {
  return slice === 'team' && pluginId.startsWith(ORGANIZATION_REVIEW_ID_PREFIX)
    ? pluginId.slice(ORGANIZATION_REVIEW_ID_PREFIX.length)
    : pluginId;
}
function isAuthOrOwnerError(error: unknown): boolean {
  if (error instanceof ServerApiError && (error.statusCode === 401 || error.statusCode === 403)) return true;
  if (error && typeof error === 'object' && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    if (code === 'OWNER_CHANGED' || code === 'ACCOUNT_REAUTH_REQUIRED' || code === 'PERMISSION_DENIED') return true;
  }
  return error instanceof Error && /^\[(OWNER_CHANGED|ACCOUNT_REAUTH_REQUIRED|PERMISSION_DENIED)\]/.test(error.message);
}
function isUnsupportedReadSyncError(error: unknown): boolean {
  return error instanceof ServerApiError && (error.statusCode === 404 || error.statusCode === 405);
}
function getServerReadsCache(slice: 'public' | 'team'): ServerReadsCache | null {
  return slice === 'public' ? publicServerReads : teamServerReads;
}
function setServerReadsCache(slice: 'public' | 'team', next: ServerReadsCache): void {
  if (slice === 'public') publicServerReads = next;
  else teamServerReads = next;
}

function decision(pluginId: string, value: SubmissionView | AuthorHistoryEvent): Decision | null {
  const status = 'reviewStatus' in value ? value.reviewStatus : value.type;
  const at = 'decidedAt' in value ? value.decidedAt : value.at;
  const revision = value.revision;
  if (!('reviewStatus' in value) && (status === 'disabled' || status === 'revoked' || status === 'enabled') && at) {
    const marketStatus = value.pluginStatus === 'archived' ? 'archived' : status as 'disabled' | 'revoked' | 'enabled';
    return { pluginId, key: JSON.stringify([value.eventId, marketStatus, at]), status: marketStatus, decidedAt: at,
      releaseId: value.releaseId, version: value.version, sha256: revision?.sha256 ?? null,
      revision: revision?.displayUpdatedAt ?? null };
  }
  if ((status !== 'approved' && status !== 'rejected') || !at || !revision || !value.version) return null;
  const key = JSON.stringify([revision.releaseId, revision.sha256, revision.displayUpdatedAt, status, at]);
  return { pluginId, key, releaseId: revision.releaseId, version: value.version, sha256: revision.sha256,
    revision: revision.displayUpdatedAt, status, decidedAt: at };
}
async function latestDecision(api: ContributionApi, plugin: MyPluginSummary): Promise<Decision | null> {
  const current = plugin.latestSubmission && decision(plugin.pluginId, plugin.latestSubmission);
  // Compare server events with the latest review: either can be the newest result.
  // A pending/cancelled version must not hide an older unread decision.
  const detail = await api.detail(plugin.pluginId);
  let history = detail.history;
  const cursors = new Set<string>();
  for (;;) {
    for (const event of history.events) {
      const result = decision(plugin.pluginId, event);
      if (result) return !current || Date.parse(result.decidedAt) >= Date.parse(current.decidedAt) ? result : current;
    }
    if (!history.nextCursor) return current || null;
    if (cursors.has(history.nextCursor)) throwIpcError('PRECONDITION_FAILED', 'Review history pagination did not advance');
    cursors.add(history.nextCursor);
    history = await api.history(plugin.pluginId, history.nextCursor);
  }
}
/** Public-market results; rereads only when the public change token moves. */
async function refreshPublic(api: ContributionApi): Promise<ReviewCache> {
  const owner = api.owner;
  const token = await api.changes();
  assertContributionOwner(owner);
  const previous = cache?.owner === owner ? cache : null;
  if (previous && previous.token.changedAt === token.changedAt && previous.token.eventCount === token.eventCount) {
    previous.token = {
      changedAt: token.changedAt,
      eventCount: token.eventCount,
      readUpdatedAt: token.readUpdatedAt,
    };
    return previous;
  }
  const held: ReviewCache = {
    owner,
    token: {
      changedAt: token.changedAt,
      eventCount: token.eventCount,
      readUpdatedAt: token.readUpdatedAt,
    },
    entries: new Map(),
  };
  const cursors = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await api.list({ query: '', filter: 'all', ...(cursor ? { cursor } : {}) });
    assertContributionOwner(owner);
    for (const plugin of page.plugins) {
      const result = await latestDecision(api, plugin);
      assertContributionOwner(owner);
      held.entries.set(plugin.pluginId, result);
    }
    cursor = page.nextCursor ?? undefined;
    if (cursor) {
      if (cursors.has(cursor)) throwIpcError('PRECONDITION_FAILED', 'Plugin pagination did not advance');
      cursors.add(cursor);
    }
  } while (cursor);
  assertContributionOwner(owner);
  cache = held;
  return held;
}

async function syncServerReads(
  slice: 'public' | 'team',
  owner: string,
  tokenReadUpdatedAt: string | null | undefined,
  decisions: readonly Decision[],
  transport: {
    fetch?: () => Promise<ServerReadsResponse>;
    push?: (reads: ContributionReviewReadInput[]) => Promise<ServerReadsResponse>;
    onTokenUpdated?: (readUpdatedAt: string | null) => void;
  },
): Promise<Record<string, string>> {
  // Older servers omit `readUpdatedAt` on `/changes`: skip remote sync without probing 404.
  if (tokenReadUpdatedAt === undefined || !transport.fetch) return {};
  let serverCache = getServerReadsCache(slice);
  if (tokenReadUpdatedAt === null) {
    serverCache = { owner, readUpdatedAt: null, reads: {} };
    setServerReadsCache(slice, serverCache);
  } else if (!serverCache || serverCache.owner !== owner || serverCache.readUpdatedAt !== tokenReadUpdatedAt) {
    try {
      const remote = await transport.fetch();
      assertContributionOwner(owner);
      serverCache = {
        owner,
        readUpdatedAt: remote.readUpdatedAt,
        reads: prefixReads(slice, remote.reads),
      };
      setServerReadsCache(slice, serverCache);
    } catch (error) {
      if (isAuthOrOwnerError(error)) throw error;
      if (isUnsupportedReadSyncError(error)) return {};
      // Preserve last known remote markers for this owner during transient server errors.
      return serverCache?.owner === owner ? serverCache.reads : {};
    }
  }

  let serverReads = serverCache.owner === owner ? serverCache.reads : {};
  const file = readFile();
  const localMarkers = readMarkers(file);
  assertContributionOwner(owner);

  // Backfill local read markers (from pre-upgrade clients or brief offline reads) that match the
  // current server decision, so other clients of the same account stop re-lighting cleared dots.
  if (!isPassiveSharedUserDataInstance() && transport.push) {
    const missing: ContributionReviewReadInput[] = [];
    for (const item of decisions) {
      if (localMarkers[item.pluginId] === item.key && serverReads[item.pluginId] !== item.key) {
        missing.push({
          pluginId: rawPluginId(slice, item.pluginId),
          key: item.key,
          decidedAt: item.decidedAt,
        });
      }
    }
    for (let index = 0; index < missing.length; index += MAX_REVIEW_READ_BATCH) {
      const batch = missing.slice(index, index + MAX_REVIEW_READ_BATCH);
      try {
        const pushed = await transport.push(batch);
        assertContributionOwner(owner);
        serverCache = {
          owner,
          readUpdatedAt: pushed.readUpdatedAt,
          reads: prefixReads(slice, pushed.reads),
        };
        setServerReadsCache(slice, serverCache);
        serverReads = serverCache.reads;
        transport.onTokenUpdated?.(pushed.readUpdatedAt);
      } catch (error) {
        if (isAuthOrOwnerError(error)) throw error;
        break;
      }
    }
  }

  // Mirror synced remote markers into the local cache so offline restarts retain them too.
  if (!isPassiveSharedUserDataInstance()) {
    assertContributionOwner(owner);
    const freshLocal = readMarkers(file);
    let dirty = false;
    for (const item of decisions) {
      if (serverReads[item.pluginId] === item.key && freshLocal[item.pluginId] !== item.key) {
        freshLocal[item.pluginId] = item.key;
        dirty = true;
      }
    }
    if (dirty) writeMarkers(file, freshLocal);
  }

  return serverReads;
}

function toUpdates(owner: string, decisions: Decision[], serverReads: Record<string, string>): PluginReviewUpdate[] {
  const markers = readMarkers(readFile());
  assertContributionOwner(owner);
  return decisions.map(value => ({
    ...value,
    unread: serverReads[value.pluginId] !== value.key && markers[value.pluginId] !== value.key,
  }));
}

/** Public-market review results. Organization results are a separate call (see below). */
export async function reviewUpdates(): Promise<PluginReviewUpdate[]> {
  const api = new ContributionApi();
  if (inFlight?.owner === api.owner) return inFlight.task;
  const owner = api.owner;
  const task = (async () => {
    const held = await refreshPublic(api);
    const decisions = [...held.entries.values()].flatMap(value => value ? [value] : []);
    const serverReads = await syncServerReads('public', owner, held.token.readUpdatedAt, decisions, {
      fetch: typeof api.reviewReads === 'function' ? () => api.reviewReads() : undefined,
      push: typeof api.markReviewReads === 'function' ? (reads) => api.markReviewReads(reads) : undefined,
      onTokenUpdated: (readUpdatedAt) => {
        if (cache?.owner === owner) cache.token.readUpdatedAt = readUpdatedAt;
      },
    });
    return toUpdates(owner, decisions, serverReads);
  })();
  inFlight = { owner, task };
  try { return await task; }
  finally { if (inFlight?.task === task) inFlight = null; }
}

/**
 * Organization ("团队共享") review results, read independently of the public ones so a slow or
 * failing side never holds back or drops the other (#1541). Shares the public read markers.
 */
export async function organizationReviewUpdates(): Promise<OrganizationReviewSnapshot> {
  const owner = contributionOwnerKey();
  if (teamInFlight?.owner === owner) return teamInFlight.task;
  const task = (async () => {
    const decisions = await organization.read();
    assertContributionOwner(owner);
    const authorApi = createPluginAuthorApi();
    const serverReads = await syncServerReads('team', owner, organization.readUpdatedAt(), decisions, {
      fetch: typeof authorApi.reviewReads === 'function' ? () => authorApi.reviewReads() : undefined,
      push: typeof authorApi.markReviewReads === 'function' ? (reads) => authorApi.markReviewReads(reads) : undefined,
      onTokenUpdated: (readUpdatedAt) => {
        organization.updateReadUpdatedAt(readUpdatedAt);
      },
    });
    return { updates: toUpdates(owner, decisions, serverReads), changeToken: organization.changeToken() };
  })();
  teamInFlight = { owner, task };
  try { return await task; }
  finally { if (teamInFlight?.task === task) teamInFlight = null; }
}

export async function markReviewRead(pluginId: string, key: string): Promise<void> {
  const api = new ContributionApi();
  const owner = api.owner;
  assertContributionOwner(owner);
  if (isPassiveSharedUserDataInstance()) throwIpcError('PRECONDITION_FAILED', 'Use the active Cindy instance');
  const isTeam = pluginId.startsWith(ORGANIZATION_REVIEW_ID_PREFIX);
  const current = isTeam
    ? organization.currentDecision(pluginId, key)
    : cache?.owner === owner && cache.entries.get(pluginId)?.key === key
      ? cache.entries.get(pluginId) ?? null
      : null;
  if (!current) throwIpcError('PRECONDITION_FAILED', 'Refresh the review result before marking it read');

  if (isTeam) {
    const authorApi = createPluginAuthorApi();
    if (organization.readUpdatedAt() !== undefined && typeof authorApi.markReviewReads === 'function') {
      try {
        const pushed = await authorApi.markReviewReads([{
          pluginId: rawPluginId('team', pluginId),
          key,
          decidedAt: current.decidedAt,
        }]);
        assertContributionOwner(owner);
        setServerReadsCache('team', {
          owner,
          readUpdatedAt: pushed.readUpdatedAt,
          reads: prefixReads('team', pushed.reads),
        });
        organization.updateReadUpdatedAt(pushed.readUpdatedAt);
      } catch (error) {
        if (isAuthOrOwnerError(error)) throw error;
        // Older servers (404/405) or brief network blips fall through to local persistence;
        // transient failures will automatically backfill on the next foreground refresh.
      }
    }
  } else if (cache?.owner === owner && cache.token.readUpdatedAt !== undefined && typeof api.markReviewReads === 'function') {
    try {
      const pushed = await api.markReviewReads([{
        pluginId,
        key,
        decidedAt: current.decidedAt,
      }]);
      assertContributionOwner(owner);
      setServerReadsCache('public', {
        owner,
        readUpdatedAt: pushed.readUpdatedAt,
        reads: prefixReads('public', pushed.reads),
      });
      if (cache?.owner === owner) cache.token.readUpdatedAt = pushed.readUpdatedAt;
    } catch (error) {
      if (isAuthOrOwnerError(error)) throw error;
    }
  }

  assertContributionOwner(owner);
  if (isPassiveSharedUserDataInstance()) throwIpcError('PRECONDITION_FAILED', 'Use the active Cindy instance');
  const file = readFile();
  const read = readMarkers(file);
  read[pluginId] = key;
  writeMarkers(file, read);
}
