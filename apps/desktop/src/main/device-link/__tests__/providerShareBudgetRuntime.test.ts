import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ProviderView } from '@cindy/model-providers';
import type {
  ProviderShareMemberBudget,
  ProviderShareMemberTokenLimit,
} from '../../../shared/providerShareBudget.js';
const state = vi.hoisted(() => ({
  read: vi.fn(), ledger: vi.fn(), broken: false, available: true, modelTokens: 60, otherTokens: 40,
  policy: null as ProviderShareMemberBudget | null,
  tokenLimit: null as ProviderShareMemberTokenLimit | null,
}));
vi.mock('../../maker-host/active-catalog.js', () => ({ getActiveCatalog: () => ({ providers: [{ id: 'p', models: { codex: [{ id: 'future-model' }, { id: 'other-model' }] } }] }) }));
vi.mock('../../provider-group/store.js', () => ({ readProviderGroup: () => null }));
vi.mock('../providerShareHost.js', () => ({ getProviderShareHostSnapshot: () => [{ shareId: 'share', providerId: 'p', members: [{ memberId: 'alice' }] }] }));
vi.mock('../providerShareUsageStore.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../providerShareUsageStore.js')>();
  return { ...actual, getProviderShareUsageStore: () => ({ memberTokenSnapshot: state.ledger }) };
});
vi.mock('../remoteModelAccess.js', () => ({ remoteModelAccess: { read: state.read, allows: () => true } }));
vi.mock('../../usage/providerPartyUsageStore.js', () => ({
  currentProviderPartyUsageStore: () => ({ tokenSnapshot: state.ledger }),
}));
import {
  assertMemberTokenLimit,
  assertOwnerTokenLimit,
  memberBudgetAllows,
  memberBudgetAllowsCached,
  memberBudgetDenial,
  memberTokenLimitAllows,
  ownerTokenLimitAllows,
  readMemberBudgetStatus,
  readMemberTokenLimitStatus,
  supportsMemberBudget,
} from '../providerShareBudgetRuntime.js';
import {
  formatMemberTokenLimitInput,
  isProviderShareMemberBudget,
  isProviderShareMemberTokenLimit,
  parseMemberTokenLimitInput,
} from '../../../shared/providerShareBudget.js';

beforeEach(() => {
  state.broken = false; state.available = true; state.modelTokens = 60; state.otherTokens = 40;
  state.policy = { basis: 'member-input-output-7d', enabled: true, rules: [{ id: 'one', models: ['future-model'], maxPercent: 50 }], recommendedModel: 'other-model' };
  state.tokenLimit = null;
  state.read.mockReset().mockImplementation(() => {
    if (state.broken) throw new Error('unreadable settings');
    return { memberBudget: state.policy, memberTokenLimit: state.tokenLimit };
  });
  state.ledger.mockReset().mockImplementation((_shares, _provider, _member, _now, days = 7) => ({
    available: state.available,
    windowStart: days === 30 ? '2026-09-29' : '2026-10-22',
    windowEnd: '2026-10-28',
    nextWindowAt: 1,
    models: [{ model: 'future-model', tokens: state.modelTokens }, { model: 'other-model', tokens: state.otherTokens }],
  }));
});
afterEach(() => vi.restoreAllMocks());

it('rechecks the owner limit on each request and releases it after an increase or disabling', () => {
  const limit = { basis: 'member-input-output-30d', enabled: true, maxTokens: 100 };
  state.read.mockReturnValue({ ownerTokenLimit: limit });
  state.ledger.mockReturnValue({ available: true, models: [{ model: 'future-model', tokens: 100 }] });
  expect(() => assertOwnerTokenLimit('p')).toThrow('[REMOTE_AGENT_OWNER_TOKEN_LIMIT_PAUSED]');
  expect(state.ledger).toHaveBeenCalledWith('p', 30);
  limit.maxTokens = 101;
  expect(() => assertOwnerTokenLimit('p')).not.toThrow();
  state.ledger.mockReturnValue({ available: false, models: [] });
  expect(() => assertOwnerTokenLimit('p')).toThrow('[REMOTE_AGENT_OWNER_TOKEN_LIMIT_PAUSED]');
  limit.enabled = false;
  expect(() => assertOwnerTokenLimit('p')).not.toThrow();
});

it('refuses a damaged owner limit instead of treating it as unlimited', () => {
  state.read.mockReturnValue({ ownerTokenLimit: null, ownerTokenLimitUnreadable: true });
  state.ledger.mockReturnValue({ available: true, models: [{ model: 'future-model', tokens: 100 }] });
  expect(() => ownerTokenLimitAllows('p')).toThrow(/\[PRECONDITION_FAILED\] Owner token limit could not be read/);
  expect(() => assertOwnerTokenLimit('p')).toThrow(/\[PRECONDITION_FAILED\] Owner token limit could not be read/);
  state.read.mockReturnValue({ ownerTokenLimit: null });
  expect(ownerTokenLimitAllows('p')).toBe(true);
  expect(() => assertOwnerTokenLimit('p')).not.toThrow();
});

it('never reads member rules or usage for owner and same-account admission even with broken storage', async () => {
  state.broken = true;
  expect(memberBudgetAllowsCached('p', 'future-model')).toBe(true);
  expect(await memberBudgetAllows('p', 'future-model')).toBe(true);
  expect(state.read).not.toHaveBeenCalled();
  expect(state.ledger).not.toHaveBeenCalled();
});
it('keeps a draft non-enforcing, while its status shows the actual threshold comparison', () => {
  state.policy!.enabled = false;
  expect(memberBudgetAllowsCached('p', 'future-model', 'alice')).toBe(true);
  expect(state.ledger).not.toHaveBeenCalled();
  expect(readMemberBudgetStatus('p', 'alice')?.rules[0]).toMatchObject({ usedPercent: 60, wouldBlock: true, blocked: false });
  state.available = false;
  expect(memberBudgetAllowsCached('p', 'future-model', 'alice')).toBe(true);
});
it('previews recorded usage before any rule exists without creating or enabling one', () => {
  state.policy = null;
  expect(readMemberBudgetStatus('p', 'alice')).toBeNull();
  expect(readMemberBudgetStatus('p', 'alice', true)).toMatchObject({ enabled: false, totalTokens: 100, rules: [],
    modelUsage: [{ model: 'future-model', tokens: 60 }, { model: 'other-model', tokens: 40 }] });
  expect(state.policy).toBeNull();
  expect(memberBudgetAllowsCached('p', 'future-model', 'alice')).toBe(true);
});
it('limits only the configured member model, then recovers as that member uses another model', () => {
  expect(supportsMemberBudget({ id: 'p' } as ProviderView)).toBe(true);
  expect(memberBudgetAllowsCached('p', 'future-model', 'alice')).toBe(false);
  expect(memberBudgetAllowsCached('p', 'other-model', 'alice')).toBe(true);
  state.otherTokens = 60;
  expect(readMemberBudgetStatus('p', 'alice')?.rules[0].usedPercent).toBe(50);
  expect(memberBudgetAllowsCached('p', 'future-model', 'alice')).toBe(false);
  state.otherTokens = 61;
  expect(memberBudgetAllowsCached('p', 'future-model', 'alice')).toBe(true);
});
it('combines canonical and bridge usage and applies the same rule to either request ID', () => {
  state.ledger.mockReturnValue({ available: true, windowStart: '2026-10-22', windowEnd: '2026-10-28', nextWindowAt: 1,
    models: [{ model: 'future-model', tokens: 30 }, { model: 'chatgpt/future-model', tokens: 30 }, { model: 'other-model', tokens: 40 }] });
  expect(readMemberBudgetStatus('p', 'alice')?.rules[0]).toMatchObject({ usedPercent: 60, tokens: 60 });
  expect(memberBudgetAllowsCached('p', 'chatgpt/future-model', 'alice')).toBe(false);
});
it('does not fabricate 0% for empty or unreadable records; empty allows bootstrap and 100% is unrestricted', () => {
  state.modelTokens = state.otherTokens = 0;
  expect(readMemberBudgetStatus('p', 'alice')).toMatchObject({ state: 'empty', totalTokens: 0, rules: [{ usedPercent: null, blocked: false }] });
  state.available = false;
  expect(readMemberBudgetStatus('p', 'alice')).toMatchObject({ state: 'unavailable', totalTokens: null, rules: [{ usedPercent: null, blocked: true }] });
  state.available = true; state.modelTokens = 100;
  state.policy!.rules[0]!.maxPercent = 100;
  expect(memberBudgetAllowsCached('p', 'future-model', 'alice')).toBe(true);
});
it('rejects the former quota schema and duplicate or combined models instead of reinterpreting them', () => {
  expect(isProviderShareMemberBudget(state.policy)).toBe(true);
  const { basis: _basis, ...old } = state.policy!;
  expect(isProviderShareMemberBudget(old)).toBe(false);
  expect(isProviderShareMemberBudget({ ...state.policy, rules: [{ id: 'one', models: ['a', 'b'], maxPercent: 50 }] })).toBe(false);
  expect(isProviderShareMemberBudget({ ...state.policy, rules: [...state.policy!.rules, { ...state.policy!.rules[0], id: 'two' }] })).toBe(false);
  for (const maxPercent of [0, 0.5, 30.5, 101, NaN, '50']) expect(isProviderShareMemberBudget({ ...state.policy, rules: [{ ...state.policy!.rules[0], maxPercent }] })).toBe(false);
  expect(isProviderShareMemberBudget({ ...state.policy, rules: [...state.policy!.rules, { id: 'alias', models: ['chatgpt/future-model'], maxPercent: 50 }] })).toBe(false);
});
it('defaults 30d member token limits to unlimited and blocks all models once reached while exempting owners', () => {
  state.policy = null;
  expect(memberTokenLimitAllows('p', 'alice')).toBe(true);
  expect(memberBudgetAllowsCached('p', 'future-model', 'alice')).toBe(true);
  expect(readMemberTokenLimitStatus('p', 'alice')).toMatchObject({
    state: 'recorded', enabled: false, windowStart: '2026-09-29', windowEnd: '2026-10-28', usedTokens: 100, limitTokens: null, blocked: false,
  });
  state.tokenLimit = { basis: 'member-input-output-30d', enabled: true, maxTokens: 100 };
  expect(memberTokenLimitAllows('p')).toBe(true);
  expect(memberTokenLimitAllows('p', 'alice')).toBe(false);
  expect(memberBudgetAllowsCached('p', 'other-model', 'alice')).toBe(false);
  expect(memberBudgetDenial('p', 'other-model', 'alice')?.code).toBe('REMOTE_AGENT_MEMBER_TOKEN_LIMIT_PAUSED');
  expect(() => assertMemberTokenLimit('p', 'alice')).toThrow('[REMOTE_AGENT_MEMBER_TOKEN_LIMIT_PAUSED]');
  state.tokenLimit = { basis: 'member-input-output-30d', enabled: true, maxTokens: 101 };
  expect(memberTokenLimitAllows('p', 'alice')).toBe(true);
  expect(memberBudgetDenial('p', 'other-model', 'alice')).toBeNull();
  state.modelTokens = state.otherTokens = 0;
  expect(readMemberTokenLimitStatus('p', 'alice')).toMatchObject({ state: 'empty', usedTokens: 0, blocked: false });
  expect(memberTokenLimitAllows('p', 'alice')).toBe(true);
  state.available = false;
  expect(readMemberTokenLimitStatus('p', 'alice')).toMatchObject({ state: 'unavailable', usedTokens: null, blocked: true });
  expect(memberTokenLimitAllows('p', 'alice')).toBe(false);
});
it('validates and round-trips 30d member token limit inputs accurately', () => {
  expect(isProviderShareMemberTokenLimit({ basis: 'member-input-output-30d', enabled: true, maxTokens: 50_000_000 })).toBe(true);
  for (const invalid of [
    null,
    { basis: 'member-input-output-7d', enabled: true, maxTokens: 100 },
    { basis: 'member-input-output-30d', enabled: true, maxTokens: 0 },
    { basis: 'member-input-output-30d', enabled: true, maxTokens: 1.5 },
    { basis: 'member-input-output-30d', enabled: true, maxTokens: 1_000_000_000_001 },
  ]) {
    expect(isProviderShareMemberTokenLimit(invalid)).toBe(false);
  }
  expect(parseMemberTokenLimitInput('1.5', 'M')).toBe(1_500_000);
  expect(parseMemberTokenLimitInput('2.25', 'B')).toBe(2_250_000_000);
  expect(parseMemberTokenLimitInput('500', 'K')).toBe(500_000);
  expect(parseMemberTokenLimitInput('12345', 'token')).toBe(12_345);
  expect(parseMemberTokenLimitInput('0', 'M')).toBeNull();
  expect(parseMemberTokenLimitInput('1.5', 'token')).toBeNull();
  expect(parseMemberTokenLimitInput('1.2345', 'K')).toBeNull();
  expect(formatMemberTokenLimitInput(1_500_000_000)).toEqual({ value: '1.5', unit: 'B' });
  expect(formatMemberTokenLimitInput(50_000_000)).toEqual({ value: '50', unit: 'M' });
  expect(formatMemberTokenLimitInput(250_000)).toEqual({ value: '250', unit: 'K' });
  expect(formatMemberTokenLimitInput(12_345)).toEqual({ value: '12345', unit: 'token' });
});
