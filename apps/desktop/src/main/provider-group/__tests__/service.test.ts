import type { ProviderView } from '@cindy/model-providers';
import { describe, expect, it, vi } from 'vitest';
import { newRuntimeState, translateSdkMessage } from '../../../../../../packages/maker-core/src/agents/claude-code/translator';
import { createAsyncQueue } from '../../../../../../packages/maker-core/src/agents/shared/async-queue';
import { UsageTracker } from '../../../../../../packages/maker-core/src/agents/shared/usage-tracker';
import type { AgentEvent } from '@cindy/maker-core';
import { relayRunFailureOf } from '../../remote-agent/host/groupRelay';
import { decideProviderGroupFailure, mixedPoolRecoveryDisposition } from '../failurePolicy';
import { readTurnUsageResetAt } from '../../goal-host/usageLimit';
import { createAutomaticContinueEligibility, type CompanionFailoverSnapshot } from '../../maker-ipc/automaticContinueEligibility';

import { normalizeLocalProviderGroupConfig, type ProviderGroupConfig, type ProviderGroupMember } from '../../../shared/providerGroup';
import type { ClaudeSubscriptionUsageSnapshot } from '../../../shared/claudeSubscriptionUsage';
import type { ProviderGroupBinding, ProviderGroupRef } from '../bindings.desktop';
import type { ProviderGroupDirectory, ResolvedMemberState, ResolvedProviderGroupMember } from '../directory';
import { PROVIDER_GROUP_FAILURE_COOLDOWN_MS } from '../cooling';
import { createProviderGroupGuestSwitch, PROVIDER_GROUP_SWITCH_OFFER_TTL_MS } from '../guestSwitch';
import { createProviderGroupRouter, PROVIDER_GROUP_DEFAULT_COOLDOWN_MS, PROVIDER_GROUP_TURN_WINDOW_MS } from '../router';
import { providerGroupCodexUsageSnapshot, type ProviderGroupCodexUsageSnapshot } from '../usage';
import {
  createProviderGroupService,
  ProviderGroupMemberBlockedError,
  PROVIDER_GROUP_PRE_SEND_FAILED_TTL_MS,
  PROVIDER_GROUP_REBALANCE_ACCEPT_TTL_MS,
  PROVIDER_GROUP_REBALANCE_BACKOFF_MS,
  PROVIDER_GROUP_RECENT_DROP_MS,
  PROVIDER_GROUP_RECONNECT_MAX_ATTEMPTS,
  PROVIDER_GROUP_SUPERSEDED_ERROR,
  PROVIDER_GROUP_UNAVAILABLE_ERROR,
  type ProviderGroupServiceDeps,
  type ProviderGroupSessionRow,
} from '../service';

const MODEL = 'claude-opus-5-5';

function view(id: string, model: Record<string, unknown> = {}): ProviderView {
  return {
    id,
    name: id,
    agents: ['claude-code', 'codex'],
    connected: true,
    models: Object.fromEntries(['claude-code', 'codex'].map(kind =>
      [kind, [{ id: MODEL, name: MODEL, efforts: [], defaultEffort: null, ...model }]])),
    routing: { 'claude-code': {}, codex: {} },
  } as unknown as ProviderView;
}

function member(kind: ProviderGroupMember['kind'], agentDeviceId: string | null, providerId: string): ProviderGroupMember {
  const key = kind === 'local' ? 'local' : `${kind}:${agentDeviceId!.replace(/^share:/, '')}:${providerId}`;
  return { key, kind, agentDeviceId, providerId, limit: 4, limitSet: true, weight: 1, paused: false };
}

const LEASE = { recovery: 'lease' };
import * as modelGroupBindings from '../../model-groups/sessionBindings.js';

const SWITCH_FAILURES = [
  { cause: 'usage-limit', signals: { sdkError: 'rate_limit' } },
  { cause: 'overload', signals: { reason: 'upstream-overload', codexErrorInfo: 'serverOverloaded' } },
] as const;
const LOCAL = member('local', null, 'anthropic');
const MINI = member('device', 'mini', 'anthropic-1a2b3c4d');
const STUDIO = member('share', 'share:s1', 'anthropic');

function harness(options: {
  members?: ProviderGroupMember[];
  strategy?: ProviderGroupConfig['strategy'];
  row?: Partial<ProviderGroupSessionRow>;
  offline?: string[];
  autoSwitch?: boolean;
  unusableModel?: Record<string, Record<string, unknown>>;
  usage?: Record<string, ClaudeSubscriptionUsageSnapshot>;
  shareQuota?: ResolvedProviderGroupMember['shareQuota'];
  codexUsage?: Record<string, ProviderGroupCodexUsageSnapshot>;
  cachedUnavailable?: { members: string[]; stale: boolean };
  stale?: string[];
  readBoundQuotaBelowReserve?: ProviderGroupServiceDeps['readBoundQuotaBelowReserve'];
  isAwaitingCodexAccount?: ProviderGroupServiceDeps['isAwaitingCodexAccount'];
} = {}) {
  let now = 1_000_000;
  const config: ProviderGroupConfig = {
    strategy: options.strategy ?? 'order',
    autoSwitch: options.autoSwitch ?? true,
    members: options.members ?? [LOCAL, MINI, STUDIO],
  };
  const offline = new Set(options.offline ?? []);
  const bindings = new Map<string, ProviderGroupBinding>();
  const released = new Map<string, ProviderGroupRef>();
  const autoRebalance = new Set<string>();
  const disabledRebalance = new Set<string>();
  const probe = vi.fn(async (agentDeviceId: string, providerId: string): Promise<ResolvedMemberState> => {
    const found = config.members.find((m) => m.agentDeviceId === agentDeviceId && m.providerId === providerId);
    return found && offline.has(found.key) ? 'offline' : 'ok';
  });
  const directory: ProviderGroupDirectory = {
    async resolveMembers(_providerId, current) {
      return current.members.map((m): ResolvedProviderGroupMember => offline.has(m.key)
        ? { member: m, label: m.key, state: 'offline' }
        : options.cachedUnavailable?.members.includes(m.key)
          ? { member: m, label: `${m.key}-name`, state: 'unavailable',
            ...(options.cachedUnavailable.stale ? { providerContinuity: { stale: true, remainingMs: 600_000 } } : {}) }
          : { member: m, label: `${m.key}-name`, state: 'ok', view: view(m.providerId, options.unusableModel?.[m.key]),
            ...(options.stale?.includes(m.key) ? { providerContinuity: { stale: true, remainingMs: 600_000 } } : {}),
            ...(m.kind === 'share' ? { shareQuota: options.shareQuota } : {}),
            claudeUsage: options.usage?.[m.key], codexUsage: options.codexUsage?.[m.key] });
    },
    async listCandidates() {
      return [];
    },
    async readDeviceCatalog() {
      return [];
    },
    probe,
    memberLabel: (m) => m.label ?? m.key,
    invalidate: vi.fn(),
  };
  const router = createProviderGroupRouter({
    directory,
    readGroup: (id) => (id === 'anthropic' ? config : null),
    listBindings: () => Object.fromEntries(bindings),
    isTurnRunning: () => false,
    now: () => now,
  });
  const row: ProviderGroupSessionRow = {
    agentKind: 'claude-code',
    model: MODEL,
    providerId: 'anthropic',
    agentDeviceId: null,
    remoteHostId: null,
    sdkSessionId: null,
    ...options.row,
  };
  const deps = {
    router,
    readBoundQuotaBelowReserve: options.readBoundQuotaBelowReserve,
    isAwaitingCodexAccount: options.isAwaitingCodexAccount,
    directory,
    readGroup: (id: string) => (id === 'anthropic' ? config : null),
    readBinding: (id: string) => bindings.get(id) ?? null,
    writeBinding: vi.fn(async (id: string, binding: { providerId: string; memberKey: string } | null) => {
      if (binding) bindings.set(id, { ...binding, at: now });
      else bindings.delete(id);
    }),
    isReleased: (id: string, group: ProviderGroupRef) => {
      const entry = released.get(id);
      return entry?.providerId === group.providerId && (entry.groupDeviceId ?? null) === (group.groupDeviceId ?? null);
    },
    markReleased: vi.fn(async (id: string, group: ProviderGroupRef) => {
      released.set(id, group);
    }),
    readSessionRow: vi.fn(async () => row),
    resolveImplicitProvider: vi.fn(async () => 'anthropic'),
    persistRoute: vi.fn(async (_id: string, route: { agentDeviceId: string | null; providerId: string | null }) => {
      row.agentDeviceId = route.agentDeviceId;
      row.providerId = route.providerId;
    }),
    hasAssistantHistory: vi.fn(async () => false),
    isFailoverEligible: vi.fn<ProviderGroupServiceDeps['isFailoverEligible']>(async () => true),
    leaseRecovery: vi.fn((): object | null => LEASE),
    isLeaseCurrent: vi.fn(() => true),
    rearmContinue: vi.fn((): number | null => 99),
    cancelContinue: vi.fn(),
    switchAgentLocation: vi.fn<ProviderGroupServiceDeps['switchAgentLocation']>(async (_id, route) => {
      row.agentDeviceId = route.agentDeviceId;
      row.providerId = route.providerId;
    }),
    isTurnRunning: vi.fn(() => false),
    hasLiveSession: vi.fn((_id: string) => true),
    continueSession: vi.fn(async () => 'resumed' as const),
    fallback: vi.fn(),
    readResetAt: vi.fn<ProviderGroupServiceDeps['readResetAt']>(() => null),
    readAutoRebalance: vi.fn((id: string) => autoRebalance.has(id)),
    readRebalanceDisabled: vi.fn((id: string) => disabledRebalance.has(id)),
    writeRebalanceEnabled: vi.fn(async (id: string, enabled: boolean) => {
      if (enabled) disabledRebalance.delete(id);
      else disabledRebalance.add(id);
    }),
    writeAutoRebalance: vi.fn(async (id: string) => {
      autoRebalance.add(id);
    }),
    now: () => now,
    sleep: vi.fn(async (_ms: number) => {}),
    log: { info: vi.fn(), warn: vi.fn() },
  } satisfies ProviderGroupServiceDeps;
  const service = createProviderGroupService(deps);
  return { service, deps, row, bindings, released, router, config, offline, probe, advance: (ms: number) => { now += ms; } };
}

async function flush() {
  for (let i = 0; i < 60; i++) await Promise.resolve();
}

describe('companion group failover eligibility', () => {
  function companionHarness(role = 'canonical') {
    const h = harness({ members: [LOCAL, MINI] });
    const companion: CompanionFailoverSnapshot = { role, profileStatus: 'active', hiddenAt: null, shadowed: false };
    const state = { source: 'bot', status: 'active', orcaRole: null as string | null };
    const deps = {
      ownerEpoch: () => 'owner', isPaused: () => false, isShared: () => false,
      readSession: async () => state, goalOwnsRecovery: async () => false,
      readCompanion: async (): Promise<CompanionFailoverSnapshot | null> => companion, ownsCompanionInput: () => true,
    };
    const eligibility = createAutomaticContinueEligibility(deps);
    h.deps.isFailoverEligible.mockImplementation(eligibility.providerGroup);
    h.bindings.set('s1', { providerId: 'anthropic', memberKey: LOCAL.key, at: 1 });
    return { ...h, companion, state, eligibility, eligibilityDeps: deps };
  }

  it('keeps a Claude sign-in refusal on the original session even with another connected member', async () => {
    const h = companionHarness();
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = {
      rt: newRuntimeState(), tracker: new UsageTracker(),
      turn: {
        text: '', toolUses: 0, apiCalls: 0, sawCompactBoundary: false, hasEmittedText: false, uiEmittedText: '',
        pendingApiError: null, interruptRequested: false, generation: 0, interruptGeneration: 0, lastAssistantMsgHadSubstance: true,
      },
      log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() }, getModel: () => MODEL, getEffort: () => 'high',
      getPermissionMode: () => 'auto', onSessionId: vi.fn(), getSdkSessionId: () => undefined, getLogTitle: () => undefined,
    };
    translateSdkMessage({
      type: 'assistant', error: 'invalid_request', apiError: 'stored_login_refused',
      apiErrorParams: { refusal: 'session_owner_profile', account: 'private-account', organization: 'private-org' },
      message: { content: [{ type: 'text', text: 'private-account' }] },
    }, queue, ctx);
    translateSdkMessage({ type: 'result', is_error: true }, queue, ctx);
    queue.end();
    const relayed = [];
    for await (const event of queue) {
      const failure = relayRunFailureOf(event);
      if (failure) relayed.push(failure);
    }
    expect(relayed).toEqual([{
      reason: 'claude-session-login-mismatch', sdkError: 'invalid_request', message: expect.stringContaining('new session'),
    }]);
    expect(JSON.stringify(relayed)).not.toContain('private-');
    const failure = relayed[0]!;
    expect(decideProviderGroupFailure(failure, 'run')).toEqual({ action: 'stay', why: 'session-login-mismatch' });
    expect(mixedPoolRecoveryDisposition(failure, false)).toBeNull();
    expect(h.service.mayHandleTurnError('s1', failure)).toBe(false);
    await h.service.onTurnError('s1', failure, 1);
    await h.service.onTurnError('s1', failure, 1);
    expect(h.deps.switchAgentLocation).not.toHaveBeenCalled();
    expect(h.deps.continueSession).not.toHaveBeenCalled();
    expect(h.deps.writeBinding).not.toHaveBeenCalled();
    expect(h.router.coolingUntil('anthropic', LOCAL.key, MODEL)).toBeNull();
  });

  it('keeps a result-only Claude sign-in refusal on the original session', async () => {
    const h = companionHarness();
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = {
      rt: newRuntimeState(), tracker: new UsageTracker(),
      turn: {
        text: '', toolUses: 0, apiCalls: 0, sawCompactBoundary: false, hasEmittedText: false, uiEmittedText: '',
        pendingApiError: null, interruptRequested: false, generation: 0, interruptGeneration: 0, lastAssistantMsgHadSubstance: true,
      },
      log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() }, getModel: () => MODEL, getEffort: () => 'high',
      getPermissionMode: () => 'auto', onSessionId: vi.fn(), getSdkSessionId: () => undefined, getLogTitle: () => undefined,
    };
    translateSdkMessage({
      type: 'result', is_error: true,
      result: "Nothing was sent: this session can't continue on your current sign-in. To continue it here, sign in again with the account or API key it began with. To keep your current sign-in, start a new session.",
    }, queue, ctx);
    queue.end();
    const relayed = [];
    for await (const event of queue) {
      const failure = relayRunFailureOf(event);
      if (failure) relayed.push(failure);
    }
    expect(relayed).toEqual([{
      reason: 'claude-session-login-mismatch', sdkError: 'invalid_request', message: expect.stringContaining('new session'),
    }]);
    const failure = relayed[0]!;
    expect(decideProviderGroupFailure(failure, 'run')).toEqual({ action: 'stay', why: 'session-login-mismatch' });
    expect(mixedPoolRecoveryDisposition(failure, false)).toBeNull();
    expect(h.service.mayHandleTurnError('s1', failure)).toBe(false);
    await h.service.onTurnError('s1', failure, 1);
    expect(h.deps.switchAgentLocation).not.toHaveBeenCalled();
    expect(h.deps.continueSession).not.toHaveBeenCalled();
    expect(h.deps.writeBinding).not.toHaveBeenCalled();
    expect(h.router.coolingUntil('anthropic', LOCAL.key, MODEL)).toBeNull();
  });

  it.each(['canonical', 'thread'])('relocates a failed %s input once without scheduling quota recovery', async role => {
    const h = companionHarness(role);
    await h.service.onTurnError('s1', { message: "You've hit your usage limit", sdkError: 'rate_limit' }, 1);
    expect(h.row.agentDeviceId).toBe('mini');
    expect(h.deps.continueSession).toHaveBeenCalledTimes(1);
    expect(h.deps.fallback).not.toHaveBeenCalled();
    expect(await h.eligibility.usageLimit('s1')).toBe(false);
  });

  it.each([{ sdkError: 'rate_limit' }, { message: '[REMOTE_AGENT_UNAVAILABLE] offline' }])(
    'relocates shared ordinary tasks but keeps delayed quota waits disabled: %j', async signals => {
      const h = companionHarness();
      h.state.source = 'desktop';
      h.eligibilityDeps.isShared = () => true;
      await h.service.onTurnError('s1', signals, 1);
      expect(h.row.agentDeviceId).toBe('mini');
      expect(h.deps.continueSession).toHaveBeenCalledOnce();
      expect(h.deps.fallback).not.toHaveBeenCalled();
      expect(await h.eligibility.usageLimit('s1')).toBe(false);
      expect(await h.eligibility.providerGroup('s1', { kind: 'rebalance' })).toBe(false);
    },
  );

  it.each(['remote_agent_restarted', 'remote_agent_lost'])(
    'reconnects a shared one-member group after %s', async reason => {
      const h = companionHarness();
      h.state.source = 'desktop';
      h.eligibilityDeps.isShared = () => true;
      h.config.members = [MINI];
      Object.assign(h.row, { agentDeviceId: MINI.agentDeviceId, providerId: MINI.providerId });
      h.bindings.set('s1', { providerId: 'anthropic', memberKey: MINI.key, at: 1 });
      await h.service.onTurnError('s1', { reason }, 1);
      expect(h.deps.continueSession).toHaveBeenCalledExactlyOnceWith('s1', 99,
        expect.objectContaining({ agentReconnect: expect.any(Object) }));
      expect(h.deps.switchAgentLocation).not.toHaveBeenCalled();
      expect(h.deps.fallback).not.toHaveBeenCalled();
    },
  );

  it.each(['unbound', 'removed-member', 'disabled-group'])(
    'does not restart a shared remote task with %s', async condition => {
      const h = companionHarness();
      h.state.source = 'desktop';
      h.eligibilityDeps.isShared = () => true;
      Object.assign(h.row, { agentDeviceId: MINI.agentDeviceId, providerId: MINI.providerId });
      if (condition === 'unbound') h.bindings.delete('s1');
      else h.bindings.set('s1', { providerId: 'anthropic', memberKey: MINI.key, at: 1 });
      if (condition === 'removed-member') h.config.members = [LOCAL];
      if (condition === 'disabled-group') h.config.autoSwitch = false;
      await h.service.onTurnError('s1', { reason: 'remote_agent_restarted' }, 1);
      expect(h.deps.continueSession).not.toHaveBeenCalled();
      expect(h.deps.switchAgentLocation).not.toHaveBeenCalled();
      expect(h.deps.fallback).toHaveBeenCalledOnce();
    },
  );

  it('does not use ungrouped reconnect when a shared task cannot read its selected group', async () => {
    const h = companionHarness();
    h.state.source = 'desktop';
    h.eligibilityDeps.isShared = () => true;
    Object.assign(h.row, { agentDeviceId: MINI.agentDeviceId, providerId: MINI.providerId });
    h.bindings.set('s1', { providerId: 'anthropic', groupDeviceId: 'unreachable-owner', memberKey: MINI.key, at: 1 });
    await h.service.onTurnError('s1', { reason: 'remote_agent_lost' }, 1);
    expect(h.deps.continueSession).not.toHaveBeenCalled();
    expect(h.deps.fallback).toHaveBeenCalledOnce();
  });

  it('moves a retry away from the exhausted member before sending, without balancing healthy inputs', async () => {
    const h = companionHarness();
    await h.service.beforeSend('s1', { clientId: 'retry' });
    expect(h.deps.switchAgentLocation).not.toHaveBeenCalled();
    h.router.markCooling('anthropic', LOCAL.key, 2_000_000);
    await h.service.beforeSend('s1', { clientId: 'retry' });
    expect(h.row.agentDeviceId).toBe('mini');
    expect(h.deps.continueSession).not.toHaveBeenCalled();
    expect(await h.service.rebalanceSuggestion('s1')).toBeNull();
  });

  it.each(['group', 'channel', 'routine', 'delegation', 'history'])('leaves %s recovery with its existing owner', async role => {
    const h = companionHarness(role);
    const beforeFallback = vi.fn();
    await h.service.onTurnError('s1', { sdkError: 'rate_limit' }, 1, { beforeFallback });
    expect(h.deps.switchAgentLocation).not.toHaveBeenCalled();
    expect(beforeFallback).toHaveBeenCalledOnce();
    expect(h.deps.fallback).toHaveBeenCalledOnce();
  });

  it.each(['paused', 'hidden', 'shadowed', 'archived', 'missing-link', 'unknown-input', 'shared', 'goal', 'owner-changed'])(
    'hands back a companion error when %s instead of swallowing it', async reason => {
      const h = companionHarness();
      if (reason === 'paused') h.companion.profileStatus = 'paused';
      if (reason === 'hidden') h.companion.hiddenAt = 1;
      if (reason === 'shadowed') h.companion.shadowed = true;
      if (reason === 'archived') h.state.status = 'archived';
      if (reason === 'unknown-input') h.eligibilityDeps.ownsCompanionInput = () => false;
      if (reason === 'shared') h.eligibilityDeps.isShared = () => true;
      if (reason === 'goal') h.eligibilityDeps.goalOwnsRecovery = async () => true;
      if (reason === 'missing-link') h.eligibilityDeps.readCompanion = async () => null;
      if (reason === 'owner-changed') h.eligibilityDeps.goalOwnsRecovery = async () => {
        h.eligibilityDeps.ownerEpoch = () => 'new-owner';
        return false;
      };
      const beforeFallback = vi.fn();
      await h.service.onTurnError('s1', { sdkError: 'rate_limit' }, 1, { beforeFallback });
      expect(h.row.agentDeviceId).toBeNull();
      expect(h.deps.continueSession).not.toHaveBeenCalled();
      expect(beforeFallback).toHaveBeenCalledOnce();
    },
  );

  it('returns the final error when the remaining companion member also fails', async () => {
    const h = companionHarness();
    h.deps.switchAgentLocation.mockRejectedValue(new Error('[REMOTE_AGENT_UNAVAILABLE] failed to start'));
    const beforeFallback = vi.fn();
    await h.service.onTurnError('s1', { sdkError: 'rate_limit' }, 1, { beforeFallback });
    expect(h.deps.switchAgentLocation).toHaveBeenCalledOnce();
    expect(h.deps.continueSession).not.toHaveBeenCalled();
    expect(beforeFallback).toHaveBeenCalledOnce();
    expect(h.deps.fallback).toHaveBeenCalledOnce();
    expect(await h.eligibility.usageLimit('s1')).toBe(false);
  });

  it.each(['reconnect', 'restart', 'rebalance'] as const)('does not extend %s to companions', async kind => {
    const h = companionHarness();
    expect(await h.eligibility.providerGroup('s1', { kind })).toBe(false);
    h.state.source = 'desktop';
    h.state.orcaRole = 'worker';
    expect(await h.eligibility.providerGroup('s1', { kind })).toBe(true);
    expect(await h.eligibility.usageLimit('s1')).toBe(false);
    h.state.orcaRole = null;
    expect(await h.eligibility.usageLimit('s1')).toBe(true);
  });
});

describe('own tasks after this computer becomes available again', () => {
  it.each([false, true].flatMap((paused) =>
    (['start', 'turn', 'before-send', 'healthy'] as const).map((phase) => ({ paused, phase })),
  ))('reselects by the group strategy, not local first, when another choice is needed ($phase, paused=$paused)', async ({ paused, phase }) => {
    const h = harness({ members: [MINI, STUDIO, { ...LOCAL, paused }], offline: [LOCAL.key] });
    h.deps.readSessionRow.mockImplementation(async () => ({ ...h.row }));
    const context = await h.service.assignBeforeStart({ sessionId: 's1', agentKind: 'claude-code', model: MODEL });
    expect(context?.member.key).toBe(MINI.key);
    h.offline.delete(LOCAL.key);

    if (phase === 'start') {
      const next = await h.service.nextAfterStartFailure(context!, new Error('[REMOTE_AGENT_UNAVAILABLE] failed to start'));
      expect(next?.member.key).toBe(STUDIO.key);
    } else if (phase === 'turn') {
      await h.service.onTurnError('s1', { sdkError: 'rate_limit' }, 1);
      expect(h.deps.continueSession).toHaveBeenCalledTimes(1);
    } else {
      if (phase === 'before-send') h.router.markCooling('anthropic', MINI.key, 2_000_000);
      await h.service.beforeSend('s1');
    }

    if (phase === 'healthy') {
      expect(h.row.agentDeviceId).toBe('mini');
      expect(h.bindings.get('s1')?.memberKey).toBe(MINI.key);
      expect(h.deps.persistRoute).toHaveBeenCalledTimes(1);
      expect(h.deps.switchAgentLocation).not.toHaveBeenCalled();
    } else {
      expect(h.row).toMatchObject({ agentDeviceId: STUDIO.agentDeviceId, providerId: STUDIO.providerId });
      expect(h.bindings.get('s1')?.memberKey).toBe(STUDIO.key);
      if (phase !== 'start') expect(h.deps.switchAgentLocation).toHaveBeenCalledTimes(1);
    }
    expect(h.config.members[2].paused).toBe(paused);
  });
});

describe('assignBeforeStart', () => {
  it('keeps an own task local when this computer is paused for incoming tasks', async () => {
    const h = harness({ members: [{ ...LOCAL, paused: true }, MINI] });
    const context = await h.service.assignBeforeStart({ sessionId: 's1', agentKind: 'claude-code', model: MODEL });
    expect(context?.member.key).toBe('local');
    expect(context?.route).toEqual({ agentDeviceId: null, providerId: 'anthropic' });
    expect(h.deps.persistRoute).not.toHaveBeenCalled();
    expect(h.bindings.get('s1')?.memberKey).toBe('local');
    expect(h.config.members[0].paused).toBe(true);

    const incoming = await h.router.pick({ providerId: 'anthropic', agentKind: 'claude-code', model: MODEL });
    expect(incoming.kind === 'member' && incoming.member.key).toBe(MINI.key);
  });

  it('follows the group order for own tasks instead of preferring this computer', async () => {
    const h = harness({ members: [MINI, LOCAL] });
    const context = await h.service.assignBeforeStart({ sessionId: 's1', agentKind: 'claude-code', model: MODEL });
    expect(context?.member.key).toBe(MINI.key);
    expect(h.deps.persistRoute).toHaveBeenCalledWith('s1', { agentDeviceId: 'mini', providerId: MINI.providerId });
  });

  it('falls back through the group when a paused local member cannot start its own task', async () => {
    const h = harness({ members: [{ ...LOCAL, paused: true }, MINI] });
    const context = await h.service.assignBeforeStart({ sessionId: 's1', agentKind: 'claude-code', model: MODEL });
    expect(context?.member.key).toBe('local');
    const next = await h.service.nextAfterStartFailure(context!, new Error('[REMOTE_AGENT_UNAVAILABLE] failed to start'));
    expect(next?.member.key).toBe(MINI.key);
    expect(h.row.agentDeviceId).toBe('mini');
  });

  it('assigns a fresh task to the first available computer and writes the route back', async () => {
    const h = harness({ offline: ['local'] });
    const context = await h.service.assignBeforeStart({ sessionId: 's1', agentKind: 'claude-code', model: MODEL });
    expect(context?.member.key).toBe(MINI.key);
    expect(context?.route).toEqual({ agentDeviceId: 'mini', providerId: 'anthropic-1a2b3c4d' });
    expect(h.deps.persistRoute).toHaveBeenCalledWith('s1', { agentDeviceId: 'mini', providerId: 'anthropic-1a2b3c4d' });
    expect(h.bindings.get('s1')?.memberKey).toBe(MINI.key);
  });

  it('keeps the task local without touching its route when this computer is chosen', async () => {
    const h = harness({ row: { providerId: null } });
    const context = await h.service.assignBeforeStart({ sessionId: 's1', agentKind: 'claude-code', model: MODEL });
    expect(context?.member.key).toBe('local');
    expect(context?.route).toEqual({ agentDeviceId: null, providerId: null });
    expect(h.deps.persistRoute).not.toHaveBeenCalled();
    expect(h.bindings.get('s1')).toMatchObject({ providerId: 'anthropic', memberKey: 'local' });
    const reopened = await h.service.assignBeforeStart({ sessionId: 's1', agentKind: 'claude-code', model: MODEL });
    expect(reopened?.member.key).toBe('local');
    expect(h.deps.markReleased).not.toHaveBeenCalled();
  });

  it('leaves tasks that already run elsewhere alone and never moves a started task', async () => {
    for (const row of [{ agentDeviceId: 'other' }, { remoteHostId: 'ssh-1' }]) {
      const h = harness({ row });
      expect(await h.service.assignBeforeStart({ sessionId: 's1', agentKind: 'claude-code', model: MODEL })).toBeNull();
      expect(h.deps.writeBinding).not.toHaveBeenCalled();
    }
    const started = harness({ row: { sdkSessionId: 'native-1' } });
    expect(await started.service.assignBeforeStart({ sessionId: 's1', agentKind: 'claude-code', model: MODEL })).toBeNull();
    expect(started.deps.persistRoute).not.toHaveBeenCalled();
  });

  it('binds a task that already ran to this computer instead of moving it', async () => {
    const h = harness();
    h.deps.hasAssistantHistory.mockResolvedValue(true);
    expect(await h.service.assignBeforeStart({ sessionId: 's1', agentKind: 'claude-code', model: MODEL })).toBeNull();
    expect(h.deps.persistRoute).not.toHaveBeenCalled();
    expect(h.bindings.get('s1')?.memberKey).toBe('local');
  });

  it('returns a start context for an old task whose native session must be resumed, so a failed reopen moves it', async () => {
    const h = harness({ row: { sdkSessionId: 'native-1' } });
    h.deps.hasAssistantHistory.mockResolvedValue(true);
    h.deps.hasLiveSession.mockReturnValue(false);
    const context = await h.service.assignBeforeStart({ sessionId: 's1', agentKind: 'claude-code', model: MODEL });
    expect(context).toMatchObject({ member: { key: LOCAL.key } });
    expect(h.bindings.get('s1')?.memberKey).toBe(LOCAL.key);

    const next = await h.service.nextAfterStartFailure(
      context!,
      new Error('[REMOTE_AGENT_UNAVAILABLE] remote computer is gone'),
    );
    expect(next?.member.key).toBe(MINI.key);
  });

  it('keeps a native-session task where it is while its session is still open', async () => {
    const h = harness({ row: { sdkSessionId: 'native-1' } });
    h.deps.hasAssistantHistory.mockResolvedValue(true);
    h.deps.hasLiveSession.mockReturnValue(true);
    expect(await h.service.assignBeforeStart({ sessionId: 's1', agentKind: 'claude-code', model: MODEL })).toBeNull();
  });

  it('keeps an old task on its current computer but returns a start context after its live session is gone', async () => {
    const h = harness();
    h.deps.hasAssistantHistory.mockResolvedValue(true);
    h.deps.hasLiveSession.mockReturnValue(false);

    const context = await h.service.assignBeforeStart({
      sessionId: 's1',
      agentKind: 'claude-code',
      model: MODEL,
    });

    expect(context).toMatchObject({
      member: { key: LOCAL.key },
      route: { agentDeviceId: null, providerId: LOCAL.providerId },
    });
    expect(h.bindings.get('s1')?.memberKey).toBe(LOCAL.key);

    const next = await h.service.nextAfterStartFailure(
      context!,
      new Error('[REMOTE_AGENT_UNAVAILABLE] remote computer is gone'),
    );
    expect(next?.member.key).toBe(MINI.key);
    expect(h.deps.persistRoute).toHaveBeenCalledWith('s1', {
      agentDeviceId: MINI.agentDeviceId,
      providerId: MINI.providerId,
    });
  });

  it('does not return a start context for a released old task even after its live session is gone', async () => {
    const h = harness({ row: { sdkSessionId: 'native-1' } });
    h.deps.hasAssistantHistory.mockResolvedValue(true);
    h.deps.hasLiveSession.mockReturnValue(false);
    h.released.set('s1', { providerId: 'anthropic', groupDeviceId: null });

    expect(await h.service.assignBeforeStart({ sessionId: 's1', agentKind: 'claude-code', model: MODEL })).toBeNull();
    expect(h.bindings.has('s1')).toBe(false);
  });

  it('does not take back a task released when this computer left the group or the group was deleted', async () => {
    const h = harness();
    h.deps.hasAssistantHistory.mockResolvedValue(true);
    h.released.set('s1', { providerId: 'anthropic', groupDeviceId: null });
    expect(await h.service.assignBeforeStart({ sessionId: 's1', agentKind: 'claude-code', model: MODEL })).toBeNull();
    expect(h.bindings.has('s1')).toBe(false);
  });

  it('does nothing for providers without a group', async () => {
    const h = harness({ row: { providerId: 'openai' } });
    expect(await h.service.assignBeforeStart({ sessionId: 's1', agentKind: 'claude-code', model: MODEL })).toBeNull();
  });

  it('reports a clear error when no computer in the group can take the task', async () => {
    const h = harness({ offline: ['local', MINI.key, STUDIO.key] });
    await expect(h.service.assignBeforeStart({ sessionId: 's1', agentKind: 'claude-code', model: MODEL }))
      .rejects.toThrow(PROVIDER_GROUP_UNAVAILABLE_ERROR);
  });

  it('skips computers whose model cannot be used for a new task', async () => {
    for (const unusable of [{ disabled: true }, { status: 'retired' }, { availability: 'requires_payment' }]) {
      const h = harness({ unusableModel: { local: unusable } });
      const context = await h.service.assignBeforeStart({ sessionId: 's1', agentKind: 'claude-code', model: MODEL });
      expect(context?.member.key).toBe(MINI.key);
    }
  });

  it('keeps a start context for a bound task that never ran, so a failed start can move on', async () => {
    const h = harness({ row: { agentDeviceId: 'mini', providerId: MINI.providerId } });
    h.bindings.set('s1', { providerId: 'anthropic', memberKey: MINI.key, at: 1 });
    const context = await h.service.assignBeforeStart({ sessionId: 's1', agentKind: 'claude-code', model: MODEL });
    expect(context).toMatchObject({ member: { key: MINI.key }, route: { agentDeviceId: 'mini', providerId: MINI.providerId } });
    expect(h.deps.persistRoute).not.toHaveBeenCalled();
    const next = await h.service.nextAfterStartFailure(context!, new Error('[REMOTE_AGENT_DEVICE_UNREACHABLE] x'));
    expect(next?.member.key).not.toBe(MINI.key);

    const ran = harness({ row: { agentDeviceId: 'mini', providerId: MINI.providerId, sdkSessionId: 'native-1' } });
    ran.bindings.set('s1', { providerId: 'anthropic', memberKey: MINI.key, at: 1 });
    expect(await ran.service.assignBeforeStart({ sessionId: 's1', agentKind: 'claude-code', model: MODEL })).toBeNull();
  });

  it('drops the binding when the user moved the task out of the group', async () => {
    const h = harness({ row: { agentDeviceId: 'somewhere', providerId: 'p', sdkSessionId: 'x' } });
    h.bindings.set('s1', { providerId: 'anthropic', memberKey: MINI.key, at: 1 });
    expect(await h.service.assignBeforeStart({ sessionId: 's1', agentKind: 'claude-code', model: MODEL })).toBeNull();
    expect(h.bindings.has('s1')).toBe(false);
    expect(h.released.size).toBe(0);
  });

  it('remembers a task whose computer was removed from the group, so it is not taken back', async () => {
    const h = harness({ members: [LOCAL, STUDIO], row: { agentDeviceId: 'mini', providerId: MINI.providerId, sdkSessionId: 'x' } });
    h.bindings.set('s1', { providerId: 'anthropic', memberKey: MINI.key, at: 1 });
    expect(await h.service.assignBeforeStart({ sessionId: 's1', agentKind: 'claude-code', model: MODEL })).toBeNull();
    expect(h.bindings.has('s1')).toBe(false);
    expect(h.released.get('s1')).toEqual({ providerId: 'anthropic', groupDeviceId: null });
  });

  it('assigns a brand-new collaboration Worker from its start options before its task record exists', async () => {
    const h = harness({ offline: ['local'] });
    h.deps.readSessionRow.mockResolvedValue(null as unknown as ProviderGroupSessionRow);
    const context = await h.service.assignBeforeStart({
      sessionId: 'w1',
      agentKind: 'claude-code',
      model: MODEL,
      startRow: { ...h.row },
    });
    expect(context?.member.key).toBe(MINI.key);
    expect(context?.route).toEqual({ agentDeviceId: 'mini', providerId: 'anthropic-1a2b3c4d' });
    expect(h.bindings.get('w1')).toMatchObject({ providerId: 'anthropic', memberKey: MINI.key });
  });

  it('prefers the task record over start options once the record exists', async () => {
    const h = harness({ row: { sdkSessionId: 'native-1' } });
    expect(await h.service.assignBeforeStart({
      sessionId: 's1',
      agentKind: 'claude-code',
      model: MODEL,
      startRow: { ...h.row, sdkSessionId: null },
    })).toBeNull();
    expect(h.deps.persistRoute).not.toHaveBeenCalled();
  });

  it('does not assign without a record or start options', async () => {
    const h = harness();
    h.deps.readSessionRow.mockResolvedValue(null as unknown as ProviderGroupSessionRow);
    expect(await h.service.assignBeforeStart({ sessionId: 's1', agentKind: 'claude-code', model: MODEL })).toBeNull();
    expect(h.deps.writeBinding).not.toHaveBeenCalled();
  });
});

describe('nextAfterStartFailure', () => {
  it.each(['start', 'before-send-target', 'running-target'] as const)(
    'expires subscription cooling at the reported reset after %s failure', async phase => {
      const h = harness({ members: phase === 'start' ? [LOCAL] : [LOCAL, MINI, STUDIO] });
      const now = Date.parse('2026-11-12T13:00:00Z');
      h.advance(now - h.deps.now());
      h.deps.readResetAt.mockImplementation(signals => readTurnUsageResetAt(signals, now, { localTimeZoneTrusted: false }));
      const resetAt = now + 5 * 60_000;
      const error = new Error('[SUBSCRIPTION_ACCOUNT_LIMITED] The task subscription account is waiting for its usage window to reset'
        + `\nresetAtMs=${resetAt}`);
      const failedMember = phase === 'start' ? LOCAL : MINI;
      if (phase === 'start') {
        const context = await h.service.assignBeforeStart({ sessionId: 's1', agentKind: 'claude-code', model: MODEL });
        expect(await h.service.nextAfterStartFailure(context!, error)).toBeNull();
      } else {
        h.bindings.set('s1', { providerId: 'anthropic', memberKey: LOCAL.key, at: now });
        h.deps.switchAgentLocation.mockRejectedValueOnce(error);
        if (phase === 'before-send-target') {
          h.router.markCooling('anthropic', LOCAL.key, now + PROVIDER_GROUP_DEFAULT_COOLDOWN_MS, MODEL);
          await h.service.beforeSend('s1');
        } else {
          await h.service.onTurnError('s1', { sdkError: 'rate_limit' }, 1);
        }
        expect(h.bindings.get('s1')?.memberKey).toBe(STUDIO.key);
      }
      expect(h.router.coolingUntil('anthropic', failedMember.key, MODEL)).toBe(resetAt);
      expect(h.router.coolingUntil('anthropic', failedMember.key, 'claude-sonnet-5')).toBeNull();
      h.advance(resetAt - now);
      const retry = await h.router.pick({
        providerId: 'anthropic',
        agentKind: 'claude-code', model: MODEL, exclude: new Set(),
      });
      expect(retry.kind === 'member' && retry.member.key).toBe(failedMember.key);
    },
  );

  it('moves to the next computer when the assigned one could not start the agent', async () => {
    const h = harness({ offline: ['local'] });
    const context = await h.service.assignBeforeStart({ sessionId: 's1', agentKind: 'claude-code', model: MODEL });
    const next = await h.service.nextAfterStartFailure(context!, new Error('[REMOTE_AGENT_UNAVAILABLE] remote agent request failed'));
    expect(next?.member.key).toBe(STUDIO.key);
    expect(h.row).toMatchObject({ agentDeviceId: 'share:s1', providerId: 'anthropic' });
    expect(await h.service.nextAfterStartFailure(next!, new Error('[REMOTE_AGENT_UNAVAILABLE] x'))).toBeNull();
  });

  it('does not retry failures that are not about the computer', async () => {
    const h = harness({ offline: ['local'] });
    const context = await h.service.assignBeforeStart({ sessionId: 's1', agentKind: 'claude-code', model: MODEL });
    expect(await h.service.nextAfterStartFailure(context!, new Error('working directory is missing'))).toBeNull();
  });

  it('retries on the same computer with a sibling account before cooling the member on start quota failure', async () => {
    const readAccountSwitch = vi.fn(async () => 'local#anthropic:default');
    const h = harness({ members: [LOCAL] });
    const now = Date.parse('2026-11-12T13:00:00Z');
    h.advance(now - h.deps.now());
    h.deps.readResetAt.mockImplementation(signals => readTurnUsageResetAt(signals, now, { localTimeZoneTrusted: false }));
    const service = createProviderGroupService({ ...h.deps, readAccountSwitch });
    const context = await service.assignBeforeStart({ sessionId: 's1', agentKind: 'claude-code', model: MODEL });
    const error = new Error(
      `[SUBSCRIPTION_ACCOUNT_LIMITED] The task subscription account is waiting for its usage window to reset\nresetAtMs=${now + 3_600_000}`,
    );
    const next = await service.nextAfterStartFailure(context!, error);
    expect(next?.member.key).toBe(LOCAL.key);
    expect(h.router.coolingUntil('anthropic', LOCAL.key, MODEL)).toBeNull();
    expect(readAccountSwitch).toHaveBeenCalledOnce();
    const again = await service.nextAfterStartFailure(next!, error);
    expect(again).toBeNull();
    expect(h.router.coolingUntil('anthropic', LOCAL.key, MODEL)).toBe(now + 3_600_000);
  });
});

describe('onTurnError (automatic switch)', () => {
  it.each(SWITCH_FAILURES)('hands off, cools the member and continues after $cause', async ({ cause, signals }) => {
    const h = harness();
    h.bindings.set('s1', { providerId: 'anthropic', memberKey: 'local', at: 1 });
    h.service.onTurnError('s1', signals, 7);
    await flush();
    expect(h.deps.leaseRecovery).toHaveBeenCalledWith('s1', 7);
    expect(h.deps.switchAgentLocation).toHaveBeenCalledWith('s1', {
      agentKind: 'claude-code',
      model: MODEL,
      providerId: 'anthropic-1a2b3c4d',
      agentDeviceId: 'mini',
    }, { isCurrent: expect.any(Function) });
    expect(h.bindings.get('s1')?.memberKey).toBe(MINI.key);
    expect(h.deps.rearmContinue).toHaveBeenCalledWith('s1', LEASE, expect.any(Number));
    expect(h.deps.continueSession).toHaveBeenCalledWith('s1', 99, expect.objectContaining({
      agentSwitch: { from: 'local-name', to: `${MINI.key}-name`, cause },
    }));
    expect(h.deps.fallback).not.toHaveBeenCalled();
    expect(h.router.coolingUntil('anthropic', 'local', MODEL)).toBe(
      1_000_000 + (cause === 'overload' ? PROVIDER_GROUP_FAILURE_COOLDOWN_MS : PROVIDER_GROUP_DEFAULT_COOLDOWN_MS),
    );
    expect(h.router.coolingUntil('anthropic', 'local', 'claude-sonnet-5')).toBeNull();
  });

  it('shows source-unavailable on the switch card for the ACP source-unavailable notice while keeping auth cooling', async () => {
    const h = harness();
    h.bindings.set('s1', { providerId: 'anthropic', memberKey: 'local', at: 1 });
    h.service.onTurnError('s1', {
      reason: 'provider_auth_or_access',
      message: 'The current model source is unavailable.',
    }, 7);
    await flush();
    expect(h.deps.continueSession).toHaveBeenCalledWith('s1', 99, expect.objectContaining({
      agentSwitch: { from: 'local-name', to: `${MINI.key}-name`, cause: 'source-unavailable' },
    }));
    expect(h.router.coolingUntil('anthropic', 'local', MODEL)).toBe(
      1_000_000 + PROVIDER_GROUP_FAILURE_COOLDOWN_MS,
    );
  });

  it('switches back to this computer with its provider when a remote member fails', async () => {
    const h = harness({ members: [MINI, LOCAL] , row: { agentDeviceId: 'mini', providerId: 'anthropic-1a2b3c4d' } });
    h.bindings.set('s1', { providerId: 'anthropic', memberKey: MINI.key, at: 1 });
    h.service.onTurnError('s1', { message: '[REMOTE_AGENT_UNAVAILABLE] gone' }, 3);
    await flush();
    expect(h.deps.switchAgentLocation).toHaveBeenCalledWith('s1', expect.objectContaining({ agentDeviceId: null, providerId: 'anthropic' }), expect.anything());
  });

  it('tries each computer once per turn and then hands back to the existing handling', async () => {
    const h = harness({ members: [LOCAL, MINI] });
    h.bindings.set('s1', { providerId: 'anthropic', memberKey: 'local', at: 1 });
    h.service.onTurnError('s1', { sdkError: 'rate_limit' }, 1);
    await flush();
    h.service.onTurnError('s1', { sdkError: 'rate_limit' }, 2);
    await flush();
    expect(h.deps.switchAgentLocation).toHaveBeenCalledTimes(1);
    expect(h.deps.fallback).toHaveBeenCalledWith('s1', { sdkError: 'rate_limit' }, 2);
  });

  it('keeps model-incompatible candidates excluded across recovery resets while retryable failures remain eligible', async () => {
    const third = member('device', 'studio', 'anthropic-5e6f7a8b');
    const fourth = member('device', 'tablet', 'anthropic-9a0b1c2d');
    const fifth = member('device', 'laptop', 'anthropic-3c4d5e6f');
    const members = [LOCAL, MINI, third, fourth, fifth];
    const h = harness({ members });
    h.bindings.set('s1', { providerId: 'anthropic', memberKey: LOCAL.key, at: 1 });
    const attempts: string[] = [];
    h.deps.switchAgentLocation.mockImplementation(async (_sessionId, route) => {
      const target = members.find(candidate => candidate.agentDeviceId === route.agentDeviceId
        && candidate.providerId === route.providerId);
      if (!target) throw new Error('synthetic route did not match a group member');
      attempts.push(target.key);
      if (target.key === MINI.key) throw new Error('[REMOTE_AGENT_MODEL_UNAVAILABLE] model not offered');
      h.row.agentDeviceId = route.agentDeviceId;
      h.row.providerId = route.providerId;
    });

    await h.service.onTurnError('s1', {
      message: '[MODEL_SELECTION_UNAVAILABLE] The selected model is unavailable for this connection.',
      codexErrorInfo: 'modelNotFound',
    }, 1);
    await h.service.onTurnError('s1', {
      errorStatus: 403,
      sdkError: 'invalid_request',
      message: 'unexpected status 403 Forbidden: This model is not available for this remote task.',
    }, 2);
    await h.service.onTurnError('s1', { errorStatus: 403, message: 'Forbidden' }, 3);
    await h.service.onTurnError('s1', { errorStatus: 502, message: 'API Error: 502 Bad Gateway' }, 4);
    await h.service.onTurnError('s1', {
      errorStatus: 502, message: 'API Error: 502 Bad Gateway',
    }, 5);
    await h.service.onTurnError('s1', { errorStatus: 502, message: 'API Error: 502 Bad Gateway' }, 6);
    await h.service.onTurnError('s1', { errorStatus: 502, message: 'API Error: 502 Bad Gateway' }, 7);

    expect(attempts).toEqual([MINI.key, third.key, fourth.key, fifth.key, fourth.key, fifth.key]);
    expect(attempts.filter(key => key === LOCAL.key)).toHaveLength(0);
    expect(attempts.filter(key => key === MINI.key)).toHaveLength(1);
    expect(attempts.filter(key => key === third.key)).toHaveLength(1);
    expect(h.deps.continueSession).toHaveBeenCalledTimes(5);
    for (let callNumber = 1; callNumber <= 5; callNumber++) {
      expect(h.deps.continueSession).toHaveBeenNthCalledWith(callNumber, 's1', expect.any(Number),
        expect.objectContaining({ attempt: 1, maxAttempts: 1 }));
    }
    expect(h.deps.fallback).toHaveBeenCalledTimes(2);
    for (const candidate of members) {
      expect(h.router.coolingUntil('anthropic', candidate.key, MODEL)).toBeNull();
    }

    h.service.noteUserAction('s1');
    expect(h.router.triedThisTurn('s1').size).toBe(0);
    await h.service.onTurnError('s1', { errorStatus: 502, message: 'API Error: 502 Bad Gateway' }, 8);
    expect(attempts.slice(0, 6)).toEqual([MINI.key, third.key, fourth.key, fifth.key, fourth.key, fifth.key]);
    expect([LOCAL.key, MINI.key, third.key, fourth.key]).toContain(attempts[6]);
    expect(h.deps.continueSession).toHaveBeenCalledTimes(6);
    for (let callNumber = 1; callNumber <= 6; callNumber++) {
      expect(h.deps.continueSession).toHaveBeenNthCalledWith(callNumber, 's1', expect.any(Number),
        expect.objectContaining({ attempt: 1, maxAttempts: 1 }));
    }
  });

  it('attributes a nested start model rejection to the rejecting member, not the first switch target', async () => {
    const h = harness({ members: [LOCAL, MINI, STUDIO], offline: [LOCAL.key] });
    h.bindings.set('s1', { providerId: 'anthropic', memberKey: LOCAL.key, at: 1 });
    const attempts: string[] = [];
    const contextFor = (target: ProviderGroupMember) => ({
      sessionId: 's1',
      groupProviderId: 'anthropic',
      groupDeviceId: null,
      agentKind: 'claude-code' as const,
      model: MODEL,
      member: target,
      route: { agentDeviceId: target.agentDeviceId, providerId: target.providerId },
      overrideRoute: false,
      localProviderId: 'anthropic',
      config: h.config,
    });
    const nestedFailure = Object.assign(
      new Error('403 Forbidden: This model is not available for this remote task.'),
      { errorStatus: 403, sdkError: 'invalid_request' },
    );
    h.deps.switchAgentLocation.mockImplementationOnce(async (_sessionId, route) => {
      const target = [MINI, STUDIO].find(candidate => candidate.agentDeviceId === route.agentDeviceId
        && candidate.providerId === route.providerId);
      if (target?.key !== MINI.key) throw new Error('synthetic route did not match the first switch target');
      attempts.push(target.key);
      const next = await h.service.nextAfterStartFailure(
        contextFor(MINI),
        new Error('API Error: 502 Bad Gateway'),
      );
      if (next?.member.key !== STUDIO.key) throw new Error('synthetic bootstrap did not retry on the second target');
      await expect(h.service.nextAfterStartFailure(next, nestedFailure)).resolves.toBeNull();
      throw nestedFailure;
    });

    await h.service.onTurnError('s1', { errorStatus: 502, message: 'API Error: 502 Bad Gateway' }, 1);
    expect(h.deps.fallback).toHaveBeenCalledOnce();

    h.deps.switchAgentLocation.mockImplementation(async (_sessionId, route) => {
      if (route.agentDeviceId !== MINI.agentDeviceId || route.providerId !== MINI.providerId) {
        throw new Error('synthetic recovery did not return to the transiently failed member');
      }
      attempts.push(MINI.key);
      h.row.agentDeviceId = MINI.agentDeviceId;
      h.row.providerId = MINI.providerId;
    });
    await h.service.onTurnError('s1', { errorStatus: 502, message: 'API Error: 502 Bad Gateway' }, 2);
    expect(attempts).toEqual([MINI.key, MINI.key]);
    expect(h.deps.continueSession).toHaveBeenCalledOnce();
  });

  it('bounds exit when every member rejects the model and retries after the turn window', async () => {
    const third = member('device', 'studio', 'anthropic-5e6f7a8b');
    const members = [LOCAL, MINI, third];
    const h = harness({ members });
    h.bindings.set('s1', { providerId: 'anthropic', memberKey: LOCAL.key, at: 1 });
    const attempts: string[] = [];
    let thirdAccepts = false;
    h.deps.switchAgentLocation.mockImplementation(async (_sessionId, route) => {
      const target = members.find(candidate => candidate.agentDeviceId === route.agentDeviceId
        && candidate.providerId === route.providerId);
      if (!target) throw new Error('synthetic route did not match a group member');
      attempts.push(target.key);
      if (target.key === MINI.key) throw new Error('[REMOTE_AGENT_MODEL_UNAVAILABLE] that computer does not offer this model');
      if (target.key === third.key && !thirdAccepts) {
        throw Object.assign(new Error('403 Forbidden: This model is not available for this remote task.'), {
          errorStatus: 403,
          sdkError: 'invalid_request',
        });
      }
      h.row.agentDeviceId = route.agentDeviceId;
      h.row.providerId = route.providerId;
    });

    await h.service.onTurnError('s1', {
      message: '[MODEL_SELECTION_UNAVAILABLE] The selected model is unavailable for this connection.',
      codexErrorInfo: 'modelNotFound',
    }, 1);
    expect(attempts).toEqual([MINI.key, third.key]);
    expect(h.deps.fallback).toHaveBeenCalledOnce();
    expect(h.deps.continueSession).not.toHaveBeenCalled();

    await h.service.onTurnError('s1', {
      message: '[MODEL_SELECTION_UNAVAILABLE] The selected model is unavailable for this connection.',
      codexErrorInfo: 'modelNotFound',
    }, 2);
    await h.service.onTurnError('s1', { errorStatus: 502, message: 'API Error: 502 Bad Gateway' }, 3);
    expect(attempts).toEqual([MINI.key, third.key]);
    expect(h.deps.fallback).toHaveBeenCalledTimes(3);
    expect(h.deps.continueSession).not.toHaveBeenCalled();
    for (const candidate of members) {
      expect(h.router.coolingUntil('anthropic', candidate.key, MODEL)).toBeNull();
    }

    h.advance(PROVIDER_GROUP_TURN_WINDOW_MS + 1);
    thirdAccepts = true;
    await h.service.onTurnError('s1', { errorStatus: 502, message: 'API Error: 502 Bad Gateway' }, 4);
    expect(attempts).toEqual([MINI.key, third.key, MINI.key, third.key]);
    expect(h.deps.continueSession).toHaveBeenCalledOnce();
    expect(h.deps.continueSession).toHaveBeenCalledWith('s1', expect.any(Number),
      expect.objectContaining({ attempt: 1, maxAttempts: 1 }));
  });

  it('does not exclude a computer whose provider was temporarily disconnected during handoff', async () => {
    const members = [LOCAL, MINI];
    const h = harness({ members });
    h.bindings.set('s1', { providerId: 'anthropic', memberKey: LOCAL.key, at: 1 });
    const attempts: string[] = [];
    let miniAccepts = false;
    h.deps.switchAgentLocation.mockImplementation(async (_sessionId, route) => {
      const target = members.find(candidate => candidate.agentDeviceId === route.agentDeviceId
        && candidate.providerId === route.providerId);
      if (!target) throw new Error('synthetic route did not match a group member');
      attempts.push(target.key);
      if (target.key === MINI.key && !miniAccepts) {
        throw new Error('[REMOTE_AGENT_MODEL_UNAVAILABLE] The selected provider (anthropic) is disconnected on the execution computer.');
      }
      h.row.agentDeviceId = route.agentDeviceId;
      h.row.providerId = route.providerId;
    });

    await h.service.onTurnError('s1', {
      message: '[MODEL_SELECTION_UNAVAILABLE] The selected model is unavailable for this connection.',
      codexErrorInfo: 'modelNotFound',
    }, 1);
    expect(attempts).toEqual([MINI.key]);
    expect(h.deps.fallback).toHaveBeenCalledOnce();
    expect(h.deps.continueSession).not.toHaveBeenCalled();

    miniAccepts = true;
    await h.service.onTurnError('s1', { errorStatus: 502, message: 'API Error: 502 Bad Gateway' }, 2);
    expect(attempts).toEqual([MINI.key, MINI.key]);
    expect(h.deps.continueSession).toHaveBeenCalledOnce();
  });

  it('carries model exclusions through start fallback until the user acts again', async () => {
    const third = member('device', 'studio', 'anthropic-5e6f7a8b');
    const h = harness({ members: [LOCAL, MINI, third] });
    const localFailure = new Error('[MODEL_SELECTION_UNAVAILABLE] The selected model is unavailable for this connection.');
    const remoteFailure = Object.assign(new Error('403 Forbidden: This model is not available for this remote task.'), {
      errorStatus: 403,
      sdkError: 'invalid_request',
    });
    const first = await h.service.assignBeforeStart({ sessionId: 's1', agentKind: 'claude-code', model: MODEL });
    expect(first?.member.key).toBe(LOCAL.key);
    const next = await h.service.nextAfterStartFailure(first!, localFailure);
    expect(next?.member.key).toBe(MINI.key);
    const last = await h.service.nextAfterStartFailure(
      next!, new Error('[REMOTE_AGENT_MODEL_UNAVAILABLE] that computer does not offer this model'),
    );
    expect(last?.member.key).toBe(third.key);
    expect(await h.service.nextAfterStartFailure(last!, remoteFailure)).toBeNull();

    const restarted = await h.service.assignBeforeStart({ sessionId: 's1', agentKind: 'claude-code', model: MODEL });
    expect(restarted?.member.key).toBe(third.key);
    expect(await h.service.nextAfterStartFailure(restarted!, remoteFailure)).toBeNull();

    h.service.noteUserAction('s1');
    const afterUser = await h.service.nextAfterStartFailure(restarted!, remoteFailure);
    expect(afterUser?.member.key).toBe(LOCAL.key);
  });

  it('keeps members rejected before sending out of later automatic recoveries', async () => {
    const h = harness({
      members: [LOCAL, MINI, STUDIO],
      offline: [MINI.key],
      row: { agentDeviceId: 'mini', providerId: MINI.providerId, sdkSessionId: 'native' },
    });
    h.deps.directory.offlineForMs = vi.fn(async () => PROVIDER_GROUP_RECENT_DROP_MS + 1);
    h.bindings.set('s1', { providerId: 'anthropic', memberKey: MINI.key, at: 1 });
    const attempts: string[] = [];
    h.deps.switchAgentLocation.mockImplementation(async (_sessionId, route) => {
      attempts.push(route.agentDeviceId ?? 'local');
      throw Object.assign(new Error('[MODEL_SELECTION_UNAVAILABLE] The selected model is unavailable for this connection.'), {
        codexErrorInfo: 'modelNotFound',
      });
    });

    await h.service.beforeSend('s1');
    expect(attempts).toEqual(['local', 'share:s1']);
    await h.service.onTurnError('s1', { errorStatus: 502, message: 'API Error: 502 Bad Gateway' }, 1);
    await h.service.onTurnError('s1', { errorStatus: 502, message: 'API Error: 502 Bad Gateway' }, 2);
    expect(attempts).toEqual(['local', 'share:s1']);
    expect(h.deps.fallback).toHaveBeenCalledTimes(2);
    expect(h.deps.continueSession).not.toHaveBeenCalled();
  });

  it('keeps model rejections from moving away from a paused member across later recoveries', async () => {
    const third = member('device', 'studio', 'anthropic-5e6f7a8b');
    const h = harness({
      members: [LOCAL, { ...MINI, paused: true }, third],
      row: { agentDeviceId: 'mini', providerId: MINI.providerId, sdkSessionId: 'native' },
    });
    h.bindings.set('s1', { providerId: 'anthropic', memberKey: MINI.key, at: 1 });
    const attempts: string[] = [];
    h.deps.switchAgentLocation.mockImplementation(async (_sessionId, route) => {
      attempts.push(route.agentDeviceId ?? 'local');
      throw Object.assign(new Error('403 Forbidden: This model is not available for this remote task.'), {
        errorStatus: 403,
        sdkError: 'invalid_request',
      });
    });

    await expect(h.service.beforeSend('s1')).rejects.toThrow('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE]');
    expect(attempts).toEqual(['local', 'studio']);
    await h.service.onTurnError('s1', { errorStatus: 502, message: 'API Error: 502 Bad Gateway' }, 1);
    expect(attempts).toEqual(['local', 'studio']);
    expect(h.deps.fallback).toHaveBeenCalledOnce();
    expect(h.deps.continueSession).not.toHaveBeenCalled();
  });

  it('preserves model rejections discovered during send preparation through the durable user action', async () => {
    const third = member('device', 'studio', 'anthropic-5e6f7a8b');
    const h = harness({
      members: [LOCAL, { ...MINI, paused: true }, third],
      row: { agentDeviceId: 'mini', providerId: MINI.providerId, sdkSessionId: 'native' },
    });
    h.bindings.set('s1', { providerId: 'anthropic', memberKey: MINI.key, at: 1 });
    const attempts: string[] = [];
    h.deps.switchAgentLocation.mockImplementation(async (_sessionId, route) => {
      attempts.push(route.agentDeviceId ?? 'local');
      if (route.agentDeviceId === null) {
        throw Object.assign(new Error('[MODEL_SELECTION_UNAVAILABLE] the selected model is unavailable for this connection'), {
          codexErrorInfo: 'modelNotFound',
        });
      }
      h.row.agentDeviceId = route.agentDeviceId;
      h.row.providerId = route.providerId;
    });

    await h.service.beforeSend('s1');
    expect(attempts).toEqual(['local', third.agentDeviceId]);

    h.service.noteUserAction('s1', undefined, { preserveModelUnavailable: true });
    h.config.members = h.config.members.map(member => member.key === third.key ? { ...member, paused: true } : member);
    await expect(h.service.beforeSend('s1')).rejects.toThrow('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE]');

    expect(attempts).toEqual(['local', third.agentDeviceId]);
  });

  it('passes the earliest other member reset to fallback when all provider-group computers are usage-limited', async () => {
    const h = harness({ members: [LOCAL, MINI] });
    const now = Date.parse('2026-11-12T13:00:00Z');
    h.advance(now - h.deps.now());
    const miniReset = now + 37 * 60_000;
    const localReset = now + 3 * 86_400_000;
    h.deps.readResetAt.mockImplementation(signals => readTurnUsageResetAt(signals, now, { localTimeZoneTrusted: false }));
    h.bindings.set('s1', { providerId: 'anthropic', memberKey: 'local', at: now });
    h.deps.switchAgentLocation.mockRejectedValueOnce(
      new Error(`[SUBSCRIPTION_ACCOUNT_LIMITED] waiting\nresetAtMs=${miniReset}`),
    );
    h.service.onTurnError('s1', { sdkError: 'rate_limit', usageResetAt: localReset }, 7);
    await flush();
    expect(h.deps.fallback).toHaveBeenCalledWith(
      's1',
      { sdkError: 'rate_limit', usageResetAt: localReset },
      7,
      { groupResetAtMs: miniReset },
    );
  });

  it('does not switch for failures any computer would hit, or when auto switch is off', async () => {
    const h = harness();
    h.bindings.set('s1', { providerId: 'anthropic', memberKey: 'local', at: 1 });
    h.service.onTurnError('s1', { message: 'prompt is too long', sdkError: 'invalid_request' }, 1);
    await flush();
    expect(h.deps.switchAgentLocation).not.toHaveBeenCalled();
    expect(h.deps.fallback).toHaveBeenCalledTimes(1);

    const off = harness({ autoSwitch: false });
    off.bindings.set('s1', { providerId: 'anthropic', memberKey: 'local', at: 1 });
    off.service.onTurnError('s1', { sdkError: 'rate_limit' }, 1);
    await flush();
    expect(off.deps.switchAgentLocation).not.toHaveBeenCalled();
    expect(off.deps.fallback).toHaveBeenCalledTimes(1);
  });

  it('leaves tasks that are not in any group to the existing handling', async () => {
    for (const row of [{ providerId: 'openai' }, { agentDeviceId: 'other', providerId: 'anthropic' }]) {
      const h = harness({ row });
      h.service.onTurnError('s1', { sdkError: 'rate_limit' }, 1);
      await flush();
      expect(h.deps.fallback).toHaveBeenCalledTimes(1);
      expect(h.deps.rearmContinue).not.toHaveBeenCalled();
      expect(h.deps.switchAgentLocation).not.toHaveBeenCalled();
      expect(h.bindings.size).toBe(0);
    }
  });

  it('takes in a task that was already running here before the group existed, then moves it', async () => {
    const h = harness({ row: { sdkSessionId: 'native-1' } });
    h.service.onTurnError('s1', { sdkError: 'rate_limit' }, 7);
    await flush();
    expect(h.router.coolingUntil('anthropic', 'local', MODEL)).not.toBeNull();
    expect(h.deps.switchAgentLocation).toHaveBeenCalledWith(
      's1',
      expect.objectContaining({ agentDeviceId: 'mini', providerId: MINI.providerId }),
      expect.anything(),
    );
    expect(h.bindings.get('s1')?.memberKey).toBe(MINI.key);
    expect(h.deps.fallback).not.toHaveBeenCalled();
  });

  it('does not take in a released or ineligible task when it fails', async () => {
    const released = harness({ row: { sdkSessionId: 'native-1' } });
    released.released.set('s1', { providerId: 'anthropic', groupDeviceId: null });
    const ineligible = harness({ row: { sdkSessionId: 'native-1' } });
    ineligible.deps.isFailoverEligible.mockResolvedValue(false);
    for (const h of [released, ineligible]) {
      h.service.onTurnError('s1', { sdkError: 'rate_limit' }, 1);
      await flush();
      expect(h.bindings.size).toBe(0);
      expect(h.deps.switchAgentLocation).not.toHaveBeenCalled();
      expect(h.deps.fallback).toHaveBeenCalledTimes(1);
    }
  });

  it('does nothing when the user already took over the error', async () => {
    const h = harness();
    h.bindings.set('s1', { providerId: 'anthropic', memberKey: 'local', at: 1 });
    h.deps.leaseRecovery.mockReturnValue(null);
    h.service.onTurnError('s1', { sdkError: 'rate_limit' }, 1);
    await flush();
    expect(h.deps.switchAgentLocation).not.toHaveBeenCalled();
    expect(h.deps.fallback).not.toHaveBeenCalled();
  });

  it('tries the next computer when a handoff fails, and hands back when none works', async () => {
    const h = harness();
    h.bindings.set('s1', { providerId: 'anthropic', memberKey: 'local', at: 1 });
    h.deps.switchAgentLocation.mockRejectedValueOnce(new Error('[REMOTE_AGENT_DEVICE_UNREACHABLE] unreachable'));
    h.service.onTurnError('s1', { sdkError: 'rate_limit' }, 1);
    await flush();
    expect(h.deps.switchAgentLocation).toHaveBeenCalledTimes(2);
    expect(h.deps.switchAgentLocation.mock.calls[1][1]).toMatchObject({ agentDeviceId: 'share:s1' });
    expect(h.bindings.get('s1')?.memberKey).toBe(STUDIO.key);
    expect(h.deps.continueSession).toHaveBeenCalledTimes(1);

    const none = harness({ members: [LOCAL, MINI] });
    none.bindings.set('s1', { providerId: 'anthropic', memberKey: 'local', at: 1 });
    none.deps.switchAgentLocation.mockRejectedValue(new Error('[REMOTE_AGENT_DEVICE_UNREACHABLE] unreachable'));
    none.deps.leaseRecovery.mockReturnValueOnce(LEASE).mockReturnValue(null);
    none.deps.rearmContinue.mockReturnValue(42);
    await none.service.onTurnError('s1', { sdkError: 'rate_limit' }, 1);
    expect(none.deps.sleep).toHaveBeenCalledTimes(PROVIDER_GROUP_RECONNECT_MAX_ATTEMPTS);
    expect(none.deps.rearmContinue).toHaveBeenCalledWith('s1', LEASE, null);
    expect(none.deps.fallback).toHaveBeenCalledWith('s1', { sdkError: 'rate_limit' }, 42);
    expect(none.bindings.get('s1')?.memberKey).toBe('local');
    expect(none.deps.continueSession).not.toHaveBeenCalled();
  });

  it('checks the subscription pool before model fallback in a single-member group', () => {
    const h = harness({ members: [LOCAL] });
    h.bindings.set('s1', { providerId: 'anthropic', memberKey: 'local', at: 1 });
    const service = createProviderGroupService({ ...h.deps, readAccountSwitch: vi.fn(async () => null) });
    expect(service.mayHandleTurnError('s1', { sdkError: 'rate_limit' })).toBe(true);
  });

  it('keeps the local binding when its implicit provider becomes explicit', async () => {
    const h = harness();
    h.bindings.set('s1', { providerId: 'anthropic', memberKey: 'local', at: 1 });
    expect(await h.service.resolveSwitchTarget('s1', {
      agentKind: 'pi', model: MODEL, providerId: 'anthropic', agentDeviceId: null,
      current: { agentDeviceId: null, providerId: null },
    })).toBeNull();
  });

  it('offers configured model recovery after exhausting same-model accounts', async () => {
    const h = harness({ members: [LOCAL, MINI] });
    h.bindings.set('s1', { providerId: 'anthropic', memberKey: 'local', at: 1 });
    h.deps.switchAgentLocation.mockRejectedValue(new Error('[REMOTE_AGENT_MODEL_UNAVAILABLE]'));
    const order: string[] = [];
    const releaseExternalAutomaticRecovery = vi.fn(() => { order.push('release'); });
    const commitExternalAutomaticRecovery = vi.fn();
    const service = createProviderGroupService({ ...h.deps, releaseExternalAutomaticRecovery, commitExternalAutomaticRecovery });
    const accountsExhausted = vi.fn(() => { order.push('transfer'); return true; });
    await service.onTurnError('s1', { sdkError: 'rate_limit' }, 1, { accountsExhausted });
    expect(h.deps.switchAgentLocation).toHaveBeenCalledTimes(1);
    expect(accountsExhausted).toHaveBeenCalledWith(1);
    expect(order).toEqual(['release', 'transfer']);
    expect(commitExternalAutomaticRecovery).not.toHaveBeenCalled();
    expect(h.deps.fallback).not.toHaveBeenCalled();
  });

  it('keeps the quota fallback when a failed move already changed the route', async () => {
    const h = harness({ members: [LOCAL, MINI] });
    h.bindings.set('s1', { providerId: 'anthropic', memberKey: 'local', at: 1 });
    h.deps.switchAgentLocation.mockImplementation(async (_id, route) => {
      h.row.agentDeviceId = route.agentDeviceId;
      throw new Error('[REMOTE_AGENT_MODEL_UNAVAILABLE]');
    });
    h.deps.readSessionRow.mockImplementation(async () => ({ ...h.row }));
    const accountsExhausted = vi.fn(() => true);
    await h.service.onTurnError('s1', { sdkError: 'rate_limit' }, 1, { accountsExhausted });
    expect(h.deps.switchAgentLocation).toHaveBeenCalledTimes(1);
    expect(accountsExhausted).not.toHaveBeenCalled();
    expect(h.deps.fallback).toHaveBeenCalledTimes(1);
  });

  it.each(['declined', 'rearmed'] as const)('retains the turn-owned quota fallback: %s', async mode => {
    const h = harness({ members: mode === 'rearmed' ? [LOCAL] : [LOCAL, MINI], autoSwitch: mode === 'rearmed' });
    h.bindings.set('s1', { providerId: 'anthropic', memberKey: 'local', at: 1 });
    if (mode === 'rearmed') {
      h.deps.leaseRecovery.mockReturnValueOnce(LEASE).mockReturnValue(null);
      h.deps.rearmContinue.mockReturnValue(42);
    }
    const service = createProviderGroupService({ ...h.deps, readAccountSwitch: async () => null });
    const fallback = vi.fn();
    await service.onTurnError('s1', { sdkError: 'rate_limit' }, 1, { fallback });
    expect(fallback).toHaveBeenCalledOnce();
    expect(fallback.mock.calls[0][0]).toBe(mode === 'rearmed' ? 42 : 1);
    expect(fallback.mock.calls[0][1]).toEqual(mode === 'rearmed' ? { accountSwitchChecked: true } : undefined);
    expect(h.deps.fallback).not.toHaveBeenCalled();
  });

  it('stops without blaming the target when the handoff fails for an unrelated reason', async () => {
    const h = harness();
    h.bindings.set('s1', { providerId: 'anthropic', memberKey: 'local', at: 1 });
    h.deps.switchAgentLocation.mockRejectedValueOnce(new Error('[SESSION_RUNNING] Session s1 is running a turn'));
    h.service.onTurnError('s1', { sdkError: 'rate_limit' }, 1);
    await flush();
    expect(h.deps.switchAgentLocation).toHaveBeenCalledTimes(1);
    expect(h.router.coolingUntil('anthropic', MINI.key)).toBeNull();
    expect(h.bindings.get('s1')?.memberKey).toBe('local');
    expect(h.deps.continueSession).not.toHaveBeenCalled();
    expect(h.deps.fallback).toHaveBeenCalledTimes(1);
  });

  it('stops every remaining step once the user takes over mid-switch', async () => {
    const h = harness();
    h.bindings.set('s1', { providerId: 'anthropic', memberKey: 'local', at: 1 });
    h.deps.switchAgentLocation.mockImplementationOnce(async (_id, _route, options?: { isCurrent?: () => boolean }) => {
      h.service.noteUserAction('s1');
      if (options?.isCurrent && !options.isCurrent()) throw new Error(PROVIDER_GROUP_SUPERSEDED_ERROR);
    });
    h.service.onTurnError('s1', { sdkError: 'rate_limit' }, 1);
    await flush();
    expect(h.deps.switchAgentLocation).toHaveBeenCalledTimes(1);
    expect(h.router.coolingUntil('anthropic', MINI.key)).toBeNull();
    expect(h.deps.rearmContinue).not.toHaveBeenCalled();
    expect(h.deps.continueSession).not.toHaveBeenCalled();
    expect(h.deps.fallback).not.toHaveBeenCalled();

    const done = harness();
    done.bindings.set('s1', { providerId: 'anthropic', memberKey: 'local', at: 1 });
    done.deps.switchAgentLocation.mockImplementationOnce(async () => {
      done.service.noteUserAction('s1');
    });
    done.service.onTurnError('s1', { sdkError: 'rate_limit' }, 1);
    await flush();
    expect(done.deps.rearmContinue).not.toHaveBeenCalled();
    expect(done.deps.continueSession).not.toHaveBeenCalled();
  });

  it('leaves the binding alone when the user takes over while the next computer is being picked', async () => {
    const h = harness();
    h.bindings.set('s1', { providerId: 'anthropic', memberKey: 'local', at: 1 });
    const pick = h.router.pick.bind(h.router);
    vi.spyOn(h.router, 'pick').mockImplementation(async (input) => {
      const result = await pick(input);
      h.service.noteUserAction('s1');
      return result;
    });
    h.service.onTurnError('s1', { sdkError: 'rate_limit' }, 1);
    await flush();
    expect(h.deps.switchAgentLocation).not.toHaveBeenCalled();
    expect(h.bindings.get('s1')?.memberKey).toBe('local');
    expect(h.deps.fallback).not.toHaveBeenCalled();
  });

  it('hands back with a valid token when switching breaks unexpectedly', async () => {
    const h = harness();
    h.bindings.set('s1', { providerId: 'anthropic', memberKey: 'local', at: 1 });
    h.deps.switchAgentLocation.mockRejectedValueOnce(new Error('[REMOTE_AGENT_DEVICE_UNREACHABLE] unreachable'));
    h.deps.readSessionRow.mockResolvedValueOnce(h.row).mockRejectedValueOnce(new Error('db closed'));
    h.deps.leaseRecovery.mockReturnValueOnce(LEASE).mockReturnValue(null);
    h.deps.rearmContinue.mockReturnValue(42);
    h.service.onTurnError('s1', { sdkError: 'rate_limit' }, 1);
    await flush();
    expect(h.deps.rearmContinue).toHaveBeenCalledWith('s1', LEASE, null);
    expect(h.deps.fallback).toHaveBeenCalledTimes(1);
    expect(h.deps.fallback).toHaveBeenCalledWith('s1', { sdkError: 'rate_limit' }, 42);
  });

  it('does not try the next computer once the error is no longer current', async () => {
    const h = harness();
    h.bindings.set('s1', { providerId: 'anthropic', memberKey: 'local', at: 1 });
    h.deps.switchAgentLocation.mockRejectedValueOnce(new Error('[REMOTE_AGENT_DEVICE_UNREACHABLE] unreachable'));
    h.deps.isLeaseCurrent.mockReturnValueOnce(true).mockReturnValueOnce(true).mockReturnValueOnce(true).mockReturnValue(false);
    h.service.onTurnError('s1', { sdkError: 'rate_limit' }, 1);
    await flush();
    expect(h.deps.switchAgentLocation).toHaveBeenCalledTimes(1);
    expect(h.deps.fallback).not.toHaveBeenCalled();
    expect(h.deps.continueSession).not.toHaveBeenCalled();
  });

  it('does not continue when the user took over during the handoff', async () => {
    const h = harness();
    h.bindings.set('s1', { providerId: 'anthropic', memberKey: 'local', at: 1 });
    h.deps.rearmContinue.mockReturnValue(null);
    h.service.onTurnError('s1', { sdkError: 'rate_limit' }, 1);
    await flush();
    expect(h.deps.switchAgentLocation).toHaveBeenCalledTimes(1);
    expect(h.deps.continueSession).not.toHaveBeenCalled();
    expect(h.deps.fallback).not.toHaveBeenCalled();
  });

  it('switches to another independent connection on the same computer', async () => {
    const MINI2 = member('device', 'mini', 'anthropic-9f9f9f9f');
    const h = harness({ members: [MINI, MINI2], row: { agentDeviceId: 'mini', providerId: MINI.providerId } });
    h.bindings.set('s1', { providerId: 'anthropic', memberKey: MINI.key, at: 1 });
    expect(h.service.mayHandleTurnError('s1', { sdkError: 'rate_limit' })).toBe(true);
    h.service.onTurnError('s1', { sdkError: 'rate_limit' }, 1);
    await flush();
    expect(h.deps.switchAgentLocation).toHaveBeenCalledWith('s1', expect.objectContaining({
      agentDeviceId: 'mini', providerId: MINI2.providerId,
    }), expect.anything());
    expect(h.row.providerId).toBe(MINI2.providerId);
    expect(h.bindings.get('s1')?.memberKey).toBe(MINI2.key);
    expect(h.router.coolingUntil('anthropic', MINI.key, MODEL)).not.toBeNull();
    expect(h.router.coolingUntil('anthropic', MINI2.key, MODEL)).toBeNull();
    expect(h.deps.continueSession).toHaveBeenCalledOnce();
    expect(h.deps.fallback).not.toHaveBeenCalled();
  });

  it('reports the group of a task bound to this computer’s group', async () => {
    const h = harness({ row: { agentDeviceId: 'mini', providerId: MINI.providerId } });
    h.bindings.set('s1', { providerId: 'anthropic', memberKey: MINI.key, at: 1 });
    expect(await h.service.sessionGroup('s1')).toEqual({ groupDeviceId: null, providerId: 'anthropic' });
    h.row.agentDeviceId = null;
    expect(await h.service.sessionGroup('s1')).toBeNull();
  });

  it('keeps managing a task that was moved to another computer in the group', async () => {
    const h = harness({ row: { agentDeviceId: null, providerId: 'anthropic' } });
    h.bindings.set('s1', { providerId: 'anthropic', memberKey: MINI.key, at: 1 });
    h.service.onTurnError('s1', { sdkError: 'rate_limit' }, 1);
    await flush();
    expect(h.router.coolingUntil('anthropic', 'local', MODEL)).not.toBeNull();
    expect(h.router.coolingUntil('anthropic', MINI.key)).toBeNull();
    expect(h.deps.switchAgentLocation).toHaveBeenCalledWith(
      's1',
      expect.objectContaining({ agentDeviceId: 'mini', providerId: MINI.providerId }),
      expect.anything(),
    );
    expect(h.bindings.get('s1')?.memberKey).toBe(MINI.key);
    expect(h.deps.fallback).not.toHaveBeenCalled();
  });

  it('respects a manual move: the binding is dropped and the task is not moved back', async () => {
    const h = harness({ row: { agentDeviceId: 'studio-not-in-group', providerId: 'anthropic' } });
    h.bindings.set('s1', { providerId: 'anthropic', memberKey: MINI.key, at: 1 });
    h.service.onTurnError('s1', { sdkError: 'rate_limit' }, 1);
    await flush();
    expect(h.deps.switchAgentLocation).not.toHaveBeenCalled();
    expect(h.bindings.has('s1')).toBe(false);
    expect(h.router.coolingUntil('anthropic', MINI.key)).toBeNull();
    expect(h.deps.fallback).toHaveBeenCalledTimes(1);
  });

  it('starts a new round after the user takes over', async () => {
    const h = harness({ members: [LOCAL, MINI] });
    h.bindings.set('s1', { providerId: 'anthropic', memberKey: 'local', at: 1 });
    h.service.onTurnError('s1', { sdkError: 'rate_limit' }, 1);
    await flush();
    h.service.noteUserAction('s1');
    h.advance(PROVIDER_GROUP_DEFAULT_COOLDOWN_MS + 1);
    h.service.onTurnError('s1', { message: '[REMOTE_AGENT_UNAVAILABLE] gone' }, 2);
    await flush();
    expect(h.deps.switchAgentLocation).toHaveBeenCalledTimes(2);
  });
});

describe('waiting for a computer that cannot be reached before switching (§6.1)', () => {
  const UNREACHABLE = { message: '[REMOTE_AGENT_DEVICE_UNREACHABLE] unreachable' };

  function onMini() {
    const h = harness({ members: [MINI, LOCAL], row: { agentDeviceId: 'mini', providerId: MINI.providerId } });
    h.bindings.set('s1', { providerId: 'anthropic', memberKey: MINI.key, at: 1 });
    const hooks = { reconnecting: vi.fn(), switching: vi.fn(), resumed: vi.fn(), beforeFallback: vi.fn() };
    return { ...h, hooks };
  }

  it('retries with backoff and continues on the same computer once it is back', async () => {
    const h = onMini();
    h.probe.mockResolvedValueOnce('offline').mockResolvedValueOnce('offline').mockResolvedValueOnce('ok');
    await h.service.onTurnError('s1', UNREACHABLE, 7, h.hooks);
    expect(h.hooks.reconnecting.mock.calls).toEqual([
      [1, PROVIDER_GROUP_RECONNECT_MAX_ATTEMPTS],
      [2, PROVIDER_GROUP_RECONNECT_MAX_ATTEMPTS],
    ]);
    const [first, second] = h.deps.sleep.mock.calls.map(([ms]) => ms);
    expect(second).toBeGreaterThan(first!);
    expect(h.deps.switchAgentLocation).not.toHaveBeenCalled();
    expect(h.bindings.get('s1')?.memberKey).toBe(MINI.key);
    expect(h.router.coolingUntil('anthropic', MINI.key)).toBeNull();
    expect(h.deps.continueSession).toHaveBeenCalledWith('s1', 99, expect.objectContaining({
      agentReconnect: { computer: MINI.key },
    }));
    expect(h.hooks.resumed).toHaveBeenCalledTimes(1);
    expect(h.hooks.switching).not.toHaveBeenCalled();
    expect(h.deps.fallback).not.toHaveBeenCalled();
  });

  it('switches to the next computer after five failed retries, and says so before switching', async () => {
    const h = onMini();
    h.probe.mockResolvedValue('offline');
    await h.service.onTurnError('s1', UNREACHABLE, 7, h.hooks);
    expect(h.hooks.reconnecting).toHaveBeenCalledTimes(PROVIDER_GROUP_RECONNECT_MAX_ATTEMPTS);
    expect(h.deps.sleep).toHaveBeenCalledTimes(PROVIDER_GROUP_RECONNECT_MAX_ATTEMPTS);
    expect(h.hooks.switching).toHaveBeenCalledTimes(1);
    expect(h.hooks.switching.mock.invocationCallOrder[0]).toBeGreaterThan(
      h.hooks.reconnecting.mock.invocationCallOrder.at(-1)!,
    );
    expect(h.deps.switchAgentLocation).toHaveBeenCalledWith(
      's1',
      expect.objectContaining({ agentDeviceId: null, providerId: 'anthropic' }),
      expect.anything(),
    );
    expect(h.deps.continueSession).toHaveBeenCalledWith('s1', 99, expect.objectContaining({
      agentSwitch: expect.objectContaining({ to: 'local-name', cause: 'unavailable' }),
    }));
    expect(h.hooks.resumed).toHaveBeenCalledTimes(1);
  });

  it('switches right away when the computer answers but the failure was not about the connection, or its provider cannot be used', async () => {
    const notConnection = { message: '[REMOTE_AGENT_UNAVAILABLE] the agent could not start' };
    for (const [signals, state] of [[notConnection, 'ok'], [UNREACHABLE, 'unavailable']] as const) {
      const h = onMini();
      h.probe.mockResolvedValue(state);
      await h.service.onTurnError('s1', signals, 7, h.hooks);
      expect(h.probe).toHaveBeenCalledTimes(1);
      expect(h.deps.sleep).not.toHaveBeenCalled();
      expect(h.hooks.reconnecting).not.toHaveBeenCalled();
      expect(h.hooks.switching).not.toHaveBeenCalled();
      expect(h.deps.switchAgentLocation).toHaveBeenCalledTimes(1);
    }
  });

  it('counts a dropped connection that is already back as one retry and continues on the same computer', async () => {
    for (const signals of [UNREACHABLE, {
      reason: 'remote_agent_lost',
      message: '[REMOTE_AGENT_UNAVAILABLE] The computer running this agent is unreachable.',
    }]) {
      const h = onMini();
      h.probe.mockResolvedValue('ok');
      await h.service.onTurnError('s1', signals, 7, h.hooks);
      expect(h.deps.sleep).not.toHaveBeenCalled();
      expect(h.hooks.reconnecting.mock.calls).toEqual([[1, PROVIDER_GROUP_RECONNECT_MAX_ATTEMPTS]]);
      expect(h.deps.switchAgentLocation).not.toHaveBeenCalled();
      expect(h.deps.continueSession).toHaveBeenCalledWith('s1', 99, expect.objectContaining({
        agentReconnect: { computer: MINI.key },
      }));
    }
    const flapping = onMini();
    flapping.probe.mockResolvedValue('ok');
    for (let token = 1; token <= PROVIDER_GROUP_RECONNECT_MAX_ATTEMPTS + 1; token++) {
      await flapping.service.onTurnError('s1', UNREACHABLE, token, flapping.hooks);
    }
    expect(flapping.deps.switchAgentLocation).toHaveBeenCalledTimes(1);
    const reconnects = (flapping.deps.continueSession.mock.calls as unknown[][])
      .filter((call) => (call[2] as { agentReconnect?: unknown } | undefined)?.agentReconnect !== undefined);
    expect(reconnects).toHaveLength(PROVIDER_GROUP_RECONNECT_MAX_ATTEMPTS);
  });

  it('does not wait for this computer, or for failures that are not about reaching a computer', async () => {
    const local = harness();
    local.bindings.set('s1', { providerId: 'anthropic', memberKey: 'local', at: 1 });
    await local.service.onTurnError('s1', { message: '[REMOTE_AGENT_UNAVAILABLE] gone' }, 1);
    expect(local.probe).not.toHaveBeenCalled();
    expect(local.deps.switchAgentLocation).toHaveBeenCalledTimes(1);
    expect(local.router.coolingUntil('anthropic', 'local')).toBeNull();

    const limited = onMini();
    await limited.service.onTurnError('s1', { sdkError: 'rate_limit' }, 1, limited.hooks);
    expect(limited.probe).not.toHaveBeenCalled();
    expect(limited.hooks.reconnecting).not.toHaveBeenCalled();
    expect(limited.deps.switchAgentLocation).toHaveBeenCalledTimes(1);
  });

  it('stops waiting once the user takes over: no switch, no continue, no hand back', async () => {
    const h = onMini();
    h.probe.mockResolvedValue('offline');
    h.deps.sleep.mockImplementationOnce(async () => {
      h.service.noteUserAction('s1');
    });
    await h.service.onTurnError('s1', UNREACHABLE, 7, h.hooks);
    expect(h.hooks.reconnecting).toHaveBeenCalledTimes(1);
    expect(h.deps.switchAgentLocation).not.toHaveBeenCalled();
    expect(h.deps.continueSession).not.toHaveBeenCalled();
    expect(h.deps.fallback).not.toHaveBeenCalled();
    expect(h.hooks.beforeFallback).not.toHaveBeenCalled();
  });

  it('counts retries per round, so a computer that keeps dropping cannot hold the task forever', async () => {
    const h = onMini();
    h.probe.mockResolvedValueOnce('offline').mockResolvedValueOnce('offline').mockResolvedValueOnce('ok');
    await h.service.onTurnError('s1', UNREACHABLE, 7, h.hooks);
    h.hooks.reconnecting.mockClear();
    h.probe.mockResolvedValue('offline');
    await h.service.onTurnError('s1', UNREACHABLE, 8, h.hooks);
    expect(h.hooks.reconnecting.mock.calls.map(([attempt]) => attempt)).toEqual([3, 4, 5]);
    expect(h.deps.switchAgentLocation).toHaveBeenCalledTimes(1);
  });

  it('starts counting again after the user takes over', async () => {
    const h = onMini();
    h.probe.mockResolvedValueOnce('offline').mockResolvedValueOnce('offline').mockResolvedValueOnce('ok');
    await h.service.onTurnError('s1', UNREACHABLE, 7, h.hooks);
    h.service.noteUserAction('s1');
    h.hooks.reconnecting.mockClear();
    h.probe.mockResolvedValueOnce('offline').mockResolvedValueOnce('offline').mockResolvedValueOnce('ok');
    await h.service.onTurnError('s1', UNREACHABLE, 8, h.hooks);
    expect(h.hooks.reconnecting.mock.calls.map(([attempt]) => attempt)).toEqual([1, 2]);
    expect(h.deps.switchAgentLocation).not.toHaveBeenCalled();
  });
});

describe('waiting for the computer to switch to when this computer cannot reach it (§6.1)', () => {
  const UNREACHABLE_TARGET = '[REMOTE_AGENT_DEVICE_UNREACHABLE] the computer that would run the agent is not reachable';

  function onLocal(members: ProviderGroupMember[] = [LOCAL, MINI]) {
    const h = harness({ members });
    h.bindings.set('s1', { providerId: 'anthropic', memberKey: 'local', at: 1 });
    const hooks = { reconnecting: vi.fn(), switching: vi.fn(), resumed: vi.fn(), beforeFallback: vi.fn() };
    return { ...h, hooks };
  }

  it('waits for the only other computer instead of reporting the error, then switches once it is back', async () => {
    const h = onLocal();
    h.deps.switchAgentLocation.mockRejectedValueOnce(new Error(UNREACHABLE_TARGET));
    h.probe.mockResolvedValueOnce('offline').mockResolvedValueOnce('ok');
    await h.service.onTurnError('s1', { sdkError: 'rate_limit' }, 1, h.hooks);
    expect(h.deps.sleep).toHaveBeenCalledTimes(2);
    expect(h.probe).toHaveBeenCalledWith('mini', MINI.providerId);
    expect(h.deps.switchAgentLocation).toHaveBeenCalledTimes(2);
    expect(h.deps.switchAgentLocation.mock.calls[1][1]).toMatchObject({ agentDeviceId: 'mini' });
    expect(h.bindings.get('s1')?.memberKey).toBe(MINI.key);
    expect(h.deps.continueSession).toHaveBeenCalledWith('s1', 99, expect.objectContaining({
      agentSwitch: expect.objectContaining({ to: `${MINI.key}-name`, cause: 'usage-limit' }),
    }));
    expect(h.hooks.switching).toHaveBeenCalledTimes(2);
    expect(h.hooks.reconnecting).not.toHaveBeenCalled();
    expect(h.hooks.resumed).toHaveBeenCalledTimes(1);
    expect(h.deps.fallback).not.toHaveBeenCalled();
    expect(h.router.coolingUntil('anthropic', MINI.key)).toBeNull();
  });

  it('hands back to the existing handling after the retries when that computer never comes back', async () => {
    const h = onLocal();
    h.deps.switchAgentLocation.mockRejectedValue(new Error(UNREACHABLE_TARGET));
    h.probe.mockResolvedValue('offline');
    await h.service.onTurnError('s1', { sdkError: 'rate_limit' }, 1, h.hooks);
    expect(h.deps.sleep).toHaveBeenCalledTimes(PROVIDER_GROUP_RECONNECT_MAX_ATTEMPTS);
    expect(h.deps.switchAgentLocation).toHaveBeenCalledTimes(1);
    expect(h.deps.fallback).toHaveBeenCalledTimes(1);
    expect(h.hooks.beforeFallback).toHaveBeenCalledTimes(1);
    expect(h.deps.continueSession).not.toHaveBeenCalled();
    expect(h.bindings.get('s1')?.memberKey).toBe('local');
  });

  it('tries a computer that looks reachable but still cannot be switched to only a few times', async () => {
    const h = onLocal();
    h.deps.switchAgentLocation.mockRejectedValue(new Error(UNREACHABLE_TARGET));
    h.probe.mockResolvedValue('ok');
    await h.service.onTurnError('s1', { sdkError: 'rate_limit' }, 1, h.hooks);
    expect(h.deps.switchAgentLocation).toHaveBeenCalledTimes(1 + PROVIDER_GROUP_RECONNECT_MAX_ATTEMPTS);
    expect(h.deps.sleep).toHaveBeenCalledTimes(PROVIDER_GROUP_RECONNECT_MAX_ATTEMPTS);
    expect(h.deps.fallback).toHaveBeenCalledTimes(1);
  });

  it('moves on to another computer without waiting when one can take the task', async () => {
    const h = onLocal([LOCAL, MINI, STUDIO]);
    h.deps.switchAgentLocation.mockRejectedValueOnce(new Error(UNREACHABLE_TARGET));
    await h.service.onTurnError('s1', { sdkError: 'rate_limit' }, 1, h.hooks);
    expect(h.deps.sleep).not.toHaveBeenCalled();
    expect(h.bindings.get('s1')?.memberKey).toBe(STUDIO.key);
    expect(h.deps.continueSession).toHaveBeenCalledTimes(1);
  });

  it('does not wait for a computer whose handoff failed for a reason other than reaching it', async () => {
    const h = onLocal();
    h.deps.switchAgentLocation.mockRejectedValue(new Error('[REMOTE_AGENT_MODEL_UNAVAILABLE] that computer does not offer this model'));
    await h.service.onTurnError('s1', { sdkError: 'rate_limit' }, 1, h.hooks);
    expect(h.deps.sleep).not.toHaveBeenCalled();
    expect(h.probe).not.toHaveBeenCalled();
    expect(h.deps.switchAgentLocation).toHaveBeenCalledTimes(1);
    expect(h.deps.fallback).toHaveBeenCalledTimes(1);
  });

  it('stops waiting once the user takes over: no switch, no hand back', async () => {
    const h = onLocal();
    h.deps.switchAgentLocation.mockRejectedValueOnce(new Error(UNREACHABLE_TARGET));
    h.deps.sleep.mockImplementationOnce(async () => {
      h.service.noteUserAction('s1');
    });
    h.probe.mockResolvedValue('ok');
    await h.service.onTurnError('s1', { sdkError: 'rate_limit' }, 1, h.hooks);
    expect(h.deps.switchAgentLocation).toHaveBeenCalledTimes(1);
    expect(h.deps.continueSession).not.toHaveBeenCalled();
    expect(h.deps.fallback).not.toHaveBeenCalled();
  });
});

describe('beforeSend when the next computer cannot be reached from here', () => {
  const UNREACHABLE_TARGET = '[REMOTE_AGENT_DEVICE_UNREACHABLE] the computer that would run the agent is not reachable';

  function coolingLocal(members: ProviderGroupMember[] = [LOCAL, MINI]) {
    const h = harness({ members, row: { sdkSessionId: 'native' } });
    h.bindings.set('s1', { providerId: 'anthropic', memberKey: 'local', at: 1 });
    h.router.markCooling('anthropic', 'local', 2_000_000);
    return h;
  }

  it.each([[true, 0], [false, 1]])('moves a cooling local Codex member only when no input awaits its account (waiting=%s)', async (waiting, moves) => {
    const checked: unknown[] = [];
    const h = harness({ members: [LOCAL, MINI], row: { agentKind: 'codex', sdkSessionId: 'native' },
      isAwaitingCodexAccount: (id, source) => { checked.push([id, { ...source }]); return waiting; } });
    h.bindings.set('s1', { providerId: 'anthropic', memberKey: 'local', at: 1 });
    h.router.markCooling('anthropic', 'local', 2_000_000);
    await h.service.beforeSend('s1');
    expect(checked).toContainEqual(['s1', expect.objectContaining({ agentKind: 'codex', providerId: 'anthropic', agentDeviceId: null })]);
    expect(h.deps.switchAgentLocation).toHaveBeenCalledTimes(moves);
    expect(h.bindings.get('s1')?.memberKey).toBe(waiting ? 'local' : MINI.key);
  });

  it.each([[true, 'local'], [false, MINI.key]])('moves a failed Codex start only when no input awaits its account (waiting=%s)', async (waiting, memberKey) => {
    let awaiting = false;
    const isAwaiting = vi.fn(() => awaiting);
    const h = harness({ members: [LOCAL, MINI], row: { agentKind: 'codex' }, isAwaitingCodexAccount: isAwaiting });
    const context = await h.service.assignBeforeStart({ sessionId: 's1', agentKind: 'codex', model: MODEL });
    awaiting = waiting;
    const next = await h.service.nextAfterStartFailure(context!, new Error('[CODEX_ACCOUNT_SERVICE_UNREACHABLE] offline'));
    expect(isAwaiting).toHaveBeenLastCalledWith('s1', { agentKind: 'codex', providerId: 'anthropic', agentDeviceId: null });
    expect(next?.member.key ?? 'local').toBe(memberKey);
    expect(h.bindings.get('s1')?.memberKey).toBe(memberKey);
  });

  it('does not send to an assigned group member at the bound smart route reserve', async () => {
    const readReserve = vi.spyOn(modelGroupBindings, 'readModelGroupReservePolicyForDispatch').mockResolvedValue({ percent: 10, autoSwitch: false });
    const h = harness({
      members: [LOCAL, MINI],
      row: { sdkSessionId: 'native', providerId: MINI.providerId, agentDeviceId: MINI.agentDeviceId },
      usage: { [MINI.key]: { updatedAt: 1_000_000, fiveHour: { utilization: 90, resetsAt: 4000 }, sevenDay: null, scoped: [] } },
    });
    h.bindings.set('s1', { providerId: 'anthropic', memberKey: MINI.key, at: 1 });
    try {
      await expect(h.service.beforeSend('s1')).rejects.toThrow(/MODEL_SELECTION_UNAVAILABLE.*belowReserve/);
      expect(readReserve).toHaveBeenCalledWith('s1', 'anthropic', MODEL, undefined);
      expect(h.deps.switchAgentLocation).not.toHaveBeenCalled();
    } finally {
      readReserve.mockRestore();
    }
  });

  it('blocks a low bound account when the pool shows spare quota and selecting a peer fails', async () => {
    const readReserve = vi.spyOn(modelGroupBindings, 'readModelGroupReservePolicyForDispatch')
      .mockResolvedValue({ percent: 10, autoSwitch: true });
    const boundQuota = vi.fn(async () => true);
    const h = harness({ members: [LOCAL, MINI], row: { sdkSessionId: 'native' }, readBoundQuotaBelowReserve: boundQuota });
    h.bindings.set('s1', { providerId: 'anthropic', memberKey: LOCAL.key, at: 1 });
    const pick = vi.spyOn(h.router, 'pick').mockRejectedValueOnce(new Error('[NOT_CONNECTED]'));
    try {
      await expect(h.service.beforeSend('s1')).rejects.toThrow(/MODEL_SELECTION_UNAVAILABLE.*belowReserve/);
      expect(boundQuota).toHaveBeenCalledWith('s1', expect.objectContaining({ sdkSessionId: 'native' }), 10);
      expect(pick).toHaveBeenCalled();
      expect(h.deps.switchAgentLocation).not.toHaveBeenCalled();
    } finally {
      readReserve.mockRestore();
    }
  });

  it('keeps a recovered share before sending but respects a newer failure', async () => {
    const account = (usedPercent: number) => ({ updatedAt: 1_060_000, windows: [
      { usedPercent, resetAtMs: 2_000_000, windowMs: 18_000_000 },
      { usedPercent, resetAtMs: 80_000_000, windowMs: 604_800_000 },
    ] });
    const h = harness({ members: [STUDIO, LOCAL],
      shareQuota: { providerKind: 'claude', ...account(14), otherAccounts: [account(87)] },
      row: { sdkSessionId: 'native', agentDeviceId: STUDIO.agentDeviceId, providerId: STUDIO.providerId } });
    h.bindings.set('s1', { providerId: 'anthropic', memberKey: STUDIO.key, at: 1 });
    h.router.markCooling('anthropic', STUDIO.key, 90_000_000, MODEL);
    h.advance(60_000);
    await h.service.beforeSend('s1');
    expect(h.deps.switchAgentLocation).not.toHaveBeenCalled();
    h.router.markCooling('anthropic', STUDIO.key, 91_000_000, MODEL);
    await h.service.beforeSend('s1');
    expect(h.bindings.get('s1')?.memberKey).toBe(LOCAL.key);
    expect(h.deps.switchAgentLocation).toHaveBeenCalledTimes(1);
  });

  it('switches at once from a shared computer shown offline when the live check finds the share gone', async () => {
    const h = harness({ members: [STUDIO, LOCAL], offline: [STUDIO.key],
      row: { sdkSessionId: 'native', agentDeviceId: STUDIO.agentDeviceId, providerId: STUDIO.providerId } });
    h.bindings.set('s1', { providerId: 'anthropic', memberKey: STUDIO.key, at: 1 });
    h.probe.mockResolvedValue('unavailable');
    const progress = vi.fn();
    await h.service.beforeSend('s1', { progress });
    expect(h.probe).toHaveBeenCalledTimes(1);
    expect(h.deps.sleep).not.toHaveBeenCalled();
    expect(progress.mock.calls.map(([state]) => state)).not.toContain('waiting');
    expect(h.bindings.get('s1')?.memberKey).toBe(LOCAL.key);
    expect(h.deps.switchAgentLocation).toHaveBeenCalledTimes(1);
  });

  it('tries the next computer instead of sending to the one that is cooling down', async () => {
    const h = coolingLocal([LOCAL, MINI, STUDIO]);
    h.deps.switchAgentLocation.mockRejectedValueOnce(new Error(UNREACHABLE_TARGET));
    await h.service.beforeSend('s1');
    expect(h.deps.switchAgentLocation).toHaveBeenCalledTimes(2);
    expect(h.bindings.get('s1')?.memberKey).toBe(STUDIO.key);
    expect(h.deps.sleep).not.toHaveBeenCalled();
  });

  it('waits for the only other computer before sending, then moves there', async () => {
    const h = coolingLocal();
    h.deps.switchAgentLocation.mockRejectedValueOnce(new Error(UNREACHABLE_TARGET));
    h.probe.mockResolvedValueOnce('offline').mockResolvedValueOnce('ok');
    const progress = vi.fn();
    await h.service.beforeSend('s1', { progress });
    expect(h.deps.sleep).toHaveBeenCalledTimes(2);
    expect(progress.mock.calls.map(([state]) => state)).toEqual(['switching', 'switching']);
    expect(h.deps.switchAgentLocation).toHaveBeenCalledTimes(2);
    expect(h.bindings.get('s1')?.memberKey).toBe(MINI.key);
    expect(h.deps.continueSession).not.toHaveBeenCalled();
  });

  it('stops waiting at once when the send is stopped', async () => {
    const h = coolingLocal();
    h.deps.switchAgentLocation.mockRejectedValueOnce(new Error(UNREACHABLE_TARGET));
    const controller = new AbortController();
    h.deps.sleep.mockImplementationOnce(async () => {
      controller.abort();
    });
    h.probe.mockResolvedValue('ok');
    await h.service.beforeSend('s1', { signal: controller.signal });
    expect(h.deps.switchAgentLocation).toHaveBeenCalledTimes(1);
    expect(h.bindings.get('s1')?.memberKey).toBe('local');
  });

  it('does not try or wait for that computer again when the message then fails on the original one', async () => {
    const h = coolingLocal();
    h.deps.switchAgentLocation.mockRejectedValue(new Error(UNREACHABLE_TARGET));
    h.probe.mockResolvedValue('offline');
    await h.service.beforeSend('s1');
    expect(h.deps.sleep).toHaveBeenCalledTimes(PROVIDER_GROUP_RECONNECT_MAX_ATTEMPTS);
    expect(h.bindings.get('s1')?.memberKey).toBe('local');
    h.service.noteUserAction('s1');
    await h.service.onTurnError('s1', { sdkError: 'rate_limit' }, 1);
    expect(h.deps.switchAgentLocation).toHaveBeenCalledTimes(1);
    expect(h.deps.sleep).toHaveBeenCalledTimes(PROVIDER_GROUP_RECONNECT_MAX_ATTEMPTS);
    expect(h.deps.fallback).toHaveBeenCalledTimes(1);
  });

  it('tries that computer again when the message fails long after it was sent, or on the next message', async () => {
    const late = coolingLocal();
    late.deps.switchAgentLocation.mockRejectedValueOnce(new Error(UNREACHABLE_TARGET));
    late.probe.mockResolvedValue('offline');
    await late.service.beforeSend('s1');
    late.service.noteUserAction('s1');
    late.advance(PROVIDER_GROUP_PRE_SEND_FAILED_TTL_MS + 1);
    late.probe.mockResolvedValue('ok');
    await late.service.onTurnError('s1', { sdkError: 'rate_limit' }, 1);
    expect(late.deps.switchAgentLocation).toHaveBeenCalledTimes(2);
    expect(late.bindings.get('s1')?.memberKey).toBe(MINI.key);

    const next = coolingLocal();
    next.deps.switchAgentLocation.mockRejectedValueOnce(new Error(UNREACHABLE_TARGET));
    next.probe.mockResolvedValue('offline');
    await next.service.beforeSend('s1');
    next.service.noteUserAction('s1');
    next.probe.mockResolvedValue('ok');
    await next.service.beforeSend('s1');
    expect(next.deps.switchAgentLocation).toHaveBeenCalledTimes(2);
    expect(next.bindings.get('s1')?.memberKey).toBe(MINI.key);
  });
});

describe('beforeSend', () => {
  it('moves a task off a computer that stays offline before sending, without an extra continue', async () => {
    const h = harness({ offline: [MINI.key], row: { agentDeviceId: 'mini', providerId: 'anthropic-1a2b3c4d', sdkSessionId: 'native' } });
    h.bindings.set('s1', { providerId: 'anthropic', memberKey: MINI.key, at: 1 });
    const progress = vi.fn();
    await h.service.beforeSend('s1', { progress });
    expect(progress.mock.calls.map(([state]) => state)).toEqual([
      ...Array.from({ length: PROVIDER_GROUP_RECONNECT_MAX_ATTEMPTS }, (_, i) => ({
        attempt: i + 1,
        maxAttempts: PROVIDER_GROUP_RECONNECT_MAX_ATTEMPTS,
      })),
      'switching',
    ]);
    expect(h.deps.switchAgentLocation).toHaveBeenCalledWith(
      's1',
      { agentKind: 'claude-code', model: MODEL, providerId: 'anthropic', agentDeviceId: null },
      { beforeSend: true, isCurrent: expect.any(Function) },
    );
    expect(h.bindings.get('s1')?.memberKey).toBe('local');
    expect(h.deps.continueSession).not.toHaveBeenCalled();
  });

  it('waits for an offline computer before sending and sends there once it is back', async () => {
    const h = harness({ offline: [MINI.key], row: { agentDeviceId: 'mini', providerId: MINI.providerId, sdkSessionId: 'native' } });
    h.bindings.set('s1', { providerId: 'anthropic', memberKey: MINI.key, at: 1 });
    h.probe.mockResolvedValueOnce('offline').mockResolvedValueOnce('offline').mockResolvedValueOnce('ok');
    const progress = vi.fn();
    await h.service.beforeSend('s1', { progress });
    expect(progress.mock.calls).toEqual([
      [{ attempt: 1, maxAttempts: PROVIDER_GROUP_RECONNECT_MAX_ATTEMPTS }],
      [{ attempt: 2, maxAttempts: PROVIDER_GROUP_RECONNECT_MAX_ATTEMPTS }],
    ]);
    expect(h.deps.switchAgentLocation).not.toHaveBeenCalled();
    expect(h.bindings.get('s1')?.memberKey).toBe(MINI.key);
  });

  it('sends right away when a computer shown as offline has already come back', async () => {
    const h = harness({ offline: [MINI.key], row: { agentDeviceId: 'mini', providerId: MINI.providerId, sdkSessionId: 'native' } });
    h.bindings.set('s1', { providerId: 'anthropic', memberKey: MINI.key, at: 1 });
    h.probe.mockResolvedValue('ok');
    const progress = vi.fn();
    await h.service.beforeSend('s1', { progress });
    expect(h.probe).toHaveBeenCalledTimes(1);
    expect(progress).not.toHaveBeenCalled();
    expect(h.deps.switchAgentLocation).not.toHaveBeenCalled();
  });

  it('confirms a cached "that computer cannot be used" freshly before moving a running task', async () => {
    const options = { members: [MINI, STUDIO], cachedUnavailable: { members: [MINI.key], stale: true },
      row: { agentDeviceId: 'mini', providerId: MINI.providerId, sdkSessionId: 'native' } };
    const moves = harness(options);
    moves.bindings.set('s1', { providerId: 'anthropic', memberKey: MINI.key, at: 1 });
    moves.probe.mockResolvedValue('unavailable');
    await moves.service.beforeSend('s1');
    expect(moves.probe).toHaveBeenCalledWith('mini', MINI.providerId);
    expect(moves.bindings.get('s1')?.memberKey).toBe(STUDIO.key);

    const stays = harness(options);
    stays.bindings.set('s1', { providerId: 'anthropic', memberKey: MINI.key, at: 1 });
    stays.probe.mockResolvedValue('ok');
    await stays.service.beforeSend('s1');
    expect(stays.probe).toHaveBeenCalledWith('mini', MINI.providerId);
    expect(stays.deps.switchAgentLocation).not.toHaveBeenCalled();
    expect(stays.bindings.get('s1')?.memberKey).toBe(MINI.key);
  });

  it('checks the computer freshly when the send has to reopen the session there', async () => {
    const options = { members: [MINI, LOCAL], row: { agentDeviceId: 'mini', providerId: MINI.providerId, sdkSessionId: 'native' } };
    const reopen = harness(options);
    reopen.bindings.set('s1', { providerId: 'anthropic', memberKey: MINI.key, at: 1 });
    reopen.deps.hasLiveSession.mockReturnValue(false);
    reopen.probe.mockResolvedValue('offline');
    await reopen.service.beforeSend('s1');
    expect(reopen.probe).toHaveBeenCalledWith('mini', MINI.providerId);
    expect(reopen.deps.switchAgentLocation).toHaveBeenCalledWith(
      's1',
      expect.objectContaining({ agentDeviceId: null }),
      { beforeSend: true, isCurrent: expect.any(Function) },
    );

    const live = harness(options);
    live.bindings.set('s1', { providerId: 'anthropic', memberKey: MINI.key, at: 1 });
    await live.service.beforeSend('s1');
    expect(live.probe).not.toHaveBeenCalled();
    expect(live.deps.switchAgentLocation).not.toHaveBeenCalled();
  });

  it('stops waiting without moving the task when the send is stopped', async () => {
    const h = harness({ offline: [MINI.key], members: [MINI, LOCAL], row: { agentDeviceId: 'mini', providerId: MINI.providerId } });
    h.bindings.set('s1', { providerId: 'anthropic', memberKey: MINI.key, at: 1 });
    const controller = new AbortController();
    h.deps.sleep.mockImplementationOnce(async () => {
      controller.abort();
    });
    const progress = vi.fn();
    await h.service.beforeSend('s1', { signal: controller.signal, progress });
    expect(progress).toHaveBeenCalledTimes(1);
    expect(progress).not.toHaveBeenCalledWith('switching');
    expect(h.deps.switchAgentLocation).not.toHaveBeenCalled();
    expect(h.bindings.get('s1')?.memberKey).toBe(MINI.key);
  });

  it('stops at once when the send is stopped in the middle of a backoff wait', async () => {
    const h = harness({ offline: [MINI.key], members: [MINI, LOCAL], row: { agentDeviceId: 'mini', providerId: MINI.providerId } });
    h.bindings.set('s1', { providerId: 'anthropic', memberKey: MINI.key, at: 1 });
    const controller = new AbortController();
    h.deps.sleep.mockImplementation(() => new Promise<void>(() => undefined));
    const done = vi.fn();
    void h.service.beforeSend('s1', { signal: controller.signal }).then(done);
    await flush();
    expect(h.deps.sleep).toHaveBeenCalledTimes(1);
    expect(done).not.toHaveBeenCalled();
    controller.abort();
    await flush();
    expect(done).toHaveBeenCalledTimes(1);
    expect(h.probe).toHaveBeenCalledTimes(1);
    expect(h.deps.switchAgentLocation).not.toHaveBeenCalled();
  });

  it('moves before sending when the current account’s quota is already exhausted without a prior error', async () => {
    const h = harness({ usage: { local: { updatedAt: 1_000_000, fiveHour: { utilization: 100, resetsAt: 3_000 }, sevenDay: { utilization: 10, resetsAt: 80_000 } } } });
    h.bindings.set('s1', { providerId: 'anthropic', memberKey: 'local', at: 1_000_000 });
    await h.service.beforeSend('s1');
    expect(h.row.agentDeviceId).toBe('mini');
    expect(h.router.coolingUntil('anthropic', 'local')).toBeNull();
  });

  it('ignores stale quota before sending but still honors a real failure cooldown', async () => {
    const h = harness({ members: [MINI, LOCAL], stale: [MINI.key],
      row: { agentDeviceId: 'mini', providerId: MINI.providerId, sdkSessionId: 'native' },
      usage: { [MINI.key]: { updatedAt: 1_000_000, fiveHour: { utilization: 100, resetsAt: 3_000 } } },
    });
    h.bindings.set('s1', { providerId: 'anthropic', memberKey: MINI.key, at: 1 });
    await h.service.beforeSend('s1');
    expect(h.row.agentDeviceId).toBe('mini');
    expect(h.deps.switchAgentLocation).not.toHaveBeenCalled();
    h.router.markCooling('anthropic', MINI.key, 2_000_000, MODEL);
    await h.service.beforeSend('s1');
    expect(h.row.agentDeviceId).toBeNull();
    expect(h.deps.switchAgentLocation).toHaveBeenCalledOnce();
  });

  it.each([[100, 20, 'mini'], [20, 100, null]])('checks the OpenAI bridge quota before sending (web=%s, native=%s)', async (web, native, device) => {
    const bucket = (usedPercent: number) => ({ updatedAt: 1_000_000, primary: { usedPercent, resetsAt: 3_000 } });
    const h = harness({ members: [LOCAL, MINI], codexUsage: { local: providerGroupCodexUsageSnapshot({
      appServerBuckets: { codex: bucket(native) }, webSnapshot: bucket(web),
    })! } });
    h.bindings.set('s1', { providerId: 'anthropic', memberKey: 'local', at: 1_000_000 });
    await h.service.beforeSend('s1');
    expect(h.row.agentDeviceId).toBe(device);
  });

  it('only moves before sending when the cooldown covers this task’s model', async () => {
    const h = harness({ row: { sdkSessionId: 'native' } });
    h.bindings.set('s1', { providerId: 'anthropic', memberKey: 'local', at: 1 });
    h.router.markCooling('anthropic', 'local', 2_000_000, 'claude-fable-5');
    await h.service.beforeSend('s1');
    expect(h.deps.switchAgentLocation).not.toHaveBeenCalled();
    h.router.markCooling('anthropic', 'local', 2_000_000, MODEL);
    await h.service.beforeSend('s1');
    expect(h.bindings.get('s1')?.memberKey).toBe(MINI.key);
  });

  it('moves a task off a computer that is cooling down', async () => {
    const h = harness({ row: { sdkSessionId: 'native' } });
    h.bindings.set('s1', { providerId: 'anthropic', memberKey: 'local', at: 1 });
    h.router.markCooling('anthropic', 'local', 2_000_000);
    await h.service.beforeSend('s1');
    expect(h.bindings.get('s1')?.memberKey).toBe(MINI.key);
  });

  it('leaves tasks alone when their computer is fine, paused, running, or not grouped', async () => {
    const fine = harness({ row: { sdkSessionId: 'native' } });
    fine.bindings.set('s1', { providerId: 'anthropic', memberKey: 'local', at: 1 });
    await fine.service.beforeSend('s1');
    expect(fine.deps.switchAgentLocation).not.toHaveBeenCalled();

    const paused = harness({ members: [{ ...LOCAL, paused: true }, MINI] });
    paused.bindings.set('s1', { providerId: 'anthropic', memberKey: 'local', at: 1 });
    await paused.service.beforeSend('s1');
    expect(paused.deps.switchAgentLocation).not.toHaveBeenCalled();

    const running = harness({ offline: ['local'] });
    running.bindings.set('s1', { providerId: 'anthropic', memberKey: 'local', at: 1 });
    running.deps.isTurnRunning.mockReturnValue(true);
    await running.service.beforeSend('s1');
    expect(running.deps.switchAgentLocation).not.toHaveBeenCalled();

    const loose = harness({ offline: ['local'] });
    await loose.service.beforeSend('s1');
    expect(loose.deps.readSessionRow).not.toHaveBeenCalled();
  });

  it('still recovers an own task when the local member is paused for incoming tasks', async () => {
    const h = harness({ members: [{ ...LOCAL, paused: true }, MINI], row: { sdkSessionId: 'native' } });
    h.bindings.set('s1', { providerId: 'anthropic', memberKey: 'local', at: 1 });
    h.router.markCooling('anthropic', 'local', 2_000_000);
    await h.service.beforeSend('s1');
    expect(h.bindings.get('s1')?.memberKey).toBe(MINI.key);
    expect(h.deps.switchAgentLocation).toHaveBeenCalledTimes(1);
  });

  it.each(['paused', 'removed'] as const)('moves or blocks an existing task before send when its non-local member is %s', async (state) => {
    const members = state === 'paused' ? [LOCAL, { ...MINI, paused: true }] : [LOCAL];
    const h = harness({
      members,
      row: { agentDeviceId: 'mini', providerId: MINI.providerId, sdkSessionId: 'native' },
    });
    h.bindings.set('s1', { providerId: 'anthropic', memberKey: MINI.key, at: 1 });
    await h.service.beforeSend('s1');
    expect(h.bindings.get('s1')?.memberKey).toBe(LOCAL.key);
    expect(h.deps.switchAgentLocation).toHaveBeenCalledTimes(1);

    const blocked = harness({
      members,
      offline: ['local'],
      row: { agentDeviceId: 'mini', providerId: MINI.providerId, sdkSessionId: 'native' },
    });
    blocked.bindings.set('s1', { providerId: 'anthropic', memberKey: MINI.key, at: 1 });
    await expect(blocked.service.beforeSend('s1')).rejects.toThrow('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE]');
    expect(blocked.deps.switchAgentLocation).not.toHaveBeenCalled();
    expect(blocked.bindings.get('s1')?.memberKey).toBe(MINI.key);
    await expect(blocked.service.beforeSend('s1')).rejects.toThrow('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE]');

    const manual = harness({
      members,
      autoSwitch: false,
      row: { agentDeviceId: 'mini', providerId: MINI.providerId, sdkSessionId: 'native' },
    });
    manual.bindings.set('s1', { providerId: 'anthropic', memberKey: MINI.key, at: 1 });
    await expect(manual.service.beforeSend('s1')).rejects.toThrow('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE]');
    expect(manual.deps.switchAgentLocation).not.toHaveBeenCalled();
  });

  it('keeps the binding when the move fails for a reason that is not about the target, so the send reports it', async () => {
    const h = harness({ offline: ['local'] });
    h.bindings.set('s1', { providerId: 'anthropic', memberKey: 'local', at: 1 });
    h.deps.switchAgentLocation.mockRejectedValueOnce(new Error('[SESSION_RUNNING] busy'));
    await h.service.beforeSend('s1');
    expect(h.bindings.get('s1')?.memberKey).toBe('local');
    expect(h.deps.switchAgentLocation).toHaveBeenCalledTimes(1);
  });

  it('tries the next computer when the move fails because of the target (default: switch)', async () => {
    const h = harness({ offline: ['local'] });
    h.bindings.set('s1', { providerId: 'anthropic', memberKey: 'local', at: 1 });
    h.deps.switchAgentLocation.mockRejectedValueOnce(new Error('spawn ENOENT'));
    await h.service.beforeSend('s1');
    expect(h.deps.switchAgentLocation).toHaveBeenCalledTimes(2);
    expect(h.bindings.get('s1')?.memberKey).not.toBe('local');
  });
});

describe('switching accounts between messages to balance quota', () => {
  const paceUsage = (updatedAt: number): Record<string, ClaudeSubscriptionUsageSnapshot> => ({
    local: { updatedAt, fiveHour: { utilization: 0, resetsAt: 3_000 }, sevenDay: { utilization: 10, resetsAt: 600_000 } },
    [MINI.key]: { updatedAt, fiveHour: { utilization: 0, resetsAt: 3_000 }, sevenDay: { utilization: 20, resetsAt: 87_400 } },
  });
  function paced() {
    const usage = paceUsage(1_000_000);
    const h = harness({ members: [LOCAL, MINI], usage, strategy: 'expiring' });
    h.bindings.set('s1', { providerId: 'anthropic', memberKey: 'local', at: 1_000_000 });
    return { ...h, usage };
  }

  it('waits for the prompt cache to expire before suggesting a quota move', async () => {
    const h = paced();
    h.row.lastTurnEndedAt = h.deps.now() - 70_000;
    expect(await h.service.rebalanceSuggestion('s1')).toBeNull();
    h.row.lastTurnEndedAt = h.deps.now() - 5 * 60_000;
    expect(await h.service.rebalanceSuggestion('s1')).toMatchObject({ kind: 'auto', memberKey: MINI.key });
  });

  it('discards an accepted quota move when a turn has just warmed the cache', async () => {
    const h = paced();
    expect(await h.service.rebalanceDecision('s1', MINI.key, false, 'message-a')).toBe(true);
    h.row.lastTurnEndedAt = h.deps.now();
    await h.service.beforeSend('s1', { clientId: 'message-a' });
    expect(h.deps.switchAgentLocation).not.toHaveBeenCalled();
    expect(h.deps.writeBinding).not.toHaveBeenCalled();
    expect(h.bindings.get('s1')?.memberKey).toBe(LOCAL.key);
  });

  it('still fails over from an exhausted account with a warm prompt cache', async () => {
    const h = paced();
    h.row.lastTurnEndedAt = h.deps.now() - 70_000;
    h.usage.local.fiveHour = { utilization: 100, resetsAt: 3_000 };
    await h.service.beforeSend('s1', { clientId: 'message-a' });
    expect(h.row.agentDeviceId).toBe('mini');
    expect(h.bindings.get('s1')?.memberKey).toBe(MINI.key);
  });

  it('does not suggest moving for quota unless the group picks by expiring quota', async () => {
    const h = harness({ members: [LOCAL, MINI], usage: paceUsage(1_000_000), strategy: 'order' });
    h.bindings.set('s1', { providerId: 'anthropic', memberKey: 'local', at: 1_000_000 });
    expect(await h.service.rebalanceSuggestion('s1')).toBeNull();
  })

  it('balances quota between two independent connections on the same computer', async () => {
    const second = member('device', 'mini', 'anthropic-second');
    const usage = paceUsage(1_000_000);
    const h = harness({ members: [MINI, second], strategy: 'expiring',
      row: { agentDeviceId: 'mini', providerId: MINI.providerId, sdkSessionId: 'native' },
      usage: { [MINI.key]: usage.local, [second.key]: usage[MINI.key] },
    });
    h.bindings.set('s1', { providerId: 'anthropic', memberKey: MINI.key, at: 1 });
    expect(await h.service.rebalanceSuggestion('s1')).toMatchObject({ memberKey: second.key });
    expect(await h.service.rebalanceDecision('s1', second.key, false, 'message-a')).toBe(true);
    await h.service.beforeSend('s1', { clientId: 'message-a' });
    expect(h.row).toMatchObject({ agentDeviceId: 'mini', providerId: second.providerId });
    expect(h.bindings.get('s1')?.memberKey).toBe(second.key);
  });

  const backup = member('device', 'backup', 'anthropic-backup');
  function remotePaced(stale: string[]) {
    const usage = paceUsage(1_000_000);
    const h = harness({ members: [MINI, backup, LOCAL], stale, strategy: 'expiring',
      row: { agentDeviceId: 'mini', providerId: MINI.providerId, sdkSessionId: 'native' },
      usage: { [MINI.key]: usage.local, [backup.key]: usage[MINI.key] },
    });
    h.bindings.set('s1', { providerId: 'anthropic', memberKey: MINI.key, at: 1 });
    return h;
  }

  it.each([MINI.key, backup.key])('does not propose balancing with a stale member: %s', async key => {
    const stale = [key];
    const h = remotePaced(stale);
    expect(await h.service.rebalanceSuggestion('s1')).toBeNull();
    stale.length = 0;
    expect(await h.service.rebalanceSuggestion('s1')).toMatchObject({ memberKey: backup.key });
  });

  it.each([MINI.key, backup.key])('rechecks stale evidence after a balancing suggestion was accepted: %s', async key => {
    const stale: string[] = [];
    const h = remotePaced(stale);
    expect(await h.service.rebalanceSuggestion('s1')).toMatchObject({ memberKey: backup.key });
    expect(await h.service.rebalanceDecision('s1', backup.key, false, 'message-a')).toBe(true);
    stale.push(key);
    await h.service.beforeSend('s1', { clientId: 'message-a' });
    expect(h.deps.switchAgentLocation).not.toHaveBeenCalled();
    expect(h.row.agentDeviceId).toBe('mini');
  });

  it('automatically offers native relocation and binds the move to the next user message', async () => {
    const h = paced();
    expect(await h.service.rebalanceSuggestion('s1')).toMatchObject({
      kind: 'auto',
      memberKey: MINI.key,
      quota: { usedPercent: 20, resetAtMs: 87_400_000 },
    });
    await h.service.beforeSend('s1', { clientId: 'message-a' });
    expect(h.deps.switchAgentLocation).not.toHaveBeenCalled();

    expect(await h.service.rebalanceDecision('s1', MINI.key, false, 'message-a')).toBe(true);
    const progress = vi.fn();
    await h.service.beforeSend('s1', { progress, clientId: 'message-a' });
    expect(progress).toHaveBeenCalledWith('switching');
    expect(h.deps.switchAgentLocation).toHaveBeenCalledWith(
      's1',
      { agentKind: 'claude-code', model: MODEL, providerId: MINI.providerId, agentDeviceId: 'mini' },
      { beforeSend: true, isCurrent: expect.any(Function), reason: 'quota-rebalance' },
    );
    expect(h.bindings.get('s1')?.memberKey).toBe(MINI.key);
    await h.service.beforeSend('s1', { clientId: 'message-a' });
    expect(h.deps.switchAgentLocation).toHaveBeenCalledTimes(1);
    expect(await h.service.rebalanceSuggestion('s1')).toBeNull();
  });

  it('keeps a scheduled message on the current account and saves the confirmation for the user’s own message', async () => {
    const h = paced();
    await h.service.rebalanceDecision('s1', MINI.key, false, 'message-a');
    await h.service.beforeSend('s1', { scheduled: true });
    expect(h.deps.switchAgentLocation).not.toHaveBeenCalled();
    await h.service.beforeSend('s1', { clientId: 'message-a' });
    expect(h.bindings.get('s1')?.memberKey).toBe(MINI.key);
  });

  it.each(['full', 'tight', 'unknown', 'less-urgent'] as const)('keeps the current account when the proposed target becomes %s', async (state) => {
    const h = paced();
    expect(await h.service.rebalanceSuggestion('s1')).toMatchObject({ memberKey: MINI.key });
    if (state === 'full') {
      for (let i = 0; i < MINI.limit; i++) {
        await h.router.pick({ providerId: 'anthropic', agentKind: 'claude-code', model: MODEL,
          exclude: new Set(['local']), reserveFor: `other-${i}` });
      }
    } else if (state === 'tight') {
      h.usage[MINI.key].fiveHour = { utilization: 90, resetsAt: 11_800 };
    } else if (state === 'less-urgent') {
      h.usage[MINI.key].sevenDay = { utilization: 20, resetsAt: 600_000 };
    } else {
      delete h.usage[MINI.key];
    }
    await h.service.rebalanceDecision('s1', MINI.key, false, 'message-a');
    await h.service.beforeSend('s1', { clientId: 'message-a' });
    expect(h.deps.switchAgentLocation).not.toHaveBeenCalled();
    expect(h.bindings.get('s1')?.memberKey).toBe('local');
  });

  it('does not offer while a reply is running and drops a confirmation whose message was never sent', async () => {
    const h = paced();
    h.deps.isTurnRunning.mockReturnValue(true);
    expect(await h.service.rebalanceSuggestion('s1')).toBeNull();
    h.deps.isTurnRunning.mockReturnValue(false);

    await h.service.rebalanceDecision('s1', MINI.key, false, 'message-a');
    h.advance(PROVIDER_GROUP_REBALANCE_ACCEPT_TTL_MS + 1);
    await h.service.beforeSend('s1', { clientId: 'message-a' });
    expect(h.deps.switchAgentLocation).not.toHaveBeenCalled();
    expect(await h.service.rebalanceDecision('s1', 'device:elsewhere:anthropic', false)).toBe(false);
  });

  it('remembers “switch automatically” for that task only', async () => {
    const h = paced();
    h.bindings.set('s2', { providerId: 'anthropic', memberKey: 'local', at: 1_000_000 });
    await h.service.rebalanceDecision('s1', MINI.key, true, 'message-a');
    expect(h.deps.writeAutoRebalance).toHaveBeenCalledWith('s1');
    expect(await h.service.rebalanceSuggestion('s1')).toMatchObject({ kind: 'auto', memberKey: MINI.key });
    expect(await h.service.rebalanceSuggestion('s2')).toMatchObject({ kind: 'auto', memberKey: MINI.key });
  });

  it('disables quota balancing for this task, rejects stale approvals, and can restore the default', async () => {
    const h = paced();
    h.bindings.set('s2', { providerId: 'anthropic', memberKey: 'local', at: 1_000_000 });
    await h.service.rebalanceDecision('s1', MINI.key, true, 'message-a');
    expect(await h.service.rebalancePreference('s1', false)).toBe(true);
    expect(await h.service.rebalanceSuggestion('s1')).toBeNull();
    expect(await h.service.rebalanceSuggestion('s2')).toMatchObject({ kind: 'auto' });
    expect(await h.service.rebalanceDecision('s1', MINI.key, true, 'message-b')).toBe(false);
    await h.service.beforeSend('s1', { clientId: 'message-a' });
    expect(h.deps.switchAgentLocation).not.toHaveBeenCalled();
    expect(await h.service.rebalancePreference('s1', true)).toBe(true);
    expect(await h.service.rebalanceSuggestion('s1')).toMatchObject({ kind: 'auto' });
  });

  it('does not save a preference after the task has moved outside its cached group', async () => {
    const h = paced();
    expect(await h.service.rebalanceSuggestion('s1')).not.toBeNull();
    h.row.agentDeviceId = 'outside-group';
    expect(await h.service.rebalancePreference('s1', false)).toBe(false);
    expect(h.deps.writeRebalanceEnabled).not.toHaveBeenCalled();
  });

  it('keeps fault recovery after disabling quota balancing and reports preference write failure', async () => {
    const h = paced();
    h.deps.writeRebalanceEnabled.mockRejectedValueOnce(new Error('disk full'));
    await expect(h.service.rebalancePreference('s1', false)).rejects.toThrow('disk full');
    expect(await h.service.rebalanceSuggestion('s1')).not.toBeNull();
    await h.service.rebalancePreference('s1', false);
    h.usage.local.sevenDay = { utilization: 100, resetsAt: 600_000 };
    await h.service.beforeSend('s1', { clientId: 'message-a' });
    expect(h.bindings.get('s1')?.memberKey).toBe(MINI.key);
  });

  it('consumes a confirmation only for the message whose client id was confirmed', async () => {
    const h = paced();
    expect(await h.service.rebalanceDecision('s1', MINI.key, true)).toBe(false);
    expect(h.deps.writeAutoRebalance).not.toHaveBeenCalled();
    await h.service.rebalanceDecision('s1', MINI.key, false, 'message-a');
    await h.service.beforeSend('s1', { clientId: 'message-b' });
    expect(h.deps.switchAgentLocation).not.toHaveBeenCalled();
    await h.service.beforeSend('s1', { clientId: 'message-a' });
    expect(h.deps.switchAgentLocation).toHaveBeenCalledTimes(1);
  });

  it('sends on the current account when the move fails and stops offering that account for a while', async () => {
    const h = paced();
    h.deps.switchAgentLocation.mockRejectedValueOnce(new Error('handoff failed'));
    await h.service.rebalanceDecision('s1', MINI.key, false, 'message-a');
    await h.service.beforeSend('s1', { clientId: 'message-a' });
    expect(h.deps.switchAgentLocation).toHaveBeenCalledTimes(1);
    expect(h.bindings.get('s1')?.memberKey).toBe('local');
    expect(await h.service.rebalanceSuggestion('s1')).toBeNull();

    h.advance(PROVIDER_GROUP_REBALANCE_BACKOFF_MS + 1);
    Object.assign(h.usage, paceUsage(1_000_000 + PROVIDER_GROUP_REBALANCE_BACKOFF_MS + 1));
    expect(await h.service.rebalanceSuggestion('s1')).toMatchObject({ memberKey: MINI.key });
  });
});

describe('onTurnError — one decision for every failure (failurePolicy)', () => {
  it('keeps the current route and surfaces a gateway budget rejection', async () => {
    const h = harness();
    h.bindings.set('s1', { providerId: 'anthropic', memberKey: 'local', at: 1 });
    const signals = { errorStatus: 429, message: '{"error":{"type":"budget_exceeded","code":"429","budget":{"scope":"user"}}}' };
    expect(h.service.mayHandleTurnError('s1', signals)).toBe(false);
    await h.service.onTurnError('s1', signals, 7);
    expect(h.deps.switchAgentLocation).not.toHaveBeenCalled();
    expect(h.deps.continueSession).not.toHaveBeenCalled();
    expect(h.deps.fallback).toHaveBeenCalledTimes(1);
  });

  it('returns an explicit shared-provider scope refusal without relocating or continuing', async () => {
    const h = harness();
    h.bindings.set('s1', { providerId: 'anthropic', memberKey: 'local', at: 1 });
    const signals = { message: 'unexpected status 403 Forbidden: [SHARED_PROVIDER_SCOPE_DENIED] This request is outside the provider shared with you.', errorStatus: 403 };
    await h.service.onTurnError('s1', signals, 7);
    expect(h.deps.switchAgentLocation).not.toHaveBeenCalled();
    expect(h.deps.continueSession).not.toHaveBeenCalled();
    expect(h.deps.fallback).toHaveBeenCalledTimes(1);
    expect(h.bindings.get('s1')?.memberKey).toBe('local');
    expect(h.router.coolingUntil('anthropic', 'local')).toBeNull();
  });

  it('continues on a healthy member after an ambiguous legacy model refusal', async () => {
    const h = harness();
    h.bindings.set('s1', { providerId: 'anthropic', memberKey: 'local', at: 1 });
    await h.service.onTurnError('s1', {
      message: 'unexpected status 403 Forbidden: This request is outside the provider shared with you.', errorStatus: 403,
    }, 7);
    expect(h.bindings.get('s1')?.memberKey).toBe(MINI.key);
    expect(h.deps.switchAgentLocation).toHaveBeenCalledTimes(1);
    expect(h.deps.continueSession).toHaveBeenCalledTimes(1);
    expect(h.deps.fallback).not.toHaveBeenCalled();
    expect(h.router.coolingUntil('anthropic', 'local')).toBeNull();
  });

  it('switches when the agent there ends mid-turn without a terminal event (default: switch), without cooling it', async () => {
    const h = harness();
    h.bindings.set('s1', { providerId: 'anthropic', memberKey: 'local', at: 1 });
    await h.service.onTurnError('s1', {
      message: 'Session event loop stopped unexpectedly without a terminal event',
      reason: 'session_event_loop_crashed',
    }, 7);
    expect(h.deps.switchAgentLocation).toHaveBeenCalledTimes(1);
    expect(h.deps.continueSession).toHaveBeenCalledWith('s1', 99, expect.objectContaining({
      agentSwitch: expect.objectContaining({ cause: 'failed' }),
    }));
    expect(h.router.coolingUntil('anthropic', 'local')).toBeNull();
  });

  it('does not switch when this computer closed the running session itself', async () => {
    const h = harness();
    h.bindings.set('s1', { providerId: 'anthropic', memberKey: 'local', at: 1 });
    await h.service.onTurnError('s1', {
      message: 'Session closed before the current turn delivered a terminal event',
      reason: 'session_event_loop_crashed',
    }, 7);
    expect(h.deps.switchAgentLocation).not.toHaveBeenCalled();
    expect(h.deps.fallback).toHaveBeenCalledTimes(1);
  });

  it('writes one decision line per failure with codes only', async () => {
    const h = harness();
    h.bindings.set('s1', { providerId: 'anthropic', memberKey: 'local', at: 1 });
    await h.service.onTurnError('s1', { message: '[REMOTE_AGENT_BUSY] private details', errorStatus: 503 }, 7);
    const decision = (h.deps.log.info.mock.calls as unknown[][]).find((call) => call[0] === 'provider group: failure decision');
    expect(decision?.[1]).toMatchObject({ sessionId: 's1', phase: 'run', action: 'switch', cause: 'unavailable', code: 'REMOTE_AGENT_BUSY' });
    expect(JSON.stringify(decision)).not.toContain('private details');
  });
});

describe('onTurnError for a shared user (the sharer’s group picks the computer)', () => {
  const SHARE_ROUTE = 'share:share-from-alice';

  function guestHarness() {
    let clock = 5_000;
    const guestSwitch = createProviderGroupGuestSwitch(() => clock);
    const h = harness({ row: { agentDeviceId: SHARE_ROUTE, providerId: 'alice-anthropic' } });
    const service = createProviderGroupService({ ...h.deps, guestSwitch });
    return { ...h, service, guestSwitch, tick: (ms: number) => { clock += ms; } };
  }

  it.each(SWITCH_FAILURES)('hands off and reopens with the token after $cause', async ({ cause, signals }) => {
    const h = guestHarness();
    h.guestSwitch.offer('s1', 'token-aaaaaaaaaaaaaaaa');
    expect(h.service.mayHandleTurnError('s1', signals)).toBe(true);
    h.service.onTurnError('s1', signals, 7);
    await flush();
    expect(h.deps.switchAgentLocation).toHaveBeenCalledWith('s1', {
      agentKind: 'claude-code',
      model: MODEL,
      providerId: 'alice-anthropic',
      agentDeviceId: SHARE_ROUTE,
    }, { isCurrent: expect.any(Function), relocate: true, recoveryToken: 7 });
    expect(h.guestSwitch.takeForOpen('s1')).toBe('token-aaaaaaaaaaaaaaaa');
    expect(h.deps.continueSession).toHaveBeenCalledWith('s1', 99, expect.objectContaining({
      groupSwitch: { cause },
    }));
    const info = (h.deps.continueSession.mock.calls[0] as unknown[])[2] as Record<string, unknown>;
    expect(info).not.toHaveProperty('agentSwitch');
    expect(h.deps.fallback).not.toHaveBeenCalled();
    expect(h.bindings.size).toBe(0);
  });

  it('keeps the retry entry when the session closes while the task record is read (#5880)', async () => {
    const h = guestHarness();
    h.guestSwitch.offer('s1', 'token-aaaaaaaaaaaaaaaa');
    h.deps.readSessionRow.mockImplementation(async () => {
      h.deps.leaseRecovery.mockReturnValue(null);
      return h.row;
    });
    h.service.onTurnError('s1', { sdkError: 'rate_limit' }, 7);
    await flush();
    expect(h.deps.switchAgentLocation).toHaveBeenCalledTimes(1);
    expect(h.deps.continueSession).toHaveBeenCalledTimes(1);
    expect(h.deps.fallback).not.toHaveBeenCalled();
  });

  it('drops the claimed token when the error stopped being current while the task record was read', async () => {
    const h = guestHarness();
    h.guestSwitch.offer('s1', 'token-aaaaaaaaaaaaaaaa');
    h.deps.readSessionRow.mockImplementation(async () => {
      h.deps.isLeaseCurrent.mockReturnValue(false);
      return h.row;
    });
    h.service.onTurnError('s1', { sdkError: 'rate_limit' }, 7);
    await flush();
    expect(h.deps.switchAgentLocation).not.toHaveBeenCalled();
    expect(h.deps.continueSession).not.toHaveBeenCalled();
    expect(h.deps.fallback).not.toHaveBeenCalled();
    expect(h.guestSwitch.takeForOpen('s1')).toBeUndefined();
  });

  it('leaves the error to the existing handling without a token from the group computer', async () => {
    const h = guestHarness();
    h.service.onTurnError('s1', { message: '[REMOTE_AGENT_SHARE_PAUSED] paused' }, 3);
    await flush();
    expect(h.deps.switchAgentLocation).not.toHaveBeenCalled();
    expect(h.deps.fallback).toHaveBeenCalledWith('s1', { message: '[REMOTE_AGENT_SHARE_PAUSED] paused' }, 3);
  });

  it('requests an O-issued switch for a live direct executor failure', async () => {
    const h = guestHarness();
    const direct = { ownerRoute: SHARE_ROUTE, requestSwitch: vi.fn(async () => 'token-direct-aaaaaaaaaaaa') };
    const service = createProviderGroupService({ ...h.deps, guestSwitch: h.guestSwitch,
      directGuestSession: () => direct });
    const signals = { message: '[REMOTE_AGENT_UNAVAILABLE] executor disconnected' };
    expect(service.mayHandleTurnError('s1', signals)).toBe(true);
    await service.onTurnError('s1', signals, 7);
    expect(direct.requestSwitch).toHaveBeenCalledTimes(1);
    expect(h.guestSwitch.takeForOpen('s1')).toBe('token-direct-aaaaaaaaaaaa');
    expect(h.deps.switchAgentLocation).toHaveBeenCalledTimes(1);
  });

  it('hands the direct error back when O declines the switch', async () => {
    const h = guestHarness();
    const service = createProviderGroupService({ ...h.deps, guestSwitch: h.guestSwitch,
      directGuestSession: () => ({ ownerRoute: SHARE_ROUTE, requestSwitch: async () => undefined }) });
    const signals = { message: '[REMOTE_AGENT_UNAVAILABLE] executor disconnected' };
    await service.onTurnError('s1', signals, 7);
    expect(h.deps.switchAgentLocation).not.toHaveBeenCalled();
    expect(h.deps.fallback).toHaveBeenCalledTimes(1);
  });

  it.each(['before-lookup', 'during-request', 'input-cancelled', 'grant-replaced', 'no-grant'] as const)(
    'fences direct quota recovery across runtime close: %s', async mode => {
      const h = guestHarness();
      let grantCurrent = true;
      const requestSwitch = vi.fn(async () => {
        live = null;
        if (mode === 'input-cancelled') h.deps.isLeaseCurrent.mockReturnValue(false);
        if (mode === 'grant-replaced') grantCurrent = false;
        return 'token-direct-aaaaaaaaaaaa';
      });
      const direct = { ownerRoute: SHARE_ROUTE, requestSwitch,
        captureRecovery: () => mode === 'no-grant' ? null : ({
          ownerRoute: SHARE_ROUTE, requestSwitch, isCurrent: () => grantCurrent,
        }) };
      let live: typeof direct | null = direct;
      if (mode === 'before-lookup') h.deps.isFailoverEligible.mockImplementation(async () => {
        live = null;
        return true;
      });
      const service = createProviderGroupService({ ...h.deps, guestSwitch: h.guestSwitch,
        directGuestSession: () => live });
      await service.onTurnError('s1', { message: 'You have hit your usage limit' }, 7);
      const recovered = mode === 'before-lookup' || mode === 'during-request';
      expect(requestSwitch).toHaveBeenCalledTimes(mode === 'no-grant' ? 0 : 1);
      expect(h.deps.switchAgentLocation).toHaveBeenCalledTimes(recovered ? 1 : 0);
      expect(h.deps.continueSession).toHaveBeenCalledTimes(recovered ? 1 : 0);
      expect(h.guestSwitch.takeForOpen('s1')).toBe(recovered ? 'token-direct-aaaaaaaaaaaa' : undefined);
    },
  );

  it.each(['expired-wait', 'gate-expired', 'own-close', 'user-takeover', 'missing-grant-with-offer'] as const)(
    'keeps direct authorization until relocation admission: %s', async mode => {
      const h = guestHarness();
      let clock = 0, grantActive = true;
      const mutations: string[] = [];
      const validity: boolean[] = [];
      const direct = { ownerRoute: SHARE_ROUTE,
        requestSwitch: vi.fn(async () => 'token-direct-aaaaaaaaaaaa'),
        captureRecovery: () => mode === 'missing-grant-with-offer' ? null : ({
          ownerRoute: SHARE_ROUTE, requestSwitch: async () => direct.requestSwitch(),
          isCurrent: () => grantActive && clock < 10,
        }),
      };
      const move = vi.fn<ProviderGroupServiceDeps['switchAgentLocation']>(async (_id, _route, options) => {
        await Promise.resolve();
        if (mode === 'expired-wait') clock = 11;
        validity.push(options?.isCurrent?.() === true);
        if (!validity.at(-1)) throw new Error(PROVIDER_GROUP_SUPERSEDED_ERROR);
        if (mode === 'gate-expired') clock = 11;
        options?.onRelocationMutationStart?.();
        mutations.push('close');
        grantActive = false;
        if (mode === 'user-takeover') h.deps.isLeaseCurrent.mockReturnValue(false);
        validity.push(options?.isCurrent?.() === true);
        if (!validity.at(-1)) throw new Error(PROVIDER_GROUP_SUPERSEDED_ERROR);
        mutations.push('db');
      });
      if (mode === 'missing-grant-with-offer') h.guestSwitch.offer('s1', 'token-direct-aaaaaaaaaaaa');
      const service = createProviderGroupService({ ...h.deps, guestSwitch: h.guestSwitch,
        directGuestSession: () => direct, switchAgentLocation: move });
      await service.onTurnError('s1', { message: 'You have hit your usage limit' }, 7);
      expect(validity).toEqual(mode === 'own-close' ? [true, true] : mode === 'user-takeover' ? [true, false]
        : mode === 'expired-wait' ? [false] : mode === 'gate-expired' ? [true] : []);
      expect(mutations).toEqual(mode === 'own-close' ? ['close', 'db'] : mode === 'user-takeover' ? ['close'] : []);
      expect(h.deps.continueSession).toHaveBeenCalledTimes(mode === 'own-close' ? 1 : 0);
      expect(h.guestSwitch.takeForOpen('s1')).toBe(mode === 'own-close' ? 'token-direct-aaaaaaaaaaaa' : undefined);
      expect(h.deps.fallback).toHaveBeenCalledTimes(['expired-wait', 'gate-expired', 'missing-grant-with-offer'].includes(mode) ? 1 : 0);
    },
  );

  it.each(['none', 'stale', 'current'] as const)(
    'prepares a quota reopen without probing the direct Host (%s offer)', async mode => {
      const h = guestHarness();
      const requestSwitch = vi.fn(async () => 'token-direct-aaaaaaaaaaaa');
      const service = createProviderGroupService({ ...h.deps, guestSwitch: h.guestSwitch,
        directGuestSession: () => ({
          ownerRoute: SHARE_ROUTE, requestSwitch,
          captureRecovery: () => ({ ownerRoute: SHARE_ROUTE, requestSwitch, isCurrent: () => true }),
        }),
      });
      if (mode !== 'none') h.guestSwitch.offer('s1', 'token-aaaaaaaaaaaaaaaa');
      if (mode === 'stale') h.tick(PROVIDER_GROUP_SWITCH_OFFER_TTL_MS + 1);

      const recovery = await service.prepareGuestStartSwitch('s1', { offerOnly: true });
      try {
        expect(recovery?.isCurrent() ?? false).toBe(mode === 'current');
        expect(h.guestSwitch.takeForOpen('s1')).toBe(mode === 'current' ? 'token-aaaaaaaaaaaaaaaa' : undefined);
        expect(requestSwitch).not.toHaveBeenCalled();
      } finally {
        recovery?.dispose();
      }
    },
  );

  it('ignores a stale token, a token the user already took over from, and failures any computer would hit', async () => {
    const stale = guestHarness();
    stale.guestSwitch.offer('s1', 'token-aaaaaaaaaaaaaaaa');
    stale.tick(PROVIDER_GROUP_SWITCH_OFFER_TTL_MS + 1);
    stale.service.onTurnError('s1', { sdkError: 'rate_limit' }, 1);
    await flush();
    expect(stale.deps.switchAgentLocation).not.toHaveBeenCalled();
    expect(stale.deps.fallback).toHaveBeenCalledTimes(1);

    const tookOver = guestHarness();
    tookOver.guestSwitch.offer('s1', 'token-aaaaaaaaaaaaaaaa');
    tookOver.service.noteUserAction('s1');
    tookOver.service.onTurnError('s1', { sdkError: 'rate_limit' }, 1);
    await flush();
    expect(tookOver.deps.switchAgentLocation).not.toHaveBeenCalled();

    const sameEverywhere = guestHarness();
    sameEverywhere.guestSwitch.offer('s1', 'token-aaaaaaaaaaaaaaaa');
    sameEverywhere.service.onTurnError('s1', { message: 'prompt is too long', sdkError: 'invalid_request' }, 1);
    await flush();
    expect(sameEverywhere.deps.switchAgentLocation).not.toHaveBeenCalled();
    expect(sameEverywhere.deps.fallback).toHaveBeenCalledTimes(1);
  });

  it('drops the token and hands back when the handoff does not go through', async () => {
    const h = guestHarness();
    h.guestSwitch.offer('s1', 'token-aaaaaaaaaaaaaaaa');
    h.deps.switchAgentLocation.mockRejectedValueOnce(new Error('[REMOTE_AGENT_SHARE_PAUSED] paused'));
    h.service.onTurnError('s1', { sdkError: 'rate_limit' }, 4);
    await flush();
    expect(h.guestSwitch.takeForOpen('s1')).toBeUndefined();
    expect(h.deps.continueSession).not.toHaveBeenCalled();
    expect(h.deps.fallback).toHaveBeenCalledWith('s1', { sdkError: 'rate_limit' }, 4);
  });

  it('lets a failed reopen claim the token so the group computer picks another computer for the fresh start', () => {
    const none = guestHarness();
    expect(none.service.claimGuestStartSwitch('s1')).toBe(false);

    const h = guestHarness();
    h.guestSwitch.offer('s1', 'token-aaaaaaaaaaaaaaaa');
    expect(h.service.claimGuestStartSwitch('s1')).toBe(true);
    expect(h.guestSwitch.takeForOpen('s1')).toBe('token-aaaaaaaaaaaaaaaa');
    expect(h.service.claimGuestStartSwitch('s1')).toBe(false);

    const tookOver = guestHarness();
    tookOver.guestSwitch.offer('s1', 'token-aaaaaaaaaaaaaaaa');
    tookOver.service.noteUserAction('s1');
    expect(tookOver.service.claimGuestStartSwitch('s1')).toBe(false);
  });
});

describe('no error while switching (mayHandleTurnError + hooks)', () => {
  const LIMIT = { sdkError: 'rate_limit' };

  it.each(SWITCH_FAILURES)('predicts a switch only for a group that can move after $cause', ({ signals }) => {
    const h = harness();
    expect(h.service.mayHandleTurnError('s1', signals)).toBe(false);
    h.bindings.set('s1', { providerId: 'anthropic', memberKey: 'local', at: 1 });
    expect(h.service.mayHandleTurnError('s1', signals)).toBe(true);
    expect(h.service.mayHandleTurnError('s1', { message: 'prompt is too long', sdkError: 'invalid_request' })).toBe(false);

    const off = harness({ autoSwitch: false });
    off.bindings.set('s1', { providerId: 'anthropic', memberKey: 'local', at: 1 });
    expect(off.service.mayHandleTurnError('s1', signals)).toBe(false);

    const alone = harness({ members: [LOCAL] });
    alone.bindings.set('s1', { providerId: 'anthropic', memberKey: 'local', at: 1 });
    expect(alone.service.mayHandleTurnError('s1', signals)).toBe(false);
  });

  it.each(SWITCH_FAILURES)('requires a fresh token from the group computer after $cause', ({ signals }) => {
    let clock = 0;
    const guestSwitch = createProviderGroupGuestSwitch(() => clock);
    const h = harness({ row: { agentDeviceId: 'share:share-from-alice', providerId: 'alice-anthropic' } });
    const service = createProviderGroupService({ ...h.deps, guestSwitch });
    expect(service.mayHandleTurnError('s1', signals)).toBe(false);
    guestSwitch.offer('s1', 'token-aaaaaaaaaaaaaaaa');
    expect(service.mayHandleTurnError('s1', signals)).toBe(true);
    expect(guestSwitch.claim('s1')).toBe(true);
    guestSwitch.offer('s1', 'token-bbbbbbbbbbbbbbbb');
    clock += PROVIDER_GROUP_SWITCH_OFFER_TTL_MS + 1;
    expect(service.mayHandleTurnError('s1', signals)).toBe(false);
  });

  it('reports a successful switch and never hands back', async () => {
    const h = harness();
    h.bindings.set('s1', { providerId: 'anthropic', memberKey: 'local', at: 1 });
    const hooks = { beforeFallback: vi.fn(), resumed: vi.fn() };
    await h.service.onTurnError('s1', LIMIT, 7, hooks);
    expect(hooks.resumed).toHaveBeenCalledTimes(1);
    expect(hooks.beforeFallback).not.toHaveBeenCalled();
    expect(h.deps.fallback).not.toHaveBeenCalled();
  });

  it('tells the caller right before the continuation is handed over (so it stops its give-up timer)', async () => {
    const order: string[] = [];
    const h = harness();
    h.bindings.set('s1', { providerId: 'anthropic', memberKey: 'local', at: 1 });
    h.deps.continueSession.mockImplementationOnce(async () => {
      order.push('continue');
      return 'resumed' as const;
    });
    const hooks = { continuing: vi.fn(() => { order.push('continuing'); }), resumed: vi.fn(() => { order.push('resumed'); }) };
    await h.service.onTurnError('s1', LIMIT, 7, hooks);
    expect(order).toEqual(['continuing', 'continue', 'resumed']);
  });

  it('lets the caller surface the error right before handing back to the existing handling', async () => {
    const order: string[] = [];
    const h = harness({ offline: [MINI.key, STUDIO.key] });
    h.bindings.set('s1', { providerId: 'anthropic', memberKey: 'local', at: 1 });
    h.deps.fallback.mockImplementation(() => { order.push('fallback'); });
    const hooks = { beforeFallback: vi.fn(() => { order.push('surface'); }), resumed: vi.fn() };
    await h.service.onTurnError('s1', LIMIT, 7, hooks);
    expect(order).toEqual(['surface', 'fallback']);
    expect(hooks.resumed).not.toHaveBeenCalled();

    const plain = harness({ row: { providerId: 'openai' } });
    const plainHooks = { beforeFallback: vi.fn(), resumed: vi.fn() };
    await plain.service.onTurnError('s1', LIMIT, 1, plainHooks);
    expect(plainHooks.beforeFallback).toHaveBeenCalledTimes(1);
    expect(plain.deps.fallback).toHaveBeenCalledTimes(1);
  });

  it('does not report success when the continuation did not go through', async () => {
    const h = harness();
    h.bindings.set('s1', { providerId: 'anthropic', memberKey: 'local', at: 1 });
    h.deps.continueSession.mockResolvedValueOnce('no-progress' as never);
    const hooks = { beforeFallback: vi.fn(), resumed: vi.fn() };
    await h.service.onTurnError('s1', LIMIT, 7, hooks);
    expect(hooks.resumed).not.toHaveBeenCalled();
    expect(h.deps.cancelContinue).toHaveBeenCalledWith('s1', 99);
  });
});

describe('using the state the group keeps (2026-10-11)', () => {
  const UNREACHABLE = { message: '[REMOTE_AGENT_DEVICE_UNREACHABLE] unreachable' };

  function onMini() {
    const h = harness({ members: [MINI, LOCAL], row: { agentDeviceId: 'mini', providerId: MINI.providerId } });
    h.bindings.set('s1', { providerId: 'anthropic', memberKey: MINI.key, at: 1 });
    const hooks = { reconnecting: vi.fn(), switching: vi.fn(), resumed: vi.fn(), beforeFallback: vi.fn() };
    return { ...h, hooks };
  }

  it('switches at once when the group state already shows that computer cooling down', async () => {
    const h = onMini();
    h.probe.mockResolvedValue('offline');
    h.router.markCooling('anthropic', MINI.key, 2_000_000);
    await h.service.onTurnError('s1', UNREACHABLE, 7, h.hooks);
    expect(h.deps.sleep).not.toHaveBeenCalled();
    expect(h.hooks.reconnecting).not.toHaveBeenCalled();
    expect(h.deps.switchAgentLocation).toHaveBeenCalledTimes(1);
    expect(h.bindings.get('s1')?.memberKey).toBe('local');
  });

  it('switches at once when that computer has been offline for a while, but still waits for one that just dropped', async () => {
    const long = onMini();
    long.probe.mockResolvedValue('offline');
    long.deps.directory.offlineForMs = vi.fn(async () => PROVIDER_GROUP_RECENT_DROP_MS + 1);
    await long.service.onTurnError('s1', UNREACHABLE, 7, long.hooks);
    expect(long.deps.sleep).not.toHaveBeenCalled();
    expect(long.deps.switchAgentLocation).toHaveBeenCalledTimes(1);

    const just = onMini();
    just.probe.mockResolvedValue('offline');
    just.deps.directory.offlineForMs = vi.fn(async () => 5_000);
    await just.service.onTurnError('s1', UNREACHABLE, 7, just.hooks);
    expect(just.deps.sleep).toHaveBeenCalledTimes(PROVIDER_GROUP_RECONNECT_MAX_ATTEMPTS);
  });

  it('moves a task off a computer that has been offline for a while before sending, without waiting', async () => {
    const h = harness({ offline: [MINI.key], row: { agentDeviceId: 'mini', providerId: 'anthropic-1a2b3c4d', sdkSessionId: 'native' } });
    h.bindings.set('s1', { providerId: 'anthropic', memberKey: MINI.key, at: 1 });
    h.deps.directory.offlineForMs = vi.fn(async () => 60 * 60_000);
    const progress = vi.fn();
    await h.service.beforeSend('s1', { progress });
    expect(h.deps.sleep).not.toHaveBeenCalled();
    expect(progress.mock.calls.map(([state]) => state)).toEqual(['switching']);
    expect(h.deps.switchAgentLocation).toHaveBeenCalledTimes(1);
    expect(h.bindings.get('s1')?.memberKey).not.toBe(MINI.key);
  });

  it('reads the latest group state before trying the next computer, and does not record this computer\'s own problems', async () => {
    const h = harness({ members: [MINI, LOCAL], offline: ['local'] });
    const resolve = vi.spyOn(h.deps.directory, 'resolveMembers');
    const first = await h.service.assignBeforeStart({ sessionId: 's1', agentKind: 'claude-code', model: MODEL });
    expect(first?.member.key).toBe(MINI.key);
    expect(resolve.mock.calls.at(-1)?.[2]?.fresh).toBeUndefined();
    h.offline.delete('local');
    const next = await h.service.nextAfterStartFailure(first!, new Error('[REMOTE_AGENT_DEVICE_UNREACHABLE] gone'));
    expect(next?.member.key).toBe('local');
    expect(resolve.mock.calls.at(-1)?.[2]).toMatchObject({ fresh: true });
    expect(h.router.coolingUntil('anthropic', MINI.key)).toBeNull();
  });
});

describe('moving a task into a group on this computer from the model list (2026-10-11)', () => {
  it('preserves a selected connection on the current computer instead of falling back to the group provider', async () => {
    const h = harness({ members: [MINI], row: { agentDeviceId: 'mini', providerId: 'anthropic-other' } });
    const route = await h.service.resolveSwitchTarget('s1', {
      agentKind: 'claude-code', model: MODEL, providerId: 'anthropic', agentDeviceId: null,
      current: { agentDeviceId: 'mini', providerId: 'anthropic-other' },
    });
    expect(route).toMatchObject({ agentDeviceId: 'mini', providerId: MINI.providerId });
    expect(h.bindings.size).toBe(0);
    await route?.commitBinding();
    expect(h.bindings.get('s1')?.memberKey).toBe(MINI.key);
  });

  it('picks a computer by the group state, skipping one that is cooling down', async () => {
    const h = harness({ members: [LOCAL, MINI, STUDIO], row: { agentDeviceId: 'elsewhere', providerId: 'openai', sdkSessionId: 'native' } });
    h.router.markCooling('anthropic', 'local', 2_000_000);
    const route = await h.service.resolveSwitchTarget('s1', {
      agentKind: 'claude-code',
      model: MODEL,
      providerId: 'anthropic',
      agentDeviceId: null,
      current: { agentDeviceId: 'elsewhere', providerId: 'openai' },
    });
    expect(route).toMatchObject({ agentDeviceId: 'mini', providerId: MINI.providerId });
    expect(h.bindings.get('s1')).toBeUndefined();
    await route?.commitBinding();
    expect(h.bindings.get('s1')).toMatchObject({ providerId: 'anthropic', memberKey: MINI.key });
  });

  it('leaves a provider without a group alone', async () => {
    const h = harness();
    expect(await h.service.resolveSwitchTarget('s1', {
      agentKind: 'claude-code',
      model: MODEL,
      providerId: 'openai',
      agentDeviceId: null,
      current: { agentDeviceId: 'elsewhere', providerId: 'openai' },
    })).toBeNull();
    expect(h.bindings.size).toBe(0);
  });
});

describe('supplier process restart', () => {
  const signals = { reason: 'remote_agent_restarted' };
  it.each(['offline', 'unavailable'] as const)('relocates a bound task after its restarted executor remains %s', async outcome => {
    const h = harness({ members: [MINI, STUDIO], row: { agentDeviceId: MINI.agentDeviceId, providerId: MINI.providerId } });
    h.bindings.set('task', { providerId: 'anthropic', memberKey: MINI.key, at: 1 });
    h.probe.mockResolvedValue(outcome);
    await h.service.onTurnError('task', signals, 1);
    expect(h.row.agentDeviceId).toBe(STUDIO.agentDeviceId);
    expect(h.deps.continueSession).toHaveBeenCalledOnce();
    expect(h.deps.fallback).not.toHaveBeenCalled();
    expect(h.probe).toHaveBeenCalledTimes(PROVIDER_GROUP_RECONNECT_MAX_ATTEMPTS + 1);
  });

  it('retries transient unavailable probes after a supplier restart and resumes on the original computer', async () => {
    const h = harness({ row: { agentDeviceId: MINI.agentDeviceId, providerId: MINI.providerId } });
    const reconnecting = vi.fn();
    h.probe
      .mockResolvedValueOnce('unavailable')
      .mockResolvedValueOnce('unavailable')
      .mockResolvedValueOnce('ok');
    await h.service.onTurnError('task', signals, 1, { reconnecting });
    expect(h.probe).toHaveBeenCalledTimes(3);
    expect(reconnecting).toHaveBeenCalledTimes(2);
    expect(h.deps.continueSession).toHaveBeenCalledExactlyOnceWith('task', 99, expect.objectContaining({
      attempt: 1, maxAttempts: 1, agentReconnect: { computer: '' },
    }));
    expect(h.deps.switchAgentLocation).not.toHaveBeenCalled();
    expect(h.deps.fallback).not.toHaveBeenCalled();
  });

  it.each(['unbound', 'bound', 'failed relocation'] as const)('hands off after restart and group exhaustion (%s)', async mode => {
    const h = harness({ members: mode === 'failed relocation' ? [MINI, STUDIO] : [MINI],
      row: { agentDeviceId: MINI.agentDeviceId, providerId: MINI.providerId } });
    if (mode !== 'unbound') h.bindings.set('task', { providerId: 'anthropic', memberKey: MINI.key, at: 1 });
    h.probe.mockResolvedValue('unavailable');
    if (mode === 'failed relocation') {
      h.deps.switchAgentLocation.mockImplementationOnce(async (_id, _route, options) => {
        options?.onRelocationMutationStart?.();
        h.deps.leaseRecovery.mockReturnValue(null);
        throw new Error('[REMOTE_AGENT_UNAVAILABLE] the agent did not start on that computer');
      });
    }
    const notHandled = vi.fn(() => true);
    const beforeFallback = vi.fn();
    await h.service.onTurnError('task', signals, 1, { notHandled, beforeFallback });
    expect(h.probe).toHaveBeenCalledTimes(PROVIDER_GROUP_RECONNECT_MAX_ATTEMPTS + 1);
    expect(notHandled).toHaveBeenCalledExactlyOnceWith(mode === 'failed relocation' ? 99 : 1);
    expect(h.deps.switchAgentLocation).toHaveBeenCalledTimes(mode === 'failed relocation' ? 1 : 0);
    if (mode !== 'unbound') expect(h.bindings.get('task')?.memberKey).toBe(MINI.key);
    expect(beforeFallback).not.toHaveBeenCalled();
    expect(h.deps.fallback).not.toHaveBeenCalled();
  });
  it('continues on the original computer without a group binding or relocation', async () => {
    const h = harness({ row: { agentDeviceId: MINI.agentDeviceId, providerId: MINI.providerId } });
    expect(h.service.mayHandleTurnError('task', signals)).toBe(true);
    await h.service.onTurnError('task', signals, 1);
    expect(h.deps.continueSession).toHaveBeenCalledExactlyOnceWith('task', 99, expect.objectContaining({
      attempt: 1, maxAttempts: 1, agentReconnect: { computer: '' },
    }));
    expect(h.deps.switchAgentLocation).not.toHaveBeenCalled();
    expect(h.deps.fallback).not.toHaveBeenCalled();
  });

  it.each(['stop', 'close', 'disabled'] as const)('does not relocate a bound restarted task after %s', async outcome => {
    const h = harness({ members: [MINI, STUDIO], autoSwitch: outcome !== 'disabled',
      row: { agentDeviceId: MINI.agentDeviceId, providerId: MINI.providerId } });
    h.bindings.set('task', { providerId: 'anthropic', memberKey: MINI.key, at: 1 });
    h.probe.mockImplementation(async () => {
      if (outcome === 'stop') h.service.noteUserAction('task');
      if (outcome === 'close') h.deps.leaseRecovery.mockReturnValue(null);
      return 'unavailable';
    });
    await h.service.onTurnError('task', signals, 1);
    expect(h.row.agentDeviceId).toBe(MINI.agentDeviceId);
    expect(h.deps.switchAgentLocation).not.toHaveBeenCalled();
    expect(h.deps.continueSession).not.toHaveBeenCalled();
    expect(h.deps.fallback).toHaveBeenCalledTimes(outcome === 'disabled' ? 1 : 0);
  });

  it.each(['selection', 'handoff', 'own-close'] as const)('preserves the restart close fence during %s', async phase => {
    const h = harness({ members: [MINI, STUDIO], row: { agentDeviceId: MINI.agentDeviceId, providerId: MINI.providerId } });
    h.bindings.set('task', { providerId: 'anthropic', memberKey: MINI.key, at: 1 });
    h.probe.mockResolvedValue('unavailable');
    if (phase === 'selection') h.deps.isFailoverEligible.mockImplementation(async (_id, context) => {
      if (context.kind === 'failure') h.deps.leaseRecovery.mockReturnValue(null);
      return true;
    });
    const switchAgentLocation = vi.fn<ProviderGroupServiceDeps['switchAgentLocation']>(async (_id, route, options) => {
      if (phase === 'handoff') h.deps.leaseRecovery.mockReturnValue(null);
      if (!options?.isCurrent?.()) throw new Error('provider group: superseded by user action');
      options.onRelocationMutationStart?.();
      h.deps.leaseRecovery.mockReturnValue(null);
      expect(options.isCurrent()).toBe(true);
      h.row.agentDeviceId = route.agentDeviceId;
      h.row.providerId = route.providerId;
    });
    const service = createProviderGroupService({ ...h.deps, switchAgentLocation });
    await service.onTurnError('task', signals, 1);
    expect(h.row.agentDeviceId).toBe(phase === 'own-close' ? STUDIO.agentDeviceId : MINI.agentDeviceId);
    expect(h.deps.continueSession).toHaveBeenCalledTimes(phase === 'own-close' ? 1 : 0);
    expect(h.deps.fallback).not.toHaveBeenCalled();
  });

  it('does not arm a guest switch token when closed while requesting it', async () => {
    const route = 'share:restart-close';
    const h = harness({ row: { agentDeviceId: route, providerId: 'shared-provider' } });
    const guestSwitch = createProviderGroupGuestSwitch();
    const direct = { ownerRoute: route, probeReconnect: async () => 'unavailable' as const,
      requestSwitch: async () => { h.deps.leaseRecovery.mockReturnValue(null); return 'late-token'; } };
    const service = createProviderGroupService({ ...h.deps, guestSwitch, directGuestSession: () => direct });
    await service.onTurnError('task', signals, 1);
    expect(guestSwitch.takeForOpen('task')).toBeUndefined();
    expect(guestSwitch.hasOffer('task')).toBe(false);
    expect(h.deps.switchAgentLocation).not.toHaveBeenCalled();
    expect(h.deps.continueSession).not.toHaveBeenCalled();
  });

  it.each(['returns', 'expires'] as const)('probes the direct executor instead of its share owner: %s', async outcome => {
    const SHARE_ROUTE = 'share:direct-restart';
    let live = true;
    const direct = { ownerRoute: SHARE_ROUTE, requestSwitch: async () => undefined,
      probeReconnect: vi.fn(async () => { if (outcome === 'expires') live = false; return 'ok' as const; }) };
    const h = harness({ row: { agentDeviceId: SHARE_ROUTE, providerId: 'shared-provider' } });
    const service = createProviderGroupService({ ...h.deps, directGuestSession: () => live ? direct : null });
    await service.onTurnError('task', signals, 1);
    expect(h.probe).not.toHaveBeenCalled();
    expect(direct.probeReconnect).toHaveBeenCalledOnce();
    expect(h.deps.continueSession).toHaveBeenCalledTimes(outcome === 'returns' ? 1 : 0);
    expect(h.deps.switchAgentLocation).not.toHaveBeenCalled();
  });

  it.each(['stop', 'close', 'close-probe-rejected', 'removed', 'unavailable', 'offline'] as const)('does not continue after %s', async outcome => {
    const h = harness({ row: { agentDeviceId: MINI.agentDeviceId, providerId: MINI.providerId } });
    if (outcome === 'removed') h.deps.isFailoverEligible.mockResolvedValue(false);
    else if (outcome === 'close' || outcome === 'close-probe-rejected') h.probe.mockImplementation(async () => {
      h.deps.leaseRecovery.mockReturnValue(null);
      if (outcome === 'close-probe-rejected') throw new Error('probe failed after close');
      return 'ok';
    });
    else if (outcome === 'stop') h.probe.mockImplementation(async () => {
      h.service.noteUserAction('task');
      return 'ok';
    });
    else h.probe.mockResolvedValue(outcome);
    await h.service.onTurnError('task', signals, 1);
    expect(h.deps.continueSession).not.toHaveBeenCalled();
    expect(h.deps.switchAgentLocation).not.toHaveBeenCalled();
    if (outcome === 'offline') expect(h.probe).toHaveBeenCalledTimes(PROVIDER_GROUP_RECONNECT_MAX_ATTEMPTS + 1);
    if (outcome !== 'stop' && outcome !== 'close' && outcome !== 'close-probe-rejected') expect(h.deps.fallback).toHaveBeenCalledOnce();
    else expect(h.deps.fallback).not.toHaveBeenCalled();
  });
});

describe('local multi-account pool failover', () => {
  it.each([true, false])('checks unbound local Codex usage limits for an orphaned account (replacement: %s)', async available => {
    const h = harness({ row: { providerId: 'openai', agentKind: 'codex', model: 'gpt-6', sdkSessionId: 'old' } });
    const readAccountSwitch = vi.fn(async () => available ? 'local#openai:default' : null);
    const service = createProviderGroupService({ ...h.deps, readAccountSwitch });
    const signals = { codexErrorInfo: 'usageLimitExceeded' };
    await service.onTurnError('s1', signals, 7);
    expect(readAccountSwitch).toHaveBeenCalledExactlyOnceWith('s1', true);
    expect(h.deps.continueSession).toHaveBeenCalledTimes(available ? 1 : 0);
    expect(h.deps.fallback).toHaveBeenCalledTimes(available ? 0 : 1);
  });

  it.each([
    ['mixed', { reason: 'upstream-overload', codexErrorInfo: 'serverOverloaded' }],
    ['pure-subscription', { reason: 'upstream-overload', codexErrorInfo: 'serverOverloaded' }],
    ['mixed', { reason: 'request_budget_exceeded', message: 'This request exceeds the available budget.' }],
  ] as const)(
    'immediately switches to a sibling account in a %s local pool on %j',
    async (poolKind, signals) => {
      const h = harness({ row: { providerId: 'openai', agentKind: 'codex', model: 'gpt-6' } });
      const readAccountSwitch = vi.fn(async () => 'local#openai:sub-1');
      const commitExternalAutomaticRecovery = vi.fn();
      const notHandled = vi.fn(() => true);
      const fallback = vi.fn();
      const service = createProviderGroupService({
        ...h.deps,
        readAccountSwitch,
        isLocalAccountPoolTurn: () => poolKind === 'mixed',
        isLocalSubscriptionMultiAccountTurn: () => poolKind === 'pure-subscription',
        commitExternalAutomaticRecovery,
      });
      expect(service.mayHandleTurnError('s1', signals)).toBe(true);
      await service.onTurnError('s1', signals, 7, { notHandled, fallback });
      expect(readAccountSwitch).toHaveBeenCalledWith('s1');
      expect(h.deps.continueSession).toHaveBeenCalledWith(
        's1',
        99,
        expect.objectContaining({ attempt: 1 }),
        ...(poolKind === 'mixed' ? [true] : []),
      );
      expect(notHandled).not.toHaveBeenCalled();
      expect(fallback).not.toHaveBeenCalled();
      expect(h.deps.fallback).not.toHaveBeenCalled();
      expect(commitExternalAutomaticRecovery).toHaveBeenCalledOnce();
    },
  );

  it.each(['mixed', 'pure-subscription'] as const)(
    'declines via notHandled on overload when no sibling account is available or Smart Routing owns the %s task',
    async poolKind => {
      const h = harness({ row: { providerId: 'openai', agentKind: 'codex', model: 'gpt-6' } });
      const readAccountSwitch = vi.fn(async () => null);
      const notHandled = vi.fn(() => true);
      const fallback = vi.fn();
      const beforeFallback = vi.fn();
      const releaseExternalAutomaticRecovery = vi.fn();
      const service = createProviderGroupService({
        ...h.deps,
        readAccountSwitch,
        isLocalAccountPoolTurn: () => poolKind === 'mixed',
        isLocalSubscriptionMultiAccountTurn: () => poolKind === 'pure-subscription',
        releaseExternalAutomaticRecovery,
      });
      const signals = { reason: 'upstream-overload', errorStatus: 529 };
      await service.onTurnError('s1', signals, 7, { notHandled, fallback, beforeFallback });
      expect(readAccountSwitch).toHaveBeenCalledWith('s1');
      expect(notHandled).toHaveBeenCalledOnce();
      expect(releaseExternalAutomaticRecovery).toHaveBeenCalledOnce();
      expect(fallback).not.toHaveBeenCalled();
      expect(beforeFallback).not.toHaveBeenCalled();
      expect(h.deps.fallback).not.toHaveBeenCalled();
      expect(h.deps.continueSession).not.toHaveBeenCalled();
    },
  );

  it('keeps a computer-group member uncooled on overload when another local account on that computer can take over', async () => {
    const h = harness();
    h.bindings.set('s1', { providerId: 'anthropic', memberKey: 'local', at: 1 });
    const service = createProviderGroupService({
      ...h.deps,
      readAccountSwitch: vi.fn(async () => 'local#anthropic:acc-1'),
    });
    await service.onTurnError('s1', { reason: 'upstream-overload', codexErrorInfo: 'serverOverloaded' }, 7);
    expect(h.deps.switchAgentLocation).not.toHaveBeenCalled();
    expect(h.deps.continueSession).toHaveBeenCalledOnce();
    expect(h.router.coolingUntil('anthropic', 'local', MODEL)).toBeNull();
  });

  it.each([
    ['usage-limit', { sdkError: 'rate_limit', message: "You've hit your 5-hour limit · resets 1:30pm" }],
    ['auth', { sdkError: 'authentication_failed', message: 'OAuth token expired' }],
  ] as const)(
    'immediately switches to a sibling account in a pure-subscription local pool on mid-turn %s',
    async (_cause, signals) => {
      const h = harness({ row: { providerId: 'anthropic', agentKind: 'claude-code', model: MODEL } });
      const readAccountSwitch = vi.fn(async () => 'local#anthropic:default');
      const commitExternalAutomaticRecovery = vi.fn();
      const notHandled = vi.fn(() => true);
      const accountsExhausted = vi.fn(() => true);
      const fallback = vi.fn();
      const service = createProviderGroupService({
        ...h.deps,
        readGroup: () => null,
        readAccountSwitch,
        isLocalAccountPoolTurn: () => false,
        isLocalSubscriptionMultiAccountTurn: () => true,
        commitExternalAutomaticRecovery,
      });
      expect(service.mayHandleTurnError('s1', signals)).toBe(true);
      await service.onTurnError('s1', signals, 7, { notHandled, accountsExhausted, fallback });
      expect(readAccountSwitch).toHaveBeenCalledWith('s1');
      expect(h.deps.continueSession).toHaveBeenCalledWith('s1', 99, expect.objectContaining({ attempt: 1 }));
      expect(h.deps.continueSession.mock.calls[0]).toHaveLength(3);
      expect(notHandled).not.toHaveBeenCalled();
      expect(accountsExhausted).not.toHaveBeenCalled();
      expect(fallback).not.toHaveBeenCalled();
      expect(h.deps.fallback).not.toHaveBeenCalled();
      expect(commitExternalAutomaticRecovery).toHaveBeenCalledOnce();
    },
  );

  it('hands a pure-subscription local pool usage-limit back to quota wait when no sibling account is available', async () => {
    const h = harness({ row: { providerId: 'anthropic', agentKind: 'claude-code', model: MODEL } });
    const readAccountSwitch = vi.fn(async () => null);
    const notHandled = vi.fn(() => true);
    const beforeFallback = vi.fn();
    const fallback = vi.fn();
    const service = createProviderGroupService({
      ...h.deps,
      readGroup: () => null,
      readAccountSwitch,
      isLocalAccountPoolTurn: () => false,
      isLocalSubscriptionMultiAccountTurn: () => true,
    });
    const signals = { sdkError: 'rate_limit', message: "You've hit your 5-hour limit · resets 1:30pm" };
    expect(service.mayHandleTurnError('s1', signals)).toBe(true);
    await service.onTurnError('s1', signals, 7, { notHandled, beforeFallback, fallback });
    expect(readAccountSwitch).toHaveBeenCalledWith('s1');
    expect(h.deps.continueSession).not.toHaveBeenCalled();
    expect(notHandled).not.toHaveBeenCalled();
    expect(beforeFallback).toHaveBeenCalledOnce();
    expect(fallback).toHaveBeenCalledWith(7, { accountSwitchChecked: true });
    expect(h.deps.fallback).not.toHaveBeenCalled();
  });

  it('releases recovery budget and transfers to Smart Routing on pure-subscription usage-limit when no sibling can take over', async () => {
    const h = harness({ row: { providerId: 'anthropic', agentKind: 'claude-code', model: MODEL } });
    const order: string[] = [];
    const readAccountSwitch = vi.fn(async () => null);
    const releaseExternalAutomaticRecovery = vi.fn(() => { order.push('release'); });
    const commitExternalAutomaticRecovery = vi.fn();
    const accountsExhausted = vi.fn(() => { order.push('transfer'); return true; });
    const beforeFallback = vi.fn();
    const fallback = vi.fn();
    const service = createProviderGroupService({
      ...h.deps,
      readGroup: () => null,
      readAccountSwitch,
      isLocalAccountPoolTurn: () => false,
      isLocalSubscriptionMultiAccountTurn: () => true,
      releaseExternalAutomaticRecovery,
      commitExternalAutomaticRecovery,
    });
    const signals = { sdkError: 'rate_limit', message: "You've hit your 5-hour limit · resets 1:30pm" };
    await service.onTurnError('s1', signals, 7, { accountsExhausted, beforeFallback, fallback });
    expect(readAccountSwitch).toHaveBeenCalledWith('s1');
    expect(accountsExhausted).toHaveBeenCalledWith(7);
    expect(order).toEqual(['release', 'transfer']);
    expect(commitExternalAutomaticRecovery).not.toHaveBeenCalled();
    expect(beforeFallback).not.toHaveBeenCalled();
    expect(fallback).not.toHaveBeenCalled();
    expect(h.deps.continueSession).not.toHaveBeenCalled();
  });

  it('does not claim mid-turn usage-limit recovery for a single-account local subscription turn', () => {
    const h = harness({ row: { providerId: 'anthropic', agentKind: 'claude-code', model: MODEL } });
    const service = createProviderGroupService({
      ...h.deps,
      readGroup: () => null,
      readAccountSwitch: vi.fn(async () => 'local#anthropic:default'),
      isLocalAccountPoolTurn: () => false,
      isLocalSubscriptionMultiAccountTurn: () => false,
    });
    expect(service.mayHandleTurnError('s1', {
      sdkError: 'rate_limit',
      message: "You've hit your 5-hour limit · resets 1:30pm",
    })).toBe(false);
  });
});

describe('unbound remote & plugin-engine provider restart silent wait', () => {
  it('skips probing unbound healthy remote sessions, and waits with providerRestarting progress when restarting', async () => {
    const h = harness();
    let restarting = false;
    let wakeCb: (() => void) | null = null;
    const progress = vi.fn();
    let resolveSleep!: () => void;
    const service = createProviderGroupService({
      ...h.deps,
      readSessionRow: async () => null,
      readRemoteSessionRow: async () => ({
        agentKind: 'acp',
        model: MODEL,
        providerId: 'acp-plugin:cindy-antigravity:agy',
        agentDeviceId: 'share:s1',
        remoteHostId: null,
        sdkSessionId: null,
      }),
      isPeerRestarting: () => restarting,
      isPeerLocallyOffline: () => false,
      onPeerRecovered: (_id, wake) => {
        wakeCb = wake;
        return () => { if (wakeCb === wake) wakeCb = null; };
      },
      sleep: () => new Promise<void>((r) => { resolveSleep = r; }),
    });

    await service.beforeSend('s-acp', { progress });
    expect(h.probe).not.toHaveBeenCalled();
    expect(progress).not.toHaveBeenCalled();

    restarting = true;
    h.probe.mockResolvedValueOnce('offline').mockResolvedValueOnce('ok');
    const pending = service.beforeSend('s-acp', { progress });
    await vi.waitFor(() => expect(wakeCb).toBeTypeOf('function'));
    expect(progress).toHaveBeenCalledWith({ attempt: 1, maxAttempts: 6, providerRestarting: true });
    expect(h.probe).toHaveBeenCalledWith('share:s1', 'acp-plugin:cindy-antigravity:agy', { agentKind: 'acp' });

    wakeCb!();
    await pending;
    expect(h.probe).toHaveBeenCalledTimes(2);
    resolveSleep?.();
  });

  it('recovers in-turn remote_agent_restarted for plugin engine (acp) sessions even when providerId is null', async () => {
    const h = harness();
    const service = createProviderGroupService({
      ...h.deps,
      readSessionRow: async () => null,
      readRemoteSessionRow: async () => ({
        agentKind: 'acp',
        model: MODEL,
        providerId: null,
        agentDeviceId: 'share:acp-1',
        remoteHostId: null,
        sdkSessionId: null,
      }),
    });
    const reconnecting = vi.fn();
    h.probe.mockResolvedValueOnce('ok');
    await service.onTurnError('s-acp-turn', { reason: 'remote_agent_restarted' }, 1, { reconnecting });
    expect(h.probe).toHaveBeenCalledWith('share:acp-1', '', { agentKind: 'acp' });
    expect(reconnecting).toHaveBeenCalledWith(1, PROVIDER_GROUP_RECONNECT_MAX_ATTEMPTS, { providerRestarting: true });
    expect(h.deps.continueSession).toHaveBeenCalledOnce();
  });

  it('waits on beforeSend and auto-recovers mid-turn for unbound same-account remote Codex tasks with providerId=null', async () => {
    const h = harness();
    let restarting = true;
    let wakeCb: (() => void) | null = null;
    const progress = vi.fn();
    let resolveSleep!: () => void;
    const codexRow = {
      agentKind: 'codex' as const,
      model: 'gpt-5.4',
      providerId: null,
      agentDeviceId: 'dev-remote-codex',
      remoteHostId: null,
      sdkSessionId: 'sdk-codex-1',
    };
    const service = createProviderGroupService({
      ...h.deps,
      readSessionRow: async () => codexRow,
      readRemoteSessionRow: async () => codexRow,
      isPeerRestarting: () => restarting,
      isPeerLocallyOffline: () => false,
      onPeerRecovered: (_id, wake) => {
        wakeCb = wake;
        return () => { if (wakeCb === wake) wakeCb = null; };
      },
      sleep: () => new Promise<void>((r) => { resolveSleep = r; }),
    });

    h.probe.mockResolvedValueOnce('offline').mockResolvedValueOnce('ok');
    const pendingSend = service.beforeSend('s-codex-default', { progress });
    await vi.waitFor(() => expect(wakeCb).toBeTypeOf('function'));
    expect(progress).toHaveBeenCalledWith({ attempt: 1, maxAttempts: 6, providerRestarting: true });
    expect(h.probe).toHaveBeenCalledWith('dev-remote-codex', '', { agentKind: 'codex', model: 'gpt-5.4' });
    wakeCb!();
    await pendingSend;
    expect(h.probe).toHaveBeenCalledTimes(2);
    resolveSleep?.();

    h.probe.mockClear();
    h.probe.mockResolvedValueOnce('offline').mockResolvedValueOnce('ok');
    const reconnecting = vi.fn();
    const pendingTurn = service.onTurnError('s-codex-default-turn', { reason: 'remote_agent_restarted' }, 2, { reconnecting });
    await vi.waitFor(() => expect(wakeCb).toBeTypeOf('function'));
    expect(h.probe).toHaveBeenCalledWith('dev-remote-codex', '', { agentKind: 'codex', model: 'gpt-5.4' });
    expect(reconnecting).toHaveBeenCalledWith(1, 6, { providerRestarting: true });
    wakeCb!();
    await pendingTurn;
    expect(h.deps.continueSession).toHaveBeenCalledOnce();
    restarting = false;
  });
});

describe('plugin group automatic recovery stays on the assigned computer', () => {
  const providerId = 'acp-plugin:example:ag';
  const remoteEngine = 'acp-plugin:_root__example:ag';
  const remoteKey = 'device:mini:' + remoteEngine;
  it('waits for the assigned ACP member to finish restarting before sending', async () => {
    const h = harness();
    const config = normalizeLocalProviderGroupConfig({
      members: [{ kind: 'local' }, { kind: 'device', agentDeviceId: 'mini', providerId: remoteEngine }],
    }, providerId)!;
    const row = {
      agentKind: 'acp' as const, model: 'test', providerId: remoteEngine,
      agentDeviceId: 'mini', remoteHostId: null, sdkSessionId: 'native',
    };
    h.bindings.set('task', { providerId, memberKey: remoteKey, at: 1 });
    h.probe.mockResolvedValueOnce('offline').mockResolvedValueOnce('ok');
    let wake: (() => void) | undefined;
    let finishSleep: (() => void) | undefined;
    const progress = vi.fn();
    const service = createProviderGroupService({
      ...h.deps,
      readGroup: () => config,
      readPluginSessionRow: async () => row,
      readRemoteSessionRow: async () => row,
      isPeerRestarting: deviceId => deviceId === 'mini',
      onPeerRecovered: (deviceId, callback) => {
        expect(deviceId).toBe('mini');
        wake = callback;
        return () => { wake = undefined; };
      },
      sleep: () => new Promise<void>(resolve => { finishSleep = resolve; }),
    });

    const completed = vi.fn();
    const pending = service.beforeSend('task', { progress }).then(completed);
    try {
      await vi.waitFor(() => expect(progress).toHaveBeenCalledWith({ attempt: 1, maxAttempts: 6, providerRestarting: true }));
      expect(completed).not.toHaveBeenCalled();
      expect(wake).toBeTypeOf('function');
      wake!();
      await pending;
      expect(h.probe.mock.calls).toEqual([
        ['mini', remoteEngine, { agentKind: 'acp' }],
        ['mini', remoteEngine, { agentKind: 'acp' }],
      ]);
      expect(h.deps.switchAgentLocation).not.toHaveBeenCalled();
      expect(h.bindings.get('task')?.memberKey).toBe(remoteKey);
    } finally {
      finishSleep?.();
    }
  });

  it.each([false, true])('rechecks an ACP member paused during restart wait (autoSwitch=%s)', async autoSwitch => {
    const h = harness();
    let config = normalizeLocalProviderGroupConfig({
      autoSwitch,
      members: [{ kind: 'local' }, { kind: 'device', agentDeviceId: 'mini', providerId: remoteEngine }],
    }, providerId)!;
    const row = {
      agentKind: 'acp' as const, model: 'test', providerId: remoteEngine,
      agentDeviceId: 'mini', remoteHostId: null, sdkSessionId: 'native',
    };
    h.bindings.set('task', { providerId, memberKey: remoteKey, at: 1 });
    h.probe.mockResolvedValueOnce('offline').mockResolvedValueOnce('ok');
    const pick = vi.spyOn(h.deps.router, 'pick').mockResolvedValue({
      kind: 'member', member: config.members[0]!, label: 'Local', resolved: [],
    });
    let wake: (() => void) | undefined;
    let finishSleep: (() => void) | undefined;
    const service = createProviderGroupService({
      ...h.deps,
      readGroup: () => config,
      readPluginSessionRow: async () => row,
      isPeerRestarting: deviceId => deviceId === 'mini',
      onPeerRecovered: (_id, callback) => {
        wake = callback;
        return () => { wake = undefined; };
      },
      sleep: () => new Promise<void>(resolve => { finishSleep = resolve; }),
    });

    const pending = service.beforeSend('task').catch((error: unknown) => error);
    try {
      await vi.waitFor(() => expect(wake).toBeTypeOf('function'));
      config = {
        ...config,
        members: config.members.map(member => member.key === remoteKey ? { ...member, paused: true } : member),
      };
      wake!();
      const result = await pending;
      expect(h.probe).toHaveBeenCalledTimes(2);
      if (autoSwitch) {
        expect(result).toBeUndefined();
        expect(h.deps.switchAgentLocation).toHaveBeenCalledExactlyOnceWith('task', {
          agentKind: 'acp', model: 'test', providerId, agentDeviceId: null,
        }, expect.objectContaining({ beforeSend: true }));
        expect(h.bindings.get('task')?.memberKey).toBe('local');
      } else {
        expect(result).toBeInstanceOf(ProviderGroupMemberBlockedError);
        expect(result).toMatchObject({ reason: 'paused' });
        expect(pick).not.toHaveBeenCalled();
        expect(h.deps.switchAgentLocation).not.toHaveBeenCalled();
        expect(h.bindings.get('task')?.memberKey).toBe(remoteKey);
      }
    } finally {
      finishSleep?.();
    }
  });

  it.each(['back', 'gone'])('does not move an existing native ACP task after a restart (%s)', async outcome => {
    const h = harness();
    const cfg = normalizeLocalProviderGroupConfig({ members: [{ kind: 'local' }, { kind: 'device', agentDeviceId: 'mini', providerId: remoteEngine }] }, providerId)!;
    const row = { agentKind: 'acp' as const, model: 'test', providerId: remoteEngine, agentDeviceId: 'mini', remoteHostId: null, sdkSessionId: 'native' };
    h.bindings.set('task', { providerId, memberKey: remoteKey, at: 1 });
    const service = createProviderGroupService({
      ...h.deps, readGroup: () => cfg, readSessionRow: async () => null,
      readPluginSessionRow: async () => row, readRemoteSessionRow: async () => row,
    });
    await service.beforeSend('task');
    const signals = { reason: 'acp-auth-required' };
    expect(service.mayHandleTurnError('task', signals)).toBe(false);
    await service.onTurnError('task', signals, 1);
    expect(h.deps.switchAgentLocation).not.toHaveBeenCalled();
    expect(await service.rebalanceSuggestion('task')).toBeNull();
    h.probe.mockResolvedValue(outcome === 'back' ? 'ok' : 'unavailable');
    await service.onTurnError('task', { reason: 'remote_agent_restarted' }, 2);
    expect(h.deps.switchAgentLocation).not.toHaveBeenCalled();
    expect(h.bindings.get('task')?.memberKey).toBe(remoteKey);
    expect(h.deps.continueSession).toHaveBeenCalledTimes(outcome === 'back' ? 1 : 0);
  });

  it.each(['paused', 'removed'])('moves a plugin provider group task away from a %s member before send', async reason => {
    const h = harness();
    const cfg = normalizeLocalProviderGroupConfig({
      autoSwitch: true,
      members: [
        { kind: 'local' },
        ...(reason === 'paused' ? [{ kind: 'device', agentDeviceId: 'mini', providerId: remoteEngine, paused: true }] : []),
      ],
    }, providerId)!;
    const row = { agentKind: 'acp' as const, model: 'test', providerId: remoteEngine, agentDeviceId: 'mini', remoteHostId: null, sdkSessionId: 'native' };
    h.bindings.set('task', { providerId, memberKey: remoteKey, at: 1 });
    const pick = vi.spyOn(h.deps.router, 'pick').mockResolvedValueOnce({
      kind: 'member',
      member: cfg.members[0]!,
      label: 'Local',
      resolved: [],
    });
    const service = createProviderGroupService({
      ...h.deps, readGroup: () => cfg, readSessionRow: async () => null,
      readPluginSessionRow: async () => row, readRemoteSessionRow: async () => row,
    });
    await service.beforeSend('task');
    expect(pick).toHaveBeenCalledWith(expect.objectContaining({
      providerId, agentKind: 'acp', model: 'test', localTask: true, fresh: true,
    }));
    expect(h.deps.switchAgentLocation).toHaveBeenCalledWith('task', {
      agentKind: 'acp', model: 'test', providerId, agentDeviceId: null,
    }, expect.objectContaining({ beforeSend: true }));
    expect(h.bindings.get('task')?.memberKey).toBe('local');
  });

  it.each(['paused', 'removed'])('blocks a %s plugin group member when autoSwitch is off or no replacement exists', async reason => {
    const h = harness();
    const cfg = normalizeLocalProviderGroupConfig({
      autoSwitch: false,
      members: [
        { kind: 'local' },
        ...(reason === 'paused' ? [{ kind: 'device', agentDeviceId: 'mini', providerId: remoteEngine, paused: true }] : []),
      ],
    }, providerId)!;
    const row = { agentKind: 'acp' as const, model: 'test', providerId: remoteEngine, agentDeviceId: 'mini', remoteHostId: null, sdkSessionId: 'native' };
    h.bindings.set('task', { providerId, memberKey: remoteKey, at: 1 });
    const service = createProviderGroupService({
      ...h.deps, readGroup: () => cfg, readSessionRow: async () => null,
      readPluginSessionRow: async () => row, readRemoteSessionRow: async () => row,
    });
    const blocked = await service.beforeSend('task').catch((error: unknown) => error);
    expect(blocked).toBeInstanceOf(ProviderGroupMemberBlockedError);
    expect(blocked).toMatchObject({ reason });
    expect(h.deps.switchAgentLocation).not.toHaveBeenCalled();

    const autoCfg = { ...cfg, autoSwitch: true };
    vi.spyOn(h.deps.router, 'pick').mockResolvedValueOnce({ kind: 'unavailable', resolved: [] });
    const autoService = createProviderGroupService({
      ...h.deps, readGroup: () => autoCfg, readSessionRow: async () => null,
      readPluginSessionRow: async () => row, readRemoteSessionRow: async () => row,
    });
    const noReplacement = await autoService.beforeSend('task').catch((error: unknown) => error);
    expect(noReplacement).toBeInstanceOf(ProviderGroupMemberBlockedError);
    expect(noReplacement).toMatchObject({ reason });
    expect(h.deps.switchAgentLocation).not.toHaveBeenCalled();
  });
});
