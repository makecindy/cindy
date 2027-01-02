import { describe, expect, it, vi } from 'vitest';
import {
  AccountPreferenceError,
  createAccountPreferenceChanges,
  createAccountPreferences,
  type AccountPreferenceRequest,
} from '../accountPreferencesCore.js';

interface WriteBody { operationId: string; key: string; expectedRevision: number; value: unknown }

function chatServer(initial: Record<string, { value: unknown; revision: number }> = {}) {
  const rows = new Map(Object.entries(initial));
  const writes: WriteBody[] = [];
  const paths: string[] = [];
  let beforeWrite: ((body: WriteBody) => void) | undefined;
  const request: AccountPreferenceRequest = async (path, init) => {
    paths.push(`${init.method} ${path}`);
    if (init.method === 'GET') return [...rows].map(([key, row]) => ({ key, ...row }));
    const body = init.body as WriteBody;
    beforeWrite?.(body);
    const revision = rows.get(body.key)?.revision ?? 0;
    if (body.expectedRevision !== revision) throw new AccountPreferenceError('REVISION_CONFLICT', 409);
    writes.push(body);
    rows.set(body.key, { value: body.value, revision: revision + 1 });
    return { key: body.key, revision: revision + 1 };
  };
  return { rows, writes, paths, request, beforeWrite(hook: typeof beforeWrite) { beforeWrite = hook; } };
}

describe('account preferences', () => {
  it('reads its own row and treats a key that was never written as empty', async () => {
    const server = chatServer({ 'relay.offers.v1': { value: { a: 1 }, revision: 3 }, other: { value: 'x', revision: 9 } });
    const preferences = createAccountPreferences({ request: server.request, operationPrefix: 'test' });
    await expect(preferences.read('relay.offers.v1')).resolves.toEqual({ value: { a: 1 }, revision: 3 });
    await expect(preferences.read('providers.use.v1:device/1')).resolves.toEqual({ value: null, revision: 0 });
    expect(server.paths).toEqual([
      'GET /preferences?key=relay.offers.v1', 'GET /preferences?key=providers.use.v1%3Adevice%2F1',
    ]);
  });

  it.each<[string, unknown]>([
    ['no body', null],
    ['text', 'oops'],
    ['an object that is not a row list', { unexpected: true }],
    ['a list with an empty slot', [null]],
    ['a row without a key', [{ value: { a: 1 }, revision: 3 }]],
    ['a row without its value', [{ key: 'key', revision: 3 }]],
    ['a row without its revision', [{ key: 'key', value: { a: 1 } }]],
    ['a row with a text revision', [{ key: 'key', value: { a: 1 }, revision: '3' }]],
    ['a row with a negative revision', [{ key: 'key', value: { a: 1 }, revision: -1 }]],
    ['a damaged row beside the requested one', [{ key: 'key', value: 1, revision: 3 }, { key: 'other' }]],
  ])('refuses %s instead of reading it as empty, and never writes over it', async (_name, response) => {
    const request = vi.fn<AccountPreferenceRequest>(async () => response);
    const preferences = createAccountPreferences({ request, operationPrefix: 'test' });
    const change = vi.fn(() => ({ entries: [] }));
    await expect(preferences.read('key')).rejects.toMatchObject({ name: 'AccountPreferenceError', code: 'INVALID_RESPONSE' });
    await expect(preferences.update('key', change)).rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
    expect(change).not.toHaveBeenCalled();
    expect(request.mock.calls.map(([, init]) => init.method)).toEqual(['GET', 'GET']);
  });

  it.each<[string, unknown, { value: unknown; revision: number }]>([
    ['an empty list', [], { value: null, revision: 0 }],
    ['an empty object', {}, { value: null, revision: 0 }],
    ['a cleared row', [{ key: 'key', value: null, revision: 3 }], { value: null, revision: 3 }],
    ['a row holding an empty object', [{ key: 'key', value: {}, revision: 3 }], { value: {}, revision: 3 }],
    ['a row holding an empty list', [{ key: 'key', value: [], revision: 3 }], { value: [], revision: 3 }],
  ])('still accepts %s and writes on top of it', async (_name, response, expected) => {
    const request = vi.fn<AccountPreferenceRequest>(async (_path, init) => (init.method === 'GET' ? response : { revision: expected.revision + 1 }));
    const preferences = createAccountPreferences({ request, operationPrefix: 'test' });
    await expect(preferences.read('key')).resolves.toEqual(expected);
    await preferences.update('key', () => 'next');
    expect(request).toHaveBeenLastCalledWith('/preferences', expect.objectContaining({
      method: 'POST', body: expect.objectContaining({ key: 'key', value: 'next', expectedRevision: expected.revision }),
    }));
  });

  it('writes against the revision it read and reports the new one', async () => {
    const server = chatServer({ key: { value: 1, revision: 4 } });
    const preferences = createAccountPreferences({ request: server.request, operationPrefix: 'test' });
    await expect(preferences.write('key', 2, 4)).resolves.toBe(5);
    await expect(preferences.write('key', 3, 4)).rejects.toMatchObject({ code: 'REVISION_CONFLICT', status: 409 });
    await expect(preferences.write('key', 3, 5)).resolves.toBe(6);
    expect(server.rows.get('key')).toEqual({ value: 3, revision: 6 });
    expect(server.writes.map((body) => body.operationId.startsWith('test.'))).toEqual([true, true]);
    expect(new Set(server.writes.map((body) => body.operationId)).size).toBe(2);

    const silent = createAccountPreferences({ request: async () => ({}), operationPrefix: 'test' });
    await expect(silent.write('key', 1, 7)).resolves.toBe(8);
  });

  it('re-reads and re-applies the change when another device wrote first', async () => {
    const server = chatServer({ list: { value: ['a'], revision: 1 } });
    let raced = false;
    server.beforeWrite(() => {
      if (raced) return;
      raced = true;
      server.rows.set('list', { value: ['a', 'other'], revision: 2 });
    });
    const preferences = createAccountPreferences({ request: server.request, operationPrefix: 'test' });
    await preferences.update('list', (value) => [...(value as string[]), 'mine']);
    expect(server.rows.get('list')).toEqual({ value: ['a', 'other', 'mine'], revision: 3 });
  });

  it('keeps the same owner guard on conflict retries and stops when the reread crosses accounts', async () => {
    let current = true;
    let reads = 0;
    const assertCurrent = () => { if (!current) throw new Error('OWNER_CHANGED'); };
    const request = vi.fn<AccountPreferenceRequest>(async (_path, init) => {
      expect(init.assertCurrent).toBe(assertCurrent);
      init.assertCurrent?.();
      if (init.method === 'POST') throw new AccountPreferenceError('REVISION_CONFLICT', 409);
      reads += 1;
      if (reads === 2) current = false;
      return [{ key: 'key', value: 'existing', revision: 1 }];
    });
    const preferences = createAccountPreferences({ request, operationPrefix: 'test' });
    const change = vi.fn(() => 'new value');
    await expect(preferences.update('key', change, assertCurrent)).rejects.toThrow('OWNER_CHANGED');
    expect(request.mock.calls.map(([, init]) => init.method)).toEqual(['GET', 'POST', 'GET']);
    expect(change).toHaveBeenCalledTimes(1);
  });

  it('gives up after four conflicting attempts, and does not retry other failures', async () => {
    const server = chatServer();
    let revision = 0;
    server.beforeWrite(() => { server.rows.set('busy', { value: null, revision: revision += 1 }); });
    const preferences = createAccountPreferences({ request: server.request, operationPrefix: 'test' });
    const change = vi.fn(() => 'mine');
    await expect(preferences.update('busy', change)).rejects.toMatchObject({ code: 'REVISION_CONFLICT' });
    expect(change).toHaveBeenCalledTimes(4);

    const failing = vi.fn<AccountPreferenceRequest>(async (_path, init) => {
      if (init.method === 'GET') return [];
      throw new AccountPreferenceError('PERMISSION_DENIED', 403);
    });
    const denied = createAccountPreferences({ request: failing, operationPrefix: 'test' });
    await expect(denied.update('key', () => 1)).rejects.toMatchObject({ code: 'PERMISSION_DENIED', status: 403 });
    expect(failing).toHaveBeenCalledTimes(2);
  });

  it('writes nothing when the change says there is nothing to write', async () => {
    const server = chatServer({ key: { value: 1, revision: 1 } });
    const preferences = createAccountPreferences({ request: server.request, operationPrefix: 'test' });
    await preferences.update('key', () => undefined);
    expect(server.writes).toEqual([]);
  });
});

describe('account preference changes', () => {
  it('tells every registered consumer, and keeps going when one of them fails', () => {
    const onListenerError = vi.fn();
    const changes = createAccountPreferenceChanges({ onListenerError });
    const relay = vi.fn();
    const providers = vi.fn();
    const failure = new Error('consumer failed');
    const stopRelay = changes.subscribe(relay);
    changes.subscribe(() => { throw failure; });
    changes.subscribe(providers);

    changes.notify('providers.index.v1');
    expect(relay).toHaveBeenCalledWith('providers.index.v1');
    expect(providers).toHaveBeenCalledWith('providers.index.v1');
    expect(onListenerError).toHaveBeenCalledWith(failure);

    stopRelay();
    changes.notify('relay.offers.v1');
    expect(relay).toHaveBeenCalledTimes(1);
    expect(providers).toHaveBeenLastCalledWith('relay.offers.v1');
  });
});
