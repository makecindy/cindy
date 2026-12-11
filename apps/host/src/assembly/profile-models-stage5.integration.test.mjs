import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { COMPANION_LIVE_VERSION } from '@cindy/device-link';
import { createLocalAgentServer } from '../../../desktop/src/main/local-agent/server.ts';
import { createHostLocalAgentSettings, createHostProfileModelCommands } from './profile-models-stage5.ts';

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
  const ports = {
    current: () => server, startupFailure: () => undefined, owner: () => owner, boundaryPending: () => false,
    operation: run => run(), t: key => key,
    target: () => ({ id: 8, send(value) { request.resolve(value.requestId); return true; }, dismiss() {} }),
  };
  const settings = createHostLocalAgentSettings(ports, lease);
  try {
    assert.throws(() => createHostLocalAgentSettings(ports).setVisible('grant', true), /lease required/);
    assert.deepEqual(await settings.connections(), [{ id: 'grant', name: 'App', clientId: 'app' }]);
    assert.equal(await settings.setVisible('grant', true), true);
    assert.equal(JSON.parse(await fs.readFile(file, 'utf8')).grants[0].createVisibleSessions, true);
    const stale = settings.revoke();
    const firstId = await request.promise;
    assert.equal(settings.answer(9, firstId, true), false);
    owner = 'two';
    assert.equal(settings.answer(8, firstId, true), true);
    assert.equal(await stale, false);
    owner = 'one';
    assert.equal((await settings.connections()).length, 1);
    request = Promise.withResolvers();
    const revoked = settings.revoke('grant');
    assert.equal(settings.answer(8, await request.promise, true), true);
    assert.equal(await revoked, true);
    assert.deepEqual(JSON.parse(await fs.readFile(file, 'utf8')).grants, []);
  } finally {
    settings.close();
    await (await server).close();
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('model and companion commands validate, dispatch and redact inside admission', async () => {
  const calls = [];
  const cloud = {
    mergeCindy: async (...ids) => (calls.push(ids), { ok: true }),
    mergeCindyHere: async (...ids) => (calls.push(ids), { ok: true }),
    setCloudSync: async (...args) => (calls.push(args), { ok: true }),
  };
  const sources = {
    models: [{ refreshBuiltinModels: async id => calls.push(id), requestModelsAutoRefresh: async t => calls.push(t),
      rediscoverModels: async () => ({ code: 'UNKNOWN', detail: 'private' }) }, { warn() {} }],
    cloud: [() => {}, () => cloud], mergeHere: { control: () => cloud },
    live: { localHistory: async (id, limit, guard) => { guard(); calls.push([id, limit]); return []; }, invalid: assert.fail },
    group: [{ listGroups: () => ['group'] }, { keyChecks: () => ['check'] }],
  };
  const blocked = createHostProfileModelCommands(sources);
  const commands = createHostProfileModelCommands(sources, lease);
  assert.throws(() => blocked.refresh('xd'), /lease required/);
  assert.deepEqual(await commands.providerGroup({ action: 'list', includeKeyChecks: true }), { groups: ['group'], keyChecks: ['check'] });
  await assert.rejects(commands.refresh('custom'), /providerId must/);
  await commands.refresh('xd');
  await commands.autoRefresh('providers-open');
  assert.deepEqual(await commands.rediscover('custom'), { ok: false, failure: { code: 'UNKNOWN' } });
  assert.deepEqual(await commands.rediscover('anthropic'), { ok: true });
  await commands.mergeCindy('a', ['a', 'b', 'b']);
  await commands.mergeHere('a', ['c', 'a']);
  await commands.setSync('a', false, { clearCloud: true });
  await commands.live({ version: COMPANION_LIVE_VERSION, kind: 'history', companionId: 'a', limit: 300 });
  assert.deepEqual(calls, ['xd', 'providers-open', 'anthropic', ['a', ['b']], ['a', ['c']], ['a', false, { clearCloud: true }], ['a', 50]]);
});
