import {
  isLocalOnlyProviderForAgent,
  isSubscriptionDirectModel,
  type AgentKind,
  type ProviderView,
} from '@cindy/model-providers';
import type { ModelGroupCandidate } from '../../shared/modelGroups.js';

const SSH_CODEX_CACHE_TTL_MS = 15_000;

export function createSshModelGroupSupport(ports: {
  listSshCodexProviders?: (hostId: string) => Promise<ProviderView[]>;
  now?: () => number;
}) {
  const codexCache = new Map<string, { at: number; views: ProviderView[] | null }>();
  const now = ports.now ?? Date.now;

  async function sshCodexViews(hostId: string): Promise<ProviderView[] | null> {
    if (!ports.listSshCodexProviders) return null;
    const cached = codexCache.get(hostId);
    if (cached && now() - cached.at < SSH_CODEX_CACHE_TTL_MS) return cached.views;
    try {
      const views = await ports.listSshCodexProviders(hostId);
      codexCache.set(hostId, { at: now(), views });
      return views;
    } catch {
      codexCache.set(hostId, { at: now(), views: null });
      return null;
    }
  }

  async function sshFilter(
    sshHostId: string,
    candidate: ModelGroupCandidate,
    view: ProviderView | undefined,
  ): Promise<boolean> {
    if (candidate.agentDeviceId) return false;
    if (candidate.agentKind === 'acp') return false;
    if (isSubscriptionDirectModel(candidate.model)) return false;
    if (candidate.agentKind === 'codex') {
      if (candidate.providerId !== 'openai') return false;
      const remoteViews = await sshCodexViews(sshHostId);
      const remoteModels = remoteViews?.[0]?.models.codex;
      return Boolean(remoteModels?.some((item) => item.id === candidate.model));
    }
    const agent: AgentKind = candidate.agentKind === 'cc' ? 'claude-code' : 'pi';
    if (!view) return false;
    return !isLocalOnlyProviderForAgent(view, agent);
  }

  return { sshFilter, sshCodexViews };
}

export function createSshModelGroupFilter(ports: {
  listSshCodexProviders?: (hostId: string) => Promise<ProviderView[]>;
  now?: () => number;
}) {
  return createSshModelGroupSupport(ports).sshFilter;
}
