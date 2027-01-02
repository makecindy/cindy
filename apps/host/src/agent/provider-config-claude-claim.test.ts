import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';

import { configureHostOwner } from './claude-auth.mjs';
import { createHostProviderConfig } from './provider-config.ts';
import { createCredentialStore } from '../credentials/store.mjs';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.ts';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import { publishClaudeCliLoginStatus, resetClaudeCliLoginStatusForTest } from '../../../desktop/src/main/maker-host/claude-native-cli-status.ts';
import { bindNativeProviderAuth, isNativeProviderAuthBound, unbindNativeProviderAuth } from '../../../desktop/src/main/maker-host/nativeProviderAuthBinding.ts';
import { MAKER_PUSH } from '../../../desktop/src/main/maker-ipc/channels.ts';

const OWNER = 'owner-host-claude-claim';
const CLAIMED = [{ channel: MAKER_PUSH.PROVIDER_CHANGED, payload: { providerId: 'anthropic' } }];

async function fixture(context: TestContext, claudeStatus?: string) {
  const t = lifoCleanup(context);
  const profileDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-claude-claim-')));
  t.after(() => fs.rmSync(profileDir, { recursive: true, force: true }));
  configureUserDataDir(profileDir);
  configureHostOwner({ userDataDir: profileDir, ownerId: OWNER });
  t.after(() => configureHostOwner({ userDataDir: profileDir, ownerId: null }));
  const layout = hostRuntimeLayout();
  const opened = await openOwnerDatabase({ userDataDir: profileDir, ownerId: OWNER, isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath });
  const client = createDbClientForHandle({ db: opened.db, drizzle: opened.drizzle, dispose: async () => { opened.db.close(); } });
  setCurrentDbClient(client, OWNER);
  t.after(async () => { clearCurrentDbClient(client); await client.dispose().catch(() => undefined); });
  resetClaudeCliLoginStatusForTest();
  t.after(() => resetClaudeCliLoginStatusForTest());
  let claudeBinary: string | null = null;
  const statusCalls = path.join(profileDir, 'claude-status-calls');
  if (claudeStatus !== undefined) {
    claudeBinary = path.join(profileDir, 'claude');
    fs.writeFileSync(claudeBinary, `#!/bin/sh\necho call >> '${statusCalls}'\nprintf '%s' '${claudeStatus}'\n`, { mode: 0o755 });
  }
  const credentials = await createCredentialStore({ userDataDir: profileDir, codec: {
    encrypt: value => Buffer.from(value).toString('base64'), decrypt: value => Buffer.from(value, 'base64').toString(),
  } });
  let held = false;
  const pushes: { channel: string; payload: unknown }[] = [];
  const config = createHostProviderConfig({
    profileDir, ownerId: OWNER, credentials,
    openExternal: async () => { throw new Error('this fixture never opens a browser'); },
    isProfileHeld: () => held,
    getClaudeBinary: () => claudeBinary,
    publish: (channel, payload) => { pushes.push({ channel, payload }); },
  });
  t.after(async () => { await config.close().catch(() => undefined); });
  const anthropicPushes = () => pushes.filter(push => push.channel === MAKER_PUSH.PROVIDER_CHANGED);
  const statusCallCount = () => (fs.existsSync(statusCalls) ? fs.readFileSync(statusCalls, 'utf8').trim().split('\n').length : 0);
  const bindingRecord = () => JSON.parse(fs.readFileSync(path.join(profileDir, 'native-provider-auth.json'), 'utf8'));
  return { config, anthropicPushes, statusCallCount, bindingRecord, hold: (value: boolean) => { held = value; } };
}

const claudeView = (views: { id: string; connected?: boolean }[]) => views.find(view => view.id === 'anthropic');
const boundReadOnly = () => isNativeProviderAuthBound('anthropic', { repair: false });

test('a Claude sign-in made outside Cindy is picked up when Host lists providers, like the desktop app', { timeout: 60_000 }, async t => {
  const f = await fixture(t);
  publishClaudeCliLoginStatus({ loggedIn: true });
  assert.equal(boundReadOnly(), false);

  const views = await f.config.publicViews();
  assert.equal(boundReadOnly(), true);
  assert.equal(f.bindingRecord().anthropic, OWNER);
  assert.equal(f.bindingRecord().sources?.anthropic, 'native-harness-inherited');
  assert.equal(claudeView(views)?.connected, true);
  assert.deepEqual(f.anthropicPushes(), CLAIMED);

  await f.config.publicViews();
  assert.deepEqual(f.anthropicPushes(), CLAIMED, 'a later read does not announce the sign-in again');
});

test('a fresh Host asks the Claude CLI for its sign-in once, then reuses the answer', {
  timeout: 60_000, skip: process.platform === 'win32' ? 'Fixture uses a POSIX executable script' : false,
}, async t => {
  const f = await fixture(t, JSON.stringify({ loggedIn: true, authMethod: 'claude.ai' }));

  const views = await f.config.publicViews();
  assert.equal(f.statusCallCount(), 1);
  assert.equal(boundReadOnly(), true);
  assert.equal(claudeView(views)?.connected, true);

  await f.config.publicViews();
  assert.equal(f.statusCallCount(), 1, 'a read within 30 seconds reuses the cached sign-in status');
});

test('a Claude sign-in the user disconnected in Cindy is not picked up again', { timeout: 60_000 }, async t => {
  const f = await fixture(t);
  bindNativeProviderAuth('anthropic', { sharedSystem: true });
  unbindNativeProviderAuth('anthropic', { revoked: true });
  publishClaudeCliLoginStatus({ loggedIn: true });

  const views = await f.config.publicViews();
  assert.equal(boundReadOnly(), false);
  assert.equal(claudeView(views)?.connected, false);
  assert.deepEqual(f.anthropicPushes(), []);
});

test('read-only lists and lists while the desktop app holds the profile never take the sign-in', { timeout: 60_000 }, async t => {
  const f = await fixture(t);
  publishClaudeCliLoginStatus({ loggedIn: true });

  await f.config.publicViewsReadOnly();
  assert.equal(boundReadOnly(), false);
  f.hold(true);
  await f.config.publicViews();
  assert.equal(boundReadOnly(), false);
  assert.deepEqual(f.anthropicPushes(), []);

  f.hold(false);
  await f.config.publicViews();
  assert.equal(boundReadOnly(), true, 'the sign-in is picked up once the hold ends');
  assert.deepEqual(f.anthropicPushes(), CLAIMED);
});

test('nothing is taken when this computer has no Claude sign-in', { timeout: 60_000 }, async t => {
  const f = await fixture(t);
  publishClaudeCliLoginStatus({ loggedIn: false });

  const views = await f.config.publicViews();
  assert.equal(boundReadOnly(), false);
  assert.equal(claudeView(views)?.connected, false);
  assert.deepEqual(f.anthropicPushes(), []);
});
