import { describe, expect, it, vi } from 'vitest';
import type { MobileCodexRateLimitsResult } from '@cindy/maker-shared/device-link-contract';
import { CodexRateLimitResetRejectedError } from '../codexRateLimitReset';
import {
  CodexResetAutoUse,
  DEFAULT_CODEX_RESET_AUTO_USE,
  classifyCodexResetAutoUseError,
  resolveCodexAutoUseAccountChangeAction,
  shouldResetCodexAutoUseBackoffForAccountChange,
  type CodexResetAutoUseDeps,
} from '../codexResetAutoUse';

// Tier unit: observable redemption/resume boundaries. Fake time and RPC, never real credits.
const NOW = 1_800_000_000_000;
const DAY = 86_400_000;
function snapshot(): MobileCodexRateLimitsResult {
  return { account: { email: null, accountId: null, planType: 'plus' },
    rateLimits: { secondary: { usedPercent: 99.5, windowMinutes: 10080, resetsAt: (NOW + 4 * DAY) / 1000 } },
    rateLimitsByLimitId: null,
    rateLimitResetCredits: { availableCount: 1, credits: [] },
    resetOffer: { idempotencyKey: 'credit-key', expiresAt: (NOW + 2 * DAY) / 1000, validUntil: NOW + 600_000 },
    autoUse: { accountKey: 'account', settings: { ...DEFAULT_CODEX_RESET_AUTO_USE, enabled: true }, customized: true, lastUsedAt: null } };
}
function harness(value = snapshot()) {
  let now = NOW;
  let scope = 'owner';
  const deps: CodexResetAutoUseDeps = {
    scope: () => scope, now: () => now,
    read: vi.fn(async () => value), authorized: vi.fn(() => true),
    consume: vi.fn(async () => ({ outcome: 'reset' as const, rateLimits: null })),
    record: vi.fn(async () => {}), refreshWeb: vi.fn(async () => {}), restored: vi.fn(async () => {}), warn: vi.fn(),
  };
  const engine = new CodexResetAutoUse(deps);
  return { value, deps, engine, advance: (ms = 60_000) => { now += ms; }, switchOwner: () => { scope = 'another'; } };
}
describe('automatic Codex reset', () => {
  it.each([
    ['three days', 3, 99.5, true], ['custom seven days', 7, 99.5, false],
    ['unlimited', 0, 100, true], ['exactly one percent', 0, 99, false],
  ])('checks the weekly threshold: %s', async (_name, days, used, expected) => {
    const h = harness(); h.value.autoUse!.settings.minimumDays = days;
    h.value.rateLimits.secondary!.usedPercent = used;
    await h.engine.check('openai');
    expect(h.deps.consume).toHaveBeenCalledTimes(expected ? 1 : 0);
  });
  it.each([30, 60])('uses the selected expiry lead of %i minutes independently', async minutes => {
    const h = harness(); h.value.autoUse!.settings.expiryMinutes = minutes;
    h.value.autoUse!.settings.lowQuota = false;
    h.value.rateLimits.secondary!.usedPercent = 20;
    h.value.resetOffer!.expiresAt = (NOW + 48 * 60_000) / 1000;
    await h.engine.check('openai');
    expect(h.deps.consume).toHaveBeenCalledTimes(minutes === 60 ? 1 : 0);
  });
  // Regression: the top-level snapshot may be the last model-specific bucket received.
  it.each([[100, 20, false], [20, 100, true]])('uses generic quota when model quota is %i and generic is %i', async (model, generic, expected) => {
    const h = harness();
    h.value.rateLimits.secondary!.usedPercent = model;
    h.value.rateLimitsByLimitId = {
      spark: { ...h.value.rateLimits, limitId: 'spark', limitName: 'GPT-5.3-Codex-Spark' },
      codex: { secondary: { ...h.value.rateLimits.secondary!, usedPercent: generic } },
    };
    await h.engine.check('openai');
    expect(h.deps.consume).toHaveBeenCalledTimes(expected ? 1 : 0);
  });
  it('skips full quotas, unknown windows and a separate model bucket', async () => {
    for (const used of [0, NaN]) {
      const h = harness(); h.value.rateLimits.secondary!.usedPercent = used;
      h.value.resetOffer!.expiresAt = (NOW + 60_000) / 1000;
      await h.engine.check('openai'); expect(h.deps.consume).not.toHaveBeenCalled();
    }
    const h = harness(); h.value.rateLimits.secondary!.usedPercent = 0;
    h.value.rateLimitsByLimitId = { other: { secondary: { usedPercent: 100, windowMinutes: 10080, resetsAt: (NOW + 4 * DAY) / 1000 } } };
    await h.engine.check('openai'); expect(h.deps.consume).not.toHaveBeenCalled();
  });
  it('coalesces concurrent checks and resumes after a confirmed refresh', async () => {
    const h = harness(); await Promise.all([h.engine.check('openai'), h.engine.check('openai')]);
    expect(h.deps.consume).toHaveBeenCalledExactlyOnceWith('openai', 'credit-key', expect.any(Function));
    expect(h.deps.record).toHaveBeenCalledOnce(); expect(h.deps.restored).toHaveBeenCalledOnce();
    await h.engine.check('openai'); expect(h.deps.consume).toHaveBeenCalledOnce();
  });
  it('does not redeem after settings are disabled or the owner changes during a read', async () => {
    const h = harness(); vi.mocked(h.deps.authorized).mockReturnValue(false);
    await h.engine.check('openai'); expect(h.deps.consume).not.toHaveBeenCalled();
    const switched = harness(); vi.mocked(switched.deps.read).mockImplementation(async () => { switched.switchOwner(); return switched.value; });
    await switched.engine.check('openai'); expect(switched.deps.consume).not.toHaveBeenCalled();
  });
  it('retries only its own ambiguous attempt with the same key, never a manual attempt', async () => {
    const h = harness(); vi.mocked(h.deps.consume).mockRejectedValueOnce(new Error('connection lost'));
    await h.engine.check('openai'); h.value.resetOffer!.retryOnly = true; h.advance();
    await h.engine.check('openai');
    expect(h.deps.consume).toHaveBeenCalledTimes(2);
    expect(vi.mocked(h.deps.consume).mock.calls.map(call => call[1])).toEqual(['credit-key', 'credit-key']);
    const manual = harness(); manual.value.resetOffer!.retryOnly = true;
    await manual.engine.check('openai'); expect(manual.deps.consume).not.toHaveBeenCalled();
  });
  it('does not turn a failed receipt write into another redemption', async () => {
    const h = harness(); vi.mocked(h.deps.record).mockRejectedValue(new Error('disk full'));
    await h.engine.check('openai');
    expect(h.deps.consume).toHaveBeenCalledOnce(); expect(h.deps.restored).toHaveBeenCalledOnce();
  });
  // Regression: failed background probes previously retried every 60s without backoff.
  it('backs off consecutive failures up to 15 minutes and resets after a successful check', async () => {
    const h = harness();
    vi.mocked(h.deps.read).mockRejectedValue(new Error('probe unavailable'));
    // Expected failure cooldowns: 1m, 2m, 4m, 8m, 15m (cap), 15m (cap).
    const expectedMinutes = [1, 2, 4, 8, 15, 15];
    let expectedCalls = 0;
    for (const minutes of expectedMinutes) {
      await h.engine.check('openai');
      expectedCalls += 1;
      expect(h.deps.read).toHaveBeenCalledTimes(expectedCalls);
      expect(h.deps.warn).toHaveBeenCalledTimes(expectedCalls);
      // One millisecond before the backoff deadline is still skipped.
      h.advance(minutes * 60_000 - 1);
      await h.engine.check('openai');
      expect(h.deps.read).toHaveBeenCalledTimes(expectedCalls);
      h.advance(1);
    }
    // Recovery clears consecutive failures back to the normal 30s cooldown.
    vi.mocked(h.deps.read).mockResolvedValue(h.value);
    h.value.autoUse!.settings.enabled = false;
    await h.engine.check('openai');
    expect(h.deps.read).toHaveBeenCalledTimes(expectedCalls + 1);
    h.advance(30_000);
    await h.engine.check('openai');
    expect(h.deps.read).toHaveBeenCalledTimes(expectedCalls + 2);
  });
  it('clears failure backoff immediately on resetFailureBackoff without disturbing healthy cooldowns or other providers', async () => {
    const h = harness();
    vi.mocked(h.deps.read).mockRejectedValue(new Error('probe unavailable'));
    await h.engine.check('openai');
    h.advance(60_000);
    await h.engine.check('openai'); // now backed off for 2m
    await h.engine.check('openai-2');
    h.advance(60_000);
    await h.engine.check('openai-2'); // also backed off for 2m

    // Targeted reset only clears the target provider's failure backoff.
    h.engine.resetFailureBackoff('openai');
    await h.engine.check('openai');
    await h.engine.check('openai-2');
    expect(vi.mocked(h.deps.read).mock.calls.filter(([id]) => id === 'openai')).toHaveLength(3);
    expect(vi.mocked(h.deps.read).mock.calls.filter(([id]) => id === 'openai-2')).toHaveLength(2);

    // Owner-wide reset clears remaining backed-off providers without dropping a healthy cooldown.
    vi.mocked(h.deps.read).mockImplementation(async (id) => {
      if (id === 'healthy') {
        const clean = snapshot();
        clean.autoUse!.settings.enabled = false;
        return clean;
      }
      throw new Error('probe unavailable');
    });
    await h.engine.check('healthy');
    h.engine.resetFailureBackoff();
    await h.engine.check('healthy');
    await h.engine.check('openai-2');
    expect(vi.mocked(h.deps.read).mock.calls.filter(([id]) => id === 'healthy')).toHaveLength(1);
    expect(vi.mocked(h.deps.read).mock.calls.filter(([id]) => id === 'openai-2')).toHaveLength(3);
  });
  it('does not let an in-flight failure re-impose backoff after resetFailureBackoff', async () => {
    const h = harness();
    let rejectRead!: (err: Error) => void;
    vi.mocked(h.deps.read).mockImplementationOnce(() => new Promise((_res, rej) => { rejectRead = rej; }));
    const inflight = h.engine.check('openai');
    await Promise.resolve();
    h.engine.resetFailureBackoff('openai');
    rejectRead(new Error('stale probe failure'));
    await inflight;

    vi.mocked(h.deps.read).mockResolvedValue(h.value);
    await h.engine.check('openai');
    expect(h.deps.read).toHaveBeenCalledTimes(3); // failed read + recovery read + post-reset refresh
    expect(h.deps.consume).toHaveBeenCalledOnce();
  });
  // Regression: resetFailureBackoff() previously deleted healthy in-flight checks' cooldowns,
  // allowing concurrent pooled accounts to ping-pong every few seconds and wipe backoff.
  it('preserves healthy 30s cooldown when resetFailureBackoff fires during an in-flight check', async () => {
    const h = harness();
    h.value.rateLimits.secondary!.usedPercent = 20;
    h.value.resetOffer = null;
    vi.mocked(h.deps.refreshWeb).mockImplementation(async () => {
      // Simulate an owner-wide account notification arriving while a healthy check is in-flight.
      h.engine.resetFailureBackoff();
    });
    await h.engine.check('openai-account:a1');
    expect(h.deps.refreshWeb).toHaveBeenCalledWith('openai-account:a1', { redeemed: false });
    // Healthy 30s cooldown must survive the in-flight resetFailureBackoff call.
    await h.engine.check('openai-account:a1');
    h.advance(29_999);
    await h.engine.check('openai-account:a1');
    expect(h.deps.read).toHaveBeenCalledTimes(1);
    h.advance(1);
    await h.engine.check('openai-account:a1');
    expect(h.deps.read).toHaveBeenCalledTimes(2);
  });
  it('lets a backed-off provider retry immediately after resetFailureBackoff without hitting the 30s healthy cooldown', async () => {
    const h = harness();
    vi.mocked(h.deps.read).mockRejectedValueOnce(new Error('Subscription account unavailable'));
    await h.engine.check('openai-account:b');
    expect(h.deps.warn).toHaveBeenCalledWith({
      providerId: 'openai-account:b',
      stage: 'read',
      category: 'account_unavailable',
      failures: 1,
      backoffMs: 60_000,
    });
    h.advance(10_000);
    h.engine.resetFailureBackoff('openai-account:b');
    vi.mocked(h.deps.read).mockResolvedValueOnce(h.value);
    await h.engine.check('openai-account:b');
    expect(h.deps.read).toHaveBeenCalledTimes(3); // failed read + recovery read + post-reset refresh
    expect(h.deps.refreshWeb).toHaveBeenCalledWith('openai-account:b', { redeemed: true });
  });
  it('keeps an unrelated in-flight failing provider backed off when another provider resets backoff', async () => {
    const h = harness();
    let rejectFailing!: (err: Error) => void;
    vi.mocked(h.deps.read).mockImplementationOnce(() => new Promise((_res, rej) => { rejectFailing = rej; }));
    const inflight = h.engine.check('openai-account:failing');
    await Promise.resolve();
    h.engine.resetFailureBackoff('openai-account:other');
    rejectFailing(new Error('request timed out'));
    await inflight;

    expect(h.deps.warn).toHaveBeenCalledWith({
      providerId: 'openai-account:failing',
      stage: 'read',
      category: 'timeout',
      failures: 1,
      backoffMs: 60_000,
    });
    // Must stay backed off for 60s rather than retrying immediately.
    h.advance(59_999);
    await h.engine.check('openai-account:failing');
    expect(h.deps.read).toHaveBeenCalledTimes(1);
  });
  // Regression (B4): two healthy pooled accounts plus one failing account must neither ping-pong
  // nor wipe the failing account's exponential backoff when pooled refreshes fire.
  it('prevents multi-account pooled refresh ping-pong and preserves failing account backoff', async () => {
    const h = harness();
    const healthySnapshot = snapshot();
    healthySnapshot.rateLimits.secondary!.usedPercent = 20;
    healthySnapshot.resetOffer = null;
    const enabled = ['openai-account:a1', 'openai-account:a2', 'openai-account:failing'];
    const selfRefreshing = new Set<string>();
    const onPoolEvent = (provider: string, resetAccountId?: string, change?: 'usage' | 'load') => {
      const action = resolveCodexAutoUseAccountChangeAction(
        provider,
        resetAccountId,
        change,
        id => (id === 'default' ? 'openai' : `openai-account:${id}`),
      );
      if (action.kind === 'reset-provider') {
        if (selfRefreshing.has(action.providerId)) return;
        h.engine.resetFailureBackoff(action.providerId);
        void h.engine.check(action.providerId);
      } else if (action.kind === 'reset-owner') {
        h.engine.resetFailureBackoff();
      }
    };
    vi.mocked(h.deps.read).mockImplementation(async (providerId) => {
      if (providerId === 'openai-account:failing') throw new Error('PRECONDITION_FAILED: Subscription account unavailable');
      return healthySnapshot;
    });
    vi.mocked(h.deps.refreshWeb).mockImplementation(async (providerId, options) => {
      selfRefreshing.add(providerId);
      try {
        const accountId = providerId.replace('openai-account:', '');
        if (options?.redeemed) onPoolEvent('openai', accountId, undefined);
        else onPoolEvent('openai', undefined, 'usage');
      } finally {
        selfRefreshing.delete(providerId);
      }
    });

    await Promise.all(enabled.map(id => h.engine.check(id)));
    // Even if an external manual reset arrives for a1, a2 and failing must not re-run.
    onPoolEvent('openai', 'a1', undefined);
    await Promise.all(enabled.map(id => h.engine.check(id)));
    const callsById = (id: string) => vi.mocked(h.deps.read).mock.calls.filter(([p]) => p === id).length;
    expect(callsById('openai-account:a1')).toBe(1);
    expect(callsById('openai-account:a2')).toBe(1);
    expect(callsById('openai-account:failing')).toBe(1);

    // After 60s timer tick, failing retries once (2nd failure -> 2m backoff), then stays quiet at +60s.
    h.advance(60_000);
    await Promise.all(enabled.map(id => h.engine.check(id)));
    expect(callsById('openai-account:failing')).toBe(2);
    h.advance(60_000);
    await Promise.all(enabled.map(id => h.engine.check(id)));
    expect(callsById('openai-account:failing')).toBe(2);
  });
  it.each([
    ['openai account mutation', 'openai', undefined, undefined, true],
    ['openai reset completion', 'openai', 'acct-1', undefined, true],
    ['openai routine usage update', 'openai', undefined, 'usage' as const, false],
    ['openai task load update', 'openai', undefined, 'load' as const, false],
    ['non-openai account mutation', 'anthropic', undefined, undefined, false],
  ])('decides whether subscription change clears failure backoff: %s', (_label, provider, resetId, change, expected) => {
    expect(shouldResetCodexAutoUseBackoffForAccountChange(provider, resetId, change)).toBe(expected);
  });
  it.each([
    ['pooled reset targets only that provider', 'openai', 'second', undefined, { kind: 'reset-provider', providerId: 'openai-account:second', check: true }],
    ['default reset targets openai', 'openai', 'default', undefined, { kind: 'reset-provider', providerId: 'openai', check: true }],
    ['legacy reset uses mapped provider id', 'openai', 'legacy', undefined, { kind: 'reset-provider', providerId: 'openai-legacy', check: true }],
    ['structural pool mutation resets owner without immediate check', 'openai', undefined, undefined, { kind: 'reset-owner', check: false }],
    ['routine usage update is ignored', 'openai', undefined, 'usage' as const, { kind: 'ignore' }],
    ['routine load update is ignored', 'openai', undefined, 'load' as const, { kind: 'ignore' }],
    ['anthropic events are ignored', 'anthropic', 'second', undefined, { kind: 'ignore' }],
  ])('scopes account change notifications: %s', (_label, provider, resetId, change, expected) => {
    const resolve = (id: string) => (id === 'default' ? 'openai' : id === 'legacy' ? 'openai-legacy' : `openai-account:${id}`);
    expect(resolveCodexAutoUseAccountChangeAction(provider, resetId, change, resolve)).toEqual(expected);
  });
  it.each([
    ['account scope changed', new Error('PRECONDITION_FAILED: Account scope changed'), 'account_scope_changed'],
    ['account changed', new Error('PRECONDITION_FAILED: ChatGPT account changed'), 'account_changed'],
    ['account unavailable', new Error('PRECONDITION_FAILED: Subscription account unavailable'), 'account_unavailable'],
    ['rejected offer', new CodexRateLimitResetRejectedError('OFFER_EXPIRED', 'expired'), 'offer_rejected'],
    ['rejected account change', new CodexRateLimitResetRejectedError('ACCOUNT_CHANGED', 'changed'), 'account_changed'],
    ['timeout', new Error('RPC timed out after 10s'), 'timeout'],
    ['connection closed', new Error('Codex account connection closed'), 'unreachable'],
    ['unreachable', Object.assign(new Error('connect failed'), { code: 'ECONNREFUSED' }), 'unreachable'],
    ['unknown secret-bearing error never leaks text', new Error('token=sk-secret user@example.com'), 'unknown'],
  ])('classifies failure errors without leaking raw text: %s', (_label, err, expected) => {
    expect(classifyCodexResetAutoUseError(err)).toBe(expected);
  });
});
