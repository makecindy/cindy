import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createProviderShareUsageStore, flushProviderShareUsageStore, installProviderShareUsageStore, providerShareUsageRangeStart } from '../providerShareUsageStore';

const sample = (model: string, input: number, output: number, turns = 1) => ({
  model, turns, inputTokens: input, outputTokens: output, cacheReadTokens: 0, cacheCreateTokens: 0, sdkCostUsd: 0,
});

const directRoute = (now: number) => ({
  ownerScope: 'global:owner-1', ownerDeviceId: 'owner-pc', shareId: 'share-1', memberId: 'guest-1',
  guestDeviceId: 'guest-pc', sessionId: 'task-1', executorDeviceId: 'member-pc-1',
  executorProviderId: 'local-openai', agentKind: 'codex', providerId: 'openai',
  memberKey: 'device:member-1', model: 'gpt',
  generation: '11111111-1111-4111-8111-111111111111', expiresAt: now + 30 * 60_000,
});

describe('provider share usage store', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'provider-share-usage-'));
  });
  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('imports offline standby totals exactly once across restart and advances only by the delta', async () => {
    const file = path.join(dir, 'usage.json');
    const now = new Date('2026-11-08T12:00:00Z').getTime();
    let store = createProviderShareUsageStore(file, { now: () => now });
    const total = { id: 'a'.repeat(64), memberId: 'guest', guestDeviceId: 'guest-pc', sessionId: 'task', generation: 'grant',
      executorDeviceId: 'standby', providerId: 'group', kind: 'codex', day: '2026-11-08', model: 'gpt', sequence: 1,
      totals: { turns: 1, inputTokens: 100, outputTokens: 50, cacheReadTokens: 0, cacheCreateTokens: 0, sdkCostUsd: 0 } };
    await store.importStandbyTotal('share', total);
    store = createProviderShareUsageStore(file, { now: () => now });
    await store.importStandbyTotal('share', total);
    await store.importStandbyTotal('share', { ...total, sequence: 2, totals: { ...total.totals, inputTokens: 150 } });
    const result = store.query(new Set(['share']), 'all');
    expect(result[0].models[0]).toMatchObject({ inputTokens: 150, outputTokens: 50, turns: 1 });
    await expect(store.importStandbyTotal('share', { ...total, sequence: 3 })).rejects.toThrow('decreased');
    await store.flush();
  });

  it('reconstructs only one member/provider over seven local dates and advances at midnight', async () => {
    let now = new Date(2026, 9, 22, 10).getTime();
    const file = path.join(dir, 'usage.json');
    const store = createProviderShareUsageStore(file, { now: () => now });
    const write = (share: string, member: string, provider: string, model: string, tokens: number) =>
      store.record(share, member, { kind: 'codex', providerId: provider, memberKey: 'local', samples: [{ ...sample(model, tokens, 0), cacheReadTokens: 99999 }] });
    write('s', 'alice', 'p', 'new-model', 60);
    write('s', 'bob', 'p', 'new-model', 900);
    write('s', 'alice', 'another-provider', 'new-model', 900);
    write('another-share', 'alice', 'p', 'new-model', 900);
    now = new Date(2026, 9, 28, 10).getTime();
    write('s', 'alice', 'p', 'other-model', 40);
    const current = store.memberTokenSnapshot(new Set(['s']), 'p', 'alice');
    expect(current).toMatchObject({ available: true, windowStart: '2026-10-22', windowEnd: '2026-10-28',
      models: [{ model: 'new-model', tokens: 60 }, { model: 'other-model', tokens: 40 }] });
    now = current.nextWindowAt;
    expect(store.memberTokenSnapshot(new Set(['s']), 'p', 'alice')).toMatchObject({ windowStart: '2026-10-23', models: [{ model: 'other-model', tokens: 40 }] });
    await store.flush();
    expect(createProviderShareUsageStore(file, { now: () => now }).memberTokenSnapshot(new Set(['s']), 'p', 'alice').models).toEqual([{ model: 'other-model', tokens: 40 }]);
  });
  it('computes a 30-calendar-day input+output token snapshot excluding cache and rolls off day 31', () => {
    let now = new Date(2026, 8, 28, 12).getTime();
    const store = createProviderShareUsageStore(path.join(dir, 'usage-30d.json'), { now: () => now });
    const record = (model: string, input: number, output: number, cacheRead = 5000, cacheCreate = 3000) =>
      store.record('s', 'alice', {
        kind: 'claude-code',
        providerId: 'p',
        memberKey: 'local',
        samples: [{ model, turns: 1, inputTokens: input, outputTokens: output, cacheReadTokens: cacheRead, cacheCreateTokens: cacheCreate, sdkCostUsd: 0 }],
      });
    record('outside-30d', 999, 1);
    now = new Date(2026, 8, 29, 9).getTime();
    record('day-1', 70, 30);
    now = new Date(2026, 9, 28, 10).getTime();
    record('day-30', 40, 10);
    const snapshot = store.memberTokenSnapshot(new Set(['s']), 'p', 'alice', now, 30);
    expect(snapshot).toMatchObject({
      available: true,
      windowStart: '2026-09-29',
      windowEnd: '2026-10-28',
      models: [{ model: 'day-1', tokens: 100 }, { model: 'day-30', tokens: 50 }],
    });
    const nextDay = store.memberTokenSnapshot(new Set(['s']), 'p', 'alice', snapshot.nextWindowAt, 30);
    expect(nextDay).toMatchObject({
      available: true,
      windowStart: '2026-09-30',
      windowEnd: '2026-10-29',
      models: [{ model: 'day-30', tokens: 50 }],
    });
  });
  it('marks corrupt usage unavailable across subsequent writes and reloads', async () => {
    const file = path.join(dir, 'usage.json');
    fs.writeFileSync(file, '{broken');
    const store = createProviderShareUsageStore(file);
    expect(store.memberTokenSnapshot(new Set(['s']), 'p', 'alice').available).toBe(false);
    expect(() => store.record('s', 'alice', { kind: 'codex', providerId: 'p', memberKey: 'local', samples: [sample('model', 1, 0)] })).toThrow('ledger');
    await expect(store.flush()).rejects.toThrow('ledger');
    expect(fs.readFileSync(file, 'utf8')).toBe('{broken');
    expect(createProviderShareUsageStore(file).memberTokenSnapshot(new Set(['s']), 'p', 'alice').available).toBe(false);
  });

  it.each(['corrupt-json', 'legacy-marker', 'dated-invalid-row'] as const)(
    'recovers after incomplete data leaves seven local dates, including reloads (%s)', async (damage) => {
      let now = new Date(2026, 9, 22, 12).getTime();
      const file = path.join(dir, 'usage.json');
      fs.writeFileSync(file, damage === 'corrupt-json' ? '{broken' : JSON.stringify({ version: 1,
        rows: damage === 'dated-invalid-row' ? [{ day: '2026-10-21', inputTokens: -1 }] : [],
        ...(damage === 'legacy-marker' ? { incomplete: true } : {}),
      }));
      let store = createProviderShareUsageStore(file, { now: () => now });
      const snapshot = () => store.memberTokenSnapshot(new Set(['s']), 'p', 'alice');
      expect(snapshot().available).toBe(false);
      if (damage === 'corrupt-json') {
        await expect(store.flush()).rejects.toThrow('ledger');
        expect(fs.readFileSync(file, 'utf8')).toBe('{broken');
        fs.writeFileSync(file, JSON.stringify({ version: 1, rows: [], incompleteThroughDay: '2026-10-22' }));
      }
      await store.flush();
      now = new Date(2026, 9, 23, 12).getTime();
      store = createProviderShareUsageStore(file, { now: () => now });
      expect(snapshot().available).toBe(false);
      store.record('s', 'alice', { kind: 'codex', providerId: 'p', memberKey: 'local', samples: [sample('model', 10, 5)] });
      await store.flush();
      now = new Date(2026, 9, damage === 'dated-invalid-row' ? 28 : 29, 12).getTime();
      store = createProviderShareUsageStore(file, { now: () => now });
      expect(snapshot()).toMatchObject({ available: true, models: [{ model: 'model', tokens: 15 }] });
    },
  );
  it.each(['EACCES', 'EIO', 'EBUSY'])('keeps unread %s safety state closed and retries after recovery', async (code) => {
    const file = path.join(dir, 'unread-ledger.json');
    const route = { ...directRoute(Date.now()), memberJoinedAt: 'g1' };
    const snapshot = (joinedAt: string) => [{ shareId: route.shareId, members: [{ memberId: route.memberId, joinedAt }] }];
    const initial = createProviderShareUsageStore(file);
    await initial.reconcileMemberGenerations(route.ownerScope, route.ownerDeviceId, snapshot('g1'));
    await initial.registerDirectReceiptRoute(route);
    await initial.commitDirectReceiptRoute(route);
    const originalRead = fs.readFileSync.bind(fs);
    const originalReadAsync = fsp.readFile.bind(fsp);
    const saved = originalRead(file, 'utf8');
    let unreadable = true;
    const read = vi.spyOn(fs, 'readFileSync').mockImplementation((...args: Parameters<typeof fs.readFileSync>) => {
      if (unreadable && String(args[0]) === file) throw Object.assign(new Error('fixture read failure'), { code });
      return originalRead(...args);
    });
    const readAsync = vi.spyOn(fsp, 'readFile').mockImplementation(((...args: Parameters<typeof fsp.readFile>) => {
      if (unreadable && String(args[0]) === file) return Promise.reject(Object.assign(new Error('fixture read failure'), { code }));
      return originalReadAsync(...args);
    }) as typeof fsp.readFile);
    const restarted = createProviderShareUsageStore(file);
    const renewed = { ...route, memberJoinedAt: 'g2', generation: '22222222-2222-4222-8222-222222222222' };
    expect(() => restarted.listPendingDirectCleanup(route.ownerScope)).toThrow('ledger');
    expect(() => restarted.memberGenerationReady(route, 'g2')).toThrow('ledger');
    expect(() => restarted.findDirectTaskLocation(route)).toThrow('ledger');
    await expect(restarted.reconcileMemberGenerations(route.ownerScope, route.ownerDeviceId, snapshot('g2'))).rejects.toThrow('ledger');
    await expect(restarted.registerDirectReceiptRoute(renewed)).rejects.toThrow('ledger');
    await expect(restarted.commitDirectReceiptRoute(renewed)).rejects.toThrow('ledger');
    expect(() => restarted.record(route.shareId, route.memberId,
      { kind: 'codex', providerId: 'openai', memberKey: 'local', samples: [sample('gpt', 1, 1)] })).toThrow('ledger');
    await expect(restarted.flush()).rejects.toThrow('ledger');
    expect(originalRead(file, 'utf8')).toBe(saved);
    unreadable = false;
    await restarted.reconcileMemberGenerations(route.ownerScope, route.ownerDeviceId, snapshot('g2'));
    expect(restarted.memberGenerationReady(route, 'g2')).toBe(false);
    expect(restarted.findDirectTaskLocation(route)).toBeNull();
    const target = restarted.listPendingDirectCleanup(route.ownerScope)[0]!;
    expect(target.executorDeviceId).toBe(route.executorDeviceId);
    await expect(restarted.registerDirectReceiptRoute(renewed)).rejects.toThrow('cleanup is pending');
    await restarted.acknowledgeMemberCleanup(restarted.listPendingMemberCleanup(route.ownerScope, route.ownerDeviceId)[0]!);
    await restarted.acknowledgeDirectCleanup(target);
    await restarted.registerDirectReceiptRoute(renewed);
    await restarted.commitDirectReceiptRoute(renewed);
    read.mockRestore();
    readAsync.mockRestore();
  });

  it.each(['memberGenerations', 'directReceiptRoutes', 'directCleanupTargets', 'directTaskLocations', 'recentUsageIds'])
    ('rejects malformed %s without publishing partial state or overwriting disk', async (field) => {
      const file = path.join(dir, 'invalid-safety.json');
      const route = { ...directRoute(Date.now()), memberJoinedAt: 'g1' };
      const initial = createProviderShareUsageStore(file);
      const snapshot = (joinedAt: string) => [{ shareId: route.shareId, members: [{ memberId: route.memberId, joinedAt }] }];
      await initial.reconcileMemberGenerations(route.ownerScope, route.ownerDeviceId, snapshot('g1'));
      await initial.registerDirectReceiptRoute(route);
      await initial.commitDirectReceiptRoute(route);
      const valid = JSON.parse(fs.readFileSync(file, 'utf8'));
      const restarted = createProviderShareUsageStore(file);
      for (const invalid of [null, {}, [...valid[field], null], [...valid[field], ...valid[field], { invalid: true }]]) {
        const body = JSON.stringify({ ...valid, [field]: invalid });
        fs.writeFileSync(file, body);
        expect(() => restarted.memberGenerationReady(route, 'g2')).toThrow('ledger');
        await expect(restarted.reconcileMemberGenerations(route.ownerScope, route.ownerDeviceId, snapshot('g2'))).rejects.toThrow('ledger');
        await expect(restarted.flush()).rejects.toThrow('ledger');
        expect(fs.readFileSync(file, 'utf8')).toBe(body);
      }
      fs.writeFileSync(file, JSON.stringify(valid));
      await restarted.reconcileMemberGenerations(route.ownerScope, route.ownerDeviceId, snapshot('g2'));
      expect(restarted.memberGenerationReady(route, 'g2')).toBe(false);
      expect(restarted.listPendingDirectCleanup(route.ownerScope)).toHaveLength(1);
    });

  it('rejects contradictory duplicate cleanup fences instead of keeping the last entry', async () => {
    const file = path.join(dir, 'duplicate-safety.json');
    const route = directRoute(Date.now());
    const target = { ...route, cleanupEpoch: 1, pendingId: '33333333-3333-4333-8333-333333333333' };
    const body = JSON.stringify({ version: 1, rows: [], directCleanupTargets: [target, { ...target, pendingId: undefined }] });
    fs.writeFileSync(file, body);
    const store = createProviderShareUsageStore(file);
    expect(() => store.listPendingDirectCleanup(route.ownerScope)).toThrow('Duplicate');
    await expect(store.registerDirectReceiptRoute(route)).rejects.toThrow('Duplicate');
    expect(fs.readFileSync(file, 'utf8')).toBe(body);
  });

  it('preserves oversized cleanup/receipt arrays and migrates every old executor before enforcing admission limits', async () => {
    const file = path.join(dir, 'oversized-safety.json');
    const now = Date.now();
    const route = directRoute(now);
    const pendingId = '33333333-3333-4333-8333-333333333333';
    const routes = Array.from({ length: 20_001 }, (_, index) => ({ ...route, sessionId: `task-${index}`,
      executorDeviceId: `M-${index}`, committedAt: now, expiresAt: now - 60 * 60_000 }));
    const targets = Array.from({ length: 20_001 }, (_, index) => ({ ...route, executorDeviceId: `N-${index}`,
      cleanupEpoch: 1, ...(index === 0 ? { pendingId } : {}) }));
    fs.writeFileSync(file, JSON.stringify({ version: 1, rows: [], directReceiptRoutes: routes, directCleanupTargets: targets }));
    const store = createProviderShareUsageStore(file, { now: () => now });
    expect(store.listPendingDirectCleanup(route.ownerScope)[0]).toMatchObject({ executorDeviceId: 'N-0', pendingId });
    expect(store.findDirectTaskLocation({ ...route, sessionId: 'task-0' })?.executorDeviceId).toBe('M-0');
    await store.flush();
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(saved.directCleanupTargets).toHaveLength(40_002);
    expect(saved.directTaskLocations).toHaveLength(20_001);
    expect(saved.directCleanupTargets[0]).toMatchObject({ executorDeviceId: 'N-0', pendingId });
    await expect(store.registerDirectReceiptRoute({ ...route, sessionId: 'new-task' })).rejects.toThrow('ledger is full');
  });

  it('fences a reapproved member across restart until local and every executor cleanup ACK', async () => {
    const file = path.join(dir, 'membership.json');
    const now = Date.now();
    const route = { ...directRoute(now), memberJoinedAt: 'server-g1' };
    const snapshot = (joinedAt: string) => [{ shareId: route.shareId, members: [{ memberId: route.memberId, joinedAt }] }];
    let store = createProviderShareUsageStore(file, { now: () => now });
    await store.reconcileMemberGenerations(route.ownerScope, route.ownerDeviceId, snapshot('server-g1'));
    await store.registerDirectReceiptRoute(route);
    await store.commitDirectReceiptRoute(route);
    expect(await store.reconcileMemberGenerations(route.ownerScope, route.ownerDeviceId, snapshot('server-g1'))).toEqual([]);
    expect(store.findDirectTaskLocation(route)?.executorDeviceId).toBe('member-pc-1');
    store = createProviderShareUsageStore(file, { now: () => now });
    const [pending] = await store.reconcileMemberGenerations(route.ownerScope, route.ownerDeviceId, snapshot('server-g2'));
    expect(store.findDirectTaskLocation(route)).toBeNull();
    expect(store.listActiveDirectReceiptRoutes(route.ownerScope)).toEqual([]);
    const renewed = { ...route, memberJoinedAt: 'server-g2', generation: '22222222-2222-4222-8222-222222222222' };
    await expect(store.registerDirectReceiptRoute(renewed)).rejects.toThrow('cleanup is pending');
    await expect(store.commitDirectReceiptRoute(route)).rejects.toThrow();
    await store.acknowledgeMemberCleanup(pending!);
    expect(store.memberGenerationReady(route, 'server-g2')).toBe(false);
    await expect(store.registerDirectReceiptRoute(renewed)).rejects.toThrow('cleanup is pending');
    const target = store.listPendingDirectCleanup(route.ownerScope)[0]!;
    expect(target).toMatchObject({ executorDeviceId: route.executorDeviceId, pendingId: expect.any(String) });
    await store.acknowledgeDirectCleanup(target);
    expect(store.memberGenerationReady(route, 'server-g2')).toBe(true);
    expect(store.memberGenerationReady(route, 'server-g1')).toBe(false);
    expect(store.findDirectTaskLocation(route)).toBeNull();
    await store.registerDirectReceiptRoute(renewed);
    await store.commitDirectReceiptRoute(renewed);
    expect(store.findDirectTaskLocation(route)?.memberJoinedAt).toBe('server-g2');
    const [g3] = await store.reconcileMemberGenerations(route.ownerScope, route.ownerDeviceId, snapshot('server-g3'));
    await store.acknowledgeMemberCleanup(pending!);
    expect(store.listPendingMemberCleanup(route.ownerScope, route.ownerDeviceId)).toEqual([g3]);
    expect(createProviderShareUsageStore(file).findDirectTaskLocation(route)).toBeNull();
  });

  it('persists relay-only removal, cleanup scopes and owner isolation with fail-closed atomic writes', async () => {
    const file = path.join(dir, 'relay-membership.json');
    let store = createProviderShareUsageStore(file);
    const snapshot = [{ shareId: 's', members: [{ memberId: 'm', joinedAt: 'g1' }] }];
    const member = { ownerScope: 'a', ownerDeviceId: 'O', shareId: 's', memberId: 'm' };
    await store.reconcileMemberGenerations('a', 'O', snapshot);
    await store.reconcileMemberGenerations('b', 'O', snapshot);
    const rename = vi.spyOn(fsp, 'rename').mockRejectedValueOnce(new Error('disk denied'));
    await expect(store.reconcileMemberGenerations('a', 'O', [])).rejects.toThrow('disk denied');
    expect(store.memberGenerationReady(member, 'g1')).toBe(false);
    await store.reconcileMemberGenerations('a', 'O', []);
    expect(store.memberGenerationReady({ ...member, ownerScope: 'b' }, 'g1')).toBe(true);
    const [removed] = store.listPendingMemberCleanup('a', 'O');
    await store.rememberMemberCleanupScopes(removed!, [{ controller: 'old-peer', relay: 'old-relay' }]);
    store = createProviderShareUsageStore(file);
    expect(store.listPendingMemberCleanup('a', 'O')[0]?.cleanupScopes).toEqual([{ controller: 'old-peer', relay: 'old-relay' }]);
    const [rejoined] = await store.reconcileMemberGenerations('a', 'O', snapshot);
    await store.acknowledgeMemberCleanup(removed!);
    expect(store.memberGenerationReady(member, 'g1')).toBe(false);
    rename.mockRejectedValueOnce(new Error('ack denied'));
    await expect(store.acknowledgeMemberCleanup(rejoined!)).rejects.toThrow('ack denied');
    expect(store.memberGenerationReady(member, 'g1')).toBe(false);
    await store.acknowledgeMemberCleanup(rejoined!);
    expect(createProviderShareUsageStore(file).memberGenerationReady(member, 'g1')).toBe(true);
  });

  it('keeps a committed task location beyond lease/grace expiry and fences stale relay or renewal updates', async () => {
    const file = path.join(dir, 'locations.json');
    let now = new Date(2026, 9, 27, 12).getTime();
    const route = directRoute(now);
    const store = createProviderShareUsageStore(file, { now: () => now });
    await store.registerDirectReceiptRoute(route);
    expect(store.findDirectTaskLocation(route)).toBeNull();
    await store.commitDirectReceiptRoute(route);
    now += 31 * 60_000;
    expect(store.listActiveDirectReceiptRoutes(route.ownerScope)).toEqual([]);
    const restarted = createProviderShareUsageStore(file, { now: () => now });
    expect(restarted.getDirectTaskLocation(route.ownerScope, route.ownerDeviceId, route.shareId,
      route.memberId, route.guestDeviceId, route.sessionId))
      .toMatchObject({ executorDeviceId: 'member-pc-1', executorProviderId: 'local-openai', agentKind: 'codex' });
    const afterGrace = now + 90 * 24 * 60 * 60_000;
    const longAfterExpiry = createProviderShareUsageStore(file, { now: () => afterGrace });
    expect(longAfterExpiry.listActiveDirectReceiptRoutes(route.ownerScope)).toEqual([]);
    expect(longAfterExpiry.findDirectTaskLocation(route)?.executorDeviceId).toBe('member-pc-1');
    const renewed = { ...route, model: 'gpt-new', expiresAt: now + 30 * 60_000,
      generation: '22222222-2222-4222-8222-222222222222' };
    await store.registerDirectReceiptRoute(renewed);
    expect(store.findDirectTaskLocation(route)?.model).toBe('gpt');
    await store.commitDirectReceiptRoute(renewed);
    await store.markDirectReceiptRouteRevoked(route);
    expect(await store.markDirectTaskRelayed(route, route.generation)).toBe(false);
    const location = store.findDirectTaskLocation(route)!;
    expect(location).toMatchObject({ model: 'gpt-new', generation: renewed.generation });
    expect(location).not.toHaveProperty('expiresAt');
    location.executorDeviceId = 'mutated-copy';
    expect(store.findDirectTaskLocation(route)?.executorDeviceId).toBe('member-pc-1');
    expect(await store.markDirectTaskRelayed(renewed, renewed.generation)).toBe(true);
    await store.commitDirectReceiptRoute(renewed);
    expect(createProviderShareUsageStore(file, { now: () => now }).findDirectTaskLocation(route)).toBeNull();
  });

  it('does not publish provisional or failed commits, and atomically restores the previous model location', async () => {
    const file = path.join(dir, 'atomic-location.json');
    const now = new Date(2026, 9, 27, 12).getTime();
    const route = directRoute(now);
    const store = createProviderShareUsageStore(file, { now: () => now });
    await store.registerDirectReceiptRoute({ ...route, committedAt: now });
    expect(store.findDirectTaskLocation(route)).toBeNull();
    expect(createProviderShareUsageStore(file, { now: () => now }).findDirectTaskLocation(route)).toBeNull();
    const rename = vi.spyOn(fsp, 'rename').mockImplementationOnce(async () => {
      expect(store.findDirectTaskLocation(route)).toBeNull();
      expect(store.listActiveDirectReceiptRoutes(route.ownerScope)[0]?.committedAt).toBeUndefined();
      throw new Error('disk denied');
    });
    await expect(store.commitDirectReceiptRoute(route)).rejects.toThrow('disk denied');
    expect(store.findDirectTaskLocation(route)).toBeNull();
    expect(store.listActiveDirectReceiptRoutes(route.ownerScope)[0]?.committedAt).toBeUndefined();
    expect(createProviderShareUsageStore(file, { now: () => now }).findDirectTaskLocation(route)).toBeNull();
    await store.commitDirectReceiptRoute(route);
    const renewed = { ...route, model: 'gpt-new', generation: '22222222-2222-4222-8222-222222222222' };
    await store.registerDirectReceiptRoute(renewed);
    rename.mockRejectedValueOnce(new Error('replacement denied'));
    const failed = expect(store.commitDirectReceiptRoute(renewed)).rejects.toThrow('replacement denied');
    const receipt = store.recordDirectReceipt(route.ownerScope, route.ownerDeviceId, route.executorDeviceId,
      { ...route, usageId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', samples: [sample('gpt', 1, 0)] });
    const revoked = store.markDirectReceiptRouteRevoked(route);
    await Promise.all([failed, receipt, revoked]);
    expect(store.findDirectTaskLocation(route)).toMatchObject({ generation: route.generation, model: 'gpt' });
    expect(createProviderShareUsageStore(file, { now: () => now }).findDirectTaskLocation(route))
      .toMatchObject({ generation: route.generation, model: 'gpt' });
    expect(store.listActiveDirectReceiptRoutes(route.ownerScope)[0]?.committedAt).toBeUndefined();
  });

  it('clears member locations with durable cleanup and cannot recommit a deleted assignment', async () => {
    const file = path.join(dir, 'deleted-location.json');
    const now = new Date(2026, 9, 27, 12).getTime();
    const route = directRoute(now);
    const store = createProviderShareUsageStore(file, { now: () => now });
    const otherTask = { ...route, sessionId: 'task-2', executorDeviceId: 'member-pc-2' };
    const otherMember = { ...route, memberId: 'guest-2' };
    for (const entry of [route, otherTask, otherMember]) {
      await store.registerDirectReceiptRoute(entry);
      await store.commitDirectReceiptRoute(entry);
    }
    vi.spyOn(fsp, 'rename').mockRejectedValueOnce(new Error('cleanup denied'));
    const match = (target: { memberId: string }) => target.memberId === route.memberId;
    await expect(store.enqueueDirectCleanup(route.ownerScope, match)).rejects.toThrow('cleanup denied');
    expect(store.findDirectTaskLocation(route)).toBeNull();
    const pending = store.listPendingDirectCleanup(route.ownerScope);
    expect(pending).toHaveLength(2);
    const oldImage = createProviderShareUsageStore(file, { now: () => now });
    expect(oldImage.findDirectTaskLocation(route)).not.toBeNull();
    expect(oldImage.listPendingDirectCleanup(route.ownerScope)).toEqual([]);
    await expect(store.commitDirectReceiptRoute(route)).rejects.toThrow('cannot be committed');
    await store.enqueueDirectCleanup(route.ownerScope, match);
    expect(store.listPendingDirectCleanup(route.ownerScope)).toEqual(pending);
    const restarted = createProviderShareUsageStore(file, { now: () => now });
    expect(restarted.findDirectTaskLocation(route)).toBeNull();
    expect(restarted.findDirectTaskLocation(otherTask)).toBeNull();
    expect(restarted.findDirectTaskLocation(otherMember)).not.toBeNull();
    await restarted.acknowledgeDirectCleanup(pending[0]!);
    await expect(restarted.commitDirectReceiptRoute(route)).rejects.toThrow('cannot be committed');
    await restarted.enqueueDirectCleanup(route.ownerScope, (target) => target.shareId === route.shareId);
    expect(createProviderShareUsageStore(file, { now: () => now }).findDirectTaskLocation(otherMember)).toBeNull();
  });

  it('migrates the latest committed legacy location even after grace without reviving cleaned or provisional tasks', async () => {
    const file = path.join(dir, 'legacy-location.json');
    let now = new Date(2026, 9, 27, 12).getTime();
    const route = directRoute(now);
    const newer = { ...route, committedAt: now + 1, model: 'gpt-new', executorDeviceId: 'member-pc-2',
      generation: '22222222-2222-4222-8222-222222222222' };
    const deleted = { ...route, sessionId: 'deleted', memberId: 'deleted-member', committedAt: now };
    const cleaned = { ...route, sessionId: 'cleaned', memberId: 'cleaned-member', committedAt: now };
    const revoked = { ...route, sessionId: 'revoked', committedAt: now, revokedAt: now };
    fs.writeFileSync(file, JSON.stringify({ version: 1, rows: [], directReceiptRoutes: [
      newer, { ...route, committedAt: now }, { ...route, sessionId: 'provisional' }, deleted, cleaned, revoked,
    ], directCleanupTargets: [
      { ...deleted, cleanupEpoch: 1, pendingId: route.generation }, { ...cleaned, cleanupEpoch: 1, cleaned: true },
    ] }));
    now += 90 * 24 * 60 * 60_000;
    const store = createProviderShareUsageStore(file, { now: () => now });
    expect(store.findDirectTaskLocation(route)).toMatchObject({ model: 'gpt-new', executorDeviceId: 'member-pc-2' });
    expect(store.findDirectTaskLocation({ ...route, sessionId: 'provisional' })).toBeNull();
    expect(store.findDirectTaskLocation(deleted)).toBeNull();
    expect(store.findDirectTaskLocation(cleaned)).toBeNull();
    expect(store.findDirectTaskLocation(revoked)).toBeNull();
    expect(store.listActiveDirectReceiptRoutes(route.ownerScope)).toEqual([]);
    await store.flush();
    expect(createProviderShareUsageStore(file, { now: () => now }).findDirectTaskLocation(route))
      .toMatchObject({ executorDeviceId: 'member-pc-2' });
    await store.enqueueDirectCleanup(route.ownerScope, (target) => target.memberId === route.memberId);
    expect(store.listPendingDirectCleanup(route.ownerScope).map((target) => target.executorDeviceId))
      .toEqual(expect.arrayContaining(['member-pc-1', 'member-pc-2']));
    expect(createProviderShareUsageStore(file, { now: () => now }).findDirectTaskLocation(route)).toBeNull();
  });

  it('requires all owner/share/member/guest/session identity fields for location lookup and removal', async () => {
    const file = path.join(dir, 'scoped-location.json');
    const now = new Date(2026, 9, 27, 12).getTime();
    const route = directRoute(now);
    const store = createProviderShareUsageStore(file, { now: () => now });
    await store.registerDirectReceiptRoute(route);
    await store.commitDirectReceiptRoute(route);
    for (const field of ['ownerScope', 'ownerDeviceId', 'shareId', 'memberId', 'guestDeviceId', 'sessionId'] as const) {
      const foreign = { ...route, [field]: `other-${route[field]}` };
      expect(store.getDirectTaskLocation(foreign.ownerScope, foreign.ownerDeviceId, foreign.shareId,
        foreign.memberId, foreign.guestDeviceId, foreign.sessionId)).toBeNull();
      expect(await store.clearDirectTaskLocation(foreign, route.generation)).toBe(false);
    }
    expect(store.findDirectTaskLocation(route)).not.toBeNull();
    vi.spyOn(fsp, 'rename').mockRejectedValueOnce(new Error('clear denied'));
    await expect(store.clearDirectTaskLocation(route, route.generation)).rejects.toThrow('clear denied');
    expect(store.findDirectTaskLocation(route)).not.toBeNull();
    expect(createProviderShareUsageStore(file, { now: () => now }).findDirectTaskLocation(route)).not.toBeNull();
    expect(await store.clearDirectTaskLocation(route, route.generation)).toBe(true);
    expect(createProviderShareUsageStore(file, { now: () => now }).findDirectTaskLocation(route)).toBeNull();
  });

  it('expires inactive locations after 120 days, retaining route, membership and cleanup fences across delta retries', async () => {
    const file = path.join(dir, 'location-age.json');
    let now = new Date(2026, 9, 27, 12).getTime();
    const cutoff = now - 120 * 86_400_000;
    const route = directRoute(now);
    const old = { ...route, sessionId: 'old', executorDeviceId: 'old-pc', committedAt: cutoff };
    const recent = { ...old, sessionId: 'recent', committedAt: cutoff + 1 };
    const active = { ...old, sessionId: 'active' };
    const pending = { ...old, memberId: 'pending' };
    const revoked = { ...old, sessionId: 'revoked', revokedAt: now };
    const member = { ...pending, joinedAt: 'g1', pendingCleanup: true, present: true };
    fs.writeFileSync(file, JSON.stringify({ version: 1, snapshotId: route.generation, rows: [],
      directTaskLocations: [old, recent, active, pending, revoked],
      directCleanupTargets: [{ ...old, cleanupEpoch: 7 }],
      memberGenerations: [member], directReceiptRoutes: [revoked],
    }));
    fs.writeFileSync(`${file}.delta.json`, JSON.stringify({ version: 1, baseSnapshotId: route.generation,
      directReceiptRoutes: { set: [{ ...active, generation: '22222222-2222-4222-8222-222222222222' }] },
    }));
    const open = () => createProviderShareUsageStore(file, { now: () => now, deltaMinBaseEntries: 0 });
    const store = open();
    await store.preload();
    expect(store.findDirectTaskLocation(old)).toBeNull();
    expect(store.findDirectTaskLocation(revoked)).toBeNull();
    expect(store.findDirectTaskLocation(active)).not.toBeNull();
    expect(store.findDirectTaskLocation(recent)).not.toBeNull();
    vi.spyOn(fsp, 'rename').mockRejectedValueOnce(new Error('delta denied'));
    await expect(store.registerDirectReceiptRoute(route)).rejects.toThrow('delta denied');
    await store.registerDirectReceiptRoute(route);
    expect(JSON.parse(fs.readFileSync(`${file}.delta.json`, 'utf8')).directTaskLocations.del).toHaveLength(2);
    now -= 1;
    const restarted = open();
    expect(restarted.findDirectTaskLocation(old)).toBeNull();
    expect(restarted.findDirectTaskLocation(revoked)).toBeNull();
    expect(restarted.listPendingMemberCleanup(route.ownerScope, route.ownerDeviceId)).toHaveLength(1);
    await restarted.acknowledgeMemberCleanup(member);
    expect(restarted.findDirectTaskLocation(pending)).not.toBeNull();
    await restarted.enqueueDirectCleanup(route.ownerScope, target => target.memberId === old.memberId);
    expect(open().listPendingDirectCleanup(route.ownerScope)).toEqual(expect.arrayContaining([
      expect.objectContaining({ executorDeviceId: 'old-pc', cleanupEpoch: 7 }),
      expect.objectContaining({ executorDeviceId: route.executorDeviceId, cleanupEpoch: 1 }),
    ]));
  });

  it.each(['register', 'flush'])('prunes aged locations on a later %s while preserving late receipt validation', async (action) => {
    const file = path.join(dir, 'location-daily.json');
    let now = Date.now();
    const store = createProviderShareUsageStore(file, { now: () => now });
    const route = { ...directRoute(now), expiresAt: now + 120 * 86_400_000 };
    await store.registerDirectReceiptRoute(route);
    await store.commitDirectReceiptRoute(route);
    now = route.expiresAt;
    if (action === 'flush') await store.flush();
    else await store.registerDirectReceiptRoute({ ...directRoute(now), sessionId: 'next' });
    expect(store.findDirectTaskLocation(route)).toBeNull();
    const restarted = createProviderShareUsageStore(file, { now: () => now });
    const receipt = { ...route, usageId: route.generation, samples: [sample('gpt', 1, 1)] };
    await expect(restarted.recordDirectReceipt(route.ownerScope, route.ownerDeviceId, 'foreign', receipt)).rejects.toThrow('REMOTE_AGENT_INVALID');
    expect(await restarted.recordDirectReceipt(route.ownerScope, route.ownerDeviceId, route.executorDeviceId, receipt)).toBe(true);
    await restarted.flush();
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).directTaskLocations).toEqual([]);
  });

  it('atomically replaces the oldest inactive location at capacity and keeps renewal and cleanup independent', async () => {
    const file = path.join(dir, 'full-location.json');
    const now = new Date(2026, 9, 27, 12).getTime();
    const route = directRoute(now);
    const overflow = { ...route, sessionId: 'overflow' };
    const active = { ...route, sessionId: 'task-3', committedAt: now - 500 };
    const renewing = { ...route, sessionId: 'task-6', committedAt: now - 600 };
    const provisional = { ...route, sessionId: renewing.sessionId, generation: '33333333-3333-4333-8333-333333333333' };
    const victim = { ...route, sessionId: 'task-9', committedAt: now - 400, executorDeviceId: 'old-pc' };
    const locations = Array.from({ length: 20_000 }, (_, index) => ({ ...route, sessionId: `task-${index}`, committedAt: now }));
    const switching = { ...route, sessionId: 'task-7', committedAt: now - 700 };
    const resuming = { ...route, sessionId: 'task-8', committedAt: now - 800 };
    locations[8] = resuming;
    locations[7] = switching;
    locations[3] = active;
    locations[6] = renewing;
    locations[9] = victim;
    fs.writeFileSync(file, JSON.stringify({ version: 1, rows: [], snapshotId: route.generation,
      directTaskLocations: locations, directReceiptRoutes: [active, provisional], directCleanupTargets: [{ ...victim, cleanupEpoch: 7 }],
    }));
    const store = createProviderShareUsageStore(file, { now: () => now });
    const release = await store.reserveDirectTaskLocation(resuming);
    expect(release).toBeTypeOf('function');
    expect(await store.protectDirectTaskSwitch(switching, 'wrong-generation')).toBe(0);
    expect(await store.protectDirectTaskSwitch(switching, switching.generation)).toBeGreaterThan(now);
    const standby = { ...route, sessionId: 'standby', standbyOnly: true as const, standbyLimit: 1 };
    await store.registerDirectReceiptRoute(standby);
    await store.commitDirectReceiptRoute(standby);
    expect(store.findDirectTaskLocation(standby)).toBeNull();
    await store.registerDirectReceiptRoute(overflow);
    expect(store.findDirectTaskLocation(victim)).not.toBeNull();
    vi.spyOn(fsp, 'rename').mockImplementationOnce(async () => {
      expect(store.findDirectTaskLocation(victim)).not.toBeNull();
      throw new Error('commit denied');
    });
    await expect(store.commitDirectReceiptRoute(overflow)).rejects.toThrow('commit denied');
    expect(store.findDirectTaskLocation(overflow)).toBeNull();
    expect(store.findDirectTaskLocation(victim)).not.toBeNull();
    expect(createProviderShareUsageStore(file, { now: () => now }).findDirectTaskLocation(victim)).not.toBeNull();
    await store.commitDirectReceiptRoute(overflow);
    expect(store.findDirectTaskLocation(victim)).toBeNull();
    expect(store.findDirectTaskLocation(active)).not.toBeNull();
    expect(store.findDirectTaskLocation(renewing)?.generation).toBe(renewing.generation);
    const delta = JSON.parse(fs.readFileSync(`${file}.delta.json`, 'utf8')).directTaskLocations;
    expect(delta.del).toHaveLength(1);
    expect(delta.set).toMatchObject([{ sessionId: switching.sessionId }, { sessionId: overflow.sessionId }]);
    const renewed = { ...route, sessionId: 'task-0', model: 'gpt-new',
      generation: '22222222-2222-4222-8222-222222222222' };
    await store.registerDirectReceiptRoute(renewed);
    await store.commitDirectReceiptRoute(renewed);
    const restarted = createProviderShareUsageStore(file, { now: () => now });
    expect(restarted.findDirectTaskLocation(victim)).toBeNull();
    expect(restarted.findDirectTaskLocation(overflow)).not.toBeNull();
    expect(restarted.findDirectTaskLocation(switching)?.committedAt).toBe(switching.committedAt);
    expect(restarted.findDirectTaskLocation(renewed)).toMatchObject({ model: 'gpt-new' });
    expect(restarted.findDirectTaskLocation({ ...route, sessionId: 'task-19999' })).not.toBeNull();
    await restarted.flush();
    const compacted = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(compacted.directTaskLocations).toHaveLength(20_000);
    const later = createProviderShareUsageStore(file, { now: () => now + 180_000 });
    const another = { ...route, sessionId: 'another' };
    await later.registerDirectReceiptRoute(another);
    await later.commitDirectReceiptRoute(another);
    expect(later.findDirectTaskLocation(switching)).toBeNull();
    expect(later.findDirectTaskLocation(resuming)?.committedAt).toBe(resuming.committedAt);
    release!();
    const afterRelease = { ...route, sessionId: 'after-release' };
    await later.registerDirectReceiptRoute(afterRelease);
    await later.commitDirectReceiptRoute(afterRelease);
    expect(later.findDirectTaskLocation(resuming)).toBeNull();
    expect(compacted.directCleanupTargets).toContainEqual(expect.objectContaining({ executorDeviceId: 'old-pc', cleanupEpoch: 7 }));
    expect(createProviderShareUsageStore(file, { now: () => now }).findDirectTaskLocation(victim)).toBeNull();
  });

  it('fails closed when every location is protected and rechecks provisional routes at commit', async () => {
    const file = path.join(dir, 'active-locations.json');
    const now = Date.now();
    const route = directRoute(now);
    const active = Array.from({ length: 20_000 }, (_, index) => ({ ...route, sessionId: `task-${index}`, committedAt: now }));
    const next = { ...route, sessionId: 'next' };
    fs.writeFileSync(file, JSON.stringify({ version: 1, rows: [], directTaskLocations: active,
      directReceiptRoutes: [...active, next],
    }));
    const store = createProviderShareUsageStore(file, { now: () => now });
    await expect(store.registerDirectReceiptRoute({ ...next, sessionId: 'new' })).rejects.toThrow('Direct task location ledger is full');
    await expect(store.commitDirectReceiptRoute(next)).rejects.toThrow('Direct task location ledger is full');
    expect(store.findDirectTaskLocation(next)).toBeNull();
    expect(store.listActiveDirectReceiptRoutes(route.ownerScope).at(-1)?.committedAt).toBeUndefined();
    await store.markDirectReceiptRouteRevoked(active[4]!);
    await store.commitDirectReceiptRoute(next);
    const restarted = createProviderShareUsageStore(file, { now: () => now });
    expect(restarted.findDirectTaskLocation(active[4]!)).toBeNull();
    expect(restarted.findDirectTaskLocation(next)).not.toBeNull();
    expect(restarted.findDirectTaskLocation(active[5]!)).not.toBeNull();
  });

  it('aggregates per member and model, filters by range and only returns requested shares', async () => {
    let now = new Date(2026, 9, 7, 12).getTime();
    const file = path.join(dir, 'usage.json');
    const store = createProviderShareUsageStore(file, { now: () => now });
    store.record('share-1', 'm1', { kind: 'claude-code', providerId: 'anthropic', memberKey: 'local', samples: [sample('opus', 10, 5)] });
    now = new Date(2026, 8, 20, 12).getTime();
    store.record('share-1', 'm1', { kind: 'claude-code', providerId: 'anthropic', memberKey: 'local', samples: [sample('opus', 100, 50)] });
    store.record('share-2', 'm9', { kind: 'codex', providerId: 'openai', memberKey: 'local', samples: [sample('gpt', 1, 1)] });
    now = new Date(2026, 9, 7, 13).getTime();

    const month = store.query(new Set(['share-1']), 'month');
    expect(month).toHaveLength(1);
    expect(month[0]).toMatchObject({ shareId: 'share-1', memberId: 'm1' });
    expect(month[0].models).toEqual([{ kind: 'claude-code', providerId: 'anthropic', memberKey: 'local', model: 'opus', turns: 1, inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheCreateTokens: 0, sdkCostUsd: 0 }]);
    expect(month[0].lastUsedAt).toBe(new Date(2026, 9, 7, 12).getTime());
    expect(store.query(new Set(['share-1']), 'all')[0].models[0]).toMatchObject({ turns: 2, inputTokens: 110, outputTokens: 55 });

    await store.flush();
    const reloaded = createProviderShareUsageStore(file, { now: () => now });
    expect(reloaded.query(new Set(['share-1', 'share-2']), 'all')).toHaveLength(2);
  });

  it('records a retried executor usage receipt only once, including after a host restart', async () => {
    const file = path.join(dir, 'usage.json');
    const now = new Date(2026, 9, 27, 12).getTime();
    const input = { kind: 'codex', providerId: 'openai', memberKey: 'device:member-1', samples: [sample('gpt', 7, 3)] };
    const id = '12345678-1234-1234-1234-123456789abc';
    const store = createProviderShareUsageStore(file, { now: () => now });
    expect(store.recordOnce(id, 'share', 'guest', input)).toBe(true);
    expect(store.recordOnce(id, 'share', 'guest', input)).toBe(false);
    await store.flush();
    const reloaded = createProviderShareUsageStore(file, { now: () => now });
    expect(reloaded.recordOnce(id, 'share', 'guest', input)).toBe(false);
    expect(reloaded.query(new Set(['share']), 'all')[0]?.models[0]).toMatchObject({ turns: 1, inputTokens: 7 });
  });

  it('keeps every retry ID for the executor retry window even when the ledger reaches capacity', () => {
    const file = path.join(dir, 'usage.json');
    let now = new Date(2026, 9, 27, 12).getTime();
    const store = createProviderShareUsageStore(file, { now: () => now });
    const input = { kind: 'codex', providerId: 'openai', memberKey: 'device:member-1',
      samples: [sample('gpt', 1, 0)] };
    const id = (index: number) => `12345678-1234-4234-8234-${index.toString(16).padStart(12, '0')}`;
    for (let index = 0; index < 20_000; index++) expect(store.recordOnce(id(index), 'share', 'guest', input)).toBe(true);
    expect(store.recordOnce(id(0), 'share', 'guest', input)).toBe(false);
    expect(() => store.recordOnce(id(20_000), 'share', 'guest', input)).toThrow('REMOTE_AGENT_BUSY');
    expect(store.query(new Set(['share']), 'all')[0]?.models[0]?.turns).toBe(20_000);
    now += 33 * 60_000;
    expect(store.recordOnce(id(20_000), 'share', 'guest', input)).toBe(true);
  });

  it('keeps a concurrent receipt when a standby usage transaction rolls back', async () => {
    const file = path.join(dir, 'rollback-usage.json');
    const now = new Date(2026, 9, 27, 12).getTime();
    const route = directRoute(now);
    const store = createProviderShareUsageStore(file, { now: () => now });
    await store.registerDirectReceiptRoute(route); await store.commitDirectReceiptRoute(route);
    let entered!: () => void; let release!: () => void;
    const ready = new Promise<void>(resolve => { entered = resolve; });
    const hold = new Promise<void>(resolve => { release = resolve; });
    vi.spyOn(fsp, 'rename').mockImplementationOnce(async () => { entered(); await hold; throw new Error('standby denied'); });
    const imported = expect(store.importStandbyTotal(route.shareId, { ...route, id: '1'.repeat(64), sequence: 1,
      day: '2026-10-27', memberId: route.memberId, kind: route.agentKind, providerId: route.providerId,
      model: 'gpt', totals: sample('gpt', 100, 0), memberKey: 'local' })).rejects.toThrow('standby denied');
    await ready;
    const received = store.recordDirectReceipt(route.ownerScope, route.ownerDeviceId, route.executorDeviceId,
      { ...route, usageId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', samples: [sample('gpt', 7, 3)] });
    release();
    await imported; expect(await received).toBe(true);
    await store.flush();
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(saved.rows[0]?.inputTokens).toBe(7);
    expect(saved.standbyTotals).toEqual([]);
  });

  it('accepts receipts in memory and checkpoints once per minute without extending the deadline', async () => {
    vi.useFakeTimers();
    const file = path.join(dir, 'usage.json');
    const now = Date.now();
    const route = directRoute(now);
    const store = createProviderShareUsageStore(file, { now: () => now });
    await store.registerDirectReceiptRoute(route);
    await store.commitDirectReceiptRoute(route);
    const receipt = { ...route, usageId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', samples: [sample('gpt', 7, 3)] };
    const record = (value = receipt) => store.recordDirectReceipt(route.ownerScope, route.ownerDeviceId, route.executorDeviceId, value);
    const rename = vi.spyOn(fsp, 'rename');
    try {
      expect(await Promise.all([record(), record({ ...receipt, usageId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' }), record()]))
        .toEqual([true, true, false]);
      expect(rename).not.toHaveBeenCalled();
      expect(store.query(new Set([route.shareId]), 'all')[0]?.models[0]?.inputTokens).toBe(14);
      expect(JSON.parse(fs.readFileSync(file, 'utf8')).rows).toEqual([]);
      await vi.advanceTimersByTimeAsync(59_999);
      expect(await record({ ...receipt, usageId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd' })).toBe(true);
      expect(rename).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await store.flush();
      expect(rename).toHaveBeenCalledTimes(1);
      const restarted = createProviderShareUsageStore(file, { now: () => now });
      expect(await restarted.recordDirectReceipt(route.ownerScope, route.ownerDeviceId, route.executorDeviceId, receipt)).toBe(false);
      expect(restarted.query(new Set([route.shareId]), 'all')[0]?.models[0]?.inputTokens).toBe(21);
      await vi.advanceTimersByTimeAsync(120_000);
      await store.flush();
      expect(rename).toHaveBeenCalledTimes(1);
    } finally { vi.clearAllTimers(); vi.useRealTimers(); }
  });

  it('awaits the shared shutdown checkpoint and propagates failure without losing accepted usage', async () => {
    await flushProviderShareUsageStore();
    const store = installProviderShareUsageStore(dir);
    const file = path.join(dir, 'remote-agent', 'provider-share-usage.json');
    const route = directRoute(Date.now());
    await store.registerDirectReceiptRoute(route); await store.commitDirectReceiptRoute(route);
    const receipt = { ...route, usageId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', samples: [sample('gpt', 7, 3)] };
    const record = (value = receipt) => store.recordDirectReceipt(route.ownerScope, route.ownerDeviceId, route.executorDeviceId, value);
    expect(await record()).toBe(true);
    let entered!: () => void; let release!: () => void;
    const ready = new Promise<void>(resolve => { entered = resolve; });
    const hold = new Promise<void>(resolve => { release = resolve; });
    const realRename = fsp.rename.bind(fsp);
    vi.spyOn(fsp, 'rename').mockImplementationOnce(async (...args) => { entered(); await hold; return realRename(...args); });
    let finished = false;
    const pending = flushProviderShareUsageStore().then(() => { finished = true; });
    try { await ready; expect(finished).toBe(false); }
    finally { release(); await pending; }
    expect(createProviderShareUsageStore(file).query(new Set([route.shareId]), 'all')[0]?.models[0]?.inputTokens).toBe(7);
    await record({ ...receipt, usageId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' });
    vi.mocked(fsp.rename).mockRejectedValueOnce(new Error('quit checkpoint denied'));
    await expect(flushProviderShareUsageStore()).rejects.toThrow('quit checkpoint denied');
    expect(store.query(new Set([route.shareId]), 'all')[0]?.models[0]?.inputTokens).toBe(14);
    await flushProviderShareUsageStore();
  });

  it('retains acknowledged counters after checkpoint failure and retries without recounting', async () => {
    const file = path.join(dir, 'usage.json');
    const route = directRoute(Date.now());
    const store = createProviderShareUsageStore(file);
    await store.registerDirectReceiptRoute(route); await store.commitDirectReceiptRoute(route);
    const receipt = { ...route, usageId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', samples: [sample('gpt', 7, 3)] };
    const record = () => store.recordDirectReceipt(route.ownerScope, route.ownerDeviceId, route.executorDeviceId, receipt);
    const rename = vi.spyOn(fsp, 'rename').mockRejectedValueOnce(new Error('checkpoint denied'));
    expect(await record()).toBe(true);
    await expect(store.flush()).rejects.toThrow('checkpoint denied');
    expect(await record()).toBe(false);
    expect(store.query(new Set([route.shareId]), 'all')[0]?.models[0]?.inputTokens).toBe(7);
    await store.flush();
    expect(rename).toHaveBeenCalledTimes(2);
    expect(createProviderShareUsageStore(file).query(new Set([route.shareId]), 'all')[0]?.models[0]?.inputTokens).toBe(7);
  });

  it('accepts historical direct receipts after restart or route switch, but only from their assigned executor', async () => {
    const file = path.join(dir, 'usage.json');
    let now = new Date(2026, 9, 27, 12).getTime();
    const route = {
      ownerScope: 'global:owner-1', ownerDeviceId: 'owner-pc', shareId: 'share-1', memberId: 'guest-1',
      guestDeviceId: 'guest-pc', sessionId: 'task-1', executorDeviceId: 'member-pc-1',
      executorProviderId: 'local-openai', agentKind: 'codex', providerId: 'openai',
      memberKey: 'device:member-1', model: 'gpt',
      generation: '11111111-1111-4111-8111-111111111111', expiresAt: now + 30 * 60_000,
    };
    const first = createProviderShareUsageStore(file, { now: () => now });
    await first.registerDirectReceiptRoute(route);
    const receipt = { shareId: route.shareId, memberId: route.memberId, guestDeviceId: route.guestDeviceId,
      sessionId: route.sessionId, generation: route.generation, agentKind: 'codex',
      usageId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      samples: [sample('gpt', 7, 3)] };
    await expect(first.recordDirectReceipt('global:owner-1', 'owner-pc', 'member-pc-1', receipt)).rejects.toThrow();
    await first.commitDirectReceiptRoute(route);
    const restarted = createProviderShareUsageStore(file, { now: () => now });
    expect(restarted.listActiveDirectReceiptRoutes('global:owner-2')).toEqual([]);
    expect(restarted.listActiveDirectReceiptRoutes('global:owner-1')).toMatchObject([
      { executorDeviceId: 'member-pc-1', executorProviderId: 'local-openai', generation: route.generation },
    ]);
    await expect(restarted.recordDirectReceipt('global:owner-1', 'owner-pc', 'other-pc', receipt)).rejects.toThrow();
    await expect(restarted.recordDirectReceipt('global:owner-2', 'owner-pc', 'member-pc-1', receipt)).rejects.toThrow();
    await expect(restarted.recordDirectReceipt('global:owner-1', 'other-owner', 'member-pc-1', receipt)).rejects.toThrow();
    const secondRoute = { ...route, executorDeviceId: 'member-pc-2', memberKey: 'device:member-2',
      generation: '22222222-2222-4222-8222-222222222222' };
    const renewedRoute = { ...route, memberKey: 'device:member-renewed',
      generation: '33333333-3333-4333-8333-333333333333' };
    await restarted.registerDirectReceiptRoute(secondRoute);
    await restarted.commitDirectReceiptRoute(secondRoute);
    await restarted.registerDirectReceiptRoute(renewedRoute);
    await restarted.commitDirectReceiptRoute(renewedRoute);
    await restarted.markDirectReceiptRouteRevoked(route);
    expect(restarted.listActiveDirectReceiptRoutes('global:owner-1').map((entry) => entry.generation))
      .toEqual(['22222222-2222-4222-8222-222222222222', '33333333-3333-4333-8333-333333333333']);
    expect(createProviderShareUsageStore(file, { now: () => now })
      .listActiveDirectReceiptRoutes('global:owner-1').map((entry) => entry.generation))
      .toEqual(['22222222-2222-4222-8222-222222222222', '33333333-3333-4333-8333-333333333333']);
    await expect(restarted.registerDirectReceiptRoute(route)).rejects.toThrow('revoked');
    now = route.expiresAt + 60_000;
    expect(restarted.listActiveDirectReceiptRoutes('global:owner-1')).toEqual([]);
    expect(await restarted.recordDirectReceipt('global:owner-1', 'owner-pc', 'member-pc-1', receipt)).toBe(true);
    const latest = { ...receipt, generation: '22222222-2222-4222-8222-222222222222',
      usageId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', samples: [sample('gpt', 5, 2)] };
    expect(await restarted.recordDirectReceipt('global:owner-1', 'owner-pc', 'member-pc-2', latest)).toBe(true);
    await expect(restarted.recordDirectReceipt('global:owner-1', 'owner-pc', 'member-pc-2',
      { ...latest, generation: route.generation })).rejects.toThrow();
    const renewed = { ...receipt, generation: '33333333-3333-4333-8333-333333333333',
      usageId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', samples: [sample('gpt', 2, 1)] };
    expect(await restarted.recordDirectReceipt('global:owner-1', 'owner-pc', 'member-pc-1', renewed)).toBe(true);
    await restarted.flush();
    const afterAck = createProviderShareUsageStore(file, { now: () => now });
    expect(await afterAck.recordDirectReceipt('global:owner-1', 'owner-pc', 'member-pc-1', receipt)).toBe(false);
    expect(afterAck.query(new Set(['share-1']), 'all')[0]?.models.map((row) => [row.memberKey, row.inputTokens]))
      .toEqual(expect.arrayContaining([['device:member-1', 7], ['device:member-2', 5], ['device:member-renewed', 2]]));
    now = route.expiresAt + 31 * 60_000;
    await expect(afterAck.recordDirectReceipt('global:owner-1', 'owner-pc', 'member-pc-1',
      { ...receipt, usageId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc' })).rejects.toThrow();
  });

  it('retains direct cleanup destinations until M acknowledges deletion, scoped to the owner', async () => {
    const file = path.join(dir, 'cleanup.json');
    let now = new Date(2026, 9, 27, 12).getTime();
    const route = {
      ownerScope: 'global:owner-a', ownerDeviceId: 'owner-pc', shareId: 'share-a', memberId: 'member-a',
      guestDeviceId: 'guest-pc', sessionId: 'task-1', executorDeviceId: 'executor-a',
      executorProviderId: 'openai', agentKind: 'codex', providerId: 'openai', memberKey: 'member-key',
      model: 'gpt', generation: '11111111-1111-4111-8111-111111111111', expiresAt: now + 30 * 60_000,
    };
    const store = createProviderShareUsageStore(file, { now: () => now });
    expect(await store.registerDirectReceiptRoute(route)).toBe(1);
    expect(await store.registerDirectReceiptRoute({ ...route, sessionId: 'task-2', executorDeviceId: 'executor-b' })).toBe(1);
    await store.registerDirectReceiptRoute({ ...route, memberId: 'member-b', guestDeviceId: 'other-guest', sessionId: 'task-3' });
    now += 3 * 24 * 60 * 60_000;
    await store.flush();
    const restarted = createProviderShareUsageStore(file, { now: () => now });
    await restarted.enqueueDirectCleanup('global:owner-a', (target) => target.memberId === 'member-a');
    expect(restarted.listPendingDirectCleanup('global:owner-b')).toEqual([]);
    const pending = restarted.listPendingDirectCleanup('global:owner-a');
    expect(pending.map((target) => target.executorDeviceId)).toEqual(['executor-a', 'executor-b']);
    expect(restarted.pendingDirectCleanupFor('global:owner-a', {
      shareId: 'share-a', memberId: 'member-a', guestDeviceId: 'guest-pc', executorDeviceId: 'executor-b',
    })).toEqual(pending[1]);
    await restarted.acknowledgeDirectCleanup(pending[0]!);
    const afterAck = createProviderShareUsageStore(file, { now: () => now });
    expect(afterAck.listPendingDirectCleanup('global:owner-a').map((target) => target.executorDeviceId))
      .toEqual(['executor-b']);
    const renewed = { ...route, sessionId: 'task-4', executorDeviceId: 'executor-b',
      generation: '22222222-2222-4222-8222-222222222222', expiresAt: now + 30 * 60_000 };
    await expect(afterAck.registerDirectReceiptRoute(renewed)).rejects.toThrow('cleanup is still pending');
    await afterAck.acknowledgeDirectCleanup(pending[1]!);
    expect(await afterAck.registerDirectReceiptRoute(renewed)).toBe(2);
    await afterAck.acknowledgeDirectCleanup(pending[1]!);
    expect(afterAck.listPendingDirectCleanup('global:owner-a')).toEqual([]);
    await afterAck.enqueueDirectCleanup('global:owner-a', (target) => target.memberId === 'member-a');
    expect(afterAck.listPendingDirectCleanup('global:owner-a')).toMatchObject([{
      executorDeviceId: 'executor-b', cleanupEpoch: 2,
    }]);
    expect(afterAck.listPendingDirectCleanup('global:owner-a')[0]?.pendingId).not.toBe(pending[1]?.pendingId);
  });

  it('splits each row by computer in the group without changing the row key, so older versions keep the totals', async () => {
    const now = new Date(2026, 9, 11, 12).getTime();
    const file = path.join(dir, 'usage.json');
    fs.writeFileSync(file, JSON.stringify({
      version: 1,
      rows: [{
        day: '2026-10-11', shareId: 's', memberId: 'm', kind: 'claude-code', providerId: 'anthropic', model: 'opus',
        turns: 3, inputTokens: 30, outputTokens: 3, cacheReadTokens: 0, cacheCreateTokens: 0, sdkCostUsd: 0.3, lastAt: 1,
      }],
    }));
    const store = createProviderShareUsageStore(file, { now: () => now });
    store.record('s', 'm', { kind: 'claude-code', providerId: 'anthropic', memberKey: 'local', samples: [sample('opus', 10, 1)] });
    store.record('s', 'm', { kind: 'claude-code', providerId: 'anthropic', memberKey: 'device:studio:a2', samples: [sample('opus', 20, 2)] });
    const models = store.query(new Set(['s']), 'all')[0]!.models;
    expect(models.map((model) => [model.memberKey, model.turns, model.inputTokens])).toEqual(
      expect.arrayContaining([['local', 1, 10], ['device:studio:a2', 1, 20], [null, 3, 30]]),
    );
    expect(models).toHaveLength(3);

    await store.flush();
    const saved = JSON.parse(fs.readFileSync(file, 'utf8')) as { rows: Array<Record<string, unknown>> };
    expect(saved.rows).toHaveLength(1);
    expect(saved.rows[0]).toMatchObject({ turns: 5, inputTokens: 60, byMember: { local: { turns: 1 }, 'device:studio:a2': { turns: 1 } } });

    saved.rows[0]!.turns = 7;
    saved.rows[0]!.inputTokens = 80;
    fs.writeFileSync(file, JSON.stringify(saved));
    const after = createProviderShareUsageStore(file, { now: () => now }).query(new Set(['s']), 'all')[0]!.models;
    expect(after.find((model) => model.memberKey === null)).toMatchObject({ turns: 5, inputTokens: 50 });
  });

  it('lists daily usage per member split by computer, newest day first and only for requested shares', () => {
    let now = new Date(2026, 9, 10, 12).getTime();
    const file = path.join(dir, 'usage.json');
    fs.writeFileSync(file, JSON.stringify({
      version: 1,
      rows: [{
        day: '2026-10-09', shareId: 's', memberId: 'm', kind: 'claude-code', providerId: 'anthropic', model: 'opus',
        turns: 3, inputTokens: 30, outputTokens: 3, cacheReadTokens: 0, cacheCreateTokens: 0, sdkCostUsd: 0, lastAt: 1,
      }],
    }));
    const store = createProviderShareUsageStore(file, { now: () => now });
    store.record('s', 'm', { kind: 'claude-code', providerId: 'anthropic', memberKey: 'local', samples: [sample('opus', 10, 1)] });
    store.record('s', 'm', { kind: 'claude-code', providerId: 'anthropic', memberKey: 'device:studio:a2', samples: [sample('opus', 20, 2)] });
    now = new Date(2026, 9, 11, 12).getTime();
    store.record('s', 'm', { kind: 'claude-code', providerId: 'anthropic', memberKey: 'local', samples: [sample('opus', 5, 5)] });
    store.record('other', 'x', { kind: 'codex', providerId: 'openai', memberKey: 'local', samples: [sample('gpt', 1, 1)] });

    const history = store.history(new Set(['s']));
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({ shareId: 's', memberId: 'm', lastUsedAt: now });
    expect(history[0]!.days.map((row) => [row.day, row.memberKey, row.inputTokens])).toEqual([
      ['2026-10-11', 'local', 5],
      ['2026-10-10', 'local', 10],
      ['2026-10-10', 'device:studio:a2', 20],
      ['2026-10-09', null, 30],
    ]);
  });

  it('bounds daily expansion before splitting every stored computer distribution', () => {
    let now = new Date(2026, 9, 12, 12).getTime();
    const file = path.join(dir, 'bounded-history.json');
    const store = createProviderShareUsageStore(file, { now: () => now });
    store.record('s', 'm', { kind: 'claude-code', providerId: 'anthropic', memberKey: 'device:new', samples: [sample('new', 1, 1)] });
    now = new Date(2026, 9, 11, 12).getTime();
    store.record('s', 'm', { kind: 'claude-code', providerId: 'anthropic', memberKey: 'device:old', samples: [sample('old', 1, 1)] });
    const history = store.history(new Set(['s']), { maxRows: 1 });
    expect(history[0]).toMatchObject({ shareId: 's', memberId: 'm', lastUsedAt: new Date(2026, 9, 12, 12).getTime() });
    expect(history[0]?.days).toHaveLength(1);
    expect(history[0]?.days[0]).toMatchObject({ day: '2026-10-12', model: 'new', memberKey: 'device:new' });
  });

  it('applies the split-row budget across members after excluding removed members', () => {
    let now = new Date(2026, 9, 10, 12).getTime();
    const store = createProviderShareUsageStore(path.join(dir, 'split-history.json'), { now: () => now });
    const record = (memberId: string, memberKey: string) => store.record('s', memberId, {
      kind: 'claude-code', providerId: 'anthropic', memberKey, samples: [sample('opus', 1, 1)],
    });
    record('m', 'device:old');
    now = new Date(2026, 9, 11, 12).getTime();
    for (let index = 0; index < 512; index++) record('m', `device:d${index}`);
    now = new Date(2026, 9, 12, 12).getTime();
    record('removed', 'local');
    const history = store.history(new Set(['s']), {
      maxRows: 3, memberKeys: new Set([JSON.stringify(['s', 'm'])]),
    });
    expect(history).toHaveLength(1);
    expect(history[0]?.days).toHaveLength(3);
    expect(history[0]?.days.every((row) => row.day === '2026-10-11')).toBe(true);
    expect(history[0]?.days.map((row) => row.memberKey)).toEqual(['device:d0', 'device:d1', 'device:d2']);
    expect(history[0]?.lastUsedAt).toBe(new Date(2026, 9, 11, 12).getTime());
  });

  it('keeps existing computer distributions and all counters after exceeding the per-row capacity and restarting', async () => {
    const now = new Date(2026, 9, 11, 12).getTime();
    const file = path.join(dir, 'usage.json');
    const store = createProviderShareUsageStore(file, { now: () => now });
    const usage = (memberKey: string, turns = 1) => ({
      kind: 'claude-code', providerId: 'anthropic', memberKey, samples: [{
        ...sample('opus', turns * 10, turns * 5, turns),
        cacheReadTokens: turns * 2, cacheCreateTokens: turns * 3, sdkCostUsd: turns * 0.01,
      }],
    });
    for (let i = 0; i < 512; i++) store.record('s', 'm', usage(`device:d${i}:anthropic`));
    store.record('s', 'm', usage('device:overflow:anthropic', 2));
    store.record('s', 'm', usage('device:d0:anthropic', 3));
    const before = store.query(new Set(['s']), 'all');
    expect(before[0]!.models).toHaveLength(513);
    expect(before[0]!.models.find((model) => model.memberKey === 'device:d0:anthropic')).toMatchObject({ turns: 4 });
    expect(before[0]!.models.find((model) => model.memberKey === null)).toMatchObject({ turns: 2, inputTokens: 20 });
    await store.flush();
    const saved = JSON.parse(fs.readFileSync(file, 'utf8')) as { rows: Array<{ byMember: Record<string, unknown>; turns: number }> };
    expect(Object.keys(saved.rows[0]!.byMember)).toHaveLength(512);
    expect(saved.rows[0]!.byMember).not.toHaveProperty('device:overflow:anthropic');
    expect(saved.rows[0]!.turns).toBe(517);
    const reloaded = createProviderShareUsageStore(file, { now: () => now });
    expect(reloaded.query(new Set(['s']), 'all')).toEqual(before);
    const models = before[0]!.models;
    for (const [field, total] of [
      ['turns', 517], ['inputTokens', 5170], ['outputTokens', 2585],
      ['cacheReadTokens', 1034], ['cacheCreateTokens', 1551], ['sdkCostUsd', 5.17],
    ] as const) {
      expect(models.reduce((sum, model) => sum + model[field], 0)).toBeCloseTo(total);
    }
    reloaded.record('s', 'm', usage('device:overflow:anthropic'));
    reloaded.record('s', 'm', usage('device:d511:anthropic'));
    const after = reloaded.query(new Set(['s']), 'all');
    expect(after[0]!.models.find((model) => model.memberKey === null)).toMatchObject({ turns: 3 });
    expect(after[0]!.models.find((model) => model.memberKey === 'device:d511:anthropic')).toMatchObject({ turns: 2 });
    await reloaded.flush();
    expect(createProviderShareUsageStore(file, { now: () => now }).query(new Set(['s']), 'all')).toEqual(after);
  });

  it('recovers the stored distributions from an older oversized byMember row without losing its total', async () => {
    const now = new Date(2026, 9, 11, 12).getTime();
    const file = path.join(dir, 'usage.json');
    const counters = { turns: 1, inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheCreateTokens: 0, sdkCostUsd: 0 };
    fs.writeFileSync(file, JSON.stringify({ version: 1, rows: [{
      day: '2026-10-11', shareId: 's', memberId: 'm', kind: 'claude-code', providerId: 'anthropic', model: 'opus',
      ...counters, turns: 513, inputTokens: 5130, outputTokens: 2565, lastAt: now,
      byMember: Object.fromEntries(Array.from({ length: 513 }, (_, i) => [`device:d${i}:anthropic`, counters])),
    }] }));
    const store = createProviderShareUsageStore(file, { now: () => now });
    const models = store.query(new Set(['s']), 'all')[0]!.models;
    expect(models.filter((model) => model.memberKey !== null)).toHaveLength(512);
    expect(models.find((model) => model.memberKey === null)).toMatchObject({ turns: 1, inputTokens: 10, outputTokens: 5 });
    store.record('s', 'm', { kind: 'claude-code', providerId: 'anthropic', memberKey: 'device:d0:anthropic', samples: [sample('opus', 20, 10, 2)] });
    const after = store.query(new Set(['s']), 'all');
    expect(after[0]!.models.find((model) => model.memberKey === 'device:d0:anthropic')).toMatchObject({ turns: 3 });
    await store.flush();
    expect(createProviderShareUsageStore(file, { now: () => now }).query(new Set(['s']), 'all')).toEqual(after);
    const saved = JSON.parse(fs.readFileSync(file, 'utf8')) as { rows: Array<{ byMember: Record<string, unknown>; turns: number }> };
    expect(Object.keys(saved.rows[0]!.byMember)).toHaveLength(512);
    expect(saved.rows[0]!.turns).toBe(515);
  });

  it('rejects corrupt files, retries the same store, and still drops malformed accounting rows', async () => {
    const file = path.join(dir, 'usage.json');
    const store = createProviderShareUsageStore(file);
    for (const invalid of ['{not json', 'null', '{"version":2,"rows":[]}', '{"version":1,"rows":null}']) {
      fs.writeFileSync(file, invalid);
      expect(() => store.query(new Set(['s']), 'all')).toThrow('ledger');
      await expect(store.flush()).rejects.toThrow('ledger');
      expect(fs.readFileSync(file, 'utf8')).toBe(invalid);
    }
    fs.writeFileSync(file, JSON.stringify({ version: 1, rows: [{ day: '2026-10-01', shareId: 's', memberId: 'm', kind: 'pi', providerId: null, model: 'x', turns: -1 }] }));
    expect(store.query(new Set(['s']), 'all')).toEqual([]);
    await store.flush();
  });

  it('computes range starts in local days', () => {
    const now = new Date(2026, 9, 7, 9).getTime();
    expect(providerShareUsageRangeStart('all', now)).toBeNull();
    expect(providerShareUsageRangeStart('month', now)).toBe('2026-10-01');
    expect(providerShareUsageRangeStart('7d', now)).toBe('2026-10-01');
  });

  it('persists large-ledger hot mutations via atomic delta overlay and compacts on threshold and flush', async () => {
    const now = new Date(2026, 9, 27, 12).getTime();
    const file = path.join(dir, 'large-ledger.json');
    const deltaFile = `${file}.delta.json`;
    const baseRoute = directRoute(now);
    const seedLocations = Array.from({ length: 120 }, (_, i) => ({
      ...baseRoute,
      sessionId: `seed-task-${i}`,
      committedAt: now - 60_000,
    }));
    const seedRows = Array.from({ length: 40 }, (_, i) => ({
      day: '2026-10-27',
      shareId: 'share-1',
      memberId: `seed-member-${i}`,
      kind: 'codex',
      providerId: 'openai',
      model: 'gpt',
      turns: 2,
      inputTokens: 20,
      outputTokens: 10,
      cacheReadTokens: 0,
      cacheCreateTokens: 0,
      sdkCostUsd: 0.01,
      lastAt: now - 60_000,
    }));
    fs.writeFileSync(file, JSON.stringify({
      version: 1,
      rows: seedRows,
      directTaskLocations: seedLocations,
      directCleanupTargets: [{ ...baseRoute, cleanupEpoch: 1 }],
    }));
    const baseBytes = fs.statSync(file).size;
    expect(baseBytes).toBeGreaterThan(20_000);

    const store = createProviderShareUsageStore(file, { now: () => now, maxDeltaEntries: 6 });
    const writeFileSpy = vi.spyOn(fsp, 'writeFile');

    const route1 = { ...baseRoute, sessionId: 'hot-1', generation: '11111111-1111-4111-8111-111111111112' };
    await store.registerDirectReceiptRoute(route1);
    const firstWriteBytes = Buffer.byteLength(String(writeFileSpy.mock.calls[0]?.[1] ?? ''), 'utf8');
    expect(firstWriteBytes).toBeGreaterThan(Math.floor(baseBytes * 0.8));
    writeFileSpy.mockClear();

    await store.commitDirectReceiptRoute(route1);
    expect(fs.existsSync(deltaFile)).toBe(true);
    expect(writeFileSpy).toHaveBeenCalledTimes(1);
    const deltaWritePath = String(writeFileSpy.mock.calls[0]?.[0] ?? '');
    const deltaWriteBytes = Buffer.byteLength(String(writeFileSpy.mock.calls[0]?.[1] ?? ''), 'utf8');
    expect(deltaWritePath).toContain(`${path.basename(deltaFile)}.`);
    expect(deltaWriteBytes).toBeLessThan(Math.floor(firstWriteBytes / 8));

    expect(await store.recordDirectReceipt(route1.ownerScope, route1.ownerDeviceId, route1.executorDeviceId, {
      ...route1,
      usageId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      samples: [sample('gpt', 17, 9)],
    })).toBe(true);
    await store.markDirectReceiptRouteRevoked(route1);

    const restarted = createProviderShareUsageStore(file, { now: () => now, maxDeltaEntries: 6 });
    expect(restarted.findDirectTaskLocation(route1)).toMatchObject({ sessionId: 'hot-1', executorDeviceId: 'member-pc-1' });
    expect(restarted.findDirectTaskLocation({ ...baseRoute, sessionId: 'seed-task-119' })).not.toBeNull();
    expect(restarted.listActiveDirectReceiptRoutes(route1.ownerScope)).toEqual([]);
    expect(restarted.query(new Set(['share-1']), 'all').find((m) => m.memberId === route1.memberId)?.models[0])
      .toMatchObject({ inputTokens: 17, outputTokens: 9 });
    expect(await restarted.recordDirectReceipt(route1.ownerScope, route1.ownerDeviceId, route1.executorDeviceId, {
      ...route1,
      usageId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      samples: [sample('gpt', 17, 9)],
    })).toBe(false);

    const baseSnapshotBefore = JSON.parse(fs.readFileSync(file, 'utf8')).snapshotId;
    for (let i = 2; i <= 5; i++) {
      const next = {
        ...baseRoute,
        sessionId: `hot-${i}`,
        generation: `11111111-1111-4111-8111-11111111111${i}`,
      };
      await restarted.registerDirectReceiptRoute(next);
      await restarted.commitDirectReceiptRoute(next);
    }
    const baseSnapshotAfter = JSON.parse(fs.readFileSync(file, 'utf8')).snapshotId;
    expect(baseSnapshotAfter).not.toBe(baseSnapshotBefore);

    await restarted.flush();
    expect(fs.existsSync(deltaFile)).toBe(false);
    const finalDisk = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(finalDisk.version).toBe(1);
    expect(finalDisk.directTaskLocations).toHaveLength(125);
  });

  it('preserves rollback, fail-closed safety, and crash/downgrade compatibility in delta mode', async () => {
    const now = new Date(2026, 9, 27, 12).getTime();
    const file = path.join(dir, 'delta-safety.json');
    const deltaFile = `${file}.delta.json`;
    const baseRoute = directRoute(now);
    const seedLocations = Array.from({ length: 80 }, (_, i) => ({
      ...baseRoute,
      sessionId: `seed-${i}`,
      committedAt: now - 60_000,
    }));
    fs.writeFileSync(file, JSON.stringify({
      version: 1,
      rows: [],
      directTaskLocations: seedLocations,
      directCleanupTargets: [{ ...baseRoute, cleanupEpoch: 1 }],
    }));

    const store = createProviderShareUsageStore(file, { now: () => now });
    const route = { ...baseRoute, sessionId: 'delta-tx', generation: '22222222-2222-4222-8222-222222222221' };
    await store.registerDirectReceiptRoute(route);

    store.record('share-1', 'guest-1', { kind: 'codex', providerId: 'openai', memberKey: 'local', samples: [sample('gpt', 5, 2)] });
    const renameSpy = vi.spyOn(fsp, 'rename').mockRejectedValueOnce(new Error('delta rename denied'));
    await expect(store.commitDirectReceiptRoute(route)).rejects.toThrow('delta rename denied');
    expect(store.findDirectTaskLocation(route)).toBeNull();
    expect(fs.existsSync(deltaFile)).toBe(false);
    await store.commitDirectReceiptRoute(route);
    expect(fs.existsSync(deltaFile)).toBe(true);
    expect(createProviderShareUsageStore(file, { now: () => now }).query(new Set(['share-1']), 'all')[0]?.models[0])
      .toMatchObject({ inputTokens: 5, outputTokens: 2 });

    renameSpy.mockRejectedValueOnce(new Error('delta cleanup denied'));
    await expect(store.enqueueDirectCleanup(route.ownerScope, (t) => t.memberId === route.memberId)).rejects.toThrow('delta cleanup denied');
    expect(store.findDirectTaskLocation(route)).toBeNull();
    await store.enqueueDirectCleanup(route.ownerScope, (t) => t.memberId === route.memberId);
    expect(fs.existsSync(deltaFile)).toBe(false);
    const afterCleanup = createProviderShareUsageStore(file, { now: () => now });
    expect(afterCleanup.findDirectTaskLocation(route)).toBeNull();
    expect(afterCleanup.listPendingDirectCleanup(route.ownerScope)).toHaveLength(1);

    fs.writeFileSync(deltaFile, '{corrupt-delta');
    const guarded = createProviderShareUsageStore(file, { now: () => now });
    expect(() => guarded.listPendingDirectCleanup(route.ownerScope)).toThrow('ledger');
    await expect(guarded.flush()).rejects.toThrow('ledger');
    expect(fs.readFileSync(deltaFile, 'utf8')).toBe('{corrupt-delta');

    fs.writeFileSync(deltaFile, JSON.stringify({
      version: 1,
      baseSnapshotId: '99999999-9999-4999-8999-999999999999',
      directTaskLocations: { set: [{ ...route, committedAt: now }] },
    }));
    expect(guarded.findDirectTaskLocation(route)).toBeNull();
    await guarded.flush();
    expect(fs.existsSync(deltaFile)).toBe(false);

    const downgradeFile = path.join(dir, 'downgrade-revocation-delta.json');
    const downgradeDeltaFile = `${downgradeFile}.delta.json`;
    const activeRoute = {
      ...baseRoute,
      sessionId: 'active-before-downgrade',
      generation: '33333333-3333-4333-8333-333333333331',
      committedAt: now,
    };
    const cleanupRoute = {
      ...baseRoute,
      memberId: 'member-cleaned',
      guestDeviceId: 'guest-cleaned',
      sessionId: 'cleaned-before-downgrade',
      generation: '33333333-3333-4333-8333-333333333332',
      committedAt: now,
    };
    fs.writeFileSync(downgradeFile, JSON.stringify({
      version: 1,
      snapshotId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1',
      rows: [],
      directReceiptRoutes: [activeRoute, cleanupRoute],
      directTaskLocations: [...seedLocations, activeRoute, cleanupRoute],
      directCleanupTargets: [
        { ...activeRoute, cleanupEpoch: 1 },
        { ...cleanupRoute, cleanupEpoch: 1 },
      ],
    }));
    const liveBeforeCrash = createProviderShareUsageStore(downgradeFile, { now: () => now });
    await liveBeforeCrash.markDirectReceiptRouteRevoked(activeRoute);
    await liveBeforeCrash.enqueueDirectCleanup(cleanupRoute.ownerScope, (t) => t.memberId === cleanupRoute.memberId);
    expect(fs.existsSync(downgradeDeltaFile)).toBe(true);
    const oldClientBase = JSON.parse(fs.readFileSync(downgradeFile, 'utf8')) as Record<string, unknown>;
    delete oldClientBase.snapshotId;
    fs.writeFileSync(downgradeFile, JSON.stringify(oldClientBase));
    const deltaSnapshotBeforeReload = fs.readFileSync(downgradeDeltaFile, 'utf8');

    const afterDowngradeCrash = createProviderShareUsageStore(downgradeFile, { now: () => now });
    expect(() => afterDowngradeCrash.listActiveDirectReceiptRoutes(activeRoute.ownerScope)).toThrow('ledger');
    expect(() => afterDowngradeCrash.findDirectTaskLocation(cleanupRoute)).toThrow('ledger');
    expect(() => afterDowngradeCrash.listPendingDirectCleanup(cleanupRoute.ownerScope)).toThrow('ledger');
    expect(afterDowngradeCrash.memberTokenSnapshot(new Set([activeRoute.shareId]), activeRoute.providerId, activeRoute.memberId, now).available).toBe(false);
    await expect(afterDowngradeCrash.flush()).rejects.toThrow('ledger');
    expect(fs.readFileSync(downgradeDeltaFile, 'utf8')).toBe(deltaSnapshotBeforeReload);

    await liveBeforeCrash.flush();
    expect(fs.existsSync(downgradeDeltaFile)).toBe(false);
    const cleanDowngradedBase = JSON.parse(fs.readFileSync(downgradeFile, 'utf8')) as Record<string, unknown>;
    delete cleanDowngradedBase.snapshotId;
    fs.writeFileSync(downgradeFile, JSON.stringify(cleanDowngradedBase));
    const afterCleanDowngrade = createProviderShareUsageStore(downgradeFile, { now: () => now });
    expect(afterCleanDowngrade.listActiveDirectReceiptRoutes(activeRoute.ownerScope)).toEqual([]);
    expect(afterCleanDowngrade.findDirectTaskLocation(cleanupRoute)).toBeNull();
    expect(afterCleanDowngrade.listPendingDirectCleanup(cleanupRoute.ownerScope)).toHaveLength(1);

    fs.writeFileSync(deltaFile, JSON.stringify({
      version: 1,
      baseSnapshotId: '99999999-9999-4999-8999-999999999999',
      directTaskLocations: { set: [{ ...route, committedAt: now }] },
    }));
    fs.rmSync(file, { force: true });
    expect(() => createProviderShareUsageStore(file, { now: () => now }).query(new Set(['share-1']), 'all')).toThrow('ledger');
  });

  it('cleans stale tmp leftovers on write/flush without deleting fresh in-flight tmps', async () => {
    const file = path.join(dir, 'tmp-sweep.json');
    const store = createProviderShareUsageStore(file);
    const deadLegacyTmp = `${file}.999999.1700000000000.tmp`;
    const deadDeltaTmp = `${file}.delta.json.999999.11111111-1111-4111-8111-111111111111.tmp`;
    const agedSamePidTmp = `${file}.${process.pid}.22222222-2222-4222-8222-222222222222.tmp`;
    const freshSamePidTmp = `${file}.${process.pid}.33333333-3333-4333-8333-333333333333.tmp`;
    for (const p of [deadLegacyTmp, deadDeltaTmp, agedSamePidTmp, freshSamePidTmp]) {
      fs.writeFileSync(p, 'partial');
    }
    const oldTime = new Date(Date.now() - 15 * 60_000);
    fs.utimesSync(agedSamePidTmp, oldTime, oldTime);

    expect(store.query(new Set(['s']), 'all')).toEqual([]);
    expect(fs.existsSync(deadLegacyTmp)).toBe(true);

    store.record('s', 'm', { kind: 'codex', providerId: 'openai', memberKey: 'local', samples: [sample('gpt', 1, 1)] });
    await store.flush();

    expect(fs.existsSync(deadLegacyTmp)).toBe(false);
    expect(fs.existsSync(deadDeltaTmp)).toBe(false);
    expect(fs.existsSync(agedSamePidTmp)).toBe(false);
    expect(fs.existsSync(freshSamePidTmp)).toBe(true);
    expect(fs.existsSync(file)).toBe(true);
  });

  it('retains pruned deletions across failed delta retries and never resurrects capacity-evicted standby rows', async () => {
    let now = new Date('2026-11-08T12:00:00Z').getTime();
    const file = path.join(dir, 'prune-delta.json');
    const deltaFile = `${file}.delta.json`;
    const baseRoute = directRoute(now);
    const expiredDay = '2025-01-01';
    const expiredStandbyId = 'b'.repeat(64);
    const seedLocations = Array.from({ length: 70 }, (_, i) => ({
      ...baseRoute,
      sessionId: `seed-${i}`,
      committedAt: now - 60_000,
    }));
    fs.writeFileSync(file, JSON.stringify({
      version: 1,
      snapshotId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
      rows: [{
        day: expiredDay, shareId: 'share-1', memberId: 'old-member', kind: 'codex',
        providerId: 'openai', model: 'gpt', turns: 1, inputTokens: 10, outputTokens: 5,
        cacheReadTokens: 0, cacheCreateTokens: 0, sdkCostUsd: 0, lastAt: Date.parse(expiredDay),
      }],
      standbyTotals: [{
        id: expiredStandbyId, memberId: 'old-member', guestDeviceId: 'guest-pc', sessionId: 'old-task',
        generation: 'grant', executorDeviceId: 'standby', providerId: 'openai', kind: 'codex',
        day: expiredDay, model: 'gpt', sequence: 1,
        totals: { turns: 1, inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheCreateTokens: 0, sdkCostUsd: 0 },
      }],
      directTaskLocations: seedLocations,
      directCleanupTargets: [{ ...baseRoute, cleanupEpoch: 1 }],
    }));

    const store = createProviderShareUsageStore(file, { now: () => now });
    const route = { ...baseRoute, sessionId: 'retry-prune', generation: '44444444-4444-4444-8444-444444444444' };
    vi.spyOn(fsp, 'rename').mockRejectedValueOnce(new Error('delta prune failed'));
    await expect(store.registerDirectReceiptRoute(route)).rejects.toThrow('delta prune failed');
    await store.registerDirectReceiptRoute(route);
    expect(fs.existsSync(deltaFile)).toBe(true);
    const restarted = createProviderShareUsageStore(file, { now: () => now });
    expect(restarted.query(new Set(['share-1']), 'all')).toEqual([]);

    const capFile = path.join(dir, 'prune-cap-delta.json');
    const capDeltaFile = `${capFile}.delta.json`;
    const newerRows = Array.from({ length: 20_000 }, (_, i) => ({
      day: '2026-11-08', shareId: 'share-cap', memberId: `m-${i}`, kind: 'codex',
      providerId: 'openai', model: 'gpt', turns: 1, inputTokens: 1, outputTokens: 1,
      cacheReadTokens: 0, cacheCreateTokens: 0, sdkCostUsd: 0, lastAt: now + 10_000 + i,
    }));
    fs.writeFileSync(capFile, JSON.stringify({
      version: 1,
      snapshotId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2',
      rows: newerRows,
    }));
    const capStore = createProviderShareUsageStore(capFile, { now: () => now });
    await capStore.importStandbyTotal('share-cap', {
      id: 'c'.repeat(64), memberId: 'evicted-member', guestDeviceId: 'guest-pc', sessionId: 'old-standby',
      generation: 'grant', executorDeviceId: 'standby', providerId: 'openai', kind: 'codex',
      day: '2026-10-01', model: 'gpt', sequence: 1,
      totals: { turns: 1, inputTokens: 99, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0, sdkCostUsd: 0 },
    });
    expect(fs.existsSync(capDeltaFile)).toBe(true);
    const capRestarted = createProviderShareUsageStore(capFile, { now: () => now });
    expect(capRestarted.query(new Set(['share-cap']), 'all').find((m) => m.memberId === 'evicted-member')).toBeUndefined();
    expect(capRestarted.query(new Set(['share-cap']), 'all')).toHaveLength(20_000);

    let skewNow = new Date('2026-11-08T12:00:00Z').getTime();
    const skewFile = path.join(dir, 'route-tombstone.json');
    const skewDeltaFile = `${skewFile}.delta.json`;
    const baseUnrevokedRoute = { ...directRoute(skewNow), sessionId: 'revoked-session', committedAt: skewNow };
    fs.writeFileSync(skewFile, JSON.stringify({
      version: 1,
      snapshotId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3',
      rows: [],
      directReceiptRoutes: [baseUnrevokedRoute],
      directTaskLocations: Array.from({ length: 70 }, (_, i) => ({
        ...directRoute(skewNow),
        sessionId: `skew-seed-${i}`,
        committedAt: skewNow - 60_000,
      })),
      directCleanupTargets: [{ ...baseUnrevokedRoute, cleanupEpoch: 1 }],
    }));
    const skewStore = createProviderShareUsageStore(skewFile, { now: () => skewNow });
    await skewStore.markDirectReceiptRouteRevoked(baseUnrevokedRoute);
    expect(fs.existsSync(skewDeltaFile)).toBe(true);
    skewNow = baseUnrevokedRoute.expiresAt + 31 * 60_000;
    await skewStore.registerDirectReceiptRoute({
      ...directRoute(skewNow),
      sessionId: 'newer-session',
      generation: '55555555-5555-4555-8555-555555555555',
    });
    const correctedNow = baseUnrevokedRoute.expiresAt - 10 * 60_000;
    const afterClockCorrection = createProviderShareUsageStore(skewFile, { now: () => correctedNow });
    expect(afterClockCorrection.listActiveDirectReceiptRoutes(baseUnrevokedRoute.ownerScope)
      .some((r) => r.sessionId === 'revoked-session')).toBe(false);
  });

  it('tombstones base-only routes and cleanup-cleared locations discarded during load across delta writes and retries', async () => {
    const baseTime = new Date('2026-11-08T12:00:00Z').getTime();
    const file = path.join(dir, 'load-discard-tombstones.json');
    const deltaFile = `${file}.delta.json`;
    const baseExpiredRoute = {
      ...directRoute(baseTime),
      sessionId: 'base-expired-on-load',
      generation: '66666666-6666-4666-8666-666666666666',
      committedAt: baseTime,
    };
    const cleanedGuestRoute = {
      ...directRoute(baseTime),
      memberId: 'cleaned-member',
      guestDeviceId: 'cleaned-guest',
      sessionId: 'stale-cleaned-location',
      generation: '77777777-7777-4777-8777-777777777777',
      committedAt: baseTime,
    };
    const seedLocations = Array.from({ length: 70 }, (_, i) => ({
      ...directRoute(baseTime),
      sessionId: `load-seed-${i}`,
      committedAt: baseTime - 60_000,
    }));
    fs.writeFileSync(file, JSON.stringify({
      version: 1,
      snapshotId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa4',
      rows: [],
      directReceiptRoutes: [baseExpiredRoute],
      directTaskLocations: [...seedLocations, cleanedGuestRoute],
      directCleanupTargets: [
        { ...baseExpiredRoute, cleanupEpoch: 1 },
        { ...cleanedGuestRoute, cleanupEpoch: 1, cleaned: true },
      ],
    }));

    let jumpedNow = baseExpiredRoute.expiresAt + 31 * 60_000;
    const store = createProviderShareUsageStore(file, { now: () => jumpedNow });
    expect(store.listActiveDirectReceiptRoutes(baseExpiredRoute.ownerScope)).toEqual([]);
    expect(store.findDirectTaskLocation(cleanedGuestRoute)).toBeNull();

    const nextRouteForCleanedGuest = {
      ...directRoute(jumpedNow),
      memberId: cleanedGuestRoute.memberId,
      guestDeviceId: cleanedGuestRoute.guestDeviceId,
      sessionId: 'fresh-task-after-cleanup',
      generation: '88888888-8888-4888-8888-888888888888',
    };
    vi.spyOn(fsp, 'rename').mockRejectedValueOnce(new Error('load tombstone delta failed'));
    await expect(store.registerDirectReceiptRoute(nextRouteForCleanedGuest)).rejects.toThrow('load tombstone delta failed');
    await store.registerDirectReceiptRoute(nextRouteForCleanedGuest);
    expect(fs.existsSync(deltaFile)).toBe(true);

    const correctedNow = baseExpiredRoute.expiresAt - 10 * 60_000;
    const restarted = createProviderShareUsageStore(file, { now: () => correctedNow });
    expect(restarted.listActiveDirectReceiptRoutes(baseExpiredRoute.ownerScope)
      .some((r) => r.sessionId === 'base-expired-on-load')).toBe(false);
    expect(restarted.findDirectTaskLocation(cleanedGuestRoute)).toBeNull();
  });

  it('loads base and delta sidecar asynchronously on cold-start recordDirectReceipt and preload without fs.readFileSync', async () => {
    const now = new Date('2026-11-08T12:00:00Z').getTime();
    const file = path.join(dir, 'cold-start-async-delta.json');
    const deltaFile = `${file}.delta.json`;
    const seedRoute = directRoute(now);
    const seedLocations = Array.from({ length: 70 }, (_, i) => ({
      ...seedRoute,
      sessionId: `async-seed-${i}`,
      committedAt: now - 60_000,
    }));
    fs.writeFileSync(file, JSON.stringify({
      version: 1,
      snapshotId: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1',
      rows: [],
      directTaskLocations: seedLocations,
      directCleanupTargets: [{ ...seedRoute, cleanupEpoch: 1 }],
    }));

    const writer = createProviderShareUsageStore(file, { now: () => now });
    const deltaRoute = {
      ...seedRoute,
      sessionId: 'delta-cold-receipt-task',
      generation: '99999999-9999-4999-8999-999999999991',
    };
    await writer.registerDirectReceiptRoute(deltaRoute);
    await writer.commitDirectReceiptRoute(deltaRoute);
    expect(fs.existsSync(deltaFile)).toBe(true);

    const coldReceiptStore = createProviderShareUsageStore(file, { now: () => now });
    const readSyncSpy = vi.spyOn(fs, 'readFileSync');
    try {
      const accepted = await coldReceiptStore.recordDirectReceipt(
        deltaRoute.ownerScope,
        deltaRoute.ownerDeviceId,
        deltaRoute.executorDeviceId,
        {
          usageId: 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1',
          shareId: deltaRoute.shareId,
          memberId: deltaRoute.memberId,
          guestDeviceId: deltaRoute.guestDeviceId,
          sessionId: deltaRoute.sessionId,
          generation: deltaRoute.generation,
          agentKind: deltaRoute.agentKind,
          samples: [sample('gpt', 19, 11)],
        },
      );
      expect(accepted).toBe(true);
      expect(readSyncSpy).not.toHaveBeenCalled();
      expect(coldReceiptStore.query(new Set([deltaRoute.shareId]), 'all')[0]?.models[0])
        .toMatchObject({ inputTokens: 19, outputTokens: 11 });
      expect(readSyncSpy).not.toHaveBeenCalled();

      const preloadedStore = createProviderShareUsageStore(file, { now: () => now });
      await preloadedStore.preload();
      expect(readSyncSpy).not.toHaveBeenCalled();
      expect(preloadedStore.listActiveDirectReceiptRoutes(deltaRoute.ownerScope)
        .some((r) => r.sessionId === deltaRoute.sessionId)).toBe(true);
      expect(preloadedStore.findDirectTaskLocation(deltaRoute)?.sessionId).toBe(deltaRoute.sessionId);
      expect(preloadedStore.memberTokenSnapshot(
        new Set([deltaRoute.shareId]), deltaRoute.providerId, deltaRoute.memberId, now,
      ).available).toBe(true);
      expect(readSyncSpy).not.toHaveBeenCalled();
    } finally {
      readSyncSpy.mockRestore();
    }
  });

  it.each(['legacy-marker', 'dated-invalid-row'] as const)(
    'retains incompleteThroughDay across 7d recovery and flushes until leaving the 30-day window (%s)',
    async (damage) => {
      let now = new Date(2026, 9, 22, 12).getTime();
      const file = path.join(dir, `usage-30d-${damage}.json`);
      const damagedDay = damage === 'dated-invalid-row' ? '2026-10-21' : '2026-10-22';
      fs.writeFileSync(file, JSON.stringify({
        version: 1,
        rows: damage === 'dated-invalid-row' ? [{ day: damagedDay, inputTokens: -1 }] : [],
        ...(damage === 'legacy-marker' ? { incomplete: true } : {}),
      }));

      let store = createProviderShareUsageStore(file, { now: () => now });
      const snapshot7d = () => store.memberTokenSnapshot(new Set(['s']), 'p', 'alice', now, 7);
      const snapshot30d = () => store.memberTokenSnapshot(new Set(['s']), 'p', 'alice', now, 30);
      expect(snapshot7d().available).toBe(false);
      expect(snapshot30d().available).toBe(false);
      await store.flush();

      now = new Date(2026, 9, damage === 'dated-invalid-row' ? 28 : 29, 12).getTime();
      store = createProviderShareUsageStore(file, { now: () => now });
      expect(snapshot7d().available).toBe(true);
      expect(snapshot30d().available).toBe(false);
      store.record('s', 'alice', { kind: 'codex', providerId: 'p', memberKey: 'local', samples: [sample('model', 10, 5)] });
      await store.flush();

      expect(JSON.parse(fs.readFileSync(file, 'utf8')).incompleteThroughDay).toBe(damagedDay);
      store = createProviderShareUsageStore(file, { now: () => now });
      expect(snapshot7d()).toMatchObject({ available: true, models: [{ model: 'model', tokens: 15 }] });
      expect(snapshot30d().available).toBe(false);

      now = new Date(2026, 10, damage === 'dated-invalid-row' ? 19 : 20, 12).getTime();
      store = createProviderShareUsageStore(file, { now: () => now });
      expect(snapshot7d().available).toBe(true);
      expect(snapshot30d().available).toBe(false);
      store.record('s', 'alice', { kind: 'codex', providerId: 'p', memberKey: 'local', samples: [sample('model', 4, 6)] });
      await store.flush();
      expect(JSON.parse(fs.readFileSync(file, 'utf8')).incompleteThroughDay).toBe(damagedDay);
      store = createProviderShareUsageStore(file, { now: () => now });
      expect(snapshot30d().available).toBe(false);

      now = new Date(2026, 10, damage === 'dated-invalid-row' ? 20 : 21, 12).getTime();
      store = createProviderShareUsageStore(file, { now: () => now });
      expect(snapshot30d()).toMatchObject({ available: true, models: [{ model: 'model', tokens: 25 }] });
      store.record('s', 'alice', { kind: 'codex', providerId: 'p', memberKey: 'local', samples: [sample('model', 2, 3)] });
      await store.flush();

      const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
      expect(saved.incompleteThroughDay).toBeUndefined();
      expect(saved.incomplete).toBeUndefined();
      store = createProviderShareUsageStore(file, { now: () => now });
      expect(snapshot7d().available).toBe(true);
      expect(snapshot30d()).toMatchObject({ available: true, models: [{ model: 'model', tokens: 30 }] });
    },
  );

  it('retains incompleteThroughDay across delta writes on days 8-30 and clears it on day 31', async () => {
    let now = new Date(2026, 9, 15, 12).getTime();
    const file = path.join(dir, 'usage-30d-delta.json');
    const deltaFile = `${file}.delta.json`;
    const seedRoute = directRoute(now);
    const seedLocations = Array.from({ length: 70 }, (_, i) => ({
      ...seedRoute,
      sessionId: `seed-30d-${i}`,
      committedAt: now - 60_000,
    }));
    fs.writeFileSync(file, JSON.stringify({
      version: 1,
      snapshotId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1',
      incomplete: true,
      incompleteThroughDay: '2026-10-01',
      rows: [],
      directTaskLocations: seedLocations,
    }));

    const writeDeltaRoute = async (suffix: string) => {
      const store = createProviderShareUsageStore(file, { now: () => now });
      await store.registerDirectReceiptRoute({
        ...directRoute(now),
        sessionId: `delta-30d-${suffix}`,
        generation: `ffffffff-ffff-4fff-8fff-${suffix.padStart(12, '0')}`,
      });
      return store;
    };

    await writeDeltaRoute('1');
    expect(fs.existsSync(deltaFile)).toBe(true);
    expect(JSON.parse(fs.readFileSync(deltaFile, 'utf8')).incompleteThroughDay).toBeUndefined();
    let reloaded = createProviderShareUsageStore(file, { now: () => now });
    expect(reloaded.memberTokenSnapshot(new Set([seedRoute.shareId]), seedRoute.providerId, seedRoute.memberId, now, 7).available).toBe(true);
    expect(reloaded.memberTokenSnapshot(new Set([seedRoute.shareId]), seedRoute.providerId, seedRoute.memberId, now, 30).available).toBe(false);

    now = new Date(2026, 9, 30, 12).getTime();
    await writeDeltaRoute('2');
    expect(JSON.parse(fs.readFileSync(deltaFile, 'utf8')).incompleteThroughDay).toBeUndefined();
    reloaded = createProviderShareUsageStore(file, { now: () => now });
    expect(reloaded.memberTokenSnapshot(new Set([seedRoute.shareId]), seedRoute.providerId, seedRoute.memberId, now, 30).available).toBe(false);

    now = new Date(2026, 9, 31, 12).getTime();
    const clearingStore = await writeDeltaRoute('3');
    expect(JSON.parse(fs.readFileSync(deltaFile, 'utf8')).incompleteThroughDay).toBeNull();
    reloaded = createProviderShareUsageStore(file, { now: () => now });
    expect(reloaded.memberTokenSnapshot(new Set([seedRoute.shareId]), seedRoute.providerId, seedRoute.memberId, now, 30).available).toBe(true);

    await clearingStore.flush();
    const compacted = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(compacted.incompleteThroughDay).toBeUndefined();
    expect(compacted.incomplete).toBeUndefined();
  });
});
