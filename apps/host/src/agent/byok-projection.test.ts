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
const snapshotName = ownerStoragePrefix('member-a') + 'byok_cache_' +
  createHash('sha256').update(JSON.stringify([scope, 'org-a'])).digest('hex') + '.enc';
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
  const file = join(dir, snapshotName);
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

test('pending catalog and detail follow the watched snapshot before an obsolete decrypt finishes', { timeout: 25_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'cindy-byok-watch-'));
  const dir = join(root, 'safe-storage');
  const file = join(dir, snapshotName);
  const first = Promise.withResolvers<string>();
  const obsolete = Promise.withResolvers<string>();
  const firstDecrypt = Promise.withResolvers<void>();
  const obsoleteDecrypt = Promise.withResolvers<void>();
  const updateRead = Promise.withResolvers<void>();
  const removalRead = Promise.withResolvers<void>();
  const keepAlive = setInterval(() => {}, 1000);
  let serial: Promise<string> = Promise.resolve('');
  let reads = 0;
  const store = await createCredentialStore({ userDataDir: root, codec: {
    encrypt: () => assert.fail('unexpected write'),
    decrypt: () => assert.fail('unexpected synchronous decrypt'),
    decryptSnapshot: (value: string) => serial = serial.then(() => {
      if (value === 'first-fixture') {
        firstDecrypt.resolve();
        return first.promise;
      }
      assert.equal(value, 'replacement-fixture');
      obsoleteDecrypt.resolve();
      return obsolete.promise;
    }),
  } });
  const runtime = createByokProjection('member-a', {
    observeSnapshot: store.observeSnapshot,
    readSnapshot: key => {
      const read = store.readSnapshot(key);
      if (++reads === 2) updateRead.resolve();
      if (reads === 3) removalRead.resolve();
      return read;
    },
  });
  t.after(async () => {
    clearInterval(keepAlive);
    runtime.setOwner(null, null, null, 0);
    first.resolve(record());
    obsolete.resolve(record());
    await rm(root, { recursive: true, force: true });
  });
  await mkdir(dir);
  await writeFile(file, 'first-fixture');
  runtime.setOwner('member-a', 'cn', 'org-a', 1);
  await firstDecrypt.promise;

  const load = () => Promise.all([runtime.getDisplayProviders(() => assert.fail('unexpected recovery')), runtime.getStatus()]);
  let delivered: Awaited<ReturnType<typeof load>> | undefined;
  const pending = load();
  void pending.then(value => { delivered = value; }, () => {});
  await writeFile(file, 'replacement-fixture');
  await updateRead.promise;
  first.resolve(record());
  await obsoleteDecrypt.promise;
  assert.equal(delivered, undefined);
  await rm(file);
  await removalRead.promise;

  const latest = await load();
  assert.deepEqual(latest, [[], { state: 'idle', providers: [] }]);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(delivered, latest, 'both in-flight replies must arrive while the obsolete decrypt is still held');
  obsolete.resolve(record());
});

test('leaving and re-entering the account rejects the old org read without waiting for its decrypt', async () => {
  const first = Promise.withResolvers<string>();
  let reads = 0;
  const runtime = createByokProjection('member-a', {
    readSnapshot: () => ++reads === 1 ? first.promise : Promise.resolve(null),
    observeSnapshot: () => () => {},
  });
  runtime.setOwner('member-a', 'cn', 'org-a', 1);
  const old = runtime.getStatus();
  runtime.setOwner('member-a', 'cn', 'org-b', 1);
  runtime.setOwner('member-a', 'cn', 'org-a', 1);
  try {
    const rejected = assert.rejects(old, { code: 'OWNER_CHANGED' });
    assert.deepEqual(await runtime.getStatus(), { state: 'idle', providers: [] });
    const notRejected = Symbol('obsolete read still pending');
    assert.equal(await Promise.race([rejected, Promise.resolve().then(() => notRejected)]), undefined);
  } finally {
    first.resolve(record());
  }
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

test('shared Host accepts a negotiated media-only Desktop snapshot without creating engine routes', async () => {
  const snapshot = JSON.parse(record());
  snapshot.capabilities = ['byok_media_passthrough'];
  Object.assign(snapshot.catalog, { schemaVersion: 3, capabilities: snapshot.capabilities });
  Object.assign(snapshot.catalog.providers[0], { models: [], mediaModels: [{
    id: 'byok-a/clip', name: 'Video', nativeApi: 'tokenhub-vega-videos',
    mode: 'video_generation', modalities: { input: ['text'], output: ['video'] },
  }] });
  const runtime = createByokProjection('member-a', {
    readSnapshot: async () => JSON.stringify(snapshot),
    observeSnapshot: () => () => {},
  });
  runtime.setOwner('member-a', 'cn', 'org-a', 1);
  assert.deepEqual(await runtime.getStatus(), { state: 'idle', providers: [{ providerId: 'byok-a', state: 'ready' }] });
  const [display] = await runtime.getDisplayProviders();
  assert.deepEqual(display?.agents, []);
  assert.deepEqual(display?.models, {});
  assert.deepEqual(display?.byokMediaModels?.map(model => model.id), ['byok-a/clip']);
});

test('media reads keep only ready media connections and close with the account, snapshot or expiry', async () => {
  let now = Date.now();
  const media = { id: 'byok-a/clip', name: 'Video', nativeApi: 'tokenhub-vega-videos',
    mode: 'video_generation', modalities: { input: ['text'], output: ['video'] } };
  const build = (apiKey: string) => {
    const snapshot = JSON.parse(record());
    snapshot.savedAt = now;
    snapshot.capabilities = ['byok_media_passthrough'];
    Object.assign(snapshot.catalog, { schemaVersion: 3, capabilities: snapshot.capabilities });
    snapshot.catalog.providers[0].mediaModels = [media];
    snapshot.catalog.providers.push({ id: 'byok-b', name: 'Pending', connectionRevision: 1, models: [],
      mediaModels: [{ ...media, id: 'byok-b/clip' }] });
    snapshot.credentials.credentials[0].apiKey = apiKey;
    snapshot.credentials.credentials.push({ providerId: 'byok-b', connectionRevision: 1, status: 'pending' });
    return JSON.stringify(snapshot);
  };
  let stored: string | null = build('first-fixture-key');
  let reads = 0;
  const runtime = createByokProjection('member-a', {
    readSnapshot: async () => { reads += 1; return stored; },
    observeSnapshot: () => () => {},
  }, () => now);
  assert.equal(runtime.readMedia(), null);
  runtime.setOwner('member-a', 'cn', 'org-a', 1);
  await runtime.getStatus();
  const first = runtime.readMedia();
  assert.equal(first?.organizationId, 'org-a');
  assert.deepEqual(first?.connections.map(entry => [entry.provider.id, entry.credential.apiKey]), [['byok-a', 'first-fixture-key']]);
  assert.deepEqual((await runtime.getDisplayProviders()).map(view => view.byokMediaModels?.map(model => model.id)),
    [['byok-a/clip'], ['byok-b/clip']]);

  stored = build('rotated-fixture-key');
  await runtime.refreshMedia();
  assert.equal(reads, 2);
  assert.equal(runtime.readMedia()?.connections[0]?.credential.apiKey, 'rotated-fixture-key');

  now += 86_400_001;
  assert.equal(runtime.readMedia(), null, 'an expired snapshot no longer lends its key');
  now -= 86_400_001;
  runtime.setOwner('member-a', 'cn', 'org-b', 1);
  assert.equal(runtime.readMedia(), null);
  runtime.setOwner('member-a', 'cn', 'org-a', 2);
  await runtime.getStatus();
  assert.equal(runtime.readMedia()?.connections.length, 1);
  stored = null;
  await runtime.refreshMedia();
  assert.equal(runtime.readMedia(), null);
  runtime.setOwner(null, null, null, 0);
  await runtime.refreshMedia();
  assert.equal(runtime.readMedia(), null);
});
