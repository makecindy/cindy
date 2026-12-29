import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { dataOwnerStorageKey } from '../../../../desktop/src/main/dataOwnerPath.js';
import { activateImAccountBoundary, deactivateImAccountBoundary } from '../../../../desktop/src/main/im/accountBoundary.js';
import { createOwnerScopedImSecretStore } from '../../../../desktop/src/main/im/ownerScopedSecretStore.js';
import { configureUserDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { WecomGroupNotificationCore } from '../../../../desktop/src/main/wecomGroupNotificationCore.js';
import { decryptOsCryptPayload, deriveLinuxOsCryptKey, encryptOsCryptPayload } from '../../credentials/oscrypt.mjs';
import { createCredentialStore } from '../../credentials/store.mjs';
import { createHostDocumentRegistry, getHostDocumentLifetime } from '../../ipc/document-lifetime.js';
import { createImRegionalReadRuntime, type ImRegionalReadPorts } from './imRegionalReadRuntime.js';

const webhook = 'wecom-group-webhook-url';
const enabled = 'wecom-group-notification-enabled';
const synthetic = (key: string) => 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=fixture-only-' + key;
const empty = { configured: false, enabled: false };
const denied = /Regional notification state unavailable/;

function fingerprint(root: string) {
  return ['', ...fs.readdirSync(root, { recursive: true, encoding: 'utf8' }).sort()].map(name => {
    const file = path.join(root, name);
    const s = fs.lstatSync(file, { bigint: true });
    const digest = s.isFile() ? createHash('sha256').update(fs.readFileSync(file)).digest('hex') : null;
    return [name, s.dev, s.ino, s.ctimeNs, s.mtimeNs, digest];
  });
}

async function fixture(t: TestContext, options: { wrongKey?: boolean; legacyLease?: boolean; fresh?: boolean } = {}) {
  const profile = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'regional-read-')));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  configureUserDataDir(profile);
  const owner = { dataOwnerId: 'account/alpha', ownerGeneration: 8 };
  const storage = path.join(profile, 'safe-storage');
  if (!options.fresh) fs.mkdirSync(storage);
  const state = { owner, held: false, released: false, boundary: false, transferred: true, stream: true, realm: 'cn',
    hook: undefined as (() => void) | undefined, reads: 0 };
  const codec = (secret: string) => {
    const key = deriveLinuxOsCryptKey(secret);
    return { encrypt: (s: string) => encryptOsCryptPayload(s, key), decrypt: (s: string) => decryptOsCryptPayload(s, key) };
  };
  const desktopCodec = codec('test-only');
  const hostCodec = codec(options.wrongKey ? 'other-test-key' : 'test-only');
  const credentials = await createCredentialStore({ userDataDir: profile, codec: {
    encrypt: hostCodec.encrypt,
    decrypt(cipher) {
      state.reads++;
      const hook = state.hook;
      state.hook = undefined;
      hook?.();
      return hostCodec.decrypt(cipher);
    },
  } });
  const store = (adapter: typeof desktopCodec) => createOwnerScopedImSecretStore({
    userDataDir: () => profile, ownerStorageKey: () => dataOwnerStorageKey(owner.dataOwnerId),
    isAvailable: () => true, encrypt: adapter.encrypt, decrypt: adapter.decrypt,
  });
  const desktop = store(desktopCodec);
  const service = new WecomGroupNotificationCore(async () => Response.json({ errcode: 0 }), desktop.secrets);
  const delivery = () => { if (state.released) throw Error('released'); };
  const lease = { profile, assertCurrent() { delivery(); if (state.held) throw Error('held'); },
    assertDeliveryCurrent: options.legacyLease ? undefined : delivery };
  const ports: ImRegionalReadPorts = {
    partition: { profile, credentials, owner, realm: 'cn', assertCurrent() { if (!state.transferred) throw Error('handover incomplete'); } },
    admission: () => lease, readOwnerStamp: () => state.owner, readRealm: () => state.realm,
    isOwnerBoundaryPending: () => state.boundary,
  };
  const docs = createHostDocumentRegistry();
  const scope = { instance: 'host', document: randomUUID(), owner };
  const ticket = docs.control(scope, 'open', Date.now(), undefined, undefined);
  const retire = () => docs.control(scope, 'retire', null, null, null);
  t.after(() => { retire(); });
  const abort = new AbortController();
  const checks: Array<() => boolean> = [];
  const ctx: HostIpcHandlerContext = {
    owner, callerDocument: scope.document, caller: 'local', signal: abort.signal,
    assertCallerAuthorized() { getHostDocumentLifetime(ctx); }, registerReplyCheck: check => checks.push(check),
  };
  docs.bind(ctx, scope, ticket, () => state.stream, false, []);
  const runtime = createImRegionalReadRuntime(ports);
  const read = () => runtime.getState(ctx);
  const stable = () => {
    const before = fingerprint(profile);
    try { return read(); } finally { assert.deepEqual(fingerprint(profile), before); }
  };
  const file = (name: string) => desktop.scopedSecretPath(name)!;
  const write = (name: string, text: string) => assert.ok(desktop.secrets.write(name, text));
  return { ctx, profile, storage, service, desktop, desktopCodec, state, ports, abort, retire, read, stable,
    file, write, rollback: store(credentials), valid: () => checks.length > 0 && checks.every(check => check()),
    lastReply: () => checks.at(-1), unbound: () => runtime.getState({ ...ctx }) };
}

test('Desktop and Host read the same owner envelope and return only the masked projection', async t => {
  const f = await fixture(t);
  assert.deepEqual(f.stable(), empty);
  await f.service.saveAndTest(synthetic('1234'), 'offline');
  const file = f.file(webhook);
  assert.equal(file, path.join(f.storage, 'im_owner_' + dataOwnerStorageKey('account/alpha') + '_' + webhook + '.enc'));
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).version, 2);
  assert.deepEqual(f.stable(), { configured: true, enabled: true, maskedKey: '••••1234' });
  f.service.setEnabled(false);
  assert.deepEqual(f.stable(), f.service.getState());
  assert.ok(f.rollback.secrets.write(webhook, synthetic('5678')));
  assert.ok(f.rollback.secrets.write(enabled, 'true'));
  assert.deepEqual(f.service.getState(), { configured: true, enabled: true, maskedKey: '••••5678' });
  assert.deepEqual(f.stable(), f.service.getState());
  if (process.env.CINDY_TEST_SLOW_FS === '1') {
    const slow = Reflect.get(globalThis, Symbol.for('cindy.testSlowFs'));
    assert.ok(slow.first.some((n: number) => n > 0));
    t.diagnostic('slow fs seed=' + slow.seed + ' max observed ms=' + Math.max(...slow.first));
  }
});

test('same-owner hold allows masked reads while the IM account boundary is inactive', async t => {
  const f = await fixture(t);
  await f.service.saveAndTest(synthetic('1234'), 'offline');
  f.state.held = true;
  deactivateImAccountBoundary();
  try {
    assert.deepEqual(f.stable(), { configured: true, enabled: true, maskedKey: '••••1234' });
    assert.equal(f.valid(), true);
  } finally {
    activateImAccountBoundary();
  }
});

test('first save pins newly created safe-storage and rejects later replacement', async t => {
  const f = await fixture(t, { fresh: true });
  assert.deepEqual(f.stable(), empty);
  const emptyReply = f.lastReply();
  assert.equal(fs.existsSync(f.storage), false);
  const other = path.join(f.profile, 'other');
  fs.mkdirSync(other);
  fs.symlinkSync(other, f.storage, 'junction');
  assert.throws(f.stable, denied);
  fs.unlinkSync(f.storage);
  await f.service.saveAndTest(synthetic('5678'), 'offline');
  assert.deepEqual(f.stable(), { configured: true, enabled: true, maskedKey: '••••5678' });
  assert.equal(emptyReply?.(), false);
  const configuredReply = f.lastReply();
  assert.equal(configuredReply?.(), true);
  fs.renameSync(f.storage, f.storage + '-original');
  fs.mkdirSync(f.storage);
  assert.throws(f.stable, denied);
  assert.equal(configuredReply?.(), false);
});

test('legacy ciphertext and interrupted first save or disabled reconfiguration keep Desktop semantics', async t => {
  const f = await fixture(t);
  const raw = (name: string, value: string) => fs.writeFileSync(f.file(name), f.desktopCodec.encrypt(value));
  raw(webhook, synthetic('1111'));
  assert.deepEqual(f.stable(), { configured: true, enabled: true, maskedKey: '••••1111' });
  raw(enabled, 'false');
  assert.deepEqual(f.stable(), f.service.getState());
  f.write(webhook, JSON.stringify({ version: 1, previous: synthetic('1111'), marker: 'false', next: synthetic('2222') }));
  assert.deepEqual(f.stable(), { configured: true, enabled: false, maskedKey: '••••1111' });
  f.write(enabled, 'true');
  assert.deepEqual(f.stable(), { configured: true, enabled: true, maskedKey: '••••2222' });
  f.desktop.removeStrict(enabled);
  assert.throws(f.stable, denied);
  f.write(webhook, JSON.stringify({ version: 1, previous: null, marker: null, next: synthetic('3333') }));
  assert.deepEqual(f.stable(), empty);
});

for (const failure of ['key', 'envelope', 'cipher', 'unreadable', 'backup', 'both', 'legacy', 'orphan', 'invalid', 'marker', 'missing-codec', 'unreadable-codec', 'link']) {
  test('rejects without repairing or claiming ' + failure, async t => {
    const f = await fixture(t, { wrongKey: failure === 'key' });
    if (failure !== 'orphan') f.write(webhook, failure === 'invalid' ? 'invalid' : synthetic('0000'));
    const file = f.file(webhook);
    if (failure === 'orphan' || failure === 'marker') f.write(enabled, failure === 'marker' ? 'yes' : 'true');
    if (failure.endsWith('-codec')) f.state.hook = () => {
      throw Object.assign(Error('private details'), { code: failure === 'missing-codec' ? 'ENOENT' : 'EIO' });
    };
    if (failure === 'link') fs.linkSync(file, file + '.alias');
    if (failure === 'envelope') fs.writeFileSync(file, '{"version":2}');
    if (failure === 'cipher') fs.writeFileSync(file, Buffer.from('v10-invalid').toString('base64'));
    if (failure === 'unreadable') { fs.unlinkSync(file); fs.mkdirSync(file); }
    if (failure === 'backup') fs.renameSync(file, file + '.bak');
    if (failure === 'both') fs.copyFileSync(file, file + '.bak');
    if (failure === 'legacy') fs.renameSync(file, path.join(f.storage, webhook + '.enc'));
    assert.throws(f.stable, denied);
  });
}

for (const change of ['owner', 'realm', 'boundary', 'handover', 'release', 'navigation', 'abort', 'stream', 'legacy hold', 'hold']) {
  test('revalidates at decryption and at final delivery after ' + change, async t => {
    const f = await fixture(t, { legacyLease: change === 'legacy hold' });
    f.write(webhook, synthetic('1111'));
    const expected = f.stable();
    assert.equal(f.valid(), true);
    f.write(webhook, synthetic('2222'));
    f.state.hook = () => {
      if (change === 'owner') f.state.owner = { ...f.state.owner, ownerGeneration: 9 };
      if (change === 'realm') f.state.realm = 'global';
      if (change === 'handover') f.state.transferred = false;
      if (change === 'boundary') f.state.boundary = true;
      if (change === 'release') f.state.released = true;
      if (change === 'navigation') f.retire();
      if (change === 'abort') f.abort.abort();
      if (change === 'stream') f.state.stream = false;
      if (change.endsWith('hold')) f.state.held = true;
    };
    if (change === 'hold') assert.deepEqual(f.stable(), { ...expected, maskedKey: '••••2222' });
    else assert.throws(f.stable, denied);
    assert.equal(f.valid(), change === 'hold');
  });
}

test('rejects a forged request, another owner, a retired profile and a substituted safe-storage', async t => {
  const f = await fixture(t);
  f.write(webhook, synthetic('1111'));
  assert.throws(f.unbound, denied);
  const original = f.state.owner;
  f.state.owner = { ...original, dataOwnerId: 'other' };
  assert.throws(f.stable, denied);
  f.state.owner = original;
  const target = path.join(f.profile, 'new');
  fs.mkdirSync(target);
  configureUserDataDir(target);
  assert.throws(f.stable, denied);
  configureUserDataDir(f.profile);
  fs.renameSync(f.storage, f.storage + '-old');
  fs.mkdirSync(f.storage);
  assert.throws(f.stable, denied);
  assert.equal(f.state.reads, 0);
});

test('an old-only profile requires a verified transfer before reporting missing settings', async t => {
  const f = await fixture(t);
  f.write(webhook, synthetic('old1'));
  const target = path.join(f.profile, 'target');
  fs.mkdirSync(target);
  configureUserDataDir(target);
  f.ports.partition.profile = target;
  const lease = { ...f.ports.admission()!, profile: target };
  f.state.transferred = false;
  const before = fingerprint(f.profile);
  const runtime = createImRegionalReadRuntime({ ...f.ports, admission: () => lease });
  assert.throws(() => runtime.getState(f.ctx), denied);
  assert.deepEqual(fingerprint(f.profile), before);
  assert.equal(f.state.reads, 0);
});

for (const event of ['url', 'flag', 'backup', 'directory']) {
  test('rejects a torn snapshot during decryption without reverting the other writer: ' + event, async t => {
    const f = await fixture(t);
    f.write(webhook, synthetic('1111'));
    f.write(enabled, 'true');
    let expected: ReturnType<typeof fingerprint> | undefined;
    f.state.hook = () => {
      if (event === 'directory') {
        fs.renameSync(f.storage, f.storage + '-moved');
        fs.mkdirSync(f.storage);
      } else if (event === 'backup') fs.renameSync(f.file(enabled), f.file(enabled) + '.bak');
      else if (event === 'flag') f.write(enabled, 'false');
      else f.write(webhook, synthetic('2222'));
      expected = fingerprint(f.profile);
    };
    assert.throws(f.read, denied);
    assert.ok(expected);
    assert.deepEqual(fingerprint(f.profile), expected);
  });
}
