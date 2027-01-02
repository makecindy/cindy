import assert from 'node:assert/strict';
import { test } from 'node:test';

import { collectScheduleChanges, scheduleChangesSent } from '../test-support/schedule-changes.js';
import { gatewayImage, gatewayImageHd, imageFixture, ownImage, plugin } from './pluginCindyImage.fixture.js';
import { pluginTaskSourceSessionId } from './pluginCindyImageCore.js';

const notCharged = (f: Awaited<ReturnType<typeof imageFixture>>) => {
  assert.equal(f.gw.posts, 0);
  assert.equal(f.a.invocations(), 0);
  assert.equal(f.a.charged(), 0);
  assert.equal(f.a.sessionCost('task-1'), 0);
  assert.equal(f.a.gallery(), 0);
};

test('a gateway image lands in the plugin gallery and is billed to the task that asked for it', async t => {
  const f = await imageFixture(t);
  f.inFlight.set('call-1', { ghostId: plugin, sessionId: 'task-1', remoteHostId: null });
  const result = await f.send({ kind: 'gen_image', prompt: 'a calm blue fox', callId: 'call-1' });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.model, gatewayImage);
  assert.match(String(result.url), /^cindy-media:\/\/blobs\/[0-9a-f]{64}\.png$/);
  assert.deepEqual([result.width, result.height], [40, 24]);
  assert.deepEqual(f.gw.paths, ['/images/generations']);
  assert.deepEqual(f.a.galleryHashes(), [result.hash]);
  assert.equal(f.a.invocations(), 1);
  assert.equal(f.a.charged(), 0.25);
  assert.equal(f.a.sessionCost('task-1'), 0.25);
});

test('cancelling a pending image catalog wait ends the image request without reaching the gateway', async t => {
  const started = Promise.withResolvers<void>();
  const prepared = Promise.withResolvers<void>();
  const f = await imageFixture(t, {
    prepare: () => { started.resolve(); return prepared.promise; },
  });
  const controller = new AbortController();
  const pending = f.send({ kind: 'gen_image', prompt: 'p', callId: 'c1' }, controller.signal);
  try {
    await started.promise;
    controller.abort();
    const result = await Promise.race([pending, new Promise<null>(resolve => setImmediate(() => resolve(null)))]);
    assert.ok(result, 'the image request stayed waiting for the catalog after cancellation');
    assert.equal(result.ok, false);
    assert.match(String(result.message), /插件页面已不可用/);
    notCharged(f);
  } finally {
    prepared.resolve();
    await pending;
  }
});

test('an image paid for by an automation announces that automation once', async t => {
  const f = await imageFixture(t);
  const changes = collectScheduleChanges(cleanup => t.after(cleanup));
  f.a.db.prepare("UPDATE messages SET agent_meta = ? WHERE id = 'message-1'")
    .run(JSON.stringify({ origin: { kind: 'scheduler', scheduleId: 'schedule-1', runId: 'run-1' } }));
  f.inFlight.set('call-1', { ghostId: plugin, sessionId: 'task-1', remoteHostId: null });
  assert.equal((await f.send({ kind: 'gen_image', prompt: 'p', callId: 'call-1' })).ok, true);
  await scheduleChangesSent();
  assert.deepEqual(changes.map(change => change.scheduleId), ['schedule-1']);
});

test('tiers and explicit gateway models pick models the way Desktop does', async t => {
  const f = await imageFixture(t);
  const best = await f.send({ kind: 'gen_image', prompt: 'p', tier: 'best', callId: 'c1' });
  assert.equal(best.ok, true, JSON.stringify(best));
  assert.equal(best.model, gatewayImage);
  const explicit = await f.send({ kind: 'gen_image', prompt: 'p', model: gatewayImageHd, providerId: 'xd', callId: 'c2' });
  assert.equal(explicit.ok, true, JSON.stringify(explicit));
  assert.equal(explicit.model, gatewayImageHd);
  assert.deepEqual(f.gw.bodies.map(body => body.model), [gatewayImage, gatewayImageHd]);
  assert.equal(f.a.gallery(), 2);
  assert.equal(f.a.sessionCost('task-1'), 0);
});

test('a non-gateway model or provider is refused before any gateway call and nothing is charged', async t => {
  const f = await imageFixture(t, { ownModel: true });
  f.inFlight.set('call-1', { ghostId: plugin, sessionId: 'task-1', remoteHostId: null });
  for (const request of [
    { model: ownImage },
    { providerId: 'openai' },
    { model: gatewayImage, providerId: 'openai' },
    { model: 'no-such-image-model' },
  ]) {
    const result = await f.send({ kind: 'gen_image', prompt: 'p', callId: 'call-1', ...request });
    assert.equal(result.ok, false, JSON.stringify(request));
    assert.equal(result.errorCode, 'UNSUPPORTED_CAPABILITY', JSON.stringify(request));
    assert.match(String(result.message), /没有扣费/);
  }
  notCharged(f);
});

test('signed out with only own image models reports no candidate in the Desktop wording', async t => {
  const f = await imageFixture(t, { ownModel: true, gatewayDisabled: true, signedIn: false });
  const result = await f.send({ kind: 'gen_image', prompt: 'p', callId: 'c1' });
  assert.equal(result.errorCode, 'NO_CANDIDATE');
  assert.equal(result.message, '当前没有可用的图像模型：Cindy 模型服务未登录，其他已连接的供应商也没有可用的图像模型。'
    + '请如实告知用户：登录 Cindy，或在设置中连接或启用支持图像的模型后再试。');
  notCharged(f);
});

test('signed in with an empty gateway image list says the catalog is temporarily unavailable, not signed out', async t => {
  const f = await imageFixture(t, { ownModel: true, gatewayDisabled: true });
  const result = await f.send({ kind: 'gen_image', prompt: 'p', callId: 'c1' });
  assert.equal(result.ok, false);
  assert.notEqual(result.errorCode, 'NO_CANDIDATE');
  assert.match(String(result.message), /模型目录暂时取不到/);
  notCharged(f);
});

test('signed out with no gateway models reports no candidate without calling anything', async t => {
  const f = await imageFixture(t, { gatewayDisabled: true, signedIn: false });
  const result = await f.send({ kind: 'gen_image', prompt: 'p', callId: 'c1' });
  assert.equal(result.errorCode, 'NO_CANDIDATE');
  notCharged(f);
});

test('while model access is still syncing the Host says try later instead of no candidate', async t => {
  const f = await imageFixture(t, { gatewayDisabled: true, signedIn: false, syncing: true });
  const result = await f.send({ kind: 'gen_image', prompt: 'p', callId: 'c1' });
  assert.equal(result.ok, false);
  assert.notEqual(result.errorCode, 'NO_CANDIDATE');
  assert.match(String(result.message), /模型目录暂时取不到/);
  notCharged(f);
});

test('spend stays off the task when the call came from a remote host or carries no in-flight call', async t => {
  const f = await imageFixture(t);
  f.inFlight.set('remote-call', { ghostId: plugin, sessionId: 'task-1', remoteHostId: 'other-host' });
  f.inFlight.set('foreign-call', { ghostId: 'someone-else', sessionId: 'task-1', remoteHostId: null });
  for (const callId of ['remote-call', 'foreign-call', 'unknown-call']) {
    const result = await f.send({ kind: 'gen_image', prompt: 'p', callId });
    assert.equal(result.ok, true, JSON.stringify(result));
  }
  assert.equal(f.a.charged(), 0.75);
  assert.equal(f.a.sessionCost('task-1'), 0);
});

test('task attribution needs the dispatcher and the in-flight call to agree on plugin, task and host', () => {
  const attribute = (pending: string | null, call: { ghostId: string; sessionId: string | null; remoteHostId?: string | null } | null) =>
    pluginTaskSourceSessionId(plugin, 'call-1', { pendingSession: () => pending, callInfo: () => call });
  assert.equal(attribute('task-1', { ghostId: plugin, sessionId: 'task-1', remoteHostId: null }), 'task-1');
  assert.equal(attribute('task-1', { ghostId: 'another-plugin', sessionId: 'task-1', remoteHostId: null }), undefined);
  assert.equal(attribute('task-1', { ghostId: plugin, sessionId: 'task-2', remoteHostId: null }), undefined);
  assert.equal(attribute('task-1', { ghostId: plugin, sessionId: 'task-1', remoteHostId: 'other-host' }), undefined);
  assert.equal(attribute('task-1', null), undefined);
  assert.equal(attribute(null, { ghostId: plugin, sessionId: 'task-1', remoteHostId: null }), undefined);
});

test('editing accepts only sources this plugin owns', async t => {
  const f = await imageFixture(t);
  const made = await f.send({ kind: 'gen_image', prompt: 'fox', callId: 'c1' });
  assert.equal(made.ok, true, JSON.stringify(made));
  const edited = await f.send({ kind: 'edit_image', prompt: 'make it red', hashes: [made.hash], callId: 'c2' });
  assert.equal(edited.ok, true, JSON.stringify(edited));
  assert.deepEqual(f.gw.paths, ['/images/generations', '/images/edits']);
  assert.equal(typeof f.gw.bodies[1]?.image, 'string');
  const foreign = await f.send({ kind: 'edit_image', prompt: 'p', hashes: ['a'.repeat(64)], callId: 'c3' });
  assert.equal(foreign.ok, false);
  assert.equal(foreign.message, '源图不在本意识名下(仅能改自己生成或画廊里的媒体)');
  const others = await f.send({ kind: 'edit_image', prompt: 'p', hashes: [await f.imageOfAnotherPlugin()], callId: 'c4' });
  assert.equal(others.ok, false);
  assert.equal(others.message, '源图不在本意识名下(仅能改自己生成或画廊里的媒体)');
  assert.equal(f.gw.posts, 2);
});

test('a plugin that did not declare editing cannot edit', async t => {
  const f = await imageFixture(t, { declared: ['generate'] });
  const made = await f.send({ kind: 'gen_image', prompt: 'fox', callId: 'c1' });
  assert.equal(made.ok, true, JSON.stringify(made));
  const refused = await f.send({ kind: 'edit_image', prompt: 'p', hashes: [made.hash], callId: 'c2' });
  assert.equal(refused.ok, false);
  assert.deepEqual(f.gw.paths, ['/images/generations']);
});

test('the per-plugin concurrency limit turns away a second image while the first is running', async t => {
  const f = await imageFixture(t);
  f.limitInflight(1);
  const gate = f.holdGateway();
  const first = f.send({ kind: 'gen_image', prompt: 'p', callId: 'c1' });
  await f.reachedGateway(first);
  const second = await f.send({ kind: 'gen_image', prompt: 'p', callId: 'c2' });
  assert.equal(second.ok, false);
  assert.equal(second.message, '同时进行的代办已达上限(1 单),请稍后再试');
  gate.open();
  assert.equal((await first).ok, true);
  assert.equal(f.gw.posts, 1);
});

test('two images sent at the same moment still respect a concurrency limit of one', async t => {
  const f = await imageFixture(t);
  f.limitInflight(1);
  const gate = f.holdGateway();
  const both = [
    f.send({ kind: 'gen_image', prompt: 'p', callId: 'c1' }),
    f.send({ kind: 'gen_image', prompt: 'p', callId: 'c2' }),
  ];
  const refused = await Promise.race(both);
  assert.equal(refused.ok, false);
  assert.equal(refused.message, '同时进行的代办已达上限(1 单),请稍后再试');
  gate.open();
  const results = await Promise.all(both);
  assert.deepEqual(results.map(result => result.ok).sort(), [false, true]);
  assert.equal(f.gw.posts, 1);
  assert.equal(f.a.gallery(), 1);
});

test('switching accounts mid-generation discards the image and writes nothing into either account', async t => {
  const f = await imageFixture(t);
  const gate = f.holdGateway();
  const pending = f.send({ kind: 'gen_image', prompt: 'p', callId: 'c1' });
  await f.reachedGateway(pending);
  const b = await f.switchDatabase();
  gate.open();
  const result = await pending;
  assert.equal(result.ok, false);
  assert.match(String(result.message), /账号/);
  assert.equal(f.a.gallery(), 0);
  assert.equal(f.a.charged(), 0);
  assert.equal(b.gallery(), 0);
  assert.equal(b.invocations(), 0);
  assert.equal(b.charged(), 0);
});

test('a Desktop hold mid-generation discards the image; a fresh request after release works', async t => {
  const f = await imageFixture(t);
  const gate = f.holdGateway();
  const pending = f.send({ kind: 'gen_image', prompt: 'p', callId: 'c1' });
  await f.reachedGateway(pending);
  f.holdProfile();
  gate.open();
  const held = await pending;
  assert.equal(held.ok, false);
  assert.equal(f.a.gallery(), 0);
  assert.equal(f.a.charged(), 0);
  f.releaseProfile();
  f.gw.held = null;
  const after = await f.send({ kind: 'gen_image', prompt: 'p', callId: 'c2' });
  assert.equal(after.ok, true, JSON.stringify(after));
  assert.equal(f.a.gallery(), 1);
  assert.equal(f.a.charged(), 0.25);
});

test('an owner write drain mid-generation keeps the image out of the gallery and uncharged; a request after the drain works', async t => {
  const f = await imageFixture(t);
  const gate = f.holdGateway();
  const pending = f.send({ kind: 'gen_image', prompt: 'p', callId: 'c1' });
  await f.reachedGateway(pending);
  f.drainOwnerWrites();
  gate.open();
  const drained = await pending;
  assert.equal(drained.ok, false);
  assert.equal(f.a.gallery(), 0);
  assert.equal(f.a.charged(), 0);
  assert.ok(!f.a.invocationStates().includes('complete'), `ledger completed during the drain: ${f.a.invocationStates()}`);
  f.endOwnerWriteDrain();
  f.gw.held = null;
  const after = await f.send({ kind: 'gen_image', prompt: 'p', callId: 'c2' });
  assert.equal(after.ok, true, JSON.stringify(after));
  assert.equal(f.a.gallery(), 1);
  assert.equal(f.a.charged(), 0.25);
});

test('a Desktop hold that ends before the gateway answers still writes neither the image nor the charge', async t => {
  const f = await imageFixture(t);
  f.inFlight.set('c1', { ghostId: plugin, sessionId: 'task-1', remoteHostId: null });
  const gate = f.holdGateway();
  const pending = f.send({ kind: 'gen_image', prompt: 'p', callId: 'c1' });
  await f.reachedGateway(pending);
  f.holdProfile();
  f.releaseProfile();
  gate.open();
  const result = await pending;
  assert.equal(result.ok, false);
  assert.equal(f.a.gallery(), 0);
  assert.equal(f.a.charged(), 0);
  assert.equal(f.a.sessionCost('task-1'), 0);
});

test('a Desktop hold that starts right after the charge is written keeps the turn cost refresh from writing', async t => {
  const f = await imageFixture(t);
  f.inFlight.set('call-1', { ghostId: plugin, sessionId: 'task-1', remoteHostId: null });
  f.a.db.prepare("INSERT INTO messages(id,session_id,client_id,role,content,agent_meta,created_at) VALUES(?,?,?,'assistant',?,?,?)")
    .run('message-2', 'task-1', 'client-2', JSON.stringify('done'), '{}', Date.now() + 1);
  const turnMeta = () => String(f.a.db.prepare("SELECT agent_meta FROM messages WHERE id = 'message-2'").pluck().get());
  assert.equal((await f.send({ kind: 'gen_image', prompt: 'p', callId: 'call-1' })).ok, true);
  const first = turnMeta();
  assert.notEqual(first, '{}');
  const tx = f.a.client.tx.bind(f.a.client) as (...args: unknown[]) => Promise<unknown>;
  f.a.client.tx = (async (...args: unknown[]) => {
    const result = await tx(...args);
    if (args[0] === 'usage.recordMediaSpend') f.holdProfile();
    return result;
  }) as typeof f.a.client.tx;
  t.after(() => { f.a.client.tx = tx as typeof f.a.client.tx; });
  const held = await f.send({ kind: 'gen_image', prompt: 'p', callId: 'call-1' });
  assert.equal(held.ok, false);
  assert.equal(f.a.sessionCost('task-1'), 0.5);
  assert.equal(turnMeta(), first);
});

test('closing the plugin page mid-generation discards the image but keeps the real charge on the task', async t => {
  const f = await imageFixture(t);
  f.inFlight.set('c1', { ghostId: plugin, sessionId: 'task-1', remoteHostId: null });
  const gate = f.holdGateway();
  const pending = f.send({ kind: 'gen_image', prompt: 'p', callId: 'c1' });
  await f.reachedGateway(pending);
  f.setLive(false);
  gate.open();
  const result = await pending;
  assert.equal(result.ok, false);
  assert.match(String(result.message), /插件页面已不可用/);
  assert.equal(f.a.gallery(), 0);
  assert.equal(f.a.charged(), 0.25);
  assert.equal(f.a.sessionCost('task-1'), 0.25);
});

test('a result download that needs the user to confirm fails closed', async t => {
  const f = await imageFixture(t);
  f.gw.resultUrl = 'https://cdn.unlisted-fixture.invalid/result.png';
  const result = await f.send({ kind: 'gen_image', prompt: 'p', callId: 'c1' });
  assert.equal(result.ok, false);
  assert.match(String(result.message), /需要用户确认/);
  assert.equal(f.a.gallery(), 0);
});

test('video kinds and job queries stay unsupported on the Host', async t => {
  const f = await imageFixture(t);
  for (const kind of ['gen_video', 'edit_video', 'query_job']) {
    assert.equal(f.requests.handles({ kind }), false, kind);
  }
  assert.equal(f.requests.handles({ kind: 'gen_image' }), true);
  assert.equal(f.requests.handles({ kind: 'edit_image' }), true);
});

test('an image request counts as running from the paid gateway call until its result is back', async t => {
  const f = await imageFixture(t);
  assert.equal(f.requests.anyInflightWork(), false);
  const gateway = f.holdGateway();
  const pending = f.send({ kind: 'gen_image', prompt: 'p', callId: 'call-1' });
  await f.reachedGateway(pending);
  assert.equal(f.requests.anyInflightWork(), true);
  gateway.open();
  assert.equal((await pending).ok, true);
  assert.equal(f.requests.anyInflightWork(), false);
});
