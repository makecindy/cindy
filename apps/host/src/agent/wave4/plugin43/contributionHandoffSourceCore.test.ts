import assert from 'node:assert/strict';
import fs from 'node:fs';
import { attached, createHandoffHarness } from './contributionHandoff.fixture.js';

attached('Host executes contributions only after the original window seals Desktop, and returns writes after draining', async (t, windowAttach) => {
  const f = await createHandoffHarness(t, { windowAttach });
  const a = await f.openWindow();
  const refused = await a.exec('plugin-contributions:prepare', { instanceId: f.instanceId });
  assert.notEqual(refused.status, 200, 'no receipt, no Host write');
  assert.deepEqual(fs.readdirSync(f.tempDir), []);
  assert.deepEqual(f.backend.hits, []);
  f.open();

  await f.client.ensure(a.window, a.call);
  f.sealed();
  const sealed = f.writers.current().receipt!;
  assert.ok(fs.existsSync(f.markerFile), 'the seal is on disk before the Host may write');

  const first = await a.exec('plugin-contributions:prepare', { instanceId: f.instanceId });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal((await a.exec('plugin-contributions:discard', first.body.result.preparedId)).status, 200);
  const second = await a.exec('plugin-contributions:prepare', { instanceId: f.instanceId });
  assert.equal(second.status, 200, JSON.stringify(second.body));
  const id = second.body.result.preparedId as string;
  assert.equal((await a.exec('plugin-contributions:submit', id)).status, 200);
  const done = await f.boot.waitComplete(a, id);
  assert.equal(done.operation?.status, 'succeeded');
  await f.waitTempEmpty();
  assert.equal(fs.readFileSync(f.journal(), 'utf8'), '[]');

  await f.client.ensure(a.window, a.call);
  assert.equal(f.writers.current().receipt?.handoffId, sealed.handoffId, 'the same window keeps its handoff');
  assert.equal(await f.client.reclaim(a.call), true);
  f.open();
  assert.equal(fs.existsSync(f.markerFile), false);
  assert.notEqual((await a.exec('plugin-contributions:prepare', { instanceId: f.instanceId })).status, 200,
    'the Host stops after handing writes back');
  const late = await a.handoff('plugin-contributions:handoff-accept', sealed);
  assert.equal(late.status, 200);
  assert.equal(late.body.result.accepted, false, 'a late copy of the returned receipt never reopens Host writes');
  assert.notEqual((await a.exec('plugin-contributions:prepare', { instanceId: f.instanceId })).status, 200);
});

attached('a paused profile or a moved hold generation stops Host writes and old or repeated receipts stay refused', async (t, windowAttach) => {
  const f = await createHandoffHarness(t, { windowAttach });
  const a = await f.openWindow();
  await f.client.ensure(a.window, a.call);
  const old = f.writers.current().receipt!;
  assert.equal((await a.handoff('plugin-contributions:handoff-accept', old)).body.result.accepted, false, 'duplicate');
  assert.equal((await a.exec('plugin-contributions:prepare', { instanceId: f.instanceId })).status, 200);

  f.state.generation++;
  assert.notEqual((await a.exec('plugin-contributions:prepare', { instanceId: f.instanceId })).status, 200);
  assert.equal((await a.handoff('plugin-contributions:handoff-accept', old)).body.result.accepted, false);
  assert.notEqual((await a.exec('plugin-contributions:prepare', { instanceId: f.instanceId })).status, 200);
  f.sealed();

  assert.equal(await f.client.reclaim(a.call), true);
  await f.client.ensure(a.window, a.call);
  assert.notEqual(f.writers.current().receipt?.handoffId, old.handoffId);
  assert.equal((await a.exec('plugin-contributions:prepare', { instanceId: f.instanceId })).status, 200,
    'a fresh handoff in the current generation is accepted');

  assert.equal(await f.client.reclaim(a.call), true);
  const issued = await a.call('plugin-contributions:handoff-issue') as { challenge: string };
  const receipt = await f.writers.seal(a.window, {
    accountDigest: old.accountDigest, profile: old.profile,
  }, issued.challenge);
  f.state.generation++;
  assert.equal((await a.handoff('plugin-contributions:handoff-accept', receipt)).body.result.accepted, false,
    'a receipt signed before the generation moved is refused at first acceptance');
  f.sealed();
  assert.notEqual((await a.exec('plugin-contributions:prepare', { instanceId: f.instanceId })).status, 200);
  assert.equal(await f.client.reclaim(a.call), true);
  f.open();
});

attached('account switch, disconnect and window replacement never double write, and a new window can take over after the Host answers', async (t, windowAttach) => {
  const f = await createHandoffHarness(t, { windowAttach });
  const a = await f.openWindow();
  await f.client.ensure(a.window, a.call);
  const old = f.writers.current().receipt!;

  a.disconnect();
  const b = await f.openWindow();
  assert.notEqual((await b.exec('plugin-contributions:prepare', { instanceId: f.instanceId })).status, 200,
    'a disconnected original window no longer authorizes Host writes');
  f.sealed();
  assert.equal((await b.handoff('plugin-contributions:handoff-accept', old)).body.result.accepted, false);
  await f.client.ensure(b.window, b.call);
  assert.notEqual(f.writers.current().receipt?.handoffId, old.handoffId);
  assert.equal((await b.exec('plugin-contributions:prepare', { instanceId: f.instanceId })).status, 200);

  f.switchAccount('fixture-2');
  f.backend.switchUser('fixture-2');
  const c = await f.openWindow();
  assert.notEqual((await c.exec('plugin-contributions:prepare', { instanceId: f.instanceId })).status, 200,
    'the previous account receipt does not authorize the next account');
  f.sealed();
  assert.equal(await f.client.reclaim(c.call), true);
  f.open();
});

attached('Desktop stays sealed while the Host drains accepted work, and a Desktop restart waits for that Host answer', async (t, windowAttach) => {
  const f = await createHandoffHarness(t, { windowAttach });
  const a = await f.openWindow();
  await f.client.ensure(a.window, a.call);
  const prepared = await a.exec('plugin-contributions:prepare', { instanceId: f.instanceId });
  const id = prepared.body.result.preparedId as string;
  const gate = Promise.withResolvers<void>(), entered = Promise.withResolvers<void>();
  f.state.afterFetch = async pathname => {
    if (pathname.endsWith('/prepare')) { entered.resolve(); await gate.promise; }
  };
  assert.equal((await a.exec('plugin-contributions:submit', id)).status, 200);
  await entered.promise;

  const restarted = f.desktopWriters();
  assert.throws(() => restarted.enter(), /moved to the execution Host/, 'a restarted Desktop keeps the seal');
  let settled = false;
  const returning = f.client.reclaim(a.call).then(value => { settled = true; return value; });
  f.sealed();
  assert.notEqual((await a.exec('plugin-contributions:prepare', { instanceId: f.instanceId })).status, 200,
    'the Host refuses new work while it drains');
  assert.notEqual((await a.exec('plugin-contributions:discard', id)).status, 200);
  assert.equal(settled, false, 'the handback waits for accepted work');
  gate.resolve();
  assert.equal(await returning, true);
  f.open();
  assert.ok(!fs.existsSync(f.journal()) || fs.readFileSync(f.journal(), 'utf8') === '[]',
    'the drained Host leaves no pending commit behind');
  assert.equal(f.backend.uploads.length, 0, 'the stopped submission never uploads after the handback');
  assert.equal(restarted.hostExited('another-host'), false, 'another Host instance cannot reopen the seal');
  f.desktopWriters().enter()();
});
