import type { ContributionRequestScope } from './contributionPrepareCore.js';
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
import { throwIpcError } from '../utils/ipcValidate.js';
import { ORGANIZATION_REVIEW_ID_PREFIX, type OrganizationReviewSnapshot } from '../../shared/pluginAuthor.js';
import type { PluginAuthorApi } from '../plugin-author/api.js';
import { readBoundedFileNoFollowSync } from '../utils/readBoundedFile.js';
import { withCrossProcessLock } from '../device-link/crossProcessLock.js';
import { createOrganizationReviewUpdates } from '../plugin-author/reviewUpdates.js';
import type { ContributionApi } from './api.js';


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
type PublicApi = Pick<ContributionApi, 'owner' | 'list' | 'changes' | 'history' | 'detail' | 'reviewReads' | 'markReviewReads'>;
type TeamApi = Pick<PluginAuthorApi, 'changes' | 'listPages' | 'reviewReads' | 'markReviewReads'>;

export interface ReviewReadPorts {
  ownerKey(): string;
  assertOwner(owner: string): void;
  publicApi(scope?: ContributionRequestScope): PublicApi;
  teamApi(scope?: ContributionRequestScope): TeamApi;
  organizationScope(): { id: string; lease: string } | null;
  passive(): boolean;
  file(): string;
  serverStatus(error: unknown): number | undefined;
}

export function createReviewReadStateCore(ports: ReviewReadPorts) {
  const personal = createScopedReviews(ports);
  let team: { key: string; core: ReturnType<typeof createScopedReviews> } | undefined;
  function organizationReviews() {
    const account = ports.ownerKey();
    const organization = ports.organizationScope();
    const lease = organization?.lease ?? null;
    const key = JSON.stringify([account, lease]);
    if (team?.key !== key) {
      const check = (owner: string) => {
        ports.assertOwner(owner);
        if (team?.core !== core || owner !== account || (ports.organizationScope()?.lease ?? null) !== lease)
          throwIpcError('OWNER_CHANGED', 'Review organization changed');
      };
      const core = createScopedReviews({ ...ports, assertOwner: check, file: () => {
        check(account);
        return ports.file() + '.org-' + crypto.createHash('sha256').update(JSON.stringify(organization?.id ?? null)).digest('hex');
      } });
      team = { key, core };
    }
    return team.core;
  }
  return {
    reviewUpdates: personal.reviewUpdates,
    async organizationReviewUpdates() { return organizationReviews().organizationReviewUpdates(); },
    async markReviewRead(id: string, key: string, scope?: ContributionRequestScope) {
      const core = id.startsWith(ORGANIZATION_REVIEW_ID_PREFIX) ? organizationReviews() : personal;
      return core.markReviewRead(id, key, scope);
    },
  };
}

function createScopedReviews(ports: ReviewReadPorts) {
  const { ownerKey: contributionOwnerKey, assertOwner: assertContributionOwner, passive: isPassiveSharedUserDataInstance,
    teamApi: createPluginAuthorApi, file: readFile } = ports;
  let cache: ReviewCache | null = null;
  let inFlight: {
    owner: string;
    waiters: Set<{ scope?: ContributionRequestScope }>;
    isCancelled: () => boolean;
    task: Promise<PluginReviewUpdate[]>;
  } | null = null;
  let teamInFlight: { owner: string; task: Promise<OrganizationReviewSnapshot> } | null = null;
  let publicServerReads: ServerReadsCache | null = null;
  let teamServerReads: ServerReadsCache | null = null;
  const readSchema = z.object({ version: z.literal(1), read: z.record(z.string(), z.string()) });
  const organization = createOrganizationReviewUpdates({
    api: createPluginAuthorApi, ownerKey: () => {
      const organization = ports.organizationScope();
      return organization && JSON.stringify([ports.ownerKey(), organization.lease]);
    }
  });

  function readMarkers(file: string): Record<string, string> {
    try {
      const data = readBoundedFileNoFollowSync(file, 16 * 1024 * 1024);
      if (!data) throwIpcError('PRECONDITION_FAILED', 'Review markers unavailable');
      return readSchema.parse(JSON.parse(data.toString('utf8'))).read;
    }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT' || error instanceof SyntaxError || error instanceof z.ZodError) return {};
      throw error;
    }
  }
  function writeMarkers(file: string, read: Record<string, string>, check: () => void): void {
    const temporary = `${file}.${crypto.randomUUID()}.tmp`;
    try {
      check();
      fs.writeFileSync(temporary, JSON.stringify({ version: 1, read }), { mode: 0o600, flag: 'wx' });
      check();
      fs.renameSync(temporary, file);
    } finally { fs.rmSync(temporary, { force: true }); }
  }
  function assertWritable(owner: string) {
    assertContributionOwner(owner);
    if (isPassiveSharedUserDataInstance()) throwIpcError('PRECONDITION_FAILED', 'Use the active Cindy instance');
  }
  async function mergeMarkers(file: string, owner: string, entries: readonly Pick<Decision, 'pluginId' | 'key'>[], validate?: () => void) {
    const check = () => { assertWritable(owner); validate?.(); };
    check();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    await withCrossProcessLock(file + '.lock', { label: 'review-read', beforeAttempt: check }, async status => {
      if (!status.held) throwIpcError('PRECONDITION_FAILED', 'Review markers are busy');
      check();
      const fresh = readMarkers(file);
      for (const entry of entries) fresh[entry.pluginId] = entry.key;
      writeMarkers(file, fresh, check);
    });
    check();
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
    if ([401, 403].includes(ports.serverStatus(error) ?? 0)) return true;
    if (error && typeof error === 'object' && 'code' in error) {
      const code = (error as { code?: unknown }).code;
      if (code === 'OWNER_CHANGED' || code === 'ACCOUNT_REAUTH_REQUIRED' || code === 'PERMISSION_DENIED' || code === 'CONNECTION_CANCELLED') return true;
    }
    return error instanceof Error && /^\[(OWNER_CHANGED|ACCOUNT_REAUTH_REQUIRED|PERMISSION_DENIED|CONNECTION_CANCELLED)\]/.test(error.message);
  }
  function isUnsupportedReadSyncError(error: unknown): boolean {
    return [404, 405].includes(ports.serverStatus(error) ?? 0);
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
      return {
        pluginId, key: JSON.stringify([value.eventId, marketStatus, at]), status: marketStatus, decidedAt: at,
        releaseId: value.releaseId, version: value.version, sha256: revision?.sha256 ?? null,
        revision: revision?.displayUpdatedAt ?? null
      };
    }
    if ((status !== 'approved' && status !== 'rejected') || !at || !revision || !value.version) return null;
    const key = JSON.stringify([revision.releaseId, revision.sha256, revision.displayUpdatedAt, status, at]);
    return {
      pluginId, key, releaseId: revision.releaseId, version: value.version, sha256: revision.sha256,
      revision: revision.displayUpdatedAt, status, decidedAt: at
    };
  }
  async function latestDecision(api: PublicApi, plugin: MyPluginSummary): Promise<Decision | null> {
    const current = plugin.latestSubmission && decision(plugin.pluginId, plugin.latestSubmission);
    const detail = await api.detail(plugin.pluginId);
    assertContributionOwner(api.owner);
    let history = detail.history;
    const cursors = new Set<string>();
    for (; ;) {
      for (const event of history.events) {
        const result = decision(plugin.pluginId, event);
        if (result) return !current || Date.parse(result.decidedAt) >= Date.parse(current.decidedAt) ? result : current;
      }
      if (!history.nextCursor) return current || null;
      if (cursors.has(history.nextCursor)) throwIpcError('PRECONDITION_FAILED', 'Review history pagination did not advance');
      cursors.add(history.nextCursor);
      history = await api.history(plugin.pluginId, history.nextCursor);
      assertContributionOwner(api.owner);
    }
  }
  async function refreshPublic(api: PublicApi): Promise<ReviewCache> {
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
      check?: () => void;
      fetch?: () => Promise<ServerReadsResponse>;
      push?: (reads: ContributionReviewReadInput[]) => Promise<ServerReadsResponse>;
      onTokenUpdated?: (readUpdatedAt: string | null) => void;
    },
  ): Promise<Record<string, string>> {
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
        assertContributionOwner(owner);
        if (isAuthOrOwnerError(error)) throw error;
        if (isUnsupportedReadSyncError(error)) return {};
        return serverCache?.owner === owner ? serverCache.reads : {};
      }
    }

    let serverReads = serverCache.owner === owner ? serverCache.reads : {};
    const file = readFile();
    const localMarkers = readMarkers(file);
    assertContributionOwner(owner);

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
          assertWritable(owner);
          transport.check?.();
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
          assertContributionOwner(owner);
          if (isAuthOrOwnerError(error)) throw error;
          break;
        }
      }
    }

    if (!isPassiveSharedUserDataInstance()) {
      assertContributionOwner(owner);
      const missing = decisions.filter(item => serverReads[item.pluginId] === item.key && localMarkers[item.pluginId] !== item.key);
      if (missing.length) await mergeMarkers(file, owner, missing, transport.check);
      assertContributionOwner(owner);
    }

    return serverReads;
  }

  function toUpdates(owner: string, decisions: Decision[], serverReads: Record<string, string>): PluginReviewUpdate[] {
    assertContributionOwner(owner);
    const markers = readMarkers(readFile());
    assertContributionOwner(owner);
    return decisions.map(value => ({
      ...value,
      unread: serverReads[value.pluginId] !== value.key && markers[value.pluginId] !== value.key,
    }));
  }

  async function reviewUpdates(scope?: ContributionRequestScope): Promise<PluginReviewUpdate[]> {
    scope?.assertCurrent();
    const owner = contributionOwnerKey();
    const waiter = { scope };
    for (;;) {
      const existing = inFlight;
      if (existing && existing.owner === owner && !existing.isCancelled()) {
        existing.waiters.add(waiter);
        try {
          const updates = await existing.task;
          scope?.assertCurrent();
          assertContributionOwner(owner);
          return updates;
        } catch (error) {
          if (existing.isCancelled()) {
            scope?.assertCurrent();
            assertContributionOwner(owner);
            if (inFlight === existing) inFlight = null;
            continue;
          }
          throw error;
        } finally {
          existing.waiters.delete(waiter);
        }
      }
      const waiters = new Set<{ scope?: ContributionRequestScope }>([waiter]);
      let cancelled = false;
      const sharedScope: ContributionRequestScope = {
        assertCurrent() {
          let failure: unknown;
          let hasFailure = false;
          for (const item of waiters) {
            if (!item.scope) return;
            try { item.scope.assertCurrent(); return; }
            catch (error) { failure = error; hasFailure = true; }
          }
          cancelled = true;
          if (hasFailure) throw failure;
          throwIpcError('CONNECTION_CANCELLED', 'Contribution document changed');
        },
        async refresh() {
          for (const item of waiters) {
            if (!item.scope?.refresh) continue;
            try { item.scope.assertCurrent(); }
            catch { continue; }
            return item.scope.refresh();
          }
          return false;
        },
      };
      const api = ports.publicApi(sharedScope);
      const activeOwner = api.owner;
      const task = (async () => {
        const held = await refreshPublic(api);
        sharedScope.assertCurrent();
        const decisions = [...held.entries.values()].flatMap(value => value ? [value] : []);
        assertContributionOwner(activeOwner);
        const serverReads = await syncServerReads('public', activeOwner, held.token.readUpdatedAt, decisions, {
          check: sharedScope.assertCurrent,
          fetch: typeof api.reviewReads === 'function' ? () => api.reviewReads() : undefined,
          push: typeof api.markReviewReads === 'function' ? (reads) => api.markReviewReads(reads) : undefined,
          onTokenUpdated: (readUpdatedAt) => {
            if (cache?.owner === activeOwner) cache.token.readUpdatedAt = readUpdatedAt;
          },
        });
        assertContributionOwner(activeOwner);
        return toUpdates(activeOwner, decisions, serverReads);
      })();
      const entry = { owner: activeOwner, waiters, isCancelled: () => cancelled, task };
      inFlight = entry;
      try {
        const updates = await task;
        scope?.assertCurrent();
        assertContributionOwner(activeOwner);
        return updates;
      } finally {
        waiters.delete(waiter);
        if (inFlight === entry) inFlight = null;
      }
    }
  }

  async function organizationReviewUpdates(): Promise<OrganizationReviewSnapshot> {
    const owner = contributionOwnerKey();
    if (teamInFlight?.owner === owner) {
      const updates = await teamInFlight.task;
      assertContributionOwner(owner);
      return updates;
    }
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
      assertContributionOwner(owner);
      return { updates: toUpdates(owner, decisions, serverReads), changeToken: organization.changeToken() };
    })();
    teamInFlight = { owner, task };
    try { const updates = await task; assertContributionOwner(owner); return updates; }
    finally { if (teamInFlight?.task === task) teamInFlight = null; }
  }

  async function markReviewRead(pluginId: string, key: string, scope?: ContributionRequestScope): Promise<void> {
    scope?.assertCurrent();
    const api = ports.publicApi(scope);
    const owner = api.owner;
    assertContributionOwner(owner);
    if (isPassiveSharedUserDataInstance()) throwIpcError('PRECONDITION_FAILED', 'Use the active Cindy instance');
    const isTeam = pluginId.startsWith(ORGANIZATION_REVIEW_ID_PREFIX);
    const decisionForKey = () => isTeam
      ? organization.currentDecision(pluginId, key)
      : cache?.owner === owner && cache.entries.get(pluginId)?.key === key
        ? cache.entries.get(pluginId) ?? null
        : null;
    const requireDecision = () => {
      scope?.assertCurrent();
      const current = decisionForKey();
      if (!current) throwIpcError('PRECONDITION_FAILED', 'Refresh the review result before marking it read');
      return current;
    };
    const current = requireDecision();

    const file = readFile();
    await mergeMarkers(file, owner, [current], requireDecision);
    assertWritable(owner);
    requireDecision();

    const slice = isTeam ? 'team' : 'public';
    const readUpdatedAt = isTeam ? organization.readUpdatedAt() : cache?.token.readUpdatedAt;
    if (readUpdatedAt === undefined) return;
    const reads = [{ pluginId: rawPluginId(slice, pluginId), key, decidedAt: current.decidedAt }];
    if (isTeam) {
      const authorApi = createPluginAuthorApi(scope);
      scope?.assertCurrent();
      if (typeof authorApi.markReviewReads === 'function') {
        void authorApi.markReviewReads(reads).catch(() => undefined);
      }
    } else if (typeof api.markReviewReads === 'function') {
      void api.markReviewReads(reads).catch(() => undefined);
    }
  }
  return { reviewUpdates, organizationReviewUpdates, markReviewRead };
}
