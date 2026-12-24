import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { createLocalAgentServer } from '../../../../desktop/src/main/local-agent/server.js';
import { createInstalledLocalAgentSettings } from '../../../../desktop/src/main/local-agent/settingsCore.js';

async function fixture(t: TestContext, approval?: (directory: string) => boolean) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-installation-'));
  const file = path.join(directory, 'grants.json');
  const owner = 'synthetic';
  const state = { owner, revision: 0, held: false, changed: 0, warnings: new Set<string>() };
  const initial = JSON.stringify({
    version: 2,
    grants: ['one', 'two'].map((id, i) => ({
      id, client: { id, name: id }, hash: String(i).repeat(64), scope: owner,
    })),
  });
  fs.writeFileSync(file, initial);
  const controller = new AbortController();
  let active = { owner, serviceGeneration: 1, serviceInstance: randomUUID(), signal: controller.signal };
  const start = () => createLocalAgentServer({
    directory, scope: () => state.owner, version: 'test',
    warn: code => state.warnings.add(code), models: async () => assert.fail(),
    approve: async (_signal, _client, register) => {
      if (!approval) assert.fail();
      register(() => approval(directory));
      return true;
    },
    open: async () => assert.fail(),
    changed() { state.changed++; },
  });
  let pending = start();
  t.after(async () => {
    try { await (await pending).close(); }
    finally { fs.rmSync(directory, { recursive: true, force: true }); }
  });
  const prompted = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<boolean>();
  const settings = createInstalledLocalAgentSettings({
    installation: () => active, current: () => pending, owner: () => state.owner,
    revision: () => state.revision, boundaryPending: () => state.held,
    startupFailure: () => undefined, operation: fn => fn(), t: key => key,
    confirm: async () => { prompted.resolve(); return answer.promise; },
  });
  const staged = () => fs.readdirSync(directory).find(name =>
    name.startsWith('grants.json.') && name.endsWith('.tmp'));
  const read = () => fs.readFileSync(file, 'utf8');
  return {
    state, controller, settings, prompted, answer, initial, read, staged,
    server: await pending,
    replace() { active = { ...active, serviceInstance: randomUUID() }; },
    readyToPublish() {
      const name = staged();
      return !!name && fs.statSync(path.join(directory, name)).size > 0;
    },
    async reopen() {
      await (await pending).close();
      active = { ...active, serviceInstance: randomUUID() };
      pending = start();
      return pending;
    },
  };
}

for (const loss of ['retire', 'replace', 'hold', 'revision', 'account', 'caller']) {
  test(`preference staged before ${loss} never reaches the grant file or its next writer`, async t => {
    const f = await fixture(t);
    let reached = false;
    const write = f.settings.setLocalAgentCreateVisibleSessions('one', true, () => {
      if (!f.readyToPublish()) return;
      reached = true;
      if (loss === 'caller') throw new Error('document retired');
      if (loss === 'retire') f.controller.abort();
      if (loss === 'replace') f.replace();
      if (loss === 'hold') f.state.held = true;
      if (loss === 'revision') f.state.revision++;
      if (loss === 'account') f.state.owner = 'next';
    });
    await assert.rejects(write, loss === 'caller' ? /document retired/ : /PERMISSION_DENIED/);
    assert.ok(reached);
    assert.equal(f.staged(), undefined);
    assert.equal(f.read(), f.initial);
    assert.equal(f.state.changed, 0);
    f.state.owner = 'synthetic';
    assert.equal(f.server.connections()[0]?.createVisibleSessions, undefined);
    const next = await f.reopen();
    assert.equal(f.read(), f.initial);
    assert.equal(next.connections()[0]?.createVisibleSessions, undefined);
  });
}

test('a second write preserves committed preferences and a reopened service retires old callers', async t => {
  const f = await fixture(t);
  const old = f.settings.capture();
  assert.deepEqual(await Promise.all(['one', 'two'].map(id =>
    f.settings.setLocalAgentCreateVisibleSessions(id, true))), [true, true]);
  assert.equal(f.state.changed, 2);
  await f.reopen();
  assert.equal(old.current(), false);
  assert.equal(await old.settings.setLocalAgentCreateVisibleSessions('one', false), false);
  assert.deepEqual((await f.settings.localAgentConnections()).map(row => row.createVisibleSessions), [true, true]);
  const revoke = f.settings.revokeLocalAgentConnections('one');
  await f.prompted.promise;
  f.answer.resolve(true);
  assert.equal(await revoke, true);
  await f.reopen();
  assert.deepEqual(await f.settings.localAgentConnections(), [
    { id: 'two', name: 'two', clientId: 'two', createVisibleSessions: true },
  ]);
});

for (const loss of ['account', 'hold', 'revision', 'restart', 'retire']) {
  test(`revoke-all cannot reuse a decision across ${loss}`, async t => {
    const f = await fixture(t);
    const revoke = f.settings.revokeLocalAgentConnections();
    await f.prompted.promise;
    if (loss === 'account') f.state.owner = 'next';
    if (loss === 'hold') f.state.held = true;
    if (loss === 'revision') f.state.revision++;
    if (loss === 'restart') await f.reopen();
    if (loss === 'retire') f.controller.abort();
    f.answer.resolve(true);
    assert.equal(await revoke, false);
    assert.equal(f.state.changed, 0);
    assert.equal(f.read(), f.initial);
  });
}

test('pairing cannot publish a grant after retirement between file staging and replacement', async t => {
  let staged = false;
  const f = await fixture(t, directory => {
    staged = fs.readdirSync(directory).some(name =>
      name.startsWith('grants.json.') && name.endsWith('.tmp') && fs.statSync(path.join(directory, name)).size > 0);
    return !staged;
  });
  async function rpc(method: string, params: object) {
    const res = await fetch(f.server.base + '/rpc', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ version: 1, method, params }),
    });
    assert.equal(res.status, 200);
    return res.json();
  }
  const { result } = await rpc('connect/start', { client: 'Synthetic test' });
  const response = await fetch(f.server.base + '/connect/' + result.id);
  await response.arrayBuffer();
  assert.equal(f.read() === f.initial, true, 'unexpected grant publication');
  assert.ok(staged);
  const poll = await rpc('connect/poll', { id: result.id, claim: result.claim });
  assert.equal(poll.result.state, 'denied');
  assert.equal('token' in poll.result, false);
  assert.deepEqual([...f.state.warnings], ['PAIR_FAILED', 'PAIR_EXPIRED']);
  assert.equal(f.staged(), undefined);
  assert.equal(f.state.changed, 0);
  assert.equal(f.read(), f.initial);
  assert.equal((await f.reopen()).connections().length, 2);
});
