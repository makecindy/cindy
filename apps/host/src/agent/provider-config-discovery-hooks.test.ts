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
  for (const name of ['credentialChanged', 'xaiAccountSignedOut', 'xaiAccountSignedIn'] as const) {
    t.mock.method(config.mediaModelDiscovery, name, () => { calls.push('media.' + name); });
  }
  for (const name of ['accountSignedOut', 'accountSignedIn'] as const) {
    t.mock.method(config.xaiModelDiscovery, name, () => { calls.push('xai.' + name); });
  }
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

test('signing out of the Grok account clears the Host chat and media lists, and signing in clears them and refreshes', async t => {
  const { config, calls } = await world(t);
  config.onNativeOAuthCommitted('maker:xai-oauth:logout');
  assert.deepEqual(calls, ['xai.accountSignedOut', 'media.xaiAccountSignedOut']);
  calls.length = 0;
  config.onNativeOAuthCommitted('maker:xai-oauth:login');
  assert.deepEqual(calls, ['xai.accountSignedOut', 'media.xaiAccountSignedOut', 'xai.accountSignedIn', 'media.xaiAccountSignedIn']);
});
