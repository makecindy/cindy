import { describe, expect, it, vi } from 'vitest';
import type { AgentEvent } from '@cindy/maker-core';
import { createAsyncQueue } from '../../../../../../packages/maker-core/src/agents/shared/async-queue.js';
import { newCodexRuntimeState, translateErrorNotification } from '../../../../../../packages/maker-core/src/agents/codex/translator.js';
import { readTerminalTurnErrorSignals } from '../terminalTurnErrorSignals.js';

import {
  USAGE_LIMIT_ACCOUNT_SWITCH_DELAY_MS,
  USAGE_LIMIT_MAX_CONSECUTIVE_RESUMES,
  USAGE_LIMIT_RESUME_BUFFER_MS,
  UsageLimitAutoResume,
  isAccountUsageLimitError,
  isUsageLimitWaitRowCurrent,
  usageLimitSavedRoute,
  type UsageLimitAutoResumeDeps,
} from '../usageLimitAutoResume';
import { readTurnUsageResetAt } from '../../goal-host/usageLimit';
import { USAGE_LIMIT_RESET_AUTO_RESUME_REASON } from '../../../shared/agentInputQueue';
import type { ProviderView } from '@cindy/model-providers';
import { resolveSessionUsageReset, type SessionUsageRoute, type SessionUsageResetDeps } from '../sessionUsageReset';
import { createAutomaticContinueEligibility } from '../automaticContinueEligibility';
import { registerSessionSubscriptionAccount } from '../../subscription-accounts/session';
import { subscriptionFamilyOf } from '../../usage/accountUsageLimit';

vi.mock('../../maker-host/active-catalog.js', () => ({ getActiveCatalog: () => ({ providers: [] }) }));
vi.mock('../../usageBroadcaster.js', () => ({}));
vi.mock('../../usage/subscriptionAccountUsage.js', () => ({}));

const NOW = 1_000_000;
const RESET_AT = NOW + 60 * 60 * 1000;
const LIMIT = { sdkError: 'rate_limit', message: "You've hit your session limit" };

function remoteResetHarness() {
  const provider = { id: 'remote-claude', auth: { method: 'oauth', native: 'claude' }, connected: true,
    agents: ['claude-code'], models: { 'claude-code': [{ id: 'claude-opus-5-5' }] }, routing: { 'claude-code': {} },
  } as ProviderView;
  const route: SessionUsageRoute = { sessionId: 'remote-implicit', agentKind: 'claude-code', providerId: null, modelId: 'claude-opus-5-5',
    agentDeviceId: 'target', remoteHostId: null, sdkSessionId: 'native-1' };
  let owner = 'owner';
  const deps = {
    now: () => NOW, scopeKey: () => owner, localFamilyOf: vi.fn<SessionUsageResetDeps['localFamilyOf']>(() => null),
    readRemoteProviders: vi.fn(async () => [provider]),
    readLocalLimit: vi.fn(async () => ({ limited: true, resetAtMs: RESET_AT + 9999 })),
    readRemoteLimit: vi.fn<SessionUsageResetDeps['readRemoteLimit']>(async () => ({ limited: true, resetAtMs: RESET_AT })),
    unavailable: vi.fn(),
  } satisfies SessionUsageResetDeps;
  return { provider, route, deps, changeOwner: () => { owner = 'new-owner'; } };
}

describe('remote companion scheduled quota wait', () => {
  it.each(['resume', 'pause', 'takeover', 'shared', 'owner', 'local', 'no-run'] as const)('%s', async action => {
    let paused = false; let owns = action !== 'no-run'; let shared = false; let owner = 'a';
    const eligibility = createAutomaticContinueEligibility({
      ownerEpoch: () => owner, isPaused: () => paused,
      readSession: async () => ({ source: 'bot', status: 'active', agentDeviceId: action === 'local' ? null : 'remote' }),
      isShared: () => shared, goalOwnsRecovery: async () => false,
      readCompanion: async () => ({ role: 'canonical', profileStatus: 'active', hiddenAt: null, shadowed: false }),
      ownsCompanionInput: () => false, ownsScheduledQuotaInput: () => owns,
    });
    const h = harness({ isEligible: eligibility.usageLimit });
    expect(await h.guard.onTurnError('s', LIMIT)).toBe(action !== 'local' && action !== 'no-run');
    if (action === 'local' || action === 'no-run') { expect(h.timers).toHaveLength(0); return; }
    if (action === 'pause') paused = true;
    if (action === 'takeover') owns = false;
    if (action === 'shared') shared = true;
    if (action === 'owner') { owner = 'b'; owns = false; }
    await h.fireLast();
    expect(h.deps.continueSession).toHaveBeenCalledTimes(action === 'resume' ? 1 : 0);
    expect(await eligibility.providerGroup('s', { kind: 'before-send', clientId: 'retry', scheduled: true }))
      .toBe(action === 'resume');
    expect(await eligibility.providerGroup('s', { kind: 'failure', token: 1 }))
      .toBe(action === 'resume');
  });
});

it.each(['local', 'execution-device'] as const)('does not schedule a quota reset wait for a %s Orca Worker', async kind => {
  const eligibility = createAutomaticContinueEligibility({
    ownerEpoch: () => 'owner', isPaused: () => false,
    readSession: async () => kind === 'local' ? { orcaRole: 'worker' } : {
      orcaRemoteLead: JSON.stringify({ leadSessionId: 'lead', leadDeviceId: 'device', workerLabel: 'worker' }),
    },
    isShared: () => false, goalOwnsRecovery: async () => false, readCompanion: async () => null,
    ownsCompanionInput: () => false,
  });
  const h = harness({ isEligible: eligibility.usageLimit });
  expect(await h.guard.onTurnError('worker', LIMIT)).toBe(false);
  expect(h.timers).toHaveLength(0);
  expect(await eligibility.providerGroup('worker', { kind: 'failure', token: 1 })).toBe(true);
});

it('schedules an immediate account switch for a local Orca Worker only when another account can take the task', async () => {
  const eligibility = createAutomaticContinueEligibility({
    ownerEpoch: () => 'owner', isPaused: () => false,
    readSession: async () => ({ orcaRole: 'worker' }),
    isShared: () => false, goalOwnsRecovery: async () => false, readCompanion: async () => null,
    ownsCompanionInput: () => false,
  });
  const canSwitchAccount = vi.fn(async () => true);
  const saveWait = vi.fn(async () => true);
  const isEligible = vi.fn(eligibility.usageLimit);
  const h = harness({ isEligible, canSwitchAccount, saveWait });
  expect(await h.guard.onTurnError('worker', LIMIT)).toBe(true);
  expect(canSwitchAccount).toHaveBeenCalledTimes(1);
  expect(isEligible).toHaveBeenCalledWith('worker', { accountSwitch: true });
  expect(saveWait).toHaveBeenCalledWith('worker', 1, NOW + USAGE_LIMIT_ACCOUNT_SWITCH_DELAY_MS, 0, false, true);
  expect(h.deps.resolveResetAt).not.toHaveBeenCalled();
  expect(h.deps.arm).toHaveBeenCalledWith('worker', 1, NOW + USAGE_LIMIT_ACCOUNT_SWITCH_DELAY_MS);
  expect(h.timers).toHaveLength(1);
  expect(h.timers[0]!.delayMs).toBe(USAGE_LIMIT_ACCOUNT_SWITCH_DELAY_MS);
  await h.fireLast();
  expect(h.deps.continueSession).toHaveBeenCalledOnce();
  expect(h.deps.cancel).not.toHaveBeenCalled();

  for (const outcome of ['false', 'throw'] as const) {
    const deniedSwitch = vi.fn(async () => {
      if (outcome === 'throw') throw new Error('offline');
      return false;
    });
    const blocked = harness({ isEligible: eligibility.usageLimit, canSwitchAccount: deniedSwitch });
    expect(await blocked.guard.onTurnError('worker', LIMIT)).toBe(false);
    expect(deniedSwitch).toHaveBeenCalledTimes(1);
    expect(blocked.deps.resolveResetAt).not.toHaveBeenCalled();
    expect(blocked.timers).toHaveLength(0);
  }
});

it('still blocks a remote Orca Worker lead from usage-limit auto-resume when an account switch is possible', async () => {
  const eligibility = createAutomaticContinueEligibility({
    ownerEpoch: () => 'owner', isPaused: () => false,
    readSession: async () => ({
      orcaRole: 'worker',
      orcaRemoteLead: JSON.stringify({ leadSessionId: 'lead', leadDeviceId: 'device', workerLabel: 'worker' }),
    }),
    isShared: () => false, goalOwnsRecovery: async () => false, readCompanion: async () => null,
    ownsCompanionInput: () => false,
  });
  const canSwitchAccount = vi.fn(async () => true);
  const h = harness({ isEligible: eligibility.usageLimit, canSwitchAccount });
  expect(await h.guard.onTurnError('remote-worker', LIMIT)).toBe(false);
  expect(h.timers).toHaveLength(0);
  expect(h.deps.continueSession).not.toHaveBeenCalled();
  expect(h.deps.resolveResetAt).not.toHaveBeenCalled();
});

it('restores an immediate account-switch wait with its marker so a local Orca Worker stays eligible', async () => {
  const eligibility = createAutomaticContinueEligibility({
    ownerEpoch: () => 'owner', isPaused: () => false,
    readSession: async () => ({ orcaRole: 'worker' }),
    isShared: () => false, goalOwnsRecovery: async () => false, readCompanion: async () => null,
    ownsCompanionInput: () => false,
  });
  const h = harness({ isEligible: eligibility.usageLimit });
  expect(h.guard.restore('worker', 9, NOW + USAGE_LIMIT_ACCOUNT_SWITCH_DELAY_MS, 0, false, false, true)).toBe(true);
  expect(h.timers[0]!.delayMs).toBe(USAGE_LIMIT_ACCOUNT_SWITCH_DELAY_MS);
  await h.fireLast();
  expect(h.deps.continueSession).toHaveBeenCalledOnce();
  expect(h.deps.cancel).not.toHaveBeenCalled();

  const overdue = harness({ isEligible: eligibility.usageLimit });
  expect(overdue.guard.restore('worker', 10, NOW - 1, 0, false, false, true)).toBe(true);
  expect(overdue.timers[0]!.delayMs).toBe(USAGE_LIMIT_ACCOUNT_SWITCH_DELAY_MS);
  await overdue.fireLast();
  expect(overdue.deps.continueSession).toHaveBeenCalledOnce();
});

function harness(overrides: Partial<UsageLimitAutoResumeDeps> = {}) {
  const timers: Array<{ fn: () => void; delayMs: number; cleared: boolean }> = [];
  let tokenSeq = 0;
  const current = new Set<number>();
  const nextCandidate = () => ++tokenSeq;
  const deps: UsageLimitAutoResumeDeps = {
    now: () => NOW,
    random: () => 0,
    setTimer: (fn, delayMs) => {
      const timer = { fn, delayMs, cleared: false };
      timers.push(timer);
      return timer;
    },
    clearTimer: (handle) => {
      (handle as { cleared: boolean }).cleared = true;
    },
    isEligible: vi.fn(async () => true),
    resolveResetAt: vi.fn(async () => RESET_AT),
    arm: vi.fn((_sessionId: string, token: number) => {
      current.add(token);
      return true;
    }),
    isCurrent: (_sessionId, token) => current.has(token),
    cancel: vi.fn((_sessionId: string, token: number) => {
      current.delete(token);
    }),
    continueSession: vi.fn(async () => 'resumed' as const),
    log: () => {},
    ...overrides,
  };
  const raw = new UsageLimitAutoResume(deps);
  const guard = Object.assign(raw, {
    onTurnError: (
      sessionId: string,
      signals: Parameters<UsageLimitAutoResume['onTurnError']>[1],
      options?: Parameters<UsageLimitAutoResume['onTurnError']>[3],
    ) =>
      UsageLimitAutoResume.prototype.onTurnError.call(raw, sessionId, signals, nextCandidate(), options),
  });
  const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
  const fireLast = async () => {
    const timer = timers.at(-1)!;
    expect(timer.cleared).toBe(false);
    timer.fn();
    await flush();
  };
  return { guard, deps, timers, current, flush, fireLast };
}

describe('isAccountUsageLimitError', () => {
  it('accepts account limits and rejects overload or unrelated errors', () => {
    expect(isAccountUsageLimitError(LIMIT)).toBe(true);
    expect(isAccountUsageLimitError({ codexErrorInfo: 'usageLimitExceeded', message: 'x' })).toBe(true);
    expect(isAccountUsageLimitError({ reason: 'acp-usage-limit', message: 'Individual quota reached.' })).toBe(true);
    expect(isAccountUsageLimitError({ message: '[1308][已达到 5 小时的使用上限。]' })).toBe(true);
    expect(isAccountUsageLimitError({ message: '请求过于频繁，18:58 前不再请求（Asia/Shanghai）' })).toBe(true);
    expect(isAccountUsageLimitError({ reason: 'acp-overloaded', message: 'The plugin engine service is temporarily busy.' })).toBe(false);
    expect(isAccountUsageLimitError({ errorStatus: 529, message: 'overloaded_error' })).toBe(false);
    expect(isAccountUsageLimitError({ sdkError: 'billing_error', message: 'credit balance too low' })).toBe(false);
    expect(isAccountUsageLimitError({ sdkError: 'billing_error', message: 'quota exceeded' })).toBe(false);
    expect(isAccountUsageLimitError({ reason: 'acp-policy-refusal', errorStatus: 429, message: 'Policy declined: quota exceeded / rate limit reached' })).toBe(false);
    expect(isAccountUsageLimitError({ errorStatus: 429, message: 'insufficient_quota' })).toBe(false);
    expect(isAccountUsageLimitError({ message: 'Connection closed mid-response' })).toBe(false);
  });
});

describe('UsageLimitAutoResume', () => {
  it('schedules a reset wait for a Chinese rate-limit message without an HTTP status', async () => {
    const now = Date.parse('2026-01-24T10:00:00Z');
    const resetAt = Date.parse('2026-01-24T10:58:00Z');
    const h = harness({
      now: () => now,
      resolveResetAt: (_sessionId, signals) =>
        Promise.resolve(readTurnUsageResetAt(signals, now, { localTimeZoneTrusted: false })),
    });
    expect(await h.guard.onTurnError('chinese-limit', {
      message: '请求过于频繁，18:58 前不再请求（Asia/Shanghai）',
    })).toBe(true);
    expect(h.timers).toHaveLength(1);
    expect(h.timers[0].delayMs).toBe(resetAt - now + USAGE_LIMIT_RESUME_BUFFER_MS);
  });

  it.each(['structured', 'zoned-text', 'account-window', 'cancel', 'unknown', 'owner-changed'] as const)(
    'requires a reliable reset and a live implicit local Claude subscription: %s', async kind => {
      const now = Date.parse('2026-11-17T10:00:00Z');
      const resetAt = now + 3_600_000;
      const route: SessionUsageRoute = { sessionId: 'local', agentKind: 'claude-code', providerId: null,
        modelId: 'claude-sonnet', agentDeviceId: null, remoteHostId: null, sdkSessionId: 'native' };
      const release = registerSessionSubscriptionAccount(route.sessionId, {
        id: 'account', contextProviderId: 'anthropic', configDir: 'test', assertCurrent() {}, readState: vi.fn(),
      });
      let owner = 'owner';
      const readLocalLimit = vi.fn(async () => {
        if (kind === 'owner-changed') owner = 'other';
        return kind === 'account-window' || kind === 'owner-changed' ? { limited: true, resetAtMs: resetAt } : null;
      });
      const readPoolReset = vi.fn(async () => null);
      const saveWait = vi.fn(async () => true);
      const h = harness({ now: () => now, saveWait, resolveResetAt: (sessionId, signals) =>
        resolveSessionUsageReset({ ...route, sessionId }, signals, {
          now: () => now, scopeKey: () => owner, localFamilyOf: subscriptionFamilyOf,
          readLocalLimit, readPoolReset, readRemoteLimit: vi.fn(), readRemoteProviders: vi.fn(), unavailable: vi.fn(),
        }) });
      try {
        if (kind === 'unknown' || kind === 'owner-changed') {
          expect(await h.guard.onTurnError(route.sessionId, LIMIT)).toBe(false);
          expect(readLocalLimit).toHaveBeenCalledOnce();
          expect(readPoolReset).toHaveBeenCalledTimes(kind === 'unknown' ? 1 : 0);
          expect(saveWait).not.toHaveBeenCalled();
          expect(h.timers).toHaveLength(0);
          return;
        }
        const signals = kind === 'account-window' ? LIMIT : kind === 'zoned-text'
          ? { ...LIMIT, message: "You've hit your limit · resets 7pm (Asia/Shanghai)" } : { ...LIMIT, usageResetAt: resetAt };
        expect(await h.guard.onTurnError(route.sessionId, signals)).toBe(true);
        expect(readPoolReset).toHaveBeenCalledWith({ ...route, providerId: 'anthropic' }, 'claude');
        if (kind === 'account-window') expect(readLocalLimit).toHaveBeenCalledWith({ ...route, providerId: 'anthropic' }, 'claude');
        expect(saveWait).toHaveBeenCalledWith(route.sessionId, 1, resetAt + USAGE_LIMIT_RESUME_BUFFER_MS, 0, false);
        expect(h.timers[0].delayMs).toBe(3_600_000 + USAGE_LIMIT_RESUME_BUFFER_MS);
        expect(h.deps.continueSession).not.toHaveBeenCalled();
        if (kind === 'cancel') h.guard.noteUserAction(route.sessionId);
        h.timers[0].fn();
        h.timers[0].fn();
        await h.flush();
        expect(h.deps.continueSession).toHaveBeenCalledTimes(kind === 'cancel' ? 0 : 1);
      } finally { release(); }
    },
  );

  it.each(['explicit', 'unbound', 'other-task', 'api', 'bridge', 'hosted', 'stale', 'released', 'ssh', 'remote'] as const)(
    'keeps local Claude quota attribution scoped to the current task: %s', async kind => {
      const { route, deps } = remoteResetHarness();
      route.agentDeviceId = kind === 'remote' ? 'target' : null;
      route.remoteHostId = kind === 'ssh' ? 'ssh' : null;
      route.providerId = kind === 'explicit' ? 'anthropic' : kind === 'api' ? 'gateway' : null;
      deps.readRemoteProviders.mockResolvedValue([]);
      deps.localFamilyOf.mockImplementation(subscriptionFamilyOf);
      let stale = false;
      const release = registerSessionSubscriptionAccount(kind === 'other-task' ? 'other' : route.sessionId, {
        id: 'account', contextProviderId: kind === 'bridge' ? undefined : 'anthropic', configDir: 'test',
        assertCurrent() { if (stale) throw new Error('Disconnected'); }, readState: vi.fn(),
      }, 'default', { deviceHosted: kind === 'hosted' });
      try {
        if (kind === 'unbound' || kind === 'explicit') release();
        stale = kind === 'stale';
        const readPoolReset = vi.fn(async () => { if (kind === 'released') release(); return RESET_AT; });
        expect(await resolveSessionUsageReset(route, { ...LIMIT, usageResetAt: RESET_AT }, { ...deps, readPoolReset }))
          .toBe(kind === 'explicit' ? RESET_AT : null);
        expect(readPoolReset).toHaveBeenCalledTimes(kind === 'explicit' || kind === 'released' ? 1 : 0);
        expect(deps.readLocalLimit).not.toHaveBeenCalled();
      } finally { release(); }
    },
  );

  it.each(['local', 'remote-device', 'ssh'] as const)('reads the plan reset only for local routes: %s', async location => {
    const route: SessionUsageRoute = { sessionId: 'zhipu', agentKind: 'claude-code', providerId: 'plan',
      modelId: 'glm-5.3-flash', agentDeviceId: location === 'remote-device' ? 'target' : null,
      remoteHostId: location === 'ssh' ? 'ssh-host' : null, sdkSessionId: null };
    const readLocalPlanLimit = vi.fn(async () => ({ limited: true, resetAtMs: RESET_AT }));
    const deps = {
      now: () => NOW, scopeKey: () => 'owner', localFamilyOf: vi.fn(() => null), readRemoteProviders: vi.fn(async () => []),
      readLocalPlanLimit, readLocalLimit: vi.fn(), readRemoteLimit: vi.fn(), unavailable: vi.fn(),
    } satisfies SessionUsageResetDeps;
    await expect(resolveSessionUsageReset(route, LIMIT, deps)).resolves.toBe(location === 'local' ? RESET_AT : null);
    if (location === 'local') expect(readLocalPlanLimit).toHaveBeenCalledWith(route);
    else expect(readLocalPlanLimit).not.toHaveBeenCalled();
    expect(deps.readLocalLimit).not.toHaveBeenCalled();
  });

  it.each(['device', 'ssh'])('requires a zone for a remote Codex gateway clock over %s', async location => {
    const { route, provider, deps } = remoteResetHarness();
    provider.auth = { method: 'apiKey' };
    route.agentKind = 'codex';
    route.providerId = provider.id;
    route.agentDeviceId = location === 'device' ? 'target' : null;
    route.remoteHostId = location === 'ssh' ? 'ssh-host' : null;
    deps.now = () => Date.parse('2026-12-23T19:40:00Z');
    const signals = { codexErrorInfo: 'usageLimitExceeded', errorStatus: 429, message: 'try again at 7:50 PM' };
    expect(await resolveSessionUsageReset(route, signals, deps)).toBeNull();
    expect(await resolveSessionUsageReset(route, { ...signals, message: signals.message + ' (UTC)' }, deps))
      .toBe(Date.parse('2026-12-23T19:50:00Z'));
    expect(deps.readLocalLimit).not.toHaveBeenCalled();
    expect(deps.readRemoteLimit).not.toHaveBeenCalled();
  });

  it('waits and resumes a remote implicit Claude route using its target account', async () => {
    const { route, provider, deps: resetDeps } = remoteResetHarness();
    const h = harness({ resolveResetAt: (_id, signals) => resolveSessionUsageReset(route, signals, resetDeps) });
    expect(await h.guard.onTurnError('remote-implicit', LIMIT)).toBe(true);
    expect(resetDeps.readRemoteLimit).toHaveBeenCalledWith({ ...route, providerId: provider.id }, 'claude');
    expect(resetDeps.readLocalLimit).not.toHaveBeenCalled();
    expect(h.deps.arm).toHaveBeenCalledWith('remote-implicit', 1, RESET_AT + USAGE_LIMIT_RESUME_BUFFER_MS);
    await h.fireLast();
    expect(h.deps.continueSession).toHaveBeenCalledOnce();
  });

  it.each(['structured', 'zoned-text', 'bare-clock', 'unknown'] as const)(
    'uses only trustworthy remote reset hints: %s', async (kind) => {
      const { route, deps } = remoteResetHarness();
      deps.now = () => Date.parse('2026-11-17T10:00:00Z');
      const reset = Date.parse('2026-11-17T11:00:00Z');
      deps.readRemoteLimit.mockResolvedValue(null);
      const signals = kind === 'structured' ? { ...LIMIT, usageResetAt: reset }
        : { ...LIMIT, message: kind === 'zoned-text' ? "You've hit your limit · resets 7pm (Asia/Shanghai)"
          : kind === 'bare-clock' ? "You've hit your limit · resets 7pm" : LIMIT.message };
      expect(await resolveSessionUsageReset(route, signals, deps)).toBe(
        kind === 'structured' || kind === 'zoned-text' ? reset : null,
      );
      expect(deps.readLocalLimit).not.toHaveBeenCalled();
      if (kind === 'structured') expect(deps.readRemoteLimit).not.toHaveBeenCalled();
    },
  );

  it.each(['gateway', 'missing', 'unavailable', 'owner-changed', 'same-id-local-subscription'] as const)(
    'does not acquire local subscription semantics for a remote %s', async (kind) => {
      const h = remoteResetHarness();
      h.deps.localFamilyOf.mockReturnValue('claude');
      if (kind === 'gateway' || kind === 'same-id-local-subscription') h.provider.auth = { method: 'apiKey' };
      if (kind === 'same-id-local-subscription') h.route.providerId = h.provider.id;
      if (kind === 'missing') h.deps.readRemoteProviders.mockResolvedValue([]);
      if (kind === 'unavailable') h.deps.readRemoteProviders.mockRejectedValue(new Error('offline'));
      if (kind === 'owner-changed') h.deps.readRemoteProviders.mockImplementation(async () => { h.changeOwner(); return [h.provider]; });
      expect(await resolveSessionUsageReset(h.route, { ...LIMIT, usageResetAt: RESET_AT }, h.deps)).toBeNull();
      expect(h.deps.readLocalLimit).not.toHaveBeenCalled();
      expect(h.deps.readRemoteLimit).not.toHaveBeenCalled();
    },
  );

  it('retains explicit remote builtin hints offline and never queries local quota for SSH', async () => {
    const h = remoteResetHarness();
    h.route.providerId = 'anthropic';
    expect(await resolveSessionUsageReset(h.route, { ...LIMIT, usageResetAt: RESET_AT }, h.deps)).toBe(RESET_AT);
    expect(h.deps.readRemoteProviders).not.toHaveBeenCalled();
    h.route.remoteHostId = 'ssh';
    h.deps.localFamilyOf.mockReturnValue('claude');
    expect(await resolveSessionUsageReset(h.route, LIMIT, h.deps)).toBeNull();
    expect(h.deps.readLocalLimit).not.toHaveBeenCalled();
    expect(h.deps.readRemoteLimit).not.toHaveBeenCalled();
  });

  it.each([
    { method: 'apiKey', access: 'api' },
    { method: 'apiKey', access: 'subscription' },
    { method: 'oauth', access: 'api' },
    { method: 'oauth', access: 'subscription' },
  ] as const)('checks auth and access before scheduling $method/$access native routes', async ({ method, access }) => {
    const reset = remoteResetHarness();
    reset.provider.auth = { method, native: 'codex' };
    reset.provider.access = access === 'subscription' ? { kind: access, product: 'ChatGPT' } : { kind: access };
    const h = harness({ resolveResetAt: (_id, signals) => resolveSessionUsageReset(reset.route, signals, reset.deps) });
    const subscription = method === 'oauth' && access === 'subscription';
    expect(await h.guard.onTurnError('remote-auth', { ...LIMIT, usageResetAt: RESET_AT })).toBe(subscription);
    expect(h.timers).toHaveLength(subscription ? 1 : 0);
    expect(reset.deps.readRemoteLimit).not.toHaveBeenCalled();
    expect(reset.deps.readLocalLimit).not.toHaveBeenCalled();
  });

  it.each([
    { pool: 'anthropic' as const, expectedFamily: 'claude' as const, id: 'anthropic-sub-a1b2c3d4' },
    { pool: 'openai' as const, expectedFamily: 'codex' as const, id: 'openai-sub-12345678' },
  ])('resolves remote reset limit for created $pool subscription provider', async ({ pool, expectedFamily, id }) => {
    const reset = remoteResetHarness();
    reset.route.providerId = id;
    reset.provider.id = id;
    reset.provider.auth = { method: 'oauth' };
    reset.provider.subscriptionPool = pool;
    reset.provider.access = { kind: 'subscription', product: pool === 'anthropic' ? 'Claude' : 'ChatGPT' };
    reset.deps.readRemoteLimit.mockResolvedValue({ limited: true, resetAtMs: RESET_AT });
    expect(await resolveSessionUsageReset(reset.route, LIMIT, reset.deps)).toBe(RESET_AT);
    expect(reset.deps.readRemoteLimit).toHaveBeenCalledWith(
      expect.objectContaining({ providerId: id }),
      expectedFamily,
    );
  });

  it('prefers an earlier pool reset over a longer single-account reset and falls back if pool read fails', async () => {
    const reset = remoteResetHarness();
    reset.route.providerId = 'anthropic';
    const longReset = NOW + 3 * 24 * 60 * 60 * 1000;
    const soonReset = NOW + 37 * 60 * 1000;
    const readPoolReset = vi.fn(async () => soonReset);
    expect(await resolveSessionUsageReset(
      reset.route,
      { ...LIMIT, usageResetAt: longReset },
      { ...reset.deps, readPoolReset },
    )).toBe(soonReset);
    readPoolReset.mockRejectedValueOnce(new Error('offline'));
    expect(await resolveSessionUsageReset(
      reset.route,
      { ...LIMIT, usageResetAt: longReset },
      { ...reset.deps, readPoolReset },
    )).toBe(longReset);
  });

  it.each(['stop', 'new-input'] as const)('discards remote directory results after %s', async (action) => {
    const reset = remoteResetHarness();
    let finish!: (views: ProviderView[]) => void;
    reset.deps.readRemoteProviders.mockReturnValue(new Promise(r => { finish = r; }));
    const h = harness({ resolveResetAt: (_id, signals) => resolveSessionUsageReset(reset.route, signals, reset.deps) });
    const pending = h.guard.onTurnError('remote-implicit', LIMIT);
    await Promise.resolve();
    if (action === 'stop') h.guard.noteSessionClosed('remote-implicit');
    else h.guard.noteUserAction('remote-implicit');
    finish([reset.provider]);
    await pending;
    expect(h.deps.arm).not.toHaveBeenCalled();
    expect(h.timers).toHaveLength(0);
  });

  it.each([
    ['local', ' Try again at 7:50 PM.', '19:00:00', 20],
    ['local', ' Try again at 7:50 PM.', '19:49:59', 20],
    ['local', ' Try again at 7:50 PM.', '19:50:00', 20],
    ['local', ' Try again at 7:50 PM.', '19:50:15', 20],
    ['local', ' Try again at Dec 27th, 2026 7:50 PM.', '19:00:00', 27],
    ['ssh', ' Try again at 7:50 PM.', '19:00:00', null],
    ['remote-device', ' Try again at 7:50 PM.', '19:00:00', null],
    ['unknown', '', '19:00:00', null],
  ] as const)('handles a custom Codex gateway reset clock: %s%s at %s', async (kind, hint, clock, day) => {
    const now = new Date(`2026-12-20T${clock}`).getTime();
    const message = '429 usage_limit_reached: The usage limit has been reached.' + hint;
    const queue = createAsyncQueue<AgentEvent>();
    translateErrorNotification({ threadId: 't', turnId: 'u', willRetry: false,
      error: { message, codexErrorInfo: 'usageLimitExceeded' } },
      queue, { rt: newCodexRuntimeState(), log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() } });
    queue.end();
    const events: AgentEvent[] = [];
    for await (const event of queue) events.push(event);
    expect(events).toHaveLength(1);
    const parsed = readTerminalTurnErrorSignals(events[0], events[0]);
    const route: SessionUsageRoute = { sessionId: 'child', agentKind: 'codex', providerId: 'gateway-a',
      modelId: 'model-a', agentDeviceId: kind === 'remote-device' ? 'device' : null,
      remoteHostId: kind === 'ssh' ? 'host' : null, sdkSessionId: 'native' };
    const readLocalLimit = vi.fn();
    const readPoolReset = vi.fn();
    const h = harness({ now: () => now, resolveResetAt: (_id, signals) =>
      resolveSessionUsageReset(route, signals, {
        now: () => now, scopeKey: () => 'owner', localFamilyOf: subscriptionFamilyOf,
        readLocalLimit, readPoolReset, readRemoteProviders: async () => [], readRemoteLimit: vi.fn(), unavailable: vi.fn(),
      }) });
    expect(await h.guard.onTurnError(route.sessionId, { ...parsed.signals, message: parsed.message })).toBe(day !== null);
    expect(readLocalLimit).not.toHaveBeenCalled();
    expect(readPoolReset).not.toHaveBeenCalled();
    if (day !== null) {
      const resetAt = new Date(2026, 11, day, 19, 50).getTime();
      expect(h.timers).toHaveLength(1);
      expect(h.timers[0].delayMs).toBe(Math.max(0, resetAt - now) + USAGE_LIMIT_RESUME_BUFFER_MS);
      expect(h.deps.continueSession).not.toHaveBeenCalled();
      await h.fireLast();
      expect(h.deps.continueSession).toHaveBeenCalledOnce();
    } else expect(h.timers).toHaveLength(0);
  });

  it('schedules and continues a text-only five-hour limit at the stated reset time', async () => {
    const now = Date.parse('2026-11-11T10:00:00Z');
    const resumeAt = Date.parse('2026-11-11T13:30:00Z') + USAGE_LIMIT_RESUME_BUFFER_MS;
    const h = harness({ now: () => now, resolveResetAt: async (_id, signals) => readTurnUsageResetAt(signals, now) });
    expect(await h.guard.onTurnError('five-hour', {
      message: "You've hit your 5-hour limit · resets 2:30am (Pacific/Auckland)",
    })).toBe(true);
    expect(h.deps.arm).toHaveBeenCalledWith('five-hour', 1, resumeAt);
    expect(h.timers.at(-1)?.delayMs).toBe(resumeAt - now);
    expect(h.deps.continueSession).not.toHaveBeenCalled();
    await h.fireLast();
    expect(h.deps.continueSession).toHaveBeenCalledOnce();
  });

  it('waits for the structured Fable deadline and continues once when its timer fires', async () => {
    const h = harness({ resolveResetAt: async (_id, signals) => readTurnUsageResetAt(signals, NOW) });
    await h.guard.onTurnError('fable', {
      sdkError: 'rate_limit', usageResetAt: RESET_AT,
      message: "You've reached your Fable limit. Switch to another model to continue.",
    });
    expect(h.deps.arm).toHaveBeenCalledWith('fable', 1, RESET_AT + USAGE_LIMIT_RESUME_BUFFER_MS);
    expect(h.deps.continueSession).not.toHaveBeenCalled();
    expect(h.timers.at(-1)?.delayMs).toBe(RESET_AT - NOW + USAGE_LIMIT_RESUME_BUFFER_MS);
    await h.fireLast();
    expect(h.deps.continueSession).toHaveBeenCalledOnce();
  });

  it('restores the saved deadline and attempt budget; overdue startup waits buffer once', async () => {
    const h = harness();
    expect(h.guard.restore('restarted', 42, RESET_AT, 2)).toBe(true);
    expect(h.timers.at(-1)?.delayMs).toBe(RESET_AT - NOW);
    await h.fireLast();
    expect(h.deps.continueSession).toHaveBeenCalledWith('restarted', 42, expect.objectContaining({ attempt: 3 }));
    expect(h.guard.restore('overdue', 43, NOW - 1, 0)).toBe(true);
    expect(h.timers.at(-1)?.delayMs).toBe(USAGE_LIMIT_RESUME_BUFFER_MS);
    h.guard.suspend();
    expect(h.timers.at(-1)?.cleared).toBe(true);
    expect(h.guard.restore('capped', 44, RESET_AT, 3)).toBe(false);
  });

  it('does not arm a timer when persistence fails or cancellation wins the save', async () => {
    const failed = harness({ saveWait: async () => { throw new Error('disk full'); } });
    await failed.guard.onTurnError('s1', LIMIT);
    expect(failed.timers).toHaveLength(0);
    expect(failed.deps.cancel).toHaveBeenCalledWith('s1', 1);
    let release!: (saved: boolean) => void;
    const h = harness({ saveWait: () => new Promise(resolve => { release = resolve; }) });
    const scheduling = h.guard.onTurnError('s1', LIMIT);
    await h.flush();
    h.current.clear(); h.guard.noteUserAction('s1'); release(true);
    await scheduling;
    expect(h.timers).toHaveLength(0);
  });

  it('waits for scheduler capacity without consuming quota retries or spinning on restored quota', async () => {
    let available = false;
    const h = harness({ continueSession: vi.fn(async () => available ? 'resumed' : 'capacity-wait') });
    h.guard.onTurnError('scheduled', LIMIT);
    await h.flush();
    await h.guard.resumeRestored(async () => true);
    expect(h.deps.continueSession).toHaveBeenCalledOnce();
    expect(h.timers.at(-1)?.delayMs).toBe(USAGE_LIMIT_RESUME_BUFFER_MS);
    for (let index = 0; index < USAGE_LIMIT_MAX_CONSECUTIVE_RESUMES; index++) await h.fireLast();
    available = true;
    await h.fireLast();
    expect(h.deps.continueSession).toHaveBeenLastCalledWith('scheduled', 1, expect.objectContaining({ attempt: 1 }));
    expect(h.deps.cancel).not.toHaveBeenCalled();
  });

  it('reports unarmed waits so their scheduler run can settle', async () => {
    const h = harness({ resolveResetAt: async () => null });
    await expect(UsageLimitAutoResume.prototype.onTurnError.call(h.guard, 'scheduled', LIMIT, 42)).resolves.toBe(false);
    expect(h.deps.cancel).toHaveBeenCalledWith('scheduled', 42);
    expect(h.timers).toHaveLength(0);
  });

  it('cancels the wait if persisting a capacity deferral fails', async () => {
    const saveWait = vi.fn(async () => true);
    const h = harness({ saveWait, continueSession: vi.fn(async () => 'capacity-wait' as const) });
    await h.guard.onTurnError('scheduled', LIMIT);
    saveWait.mockRejectedValueOnce(new Error('disk full'));
    await h.fireLast();
    expect(h.deps.cancel).toHaveBeenCalledWith('scheduled', 1);
    expect(h.timers).toHaveLength(1);
    expect(h.current.size).toBe(0);
  });
  it('keeps a group quota wait until its timer even when the old account resets', async () => {
    const h = harness();
    h.guard.onTurnError('group', { usageLimit: true, providerGroupUsageLimit: { resetAtMs: RESET_AT } });
    await h.flush();
    const matches = vi.fn(async () => true);
    await h.guard.resumeRestored(matches);
    expect(matches).not.toHaveBeenCalled();
    expect(h.deps.continueSession).not.toHaveBeenCalled();
    await h.fireLast();
    expect(h.deps.continueSession).toHaveBeenCalledOnce();
  });

  it('resumes only matching armed waits after a reset and respects user cancellation', async () => {
    const h = harness();
    h.guard.onTurnError('matching', LIMIT); h.guard.onTurnError('other', LIMIT);
    await h.flush();
    await h.guard.resumeRestored(async id => id === 'matching');
    expect(h.deps.continueSession).toHaveBeenCalledOnce();
    expect(vi.mocked(h.deps.continueSession).mock.calls[0][0]).toBe('matching');
    h.current.clear();
    await h.guard.resumeRestored(async () => true);
    expect(h.deps.continueSession).toHaveBeenCalledOnce();
  });

  it('arms a wait after the reset plus buffer and continues the session when it fires', async () => {
    const h = harness();
    h.guard.onTurnError('s1', LIMIT);
    await h.flush();

    expect(h.deps.arm).toHaveBeenCalledWith('s1', 1, RESET_AT + USAGE_LIMIT_RESUME_BUFFER_MS);
    expect(h.timers).toHaveLength(1);
    expect(h.timers[0].delayMs).toBe(RESET_AT + USAGE_LIMIT_RESUME_BUFFER_MS - NOW);

    await h.fireLast();
    expect(h.deps.continueSession).toHaveBeenCalledWith('s1', 1, {
      reason: USAGE_LIMIT_RESET_AUTO_RESUME_REASON,
      attempt: 1,
      maxAttempts: USAGE_LIMIT_MAX_CONSECUTIVE_RESUMES,
      sessionTotal: 0,
    });
  });

  it('continues almost at once when another subscription account can take the task', async () => {
    const h = harness({ canSwitchAccount: vi.fn(async () => true) });
    h.guard.onTurnError('s1', LIMIT);
    await h.flush();
    expect(h.deps.resolveResetAt).not.toHaveBeenCalled();
    expect(h.deps.arm).toHaveBeenCalledWith('s1', 1, NOW + USAGE_LIMIT_ACCOUNT_SWITCH_DELAY_MS);
    await h.fireLast();
    expect(h.deps.continueSession).toHaveBeenCalledTimes(1);

    const group = harness({ canSwitchAccount: vi.fn(async () => true) });
    group.guard.onTurnError('s1', { ...LIMIT, providerGroupUsageLimit: { resetAtMs: RESET_AT } });
    await group.flush();
    expect(group.deps.canSwitchAccount).not.toHaveBeenCalled();
    expect(group.deps.arm).toHaveBeenCalledWith('s1', 1, RESET_AT + USAGE_LIMIT_RESUME_BUFFER_MS);
  });

  it.each(['no-pool', 'read-error', 'checked', 'denied', 'probe-error', 'owner-change'] as const)(
    'keeps local Codex pool evidence separate from switch admission: %s', async scenario => {
      const reset = remoteResetHarness();
      const route: SessionUsageRoute = { ...reset.route, agentKind: 'codex', providerId: 'openai', modelId: 'gpt-6', agentDeviceId: null };
      const canSwitchAccount = vi.fn(async () => {
        if (scenario === 'probe-error') throw new Error('probe failed');
        return false;
      });
      const h = harness({
        canSwitchAccount,
        resolveResetAt: (_id, signals) => resolveSessionUsageReset(route, signals, {
          ...reset.deps, localFamilyOf: () => 'codex',
          readPoolReset: async (_route, _family, onAvailable) => {
            if (scenario === 'read-error') throw new Error('read failed');
            if (scenario !== 'no-pool') onAvailable?.();
            if (scenario === 'owner-change') reset.changeOwner();
            return null;
          },
        }),
      });
      const options = scenario === 'checked' ? { accountSwitchChecked: true as const } : undefined;
      const signals = { codexErrorInfo: 'usageLimitExceeded', usageResetAt: RESET_AT };
      expect(await h.guard.onTurnError(route.sessionId, signals, options)).toBe(scenario !== 'owner-change');
      const rechecked = scenario === 'denied' || scenario === 'probe-error';
      expect(canSwitchAccount).toHaveBeenCalledTimes(scenario === 'checked' ? 0 : rechecked ? 2 : 1);
      if (scenario === 'owner-change') expect(h.deps.arm).not.toHaveBeenCalled();
      else expect(h.deps.arm).toHaveBeenCalledExactlyOnceWith(route.sessionId, 1, RESET_AT + USAGE_LIMIT_RESUME_BUFFER_MS);
    },
  );

  it.each(['stop', 'route-change', 'ineligible'] as const)(
    'discards a late account admission after %s', async action => {
      const probe = Promise.withResolvers<boolean>();
      const canSwitchAccount = vi.fn(async () => false).mockResolvedValueOnce(false).mockReturnValueOnce(probe.promise);
      const isEligible = vi.fn<UsageLimitAutoResumeDeps['isEligible']>(async (_id, options) =>
        action !== 'ineligible' || !options?.accountSwitch);
      const h = harness({ canSwitchAccount, isEligible, resolveResetAt: async () => ({ resetAt: RESET_AT, recheckAccountSwitch: true }) });
      const pending = h.guard.onTurnError('limited', LIMIT);
      await h.flush();
      expect(canSwitchAccount).toHaveBeenCalledTimes(2);
      if (action === 'stop') h.guard.noteSessionClosed('limited');
      if (action === 'route-change') h.guard.noteUserAction('limited');
      probe.resolve(true);
      expect(await pending).toBe(false);
      if (action === 'ineligible') expect(isEligible).toHaveBeenLastCalledWith('limited', { accountSwitch: true });
      expect(h.deps.arm).not.toHaveBeenCalled();
      expect(h.timers).toHaveLength(0);
    },
  );

  it('uses an earlier groupResetAtMs option instead of waiting for a later bound-account reset', async () => {
    const soonReset = NOW + 37 * 60 * 1000;
    const laterReset = NOW + 3 * 24 * 60 * 60 * 1000;
    const h = harness({ resolveResetAt: vi.fn(async () => laterReset) });
    await h.guard.onTurnError('s1', LIMIT, { accountSwitchChecked: true, groupResetAtMs: soonReset });
    expect(h.deps.arm).toHaveBeenCalledWith('s1', 1, soonReset + USAGE_LIMIT_RESUME_BUFFER_MS);
  });

  it('does not wait without a usable reset time or for an ineligible session', async () => {
    const noReset = harness({ resolveResetAt: vi.fn(async () => null) });
    noReset.guard.onTurnError('s1', LIMIT);
    await noReset.flush();
    expect(noReset.deps.arm).not.toHaveBeenCalled();

    const tooFar = harness({ resolveResetAt: vi.fn(async () => NOW + 30 * 24 * 60 * 60 * 1000) });
    tooFar.guard.onTurnError('s1', LIMIT);
    await tooFar.flush();
    expect(tooFar.deps.arm).not.toHaveBeenCalled();

    const goal = harness({ isEligible: vi.fn(async () => false) });
    goal.guard.onTurnError('s1', LIMIT);
    await goal.flush();
    expect(goal.deps.resolveResetAt).not.toHaveBeenCalled();
    expect(goal.deps.arm).not.toHaveBeenCalled();

    const other = harness();
    other.guard.onTurnError('s1', { message: 'Connection closed mid-response' });
    await other.flush();
    expect(other.deps.isEligible).not.toHaveBeenCalled();
  });

  it('skips the continuation when the user already took over', async () => {
    const h = harness();
    h.guard.onTurnError('s1', LIMIT);
    await h.flush();
    h.current.clear();
    await h.fireLast();
    expect(h.deps.continueSession).not.toHaveBeenCalled();
  });

  it('re-checks eligibility when the timer fires (e.g. Goal started meanwhile)', async () => {
    const isEligible = vi.fn(async () => true);
    const h = harness({ isEligible });
    h.guard.onTurnError('s1', LIMIT);
    await h.flush();
    isEligible.mockResolvedValue(false);
    await h.fireLast();
    expect(h.deps.continueSession).not.toHaveBeenCalled();
    expect(h.deps.cancel).toHaveBeenCalledWith('s1', 1);
  });

  it('withdraws the wait when the continuation does not start', async () => {
    for (const continueSession of [
      vi.fn(async () => 'no-progress' as const),
      vi.fn(async () => {
        throw new Error('db read failed');
      }),
    ]) {
      const h = harness({ continueSession });
      h.guard.onTurnError('s1', LIMIT);
      await h.flush();
      await h.fireLast();
      expect(h.deps.cancel).toHaveBeenCalledWith('s1', 1);
    }
    const ok = harness();
    ok.guard.onTurnError('s1', LIMIT);
    await ok.flush();
    await ok.fireLast();
    expect(ok.deps.cancel).not.toHaveBeenCalled();
  });

  it('stops after the consecutive cap until progress or a human action resets it', async () => {
    const h = harness();
    for (let i = 0; i < USAGE_LIMIT_MAX_CONSECUTIVE_RESUMES; i += 1) {
      h.guard.onTurnError('s1', LIMIT);
      await h.flush();
      await h.fireLast();
    }
    expect(h.deps.continueSession).toHaveBeenCalledTimes(USAGE_LIMIT_MAX_CONSECUTIVE_RESUMES);

    h.guard.onTurnError('s1', LIMIT);
    await h.flush();
    expect(h.deps.arm).toHaveBeenCalledTimes(USAGE_LIMIT_MAX_CONSECUTIVE_RESUMES);

    h.guard.noteProgress('s1');
    h.guard.onTurnError('s1', LIMIT);
    await h.flush();
    expect(h.deps.arm).toHaveBeenCalledTimes(USAGE_LIMIT_MAX_CONSECUTIVE_RESUMES + 1);
  });

  it('drops a stale resolution when a newer error arrives, and clears timers on user action', async () => {
    let release!: (value: number) => void;
    const first = new Promise<number>((resolve) => { release = resolve; });
    const resolveResetAt = vi
      .fn<UsageLimitAutoResumeDeps['resolveResetAt']>()
      .mockReturnValueOnce(first)
      .mockResolvedValue(RESET_AT);
    const h = harness({ resolveResetAt });
    h.guard.onTurnError('s1', LIMIT);
    h.guard.onTurnError('s1', LIMIT);
    await h.flush();
    release(RESET_AT + 999);
    await h.flush();
    expect(h.deps.arm).toHaveBeenCalledTimes(1);
    expect(h.deps.arm).toHaveBeenCalledWith('s1', 2, RESET_AT + USAGE_LIMIT_RESUME_BUFFER_MS);

    h.guard.noteUserAction('s1');
    expect(h.timers.at(-1)!.cleared).toBe(true);
  });

  it('drops an in-flight resolution once the user takes over or the task closes', async () => {
    for (const interrupt of ['noteUserAction', 'noteSessionClosed'] as const) {
      let release!: (value: number) => void;
      const pending = new Promise<number>((resolve) => { release = resolve; });
      const h = harness({ resolveResetAt: vi.fn(() => pending) });
      h.guard.onTurnError('s1', LIMIT);
      await h.flush();
      h.guard[interrupt]('s1');
      release(RESET_AT);
      await h.flush();
      expect(h.deps.arm).not.toHaveBeenCalled();
    }
  });

  it('does not resurrect consecutive budget or arm a stale wait when invalidated during capacity-wait', async () => {
    let releaseContinue!: (outcome: 'capacity-wait' | 'resumed') => void;
    let deferContinue = false;
    const saveWait = vi.fn(async () => true);
    const h = harness({
      saveWait,
      continueSession: vi.fn(async () => {
        if (!deferContinue) return 'resumed' as const;
        return new Promise<'capacity-wait' | 'resumed'>((resolve) => { releaseContinue = resolve; });
      }),
    });

    for (let i = 0; i < USAGE_LIMIT_MAX_CONSECUTIVE_RESUMES - 1; i += 1) {
      await h.guard.onTurnError('s1', LIMIT);
      await h.fireLast();
    }
    deferContinue = true;
    await h.guard.onTurnError('s1', LIMIT);
    const armCountBeforeFire = vi.mocked(h.deps.arm).mock.calls.length;
    const saveCountBeforeFire = saveWait.mock.calls.length;
    const timerCountBeforeFire = h.timers.length;
    h.timers.at(-1)!.fn();
    await h.flush();

    h.guard.noteUserAction('s1');
    releaseContinue('capacity-wait');
    await h.flush();

    expect(h.deps.arm).toHaveBeenCalledTimes(armCountBeforeFire);
    expect(saveWait).toHaveBeenCalledTimes(saveCountBeforeFire);
    expect(h.timers).toHaveLength(timerCountBeforeFire);

    deferContinue = false;
    expect(await h.guard.onTurnError('s1', LIMIT)).toBe(true);
    await h.fireLast();
    expect(h.deps.continueSession).toHaveBeenLastCalledWith('s1', expect.any(Number), expect.objectContaining({ attempt: 1 }));
  });

  it('does not schedule a zombie timer when suspended or restored while capacity-wait saveWait is in flight', async () => {
    let releaseSave!: (saved: boolean) => void;
    let deferSave = false;
    const saveWait = vi.fn(async () => {
      if (!deferSave) return true;
      return new Promise<boolean>((resolve) => { releaseSave = resolve; });
    });
    const h = harness({
      saveWait,
      continueSession: vi.fn(async () => 'capacity-wait' as const),
    });

    await h.guard.onTurnError('s1', LIMIT);
    deferSave = true;
    h.timers.at(-1)!.fn();
    await h.flush();

    h.guard.suspend();
    const timersAfterSuspend = h.timers.length;
    releaseSave(true);
    await h.flush();
    expect(h.timers).toHaveLength(timersAfterSuspend);

    deferSave = false;
    const h2 = harness({
      saveWait: vi.fn(async () => {
        if (!deferSave) return true;
        return new Promise<boolean>((resolve) => { releaseSave = resolve; });
      }),
      continueSession: vi.fn(async () => 'capacity-wait' as const),
    });
    await h2.guard.onTurnError('s1', LIMIT);
    deferSave = true;
    h2.timers.at(-1)!.fn();
    await h2.flush();

    expect(h2.guard.restore('s1', 99, RESET_AT, 0)).toBe(true);
    const restoredTimer = h2.timers.at(-1)!;
    const timersAfterRestore = h2.timers.length;
    releaseSave(true);
    await h2.flush();

    expect(h2.timers).toHaveLength(timersAfterRestore);
    expect(restoredTimer.cleared).toBe(false);
  });

  it('does not cancel a suspended wait when in-flight eligibility or reset resolution finishes late', async () => {
    let releaseEligible!: (eligible: boolean) => void;
    let deferEligible = false;
    const h = harness({
      isEligible: vi.fn(async () => {
        if (!deferEligible) return true;
        return new Promise<boolean>((resolve) => { releaseEligible = resolve; });
      }),
    });
    await h.guard.onTurnError('s1', LIMIT);
    deferEligible = true;
    h.timers.at(-1)!.fn();
    await h.flush();

    h.guard.suspend();
    releaseEligible(false);
    await h.flush();
    expect(h.deps.cancel).not.toHaveBeenCalled();

    let releaseReset!: (value: number | null) => void;
    const h2 = harness({
      resolveResetAt: vi.fn(() => new Promise<number | null>((resolve) => { releaseReset = resolve; })),
    });
    const pending = h2.guard.onTurnError('s2', LIMIT);
    await h2.flush();
    h2.guard.suspend();
    releaseReset(null);
    await expect(pending).resolves.toBe(false);
    expect(h2.deps.cancel).not.toHaveBeenCalled();
  });
});

describe('Gemini paid input tokens per minute (#11719)', () => {
  const metric = 'generativelanguage.googleapis.com/generate_content_paid_tier_input_token_count';
  const error = { code: 429, status: 'RESOURCE_EXHAUSTED',
    message: `Quota exceeded for metric: ${metric}, limit: 2000000. Generate content input tokens per minute limit exceeded on Tier 1. Please retry in 56.598211013s.`,
    details: [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '56s' }] };
  const message = JSON.stringify({ error: { message: JSON.stringify({ error }) } });

  it('staggers minute-limit waits and preserves future deadlines across restart', async () => {
    const random = vi.fn().mockReturnValueOnce(0).mockReturnValueOnce(0.5).mockReturnValue(0.25);
    const h = harness({ random });
    await Promise.all(['first', 'second'].map(id => h.guard.onTurnError(id, { message })));
    expect(h.timers.map(timer => timer.delayMs)).toEqual([56_599, 71_599]);
    expect(h.deps.arm).toHaveBeenCalledWith('second', 2, NOW + 71_599);
    h.guard.suspend();
    expect(h.guard.restore('second', 3, NOW + 71_599, 0, false, true)).toBe(true);
    expect(h.guard.restore('first', 4, NOW - 1, 0, false, true)).toBe(true);
    expect(h.timers.slice(-2).map(timer => timer.delayMs)).toEqual([71_599, 7_500]);
  });

  it('uses the later Google hint, bypasses subscription checks and retries once', async () => {
    const h = harness();
    expect(await h.guard.onTurnError('api', { message })).toBe(true);
    expect(h.deps.resolveResetAt).not.toHaveBeenCalled();
    expect(h.timers[0]?.delayMs).toBe(56_599);
    await h.fireLast();
    expect(h.deps.continueSession).toHaveBeenCalledWith('api', 1, expect.objectContaining({ attempt: 1, maxAttempts: 1 }));
    expect(await h.guard.onTurnError('api', { message })).toBe(false);
    expect(h.timers).toHaveLength(1);
  });

  it('invalidates a due callback when the user takes over', async () => {
    const h = harness();
    await h.guard.onTurnError('api', { message });
    h.guard.noteUserAction('api');
    h.timers[0]!.fn();
    await h.flush();
    expect(h.deps.continueSession).not.toHaveBeenCalled();
  });
});

describe('direct ACP live wait guard', () => {
  it('cancels instead of continuing once the stored route or status changed', async () => {
    const isLiveAcpWaitValid = vi.fn(async () => false);
    const saveWait = vi.fn(async () => true);
    const h = harness({ isLiveAcpWaitValid, saveWait });
    const guard = { route: '["acp",null,"fixture",null,null]', savedAt: NOW };
    expect(await h.guard.onTurnError('s1', LIMIT, { liveAcpResetAt: RESET_AT, liveAcpGuard: guard })).toBe(true);
    expect(saveWait).not.toHaveBeenCalled();
    await h.fireLast();
    expect(isLiveAcpWaitValid).toHaveBeenCalledWith('s1', guard);
    expect(h.deps.continueSession).not.toHaveBeenCalled();
    expect(h.deps.cancel).toHaveBeenCalledWith('s1', 1);
  });

  it('continues while the stored route and status remain current', async () => {
    const isLiveAcpWaitValid = vi.fn(async () => true);
    const h = harness({ isLiveAcpWaitValid });
    const guard = { route: '["acp",null,"fixture",null,null]', savedAt: NOW };
    expect(await h.guard.onTurnError('s1', LIMIT, { liveAcpResetAt: RESET_AT, liveAcpGuard: guard })).toBe(true);
    await h.fireLast();
    expect(isLiveAcpWaitValid).toHaveBeenCalledWith('s1', guard);
    expect(h.deps.continueSession).toHaveBeenCalledTimes(1);
  });
});

describe('usage limit wait row validation', () => {
  const row = {
    status: 'active', agentKind: 'acp', providerId: null, model: 'fixture',
    agentDeviceId: null, remoteHostId: null, clearedAt: null, userSendAt: null,
  };
  const guard = { savedAt: NOW, route: usageLimitSavedRoute(row) };

  it('rejects route, status, clear-boundary, and user-send changes', () => {
    expect(isUsageLimitWaitRowCurrent(row, guard)).toBe(true);
    expect(isUsageLimitWaitRowCurrent({ ...row, status: 'archived' }, guard)).toBe(false);
    expect(isUsageLimitWaitRowCurrent({ ...row, status: 'deleted' }, guard)).toBe(false);
    expect(isUsageLimitWaitRowCurrent({ ...row, agentKind: 'claude-code' }, guard)).toBe(false);
    expect(isUsageLimitWaitRowCurrent({ ...row, providerId: 'other' }, guard)).toBe(false);
    expect(isUsageLimitWaitRowCurrent({ ...row, model: 'other' }, guard)).toBe(false);
    expect(isUsageLimitWaitRowCurrent({ ...row, agentDeviceId: 'device-2' }, guard)).toBe(false);
    expect(isUsageLimitWaitRowCurrent({ ...row, remoteHostId: 'remote-2' }, guard)).toBe(false);
    expect(isUsageLimitWaitRowCurrent({ ...row, clearedAt: NOW }, guard)).toBe(false);
    expect(isUsageLimitWaitRowCurrent({ ...row, userSendAt: NOW + 1 }, guard)).toBe(false);
    expect(isUsageLimitWaitRowCurrent(null, guard)).toBe(false);
  });
});
