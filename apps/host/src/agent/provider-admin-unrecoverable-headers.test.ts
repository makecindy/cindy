import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import type { CustomProviderConfig } from '@cindy/model-providers';

import { configureHostOwner } from './claude-auth.mjs';
import { createHostProviderConfig } from './provider-config.js';
import { createCredentialStore } from '../credentials/store.mjs';
import { createProviderSettingsQueues, providerCustomIpcBindings } from '../ipc-bindings/provider-custom.js';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { getActiveDataOwnerPushStamp } from '../../../desktop/src/main/appSessionState.js';
import { dataOwnerStorageKey } from '../../../desktop/src/main/dataOwnerPath.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import * as schema from '../../../desktop/src/main/localDb/schema.js';
import { flushMainLogSync, initLogger } from '../../../desktop/src/main/logger.js';
import { getCustomProvider } from '../../../desktop/src/main/maker-host/custom-provider-store.js';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { customProviderHeaderStorageKey } from '../../../desktop/src/shared/providerSecrets.js';

delete process.env.XDT_OFFICIAL_SHARED_PROFILE;

const OWNER = 'owner-host-unrecoverable-headers';
const LOG_DIR = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-unrecoverable-logs-')));
initLogger({ logDir: LOG_DIR, level: 'debug', isPackaged: true, version: 'host-unrecoverable-fixture' });
after(() => fs.rmSync(LOG_DIR, { recursive: true, force: true }));

function readLogs(): string {
  flushMainLogSync();
  return fs.readdirSync(LOG_DIR, { recursive: true })
    .map(name => path.join(LOG_DIR, String(name)))
    .filter(file => fs.statSync(file).isFile())
    .map(file => fs.readFileSync(file, 'utf8'))
    .join('\n');
}

async function createHostHeaderFixture(context: TestContext) {
  const t = lifoCleanup(context);
  const profileDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-unrecoverable-')));
  configureUserDataDir(profileDir);
  configureHostOwner({ userDataDir: profileDir, ownerId: OWNER });
  const db = new Database(':memory:');
  db.exec(
    'CREATE TABLE custom_providers (id TEXT PRIMARY KEY, name TEXT NOT NULL, runtimes TEXT NOT NULL, '
    + 'auth TEXT, sort_order INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)',
  );
  const client = createDbClientForHandle({ db, drizzle: drizzle(db, { schema }) });
  setCurrentDbClient(client, OWNER);
  t.after(async () => {
    clearCurrentDbClient(client);
    configureHostOwner({ userDataDir: profileDir, ownerId: null });
    await client.dispose().catch(() => undefined);
    db.close();
    fs.rmSync(profileDir, { recursive: true, force: true });
  });

  const credentials = await createCredentialStore({
    userDataDir: profileDir,
    platform: 'linux',
    keyPromise: Promise.resolve(Buffer.alloc(16, 7)),
  } as Parameters<typeof createCredentialStore>[0]);
  const config = createHostProviderConfig({
    profileDir,
    ownerId: OWNER,
    credentials,
    openExternal: async () => { throw new Error('unused'); },
  });
  t.after(async () => { await config.close().catch(() => undefined); });

  const owner = getActiveDataOwnerPushStamp();
  const bindings = providerCustomIpcBindings(
    {
      providerCustom: {
        getConfig: () => config,
        codexHostChange: () => null,
        hasProviderGroup: () => false,
        withProviderGroupMutation: async <T>(_run: () => Promise<T>) => _run(),
        pruneProviderGroupBindings: async () => undefined,
      },
      withAvailabilityPolicyMutation: async <T>(_providerId: string, run: () => Promise<T>) => run(),
      stageClearRemoteProviderAccess: () => () => true,
      broadcastProviderChanged: () => undefined,
      broadcastReferenceModelPricingChanged: () => undefined,
      isOwnerCurrent: () => true,
      isOwnerBoundaryPending: () => false,
      assertWritable: () => undefined,
      profileHoldGeneration: () => 0,
    },
    createProviderSettingsQueues(),
    () => { throw new Error('unused'); },
  );

  const caller: HostIpcHandlerContext = {
    caller: 'local',
    callerDocument: 'fixture-doc',
    owner,
    signal: new AbortController().signal,
    assertCallerAuthorized: () => undefined,
  };

  return { profileDir, bindings, caller };
}

test('Node Host logs one controlled throttled diagnostic when stored headers are unrecoverable during merge or endpoint change', async t => {
  const f = await createHostHeaderFixture(t);
  const initialSecret = 'synthetic-stored-header-secret';
  const incomingSecret = 'synthetic-incoming-header-secret';
  const corruptPayload = 'corrupted-ciphertext-secret-payload';
  const baseConfig: CustomProviderConfig = {
    id: 'host-unrecoverable-conn',
    name: 'Host Conn',
    auth: { method: 'apiKey' },
    runtimes: {
      codex: {
        baseUrl: 'https://provider.invalid/v1',
        wireProtocol: 'openai-responses',
        headers: { 'X-Gateway-Auth': initialSecret },
        models: [{ id: 'fixture-model', name: 'Fixture model' }],
      },
    },
  };

  const created = await f.bindings['maker:provider:custom:create']([baseConfig, { codex: 'fake-key' }], f.caller);
  assert.deepEqual(created, { ok: true });

  const headerFile = path.join(
    f.profileDir,
    'safe-storage',
    `owner_${dataOwnerStorageKey(OWNER)}_${customProviderHeaderStorageKey(baseConfig.id, 'codex')}.enc`,
  );
  fs.writeFileSync(headerFile, corruptPayload, 'utf8');
  const beforeLogs = readLogs();

  const mergeConfig: CustomProviderConfig = {
    ...baseConfig,
    name: 'Should Not Save',
    runtimes: {
      codex: {
        ...baseConfig.runtimes.codex!,
        headers: { 'X-Trace': incomingSecret },
      },
    },
  };

  await assert.rejects(
    async () => f.bindings['maker:provider:custom:update'](
      [mergeConfig, {}, { source: 'manual-settings', mergeExistingHeaderAgents: ['codex'] }],
      f.caller,
    ),
    /Provider change was not applied/,
  );
  await assert.rejects(
    async () => f.bindings['maker:provider:custom:update'](
      [mergeConfig, {}, { source: 'manual-settings', mergeExistingHeaderAgents: ['codex'] }],
      f.caller,
    ),
    /Provider change was not applied/,
  );

  assert.equal((await getCustomProvider(baseConfig.id))?.name, 'Host Conn');
  assert.equal(fs.readFileSync(headerFile, 'utf8'), corruptPayload);

  const afterMergeDelta = readLogs().slice(beforeLogs.length);
  const extractWarnings = (text: string) =>
    [...text.matchAll(/\[WARN \] \[maker-ipc:provider\] read existing custom provider headers failed \{[\s\S]*?\n\s*\}/g)].map(m => m[0]);
  const mergeWarnings = extractWarnings(afterMergeDelta).filter(entry => entry.includes('merge-existing-headers'));
  assert.equal(mergeWarnings.length, 1, `expected 1 throttled merge warning, got ${mergeWarnings.length}: ${afterMergeDelta}`);
  assert.ok(mergeWarnings[0]!.includes('provider-headers-mutation'));
  assert.ok(mergeWarnings[0]!.includes('codex'));
  assert.ok(mergeWarnings[0]!.includes('CREDENTIAL_UNRECOVERABLE'));

  const movedConfig: CustomProviderConfig = {
    ...baseConfig,
    runtimes: {
      codex: {
        baseUrl: 'https://moved.invalid/v1',
        wireProtocol: 'openai-responses',
        models: [{ id: 'fixture-model', name: 'Fixture model' }],
      },
    },
  };
  await assert.rejects(
    async () => f.bindings['maker:provider:custom:update']([movedConfig, {}, { source: 'manual-settings' }], f.caller),
    /Provider change was not applied/,
  );
  const totalDelta = readLogs().slice(beforeLogs.length);
  const stageWarnings = extractWarnings(totalDelta).filter(entry => entry.includes('stage-existing-headers'));
  assert.equal(stageWarnings.length, 1, `expected 1 stage warning, got ${stageWarnings.length}: ${totalDelta}`);
  assert.ok(stageWarnings[0]!.includes('CREDENTIAL_UNRECOVERABLE'));

  for (const secret of [initialSecret, incomingSecret, corruptPayload]) {
    assert.equal(totalDelta.includes(secret), false, `log leaked secret: ${secret}`);
  }
});
