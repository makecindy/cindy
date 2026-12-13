import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { acquireHostAdmission } from '@cindy/maker-core/handover-gate';
import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import type { ProviderFileSelection } from '../../../../desktop/src/main/host-window-adapters/m7ProviderImportPicker.js';
import { configureHostOwner } from '../claude-auth.mjs';
import { hostRuntimeLayout } from '../../runtime-layout.mjs';
import { getActiveDataOwnerPushStamp } from '../../../../desktop/src/main/appSessionState.js';
import { configureAppDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { openOwnerDatabase } from '../../../../desktop/src/main/localDb/startupCore.js';
import { configureSqliteVecExtPath } from '../../../../desktop/src/main/localDb/sqliteVecLoader.js';
import { createDbClientForHandle } from '../../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../../desktop/src/main/localDb/client/current.js';
import { cancelProviderImport, createProviderImportDraftsFromFile } from '../../../../desktop/src/main/provider-import/providerImport.js';
import { PROVIDER_IMPORT_EXAMPLE_JSON } from '../../../../desktop/src/shared/providerImportExample.js';
import { createHostProviderConfig } from '../provider-config.js';
import { lifoCleanup } from '../../test-support/cleanup.mjs';
import { createProviderDiscoveryImport } from './providerDiscoveryImport.js';

test('original documents import files and local configurations with the captured account and configuration', async t => {
  const cleanup = lifoCleanup(t);
  const profile = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'provider-import-')));
  cleanup.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  const source = path.join(profile, 'cli');
  fs.mkdirSync(source);
  const env: Record<string, string | undefined> = {};
  for (const name of ['HOME','USERPROFILE','APPDATA','XDG_CONFIG_HOME','XDG_DATA_HOME','CLAUDE_CONFIG_DIR','CODEX_HOME']) {
    env[name] = process.env[name];
    process.env[name] = source;
  }
  cleanup.after(() => { for (const [name, value] of Object.entries(env)) {
    if (value === undefined) delete process.env[name]; else process.env[name] = value;
  } });
  const owner = 'import-owner';
  configureAppDataDir(profile);
  configureHostOwner({ userDataDir: profile, ownerId: owner });
  const occupancy = await acquireHostAdmission(profile, { async verifyRetirement(p) { assert.equal(p, profile); },
    async fenceDatabases(p) { assert.equal(fs.existsSync(path.join(p, 'cindy-import-owner.db')), false); } }, true);
  cleanup.after(occupancy.release);
  const layout = hostRuntimeLayout();
  configureSqliteVecExtPath(layout.sqliteVecPath);
  const opened = await openOwnerDatabase({ userDataDir: profile, ownerId: owner, isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath });
  const client = createDbClientForHandle(opened);
  setCurrentDbClient(client, owner);
  cleanup.after(() => { clearCurrentDbClient(client); opened.db.close(); });
  const config = createHostProviderConfig({ profileDir: profile, ownerId: owner,
    credentials: { read: () => null, decrypt: () => assert.fail(), write: () => assert.fail(), remove: () => assert.fail() },
    openExternal: async () => assert.fail(), getClaudeBinary: () => null, getCodexBinary: () => null });
  cleanup.after(() => config.close());
  const file = path.join(profile, 'pick.json');
  fs.writeFileSync(file, PROVIDER_IMPORT_EXAMPLE_JSON);
  const stat = fs.statSync(file, { bigint: true });
  let pick: ProviderFileSelection | null = null;
  const selected = { document: 'one', file, ino: String(stat.ino), dev: String(stat.dev), ctime: String(stat.ctimeNs), size: String(stat.size) };
  let held = 0;
  let lost = false;
  const ids = new Map([['one', {}], ['two', {}]]);
  const controller = new AbortController();
  let authorized = true;
  let replyCheck = () => false;
  function call(document: string): HostIpcHandlerContext {
    return { owner: getActiveDataOwnerPushStamp(), signal: controller.signal, caller: 'local', callerDocument: document,
      registerReplyCheck(check) { replyCheck = check; },
      assertCallerAuthorized() { assert.ok(authorized, 'caller retired'); } };
  }
  let afterList: (() => void) | undefined;
  const service = createProviderDiscoveryImport({
    config: { ...config, async list(options) { const rows = await config.list(options); afterList?.(); return rows; } },
    captureDocument(c) { const id = ids.get(c.callerDocument!); return id ? { identity: id, assertCurrent() {
      assert.equal(ids.get(c.callerDocument!), id);
    } } : null; },
    authority: { readOwnerStamp: getActiveDataOwnerPushStamp, isOwnerBoundaryPending: () => false,
      profileHoldGeneration: () => held, assertWritable() { assert.ok(!lost); } },
    admission: () => lost ? null : occupancy.admission, pick: async () => pick,
  });
  cleanup.after(() => service.close());
  const one = call('one'), two = call('two');
  assert.equal(await service.file(one), null);
  pick = { ...selected, document: 'two', file: path.join(profile, 'nonexistent') };
  await assert.rejects(service.file(one), /select or scan/);
  pick = selected;
  const fileId = await service.file(one);
  assert.equal(typeof fileId, 'string');
  fs.renameSync(file, file + '.saved');
  fs.writeFileSync(file, PROVIDER_IMPORT_EXAMPLE_JSON);
  await assert.rejects(service.file(one), /select or scan/);
  assert.throws(() => service.cancel(two, fileId as string));
  assert.equal((await service.preview(one, fileId as string)).name, 'Example AI');
  fs.writeFileSync(path.join(source, 'settings.json'), JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'https://fixture.invalid',
    ANTHROPIC_API_KEY: 'synthetic', ANTHROPIC_MODEL: 'fixture-model' } }));
  const scan = await service.scan(one);
  const entry = scan.items.find(item => item.source === 'claude-code');
  assert.ok(entry);
  const input = { name: 'Edited', endpoints: entry.endpoints.map(e => ({ protocol: e.protocol, baseUrl: e.baseUrl })) };
  await assert.rejects(service.edit(two, entry.importId, input));
  assert.equal((await service.preview(one, entry.importId)).name, entry.name);
  afterList = () => { held++; };
  assert.equal((await service.edit(one, entry.importId, input)).name, 'Edited');
  assert.equal(replyCheck(), true);
  const editReply = replyCheck;
  lost = true;
  assert.equal(editReply(), false);
  lost = false;
  authorized = false;
  assert.equal(editReply(), false);
  authorized = true;
  const oldIdentity = ids.get('one')!;
  ids.set('one', {});
  assert.equal(editReply(), false);
  await assert.rejects(service.preview(call('one'), entry.importId), /select or scan/);
  ids.set('one', oldIdentity);
  afterList = undefined;
  assert.equal((await service.preview(one, entry.importId)).name, 'Edited');
  opened.db.prepare("INSERT INTO custom_providers(id,name,runtimes,sort_order,created_at,updated_at) VALUES (?,?,?,0,1,1)").run('fixture-added','Extra','{}');
  await assert.rejects(service.preview(one, fileId as string), /select or scan/);
  service.cancel(one, fileId as string);
  assert.throws(() => service.cancel(one, fileId as string));
  authorized = false;
  await assert.rejects(service.preview(one, entry.importId), /caller retired/);
  authorized = true;
  lost = true;
  await assert.rejects(service.file(one));
  lost = false;
  service.cancel(one, entry.importId);
  afterList = () => configureHostOwner({ userDataDir: profile, ownerId: 'replacement-owner' });
  await assert.rejects(service.scan(one));
  const scope = { dataOwnerId: owner, generation: one.owner.ownerGeneration };
  const capacity: string[] = [];
  try {
    for (let i = 0; i < 128; i++) capacity.push(...createProviderImportDraftsFromFile(Buffer.from(PROVIDER_IMPORT_EXAMPLE_JSON), scope));
  } finally {
    for (const id of capacity) cancelProviderImport(id, scope);
  }
  assert.equal(editReply(), false);
  controller.abort();
  await assert.rejects(service.file(one));
});
