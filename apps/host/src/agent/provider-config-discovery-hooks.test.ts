import '../boot-settings.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { commitVolatileAppSession } from '../../../desktop/src/main/appSessionState.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import * as schema from '../../../desktop/src/main/localDb/schema.js';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { createCredentialStore } from '../credentials/store.mjs';
import { createHostProviderConfig } from './provider-config.js';

const OWNER = 'discovery-hooks-owner';

async function world(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'discovery-hooks-'));
  configureUserDataDir(root);
  commitVolatileAppSession('cloud', OWNER, true);
  const handle = new Database(':memory:');
  const client = createDbClientForHandle({ db: handle, drizzle: drizzle(handle, { schema }) });
  setCurrentDbClient(client, OWNER);
  const codec = { encrypt: (value: string) => Buffer.from(value).toString('base64'), decrypt: (value: string) => Buffer.from(value, 'base64').toString() };
  const credentials = await createCredentialStore({ userDataDir: root, codec });
  const config = createHostProviderConfig({ profileDir: root, ownerId: OWNER, openExternal: async () => { throw new Error('unexpected browser'); }, credentials });
  const calls: string[] = [];
  t.mock.method(config.mediaModelDiscovery, 'credentialChanged', () => { calls.push('media.credentialChanged'); });
  t.mock.method(config.mediaModelDiscovery, 'xaiAccountChanged', (options: { clear: boolean }) => { calls.push(`media.xaiAccountChanged(${options.clear})`); });
  t.mock.method(config.xaiModelDiscovery, 'accountChanged', (options: { clear: boolean }) => { calls.push(`xai.accountChanged(${options.clear})`); });
  t.after(async () => {
    await config.close();
    clearCurrentDbClient(client);
    handle.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { config, calls };
}

test('saving or removing the images API key tells the Host media discovery to refresh', async t => {
  const { config, calls } = await world(t);
  const writer = config.builtinApiKeyWriter(OWNER);
  writer.store('openai-images', 'sk-images', () => {});
  writer.remove('openai-images', () => {});
  assert.deepEqual(calls, ['media.credentialChanged', 'media.credentialChanged']);
});

const login = (identity: string | null, token: string) => JSON.stringify({ ...(identity === null ? {} : { identity }), access_token: token, refresh_token: 'rt-' + token, expires_at: Date.now() + 3_600_000, obtained_at: Date.now() });
const changed = (clear: boolean) => [`xai.accountChanged(${clear})`, `media.xaiAccountChanged(${clear})`];

test('a different Grok account or a sign-out clears and refreshes, a renewal of the same known account does nothing', async t => {
  const { config, calls } = await world(t);
  config.builtinStore.set('xai', login('a@example.invalid', 'one'));
  assert.deepEqual(calls, changed(true));
  calls.length = 0;
  config.builtinStore.set('xai', login('a@example.invalid', 'two'));
  assert.deepEqual(calls, []);
  config.builtinStore.set('xai', login('b@example.invalid', 'three'));
  assert.deepEqual(calls, changed(true));
  calls.length = 0;
  config.builtinStore.remove('xai');
  assert.deepEqual(calls, changed(true));
});

test('a Grok login without an account identity refreshes on every write but never clears the lists', async t => {
  const { config, calls } = await world(t);
  config.builtinStore.set('xai', login('a@example.invalid', 'one'));
  calls.length = 0;
  config.builtinStore.set('xai', login(null, 'two'));
  assert.deepEqual(calls, changed(false));
  calls.length = 0;
  config.builtinStore.set('xai', login(null, 'three'));
  assert.deepEqual(calls, changed(false));
});

test('approving the native Grok sign-in or sign-out does not touch the Host lists before the credential is stored', async t => {
  const { config, calls } = await world(t);
  config.onNativeOAuthCommitted('maker:xai-oauth:login');
  config.onNativeOAuthCommitted('maker:xai-oauth:logout');
  assert.deepEqual(calls, []);
});
