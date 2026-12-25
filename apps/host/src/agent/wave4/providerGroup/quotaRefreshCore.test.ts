import assert from 'node:assert/strict';
import test from 'node:test';
import { createIpcError } from '../../../../../desktop/src/shared/ipc-errors.js';
import type { AccountActionControl, AccountQuotaPoolView } from './accountActions.js';
import { createProviderGroupHostQuotaRefresh, type ProviderGroupCodexQuotaTarget } from './quotaRefreshCore.js';

const NOW = 1_800_000_000_000;
const TARGETS: ProviderGroupCodexQuotaTarget[] = [
  { accountId: 'default', rateLimitProviderId: 'openai' },
  { accountId: 'work', rateLimitProviderId: 'openai-account:work' },
  { accountId: 'imported', rateLimitProviderId: 'codex-imported' },
];
const LIVE_PERCENT: Record<string, number> = { openai: 10, 'openai-account:work': 20, 'codex-imported': 30 };
const CREDITS = { hasCredits: true, unlimited: false, balance: '12' };
const stored = (usedPercent: number) => ({ codex: { buckets: { codex: { limitId: 'codex', limitName: 'Codex', updatedAt: 1, primary: { usedPercent, windowMinutes: 300, resetsAt: 2 }, secondary: null } }, credits: CREDITS } });
const VIEW: AccountQuotaPoolView = {
  accounts: [
    { id: 'default', identity: 'a@test.invalid', usage: stored(5) },
    { id: 'work', identity: 'b@test.invalid' },
    { id: 'imported', usage: stored(7) },
    { id: 'key-1', identity: 'Work key' },
  ],
};

type Usage = { codex?: { planType?: string; buckets: Record<string, { primary: { usedPercent: number } | null; updatedAt: number | null }>; credits: unknown } };
const percents = (view: AccountQuotaPoolView) => Object.fromEntries(view.accounts.map(account => [account.id, (account.usage as Usage | undefined)?.codex?.buckets.codex?.primary?.usedPercent ?? null]));

function harness() {
  const state = {
    live: true, writable: true, delivered: true,
    targets: TARGETS as readonly ProviderGroupCodexQuotaTarget[] | null,
    reads: [] as string[], views: 0, warnings: [] as string[],
    failing: new Set<string>(), refused: new Set<string>(),
    onRead: undefined as ((providerId: string) => void) | undefined,
    onView: undefined as (() => void) | undefined,
  };
  const control: AccountActionControl = {
    signal: new AbortController().signal,
    canWrite: () => state.writable,
    assertWritable() { if (!state.writable) throw new Error('[PRECONDITION_FAILED] Provider group write held'); },
    assertDelivery() { if (!state.delivered) throw new Error('[PRECONDITION_FAILED] Provider group account authority changed'); },
  };
  const quota = createProviderGroupHostQuotaRefresh({
    live: () => state.live,
    now: () => NOW,
    targets: () => state.targets,
    async readCodexRateLimits(providerId) {
      state.reads.push(providerId);
      state.onRead?.(providerId);
      if (state.failing.has(providerId)) throw new Error('rate limits unavailable');
      if (state.refused.has(providerId)) throw createIpcError('PRECONDITION_FAILED', 'ChatGPT account changed');
      return { rateLimits: { limitId: 'codex', limitName: 'Codex', primary: { usedPercent: LIVE_PERCENT[providerId], windowMinutes: 300, resetsAt: 3 }, secondary: null, planType: 'pro' }, rateLimitsByLimitId: null };
    },
    async readPoolView() { state.views++; state.onView?.(); return VIEW; },
    warn: code => state.warnings.push(code),
  });
  return { state, control, refresh: (force = true) => quota.refreshAccountQuota('openai', force, control) };
}

test('a forced refresh reads every account of the subscription provider once and answers with what it just read, keeping stored credits', async () => {
  const h = harness();
  const view = await h.refresh();
  assert.deepEqual(h.state.reads, ['openai', 'openai-account:work', 'codex-imported']);
  assert.equal(h.state.views, 1);
  assert.deepEqual(percents(view), { default: 10, work: 20, imported: 30, 'key-1': null });
  const work = view.accounts[1]!.usage as Usage;
  assert.equal(work.codex?.planType, 'pro');
  assert.equal(work.codex?.buckets.codex?.updatedAt, NOW);
  assert.deepEqual([work.codex?.credits, (view.accounts[0]!.usage as Usage).codex?.credits], [null, CREDITS]);
  assert.deepEqual(view.accounts.map(account => account.identity), ['a@test.invalid', 'b@test.invalid', undefined, 'Work key']);
  assert.deepEqual(h.state.warnings, []);
});

test('without force, or with no account to refresh, only the stored pool view is answered', async () => {
  const stored = harness();
  assert.equal(await stored.refresh(false), VIEW);
  assert.deepEqual(stored.state.reads, []);
  const empty = harness();
  empty.state.targets = [];
  assert.equal(await empty.refresh(), VIEW);
  assert.deepEqual(empty.state.reads, []);
  assert.equal(empty.state.views, 1);
});

test('accounts whose live read fails keep their stored quota in the answer, and the failure is logged once per refresh', async () => {
  const h = harness();
  h.state.failing = new Set(['openai', 'codex-imported']);
  assert.deepEqual(percents(await h.refresh()), { default: 5, work: 20, imported: 7, 'key-1': null });
  assert.deepEqual(h.state.reads, ['openai', 'openai-account:work', 'codex-imported']);
  assert.deepEqual(h.state.warnings, ['PROVIDER_GROUP_QUOTA_REFRESH_FAILED']);
});

test('a read the usage service refuses, such as another login on that account, refuses the refresh instead of answering the stored quota', async () => {
  const h = harness();
  h.state.failing = new Set(['openai']);
  h.state.refused = new Set(['openai-account:work']);
  await assert.rejects(h.refresh(), /^Error: \[PRECONDITION_FAILED\] ChatGPT account changed$/);
  assert.deepEqual([h.state.reads.length, h.state.views, h.state.warnings], [3, 0, []]);
  const retiring = harness();
  retiring.state.refused = new Set(['openai-account:work']);
  retiring.state.onRead = () => { retiring.state.live = false; };
  await assert.rejects(retiring.refresh(), /Provider group owner retired/);
});

test('a refresh that cannot start reads nothing', async () => {
  const cases: [string, (h: ReturnType<typeof harness>) => void, RegExp][] = [
    ['the provider is not an OpenAI subscription provider', h => { h.state.targets = null; }, /Subscription account unavailable/],
    ['the owner has retired', h => { h.state.live = false; }, /Provider group owner retired/],
    ['the profile is held or the writer is gone', h => { h.state.writable = false; }, /Provider group write held/],
    ['the caller lost its authority', h => { h.state.delivered = false; }, /authority changed/],
  ];
  for (const [name, arrange, error] of cases) {
    const h = harness();
    arrange(h);
    await assert.rejects(h.refresh(), error, name);
    assert.deepEqual([h.state.reads, h.state.views], [[], 0], name);
  }
});

test('an owner, authority or account change while the rate limits are read refuses the answer', async () => {
  const cases: [string, (h: ReturnType<typeof harness>) => void, RegExp, number][] = [
    ['the owner retires during the reads', h => { h.state.onRead = () => { h.state.live = false; }; }, /Provider group owner retired/, 0],
    ['the caller loses its authority during the reads', h => { h.state.onRead = () => { h.state.delivered = false; }; }, /authority changed/, 0],
    ['the owner retires while the view is read', h => { h.state.onView = () => { h.state.live = false; }; }, /Provider group owner retired/, 1],
    ['an account leaves the provider', h => { h.state.onView = () => { h.state.targets = TARGETS.slice(1); }; }, /Subscription account unavailable/, 1],
    ['an account moves to another login', h => { h.state.onView = () => { h.state.targets = [TARGETS[0]!, { accountId: 'work', rateLimitProviderId: 'codex-work' }, TARGETS[2]!]; }; }, /Subscription account unavailable/, 1],
    ['the provider stops being a subscription provider', h => { h.state.onView = () => { h.state.targets = null; }; }, /Subscription account unavailable/, 1],
  ];
  for (const [name, arrange, error, views] of cases) {
    const h = harness();
    arrange(h);
    await assert.rejects(h.refresh(), error, name);
    assert.equal(h.state.views, views, name);
  }
});

test('accounts listed in a different order after the reads still get their answer', async () => {
  const h = harness();
  h.state.onView = () => { h.state.targets = [...TARGETS].reverse(); };
  assert.deepEqual(percents(await h.refresh()), { default: 10, work: 20, imported: 30, 'key-1': null });
});

test('losing write permission during the reads, with the owner still in place, still delivers what was read', async () => {
  const h = harness();
  h.state.onRead = () => { h.state.writable = false; };
  assert.deepEqual(percents(await h.refresh()), { default: 10, work: 20, imported: 30, 'key-1': null });
  assert.equal(h.state.reads.length, 3);
});
