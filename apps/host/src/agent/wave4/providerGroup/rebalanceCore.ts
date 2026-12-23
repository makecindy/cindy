import type { ProviderGroupRuntime } from '../../../../../desktop/src/main/provider-group/runtimeCore.js';
import type { ProviderGroupEligibilityContext } from '../../../../../desktop/src/main/provider-group/service.js';
import {
  localGroupMemberKey, remoteGroupMemberKey, withTimeout,
  type ProviderGroupMemberLocator, type ProviderGroupSessionRouteRow, type ProviderGroupSessionRow,
} from '../../../../../desktop/src/main/provider-group/sessionGroupCore.js';
import { providerGroupMemberUsageState, providerGroupRebalanceTarget } from '../../../../../desktop/src/main/provider-group/usage.js';
import { throwIpcError } from '../../../../../desktop/src/main/utils/ipcValidate.js';
import { promptCacheTtlMsForProvider } from '../../../../../desktop/src/shared/modelGroups.js';
import { isPluginGroupProviderId } from '../../../../../desktop/src/shared/pluginGroupIdentity.js';
import type { ProviderGroupConfig, ProviderGroupMember, ProviderGroupMemberQuota, ProviderGroupRebalanceSuggestion } from '../../../../../desktop/src/shared/providerGroup.js';
import { isProviderShareAgentDeviceId } from '../../../../../desktop/src/shared/providerShare.js';
import type { RebalanceDecisionControl, RebalancePreferenceControl } from './accountActions.js';

export const PROVIDER_GROUP_HOST_REBALANCE = {
  acceptTtlMs: 2 * 60_000,
  backoffMs: 30 * 60_000,
  readTimeoutMs: 3_000,
  scope: 'Host 只为本机分组给改道建议和记录决策；远端分组和插件分组不改道。执行侧还不能把会话挪到别的成员时（movesSessions 为 false），不给建议、不收决策，偏好照常保存。',
} as const;

const SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/;

type Binding = { providerId: string; memberKey: string; groupDeviceId?: string | null };
type Row = ProviderGroupSessionRow & { model: string };
type Target = { memberKey: string; label: string; quota: ProviderGroupMemberQuota };

export type ProviderGroupRebalanceSessionPatch = { providerGroupRebalanceEnabled: boolean };

export interface ProviderGroupRebalanceSessionPorts {
  isTurnRunning(sessionId: string): boolean;
  isEligible(sessionId: string, context?: ProviderGroupEligibilityContext): Promise<boolean>;
  movesSessions(): boolean;
  captureSessionPatch(): (sessionId: string, patch: ProviderGroupRebalanceSessionPatch) => void;
}

export interface ProviderGroupRebalanceSources {
  readonly session: ProviderGroupRebalanceSessionPorts;
  readonly runtime: Pick<ProviderGroupRuntime, 'directory' | 'router'>;
  readonly locator: ProviderGroupMemberLocator;
  readBinding(sessionId: string): Binding | null;
  readGroup(providerId: string): ProviderGroupConfig | null;
  readSessionRow(sessionId: string): Promise<ProviderGroupSessionRouteRow | null>;
  readPrefs(sessionId: string): { autoRebalance: boolean; rebalanceDisabled: boolean };
  live(): boolean;
  now(): number;
  warn(code: 'PROVIDER_GROUP_REBALANCE_REMEMBER_FAILED'): void;
}

export interface ProviderGroupRebalancePlan {
  readonly providerId: string;
  readonly config: ProviderGroupConfig;
  readonly current: ProviderGroupMember;
  readonly target: string;
  readonly row: Row;
  locate(row: ProviderGroupSessionRow): Promise<string | null>;
}

export interface ProviderGroupHostRebalance {
  suggestion(sessionId: string): Promise<ProviderGroupRebalanceSuggestion>;
  plan(sessionId: string, clientId: string | undefined, isTurnRunning: (sessionId: string) => boolean): Promise<ProviderGroupRebalancePlan | null>;
  decision(sessionId: string, memberKey: string, remember: boolean, clientId: string | undefined, control: RebalanceDecisionControl): Promise<boolean>;
  preference(sessionId: string, enabled: boolean, control: RebalancePreferenceControl): Promise<boolean>;
  take(sessionId: string, clientId: string | undefined): string | null;
  failed(providerId: string, memberKey: string): void;
}

function retired(): never {
  throwIpcError('PRECONDITION_FAILED', 'Provider group owner retired');
}

function unsupported(): never {
  throwIpcError('UNSUPPORTED_CAPABILITY', 'Host cannot change provider groups yet');
}

function warmPromptCache(row: Row, now: number): boolean {
  const endedAt = row.lastTurnEndedAt;
  if (endedAt == null || !Number.isFinite(endedAt) || endedAt <= 0) return false;
  const idleMs = now - endedAt;
  return idleMs >= 0 && idleMs < promptCacheTtlMsForProvider({ id: row.providerId, model: row.model });
}

function routeDevice(member: ProviderGroupMember): string | null {
  return member.kind === 'local' ? null : member.agentDeviceId ?? null;
}

export function createProviderGroupHostRebalance(sources: ProviderGroupRebalanceSources): ProviderGroupHostRebalance {
  const accepted = new Map<string, Map<string, { memberKey: string; at: number }>>();
  const backoff = new Map<string, number>();
  const check = () => { if (!sources.live()) retired(); };
  const backoffKey = (providerId: string, memberKey: string) => `${providerId}\u0000${memberKey}`;

  function prune() {
    const now = sources.now();
    for (const [sessionId, messages] of accepted) {
      for (const [clientId, decision] of messages) {
        if (now - decision.at > PROVIDER_GROUP_HOST_REBALANCE.acceptTtlMs) messages.delete(clientId);
      }
      if (!messages.size) accepted.delete(sessionId);
    }
  }

  function bound(sessionId: string) {
    const binding = sources.readBinding(sessionId);
    const config = binding ? sources.readGroup(binding.providerId) : null;
    return binding && config ? { binding, config } : null;
  }

  async function sessionRow(sessionId: string): Promise<ProviderGroupSessionRow | null> {
    const row = await sources.readSessionRow(sessionId);
    check();
    return row && row.agentKind !== 'acp' ? row as ProviderGroupSessionRow : null;
  }

  async function memberKeyOf(binding: Binding, row: ProviderGroupSessionRow): Promise<string | null> {
    if (row.remoteHostId) return null;
    const key = binding.groupDeviceId
      ? await remoteGroupMemberKey(sources.locator, binding.groupDeviceId, binding.providerId, row)
      : await localGroupMemberKey(sources.locator, binding.providerId, row);
    check();
    return key;
  }

  function exclusion(providerId: string, config: ProviderGroupConfig, current: ProviderGroupMember): Set<string> {
    const exclude = new Set([current.key]);
    const now = sources.now();
    for (const member of config.members) {
      const key = backoffKey(providerId, member.key);
      const until = backoff.get(key);
      if (until === undefined) continue;
      if (until > now) exclude.add(member.key);
      else backoff.delete(key);
    }
    return exclude;
  }

  async function context(sessionId: string, isTurnRunning = (id: string) => sources.session.isTurnRunning(id)) {
    if (sources.readPrefs(sessionId).rebalanceDisabled || isTurnRunning(sessionId)) return null;
    const found = bound(sessionId);
    if (!found || found.binding.groupDeviceId) return null;
    const eligible = await sources.session.isEligible(sessionId);
    check();
    if (!eligible) return null;
    const row = await sessionRow(sessionId);
    if (!row?.model || row.remoteHostId) return null;
    const located = await memberKeyOf(found.binding, row);
    const current = located === found.binding.memberKey ? found.config.members.find(member => member.key === located) : undefined;
    if (!current || (current.paused && current.kind !== 'local')) return null;
    return { ...found, row: { ...row, model: row.model }, current };
  }

  function take(sessionId: string, clientId: string | undefined): string | null {
    check();
    prune();
    if (!clientId) return null;
    const messages = accepted.get(sessionId);
    const decision = messages?.get(clientId);
    messages?.delete(clientId);
    if (messages && !messages.size) accepted.delete(sessionId);
    return decision?.memberKey ?? null;
  }

  async function rebalanceTarget(providerId: string, config: ProviderGroupConfig, current: ProviderGroupMember, row: Row, exclude: ReadonlySet<string>): Promise<Target | null> {
    const { directory, router } = sources.runtime;
    const resolved = await withTimeout(directory.resolveMembers(providerId, config), PROVIDER_GROUP_HOST_REBALANCE.readTimeoutMs);
    check();
    const self = resolved?.find(item => item.member.key === current.key);
    if (!resolved || self?.state !== 'ok' || self.member.kind === 'share' || self.providerContinuity?.stale
      || router.coolingUntil(providerId, current.key, row.model) !== null) return null;
    const now = sources.now();
    const state = providerGroupMemberUsageState(self, row.model, now, row.agentKind);
    if (state.limited || !state.quota) return null;
    const candidates = router.rebalanceCandidates({ providerId, agentKind: row.agentKind, model: row.model, localTask: true, exclude }, resolved);
    const key = providerGroupRebalanceTarget(state.quota, candidates, now);
    const picked = key ? candidates.find(candidate => candidate.key === key) : undefined;
    return picked ? { memberKey: picked.key, label: picked.label, quota: picked.quota } : null;
  }

  return {
    async suggestion(sessionId) {
      check();
      if (isPluginGroupProviderId(sources.readBinding(sessionId)?.providerId)) unsupported();
      if (!sources.session.movesSessions()) return null;
      const found = await context(sessionId);
      if (!found) return null;
      const { binding, config, row, current } = found;
      if (config.strategy !== 'expiring' || warmPromptCache(row, sources.now())) return null;
      const target = await rebalanceTarget(binding.providerId, config, current, row, exclusion(binding.providerId, config, current));
      if (!target || sources.readPrefs(sessionId).rebalanceDisabled) return null;
      const member = config.members.find(candidate => candidate.key === target.memberKey);
      const ownDevices = !!member && !isProviderShareAgentDeviceId(row.agentDeviceId) && !isProviderShareAgentDeviceId(routeDevice(member));
      return { kind: ownDevices || sources.readPrefs(sessionId).autoRebalance ? 'auto' : 'ask', ...target };
    },

    async decision(sessionId, memberKey, remember, clientId, control) {
      check();
      if (isPluginGroupProviderId(sources.readBinding(sessionId)?.providerId)) return false;
      if (!sources.session.movesSessions() || sources.readPrefs(sessionId).rebalanceDisabled || !clientId || !SESSION_ID.test(clientId)) return false;
      const found = bound(sessionId);
      if (!found || found.binding.groupDeviceId || !found.config.members.some(member => member.key === memberKey)) return false;
      control.assertWritable();
      prune();
      const messages = accepted.get(sessionId) ?? new Map<string, { memberKey: string; at: number }>();
      messages.set(clientId, { memberKey, at: sources.now() });
      accepted.set(sessionId, messages);
      if (remember) {
        try {
          await control.writeAutoRebalance();
        } catch {
          check();
          sources.warn('PROVIDER_GROUP_REBALANCE_REMEMBER_FAILED');
        }
      }
      return true;
    },

    async preference(sessionId, enabled, control) {
      check();
      if (!SESSION_ID.test(sessionId)) return false;
      const found = bound(sessionId);
      if (!found) return false;
      const row = await sessionRow(sessionId);
      if (!row) return false;
      const located = await memberKeyOf(found.binding, row);
      if (located === null || !found.config.members.some(member => member.key === located)) return false;
      const patch = sources.session.captureSessionPatch();
      await control.writeEnabled();
      check();
      accepted.delete(sessionId);
      patch(sessionId, { providerGroupRebalanceEnabled: enabled });
      return true;
    },

    take,

    async plan(sessionId, clientId, isTurnRunning) {
      const target = take(sessionId, clientId);
      if (!target || !sources.session.movesSessions() || isPluginGroupProviderId(sources.readBinding(sessionId)?.providerId)) return null;
      const found = await context(sessionId, isTurnRunning);
      if (!found) return null;
      const { binding, config, row, current } = found;
      if (config.strategy !== 'expiring' || warmPromptCache(row, sources.now()) || sources.readPrefs(sessionId).rebalanceDisabled
        || !config.members.some(member => member.key === target) || exclusion(binding.providerId, config, current).has(target)
        || !sources.session.movesSessions()) return null;
      return { providerId: binding.providerId, config, current, target, row, locate: next => memberKeyOf(binding, next) };
    },

    failed(providerId, memberKey) {
      check();
      backoff.set(backoffKey(providerId, memberKey), sources.now() + PROVIDER_GROUP_HOST_REBALANCE.backoffMs);
    },
  };
}
