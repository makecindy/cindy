import assert from 'node:assert/strict';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { WecomGroupNotificationCore } from '../../../../desktop/src/main/wecomGroupNotificationCore.js';
import { dataOwnerStorageKey } from '../../../../desktop/src/main/dataOwnerPath.js';
import { activateImAccountBoundary, deactivateImAccountBoundary } from '../../../../desktop/src/main/im/accountBoundary.js';
import { createOwnerScopedImSecretStore } from '../../../../desktop/src/main/im/ownerScopedSecretStore.js';
import { createCredentialStore } from '../../credentials/store.mjs';
import { admitHostProfile } from '../handover-admission.js';
import { createImRegionalNotification } from './imRegionalNotification.js';

const webhook = 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=invalid-fixture-only';
const url = 'wecom-group-webhook-url', flag = 'wecom-group-notification-enabled';
const save = 'wecomGroupNotification:save-and-test', send = 'wecomGroupNotification:test';
function codec() {
  const key = randomBytes(32);
  return {
    encrypt(value: string) {
      const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', key, iv);
      return Buffer.concat([iv, cipher.update(value), cipher.final(), cipher.getAuthTag()]).toString('base64');
    },
    decrypt(value: string) {
      const b = Buffer.from(value, 'base64'), cipher = createDecipheriv('aes-256-gcm', key, b.subarray(0, 12));
      cipher.setAuthTag(b.subarray(-16));
      return Buffer.concat([cipher.update(b.subarray(12, -16)), cipher.final()]).toString();
    },
  };
}
async function setup(t: TestContext, empty = false) {
  const temp = fs.mkdtempSync(join(fs.realpathSync.native(tmpdir()), 'wc-'));
  const profile = join(temp, 'CindyHost', process.env.CINDY_HOST_REGION || 'global');
  const source = join(temp, 'source'), old = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = temp;
  fs.mkdirSync(profile, { recursive: true });
  fs.mkdirSync(source);
  const state = { held: false, hold: 0, current: true, sends: 0, before() {}, after() {} };
  const occupancy = await admitHostProfile(profile, temp, {
    target: profile, importSource: source, assertCurrent() {},
    verifyRetirement: async root => ({ profile: root, inventory: 'complete', writerPids: [],
      telegram: 'closed', discord: 'unused', feishu: 'closed' }),
  }, () => state.held);
  const owner = 'fixture-owner', ownerKey = dataOwnerStorageKey(owner), crypto = codec();
  const desktop = createOwnerScopedImSecretStore({ userDataDir: () => profile, ownerStorageKey: () => ownerKey,
    isAvailable: () => true, ...crypto });
  const controller = new AbortController();
  const delivery = () => { if (!state.current) throw Error('owner retired'); };
  const ports = {
    owner, ownerKey, profile, desktopProfile: profile, assertPartitionCurrent: delivery,
    credentials: await createCredentialStore({ userDataDir: profile, codec: crypto }),
    holdGeneration: () => state.hold, admission: () => occupancy.admission!,
    capture: () => ({ owner, holdGeneration: state.hold, signal: controller.signal, assertCurrent: delivery, assertDelivery: delivery }),
    async fetch(_input: string, init: RequestInit, check: () => void) {
      assert.ok(init.signal);
      await state.before();
      check();
      state.sends++;
      await state.after();
      return Response.json({ errcode: 0 });
    },
  };
  if (!empty) fs.mkdirSync(join(profile, 'safe-storage'), { recursive: true });
  const runtime = createImRegionalNotification(ports);
  t.after(async () => {
    await runtime.retire();
    occupancy.release();
    if (old === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = old;
    fs.rmSync(temp, { recursive: true, force: true });
  });
  runtime.start();
  return { runtime, ports, desktop, file: desktop.scopedSecretPath(url)!, state, source, controller, crypto };
}

test('reads the exact Desktop partition without repair and round-trips a disabled legacy pair', async t => {
  const { runtime, ports, desktop, file, source, crypto } = await setup(t, true);
  assert.equal(runtime.readState().configured, false);
  const dir = join(ports.profile, 'safe-storage');
  assert.ok(!fs.existsSync(dir));
  assert.throws(() => createImRegionalNotification(ports).start());
  await runtime.retire();
  assert.throws(() => createImRegionalNotification({ ...ports, desktopProfile: source }).start());
  assert.throws(() => createImRegionalNotification({ ...ports, ownerKey: dataOwnerStorageKey('other') }).start());
  fs.mkdirSync(dir);
  const legacy = join(dir, url + '.enc');
  fs.writeFileSync(legacy, crypto.encrypt(webhook));
  const unclaimed = createImRegionalNotification(ports);
  unclaimed.start();
  assert.throws(() => unclaimed.readState());
  assert.ok(fs.existsSync(legacy) && !fs.existsSync(file));
  await unclaimed.retire();
  fs.renameSync(legacy, file);
  fs.writeFileSync(desktop.scopedSecretPath(flag)!, crypto.encrypt('false'));
  const wrong = createImRegionalNotification({ ...ports, credentials: codec() });
  wrong.start();
  assert.throws(() => wrong.readState());
  await wrong.retire();
  const next = createImRegionalNotification(ports);
  next.start();
  t.after(() => next.retire());
  const bytes = fs.readFileSync(file);
  assert.deepEqual(next.readState(), { configured: true, enabled: false, maskedKey: '••••only' });
  assert.deepEqual(fs.readFileSync(file), bytes);
  fs.renameSync(file, file + '.bak');
  assert.throws(() => next.readState());
  assert.ok(!fs.existsSync(file));
  fs.renameSync(file + '.bak', file);
  await next.invoke(save, [webhook, 'fixture'], 'new');
  const reopened = new WecomGroupNotificationCore(async () => { throw Error('unexpected outbound'); }, desktop.secrets);
  assert.deepEqual(reopened.getState(), { configured: true, enabled: true, maskedKey: '••••only' });
  assert.equal(desktop.secrets.read(flag), 'true');
  fs.writeFileSync(file, '{');
  assert.throws(() => next.readState());
  fs.renameSync(dir, dir + '-retired');
  assert.throws(() => createImRegionalNotification({ ...ports, desktopProfile: source }).start());
  assert.throws(() => createImRegionalNotification({ ...ports, ownerKey: dataOwnerStorageKey('other') }).start());
  fs.mkdirSync(dir);
  assert.throws(() => next.readState());
});

test('holds gate writes but not completed receipts, independently of Telegram', async t => {
  const { runtime, state, desktop } = await setup(t);
  deactivateImAccountBoundary();
  try {
    await runtime.invoke(save, [webhook, 'fixture'], 'save');
    await runtime.publishMarkdown('a'.repeat(4001));
    state.after = () => { state.held = true; state.hold++; };
    assert.deepEqual(await runtime.invoke(send, ['fixture'], 'test'), { ok: true });
    await assert.rejects(runtime.invoke('wecomGroupNotification:clear', []));
    assert.equal(desktop.secrets.read(flag), 'true');
    assert.equal(state.sends, 4);
    await runtime.retire();
  } finally { activateImAccountBoundary(); }
  await assert.rejects(runtime.publishMarkdown('stale'));
});

test('revokes after resolution, between chunks and before queued work', async t => {
  const { runtime, state, desktop } = await setup(t);
  desktop.secrets.write(url, webhook);
  state.before = () => { state.hold++; };
  await assert.rejects(runtime.publishMarkdown('stale'));
  assert.equal(state.sends, 0);
  state.before = () => {};
  state.after = () => { state.hold++; };
  const results = await Promise.allSettled([runtime.publishMarkdown('a'.repeat(4001)), runtime.publishMarkdown('queued')]);
  assert.deepEqual(results.map(r => r.status), ['rejected', 'rejected']);
  assert.equal(state.sends, 1);
});

test('never repeats a lost test and rejects a changed on-disk generation', async t => {
  const { runtime, state, desktop } = await setup(t);
  desktop.secrets.write(url, webhook);
  state.after = () => { throw Error('lost'); };
  await assert.rejects(runtime.invoke(send, ['fixture'], 'id'), /lost/);
  assert.deepEqual(await runtime.invoke(send, ['fixture'], 'id'), { status: 'unknown', state: runtime.readState() });
  assert.equal(state.sends, 1);
  state.after = () => { desktop.secrets.write(url, webhook); };
  await assert.rejects(runtime.invoke(save, [webhook, 'fixture'], 'replace'));
  assert.equal(desktop.secrets.read(flag), null);
});

test('checks original account at atomic replacement and after acknowledgement', async t => {
  const { runtime, state, file, desktop } = await setup(t);
  const write = fs.writeFileSync;
  t.mock.method(fs, 'writeFileSync', (...args: Parameters<typeof write>) => {
    write(...args);
    if (typeof args[0] === 'number') state.current = false;
  });
  await assert.rejects(runtime.invoke(save, [webhook, 'fixture'], 'replace'));
  assert.equal(state.current, false);
  assert.ok(!fs.existsSync(file));
  t.mock.restoreAll();
  state.current = true;
  desktop.secrets.write(url, webhook);
  state.after = () => { state.current = false; };
  await assert.rejects(runtime.invoke(send, ['fixture'], 'test'));
});

test('a backup appearing between the two reads is never repaired into the live partition', async t => {
  const { runtime, desktop, file } = await setup(t);
  desktop.secrets.write(url, webhook);
  const read = fs.readFileSync;
  let moved = false;
  t.mock.method(fs, 'readFileSync', (...args: Parameters<typeof read>) => {
    if (args[0] === file && !moved) {
      moved = true;
      fs.renameSync(file, file + '.bak');
    }
    return read(...args);
  });
  assert.throws(() => runtime.readState());
  assert.ok(fs.existsSync(file + '.bak'));
  assert.ok(!fs.existsSync(file));
});

test('keeps a committed preference receipt through hold and rejects stale revisions', async t => {
  const { runtime, desktop, state } = await setup(t);
  desktop.secrets.write(url, webhook);
  const expectedRevision = runtime.inspectEnabledPreference().revision!;
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (...args: Parameters<typeof rename>) => {
    rename(...args);
    if (args[1] === desktop.scopedSecretPath(flag)) { state.held = true; state.hold++; }
  });
  const result = runtime.commitEnabledPreference(false, { expectedRevision });
  assert.ok(state.held);
  assert.equal(result.value.enabled, false);
  await assert.rejects(runtime.publishMarkdown('blocked'));
  state.held = false;
  assert.throws(() => runtime.commitEnabledPreference(true, { expectedRevision }));
  assert.equal(desktop.secrets.read(flag), 'false');
  assert.equal(state.sends, 0);
});

test('retirement drains in-flight messages before admitting the successor', async t => {
  const { runtime, desktop, state, ports } = await setup(t);
  desktop.secrets.write(url, webhook);
  const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  state.after = () => { entered.resolve(); return resume.promise; };
  const sending = runtime.publishMarkdown('a'.repeat(4001));
  await entered.promise;
  const retired = runtime.retire();
  const successor = createImRegionalNotification(ports);
  assert.throws(() => successor.start());
  resume.resolve();
  await assert.rejects(sending);
  await retired;
  successor.start();
  await successor.retire();
  assert.equal(state.sends, 1);
});

test('rejects a new lease on an old instance and never retries an aborted save', async t => {
  const { runtime, desktop, state, ports, controller } = await setup(t);
  const admission = ports.admission;
  const successor = { ...admission() };
  ports.admission = () => successor;
  await assert.rejects(runtime.invoke(save, [webhook, 'fixture'], 'wrong-lease'));
  assert.equal(state.sends, 0);
  ports.admission = admission;
  state.after = () => controller.abort();
  await assert.rejects(runtime.invoke(save, [webhook, 'fixture'], 'cancelled'));
  await assert.rejects(runtime.invoke(save, [webhook, 'fixture'], 'cancelled'));
  assert.equal(state.sends, 1);
  assert.equal(desktop.secrets.read(url), null);
  assert.equal(desktop.secrets.read(flag), null);
});

test('allows read-only queries during hold while keeping writes and revoked reads blocked', async t => {
  const { runtime, ports, desktop, state } = await setup(t);
  desktop.secrets.write(url, webhook);
  desktop.secrets.write(flag, 'true');
  const expectedRevision = runtime.inspectEnabledPreference().revision!;
  state.held = true;
  state.hold++;
  const expected = { configured: true, enabled: true, maskedKey: '••••only' };
  assert.deepEqual(runtime.readState(), expected);
  assert.deepEqual(await runtime.invoke('wecomGroupNotification:get-state', []), expected);
  const preference = runtime.inspectEnabledPreference();
  assert.equal(preference.status, 'ready');
  assert.deepEqual(preference.value, { enabled: true });
  await assert.rejects(runtime.invoke('wecomGroupNotification:clear', []));
  await assert.rejects(runtime.invoke('wecomGroupNotification:set-enabled', [false]));
  assert.throws(() => runtime.commitEnabledPreference(false, { expectedRevision }));
  await assert.rejects(runtime.publishMarkdown('blocked'));
  state.current = false;
  assert.throws(() => runtime.readState());
  assert.throws(() => runtime.inspectEnabledPreference());
  await assert.rejects(runtime.invoke('wecomGroupNotification:get-state', []));
  await runtime.retire();
  state.current = true;
  state.held = false;
  const currentLease = ports.admission()!;
  const legacyLease = { profile: currentLease.profile, assertCurrent: () => currentLease.assertCurrent() };
  const legacy = createImRegionalNotification({ ...ports, admission: () => legacyLease });
  legacy.start();
  t.after(() => legacy.retire());
  state.held = true;
  state.hold++;
  assert.throws(() => legacy.readState());
  assert.throws(() => legacy.inspectEnabledPreference());
  await assert.rejects(legacy.invoke('wecomGroupNotification:get-state', []));
});

test('clears corrupt, undecryptable and invalid configs while blocking hold and unclaimed files', async t => {
  const { runtime, ports, desktop, file, state } = await setup(t);
  const flagFile = desktop.scopedSecretPath(flag)!;
  desktop.secrets.write(url, webhook);
  desktop.secrets.write(flag, 'false');
  fs.writeFileSync(file, '{');
  assert.throws(() => runtime.readState());
  assert.deepEqual(runtime.inspectEnabledPreference(), { status: 'unreadable', revision: null });
  state.held = true;
  state.hold++;
  await assert.rejects(runtime.invoke('wecomGroupNotification:clear', []));
  assert.ok(fs.existsSync(file) && fs.existsSync(flagFile));
  state.held = false;
  assert.deepEqual(await runtime.invoke('wecomGroupNotification:clear', []), { configured: false, enabled: false });
  assert.ok(!fs.existsSync(file) && !fs.existsSync(flagFile));
  assert.deepEqual(runtime.readState(), { configured: false, enabled: false });
  desktop.secrets.write(url, 'https://example.com/not-wecom');
  desktop.secrets.write(flag, 'false');
  assert.throws(() => runtime.readState());
  assert.deepEqual(runtime.inspectEnabledPreference(), { status: 'unreadable', revision: null });
  await assert.rejects(runtime.invoke(save, [webhook, 'fixture'], 'corrupt-save'));
  assert.equal(state.sends, 0);
  assert.deepEqual(await runtime.invoke('wecomGroupNotification:clear', []), { configured: false, enabled: false });
  assert.deepEqual(runtime.readState(), { configured: false, enabled: false });
  desktop.secrets.write(url, webhook);
  desktop.secrets.write(flag, 'true');
  await runtime.retire();
  const wrong = createImRegionalNotification({ ...ports, credentials: codec() });
  wrong.start();
  t.after(() => wrong.retire());
  assert.throws(() => wrong.readState());
  assert.deepEqual(wrong.inspectEnabledPreference(), { status: 'unreadable', revision: null });
  assert.deepEqual(await wrong.invoke('wecomGroupNotification:clear', []), { configured: false, enabled: false });
  assert.ok(!fs.existsSync(file) && !fs.existsSync(flagFile));
  assert.deepEqual(wrong.readState(), { configured: false, enabled: false });
  const legacy = join(ports.profile, 'safe-storage', url + '.enc');
  fs.writeFileSync(legacy, 'legacy');
  await assert.rejects(wrong.invoke('wecomGroupNotification:clear', []));
  assert.ok(fs.existsSync(legacy));
});
