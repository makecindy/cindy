import { setTimeout as wait } from 'node:timers/promises';
import { afterEach, expect, it, vi } from 'vitest';
import type { Provider } from '@cindy/model-providers';
import { PROVIDER_QUOTA_REF, type ProviderAccountUsageResult as Result } from '../../../shared/providerAccountUsage.js';
import { QIANFAN_PERSONAL_DASHBOARD } from '../../../shared/qianfanPersonalUsage.js';
import { createBroadcastTap } from '../../device-link/broadcastTapCore.js';
import * as service from '../../maker-host/provider-account-usage.js';
import { createProviderPartition, type ProviderOperation } from '../m7ProviderPartition.js';
import { createProviderQuotaWindowCore, type ProviderQuotaWindowPorts } from '../providerQuotaWindowCore.js';

const personal = 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1';
const coding = 'https://coding.dashscope.aliyuncs.com/v1';
const qianfan = 'https://qianfan.baidubce.com/v2/tokenplan/personal';
function provider(id: string, upstream: string, catalogPresetId?: string): Provider {
  return { id, name: id, source: 'user', agents: ['codex'], auth: { method: 'apiKey' },
    routing: { codex: { upstream, catalogPresetId, authStrategy: 'api-key-header' } }, models: {} } as Provider;
}

const bailianReady = { status: 'ready', stale: false, snapshot: {
  kind: 'bailian-personal-quota', usedPercent: 42, resetsAt: null, fetchedAt: 2,
} } as const;
const qianfanReady = { status: 'ready', stale: false, snapshot: {
  kind: 'qianfan-personal-quota', unit: 'tokens', total: 5, used: 2, expiresAt: 10, fetchedAt: 2,
} } as const;
const pending = { status: 'unavailable', error: 'bailian-confirmation-required',
  bailianCodingBinding: { state: 'pending', confirmationId: 'private-fixture-id' } } as const;
const disconnected = { status: 'unavailable', error: 'no-credentials' } as const;
const connect = { providerId: 'b', action: 'connect' } as const;
const connectQ = { providerId: 'q', action: 'connect' } as const;

function fixture() {
  const catalog: Record<string, Provider> = {
    b: provider('b', personal, 'aliyun-bailian-token-plan-cn'),
    c: provider('c', coding, 'aliyun-bailian-coding'),
    q: provider('q', qianfan), d: provider('d', 'https://api.deepseek.com'),
  };
  const document = {}, lease = {}, abort = new AbortController();
  const target = { senderId: 1, document, owner: 'A', ownerGeneration: 1, profile: 'test', partition: {}, bindingGeneration: 1 };
  const current = vi.fn(), delivery = vi.fn();
  const scope: ProviderOperation = { caller: 'window', document, target, signal: abort.signal, admission: lease,
    holdGeneration: 1, assertCurrent: current, assertDelivery: delivery };
  const stamp = { dataOwnerId: 'A', ownerGeneration: 1 };
  const owner = createBroadcastTap({ activeOwnerScopeKey: () => JSON.stringify(stamp),
    getActiveDataOwnerPushStamp: () => ({ ...stamp }), isAppSessionBoundaryPending: () => false });
  const captured = vi.fn(owner.captureDataOwnerBroadcastScope);
  const broadcast = vi.fn<ProviderQuotaWindowPorts['broadcastToAllWindows']>();
  const rebuild = vi.fn();
  const changed = { notify: true, result: bailianReady as Result, q: qianfanReady as Result,
    beforeReturn: undefined as (() => void | Promise<void>) | undefined };
  const read = vi.fn<typeof service.readProviderAccountUsage>(async request => {
    await changed.beforeReturn?.();
    return request.providerId === 'q' ? changed.q : changed.result;
  });
  const bailian = vi.fn<typeof service.mutateBailianPersonalUsage>(async (_id, _action, _confirmation, notify) => {
    if (changed.notify) notify?.();
    await changed.beforeReturn?.();
    return changed.result;
  });
  const q = vi.fn<typeof service.readQianfanPersonalUsage>(async () => {
    await changed.beforeReturn?.();
    return changed.q;
  });
  const active: NonNullable<ReturnType<ProviderQuotaWindowPorts['current']>> = {
    ...target, lease, held: false, holdGeneration: 1,
    readProvider: id => catalog[id],
    services: { readProviderAccountUsage: read, mutateBailianPersonalUsage: bailian, readQianfanPersonalUsage: q },
  };
  const core = createProviderQuotaWindowCore({
    current: id => active.senderId === id ? active : null, captureDataOwnerBroadcastScope: captured,
    isDataOwnerBroadcastScopeCurrent: owner.isDataOwnerBroadcastScopeCurrent,
    broadcastToAllWindows: broadcast, rebuildLocalQuotaView: rebuild,
  });
  function silent() {
    expect(broadcast).not.toHaveBeenCalled();
    expect(rebuild).not.toHaveBeenCalled();
  }
  return { scope, stamp, abort, current, delivery, catalog, active, core, captured, broadcast, rebuild, changed, read, bailian, q, silent };
}

afterEach(() => {
  service.setBailianPersonalUsageAdapter(undefined);
  service.setBailianCodingUsageAdapter(undefined);
  service.setQianfanPersonalUsageAdapter(undefined);
  service.resetProviderAccountUsageForTest();
});

it('projects only daily CloudOS quota fields to the calling window', async () => {
  const f = fixture();
  f.catalog.cloud = provider('cloud', 'https://gemini-api.cloudos.com/v1');
  f.active.services = service;
  service.setAccountUsageOwnerStampReader(() => ({ dataOwnerId: 'A', generation: 1 }));
  service.setAccountUsageProviderReader(id => f.catalog[id]);
  service.setAccountUsageKeyReader(() => 'synthetic-local-only');
  const resetsAt = Date.now() + 3600000;
  service.setAccountUsageFetch(async () => new Response(JSON.stringify({
    plan: 'coding_plan', daily_used_pct: 23, resets_at: new Date(resetsAt).toISOString(),
    reset_window_hours: 24, seat_code: 'private-fixture', today: { total_tokens: 12345 },
  })));
  const partition = createProviderPartition(f.core.quota);
  const result = await partition.usage(f.scope, { providerId: 'cloud', agent: 'codex' });
  expect(result).toEqual({ status: 'ready', stale: false, agent: 'codex',
    snapshot: { kind: 'cloudos-quota', usedPercent: 23, fetchedAt: expect.any(Number), resetsAt } });
  expect(result[PROVIDER_QUOTA_REF]).toBeUndefined();
  f.silent();
});

it('runs the original usage service for all three sources and keeps account keys local', async () => {
  const f = fixture();
  f.active.services = service;
  service.setAccountUsageOwnerStampReader(() => ({ dataOwnerId: 'A', generation: 1 }));
  service.setAccountUsageProviderReader(id => f.catalog[id]);
  service.setAccountUsageKeyReader(() => 'synthetic-local-only');
  const fetchUsage = vi.fn(async () => new Response(JSON.stringify({
    is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '4', granted_balance: '1', topped_up_balance: '3' }],
  })));
  service.setAccountUsageFetch(fetchUsage);
  const personalRead = vi.fn(async () => bailianReady);
  const qRead = vi.fn(async () => qianfanReady);
  service.setBailianPersonalUsageAdapter({ read: personalRead, connect: personalRead, disconnect: async () => disconnected });
  service.setQianfanPersonalUsageAdapter({ read: qRead, connect: qRead, disconnect: async () => disconnected });
  const partition = createProviderPartition(f.core.quota);
  const usage = (providerId: string) => partition.usage(f.scope, { providerId, forceRefresh: true });
  await expect(usage('b')).resolves.toMatchObject(bailianReady);
  await expect(usage('q')).resolves.toMatchObject(qianfanReady);
  const balance = await usage('d');
  expect(balance).toMatchObject({ status: 'ready', snapshot: { kind: 'deepseek-balance', isAvailable: true } });
  expect(balance[PROVIDER_QUOTA_REF]).toBeUndefined();
  expect(JSON.stringify(balance)).not.toContain('synthetic-local-only');
  expect(personalRead).toHaveBeenCalledExactlyOnceWith(JSON.stringify({ dataOwnerId: 'A', generation: 1 }), true, 'b');
  expect(qRead).toHaveBeenCalledExactlyOnceWith(JSON.stringify({ dataOwnerId: 'A', generation: 1 }), 'q', true);
  expect(fetchUsage).toHaveBeenCalledOnce();
  f.silent();
  await partition.connection(f.scope, 'qianfan', { ...connectQ, action: 'disconnect' });
  await partition.connection(f.scope, 'bailian', { ...connect, action: 'disconnect' });
  expect(f.broadcast.mock.calls.map(([key]) => key)).toEqual(['maker:provider:qianfan-quota-changed', 'maker:provider:bailian-quota-changed']);
  expect(f.rebuild).toHaveBeenCalledTimes(2);
});

it('projects only usage fields across the boundary', async () => {
  const f = fixture();
  const privateFields = { cookie: 'fixture', token: 'fixture', credential: { key: 'fixture' }, [PROVIDER_QUOTA_REF]: 'fixture' };
  const raw = { status: 'ready', stale: false, ...privateFields, dashboardUrl: 'https://invalid.example/?cookie=fixture',
    snapshot: { kind: 'deepseek-balance', fetchedAt: 1, isAvailable: true, ...privateFields,
      balances: [{ currency: 'USD', totalBalance: '10', grantedBalance: '0', toppedUpBalance: '10', ...privateFields }] } } as const;
  f.changed.result = { ...raw, snapshot: { ...raw.snapshot, balances: [...raw.snapshot.balances] } };
  const input = { providerId: 'd', ...privateFields, agent: 'codex' as const };
  const result = await f.core.usage(f.scope, input);
  expect(f.read).toHaveBeenCalledExactlyOnceWith({ providerId: 'd', agent: 'codex' }, undefined, true);
  expect(result).toStrictEqual({ status: 'ready', stale: false, snapshot: { kind: 'deepseek-balance', fetchedAt: 1,
    isAvailable: true, balances: [{ currency: 'USD', totalBalance: '10', grantedBalance: '0', toppedUpBalance: '10' }] } });
  f.silent();
});

it('projects Vercel credits as decimal strings and rejects other values', async () => {
  const f = fixture();
  f.catalog.v = provider('v', 'https://ai-gateway.vercel.sh/v1', 'vercel-ai-gateway');
  const snapshot = { kind: 'vercel-gateway-credits', fetchedAt: 1, balance: '-0.02', tokenPass: { remaining: null, resetsAt: 9,
    window: { used: '0.0042', limit: '20', resetsAt: null } } } as const;
  const usage = (value: object) => {
    f.changed.result = { status: 'ready', stale: false, snapshot: value } as Result;
    return f.core.usage(f.scope, { providerId: 'v' });
  };
  expect(await usage({ ...snapshot, total_used: '4', tokenPass: { ...snapshot.tokenPass, credential: 'fixture' } }))
    .toStrictEqual({ status: 'ready', stale: false, snapshot });
  expect(await usage({ ...snapshot, tokenPass: null })).toMatchObject({ snapshot: { tokenPass: null } });
  await expect(usage({ ...snapshot, balance: 'private' })).rejects.toThrow();
  await expect(usage({ ...snapshot, tokenPass: { ...snapshot.tokenPass, window: { used: 'private', limit: '1', resetsAt: null } } })).rejects.toThrow();
  f.changed.result = { status: 'unavailable', error: 'auth', usageKind: 'vercel-gateway-credits' };
  expect(await f.core.usage(f.scope, { providerId: 'v' })).toEqual(f.changed.result);
  f.silent();
});

it('only invalidates Bailian after the actual change callback and settlement', async () => {
  const f = fixture();
  f.changed.notify = false;
  await f.core.connection(f.scope, 'bailian', connect);
  f.silent();
  f.changed.notify = true;
  f.changed.beforeReturn = f.silent;
  await f.core.connection(f.scope, 'bailian', connect);
  expect(f.broadcast).toHaveBeenCalledExactlyOnceWith('maker:provider:bailian-quota-changed', { providerId: 'b' }, f.captured.mock.results[1]!.value);
  expect(f.broadcast.mock.calls[0]![2]).toBe(f.captured.mock.results[1]!.value);
  expect(f.rebuild).toHaveBeenCalledOnce();
  expect(f.broadcast.mock.invocationCallOrder[0]).toBeLessThan(f.rebuild.mock.invocationCallOrder[0]!);
});

it('routes Qianfan only to its original adapter and broadcasts the empty payload', async () => {
  const f = fixture();
  const result = await f.core.connection(f.scope, 'qianfan', connectQ);
  expect(result).toEqual({ ...qianfanReady, dashboardUrl: QIANFAN_PERSONAL_DASHBOARD });
  expect(f.q).toHaveBeenCalledExactlyOnceWith({ providerId: 'q' }, 'connect');
  expect(f.bailian).not.toHaveBeenCalled();
  expect(f.broadcast).toHaveBeenCalledExactlyOnceWith('maker:provider:qianfan-quota-changed', {}, f.captured.mock.results[0]!.value);
  expect(f.rebuild).toHaveBeenCalledOnce();
});

it('keeps confirmation aliases local and bound to the original operation', async () => {
  const f = fixture();
  f.changed.result = pending;
  const result = await f.core.connection(f.scope, 'bailian', { ...connect, providerId: 'c' });
  const binding = result.bailianCodingBinding;
  if (binding?.state !== 'pending') throw new Error('missing confirmation');
  const confirmationId = binding.confirmationId;
  expect(confirmationId).not.toBe(pending.bailianCodingBinding.confirmationId);
  const ticket = { action: 'confirm', providerId: 'c', confirmationId } as const;
  await expect(f.core.connection(f.scope, 'qianfan', { ...connectQ, confirmationId })).rejects.toThrow();
  await expect(f.core.connection(f.scope, 'qianfan', { ...ticket, providerId: 'q' })).rejects.toThrow();
  await expect(f.core.connection(f.scope, 'bailian', { ...ticket, confirmationId: pending.bailianCodingBinding.confirmationId })).rejects.toThrow();
  expect(f.q).not.toHaveBeenCalled();
  await expect(f.core.connection({ ...f.scope, admission: {} }, 'bailian', ticket)).rejects.toThrow();
  await f.core.connection(f.scope, 'qianfan', connectQ);
  f.changed.result = { status: 'ready', stale: false, snapshot: { kind: 'bailian-coding-quota', level: null, fetchedAt: 1, windows: [] } };
  await f.core.connection(f.scope, 'bailian', ticket);
  expect(f.bailian.mock.calls[1]?.[2]).toBe(pending.bailianCodingBinding.confirmationId);
  await expect(f.core.connection(f.scope, 'bailian', ticket)).rejects.toThrow();
  expect(f.bailian).toHaveBeenCalledTimes(2);
});

it('refuses direct source confusion even through the Host ports', async () => {
  const f = fixture();
  await expect(f.core.quota.bailian(f.scope, 'q', 'connect')).rejects.toThrow();
  await expect(f.core.quota.qianfan(f.scope, 'b', 'connect')).rejects.toThrow();
  await expect(f.core.quota.bailian(f.scope, 'd', 'connect')).rejects.toThrow();
  expect(f.bailian).not.toHaveBeenCalled();
  expect(f.q).not.toHaveBeenCalled();
});

for (const lane of ['bailian', 'qianfan'] as const) {
  for (const failure of ['throw', 'unsupported', 'network'] as const) {
    it(lane + ' never invalidates on ' + failure, async () => {
      const f = fixture();
      f.changed.result = f.changed.q = failure === 'unsupported' ? { status: 'unsupported' } : { status: 'unavailable', error: 'network' };
      if (failure === 'throw') f.changed.beforeReturn = () => { throw new Error('private-fixture-value'); };
      const run = f.core.connection(f.scope, lane, lane === 'bailian' ? connect : connectQ);
      if (failure === 'throw') await expect(run).rejects.toThrow(/^Provider quota operation unavailable$/);
      else await expect(run).resolves.toMatchObject(f.changed.result);
      f.silent();
    });
  }
}

type Fixture = ReturnType<typeof fixture>;
const changes = {
  account: (f: Fixture) => { f.stamp.dataOwnerId = 'B'; },
  generation: (f: Fixture) => { f.stamp.ownerGeneration++; },
  partition: (f: Fixture) => { Object.assign(f.active, { partition: {} }); },
  document: (f: Fixture) => { Object.assign(f.active, { document: {} }); },
  lease: (f: Fixture) => { f.active.lease = {}; },
  binding: (f: Fixture) => { Object.assign(f.active, { bindingGeneration: 2 }); },
  signal: (f: Fixture) => f.abort.abort(),
  route: (f: Fixture) => { f.catalog.b = { ...f.catalog.q!, id: 'b' }; },
};
for (const [name, change] of Object.entries(changes)) {
  it('no dispatch after ' + name, async () => {
    const f = fixture();
    const run = f.core.connection(f.scope, 'bailian', connect);
    change(f);
    await expect(run).rejects.toThrow();
    expect(f.bailian).not.toHaveBeenCalled();
    f.silent();
  });
  it('no invalidation after ' + name, async () => {
    const f = fixture();
    f.changed.beforeReturn = () => change(f);
    await expect(f.core.connection(f.scope, 'bailian', connect)).rejects.toThrow();
    f.silent();
  });
}

it.each(['held', 'advanced'])('denies before dispatch when the writer is %s', async mode => {
  const f = fixture();
  const run = f.core.connection(f.scope, 'qianfan', connectQ);
  if (mode === 'held') f.active.held = true;
  else f.active.holdGeneration++;
  await expect(run).rejects.toThrow();
  expect(f.q).not.toHaveBeenCalled();
  f.silent();
});

it('delivers a committed action during hold and measures asynchronous settlement', async () => {
  const f = fixture();
  f.changed.beforeReturn = async () => {
    if (process.env.CINDY_TEST_SLOW_FS === '1') {
      const start = performance.now();
      await wait(1 + Number(process.env.CINDY_TEST_SLOW_FS_SEED ?? 1) % 9);
      const elapsed = performance.now() - start;
      expect(elapsed).toBeGreaterThan(0);
      process.stdout.write('settlement-ms=' + elapsed.toFixed(3) + '\n');
    }
    f.active.held = true;
    f.active.holdGeneration++;
    f.current.mockImplementation(() => { throw new Error('hold'); });
  };
  await expect(f.core.connection(f.scope, 'qianfan', connectQ)).resolves.toMatchObject(qianfanReady);
  expect(f.delivery).toHaveBeenCalled();
  expect(f.rebuild).toHaveBeenCalledOnce();
  expect(f.q).toHaveBeenCalledOnce();
});

it('keeps the service ticket behind the Host port across separate requests', async () => {
  const f = fixture();
  const { quota } = f.core;
  f.changed.result = pending;
  const result = await quota.bailian(f.scope, 'c', 'connect');
  const binding = result.bailianCodingBinding;
  if (binding?.state !== 'pending') throw new Error('no alias');
  const alias = binding.confirmationId;
  expect(alias).not.toBe(pending.bailianCodingBinding.confirmationId);
  const next = { ...f.scope, signal: new AbortController().signal };
  f.abort.abort();
  await expect(quota.bailian(next, 'c', 'confirm', pending.bailianCodingBinding.confirmationId)).rejects.toThrow();
  await expect(quota.bailian({ ...next, holdGeneration: 2 }, 'c', 'confirm', alias)).rejects.toThrow();
  const doc = {};
  Object.assign(f.active, { document: doc });
  await expect(quota.bailian({ ...next, document: doc, target: { ...next.target, document: doc } }, 'c', 'confirm', alias)).rejects.toThrow();
  Object.assign(f.active, { document: next.document });
  f.changed.result = disconnected;
  await quota.bailian(next, 'c', 'confirm', alias);
  expect(f.bailian.mock.calls[1]?.[2]).toBe(pending.bailianCodingBinding.confirmationId);
  await expect(quota.bailian(next, 'c', 'confirm', alias)).rejects.toThrow();
  expect(f.bailian).toHaveBeenCalledTimes(2);
});

it('does not refresh again for a late result after disconnect', async () => {
  const f = fixture();
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  f.changed.beforeReturn = () => { entered.resolve(); return release.promise; };
  const previous = f.core.connection(f.scope, 'qianfan', connectQ);
  await entered.promise;
  f.changed.beforeReturn = undefined;
  f.changed.q = disconnected;
  await f.core.connection(f.scope, 'qianfan', { ...connectQ, action: 'disconnect' });
  release.resolve();
  await expect(previous).rejects.toThrow();
  expect(f.broadcast).toHaveBeenCalledOnce();
  expect(f.rebuild).toHaveBeenCalledOnce();
});

it('requires a matching snapshot lane even for a changed connection', async () => {
  const f = fixture();
  f.changed.q = bailianReady;
  await expect(f.core.connection(f.scope, 'qianfan', connectQ)).rejects.toThrow();
  f.silent();
});

it('checks owner continuity again before rebuilding a view', async () => {
  const f = fixture();
  f.broadcast.mockImplementationOnce(() => { f.stamp.ownerGeneration++; });
  await expect(f.core.connection(f.scope, 'qianfan', connectQ)).rejects.toThrow();
  expect(f.broadcast).toHaveBeenCalledOnce();
  expect(f.rebuild).not.toHaveBeenCalled();
});
