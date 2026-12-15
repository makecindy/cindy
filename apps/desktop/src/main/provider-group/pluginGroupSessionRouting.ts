import { AgentStartupStoppedError } from '@cindy/maker-core';
import { PLUGIN_ENGINE_ACCOUNT_MODEL_UNAVAILABLE } from '../plugin-engine-accounts/accountSelectionFailure.js';
import { isPluginGroupProviderId } from '../../shared/pluginGroupIdentity.js';
import type { ProviderGroupConfig, ProviderGroupMember, ProviderGroupRebalanceSuggestion } from '../../shared/providerGroup.js';
import type { ProviderGroupBinding } from './bindings.js';
import type { ProviderGroupRouter } from './router.js';
import { providerGroupFailureSignals, decideProviderGroupFailure, providerGroupUnavailableError } from './failurePolicy.js';
import { pluginGroupStartEligible, verifiedPluginGroupMember, type PluginGroupSessionRow } from './pluginGroupSessionEligibility.js';

import { pluginGroupUsageState } from './pluginGroupRoutingFacts.js';
import type { ProviderGroupDirectory } from './directory.js';
import { PluginGroupStartNotDispatchedError } from './pluginGroupStartFailure.js';

type Route = { agentDeviceId: string | null; providerId: string };
export interface PluginGroupStartContext {
  sessionId: string;
  agentKind: 'acp';
  groupProviderId: string;
  model: string;
  member: ProviderGroupMember;
  route: Route;
  overrideRoute: true;
  retryable: boolean;
}

interface Ports {
  router: ProviderGroupRouter;
  readGroup(id: string): ProviderGroupConfig | null;
  readBinding(id: string): ProviderGroupBinding | null;
  writeBinding(id: string, binding: { providerId: string; memberKey: string } | null): Promise<void>;
  readRow(id: string): Promise<PluginGroupSessionRow | null>;
  persistRoute(id: string, route: Route): Promise<void>;
  hasHistory(id: string): Promise<boolean>;
  isReleased(id: string, group: { providerId: string }): boolean;
  directory: ProviderGroupDirectory;
  canSwitchAccount(id: string): Promise<boolean>;
  hasExplicitRemoteAccountExhaustion(row: PluginGroupSessionRow): Promise<boolean>;
  readStopError(id: string): Promise<{ id: string; providerId?: string; signals: unknown } | null>;
  isRunning(id: string): boolean;
  switchRoute(id: string, route: Route, model: string, assertCurrent: () => void): Promise<void>;
  ownerScope(): string;
  now(): number;
}

function routeOf(member: ProviderGroupMember): Route {
  return { agentDeviceId: member.agentDeviceId, providerId: member.providerId };
}

export async function applyPluginGroupAssignmentBeforeStart<T>(
  o: { id?: string; remoteHostId?: string | null },
  deps: {
    readProviderGroupBinding(id: string): ProviderGroupBinding | null;
    writeProviderGroupBinding(id: string, binding: null): Promise<void>;
    log: { warn(message: string, details: { sessionId: string | undefined; error: string }): void };
  },
  assignPluginGroup: () => Promise<T>,
): Promise<T | null> {
  if (o.remoteHostId) return null;
  if (o.id) {
    const binding = deps.readProviderGroupBinding(o.id);
    if (binding && !isPluginGroupProviderId(binding.providerId)) {
      await deps.writeProviderGroupBinding(o.id, null).catch((error) => {
        deps.log.warn('provider group: failed to clear stale binding before plugin engine start', {
          sessionId: o.id,
          error: error instanceof Error ? error.message : String(error),
        });
      });
      return null;
    }
  }
  return assignPluginGroup();
}

export function createPluginGroupSessionRouting(ports: Ports) {
  async function assign(sessionId: string, groupProviderId: string, model: string, exclude: ReadonlySet<string>) {
    const owner = ports.ownerScope();
    const initial = await ports.readRow(sessionId);
    const prior = ports.readBinding(sessionId);
    if (!initial || initial.sdkSessionId || await ports.hasHistory(sessionId)) return null;
    const pick = await ports.router.pick({ providerId: groupProviderId, agentKind: 'acp', model, localTask: true, reserveFor: sessionId, exclude, fresh: exclude.size > 0 });
    if (pick.kind === 'none') return null;
    if (pick.kind === 'unavailable') throw providerGroupUnavailableError(pick);
    const route = routeOf(pick.member);
    const current = await ports.readRow(sessionId);
    const history = await ports.hasHistory(sessionId);
    if (history || ports.ownerScope() !== owner || JSON.stringify(current) !== JSON.stringify(initial)
      || JSON.stringify(ports.readBinding(sessionId)) !== JSON.stringify(prior)) throw new Error('provider group: superseded by user action');
    await ports.writeBinding(sessionId, { providerId: groupProviderId, memberKey: pick.member.key });
    try {
      if (ports.ownerScope() !== owner) throw new Error('provider group: superseded by account change');
      await ports.persistRoute(sessionId, route);
    } catch (error) {
      if (ports.ownerScope() === owner && ports.readBinding(sessionId)?.memberKey === pick.member.key) {
        const saved = await ports.readRow(sessionId).catch(() => null);
        if (saved && (saved.agentDeviceId !== route.agentDeviceId || saved.providerId !== route.providerId)) {
          await ports.writeBinding(sessionId, prior ? { providerId: prior.providerId, memberKey: prior.memberKey } : null);
        }
      }
      throw error;
    }
    return { sessionId, agentKind: 'acp', groupProviderId, model, member: pick.member, route, overrideRoute: true, retryable: true } satisfies PluginGroupStartContext;
  }
  async function switchOffer(sessionId: string, targetKey?: string) {
    const owner = ports.ownerScope();
    if (ports.isRunning(sessionId)) return null;
    const row = await ports.readRow(sessionId);
    const binding = ports.readBinding(sessionId);
    const config = binding && ports.readGroup(binding.providerId);
    const current = row && binding && verifiedPluginGroupMember(binding, config, row);
    if (!row?.model || !binding || !config || !current || current.key !== binding.memberKey) return null;
    const error = await ports.readStopError(sessionId);
    if (!error || (error.providerId && error.providerId !== row.providerId)) return null;
    const failure = decideProviderGroupFailure(providerGroupFailureSignals(error.signals), 'run');
    if (failure.action !== 'switch' || (failure.cause !== 'usage-limit' && failure.cause !== 'auth')) return null;
    if (await ports.canSwitchAccount(sessionId)) return null;
    const directory = await ports.directory.resolveMembers(binding.providerId, config, { fresh: true });
    const currentFacts = directory.find(item => item.member.key === current.key);
    if (!currentFacts?.pluginEngine) {
      if (!row.agentDeviceId || !await ports.hasExplicitRemoteAccountExhaustion(row)) return null;
    }
    if (currentFacts?.pluginEngine?.accounts?.methods.length) {
      const quota = currentFacts.pluginQuota;
      if (!quota) return null;
      const usage = pluginGroupUsageState(quota, row.model, ports.now());
      if (usage.available && !usage.limited) return null;
    }
    const exclude = new Set([current.key]);
    for (const item of directory) {
      const usage = pluginGroupUsageState(item.pluginQuota, row.model, ports.now());
      if (!item.pluginQuota || !usage.available || usage.limited || !usage.quota || (targetKey && targetKey !== item.member.key)) {
        exclude.add(item.member.key);
      }
    }
    const pick = await ports.router.pick({
      providerId: binding.providerId, agentKind: 'acp', model: row.model, localTask: true,
      exclude, fresh: true, preview: true,
    });
    if (pick.kind !== 'member' || (targetKey && pick.member.key !== targetKey)
      || pick.member.kind === 'share' || ports.ownerScope() !== owner || ports.isRunning(sessionId)
      || ports.readBinding(sessionId)?.memberKey !== current.key) return null;
    return { row, binding, current, pick, owner, errorId: error.id };
  }

  return {
    async suggestSwitch(sessionId: string): Promise<ProviderGroupRebalanceSuggestion> {
      const offer = await switchOffer(sessionId);
      return offer ? { kind: 'plugin-switch', memberKey: offer.pick.member.key, label: offer.pick.label } : null;
    },
    async switchTo(sessionId: string, memberKey: string): Promise<boolean> {
      const offer = await switchOffer(sessionId, memberKey);
      if (!offer || !offer.row.model) return false;
      const { row, binding, current, pick, owner } = offer;
      const model = offer.row.model;
      const assertCurrent = () => {
        if (ports.ownerScope() !== owner || ports.isRunning(sessionId)
          || ![current.key, pick.member.key].includes(ports.readBinding(sessionId)?.memberKey ?? '')) {
          throw new Error('provider group: superseded by user action');
        }
      };
      assertCurrent();
      const latest = await ports.readRow(sessionId);
      const latestError = await ports.readStopError(sessionId);
      if (latest?.providerId !== row.providerId || latest.agentDeviceId !== row.agentDeviceId
        || latestError?.id !== offer.errorId) return false;
      assertCurrent();
      const config = ports.readGroup(binding.providerId);
      if (!config) return false;
      const reserve = await ports.router.pick({
        providerId: binding.providerId, agentKind: 'acp', model, localTask: true,
        exclude: new Set(config.members.filter(member => member.key !== pick.member.key).map(member => member.key)),
        fresh: true, reserveFor: sessionId,
      });
      if (reserve.kind !== 'member' || reserve.member.key !== pick.member.key) return false;
      const facts = reserve.resolved.find(item => item.member.key === pick.member.key)?.pluginQuota;
      const quota = pluginGroupUsageState(facts, model, ports.now());
      if (!facts || !quota.available || quota.limited || !quota.quota) return false;
      assertCurrent();
      await ports.writeBinding(sessionId, { providerId: binding.providerId, memberKey: pick.member.key });
      try {
        await ports.switchRoute(sessionId, routeOf(pick.member), model, assertCurrent);
        return true;
      } catch (error) {
        if (ports.ownerScope() === owner && ports.readBinding(sessionId)?.memberKey === pick.member.key) {
          const saved = await ports.readRow(sessionId);
          const member = saved && verifiedPluginGroupMember(binding, ports.readGroup(binding.providerId), saved);
          await ports.writeBinding(sessionId, member ? { providerId: binding.providerId, memberKey: member.key } : null);
        }
        throw error;
      }
    },
    async beforeStart(input: { sessionId: string; providerId?: string | null; agentDeviceId?: string; resumeSessionId?: string; model: string; excluded: boolean }) {
      const row = await ports.readRow(input.sessionId);
      const binding = ports.readBinding(input.sessionId);
      if (!row || input.excluded || (binding && !isPluginGroupProviderId(binding.providerId))) return null;
      if (binding) {
        if ((input.providerId != null && input.providerId !== row.providerId)
          || (input.agentDeviceId !== undefined && input.agentDeviceId !== row.agentDeviceId)) {
          await ports.writeBinding(input.sessionId, null);
          return null;
        }
        const member = verifiedPluginGroupMember(binding, ports.readGroup(binding.providerId), row);
        if (!member) {
          await ports.writeBinding(input.sessionId, null);
          return null;
        }
        if (member.key !== binding.memberKey) await ports.writeBinding(input.sessionId, { providerId: binding.providerId, memberKey: member.key });
        return {
          sessionId: input.sessionId, agentKind: 'acp', groupProviderId: binding.providerId, model: input.model,
          member, route: routeOf(member), overrideRoute: true, retryable: false,
        } satisfies PluginGroupStartContext;
      }
      if (!pluginGroupStartEligible({ ...input, row, existingHistory: await ports.hasHistory(input.sessionId) })
        || !ports.readGroup(row.providerId) || ports.isReleased(input.sessionId, { providerId: row.providerId })) return null;
      return assign(input.sessionId, row.providerId, input.model, new Set());
    },
    async nextAfterStartFailure(context: PluginGroupStartContext, error: unknown) {
      const localAccountModelMismatch = error instanceof AgentStartupStoppedError
        && (error as AgentStartupStoppedError & { code?: string }).code === PLUGIN_ENGINE_ACCOUNT_MODEL_UNAVAILABLE;
      if (!context.retryable || (!(error instanceof PluginGroupStartNotDispatchedError) && !localAccountModelMismatch)) return null;
      const row = await ports.readRow(context.sessionId);
      const binding = ports.readBinding(context.sessionId);
      const config = ports.readGroup(context.groupProviderId);
      if (!row || row.sdkSessionId || await ports.hasHistory(context.sessionId) || !config?.autoSwitch
        || binding?.providerId !== context.groupProviderId
        || verifiedPluginGroupMember(binding, config, row)?.key !== context.member.key) return null;
      const modelMismatch = localAccountModelMismatch || (error instanceof PluginGroupStartNotDispatchedError && error.accountModelUnavailable);
      if (!modelMismatch) {
        const decision = decideProviderGroupFailure(providerGroupFailureSignals((error as PluginGroupStartNotDispatchedError).cause), 'start');
        if (decision.action !== 'switch') return null;
        if (decision.cool) ports.router.markCooling(context.groupProviderId, context.member.key, ports.now() + 30 * 60_000,
          decision.cause === 'auth' ? undefined : context.model);
      }
      return assign(context.sessionId, context.groupProviderId, context.model, ports.router.markTried(context.sessionId, context.member.key));
    },
  };
}
