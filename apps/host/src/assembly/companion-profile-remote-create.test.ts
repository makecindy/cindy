import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { HOST_IPC_CONTRACT_HEADER } from '@cindy/maker-shared/host-ipc-registry';
import { RemoteResourceRegistryError } from '../../../desktop/src/main/device-link/remoteResourceRegistry.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { companionProfileIpcBindings } from '../ipc-bindings/companion-profile.js';
import { createHostRemoteCompanionCreator } from './companion-profile.js';

function fakeRoute(body: { ok: true; result?: unknown } | { ok: false; error: { code: string; message: string } }) {
  const calls: Array<{ channel: string; caller: string; headers: Record<string, string>; body: { args: unknown[]; owner: unknown }; assertCallerAuthorized?: () => void }> = [];
  return {
    calls,
    route: { async handle(request: (typeof calls)[number]) { calls.push(request); return { status: body.ok ? 200 : 400, body }; } },
  };
}

const owner = { dataOwnerId: 'owner-1', ownerGeneration: 3 };
const input = { id: 'bot_mobile_0123', name: 'Mochi', avatarImageBase64: 'aW1n', locale: 'zh-CN' };

test('remote companion creator routes through the local bots:create contract with an invitation', async () => {
  const { route, calls } = fakeRoute({ ok: true, result: { id: input.id } });
  let rosterChanges = 0;
  const assertAccess = () => {};
  const creator = createHostRemoteCompanionCreator({
    route: route as never, instance: 'instance-1', owner: () => owner, rosterChanged: () => { rosterChanges += 1; },
  });

  await creator.createCompanion(input, assertAccess);

  assert.equal(calls.length, 1);
  const [call] = calls;
  assert.equal(call.channel, 'local-db:bots:create');
  assert.match(call.caller, /^local-api:/);
  assert.equal(call.headers['x-cindy-host-instance'], 'instance-1');
  assert.ok(call.headers[HOST_IPC_CONTRACT_HEADER]);
  assert.deepEqual(call.body, { args: [{ ...input, prepareInvitation: true }], owner });
  assert.equal(call.assertCallerAuthorized, assertAccess);
  assert.equal(rosterChanges, 1);
});

test('remote companion creator routes retry-invitation and create-canonical-session through Host contracts', async () => {
  const { route, calls } = fakeRoute({ ok: true, result: { created: true, canonicalSessionId: 'session-1', session: {} } });
  let rosterChanges = 0;
  const assertAccess = () => {};
  const creator = createHostRemoteCompanionCreator({
    route: route as never, instance: 'instance-1', owner: () => owner, rosterChanged: () => { rosterChanges += 1; },
  });

  await creator.retryCompanionInvitation(input.id, assertAccess);
  await creator.createCompanionCanonicalSession({
    botId: input.id,
    expectedCanonicalSessionId: null,
    expectedProfileVersion: 1,
    recoverMissingOnly: false,
  }, assertAccess);

  assert.equal(calls.length, 2);
  assert.equal(calls[0].channel, 'local-db:bots:retry-invitation');
  assert.match(calls[0].caller, /^local-api:/);
  assert.equal(calls[0].headers['x-cindy-host-instance'], 'instance-1');
  assert.ok(calls[0].headers[HOST_IPC_CONTRACT_HEADER]);
  assert.deepEqual(calls[0].body, { args: [input.id], owner });
  assert.equal(calls[0].assertCallerAuthorized, assertAccess);

  assert.equal(calls[1].channel, 'local-db:bots:create-canonical-session');
  assert.match(calls[1].caller, /^local-api:/);
  assert.equal(calls[1].headers['x-cindy-host-instance'], 'instance-1');
  assert.ok(calls[1].headers[HOST_IPC_CONTRACT_HEADER]);
  assert.deepEqual(calls[1].body, {
    args: [{ botId: input.id, expectedCanonicalSessionId: null, expectedProfileVersion: 1, recoverMissingOnly: false }],
    owner,
  });
  assert.equal(calls[1].assertCallerAuthorized, assertAccess);
  assert.equal(rosterChanges, 2);
});

test('remote creation exposes only a fixed model sync error for a typed visibility rejection', async () => {
  const { route } = fakeRoute({ ok: false, error: { code: 'MODEL_VISIBILITY_NOT_READY', message: 'private diagnostics' } });
  let rosterChanges = 0;
  const creator = createHostRemoteCompanionCreator({
    route: route as never, instance: 'instance-1', owner: () => owner, rosterChanged: () => { rosterChanges += 1; },
  });
  await assert.rejects(creator.createCompanion(input, () => {}), (error: unknown) => {
    assert.ok(error instanceof RemoteResourceRegistryError);
    assert.equal(error.code, 'MODEL_VISIBILITY_NOT_READY');
    assert.equal(error.message, 'Model settings have not synced');
    return true;
  });
  assert.equal(rosterChanges, 0);
});

test('remote companion creator surfaces Host errors and skips roster changes across all methods', async () => {
  const { route } = fakeRoute({ ok: false, error: { code: 'INVALID_PARAMS', message: 'Model route unavailable' } });
  let rosterChanges = 0;
  const creator = createHostRemoteCompanionCreator({
    route: route as never, instance: 'instance-1', owner: () => owner, rosterChanged: () => { rosterChanges += 1; },
  });

  await assert.rejects(creator.createCompanion(input, () => {}), { message: '[INVALID_PARAMS] Model route unavailable' });
  await assert.rejects(creator.retryCompanionInvitation(input.id, () => {}), { message: '[INVALID_PARAMS] Model route unavailable' });
  await assert.rejects(creator.createCompanionCanonicalSession({
    botId: input.id,
    expectedCanonicalSessionId: null,
    expectedProfileVersion: 1,
    recoverMissingOnly: false,
  }, () => {}), { message: '[INVALID_PARAMS] Model route unavailable' });
  assert.equal(rosterChanges, 0);
});

test('local-db:bots:create-canonical-session rechecks caller authorization before committing', async t => {
  const profile = mkdtempSync(path.join(os.tmpdir(), 'cindy-companion-canonical-auth-'));
  const sqlite = new Database(':memory:');
  sqlite.exec(`
    CREATE TABLE bot_profiles (
      id TEXT PRIMARY KEY, display_name TEXT NOT NULL, description TEXT NOT NULL, avatar TEXT NOT NULL,
      avatar_color TEXT NOT NULL, status TEXT NOT NULL, current_version INTEGER NOT NULL, hidden_at INTEGER,
      pinned_at INTEGER, attention_at INTEGER, attention_reason TEXT, canonical_session_id TEXT,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    );
    CREATE TABLE bot_profile_versions (
      id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, version INTEGER NOT NULL, identity_source TEXT NOT NULL,
      capabilities_json TEXT NOT NULL, created_at INTEGER NOT NULL
    );
    CREATE TABLE sessions (id TEXT PRIMARY KEY, status TEXT NOT NULL);
    CREATE TABLE bot_session_links (
      id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, session_id TEXT NOT NULL, role TEXT NOT NULL,
      archived_at INTEGER, created_at INTEGER
    );
    INSERT INTO bot_profiles VALUES ('bot_mobile_0123', 'Mochi', '', '', 'violet', 'active', 1, NULL, NULL, NULL, NULL, NULL, 1, 1);
    INSERT INTO bot_profile_versions VALUES ('v1', 'bot_mobile_0123', 1, '', '{"invitation":{"stage":"ready"}}', 1);
  `);
  configureHostOwner({ userDataDir: profile, ownerId: owner.dataOwnerId });
  configureAppDataDir(path.join(profile, 'app-data'));
  let replaceTxCalls = 0;
  setCurrentDbClient({
    drizzle: drizzle(sqlite),
    async tx(name: string) {
      if (name === 'bots.replaceCanonicalSession') {
        replaceTxCalls += 1;
        throw new Error('replaceCanonicalSession should not be called after caller authorization expires');
      }
      return { canonicalSessionId: null, status: 'none' };
    },
  } as never, owner.dataOwnerId);
  t.after(() => {
    clearCurrentDbClient();
    sqlite.close();
    rmSync(profile, { recursive: true, force: true });
  });

  let authorized = true;
  const bindings = companionProfileIpcBindings(profile, {
    readOwnerStamp: () => owner,
    isOwnerBoundaryPending: () => false,
    profileHoldGeneration: () => 0,
    assertWritable() {},
    resolveTaskModel: async route => route,
    ensureExecutionAuthority: async () => {},
    onProjectAliasesChanged() {},
    async readEffectiveBotModelChain() {
      authorized = false;
      return [{ harness: 'pi', providerId: 'openai', model: 'gpt-5' }] as never;
    },
    async closeSession() {},
    insertMessage: (async () => { throw new Error('unused'); }) as never,
    onChanged() {},
    log: { warn() {} },
  });

  await assert.rejects(
    async () => bindings['local-db:bots:create-canonical-session']([{
      botId: 'bot_mobile_0123',
      expectedCanonicalSessionId: null,
      expectedProfileVersion: 1,
      recoverMissingOnly: false,
    }], {
      caller: 'local',
      owner,
      signal: new AbortController().signal,
      assertCallerAuthorized() {
        if (!authorized) throw new Error('[PRECONDITION_FAILED] Companion home proof expired');
      },
    }),
    /Companion home proof expired/,
  );
  assert.equal(replaceTxCalls, 0);
});
