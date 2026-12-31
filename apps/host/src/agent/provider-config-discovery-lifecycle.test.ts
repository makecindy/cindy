import '../boot-settings.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { commitVolatileAppSession } from '../../../desktop/src/main/appSessionState.js';
import { dataOwnerStorageKey } from '../../../desktop/src/main/dataOwnerPath.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import * as schema from '../../../desktop/src/main/localDb/schema.js';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { providerOAuthStorageKey, providerSecretStorageKey } from '../../../desktop/src/shared/providerSecrets.js';
import { createCredentialStore } from '../credentials/store.mjs';
import { hostOutbound } from '../outbound.mjs';
import { createHostProviderConfig } from './provider-config.js';

const settle = async (done: () => boolean, limitMs = 15_000) => {
  const end = Date.now() + limitMs;
  while (!done() && Date.now() < end) await new Promise(resolve => setImmediate(resolve));
};
const OWNER = 'discovery-lifecycle-owner';

async function world(t: TestContext, options: { savedImagesKey?: string } = {}) {
  const hold = { generation: 0, explode: false };
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'discovery-lifecycle-'));
  configureUserDataDir(root);
  commitVolatileAppSession('cloud', OWNER, true);
  const handle = new Database(':memory:');
  const client = createDbClientForHandle({ db: handle, drizzle: drizzle(handle, { schema }) });
  setCurrentDbClient(client, OWNER);
  const codec = { encrypt: (value: string) => Buffer.from(value).toString('base64'),
    decrypt: (value: string) => {
      const plain = Buffer.from(value, 'base64').toString();
      if (plain === 'unreadable-key') throw new Error('cannot decrypt');
      return plain;
    } };
  const credentials = await createCredentialStore({ userDataDir: root, codec });
  if (options.savedImagesKey) {
    credentials.write(`owner_${dataOwnerStorageKey(OWNER)}_${providerSecretStorageKey('openai-images')}`, options.savedImagesKey);
  }
  const requests: Array<{ url: string; authorization: string }> = [];
  t.mock.method(hostOutbound, 'outboundFetch', async (url: unknown, init?: { headers?: Record<string, string> }) => {
    requests.push({ url: String(url), authorization: String(init?.headers?.Authorization ?? '') });
    return Response.json({ data: [{ id: 'gpt-image-1' }] });
  });
  const state = { held: false };
  const config = createHostProviderConfig({ profileDir: root, ownerId: OWNER, openExternal: async () => { throw new Error('unexpected browser'); },
    credentials, isProfileHeld: () => state.held,
    profileHoldGeneration: () => { if (hold.explode) throw new Error('hold generation unavailable'); return hold.generation; } });
  t.after(async () => {
    await config.close();
    clearCurrentDbClient(client);
    handle.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const prefix = `owner_${dataOwnerStorageKey(OWNER)}_`;
  return { config, state, hold, requests, credentials, storageKey: `${prefix}${providerSecretStorageKey('xai')}`, extraKey: `${prefix}${providerOAuthStorageKey('grok-work')}`, imagesKey: `${prefix}${providerSecretStorageKey('openai-images')}` };
}

function spyOnGrokAndMedia(t: TestContext, config: Awaited<ReturnType<typeof world>>['config']) {
  const calls: string[] = [];
  t.mock.method(config.xaiModelDiscovery, 'resume', async () => { calls.push('xai.resume'); });
  t.mock.method(config.xaiModelDiscovery, 'pauseForHold', () => { calls.push('xai.pause'); });
  t.mock.method(config.mediaModelDiscovery, 'resume', () => { calls.push('media.resume'); });
  t.mock.method(config.mediaModelDiscovery, 'pauseForHold', () => { calls.push('media.pause'); });
  return calls;
}

test('a background restart with a saved images key and no client connected fetches the ChatGPT image models', async t => {
  const { config, requests } = await world(t, { savedImagesKey: 'sk-saved' });
  await config.nativeModelDiscovery.resume();
  await settle(() => requests.some(request => request.url.includes('api.openai.com')));
  assert.ok(requests.some(request => request.url.includes('api.openai.com') && request.authorization === 'Bearer sk-saved'));
});

test('the start-up resume also resumes the Grok and media discovery', async t => {
  const { config } = await world(t);
  const calls = spyOnGrokAndMedia(t, config);
  await config.nativeModelDiscovery.resume();
  assert.deepEqual(calls, ['xai.resume', 'media.resume']);
});

test('a hold pauses the Grok and media discovery, and they refresh again once the profile is writable', async t => {
  const { config, state } = await world(t);
  const calls = spyOnGrokAndMedia(t, config);
  state.held = true;
  config.nativeModelDiscovery.pauseForHold();
  assert.deepEqual(calls, ['xai.pause', 'media.pause']);
  calls.length = 0;
  state.held = false;
  await config.nativeModelDiscovery.onProfileWritable();
  assert.deepEqual(calls, ['xai.resume', 'media.resume']);
  calls.length = 0;
  await config.nativeModelDiscovery.onProfileWritable();
  assert.deepEqual(calls, []);
});

test('starting while the profile is held waits for the hold to end before refreshing Grok and media', async t => {
  const { config, state } = await world(t);
  const calls = spyOnGrokAndMedia(t, config);
  state.held = true;
  await config.nativeModelDiscovery.resume();
  assert.deepEqual(calls, []);
  state.held = false;
  await config.nativeModelDiscovery.onProfileWritable();
  assert.deepEqual(calls, ['xai.resume', 'media.resume']);
});

const grokLogin = (identity: string) => JSON.stringify({ identity, access_token: 'at-' + identity, refresh_token: 'rt-' + identity, expires_at: Date.now() + 3_600_000, obtained_at: Date.now() });

test('a Grok account that changed while the profile was held is cleared and fetched again once it is writable', async t => {
  const { config, state, credentials, storageKey } = await world(t);
  credentials.write(storageKey, grokLogin('a@example.invalid'));
  const calls = spyOnGrokAndMedia(t, config);
  t.mock.method(config.xaiModelDiscovery, 'accountChanged', (options: { clear: boolean }) => { calls.push(`xai.accountChanged(${options.clear})`); });
  t.mock.method(config.mediaModelDiscovery, 'xaiAccountChanged', (options: { clear: boolean }) => { calls.push(`media.xaiAccountChanged(${options.clear})`); });
  state.held = true;
  config.nativeModelDiscovery.pauseForHold();
  credentials.write(storageKey, grokLogin('b@example.invalid'));
  calls.length = 0;
  state.held = false;
  await config.nativeModelDiscovery.onProfileWritable();
  assert.deepEqual(calls, ['xai.accountChanged(true)', 'media.xaiAccountChanged(true)', 'xai.resume', 'media.resume']);
});

test('a Grok account that stayed the same during a hold is only refreshed once it is writable', async t => {
  const { config, state, credentials, storageKey } = await world(t);
  credentials.write(storageKey, grokLogin('a@example.invalid'));
  const calls = spyOnGrokAndMedia(t, config);
  state.held = true;
  config.nativeModelDiscovery.pauseForHold();
  credentials.write(storageKey, grokLogin('a@example.invalid'));
  calls.length = 0;
  state.held = false;
  await config.nativeModelDiscovery.onProfileWritable();
  assert.deepEqual(calls, ['xai.resume', 'media.resume']);
});

test('an unreadable saved images key does not break the start-up resume, and Grok discovery still resumes', async t => {
  const { config, credentials, imagesKey } = await world(t);
  credentials.write(imagesKey, 'unreadable-key');
  const calls: string[] = [];
  t.mock.method(config.xaiModelDiscovery, 'resume', async () => { calls.push('xai.resume'); });
  await assert.doesNotReject(async () => { await config.nativeModelDiscovery.resume(); });
  assert.deepEqual(calls, ['xai.resume']);
});

test('a failing native resume after a hold still resumes Grok and media discovery, with no unhandled error', async t => {
  const { config, state, hold } = await world(t);
  const calls = spyOnGrokAndMedia(t, config);
  state.held = true;
  config.nativeModelDiscovery.pauseForHold();
  calls.length = 0;
  state.held = false;
  hold.explode = true;
  await assert.doesNotReject(async () => { await config.nativeModelDiscovery.onProfileWritable(); });
  hold.explode = false;
  assert.deepEqual(calls, ['xai.resume', 'media.resume']);
});

test('an extra Grok account removed during a hold is dropped, one that stayed the same is kept', async t => {
  const { config, state, credentials, extraKey } = await world(t);
  credentials.write(extraKey, grokLogin('w@example.invalid'));
  const dropped: string[] = [];
  t.mock.method(config.xaiModelDiscovery, 'knownAccountIds', () => ['grok-work']);
  t.mock.method(config.xaiModelDiscovery, 'dropAccount', (id: string) => { dropped.push(id); });
  spyOnGrokAndMedia(t, config);
  state.held = true;
  config.nativeModelDiscovery.pauseForHold();
  credentials.write(extraKey, grokLogin('w@example.invalid'));
  state.held = false;
  await config.nativeModelDiscovery.onProfileWritable();
  assert.deepEqual(dropped, []);
  state.held = true;
  config.nativeModelDiscovery.pauseForHold();
  credentials.remove(extraKey);
  state.held = false;
  await config.nativeModelDiscovery.onProfileWritable();
  assert.deepEqual(dropped, ['grok-work']);
});

test('a default Grok account whose identity is unknown is cleared before the refresh after a hold', async t => {
  const { config, state, credentials, storageKey } = await world(t);
  credentials.write(storageKey, JSON.stringify({ access_token: 'x', refresh_token: 'y', expires_at: Date.now() + 3_600_000, obtained_at: Date.now() }));
  const calls = spyOnGrokAndMedia(t, config);
  t.mock.method(config.xaiModelDiscovery, 'accountChanged', (options: { clear: boolean }) => { calls.push(`xai.accountChanged(${options.clear})`); });
  t.mock.method(config.mediaModelDiscovery, 'xaiAccountChanged', (options: { clear: boolean }) => { calls.push(`media.xaiAccountChanged(${options.clear})`); });
  state.held = true;
  config.nativeModelDiscovery.pauseForHold();
  state.held = false;
  calls.length = 0;
  await config.nativeModelDiscovery.onProfileWritable();
  assert.deepEqual(calls, ['xai.accountChanged(true)', 'media.xaiAccountChanged(true)', 'xai.resume', 'media.resume']);
});

test('starting while held still compares the Grok account once the profile is writable', async t => {
  const { config, state, credentials, storageKey } = await world(t);
  credentials.write(storageKey, grokLogin('a@example.invalid'));
  const calls = spyOnGrokAndMedia(t, config);
  t.mock.method(config.xaiModelDiscovery, 'accountChanged', (options: { clear: boolean }) => { calls.push(`xai.accountChanged(${options.clear})`); });
  t.mock.method(config.mediaModelDiscovery, 'xaiAccountChanged', (options: { clear: boolean }) => { calls.push(`media.xaiAccountChanged(${options.clear})`); });
  state.held = true;
  await config.nativeModelDiscovery.resume();
  credentials.write(storageKey, grokLogin('b@example.invalid'));
  state.held = false;
  await config.nativeModelDiscovery.onProfileWritable();
  assert.deepEqual(calls, ['xai.accountChanged(true)', 'media.xaiAccountChanged(true)', 'xai.resume', 'media.resume']);
});

test('a Grok identity that cannot be read after a hold is only refreshed, not cleared', async t => {
  const { config, state, credentials, storageKey } = await world(t);
  credentials.write(storageKey, grokLogin('a@example.invalid'));
  const calls = spyOnGrokAndMedia(t, config);
  t.mock.method(config.xaiModelDiscovery, 'accountChanged', (options: { clear: boolean }) => { calls.push(`xai.accountChanged(${options.clear})`); });
  state.held = true;
  config.nativeModelDiscovery.pauseForHold();
  credentials.write(storageKey, 'unreadable-key');
  state.held = false;
  calls.length = 0;
  await config.nativeModelDiscovery.onProfileWritable();
  assert.deepEqual(calls, ['xai.resume', 'media.resume']);
});
