import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { COMPANION_LIVE_VERSION } from '@cindy/device-link';
import { answerLocalAgentConfirmation, createLocalAgentSettingsCore } from '../../../desktop/src/main/local-agent/settingsCore.ts';
import { WindowConfirmationBridge } from '../../../desktop/src/main/windowConfirmationBridge.ts';
import { createLocalAgentServer } from '../../../desktop/src/main/local-agent/server.ts';
import { createCompanionCloudCommandCore } from '../../../desktop/src/main/companion-cloud/commandCore.ts';
import { createProviderModelRefreshCore } from '../../../desktop/src/main/maker-ipc/providerModelRefreshCore.ts';
import { createProviderGroupCommandDispatch } from '../../../desktop/src/main/provider-group/commandDispatchCore.ts';
import { createHostCompanionLiveReader, createHostLocalAgentConnectionsReader } from './profile-models-stage5.ts';

const lease = { run: operation => operation(() => {}) };

test('local grants persist visibility and bind revocation to the requesting window and original owner', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'profile-model-grant-'));
  const file = path.join(directory, 'grants.json');
  let owner = 'one';
  let request = Promise.withResolvers();
  const server = (async () => {
    await fs.writeFile(file, JSON.stringify({ version: 2, grants: [{
      id: 'grant', name: 'App', client: { id: 'app', name: 'App' }, hash: '0'.repeat(64), scope: owner,
    }] }));
    return createLocalAgentServer({ directory, version: 'test', scope: () => owner, warn() {},
      approve: () => assert.fail(), models: () => assert.fail(), open: () => assert.fail() });
  })();
  const bridge = new WindowConfirmationBridge();
  const ports = {
    current: () => server, startupFailure: () => undefined, owner: () => owner, boundaryPending: () => false,
    operation: run => run(), t: key => key,
    confirm: copy => bridge.request({ id: 8, send(value) { request.resolve(value.requestId); return true; }, dismiss() {} }, copy),
  };
  const settings = createLocalAgentSettingsCore(ports);
  const connections = createHostLocalAgentConnectionsReader(settings, lease);
  const answer = (sender, id) => answerLocalAgentConfirmation(id, true, ports.boundaryPending,
    (key, confirmed) => bridge.resolve(sender, key, confirmed));
  try {
    assert.throws(() => createHostLocalAgentConnectionsReader(settings)(), /lease required/);
    assert.deepEqual(await connections(), [{ id: 'grant', name: 'App', clientId: 'app' }]);
    assert.equal(await settings.setLocalAgentCreateVisibleSessions('grant', true), true);
    assert.equal(JSON.parse(await fs.readFile(file, 'utf8')).grants[0].createVisibleSessions, true);
    const stale = settings.revokeLocalAgentConnections();
    const firstId = await request.promise;
    assert.equal(answer(9, firstId), false);
    owner = 'two';
    assert.equal(answer(8, firstId), true);
    assert.equal(await stale, false);
    owner = 'one';
    assert.equal((await connections()).length, 1);
    request = Promise.withResolvers();
    const revoked = settings.revokeLocalAgentConnections('grant');
    assert.equal(answer(8, await request.promise), true);
    assert.equal(await revoked, true);
    assert.deepEqual(JSON.parse(await fs.readFile(file, 'utf8')).grants, []);
  } finally {
    bridge.cancelAll();
    await (await server).close();
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('shared provider-group, model and companion commands validate, dispatch and redact', async () => {
  const calls = [];
  const cloud = {
    setCloudSync: async (...args) => (calls.push(args), { ok: true }),
  };
  const models = createProviderModelRefreshCore({
    refreshBuiltinModels: async id => calls.push(id),
    requestModelsAutoRefresh: async trigger => calls.push(trigger),
    rediscoverModels: async () => ({ code: 'UNKNOWN', detail: 'private' }),
  }, { warn() {} });
  const companion = createCompanionCloudCommandCore(() => {}, () => cloud);
  const group = createProviderGroupCommandDispatch({ listGroups: () => ['group'] }, { keyChecks: () => ['check'] });
  assert.deepEqual(await group({ action: 'list', includeKeyChecks: true }), { groups: ['group'], keyChecks: ['check'] });
  await assert.rejects(models.refresh('custom'), /providerId must/);
  await models.refresh('xd');
  await models.autoRefresh('providers-open');
  assert.deepEqual(await models.rediscover('custom'), { ok: false, failure: { code: 'UNKNOWN' } });
  assert.deepEqual(await models.rediscover('anthropic'), { ok: true });
  await companion.setSync('a', false, { clearCloud: true });
  assert.deepEqual(calls, ['xd', 'providers-open', 'anthropic', ['a', false, { clearCloud: true }]]);
});

test('Host companion history requires current admission through delivery', async () => {
  const calls = [];
  const ports = {
    async localHistory(id, limit, check) {
      await Promise.resolve();
      check();
      calls.push([id, limit]);
      return [];
    },
    invalid: assert.fail,
  };
  const request = { version: COMPANION_LIVE_VERSION, kind: 'history', companionId: 'a', limit: 300 };
  assert.throws(() => createHostCompanionLiveReader(ports)(request), /lease required/);
  let current = true;
  const read = createHostCompanionLiveReader(ports, { run: operation => operation(() => assert.ok(current, 'lease expired')) });
  assert.deepEqual(await read(request), { version: COMPANION_LIVE_VERSION, history: [] });
  const stale = read(request);
  current = false;
  await assert.rejects(stale, /lease expired/);
  assert.deepEqual(calls, [['a', 50]]);
});

test('Host rejects completed companion history when admission expires before delivery', async () => {
  let current = true;
  const read = createHostCompanionLiveReader({
    async localHistory(id, limit, check) {
      check();
      current = false;
      return [];
    },
    invalid: assert.fail,
  }, { run: operation => operation(() => assert.ok(current, 'lease expired before delivery')) });
  await assert.rejects(read({ version: COMPANION_LIVE_VERSION, kind: 'history', companionId: 'a' }), /lease expired before delivery/);
});

test('discovery generation fences confirmation, reread and queued visibility before local grants change', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'local-generation-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'grants.json');
  const before = JSON.stringify({ version: 2, grants: [{
    id: 'grant', name: 'Notes', client: { id: 'app', name: 'Notes' }, hash: '0'.repeat(64), scope: 'original',
  }] });
  await fs.writeFile(file, before);
  const endpoint = createLocalAgentServer({ directory, version: 'test', scope: () => 'original', warn() {},
    approve: () => assert.fail(), models: () => assert.fail(), open: () => assert.fail() });
  const server = await endpoint;
  t.after(() => server.close());
  const discovery = await fs.readFile(server.discoveryFile);
  const replace = () => fs.writeFile(server.discoveryFile, JSON.stringify({ ...server.rpc, instance: 'changed' }));
  const settings = createLocalAgentSettingsCore({
    current: () => endpoint, startupFailure: () => undefined, owner: () => 'original', boundaryPending: () => false,
    operation: run => run(), t: key => key, async confirm() { await replace(); return true; },
  });
  assert.equal((await settings.localAgentConnections()).length, 1);
  assert.equal(await settings.revokeLocalAgentConnections('grant'), false);
  await assert.rejects(settings.localAgentConnections(), /PRECONDITION_FAILED/);
  assert.equal(await settings.setLocalAgentCreateVisibleSessions('grant', true), false);
  assert.equal(await fs.readFile(file, 'utf8'), before);
  await fs.writeFile(server.discoveryFile, discovery);
  assert.equal(await settings.setLocalAgentCreateVisibleSessions('grant', true), true);
  assert.equal((await settings.localAgentConnections())[0].createVisibleSessions, true);
});
