import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import { collectScheduleChanges, scheduleChangesSent } from '../test-support/schedule-changes.js';

import { configureHostOwner } from '../agent/claude-auth.mjs';
import { hostBlobStore } from '../media-store.js';
import { collectTodaySpendPushes } from '../test-support/today-spend-pushes.js';
import { gatewayVideo, gatewayVideoPro, imageFixture, ownerA, ownerB, plugin } from './pluginCindyImage.fixture.js';

const videoFixture = (t: Parameters<typeof imageFixture>[0], options: Parameters<typeof imageFixture>[1] = {}) =>
  imageFixture(t, { video: ['generate', 'edit'], ...options });
type Fixture = Awaited<ReturnType<typeof videoFixture>>;

const notCharged = (f: Fixture) => {
  assert.equal(f.gw.posts, 0);
  assert.equal(f.a.invocations(), 0);
  assert.equal(f.a.charged(), 0);
  assert.deepEqual(f.a.settlements(), []);
  assert.equal(f.a.gallery(), 0);
};

const turn = () => new Promise<void>(resolve => setImmediate(resolve));

const WAIT_BUDGET_MS = 60_000;

async function until(check: () => boolean, label: string) {
  const started = performance.now();
  while (performance.now() - started < WAIT_BUDGET_MS) {
    if (check()) return;
    await turn();
  }
  assert.fail(`no progress while waiting for ${label}`);
}

async function quiet(turns = 500) {
  for (let attempt = 0; attempt < turns; attempt += 1) await turn();
}

async function queryUntilSettled(f: Fixture, jobId: unknown) {
  const started = performance.now();
  while (performance.now() - started < WAIT_BUDGET_MS) {
    const result = await f.send({ kind: 'query_job', jobId });
    if (result.status !== 'running') return result;
    await turn();
  }
  return assert.fail('no progress while waiting for the job to settle');
}

test('a gateway video lands in the plugin gallery and its final settlement is billed to the asking task', async t => {
  const f = await videoFixture(t);
  f.inFlight.set('call-1', { ghostId: plugin, sessionId: 'task-1', remoteHostId: null });
  const result = await f.send({ kind: 'gen_video', prompt: 'waves at dusk', callId: 'call-1' });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.model, gatewayVideo);
  assert.match(String(result.url), /^cindy-media:\/\/blobs\/[0-9a-f]{64}\.mp4$/);
  assert.deepEqual(result.videoParams, { durationSeconds: 4, resolution: '720p', ratio: '16:9', fps: 24, audio: true });
  assert.deepEqual(f.gw.paths, ['/video/tasks']);
  assert.deepEqual(f.gw.bodies[0], {
    content: [{ type: 'text', text: 'waves at dusk' }], duration: 4, resolution: '720p', ratio: '16:9', fps: 24,
    model: gatewayVideo,
  });
  assert.deepEqual(f.a.galleryHashes(), [result.hash]);
  assert.deepEqual(f.a.settlements(), [{ taskId: 'video-task-1', state: 'complete', charged: '1.5', sessionId: 'task-1' }]);
  assert.equal(f.a.charged(), 1.5);
  assert.equal(f.a.sessionCost('task-1'), 1.5);
  assert.deepEqual(f.holds, [{ callId: 'call-1', budgetMs: 360_000 }, { callId: 'call-1', released: true }]);
});

test('cancelling a pending video catalog wait ends the video request without reaching the gateway', async t => {
  const started = Promise.withResolvers<void>();
  const prepared = Promise.withResolvers<void>();
  const f = await videoFixture(t, {
    prepare: () => { started.resolve(); return prepared.promise; },
  });
  const controller = new AbortController();
  const pending = f.send({ kind: 'gen_video', prompt: 'p', callId: 'c1' }, controller.signal);
  try {
    await started.promise;
    controller.abort();
    const result = await Promise.race([pending, new Promise<null>(resolve => setImmediate(() => resolve(null)))]);
    assert.ok(result, 'the video request stayed waiting for the catalog after cancellation');
    assert.equal(result.ok, false);
    assert.match(String(result.message), /插件页面已不可用/);
    notCharged(f);
  } finally {
    prepared.resolve();
    await pending;
  }
});

test('a settled gateway video refreshes today\'s spend once for its account', async t => {
  const f = await videoFixture(t);
  const pushes = collectTodaySpendPushes(cleanup => t.after(cleanup));
  assert.equal((await f.send({ kind: 'gen_video', prompt: 'p', callId: 'c1' })).ok, true);
  await until(() => f.a.settlements()[0]?.state === 'complete', 'the settlement');
  await quiet();
  assert.equal(pushes.length, 1);
  assert.equal(pushes[0].ownerStamp?.dataOwnerId, ownerA);
  assert.equal(pushes[0].payload.money.amount, 1.5);
});

test('a video settled just before the account changes does not refresh the next account', async t => {
  const f = await videoFixture(t);
  let reads = 0;
  const pushes = collectTodaySpendPushes(cleanup => t.after(cleanup), () => { reads += 1; configureHostOwner({ userDataDir: f.root, ownerId: ownerB }); });
  await f.send({ kind: 'gen_video', prompt: 'p', callId: 'c1' });
  await until(() => reads > 0, 'the spend read');
  await quiet();
  assert.equal(f.a.charged(), 1.5);
  assert.deepEqual(pushes, []);
});

test('video parameters are checked against the gateway model before anything is sent', async t => {
  const f = await videoFixture(t);
  const duration = await f.send({ kind: 'gen_video', prompt: 'p', duration: 5, callId: 'c1' });
  assert.equal(duration.ok, false);
  assert.match(String(duration.message), /不支持/);
  const refMode = await f.send({ kind: 'gen_video', prompt: 'p', refMode: 'reference_image', callId: 'c2' });
  assert.match(String(refMode.message), /refMode 仅支持 edit_video/);
  notCharged(f);
  const chosen = await f.send({ kind: 'gen_video', prompt: 'p', duration: 8, resolution: '1080p', ratio: '9:16', audio: false, callId: 'c3' });
  assert.equal(chosen.ok, true, JSON.stringify(chosen));
  assert.deepEqual(f.gw.bodies[0], {
    content: [{ type: 'text', text: 'p' }], duration: 8, resolution: '1080p', ratio: '9:16', fps: 24, generate_audio: false,
    model: gatewayVideo,
  });
  assert.deepEqual(chosen.videoParams, { durationSeconds: 4, resolution: '720p', ratio: '9:16', fps: 24, audio: false });
});

test('a non-gateway video model or provider is refused before any gateway call and nothing is charged', async t => {
  const f = await videoFixture(t);
  for (const request of [{ providerId: 'xai' }, { model: 'grok-imagine-video' }, { model: gatewayVideo, providerId: 'openai' }]) {
    const result = await f.send({ kind: 'gen_video', prompt: 'p', callId: 'c1', ...request });
    assert.equal(result.ok, false, JSON.stringify(request));
    assert.equal(result.errorCode, 'UNSUPPORTED_CAPABILITY', JSON.stringify(request));
    assert.match(String(result.message), /没有扣费/);
  }
  notCharged(f);
});

test('the Host claims video generation, video editing and job queries once video is connected', async t => {
  const f = await videoFixture(t);
  for (const kind of ['gen_video', 'edit_video', 'query_job', 'gen_image', 'edit_image']) {
    assert.equal(f.requests.handles({ kind }), true, kind);
  }
});

test('a gateway video model that stops being available just before the call is refused without reaching the gateway', async t => {
  const f = await videoFixture(t);
  const push = f.holds.push.bind(f.holds);
  f.holds.push = (...items: typeof f.holds) => {
    f.access!.gateway.endpoint = '';
    return push(...items);
  };
  const result = await f.send({ kind: 'gen_video', prompt: 'p', callId: 'c1' });
  assert.equal(result.ok, false);
  assert.match(String(result.message), /视频模型不可用/);
  assert.equal(f.holds.length, 2);
  notCharged(f);
});

test('a plugin that did not declare video is refused in the Desktop wording', async t => {
  const f = await videoFixture(t, { video: ['generate'] });
  const result = await f.send({ kind: 'edit_video', prompt: 'p', hashes: ['a'.repeat(64)], callId: 'c1' });
  assert.equal(result.ok, false);
  assert.match(String(result.message), /本意识未声明视频「图生视频」能力/);
  notCharged(f);
});

test('edit_video turns the plugin gallery image into a first frame and refuses images owned by other plugins', async t => {
  const f = await videoFixture(t);
  const image = await f.send({ kind: 'gen_image', prompt: 'a still', callId: 'c0' });
  assert.equal(image.ok, true, JSON.stringify(image));
  const foreign = await f.imageOfAnotherPlugin();
  const refused = await f.send({ kind: 'edit_video', prompt: 'move', hashes: [foreign], callId: 'c1' });
  assert.match(String(refused.message), /源图不在本意识名下/);
  assert.equal(f.gw.paths.filter(item => item === '/video/tasks').length, 0);
  const result = await f.send({ kind: 'edit_video', prompt: 'move', hashes: [image.hash], callId: 'c2' });
  assert.equal(result.ok, true, JSON.stringify(result));
  const body = f.gw.bodies.at(-1)!;
  const content = body.content as Array<Record<string, unknown>>;
  assert.equal(content.length, 2);
  assert.equal(content[1]!.role, 'first_frame');
  assert.match(String((content[1]!.image_url as { url: string }).url), /^data:image\/png;base64,/);
  assert.equal(body.ratio, '16:9');
});

test('submit returns a job at once; query_job reports it running and then returns the finished video', async t => {
  const f = await videoFixture(t);
  const gate = f.holdGateway();
  const submitted = await f.send({ kind: 'gen_video', prompt: 'later', mode: 'submit', callId: 'c1' });
  assert.equal(submitted.ok, true, JSON.stringify(submitted));
  assert.equal(submitted.status, 'running');
  assert.equal(submitted.expectedSeconds, 120);
  assert.deepEqual(f.holds, []);
  await f.gw.received.promise;
  const running = await f.send({ kind: 'query_job', jobId: submitted.jobId });
  assert.equal(running.status, 'running');
  assert.equal(f.requests.anyInflightWork(), true);
  gate.open();
  const done = await queryUntilSettled(f, submitted.jobId);
  assert.equal(done.ok, true, JSON.stringify(done));
  assert.equal(done.model, gatewayVideo);
  assert.equal(f.requests.anyInflightWork(), false);
  assert.deepEqual(f.a.galleryHashes(), [done.hash]);
  const unknown = await f.send({ kind: 'query_job', jobId: 'missing-job' });
  assert.match(String(unknown.message), /查无此任务/);
});

test('a profile hold mid-video discards the result, writes nothing while held, and settles the charge after release', async t => {
  const f = await videoFixture(t);
  f.inFlight.set('call-1', { ghostId: plugin, sessionId: 'task-1', remoteHostId: null });
  const polls = f.holdPolls();
  const pending = f.send({ kind: 'gen_video', prompt: 'p', callId: 'call-1' });
  await polls.reached;
  assert.deepEqual(f.a.settlements(), [{ taskId: 'video-task-1', state: 'pending', charged: null, sessionId: 'task-1' }]);
  f.holdProfile();
  polls.open();
  const result = await pending;
  assert.equal(result.ok, false);
  assert.equal(f.gw.downloads, 0);
  assert.equal(f.a.gallery(), 0);
  f.gw.tasks.get('video-task-1')!.settled = true;
  assert.equal(f.a.makeSettlementsDue(), 1);
  const pollsBefore = f.gw.polls.length;
  f.videos!.settlement.start();
  await quiet();
  assert.equal(f.gw.polls.length, pollsBefore, 'no settlement lookup while Desktop holds the profile');
  assert.equal(f.a.settlements()[0]!.state, 'pending');
  assert.equal(f.a.charged(), 0);
  f.releaseProfile();
  f.videos!.settlement.start();
  await until(() => f.a.settlements()[0]!.state === 'complete', 'the settlement after release');
  assert.equal(f.a.charged(), 1.5);
  assert.equal(f.a.sessionCost('task-1'), 1.5);
});

test('a settlement still pending when the Host restarts is settled once model access is ready, with no plugin request', async t => {
  const f = await videoFixture(t);
  f.gw.settleOnContent = false;
  const result = await f.send({ kind: 'gen_video', prompt: 'p', callId: 'c1' });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(f.a.settlements()[0]!.state, 'pending');
  assert.equal(f.a.charged(), 0);
  let modelAccessReady = false;
  const next = f.restartVideos(() => modelAccessReady);
  f.gw.tasks.get('video-task-1')!.settled = true;
  assert.equal(f.a.makeSettlementsDue(), 1);
  const pollsBefore = f.gw.polls.length;
  next.settlement.start();
  await quiet();
  assert.equal(f.gw.polls.length, pollsBefore, 'nothing to reach the gateway with before model access is ready');
  modelAccessReady = true;
  next.settlement.start();
  await until(() => f.a.settlements()[0]!.state === 'complete', 'the recovered settlement');
  assert.equal(f.a.charged(), 1.5);
});

test('a page closed while the gateway accepts the video still records the charge, but the plugin gets no result', async t => {
  const f = await videoFixture(t);
  f.inFlight.set('call-1', { ghostId: plugin, sessionId: 'task-1', remoteHostId: null });
  const gateway = f.holdGateway();
  const pending = f.send({ kind: 'gen_video', prompt: 'p', callId: 'call-1' });
  await f.reachedGateway(pending);
  f.setLive(false);
  gateway.open();
  const result = await pending;
  assert.equal(result.ok, false);
  assert.match(String(result.message), /插件页面已不可用/);
  assert.equal(f.gw.downloads, 0);
  assert.equal(f.a.gallery(), 0);
  assert.deepEqual(f.a.settlements(), [{ taskId: 'video-task-1', state: 'pending', charged: null, sessionId: 'task-1' }]);
  f.gw.tasks.get('video-task-1')!.settled = true;
  assert.equal(f.a.makeSettlementsDue(), 1);
  f.videos!.settlement.start();
  await until(() => f.a.settlements()[0]!.state === 'complete', 'the settlement of the accepted task');
  assert.equal(f.a.charged(), 1.5);
  assert.equal(f.a.sessionCost('task-1'), 1.5);
});

test('a profile hold while the gateway accepts the video records nothing on the Host', async t => {
  const f = await videoFixture(t);
  const gateway = f.holdGateway();
  const pending = f.send({ kind: 'gen_video', prompt: 'p', callId: 'c1' });
  await f.reachedGateway(pending);
  f.holdProfile();
  gateway.open();
  const result = await pending;
  assert.equal(result.ok, false);
  assert.deepEqual(f.a.settlements(), []);
  assert.equal(f.a.charged(), 0);
  assert.equal(f.a.gallery(), 0);
});

test('an owner write drain while the gateway accepts the video records nothing on the Host', async t => {
  const f = await videoFixture(t);
  const gateway = f.holdGateway();
  const pending = f.send({ kind: 'gen_video', prompt: 'p', callId: 'c1' });
  await f.reachedGateway(pending);
  f.drainOwnerWrites();
  gateway.open();
  const result = await pending;
  assert.equal(result.ok, false);
  assert.ok(!f.a.invocationStates().includes('pending'), `ledger moved during the drain: ${f.a.invocationStates()}`);
  assert.deepEqual(f.a.settlements(), []);
  assert.equal(f.a.charged(), 0);
  assert.equal(f.a.gallery(), 0);
});

test('an owner write drain before the call refuses the video without reaching the gateway', async t => {
  const f = await videoFixture(t);
  f.drainOwnerWrites();
  const result = await f.send({ kind: 'gen_video', prompt: 'p', callId: 'c1' });
  assert.equal(result.ok, false);
  notCharged(f);
});

test('a profile hold that starts right after the settlement is written keeps the turn cost refresh from writing', async t => {
  const f = await videoFixture(t);
  f.inFlight.set('call-1', { ghostId: plugin, sessionId: 'task-1', remoteHostId: null });
  f.a.db.prepare("INSERT INTO messages(id,session_id,client_id,role,content,agent_meta,created_at) VALUES(?,?,?,'assistant',?,?,?)")
    .run('message-2', 'task-1', 'client-2', JSON.stringify('done'), '{}', Date.now() + 1);
  f.gw.settleOnContent = false;
  assert.equal((await f.send({ kind: 'gen_video', prompt: 'p', callId: 'call-1' })).ok, true);
  const turnMeta = () => String(f.a.db.prepare("SELECT agent_meta FROM messages WHERE id = 'message-2'").pluck().get());
  const registered = turnMeta();
  assert.match(registered, /videoSettlements/);
  const tx = f.a.client.tx.bind(f.a.client) as (...args: unknown[]) => Promise<unknown>;
  f.a.client.tx = (async (...args: unknown[]) => {
    const result = await tx(...args);
    if (args[0] === 'usage.writeVideoSettlement') f.holdProfile();
    return result;
  }) as typeof f.a.client.tx;
  t.after(() => { f.a.client.tx = tx as typeof f.a.client.tx; });
  f.gw.tasks.get('video-task-1')!.settled = true;
  assert.equal(f.a.makeSettlementsDue(), 1);
  f.videos!.settlement.start();
  await until(() => f.a.settlements()[0]!.state === 'complete', 'the settlement');
  await quiet();
  assert.equal(turnMeta(), registered);
});

test('a video paid for by an automation announces that automation when the charge settles', async t => {
  const f = await videoFixture(t);
  const changes = collectScheduleChanges(cleanup => t.after(cleanup));
  f.a.db.prepare("UPDATE messages SET agent_meta = ? WHERE id = 'message-1'")
    .run(JSON.stringify({ origin: { kind: 'scheduler', scheduleId: 'schedule-1', runId: 'run-1' } }));
  f.inFlight.set('call-1', { ghostId: plugin, sessionId: 'task-1', remoteHostId: null });
  assert.equal((await f.send({ kind: 'gen_video', prompt: 'p', callId: 'call-1' })).ok, true);
  await until(() => f.a.settlements()[0]?.state === 'complete', 'the settlement');
  await scheduleChangesSent();
  assert.deepEqual([...new Set(changes.map(change => change.scheduleId))], ['schedule-1']);
});

test('settlement recovery never writes into another account database', async t => {
  const f = await videoFixture(t);
  f.gw.settleOnContent = false;
  assert.equal((await f.send({ kind: 'gen_video', prompt: 'p', callId: 'c1' })).ok, true);
  f.videos!.settlement.stop();
  f.gw.tasks.get('video-task-1')!.settled = true;
  f.a.makeSettlementsDue();
  const b = await f.switchDatabase();
  const pollsBefore = f.gw.polls.length;
  f.videos!.settlement.start();
  await quiet();
  assert.equal(f.gw.polls.length, pollsBefore);
  assert.equal(f.a.settlements()[0]!.state, 'pending');
  assert.deepEqual(b.settlements(), []);
  assert.equal(b.charged(), 0);
});

test('a settlement lookup still in flight when the owner database switches writes into neither database', async t => {
  const f = await videoFixture(t);
  f.gw.settleOnContent = false;
  assert.equal((await f.send({ kind: 'gen_video', prompt: 'p', callId: 'c1' })).ok, true);
  f.videos!.settlement.stop();
  f.gw.tasks.get('video-task-1')!.settled = true;
  assert.equal(f.a.makeSettlementsDue(), 1);
  const polls = f.holdPolls();
  f.videos!.settlement.start();
  await polls.reached;
  const b = await f.switchDatabase();
  polls.open();
  await quiet(3_000);
  assert.equal(f.a.settlements()[0]!.state, 'pending');
  assert.equal(f.a.charged(), 0);
  assert.deepEqual(b.settlements(), []);
  assert.equal(b.charged(), 0);
});

test('closing the plugin page mid-video discards the result without downloading it', async t => {
  const f = await videoFixture(t);
  const polls = f.holdPolls();
  const pending = f.send({ kind: 'gen_video', prompt: 'p', callId: 'c1' });
  await polls.reached;
  f.setLive(false);
  polls.open();
  const result = await pending;
  assert.equal(result.ok, false);
  assert.match(String(result.message), /插件页面已不可用/);
  assert.equal(f.gw.downloads, 0);
  assert.equal(f.a.gallery(), 0);
});

test('a page closed while the finished video downloads keeps its charge pending, and recovery bills it to the asking task', async t => {
  const f = await videoFixture(t);
  f.inFlight.set('call-1', { ghostId: plugin, sessionId: 'task-1', remoteHostId: null });
  f.gw.onContent = () => f.setLive(false);
  const result = await f.send({ kind: 'gen_video', prompt: 'p', callId: 'call-1' });
  assert.equal(result.ok, false);
  assert.match(String(result.message), /插件页面已不可用/);
  assert.equal(f.gw.downloads, 1);
  assert.equal(f.a.gallery(), 0);
  assert.deepEqual(f.a.settlements(), [{ taskId: 'video-task-1', state: 'pending', charged: null, sessionId: 'task-1' }]);
  assert.equal(f.a.makeSettlementsDue(), 1);
  f.videos!.settlement.start();
  await until(() => f.a.settlements()[0]!.state === 'complete', 'the recovered settlement');
  assert.equal(f.a.charged(), 1.5);
  assert.equal(f.a.sessionCost('task-1'), 1.5);
});

test('reference images over the per-call size budget are refused before the gateway is called', async t => {
  const f = await videoFixture(t);
  const image = await f.send({ kind: 'gen_image', prompt: 'a still', callId: 'c0' });
  assert.equal(image.ok, true, JSON.stringify(image));
  fs.truncateSync(hostBlobStore.resolveSafe(String(image.url)).absPath, 101 * 1024 * 1024);
  const result = await f.send({ kind: 'edit_video', prompt: 'move', hashes: [image.hash], refMode: 'reference_image', callId: 'c1' });
  assert.equal(result.ok, false);
  assert.match(String(result.message), /参考图总大小 101\.0MB 超过单次上限 100\.0MB/);
  assert.equal(f.gw.paths.includes('/video/tasks'), false);
  assert.deepEqual(f.a.settlements(), []);
});

test('each gateway video model brings its own expected time to the job and to the pipe call hold', async t => {
  const f = await videoFixture(t);
  const submitted = await f.send({ kind: 'gen_video', prompt: 'p', model: gatewayVideoPro, mode: 'submit', callId: 'c1' });
  assert.equal(submitted.expectedSeconds, 300);
  assert.equal((await queryUntilSettled(f, submitted.jobId)).ok, true);
  const sync = await f.send({ kind: 'gen_video', prompt: 'p', model: gatewayVideoPro, callId: 'c2' });
  assert.equal(sync.ok, true, JSON.stringify(sync));
  assert.deepEqual(f.holds, [{ callId: 'c2', budgetMs: 900_000 }, { callId: 'c2', released: true }]);
  assert.deepEqual(f.gw.bodies.map(body => body.model), [gatewayVideoPro, gatewayVideoPro]);
});

test('a Desktop takeover that ends before the video finishes still discards the result', async t => {
  const f = await videoFixture(t);
  const polls = f.holdPolls();
  const pending = f.send({ kind: 'gen_video', prompt: 'p', callId: 'c1' });
  await polls.reached;
  f.holdProfile();
  f.releaseProfile();
  polls.open();
  const result = await pending;
  assert.equal(result.ok, false);
  assert.equal(f.gw.downloads, 0);
  assert.equal(f.a.gallery(), 0);
});

test('a settlement lookup that straddles a Desktop takeover writes nothing; the next Host lease settles it', async t => {
  const f = await videoFixture(t);
  f.gw.settleOnContent = false;
  assert.equal((await f.send({ kind: 'gen_video', prompt: 'p', callId: 'c1' })).ok, true);
  f.videos!.settlement.stop();
  f.gw.tasks.get('video-task-1')!.settled = true;
  f.a.makeSettlementsDue();
  const polls = f.holdPolls();
  f.videos!.settlement.start();
  await polls.reached;
  f.holdProfile();
  f.releaseProfile();
  polls.open();
  await quiet(3_000);
  assert.equal(f.a.settlements()[0]!.state, 'pending');
  assert.equal(f.a.charged(), 0);
  f.videos!.settlement.start();
  await until(() => f.a.settlements()[0]!.state === 'complete', 'the settlement under the new lease');
  assert.equal(f.a.charged(), 1.5);
});
