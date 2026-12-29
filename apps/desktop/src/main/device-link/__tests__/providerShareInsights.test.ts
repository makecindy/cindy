import { afterEach, describe, expect, it, vi } from 'vitest';
import { MAX_FRAME_BYTES, type ProviderShareOwned } from '@cindy/device-link';
import type { ProviderUsageHistoryView } from '../../../shared/providerShare';
import { parseProviderShareInsights } from '../../../shared/providerShareInsights';
import { createProviderShareInsightsReader } from '../providerShareInsights';

const day = {
  day: '2026-10-19',
  kind: 'codex',
  model: 'model',
  providerId: 'private-provider',
  memberKey: 'private-device',
  turns: 1,
  inputTokens: 10,
  outputTokens: 2,
  cacheReadTokens: 0,
  cacheCreateTokens: 0,
  amount: { amount: 1, currency: 'USD' as const },
};
function fixture() {
  const state = {
    owner: 'a',
    revision: 0,
    visibility: { quota: true, usage: true, revision: 0 },
    active: true,
  };
  const access = { shareId: 'share', memberId: 'member', providerId: 'provider' };
  const share: ProviderShareOwned = {
    shareId: 'share',
    providerId: 'provider',
    hostDeviceId: 'private-host',
    providerLabel: 'Provider',
    createdAt: '',
    requests: [],
    members: [
      {
        memberId: 'member',
        displayName: 'Alice',
        avatarUrl: null,
        region: 'global',
        status: 'active',
        joinedAt: '',
      },
    ],
  };
  const history: ProviderUsageHistoryView = {
    providerId: 'provider',
    todayKey: '2026-10-19',
    coverageStart: null,
    self: { lastUsedAt: 1, days: [day] },
    members: [
      { shareId: 'share', memberId: 'member', lastUsedAt: 2, days: [day] },
      { shareId: 'share', memberId: 'deleted', lastUsedAt: 3, days: [day] },
    ],
    relays: [
      { deviceId: 'private-device', deviceName: 'Secret Computer', lastUsedAt: 3, days: [day] },
      { deviceId: 'other-device', deviceName: 'Other Computer', lastUsedAt: 4, days: [day] },
    ],
  };
  const deps = {
    captureScope: () => {
      const owner = state.owner;
      return () => {
        if (owner !== state.owner) throw new Error('account changed');
      };
    },
    scopeKey: () => state.owner,
    access: () => (state.active ? access : null),
    revision: () => state.revision,
    visibility: () => ({ ...state.visibility }),
    shares: () => [share],
    owner: () => ({ displayName: 'Owner', avatarUrl: null }),
    history: vi.fn(async () => history),
    quota: vi.fn(async () => ({
      group: false,
      partial: false,
      accounts: [
        {
          state: 'ready' as const,
          updatedAt: 1,
          windows: [],
          balance: {
            remaining: 0,
            total: 100,
            currency: 'USD' as const,
            resetsAt: null,
            pools: [],
          },
        },
      ],
    })),
  };
  return { state, deps, history, read: createProviderShareInsightsReader(deps) };
}
const request = { version: 1, includeUsage: true };
describe('provider share insights', () => {
  afterEach(() => vi.restoreAllMocks());
  it('binds group quota to the authenticated viewer and limits approved reshares to local quota only', async () => {
    const { deps, state } = fixture();
    const key = 'a'.repeat(32);
    let approved = true;
    const budget = vi.fn(async () => null);
    const reshareQuota = vi.fn(async () => ({ group: true, partial: false, accounts: [] }));
    const read = createProviderShareInsightsReader({
      ...deps, budget, tokenLimit: budget, reshareQuota,
      reshareAllows: (peer, candidate) => approved && peer === 'upstream-guest' && candidate === key,
    });
    const direct = { version: 1, includeUsage: false };
    await read('direct-guest', direct);
    expect(deps.quota).toHaveBeenCalledWith('provider', { shareId: 'share', memberId: 'member' });
    budget.mockClear();
    const relay = { ...direct, reshareKey: key };
    await expect(read('other', relay)).rejects.toThrow('PERMISSION_DENIED');
    await expect(read('upstream-guest', { ...relay, includeUsage: true })).rejects.toThrow('INVALID_PARAMS');
    await expect(read('upstream-guest', { ...relay, reshareKey: '' })).rejects.toThrow('INVALID_PARAMS');
    const result = await read('upstream-guest', relay);
    expect(reshareQuota).toHaveBeenCalledWith('provider');
    expect(deps.quota).toHaveBeenCalledTimes(1);
    expect(deps.history).not.toHaveBeenCalled();
    expect(budget).not.toHaveBeenCalled();
    expect(result).not.toHaveProperty('memberBudget');
    expect(result).not.toHaveProperty('memberTokenLimit');
    expect(read.isCurrent('upstream-guest', result)).toBe(true);
    approved = false;
    expect(read.isCurrent('upstream-guest', result)).toBe(false);
    approved = true;
    state.visibility.quota = false;
    expect((await read('upstream-guest', relay)).quota).toBeNull();
    expect(reshareQuota).toHaveBeenCalledTimes(1);
  });
  it('projects only the authenticated member budget independently of quota visibility', async () => {
    const { state, deps } = fixture();
    state.visibility = { quota: false, usage: false, revision: 0 };
    const budget = vi.fn(async () => ({ state: 'recorded' as const, enabled: true, windowStart: '2026-10-22', windowEnd: '2026-10-28', nextWindowAt: 2000, totalTokens: 100, recommendedModel: 'terra',
      rules: [{ id: 'premium', models: ['provider-model'], tokens: 20, usedPercent: 20, limitPercent: 30, wouldBlock: false, blocked: false }] }));
    const tokenLimit = vi.fn(async () => ({
      state: 'recorded' as const,
      enabled: true,
      windowStart: '2026-09-29',
      windowEnd: '2026-10-28',
      nextWindowAt: 2000,
      usedTokens: 120_000,
      limitTokens: 100_000,
      wouldBlock: true,
      blocked: true,
    }));
    const read = createProviderShareInsightsReader({ ...deps, budget, tokenLimit });
    const result = parseProviderShareInsights(await read('peer', { version: 1, includeUsage: false }));
    expect(budget).toHaveBeenCalledWith('provider', 'member');
    expect(tokenLimit).toHaveBeenCalledWith('provider', 'member');
    expect(result?.memberBudget?.rules[0].usedPercent).toBe(20);
    expect(result?.memberTokenLimit).toMatchObject({ enabled: true, usedTokens: 120_000, limitTokens: 100_000, blocked: true });
    expect(result?.quota).toBeNull();
    expect(result?.usage).toBeNull();
    expect(deps.quota).not.toHaveBeenCalled();
    expect(deps.history).not.toHaveBeenCalled();
  });
  it.each([
    [false, false],
    [true, false],
    [false, true],
    [true, true],
  ])('honors quota=%s usage=%s independently', async (quota, usage) => {
    const { state, deps, read } = fixture();
    state.visibility = { quota, usage, revision: 0 };
    const view = await read('peer', request);
    expect(view.capabilities).toEqual({ quota, usage });
    expect(view.quota !== null).toBe(quota);
    expect(view.usage !== null).toBe(usage);
    expect(deps.quota).toHaveBeenCalledTimes(Number(quota));
    expect(deps.history).toHaveBeenCalledTimes(Number(usage));
  });
  it('returns permissions and quota without touching usage until explicitly requested', async () => {
    const { read, deps } = fixture();
    const owner = vi.spyOn(deps, 'owner');
    const collapsed = { version: 1, includeUsage: false };
    const initial = await read('peer', collapsed);
    expect(initial).toMatchObject({
      capabilities: { usage: true },
      status: { usage: 'not-requested' },
      usage: null,
    });
    expect(initial.quota).not.toBeNull();
    expect(deps.history).not.toHaveBeenCalled();
    expect(owner).not.toHaveBeenCalled();
    expect((await read('peer', request)).usage?.parties.length).toBe(3);
    expect(deps.history).toHaveBeenCalledTimes(1);
    owner.mockClear();
    expect(await read('peer', collapsed)).toMatchObject({
      status: { usage: 'not-requested' },
      usage: null,
    });
    expect(owner).not.toHaveBeenCalled();
    expect(deps.history).toHaveBeenCalledTimes(1);
    await expect(read('peer', { version: 1 })).rejects.toThrow('INVALID_PARAMS');
    await expect(read('peer', { version: 1, includeUsage: 'true' })).rejects.toThrow(
      'INVALID_PARAMS',
    );
  });
  it('includes relayed totals without topology, private notes, or deleted members', async () => {
    const { read, deps, history } = fixture();
    deps
      .shares()[0]
      .members.push({ ...deps.shares()[0].members[0], memberId: 'bob', displayName: 'Bob' });
    history.members.unshift({
      shareId: 'other-share',
      memberId: 'member',
      lastUsedAt: 3,
      days: [{ ...day, inputTokens: 999 }],
    });
    history.members.push({
      shareId: 'share',
      memberId: 'bob',
      lastUsedAt: 3,
      days: [{ ...day, inputTokens: 77 }],
    });
    const view = await read('peer', request);
    expect(
      view.usage?.parties.map((p) => [
        p.key === 'relay' ? 'relay' : p.displayName,
        p.days[0]?.inputTokens,
      ]),
    ).toEqual([
      ['Owner', 10],
      ['Alice', 10],
      ['Bob', 77],
      ['relay', 20],
    ]);
    expect(view.usage?.parties[1].isYou).toBe(true);
    expect(JSON.stringify(view)).not.toMatch(
      /private-|Secret Computer|Other Computer|deleted|memberId|deviceId|memberKey|providerId/,
    );
    expect(parseProviderShareInsights(view)).toEqual(view);
  });
  it('aggregates members across sibling shares of the same provider and host while isolating other providers and hosts', async () => {
    const { deps, history } = fixture();
    const legacyShare = deps.shares()[0];
    const agentNetShare: ProviderShareOwned = {
      ...legacyShare,
      shareId: 'agent-net-share',
      members: [
        { ...legacyShare.members[0], memberId: 'qa-member', displayName: 'zhangdanyu' },
        { ...legacyShare.members[0], memberId: 'member', displayName: 'Alice (New Share)' },
        { ...legacyShare.members[0], memberId: 'paused-member', displayName: 'Paused User', status: 'paused' },
      ],
    };
    const otherProviderShare: ProviderShareOwned = {
      ...legacyShare,
      shareId: 'other-provider-share',
      providerId: 'other-provider',
      members: [{ ...legacyShare.members[0], memberId: 'foreign-provider', displayName: 'Foreign Provider' }],
    };
    const otherHostShare: ProviderShareOwned = {
      ...legacyShare,
      shareId: 'other-host-share',
      hostDeviceId: 'private-other-host',
      members: [{ ...legacyShare.members[0], memberId: 'foreign-host', displayName: 'Foreign Host' }],
    };
    history.members.push(
      { shareId: 'agent-net-share', memberId: 'qa-member', lastUsedAt: 5, days: [{ ...day, inputTokens: 42 }] },
      { shareId: 'agent-net-share', memberId: 'member', lastUsedAt: 6, days: [{ ...day, inputTokens: 88 }] },
      { shareId: 'agent-net-share', memberId: 'deleted-new', lastUsedAt: 7, days: [{ ...day, inputTokens: 99 }] },
      { shareId: 'other-provider-share', memberId: 'foreign-provider', lastUsedAt: 8, days: [{ ...day, inputTokens: 111 }] },
      { shareId: 'other-host-share', memberId: 'foreign-host', lastUsedAt: 9, days: [{ ...day, inputTokens: 222 }] },
    );
    const read = createProviderShareInsightsReader({
      ...deps,
      access: (peer) =>
        peer === 'new-peer'
          ? { shareId: 'agent-net-share', memberId: 'qa-member', providerId: 'provider' }
          : deps.access(),
      shares: () => [agentNetShare, legacyShare, otherProviderShare, otherHostShare],
    });
    const view = await read('peer', request);
    expect(
      view.usage?.parties.map((party) => ({
        name: party.isRelay ? 'relay' : party.displayName,
        isYou: party.isYou,
        isOwner: party.isOwner,
        lastUsedAt: party.lastUsedAt,
        inputTokens: party.days[0]?.inputTokens,
      })),
    ).toEqual([
      { name: 'Owner', isYou: false, isOwner: true, lastUsedAt: 1, inputTokens: 10 },
      { name: 'zhangdanyu', isYou: false, isOwner: false, lastUsedAt: 5, inputTokens: 42 },
      { name: 'Alice (New Share)', isYou: false, isOwner: false, lastUsedAt: 6, inputTokens: 88 },
      { name: 'Paused User', isYou: false, isOwner: false, lastUsedAt: null, inputTokens: undefined },
      { name: 'Alice', isYou: true, isOwner: false, lastUsedAt: 2, inputTokens: 10 },
      { name: 'relay', isYou: false, isOwner: false, lastUsedAt: 4, inputTokens: 20 },
    ]);
    const keys = view.usage!.parties.map((party) => party.key);
    expect(new Set(keys).size).toBe(keys.length);
    expect(JSON.stringify(view)).not.toMatch(/agent-net-share|qa-member|paused-member|paused|Foreign|deleted-new|private-/);
    expect(parseProviderShareInsights(view)).toEqual(view);

    const siblingView = await read('new-peer', request);
    expect(deps.history).toHaveBeenCalledTimes(1);
    expect(
      siblingView.usage?.parties.map((party) => [
        party.isRelay ? 'relay' : party.displayName,
        party.isYou,
      ]),
    ).toEqual([
      ['Owner', false],
      ['zhangdanyu', true],
      ['Alice (New Share)', false],
      ['Paused User', false],
      ['Alice', false],
      ['relay', false],
    ]);
    expect(parseProviderShareInsights(siblingView)).toEqual(siblingView);
  });
  it.each(['quota', 'usage'] as const)('keeps the other capability when %s fails', async (key) => {
    const { deps, read } = fixture();
    if (key === 'quota') deps.quota.mockRejectedValue(new Error('upstream failed'));
    else deps.history.mockRejectedValue(new Error('ledger failed'));
    const view = await read('peer', request);
    expect(view.status[key]).toBe('unavailable');
    expect(view[key]).toBeNull();
    expect(view[key === 'quota' ? 'usage' : 'quota']).not.toBeNull();
  });
  it.each(['visibility', 'membership', 'owner'] as const)(
    'rejects in-flight results after %s changes',
    async (change) => {
      const { state, deps, read } = fixture();
      let finish!: () => void;
      const wait = new Promise<void>((resolve) => {
        finish = resolve;
      });
      const history = await deps.history();
      deps.history.mockImplementation(async () => {
        await wait;
        return history;
      });
      const pending = read('peer', request);
      if (change === 'visibility') state.visibility.revision += 2;
      if (change === 'membership') state.revision += 2;
      if (change === 'owner') state.owner = 'b';
      finish();
      await expect(pending).rejects.toThrow();
    },
  );
  it('invalidates completed results after closing/reopening and never trusts foreign objects', async () => {
    const { read, state } = fixture();
    const view = await read('peer', request);
    expect(read.isCurrent('peer', view)).toBe(true);
    expect(read.isCurrent('other-peer', view)).toBe(false);
    expect(read.isCurrent('peer', { ...view })).toBe(false);
    state.visibility.revision += 2;
    expect(read.isCurrent('peer', view)).toBe(false);
  });
  it('shares cached history within an owner but reloads for another owner with the same provider id', async () => {
    const { read, deps, state } = fixture();
    await read('peer', request);
    await read('peer', request);
    expect(deps.history).toHaveBeenCalledTimes(1);
    state.owner = 'b';
    await read('peer', request);
    expect(deps.history).toHaveBeenCalledTimes(2);
  });
  it('retains each provider history and coalesces only that provider while reads are in flight', async () => {
    const { deps, history } = fixture();
    let finish!: () => void;
    const wait = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const load = vi.fn(async (providerId: string) => {
      await wait;
      return { ...history, self: { ...history.self, days: [{ ...day, model: providerId }] } };
    });
    const read = createProviderShareInsightsReader({
      ...deps,
      access: (peer) => ({ ...deps.access()!, providerId: peer, shareId: peer }),
      shares: () => ['a', 'b'].map((id) => ({ ...deps.shares()[0], providerId: id, shareId: id })),
      history: load,
    });
    const pending = ['a', 'b', 'a', 'b'].map((peer) => read(peer, request));
    finish();
    const views = await Promise.all(pending);
    expect(views.map((view) => view.usage?.parties[0].days[0].model)).toEqual(['a', 'b', 'a', 'b']);
    await read('a', request);
    await read('b', request);
    expect(load.mock.calls).toEqual([['a'], ['b']]);
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 15_000);
    await read('b', request);
    load.mockRejectedValueOnce(new Error('ledger failed'));
    expect((await read('a', request)).status.usage).toBe('unavailable');
    await read('a', request);
    await read('b', request);
    expect(load.mock.calls).toEqual([['a'], ['b'], ['b'], ['a'], ['a']]);
  });
  it.each(['expiry', 'membership', 'visibility'] as const)(
    'reloads cached history after %s changes',
    async (change) => {
      const { read, deps, state } = fixture();
      const now = vi.spyOn(Date, 'now').mockReturnValue(1_000);
      await read('peer', request);
      if (change === 'expiry') now.mockReturnValue(16_000);
      if (change === 'membership') state.revision += 1;
      if (change === 'visibility') state.visibility.revision += 2;
      await read('peer', request);
      await read('peer', request);
      expect(deps.history).toHaveBeenCalledTimes(2);
    },
  );
  it('does not let an expired in-flight failure evict its successful replacement', async () => {
    const { read, deps } = fixture();
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000);
    let fail!: (error: Error) => void;
    deps.history.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          fail = reject;
        }),
    );
    const old = read('peer', request);
    now.mockReturnValue(16_000);
    expect((await read('peer', request)).status.usage).toBe('ready');
    fail(new Error('old failure'));
    expect((await old).status.usage).toBe('unavailable');
    expect((await read('peer', request)).status.usage).toBe('ready');
    expect(deps.history).toHaveBeenCalledTimes(2);
  });
  it('budgets final member metadata and quota together with newest usage rows', async () => {
    const { deps, history } = fixture();
    const share = deps.shares()[0];
    share.members = Array.from({ length: 1_200 }, (_, index) => ({
      ...share.members[0],
      memberId: String(index),
      displayName: '名字'.repeat(40),
      avatarUrl: 'https://example.com/' + 'a'.repeat(600),
    }));
    history.self.days = Array.from({ length: 750 }, (_, index) => ({
      ...day,
      day: index < 375 ? '2026-10-18' : '2026-10-19',
      model: '模型'.repeat(300) + index,
    }));
    history.members = [];
    history.relays = [];
    expect(Buffer.byteLength(JSON.stringify(history))).toBeLessThan(MAX_FRAME_BYTES - 1_024);
    const read = createProviderShareInsightsReader({ ...deps, shares: () => [share] });
    const result = await read('peer', request);
    const frame = {
      v: 1,
      kind: 'invoke-result',
      id: 'request',
      dst: 'peer',
      payload: { ok: true, result },
    };
    expect(Buffer.byteLength(JSON.stringify(frame))).toBeLessThan(MAX_FRAME_BYTES);
    expect(result.status).toEqual({ quota: 'ready', usage: 'ready' });
    expect(result.usage?.parties).toHaveLength(1_201);
    const kept = result.usage!.parties[0].days;
    expect(kept.length).toBeGreaterThan(0);
    expect(kept.length).toBeLessThan(750);
    expect(kept.map((row) => row.model)).toEqual(
      [...history.self.days]
        .sort((a, b) => b.day.localeCompare(a.day))
        .slice(0, kept.length)
        .map((row) => row.model),
    );
    expect(result.usage?.coverageStart).toBe(kept.at(-1)?.day);
    expect(parseProviderShareInsights(result)).toEqual(result);
    expect(read.isCurrent('peer', result)).toBe(true);
  });
  it('keeps quota available when member metadata alone exceeds the frame budget', async () => {
    const { deps } = fixture();
    const share = deps.shares()[0];
    share.members = Array.from({ length: 10_000 }, (_, index) => ({
      ...share.members[0],
      memberId: String(index),
      displayName: '名字'.repeat(40),
    }));
    const read = createProviderShareInsightsReader({ ...deps, shares: () => [share] });
    const result = await read('peer', request);
    expect(result.status).toEqual({ quota: 'ready', usage: 'unavailable' });
    expect(result.usage).toBeNull();
    expect(result.quota?.accounts[0].balance?.remaining).toBe(0);
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThan(MAX_FRAME_BYTES - 1_024);
  });
  it('keeps usage available when the quota projection alone exceeds the frame budget', async () => {
    const { deps } = fixture();
    const quota = await deps.quota();
    const read = createProviderShareInsightsReader({
      ...deps,
      quota: async () => ({
        ...quota,
        accounts: Array.from({ length: 512 }, () => ({
          ...quota.accounts[0],
          windows: Array.from({ length: 32 }, () => ({
            kind: 'scoped' as const,
            label: '窗口'.repeat(64),
            remainingPercent: 50,
            resetsAt: null,
            windowMinutes: null,
          })),
        })),
      }),
    });
    const result = await read('peer', request);
    expect(result.status).toEqual({ quota: 'unavailable', usage: 'ready' });
    expect(result.quota).toBeNull();
    expect(result.usage?.parties[0].days[0].inputTokens).toBe(10);
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThan(MAX_FRAME_BYTES - 1_024);
  });
  it('drops optional routing metadata before sacrificing otherwise readable quota at the frame limit', async () => {
    const { deps } = fixture();
    const quota = await deps.quota();
    const models = Array.from({ length: 200 }, (_, index) => String(index).padEnd(256, 'x'));
    const accounts = Array.from({ length: 32 }, () => ({
      ...quota.accounts[0], balance: null,
      windows: [{ kind: 'week' as const, label: 'Weekly', remainingPercent: 90, resetsAt: null, windowMinutes: 10_080, models }],
      routing: { models, coolingScopes: {} },
    }));
    const read = createProviderShareInsightsReader({ ...deps, quota: async () => ({ ...quota, accounts }) });
    const result = await read('peer', request);
    expect(result.status).toEqual({ quota: 'ready', usage: 'ready' });
    expect(result.quota?.accounts).toHaveLength(accounts.length);
    expect(result.quota?.accounts[0]?.windows[0]?.models).toEqual(models);
    expect(result.quota?.accounts.every(account => account.routing === undefined)).toBe(true);
    expect(accounts[0]?.routing.models).toEqual(models);
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThan(MAX_FRAME_BYTES - 1_024);
  });
  it('rejects unauthorized members and a guest-supplied provider id', async () => {
    const { read, state } = fixture();
    await expect(read('peer', { ...request, providerId: 'other' })).rejects.toThrow(
      'INVALID_PARAMS',
    );
    state.active = false;
    await expect(read('peer', request)).rejects.toThrow('PERMISSION_DENIED');
  });
  it.each(['updatedAt', 'windowReset', 'balanceReset', 'lastUsedAt'] as const)(
    'rejects invalid Date values in %s before displaying a host response',
    async (field) => {
      const { read } = fixture();
      const view = await read('peer', request);
      const account = view.quota!.accounts[0];
      account.windows = [{
        kind: 'week', label: null, remainingPercent: 15, resetsAt: null, windowMinutes: null,
      }];
      const setTime = (value: number | null) => {
        if (field === 'updatedAt') account.updatedAt = value;
        else if (field === 'windowReset') account.windows[0].resetsAt = value;
        else if (field === 'balanceReset') account.balance!.resetsAt = value;
        else view.usage!.parties[0].lastUsedAt = value;
      };
      for (const invalid of [1e300, -1e300, 8_640_000_000_000_001, -8_640_000_000_000_001]) {
        setTime(invalid);
        expect(parseProviderShareInsights(view)).toBeNull();
      }
      for (const valid of [null, 0, 1_792_425_600_000, 8_640_000_000_000_000, -8_640_000_000_000_000]) {
        setTime(valid);
        expect(parseProviderShareInsights(view)).toEqual(view);
      }
    },
  );
  it.each(['todayKey', 'coverageStart', 'day'] as const)(
    'requires a real calendar date for usage %s',
    async (field) => {
      const { read } = fixture();
      const view = await read('peer', request);
      const setDay = (value: string) => {
        if (field === 'day') view.usage!.parties[0].days[0].day = value;
        else view.usage![field] = value;
      };
      for (const invalid of ['2026-99-99', '2026-02-29', '2026-04-31', '', '2026-1-1']) {
        setDay(invalid);
        expect(parseProviderShareInsights(view)).toBeNull();
      }
      for (const valid of ['2024-02-29', '2026-10-19']) {
        setDay(valid);
        expect(parseProviderShareInsights(view)).toEqual(view);
      }
    },
  );
  it('strips unknown fields and ignores data for disabled capabilities on the receiving boundary', async () => {
    const { read } = fixture();
    const view = await read('peer', request);
    expect(parseProviderShareInsights({ ...view, version: 2 })).toBeNull();
    expect(parseProviderShareInsights({ version: 1, capabilities: view.capabilities })).toBeNull();
    for (const capability of ['quota', 'usage'] as const) {
      expect(parseProviderShareInsights({ ...view, [capability]: null })).toBeNull();
      expect(parseProviderShareInsights({
        ...view,
        status: { ...view.status, [capability]: 'disabled' },
        [capability]: null,
      })).toBeNull();
    }
    const parsed = parseProviderShareInsights({
      ...view,
      secret: 'no',
      capabilities: { quota: false, usage: false },
    });
    expect(parsed).toMatchObject({
      quota: null,
      usage: null,
      status: { quota: 'disabled', usage: 'disabled' },
    });
    expect(parsed).not.toHaveProperty('secret');
  });

  it('tracks quotaVersion across cold fills, post-read invalidation, and incompatible mid-flight changes', async () => {
    let version = 'cold';
    let quotaCalls = 0;
    const access = { shareId: 'share', memberId: 'member', providerId: 'acp-plugin:g:h~ab12cd34' };
    const read = createProviderShareInsightsReader({
      captureScope: () => () => {},
      scopeKey: () => 'a',
      access: () => access,
      revision: () => 0,
      visibility: () => ({ quota: true, usage: false, revision: 0 }),
      shares: () => [{
        shareId: 'share',
        providerId: access.providerId,
        hostDeviceId: 'host',
        providerLabel: 'Provider',
        createdAt: '',
        requests: [],
        members: [],
      }],
      owner: () => ({ displayName: 'Owner', avatarUrl: null }),
      history: async () => ({ self: { days: [] }, members: [] } as unknown as ProviderUsageHistoryView),
      quota: async () => {
        quotaCalls += 1;
        if (quotaCalls === 1) version = 'warm';
        if (quotaCalls === 2) version = 'removed';
        return { group: false, partial: false, accounts: [] };
      },
      quotaVersion: () => version,
      isQuotaVersionCompatible: (before, after) => before === after || (before === 'cold' && after === 'warm'),
    });

    const first = await read('peer', { version: 1, includeUsage: false });
    expect(read.isCurrent('peer', first)).toBe(true);

    version = 'warm-changed';
    expect(read.isCurrent('peer', first)).toBe(false);

    await expect(read('peer', { version: 1, includeUsage: false })).rejects.toThrow('Provider share access changed');
  });

  it('rejects a cold quota read when identity changes between quota settlement and parallel batch completion', async () => {
    const access = { shareId: 'share', memberId: 'member', providerId: 'acp-plugin:demo:eng~aaaa1111' };
    let version = 'cold';
    let quotaSettled!: () => void;
    const quotaSettledPromise = new Promise<void>((resolve) => { quotaSettled = resolve; });
    let releaseBudget!: () => void;
    const budgetGate = new Promise<void>((resolve) => { releaseBudget = resolve; });
    const read = createProviderShareInsightsReader({
      captureScope: () => () => {},
      scopeKey: () => 'a',
      access: () => access,
      revision: () => 0,
      visibility: () => ({ quota: true, usage: false, revision: 0 }),
      shares: () => [{
        shareId: 'share',
        providerId: access.providerId,
        hostDeviceId: 'host',
        providerLabel: 'Provider',
        createdAt: '',
        requests: [],
        members: [],
      }],
      owner: () => ({ displayName: 'Owner', avatarUrl: null }),
      history: async () => ({ self: { days: [] }, members: [] } as unknown as ProviderUsageHistoryView),
      quota: async () => {
        version = 'warm-alice';
        quotaSettled();
        return { group: false, partial: false, accounts: [] };
      },
      budget: async () => {
        await budgetGate;
        return null;
      },
      quotaVersion: () => version,
      isQuotaVersionCompatible: (before, after) => before === after
        || (before === 'cold' && (after === 'warm-alice' || after === 'warm-bob')),
    });

    const pending = read('peer', { version: 1, includeUsage: false });
    await quotaSettledPromise;
    await Promise.resolve();
    version = 'warm-bob';
    releaseBudget();
    await expect(pending).rejects.toThrow('Provider share access changed');
  });
});
