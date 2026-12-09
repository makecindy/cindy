import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile, mkdir, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { createByokProjection } from './byok-projection.js';
import { createCredentialStore } from '../credentials/store.mjs';
import { ownerStoragePrefix } from '../../../desktop/src/main/secrets/providerSecretOwnerKey.js';

const scope = JSON.stringify(['member-a', 'cn', 'org-a']);
function record() {
  return JSON.stringify({
    scope, organizationId: 'org-a', savedAt: Date.now(),
    catalog: { schemaVersion: 1, revision: '1', organizationId: 'org-a', providers: [{
      id: 'byok-a', name: 'Fixture', connectionRevision: 1, models: [{
        id: 'byok/a/chat', name: 'Chat', agents: ['pi'], mode: 'chat', currency: 'CNY', contextWindow: 128000,
        perAgent: { pi: { wireProtocol: 'openai-completions' } },
      }],
    }] },
    credentials: { schemaVersion: 1, organizationId: 'org-a', credentials: [{
      providerId: 'byok-a', connectionRevision: 1, status: 'ready',
      endpoint: 'https://fixture.invalid', apiKey: 'invalid-test-only',
    }] },
  });
}

test('shared profiles project the existing Desktop record and never replace it on retry', async t => {
  const root = await mkdtemp(join(tmpdir(), 'cindy-byok-read-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, 'safe-storage');
  const key = ownerStoragePrefix('member-a') + 'byok_cache_' +
    createHash('sha256').update(JSON.stringify([scope, 'org-a'])).digest('hex') + '.enc';
  const file = join(dir, key);
  const store = await createCredentialStore({ userDataDir: root, codec: {
    decrypt: (v: string) => {
      if (v === 'unreadable') throw new Error('fixture');
      return Buffer.from(v, 'base64').toString();
    }, encrypt: () => assert.fail('unexpected write'),
  } });
  const runtime = createByokProjection('member-a', store);
  t.after(() => runtime.setOwner(null, null, null, 0));
  let epoch = 0;
  const open = () => runtime.setOwner('member-a', 'cn', 'org-a', ++epoch);
  open();
  assert.deepEqual(await runtime.getStatus(), { state: 'idle', providers: [] });
  await assert.rejects(runtime.sync(), /exclusive profile/);
  assert.deepEqual(await readdir(root), []);
  await mkdir(dir);
  const ciphertext = Buffer.from(record()).toString('base64');
  await writeFile(file, ciphertext);
  open();
  assert.deepEqual(await runtime.getStatus(), { state: 'idle', providers: [{ providerId: 'byok-a', state: 'ready' }] });
  const [display] = await runtime.getDisplayProviders();
  assert.deepEqual(display, { id: 'byok-a', name: 'Fixture', source: 'organization', connected: false,
    auth: { method: 'managed' }, access: { kind: 'managed' }, agents: [], routing: {}, models: {} });
  for (const value of ['unreadable', Buffer.from('{}').toString('base64')]) {
    await writeFile(file, value);
    open();
    assert.deepEqual(await runtime.getStatus(), { state: 'failed', providers: [] });
    await assert.rejects(runtime.sync());
    assert.equal(await readFile(file, 'utf8'), value);
  }
});

test('an old org read cannot be delivered after leaving and re-entering the account', async () => {
  let finish!: (value: string) => void;
  let reads = 0;
  const runtime = createByokProjection('member-a', {
    readSnapshot: () => ++reads === 1 ? new Promise(resolve => { finish = resolve; }) : Promise.resolve(null),
    observeSnapshot: () => () => {},
  });
  runtime.setOwner('member-a', 'cn', 'org-a', 1);
  const old = runtime.getStatus();
  runtime.setOwner('member-a', 'cn', 'org-b', 1);
  runtime.setOwner('member-a', 'cn', 'org-a', 1);
  finish(record());
  await assert.rejects(old, /Active account changed/);
  assert.deepEqual(await runtime.getStatus(), { state: 'idle', providers: [] });
});

for (const replacementFails of [false, true]) {
  const title = replacementFails ? 'reports a replacement read failure to the catalog' : 'projects the replacement snapshot to the waiting catalog';
  test(title, async () => {
    const first = Promise.withResolvers<string | null>();
    const replacement = Promise.withResolvers<string | null>();
    let reads = 0;
    let refresh!: () => void;
    const runtime = createByokProjection('member-a', {
      readSnapshot: () => (++reads === 1 ? first : replacement).promise,
      observeSnapshot: (_key, changed) => {
        refresh = changed;
        return () => {};
      },
    });
    runtime.setOwner('member-a', 'cn', 'org-a', 1);
    let unavailable = false;
    const display = runtime.getDisplayProviders(() => { unavailable = true; });
    const status = runtime.getStatus();
    refresh();
    first.resolve(null);
    await new Promise<void>(resolve => setImmediate(resolve));
    if (replacementFails) replacement.reject(new Error('locked'));
    else replacement.resolve(record());
    assert.equal(reads, 2);
    assert.deepEqual((await display).map(provider => provider.id), replacementFails ? [] : ['byok-a']);
    assert.equal(unavailable, replacementFails);
    assert.deepEqual(await status, replacementFails
      ? { state: 'failed', providers: [] }
      : { state: 'idle', providers: [{ providerId: 'byok-a', state: 'ready' }] });
  });
}

test('polls recover from a locked backend on the same account without a file change', async () => {
  let now = Date.now();
  let reads = 0;
  const runtime = createByokProjection('member-a', {
    async readSnapshot() {
      if (++reads === 1) throw new Error('locked');
      return record();
    },
    observeSnapshot: () => () => {},
  }, () => now);
  runtime.setOwner('member-a', 'cn', 'org-a', 1);
  assert.equal((await runtime.getStatus()).state, 'failed');
  assert.deepEqual(await runtime.getDisplayProviders(), []);
  assert.equal(reads, 1);
  now += 5000;
  const [status, display] = await Promise.all([runtime.getStatus(), runtime.getDisplayProviders()]);
  assert.equal(reads, 2);
  assert.equal(display[0]?.id, status.providers[0]?.providerId);
  assert.equal(status.providers[0]?.state, 'ready');
  await assert.rejects(runtime.sync());
});
