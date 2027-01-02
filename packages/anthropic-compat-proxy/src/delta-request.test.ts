import { createHash, randomBytes } from 'node:crypto';
import { isUtf8 } from 'node:buffer';
import fc from 'fast-check';
import { inspect } from 'node:util';
import { describe, expect, it, vi } from 'vitest';
import { canSendDelta, deltaBoundaries, encodeDelta, encodeRequestDelta, managedDeltaRoute, RequestDeltaStore, trimTrailingSlashes } from './delta-request.js';

function reassemble(previous: Buffer, delta: { body: Buffer; metadata: string }): Buffer {
  const { h, t, n, s } = JSON.parse(delta.metadata);
  const current = Buffer.concat([previous.subarray(0, h), delta.body.subarray(8), previous.subarray(previous.length - t)]);
  expect(current.length).toBe(n);
  expect(createHash('sha256').update(current).digest('hex')).toBe(s);
  expect(isUtf8(delta.body.subarray(8))).toBe(true);
  return current;
}

const version = (until = Date.now() + 600_000) => `1.${Math.floor(until / 1000)}.${randomBytes(16).toString('base64url')}.${randomBytes(32).toString('base64url')}`;

describe('delta request bytes', () => {
  it('accepts only eligible HTTP request formats and sizes', () => {
    const headers = { 'content-type': 'application/json; charset=utf-8' };
    const min = Buffer.allocUnsafe(1_000_000);
    const max = Buffer.allocUnsafe(67_108_865);
    for (const path of ['/v1/responses', '/responses', '/v1/messages', '/v1/chat/completions', '/chat/completions']) {
      expect(canSendDelta('POST', path, headers, min)).toBe(true);
      expect(canSendDelta('POST', path, headers, max.subarray(1))).toBe(true);
    }
    expect(canSendDelta('POST', '/v1/responses', headers, max)).toBe(false);
    expect(canSendDelta('POST', '/v1/responses', headers, min.subarray(1))).toBe(false);
    expect(canSendDelta('PATCH', '/v1/responses', headers, min)).toBe(false);
    expect(canSendDelta('POST', '/v1/models', headers, min)).toBe(false);
    expect(canSendDelta('POST', '/v1/responses', { ...headers, 'content-encoding': 'identity' }, min)).toBe(false);
    expect(canSendDelta('POST', '/v1/responses', { ...headers, 'content-digest': 'bound' }, min)).toBe(false);
  });

  it('matches the protocol v1 example', async () => {
    const previous = Buffer.from('{"input":["a"]}');
    const current = Buffer.from('{"input":["a","b"]}');
    const { h, t } = await deltaBoundaries(previous, current);
    const delta = await encodeDelta(current, 'ticket', h, t);
    expect(delta.metadata).toBe('{"v":"ticket","h":13,"t":2,"n":19,"s":"cca5cd83e69c1e3fd7c1a013ff48675ca8694704d6db786856c32236ed9b0fa2"}');
    expect(delta.body.toString('hex')).toBe('0044454c5441310a2c226222');
    expect(reassemble(previous, delta)).toEqual(current);
  });

  it.each([
    ['中', '丰', 0, 0],
    ['🙂中!', '🙃丰!', 0, 1],
    ['仙二', '仟二', 0, 3],
    ['same🙂', 'same🙂', 8, 0],
    ['abc', 'XYZ', 0, 0],
    ['abcdef', 'abc', 3, 0],
    ['', '', 0, 0],
  ] as const)('compares %j and %j without splitting characters or overlapping', async (old, next, h, t) => {
    const previous = Buffer.from(old);
    const current = Buffer.from(next);
    expect(await deltaBoundaries(previous, current)).toEqual({ h, t });
    expect(reassemble(previous, await encodeDelta(current, 'ticket', h, t))).toEqual(current);
  });

  it('round-trips random insertions, deletions and replacements', async () => {
    const text = fc.array(fc.constantFrom('🍃', '晶', '中', '丰', 'é', '⚰️', '\"', 'x', ' ', '\n')).map(list => list.join(''));
    await fc.assert(fc.asyncProperty(text, text, text, text, async (head, tail, before, after) => {
      const previous = Buffer.from(head + before + tail);
      const current = Buffer.from(head + after + tail);
      const { h, t } = await deltaBoundaries(previous, current);
      expect(h + t).toBeLessThanOrEqual(Math.min(previous.length, current.length));
      expect(reassemble(previous, await encodeDelta(current, 'ticket', h, t))).toEqual(current);
    }), { numRuns: 100 });
  });

  it('uses full body when there is little overlap', async () => {
    expect(await encodeRequestDelta(Buffer.alloc(4000, 1), Buffer.alloc(4000, 2), version())).toBeNull();
    const body = Buffer.alloc(4000, 1);
    expect((await encodeRequestDelta(body, body, version()))?.body.length).toBe(8);
  });
});

const gateway = 'https://example.invalid';
const payload = Buffer.alloc(2048, 'x');
const context = { gateway, credential: 'fake-key', identity: 'thread-a', upstream: gateway, path: '/v1/responses', model: 'model-a', body: payload };

type TestRequest = Parameters<RequestDeltaStore['prepare']>[0] & { gateway: string; credential: string };

function prepare(store: RequestDeltaStore, input: TestRequest) {
  return store.prepare(input, store.retainGateway(input.gateway, input.credential));
}

async function dispatch(store: RequestDeltaStore, input: TestRequest) {
  const next = await prepare(store, input);
  if (next) expect(store.markSent(next)).toBe(true);
  return next;
}

describe('delta request scope', () => {
  it('trims trailing slashes while preserving interior slashes and route queries', () => {
    for (const [value, trimmed] of [['', ''], ['/', ''], ['///', ''], ['/v1//p///', '/v1//p'], ['/v1', '/v1']]) {
      expect(trimTrailingSlashes(value)).toBe(trimmed);
    }
    const headers = { authorization: 'Bearer fake-key' };
    expect(managedDeltaRoute(gateway + '/v1///?beta=true', gateway + '/v1?beta=true', headers, 'fake-key')).toBe(true);
    expect(managedDeltaRoute(gateway + '/v1///?beta=true', gateway + '/v1?beta=false', headers, 'fake-key')).toBe(false);
    expect(managedDeltaRoute(gateway + '/v1//p', gateway + '/v1/p', headers, 'fake-key')).toBe(false);
  });

  it('scans long runs of slashes within the linear-time budget', () => {
    const slashes = '/'.repeat(250_000);
    const endpoint = gateway + slashes + 'api';
    const start = performance.now();
    expect(trimTrailingSlashes(endpoint + slashes)).toBe(endpoint);
    expect(managedDeltaRoute(endpoint, endpoint + slashes, { authorization: 'Bearer fake-key' }, 'fake-key')).toBe(true);
    const store = new RequestDeltaStore();
    expect(store.retainGateway(endpoint, 'fake-key')).toBe(store.retainGateway(endpoint + '/v1///', 'fake-key'));
    expect(performance.now() - start).toBeLessThan(500);
    store.clear();
  });

  it('assigns opaque IDs to exact matches and removes credential entries with their groups', async () => {
    const credential = 'private-test-' + randomBytes(16).toString('hex');
    const store = new RequestDeltaStore();
    const independentStore = new RequestDeltaStore();
    const group = store.retainGateway(gateway, credential, 'byok-a');
    expect(store.retainGateway(gateway + '/v1///', credential, 'byok-a')).toBe(group);
    const sibling = store.retainGateway(gateway, credential, 'byok-b');
    const rotated = store.retainGateway(gateway, credential + '-rotated', 'byok-a');
    const other = independentStore.retainGateway(gateway, credential, 'byok-a');
    expect(new Set([group.id, sibling.id, rotated.id, other.id]).size).toBe(4);
    expect(group.id).toMatch(/^[A-Za-z0-9_-]{22}$/);

    const prepared = await store.prepare(context, group);
    expect(prepared).toBeDefined();
    expect(JSON.stringify(prepared)).not.toContain(credential);
    expect(inspect(store, { showHidden: true, depth: null })).not.toContain(credential);

    store.clearGateway(gateway + '/v1/', credential, 'byok-a');
    expect(store.isCurrentGateway(group)).toBe(false);
    expect(store.isCurrentGateway(sibling)).toBe(true);
    expect(store.isCurrentGateway(rotated)).toBe(true);
    const recreated = store.retainGateway(gateway, credential, 'byok-a');
    expect(recreated.id).not.toBe(group.id);
    store.releaseGateway(recreated);
    expect(store.retainGateway(gateway, credential, 'byok-a').id).not.toBe(recreated.id);
    store.clear();
    expect(store.retainGateway(gateway, credential, 'byok-b').id).not.toBe(sibling.id);
    store.clear();
    independentStore.clear();
  });

  it('releases groups without a cached body when the last request finishes', async () => {
    const store = new RequestDeltaStore();
    for (let index = 0; index < 100; index++) {
      const group = store.retainGateway(gateway, 'key-' + index, 'byok-a');
      expect(store.retainGateway(gateway, 'key-' + index, 'byok-a')).toBe(group);
      const first = (await store.prepare(context, group))!;
      expect(store.markSent(first)).toBe(true);
      store.settle(first, payload, 200, undefined);
      store.releaseGateway(group);
      expect(store.isCurrentGateway(group)).toBe(true);
      store.releaseGateway(group);
      expect(store.isCurrentGateway(group)).toBe(false);
    }
  });

  it('keeps cached and cooling groups, and never expires a group with a live request', async () => {
    vi.useFakeTimers();
    const store = new RequestDeltaStore();
    try {
      const cached = store.retainGateway(gateway, 'cached-key', 'byok-a');
      const seed = (await store.prepare(context, cached))!;
      expect(store.markSent(seed)).toBe(true);
      store.settle(seed, payload, 200, version(Date.now() + 2000));
      store.releaseGateway(cached);
      expect(store.isCurrentGateway(cached)).toBe(true);
      expect(store.retainGateway(gateway, 'cached-key', 'byok-a')).toBe(cached);
      await vi.advanceTimersByTimeAsync(2500);
      expect(store.isCurrentGateway(cached)).toBe(true);
      expect((await store.prepare(context, cached))?.sentDelta).toBe(false);
      store.releaseGateway(cached);
      expect(store.isCurrentGateway(cached)).toBe(false);

      const cooling = store.retainGateway(gateway, 'cooling-key', 'byok-b');
      const missed = (await store.prepare(context, cooling))!;
      store.cooldown(missed);
      store.releaseGateway(cooling);
      await vi.advanceTimersByTimeAsync(54_000);
      expect(store.isCurrentGateway(cooling)).toBe(true);
      await vi.advanceTimersByTimeAsync(12_000);
      expect(store.isCurrentGateway(cooling)).toBe(false);
    } finally {
      store.clear();
      vi.useRealTimers();
    }
  });

  it('queues comparisons from six concurrent sessions instead of sending five full bodies', async () => {
    const store = new RequestDeltaStore();
    const large = Buffer.from(JSON.stringify({ input: 'x'.repeat(18_000_000) }));
    const sessions = Array.from({ length: 6 }, (_, index) => ({ ...context, identity: String(index), body: large }));
    for (const input of sessions) {
      const seed = (await dispatch(store, input))!;
      store.settle(seed, large, 200, version());
    }
    const results = await Promise.all(sessions.map(input => dispatch(store, input)));
    expect(results.map(result => result?.sentDelta)).toEqual(Array(6).fill(true));
    store.clear();
  });

  it('requires matching credentials across differently cased final header names', () => {
    expect(managedDeltaRoute(gateway, gateway, { Authorization: 'Bearer second', 'x-api-key': 'first' }, 'first')).toBe(false);
    expect(managedDeltaRoute(gateway, gateway, { Authorization: 'Bearer first', 'X-API-Key': 'first' }, 'first')).toBe(true);
    expect(managedDeltaRoute(gateway, gateway, { authorization: 'Bearer first', Authorization: 'Bearer first' }, 'first')).toBe(false);
    expect(managedDeltaRoute(gateway, gateway, { Authorization: 'Basic first', 'X-API-Key': 'first' }, 'first')).toBe(false);
  });

  it('matches the final origin, base path, query and outbound credentials', () => {
    const managed = gateway + '/v1?version=1';
    expect(managedDeltaRoute(managed, managed, { authorization: 'Bearer fake-key' }, 'fake-key')).toBe(true);
    expect(managedDeltaRoute(managed, managed, { 'x-api-key': 'fake-key' }, 'fake-key')).toBe(true);
    expect(managedDeltaRoute(managed, managed, { authorization: 'Bearer wrong', 'x-api-key': 'fake-key' }, 'fake-key')).toBe(false);
    for (const target of [gateway, gateway + '/v1?version=2', gateway + '.example/v1?version=1', gateway + '/other?version=1']) {
      expect(managedDeltaRoute(target, managed, { authorization: 'Bearer fake-key' }, 'fake-key')).toBe(false);
    }
  });

  it('isolates models, paths, parent and child threads, credentials and gateways', async () => {
    const store = new RequestDeltaStore();
    const first = (await dispatch(store, context))!;
    expect(first.headers['x-delta-session']).toMatch(/^[A-Za-z0-9_-]{22}$/);
    store.settle(first, payload, 200, version());
    for (const edit of [{ model: 'model-b' }, { path: '/v1/messages' }, { identity: 'child-a' }]) {
      const other = (await dispatch(store, { ...context, ...edit }))!;
      expect(other.headers['x-delta-session']).not.toBe(first.headers['x-delta-session']);
      expect(other.sentDelta).toBe(false);
    }
    expect((await dispatch(store, context))?.sentDelta).toBe(true);
    const differentKey = { ...context, credential: 'other-test-key' };
    const differentGateway = { ...context, gateway: 'https://other.invalid' };
    for (const input of [differentKey, differentGateway]) {
      const other = (await dispatch(store, input))!;
      expect(other.sentDelta).toBe(false);
      expect(other.session).not.toBe(first.session);
      store.settle(other, payload, 200, version());
    }
    const alternating = await Promise.all([context, differentKey, differentGateway].map(input => prepare(store, input)));
    for (const request of alternating) {
      expect(request?.sentDelta).toBe(true);
      expect(store.markSent(request!)).toBe(true);
    }
    store.clear();
  });

  it('isolates cooldown, invalidation and retained bodies by gateway credential', async () => {
    const store = new RequestDeltaStore();
    const byok = { ...context, credential: 'enterprise-fixture-key' };
    for (const input of [context, byok]) {
      const initial = (await dispatch(store, input))!;
      store.settle(initial, payload, 200, version());
    }
    const delayed = (await dispatch(store, byok))!;
    store.cooldown(delayed);
    expect(await prepare(store, byok)).toBeUndefined();
    expect((await dispatch(store, context))?.sentDelta).toBe(true);
    store.clearGateway(gateway + '/v1', byok.credential);
    store.settle(delayed, payload, 200, version());
    expect(store.markSent(delayed)).toBe(false);
    expect((await dispatch(store, context))?.sentDelta).toBe(true);
    const resumed = (await dispatch(store, byok))!;
    expect(resumed.sentDelta).toBe(false);
    expect(resumed.session).not.toBe(delayed.session);
    store.clear();
    expect(store.markSent(resumed)).toBe(false);
  });

  it('does not let late confirmations or misses replace a newer base', async () => {
    const store = new RequestDeltaStore();
    const first = (await dispatch(store, context))!;
    store.settle(first, payload, 200, version());
    const older = (await dispatch(store, context))!;
    const newer = (await dispatch(store, context))!;
    const newVersion = version();
    store.settle(newer, payload, 200, newVersion);
    store.settle(older, payload, 200, version());
    store.invalidate(older);
    expect(JSON.parse((await dispatch(store, context))!.headers['x-delta-base']).v).toBe(newVersion);
    store.invalidate(newer);
    expect((await dispatch(store, context))?.sentDelta).toBe(false);
    store.clear();
  });

  it('expires at the ticket deadline and evicts by age of use under both budgets', async () => {
    let now = Date.now();
    const store = new RequestDeltaStore(payload.length * 2, 2, () => now);
    const a = (await dispatch(store, context))!;
    store.settle(a, payload, 200, version(now + 2000));
    const b = (await dispatch(store, { ...context, identity: 'b' }))!;
    store.settle(b, payload, 200, version(now + 2000));
    expect((await dispatch(store, context))?.sentDelta).toBe(true);
    const c = (await dispatch(store, { ...context, identity: 'c' }))!;
    store.settle(c, payload, 200, version(now + 2000));
    expect((await dispatch(store, { ...context, identity: 'b' }))?.sentDelta).toBe(false);
    now += 3000;
    expect((await dispatch(store, { ...context, identity: 'c' }))?.sentDelta).toBe(false);
    store.clear();

    const byteLimited = new RequestDeltaStore(payload.length, 64);
    const seed = (await dispatch(byteLimited, context))!;
    byteLimited.settle(seed, payload, 200, version());
    const other = (await dispatch(byteLimited, { ...context, identity: 'other' }))!;
    byteLimited.settle(other, payload, 200, version());
    expect((await dispatch(byteLimited, context))?.sentDelta).toBe(false);
    byteLimited.clear();
  });

  it('rejects one body above the entry limit even when the shared budget can hold it', async () => {
    const store = new RequestDeltaStore(128 * 1024 * 1024);
    const oversized = Buffer.allocUnsafe(67_108_865);
    const sent = (await dispatch(store, { ...context, body: oversized }))!;
    store.settle(sent, oversized, 200, version());
    expect((await dispatch(store, context))?.sentDelta).toBe(false);
    store.clear();
  });

  it('owns the cached bytes of a sliced body and refuses to cache large entries', async () => {
    const store = new RequestDeltaStore(payload.length);
    const buffer = Buffer.alloc(payload.length * 2, 'x');
    const seed = (await dispatch(store, { ...context, body: buffer.subarray(0, payload.length) }))!;
    store.settle(seed, buffer.subarray(0, payload.length), 200, version());
    buffer.fill('y');
    expect((await dispatch(store, context))?.sentDelta).toBe(true);
    const next = (await dispatch(store, context))!;
    store.settle(next, buffer, 200, version());
    expect((await dispatch(store, context))?.sentDelta).toBe(false);
    store.clear();
  });
});
