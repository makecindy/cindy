/*
 * Provider sync as the Node Host assembles it. Tier: Host unit, through the Host's own
 * factory, with a chat server kept in memory and real files in a temporary profile.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { AccountPreferenceError } from '../../../desktop/src/main/account-preferences/accountPreferencesCore.js';
import { ChatResponseError } from '../../../desktop/src/main/maker-ipc/chatServerErrors.js';
import { configureOwnerContext } from '../../../desktop/src/main/ownerContext.js';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { createHostAccountPreferenceRequest, createHostProviderSync } from './provider-sync.js';

const ENDPOINT = 'https://chat.invalid';
const LIST = 'providers.index.v1';

function profile(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-provider-sync-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  configureUserDataDir(root);
  configureOwnerContext({
    read: () => ({ dataOwnerId: 'owner-a', generation: 1, boundaryPending: false }),
    fallbackBaseDir: () => path.join(root, 'no-owner'),
  });
  const rows = new Map<string, { value: unknown; revision: number }>();
  const calls: string[] = [];
  const state = { online: true, signedIn: true, held: false };
  /** One Host process on this profile, talking to the same in-memory chat server. */
  const host = () => createHostProviderSync({
    facts: () => ({ owner: 'cloud:owner-a:1', realm: 'cn', endpoint: ENDPOINT, signedIn: state.signedIn, deviceId: 'host-device' }),
    async request(baseUrl, route, _signal, method = 'GET', body, _actorId, assertCurrent) {
      assertCurrent?.();
      calls.push(`${method} ${baseUrl}${route.split('?')[0]}`);
      if (!state.online) throw new TypeError('fetch failed');
      if (method === 'GET') {
        const key = decodeURIComponent(route.slice(route.indexOf('key=') + 4));
        const row = rows.get(key);
        return row ? [{ key, ...row }] : [];
      }
      const write = body as { key: string; expectedRevision: number; value: unknown };
      const revision = rows.get(write.key)?.revision ?? 0;
      if (write.expectedRevision !== revision) throw new ChatResponseError('REVISION_CONFLICT', 409);
      rows.set(write.key, { value: write.value, revision: revision + 1 });
      return { key: write.key, revision: revision + 1 };
    },
    assertWritable() {
      if (state.held) throw new Error('profile is held');
    },
    log: { info() {}, warn() {} },
  });
  const files = () => {
    const owners = path.join(root, 'owners');
    if (!fs.existsSync(owners)) return [];
    return fs.readdirSync(owners).flatMap((owner) => {
      const dir = path.join(owners, owner, 'provider-sync');
      return fs.existsSync(dir) ? fs.readdirSync(dir).filter((name) => name.endsWith('.json')) : [];
    });
  };
  return { rows, calls, state, host, files };
}

const addApi = { type: 'entry.add', entryKey: 'api', entry: { kind: 'api', name: 'API' } } as const;
const register = { type: 'device.register', deviceId: 'host-device', name: 'Host', platform: 'linux' } as const;

test('stays off until started, then saves through the chat server and keeps a waiting change across a restart', async t => {
  const p = profile(t);
  const first = p.host();
  assert.equal(first.snapshot().phase, 'off');
  assert.deepEqual(await first.submit(register), { status: 'rejected', reason: 'signed-out' });
  first.notifyPreferenceChanged(LIST);
  assert.deepEqual(p.calls, []);
  assert.deepEqual(p.files(), []);

  first.start();
  assert.deepEqual(await first.submit(register), { status: 'saved' });
  assert.ok(p.calls.length > 0 && p.calls.every(call => call === `GET ${ENDPOINT}/preferences` || call === `POST ${ENDPOINT}/preferences`));
  p.state.online = false;
  assert.deepEqual(await first.submit(addApi), { status: 'queued' });
  // Kept under the account's own directory, one file for this chat server.
  assert.equal(p.files().length, 1);
  first.stop();

  const second = p.host();
  second.start();
  await second.sync();
  assert.equal(second.snapshot().phase, 'ready');
  assert.equal(second.snapshot().fresh, false);
  assert.equal(second.snapshot().pending, 1);
  assert.deepEqual(second.snapshot().index.order, ['api']);
  assert.equal(p.rows.has(LIST), false);
  p.state.online = true;
  await second.sync();
  assert.equal(second.snapshot().pending, 0);
  assert.equal(second.snapshot().fresh, true);
  assert.deepEqual(Object.keys((p.rows.get(LIST)?.value as { entries: object }).entries), ['api']);

  // Signed out: nothing of the account is shown any more.
  p.state.signedIn = false;
  assert.equal(second.snapshot().phase, 'off');
  assert.deepEqual(second.snapshot().index.order, []);
});

test('does not write its file while the profile is held for the desktop', async t => {
  const p = profile(t);
  p.state.online = false;
  p.state.held = true;
  const sync = p.host();
  sync.start();
  // It can be neither sent nor saved here, so it is not reported as waiting, and it is not kept.
  assert.deepEqual(await sync.submit(addApi), { status: 'rejected', reason: 'storage-failed' });
  assert.equal(sync.snapshot().pending, 0);
  assert.deepEqual(p.files(), []);
  p.state.held = false;
  assert.deepEqual(await sync.submit(register), { status: 'queued' });
  assert.equal(p.files().length, 1);
  assert.equal(sync.snapshot().pending, 1);
});

test('asks the chat server the way the shared core expects', async () => {
  const seen: unknown[][] = [];
  let endpoint: string | null = ENDPOINT;
  let failure: Error | undefined;
  const request = createHostAccountPreferenceRequest({
    endpoint: () => endpoint,
    async request(...args) {
      seen.push(args);
      if (failure) throw failure;
      return { revision: 3 };
    },
  });
  const assertCurrent = () => undefined;
  assert.deepEqual(await request('/preferences', { method: 'POST', body: { key: 'k' }, assertCurrent }), { revision: 3 });
  const [baseUrl, route, signal, method, body, actorId, guard] = seen[0] ?? [];
  assert.deepEqual([baseUrl, route, method, body, actorId], [ENDPOINT, '/preferences', 'POST', { key: 'k' }, undefined]);
  assert.ok(signal instanceof AbortSignal);
  // The caller's last look at the account travels with the request.
  assert.equal(guard, assertCurrent);

  // The core recognises a lost race by this code.
  failure = new ChatResponseError('REVISION_CONFLICT', 409);
  await assert.rejects(request('/preferences', { method: 'POST', body: {} }),
    (error: unknown) => error instanceof AccountPreferenceError && error.code === 'REVISION_CONFLICT' && error.status === 409);
  failure = new Error('OWNER_CHANGED');
  await assert.rejects(request('/preferences?key=k', { method: 'GET' }), (error: unknown) => error === failure);

  endpoint = null;
  seen.length = 0;
  await assert.rejects(request('/preferences?key=k', { method: 'GET' }),
    (error: unknown) => error instanceof AccountPreferenceError && error.code === 'UNAVAILABLE');
  assert.deepEqual(seen, []);
});
