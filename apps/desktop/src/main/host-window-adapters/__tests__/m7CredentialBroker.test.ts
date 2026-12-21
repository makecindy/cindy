import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ownerStoragePrefix } from '../../secrets/providerSecretOwnerKey.js';
import { createDesktopVault } from '../m7CredentialBroker.js';
import type { ProviderOperation } from '../m7ProviderPartition.js';
import { expect, it, onTestFinished } from 'vitest';
import { createNativeOAuthCommands, type CredentialLease } from '../../stage5CredentialsCore.js';

it.each(['login', 'logout'] as const)('Claude %s delivers a completed change across hold', async action => {
  let held = false, bound = action === 'logout';
  const lease = {
    caller: 'window', document: {}, signal: new AbortController().signal,
    assertCurrent() { if (held) throw new Error('HOLD_ADVANCED'); },
    assertDelivery() { this.signal.throwIfAborted(); },
  } satisfies CredentialLease;
  const native = createNativeOAuthCommands({
    async login(_provider, context) { context.assertCurrent(); return { ok: true }; },
    authorized: () => bound,
    effect(_provider, effect, context) {
      context.assertCurrent();
      if (effect === 'bind') bound = true;
      if (effect === 'unbind') bound = false;
      if (effect === (action === 'login' ? 'syncUsage' : 'clearModels')) held = true;
    },
  });
  const result = await native[action]('claude', lease);
  expect(held).toBe(true);
  expect(result.authorized).toBe(action === 'login');
});

function vault() {
  const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'm7-vault-'));
  const key = 'mcp_token_example';
  const file = path.join(root, 'safe-storage', ownerStoragePrefix('first') + key + '.enc');
  const controller = new AbortController();
  const status = { held: false, valid: true, prepared: false, cancelled: 0, finalized: 0, notified: 0,
    available: true, backend: 'test', prepare: () => {}, finalize: () => {} };
  const document = {};
  function assertDelivery() {
    controller.signal.throwIfAborted();
    if (!status.valid) throw new Error('retired');
  }
  const scope: ProviderOperation = {
    target: { document, senderId: 1, owner: 'first', ownerGeneration: 1, partition: {}, profile: root, bindingGeneration: 1 },
    holdGeneration: 0, admission: {}, caller: 'window', document, signal: controller.signal,
    assertCurrent() { assertDelivery(); if (status.held) throw new Error('held'); }, assertDelivery,
  };
  const secret = randomBytes(32);
  function encryptString(value: string) {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', secret, iv);
    const bytes = Buffer.concat([cipher.update(value), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), bytes]);
  }
  function read() {
    const bytes = Buffer.from(fs.readFileSync(file, 'utf8'), 'base64');
    const cipher = createDecipheriv('aes-256-gcm', secret, bytes.subarray(0, 12));
    cipher.setAuthTag(bytes.subarray(12, 28));
    return Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]).toString();
  }
  const broker = createDesktopVault(root, { encryptString, getSelectedStorageBackend: () => status.backend,
    isEncryptionAvailable: () => status.available }, {
    async prepare(_k, check) { check(); status.prepared = true; status.prepare(); return { ok: true }; },
    async finalize(_k, check) {
      check(); status.prepared = false; status.finalized++; status.finalize(); return { ok: true };
    },
    cancel() { status.cancelled++; status.prepared = false; },
    readPreviousXd() { throw new Error('unexpected read'); },
    notifyXd() { status.notified++; },
  });
  const apply = (value: string | null, name = key) =>
    broker.execute(scope, broker.issue(scope, name, value).id, value === null ? 'remove' : 'store');
  return { read, key, file, scope, status, apply, broker, controller,
    dispose() { controller.abort(); fs.rmSync(root, { recursive: true, force: true }); } };
}

it.each(['store', 'remove'])('preserves the finalized %s receipt across hold without cancelling', async (action) => {
  const v = vault();
  onTestFinished(v.dispose);
  const remove = action === 'remove';
  if (remove) expect(await v.apply('before')).toBe(true);
  v.status.finalize = () => { v.status.held = true; };
  const result = await v.apply(remove ? null : 'after');
  if (remove) expect(fs.existsSync(v.file)).toBe(false);
  else expect(v.read()).toBe('after');
  expect(v.status.finalized).toBe(remove ? 2 : 1);
  expect(result).toEqual(remove ? { success: true } : true);
  expect(v.status.cancelled).toBe(0);
});

it('skips the XD notification after hold without cancelling the finalized delete', async () => {
  const v = vault();
  onTestFinished(v.dispose);
  v.status.finalize = () => { v.status.held = true; };
  expect(await v.apply(null, 'api_key')).toEqual({ success: true });
  expect(v.status.notified).toBe(0);
  expect(v.status.cancelled).toBe(0);
});

it('requires the original window, allowed key and encrypted backend, consuming each grant once', async () => {
  const v = vault();
  onTestFinished(v.dispose);
  expect(() => v.broker.issue(v.scope, 'api_key', 'sample')).toThrow();
  expect(() => v.broker.issue(v.scope, 'mcp_token_/bad', null)).toThrow();
  const { id } = v.broker.issue(v.scope, v.key, 'sample');
  await expect(v.broker.execute({ ...v.scope, target: { ...v.scope.target, document: {} } }, id, 'store')).rejects.toThrow();
  expect(await v.broker.execute(v.scope, id, 'store')).toBe(true);
  await expect(v.broker.execute(v.scope, id, 'store')).rejects.toThrow();
  v.status.available = false;
  expect(await v.apply('second')).toBe(false);
  v.status.available = true;
  v.status.backend = 'basic_text';
  expect(await v.apply('third')).toBe(false);
  expect(v.read()).toBe('sample');
});

it.each(['revoked', 'aborted', 'superseded'])('releases the prepared guard on %s without deleting a successor', async (mode) => {
  const v = vault();
  onTestFinished(v.dispose);
  await v.apply('before');
  v.status.prepare = () => {
    fs.renameSync(v.file, v.file + '.previous');
    fs.writeFileSync(v.file, 'successor');
    if (mode === 'revoked') v.status.valid = false;
    if (mode === 'aborted') v.controller.abort();
  };
  if (mode === 'superseded') expect(await v.apply(null)).toMatchObject({ success: false });
  else await expect(v.apply(null)).rejects.toThrow();
  expect(fs.readFileSync(v.file, 'utf8')).toBe('successor');
  expect(v.status.cancelled).toBe(1);
  expect(v.status.prepared).toBe(false);
});

it('checks published file identity again after finalize even across hold', async () => {
  const v = vault();
  onTestFinished(v.dispose);
  v.status.finalize = () => {
    fs.renameSync(v.file, v.file + '.old');
    fs.writeFileSync(v.file, 'successor');
    v.status.held = true;
  };
  expect(await v.apply('before')).toBe(false);
  expect(fs.readFileSync(v.file, 'utf8')).toBe('successor');
});
