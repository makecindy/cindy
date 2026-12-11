import {
  ORGANIZATION_REVIEW_ID_PREFIX,
  organizationReviewDecision,
  type PersonalPluginChanges,
  type PersonalPluginSummary,
} from '../../shared/pluginAuthor.js';
import type { PluginReviewUpdate } from '../../shared/pluginContributions.js';
import type { PluginAuthorApi } from './api.js';

const MAX_LIST_BATCHES = 5;

export type OrganizationDecision = Omit<PluginReviewUpdate, 'unread'>;

interface Cache {
  owner: string;
  token: PersonalPluginChanges;
  entries: Map<string, OrganizationDecision>;
}

export function organizationDecision(plugin: PersonalPluginSummary): OrganizationDecision | null {
  const decision = organizationReviewDecision(plugin);
  if (!decision) return null;
  return {
    pluginId: `${ORGANIZATION_REVIEW_ID_PREFIX}${plugin.id}`,
    key: decision.key,
    status: decision.status,
    decidedAt: decision.at,
    releaseId: decision.releaseId,
    version: decision.version,
    sha256: null,
    revision: null,
  };
}

export function createOrganizationReviewUpdates(deps: {
  api: () => Pick<PluginAuthorApi, 'changes' | 'listPages'>;
  ownerKey: () => string | null;
}) {
  let cache: Cache | null = null;
  let inFlight: { owner: string; task: Promise<OrganizationDecision[]> } | null = null;

  async function read(): Promise<OrganizationDecision[]> {
    const owner = deps.ownerKey();
    if (!owner) return [];
    if (inFlight?.owner === owner) return inFlight.task;
    const task = load(owner);
    inFlight = { owner, task };
    try { return await task; }
    finally { if (inFlight?.task === task) inFlight = null; }
  }

  async function load(owner: string): Promise<OrganizationDecision[]> {
    const api = deps.api();
    const token: PersonalPluginChanges = await api.changes();
    if (deps.ownerKey() !== owner) return [];
    if (cache?.owner === owner && cache.token.changedAt === token.changedAt && cache.token.eventCount === token.eventCount) {
      cache = { ...cache, token };
      return [...cache.entries.values()];
    }
    const entries = new Map<string, OrganizationDecision>();
    let cursor: string | null = null;
    for (let batch = 0; batch < MAX_LIST_BATCHES; batch += 1) {
      const page = await api.listPages(cursor);
      if (deps.ownerKey() !== owner) return [];
      for (const plugin of page.plugins) {
        const decision = organizationDecision(plugin);
        if (decision) entries.set(decision.pluginId, decision);
      }
      cursor = page.nextCursor;
      if (!cursor) break;
    }
    cache = { owner, token, entries };
    return [...entries.values()];
  }

  return {
    read,
    isCurrent(pluginId: string, key: string): boolean {
      return cache?.owner === deps.ownerKey() && cache?.entries.get(pluginId)?.key === key;
    },
    currentDecision(pluginId: string, key: string): OrganizationDecision | null {
      if (cache?.owner !== deps.ownerKey()) return null;
      const entry = cache.entries.get(pluginId);
      return entry && entry.key === key ? entry : null;
    },
    readUpdatedAt(): string | null | undefined {
      return cache && cache.owner === deps.ownerKey() ? cache.token.readUpdatedAt : undefined;
    },
    updateReadUpdatedAt(readUpdatedAt: string | null): void {
      if (cache && cache.owner === deps.ownerKey()) {
        cache = { ...cache, token: { ...cache.token, readUpdatedAt } };
      }
    },
    changeToken(): string | null {
      return cache && cache.owner === deps.ownerKey()
        ? JSON.stringify([cache.token.changedAt, cache.token.eventCount]) : null;
    },
  };
}
