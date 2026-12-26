import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { dataOwnerStorageKey } from '../../../desktop/src/main/dataOwnerPath.js';
import { ghostSecretHintStorageKey, ghostSecretStorageKey } from '../../../desktop/src/shared/providerSecrets.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { decryptOsCryptPayload, encryptOsCryptPayload } from '../credentials/oscrypt.mjs';
import { createPreparedLinuxCredentialStore } from '../credentials/store.mjs';
import { createHeadlessPluginSandbox } from './chromium-sandbox.js';
import { createHostPluginRuntime } from './runtime.js';
import { createHostPluginSecrets } from './secrets.js';

const defaultOwnerId = 'fixture-owner';
const ghost = {
  enabled: true,
  dir: '/plugins/demo',
  approval: { state: 'approved', revision: 'fixture-receipt' },
  manifest: {
    id: 'demo', name: 'Demo', version: '1.0.0', kind: 'chip', entry: 'main.js',
    network: {
      hosts: ['api.example.test'],
      secrets: [{ key: 'token', label: 'Token', inject: { header: 'Authorization', format: 'Bearer {value}' } }],
    },
  },
};

interface Faults {
  write?: (key: string) => boolean;
  remove?: (key: string) => boolean;
  afterRead?: (key: string) => void;
  beforeWrite?: (key: string) => void;
}

const encryptionKey = Buffer.alloc(16, 7);
const openFiles = (root: string, decrypted: string[] = []) => createPreparedLinuxCredentialStore({
  userDataDir: root,
  codec: {
    encrypt: (value: string) => encryptOsCryptPayload(value, encryptionKey),
    decrypt(value: string) {
      const plaintext = decryptOsCryptPayload(value, encryptionKey);
      decrypted.push(plaintext);
      return plaintext;
    },
  },
});

async function openHost(root: string, faults: Faults = {}, ownerId = defaultOwnerId) {
  const reads = new Map<string, number>();
  const decrypted: string[] = [];
  const files = await openFiles(root, decrypted);
  const finishRead = (key: string) => {
    reads.set(key, (reads.get(key) ?? 0) + 1);
    faults.afterRead?.(key);
  };
  const log = {
    info() {}, warn() {}, error() {}, debug() {}, trace() {}, fatal() {}, child() { return this; },
  };
  let pageHandler: ((request: Request) => Promise<Response>) | undefined;
  const runtime = await createHostPluginRuntime({
    profileDir: root,
    ownerId,
    manager: {
      list: () => [ghost],
      listAsync: async () => [ghost],
      findInstalledInstance: (id: string) => (id === 'demo' ? ghost : null),
    } as never,
    credentials: {
      ...files,
      read(key: string) {
        const value = files.read(key);
        finishRead(key);
        return value;
      },
      decrypt(ciphertext: string) {
        const isValue = fs.readFileSync(valueFile(root, ownerId), 'utf8') === ciphertext;
        const plaintext = files.decrypt(ciphertext);
        if (isValue) finishRead(valueKey(ownerId));
        return plaintext;
      },
      write(key: string, value: string) {
        faults.beforeWrite?.(key);
        if (faults.write?.(key)) throw new Error('synthetic write failure');
        files.write(key, value);
      },
      remove(key: string) {
        if (faults.remove?.(key)) throw new Error('synthetic remove failure');
        files.remove(key);
      },
    },
    assets: { executablePath: undefined, bridgeSource: '', nodeWorker: '', libraryWorker: '', async close() {} },
    getLoginEmail: () => null,
    getSession: () => undefined,
    requestFileConfirmation: async () => ({ confirmed: false, reason: 'session_closed' }),
    invalidateFileConfirmations: () => {},
    modelRouteSources: () => ({ localViews: async () => [], localAgents: () => [] }),
    appContext: () => ({ ok: true, context: { region: 'global', locale: 'en' } }),
    publish: () => {},
    log: log as never,
    createSandbox(ports) {
      pageHandler = ports.pageHandler(ghost as never, 'cindy-ghost://demo', () => true);
      return createHeadlessPluginSandbox(ports);
    },
  });
  assert.ok(pageHandler);
  const handler = pageHandler;
  return {
    faults,
    reads,
    decrypted,
    secret: runtime.secret,
    close: () => runtime.close(),
    value: () => runtime.secret.readGhostSecret('demo', 'token'),
    put: async (value: string) => (await handler(new Request('cindy-ghost://demo/secrets/token', {
      method: 'PUT', body: JSON.stringify({ value }), headers: { 'Content-Type': 'application/json' },
    }))).status,
    status: async () => {
      const [row] = await (await handler(new Request('cindy-ghost://demo/secrets'))).json();
      return { saved: row.saved, tail: row.tail };
    },
  };
}

test('Host shows the current credential tail across storage failures and restarts', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-ghost-tail-'));
  configureHostOwner({ userDataDir: root, ownerId: defaultOwnerId });
  let host = await openHost(root);
  const restart = async () => {
    await host.close();
    host = await openHost(root);
  };
  t.after(async () => {
    await host.close();
    configureHostOwner({ userDataDir: root, ownerId: null });
    fs.rmSync(root, { recursive: true, force: true });
  });
  const isHint = (key: string) => key.includes('_ghost_hint_');

  assert.equal(await host.put('fake-old-credential-1111'), 204);
  assert.deepEqual(await host.status(), { saved: true, tail: '1111' });

  host.faults.write = isHint;
  assert.equal(await host.put('fake-new-credential-2222'), 204);
  assert.notEqual((await host.status()).tail, '1111');
  await restart();
  assert.equal(host.value(), 'fake-new-credential-2222');
  assert.deepEqual(await host.status(), { saved: true, tail: '2222' });

  host.faults.write = (key) => !isHint(key);
  assert.equal(await host.put('fake-next-credential-3333'), 500);
  await restart();
  assert.equal(host.value(), 'fake-new-credential-2222');
  assert.deepEqual(await host.status(), { saved: true, tail: '2222' });

  host.faults.remove = isHint;
  assert.equal(await host.put('fake-next-credential-3333'), 500);
  await restart();
  assert.equal(host.value(), 'fake-new-credential-2222');
  assert.deepEqual(await host.status(), { saved: true, tail: '2222' });

  assert.equal(await host.put('fake-next-credential-3333'), 204);
  assert.deepEqual(await host.status(), { saved: true, tail: '3333' });
});

const OLD = 'fake-old-credential-1111';
const NEW = 'fake-new-credential-2222';
const storageKey = (key: string, ownerId = defaultOwnerId) => `owner_${dataOwnerStorageKey(ownerId)}_${key}`;
const valueKey = (ownerId = defaultOwnerId) => storageKey(ghostSecretStorageKey('demo', 'token'), ownerId);
const VALUE_KEY = valueKey();
const PLAIN_HINT_KEY = storageKey(ghostSecretHintStorageKey('demo', 'token'));
const isHint = (key: string) => key.includes('_ghost_hint_');
const valueFile = (root: string, ownerId = defaultOwnerId) => path.join(root, 'safe-storage', `${valueKey(ownerId)}.enc`);

function createProfile(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-ghost-tail-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

async function createReplacedDuringBackfill(t: TestContext) {
  const root = createProfile(t);
  configureHostOwner({ userDataDir: root, ownerId: defaultOwnerId });
  const files = await openFiles(root);
  files.write(VALUE_KEY, OLD);
  const writer = createHostPluginSecrets(root, defaultOwnerId, await openFiles(root));
  const faults: Faults = {};
  let host = await openHost(root, faults);
  t.after(async () => {
    await host.close();
    configureHostOwner({ userDataDir: root, ownerId: null });
  });
  let replaced = false;
  return {
    root,
    faults,
    files,
    host: () => host,
    replaced: () => replaced,
    replace(options?: { strict?: boolean }) {
      if (replaced) return;
      replaced = true;
      assert.equal(writer.storeGhostSecret('demo', 'token', NEW, options), true);
    },
    async restart() {
      await host.close();
      host = await openHost(root, faults);
    },
    async assertNotStale(label: string) {
      const { saved, tail } = await host.status();
      assert.equal(saved, true, label);
      assert.ok(tail === undefined || tail === '2222', `${label} showed ${tail}`);
    },
  };
}

for (const [label, hook, target] of [
  ['after the value is read', 'afterRead', (key: string) => key === VALUE_KEY],
  ['before the hint is written', 'beforeWrite', isHint],
] as const) {
  test(`Host never shows a replaced credential tail when the value changes ${label} and hint removal fails`, async (t) => {
    const fixture = await createReplacedDuringBackfill(t);
    fixture.faults[hook] = (key) => { if (target(key)) fixture.replace(); };
    fixture.faults.remove = isHint;

    await fixture.assertNotStale('first GET');
    assert.equal(fixture.replaced(), true);
    assert.equal(fixture.host().value(), NEW);
    await fixture.assertNotStale('second GET');
    await fixture.restart();
    await fixture.assertNotStale('GET after restart');

    fixture.faults.remove = undefined;
    assert.deepEqual(await fixture.host().status(), { saved: true, tail: '2222' });
    await fixture.restart();
    assert.deepEqual(await fixture.host().status(), { saved: true, tail: '2222' });
  });
}

for (const [label, hook, target] of [
  ['the second value read throws', 'afterRead', (key: string) => key === VALUE_KEY],
  ['the value file is unreadable once the hint is written', 'beforeWrite', isHint],
] as const) {
  test(`Host never shows a replaced credential tail when ${label}`, async (t) => {
    const fixture = await createReplacedDuringBackfill(t);
    const file = valueFile(fixture.root);
    const moved = `${file}.moved`;
    fixture.faults[hook] = (key) => {
      if (!target(key) || fixture.replaced()) return;
      fixture.replace();
      fs.renameSync(file, moved);
      fs.mkdirSync(file);
    };

    await fixture.assertNotStale('first GET');
    assert.equal(fixture.replaced(), true);
    fs.rmdirSync(file);
    fs.renameSync(moved, file);
    await fixture.assertNotStale('second GET');
    await fixture.restart();
    assert.equal(fixture.host().value(), NEW);
    assert.deepEqual(await fixture.host().status(), { saved: true, tail: '2222' });
  });
}

test('Host never shows the losing tail when two stores save at once and the first writes its hint last', async (t) => {
  const fixture = await createReplacedDuringBackfill(t);
  fixture.faults.beforeWrite = (key) => { if (isHint(key)) fixture.replace({ strict: true }); };

  assert.equal(await fixture.host().put('fake-first-credential-3333'), 204);
  assert.equal(fixture.replaced(), true);
  assert.equal(fixture.host().value(), NEW);
  await fixture.assertNotStale('first GET');
  await fixture.assertNotStale('second GET');
  await fixture.restart();
  assert.deepEqual(await fixture.host().status(), { saved: true, tail: '2222' });
});

test('Host shows no tail after a long credential is replaced by a short one while hint removal fails', async (t) => {
  const root = createProfile(t);
  configureHostOwner({ userDataDir: root, ownerId: defaultOwnerId });
  const faults: Faults = {};
  let host = await openHost(root, faults);
  t.after(async () => {
    await host.close();
    configureHostOwner({ userDataDir: root, ownerId: null });
  });
  const short = 'short-value';
  assert.equal(short.length, 11);
  assert.equal(await host.put(OLD), 204);
  faults.remove = isHint;

  assert.equal(await host.put(short), 500);
  assert.equal(host.value(), OLD);
  assert.deepEqual(await host.status(), { saved: true, tail: '1111' });

  assert.equal(host.secret.storeGhostSecret('demo', 'token', short), true);
  assert.equal(host.value(), short);
  assert.deepEqual(await host.status(), { saved: true, tail: undefined });
  await host.close();
  host = await openHost(root, faults);
  assert.equal(host.value(), short);
  assert.deepEqual(await host.status(), { saved: true, tail: undefined });
});

test('Host does not show a wrong plain hint left by an older release', async (t) => {
  const fixture = await createReplacedDuringBackfill(t);
  fixture.files.write(VALUE_KEY, NEW);
  fixture.files.write(PLAIN_HINT_KEY, '1111');

  assert.deepEqual(await fixture.host().status(), { saved: true, tail: '2222' });
  await fixture.restart();
  assert.deepEqual(await fixture.host().status(), { saved: true, tail: '2222' });
});

test('Host keeps credential tails isolated between profiles', async (t) => {
  const roots = [createProfile(t), createProfile(t)] as const;
  configureHostOwner({ userDataDir: roots[0], ownerId: defaultOwnerId });
  const first = await openHost(roots[0]);
  t.after(() => first.close());
  const second = await openHost(roots[1]);
  t.after(async () => {
    await second.close();
    configureHostOwner({ userDataDir: roots[0], ownerId: null });
  });

  assert.equal(await first.put(OLD), 204);
  assert.deepEqual(await second.status(), { saved: false, tail: undefined });
  assert.equal(await second.put(NEW), 204);
  assert.deepEqual(await first.status(), { saved: true, tail: '1111' });
  assert.deepEqual(await second.status(), { saved: true, tail: '2222' });
});

test('Host keeps credential tails isolated between owners', async (t) => {
  const root = createProfile(t);
  t.after(() => configureHostOwner({ userDataDir: root, ownerId: null }));
  const withOwner = async (ownerId: string, run: (host: Awaited<ReturnType<typeof openHost>>) => Promise<void>) => {
    configureHostOwner({ userDataDir: root, ownerId });
    const host = await openHost(root, {}, ownerId);
    try { await run(host); } finally { await host.close(); }
  };

  await withOwner('fixture-owner-a', async (host) => { assert.equal(await host.put(OLD), 204); });
  await withOwner('fixture-owner-b', async (host) => {
    assert.deepEqual(await host.status(), { saved: false, tail: undefined });
    assert.equal(await host.put(NEW), 204);
    assert.deepEqual(await host.status(), { saved: true, tail: '2222' });
  });
  await withOwner('fixture-owner-a', async (host) => {
    assert.equal(host.value(), OLD);
    assert.deepEqual(await host.status(), { saved: true, tail: '1111' });
  });
});

test('Host answers repeated credential status requests without reading or decrypting the value', async (t) => {
  const root = createProfile(t);
  configureHostOwner({ userDataDir: root, ownerId: defaultOwnerId });
  (await openFiles(root)).write(VALUE_KEY, NEW);
  let host = await openHost(root);
  t.after(async () => {
    await host.close();
    configureHostOwner({ userDataDir: root, ownerId: null });
  });
  const assertHits = async () => {
    host.reads.clear();
    host.decrypted.length = 0;
    for (let request = 0; request < 3; request += 1) {
      assert.deepEqual(await host.status(), { saved: true, tail: '2222' });
    }
    assert.equal(host.reads.get(VALUE_KEY) ?? 0, 0);
    assert.equal(host.decrypted.includes(NEW), false);
  };

  assert.deepEqual(await host.status(), { saved: true, tail: '2222' });
  assert.ok((host.reads.get(VALUE_KEY) ?? 0) > 0);
  assert.equal(host.decrypted.includes(NEW), true);
  await assertHits();
  await host.close();
  host = await openHost(root);
  await assertHits();
  assert.equal(await host.put(NEW), 204);
  await assertHits();
});
