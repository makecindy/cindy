import assert from 'node:assert/strict';
import { test } from 'node:test';

import { configureHostOwner } from '../agent/claude-auth.mjs';
import {
  JPEG,
  MP4,
  SPEECH,
  WEBP,
  gatewayImage,
  gatewayImageAsyncEdit,
  gatewayImageGenerateOnly,
  gatewayImageMultipart,
  gatewayKey,
  gatewaySpeech,
  gatewayTranscribe,
  gatewayVideo,
  gatewayVideoPro,
  imageFixture,
  otherPlugin,
  ownImage,
  ownerB,
  plugin,
  unapprovedPlugin,
} from './pluginCindyImage.fixture.js';

const mediaFixture = (t: Parameters<typeof imageFixture>[0], options: Parameters<typeof imageFixture>[1] = {}) =>
  imageFixture(t, { video: ['generate', 'edit'], mediaRequest: true, ...options });
type Fixture = Awaited<ReturnType<typeof mediaFixture>>;

const direct = (f: Fixture, request: Record<string, unknown>, id = plugin) => f.sendAs(id, { kind: 'media_request', ...request });
const drawImage = { operation: 'image.generate', model: gatewayImage, body: { prompt: 'a lighthouse' } };
const makeVideo = { operation: 'video.generate', model: gatewayVideo, body: { content: [{ type: 'text', text: 'waves' }] } };
const SLOT_DENIED = { ok: false, errorCode: 'PERMISSION_DENIED', message: '插件或账号未获准直接调用 Cindy AI 媒体能力' };
const DENIED = { ok: false, errorCode: 'PERMISSION_DENIED', message: '插件或账号未获准调用此媒体操作或模型' };
const JOB_UNAVAILABLE = { ok: false, errorCode: 'JOB_UNAVAILABLE', message: '视频任务引用无效或已过期' };

const askingTask = (f: Fixture) => f.inFlight.set('call-1', { ghostId: plugin, sessionId: 'task-1', remoteHostId: null });

const nothingSent = (f: Fixture) => {
  assert.equal(f.gw.posts, 0);
  assert.equal(f.a.charged(), 0);
  assert.deepEqual(f.a.settlements(), []);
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

test('the Host claims media_request only where gateway video is connected', async t => {
  const f = await mediaFixture(t);
  assert.equal(f.requests.handles({ kind: 'media_request' }), true);
});

test('without gateway video the Host leaves media_request unclaimed', async t => {
  const f = await imageFixture(t);
  assert.equal(f.requests.handles({ kind: 'media_request' }), false);
});

test('an approved plugin draws a gateway image directly and the asking task is charged once', async t => {
  const f = await mediaFixture(t);
  askingTask(f);
  const result = await direct(f, { ...drawImage, callId: 'call-1' });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.status, 200);
  assert.equal(result.encoding, 'utf8');
  assert.equal(typeof JSON.parse(String(result.body)).image, 'string');
  assert.deepEqual(f.gw.paths, ['/images/generations']);
  assert.deepEqual(f.gw.bodies, [{ prompt: 'a lighthouse', model: gatewayImage }]);
  assert.equal(f.a.charged(), 0.25);
  assert.equal(f.a.sessionCost('task-1'), 0.25);
  assert.equal(f.a.gallery(), 0);
});

test('cancelling a pending media request catalog wait ends the request without reaching the gateway', async t => {
  const started = Promise.withResolvers<void>();
  const prepared = Promise.withResolvers<void>();
  const f = await mediaFixture(t, {
    prepare: () => { started.resolve(); return prepared.promise; },
  });
  const controller = new AbortController();
  const pending = f.sendAs(plugin, { kind: 'media_request', ...drawImage }, controller.signal);
  try {
    await started.promise;
    controller.abort();
    const result = await Promise.race([pending, new Promise<null>(resolve => setImmediate(() => resolve(null)))]);
    assert.ok(result, 'the media request stayed waiting for the catalog after cancellation');
    assert.equal(result.ok, false);
    assert.equal(result.errorCode, 'UNAVAILABLE');
    assert.match(String(result.message), /插件页面已不可用/);
    nothingSent(f);
  } finally {
    prepared.resolve();
    await pending;
  }
});

test('a direct video is polled and downloaded through its job reference, and its final settlement is charged once', async t => {
  const f = await mediaFixture(t);
  askingTask(f);
  const accepted = await direct(f, { ...makeVideo, callId: 'call-1' });
  assert.equal(accepted.ok, true, JSON.stringify(accepted));
  assert.equal(typeof accepted.jobRef, 'string');
  assert.deepEqual(JSON.parse(String(accepted.body)), { task_id: 'video-task-1' });
  assert.deepEqual(f.a.settlements(), [{ taskId: 'video-task-1', state: 'pending', charged: null, sessionId: 'task-1' }]);
  assert.equal(f.a.charged(), 0);

  const polled = await direct(f, { operation: 'video.poll', model: gatewayVideo, jobRef: accepted.jobRef });
  assert.equal(polled.ok, true, JSON.stringify(polled));
  assert.equal(JSON.parse(String(polled.body)).status, 'succeeded');
  const content = await direct(f, { operation: 'video.content', model: gatewayVideo, jobRef: accepted.jobRef });
  assert.equal(content.ok, true, JSON.stringify(content));
  assert.equal(content.encoding, 'base64');
  assert.equal(content.body, MP4.toString('base64'));
  await until(() => f.a.settlements()[0]?.state === 'complete', 'the settlement carried by the content response');
  assert.equal(f.a.charged(), 1.5);
  assert.equal(f.a.sessionCost('task-1'), 1.5);

  assert.equal(f.a.makeSettlementsDue(), 0);
  f.videos!.settlement.start();
  await quiet();
  assert.equal(f.a.charged(), 1.5);
  assert.equal(f.gw.posts, 1);
});

test('a job reference answers only the plugin, model and account that created it', async t => {
  const f = await mediaFixture(t);
  const accepted = await direct(f, makeVideo);
  assert.equal(accepted.ok, true, JSON.stringify(accepted));
  const poll = { operation: 'video.poll', model: gatewayVideo, jobRef: accepted.jobRef };
  const pollsBefore = f.gw.polls.length;
  assert.deepEqual(await direct(f, poll, otherPlugin), JOB_UNAVAILABLE);
  assert.deepEqual(await direct(f, { ...poll, model: gatewayVideoPro }), JOB_UNAVAILABLE);
  assert.deepEqual(await direct(f, { ...poll, jobRef: 'made-up' }), JOB_UNAVAILABLE);
  const b = await f.switchDatabase();
  assert.deepEqual(await direct(f, poll), SLOT_DENIED);
  assert.equal(f.gw.polls.length, pollsBefore);
  assert.deepEqual(b.settlements(), []);
  assert.equal(b.charged(), 0);
});

test('speech comes back as audio bytes and transcription reads only audio this plugin owns; neither is billed', async t => {
  const f = await mediaFixture(t);
  const speech = await direct(f, { operation: 'audio.speech', model: gatewaySpeech, body: { input: 'hello', voice: 'alloy' } });
  assert.equal(speech.ok, true, JSON.stringify(speech));
  assert.equal(speech.encoding, 'base64');
  assert.equal(speech.body, SPEECH.toString('base64'));
  assert.deepEqual(f.gw.audio.map(call => call.path), ['/v1/audio/speech']);
  assert.deepEqual(JSON.parse(f.gw.audio[0]!.raw.toString('utf8')), { input: 'hello', voice: 'alloy', model: gatewaySpeech });

  const own = await f.audioOf(plugin);
  const others = await f.audioOf(otherPlugin);
  const transcribe = { operation: 'audio.transcribe', model: gatewayTranscribe, body: { language: 'en' } };
  const refused = await direct(f, { ...transcribe, audioHash: others });
  assert.equal(refused.errorCode, 'INVALID_INPUT', JSON.stringify(refused));
  assert.equal(f.gw.audio.length, 1);

  const text = await direct(f, { ...transcribe, audioHash: own });
  assert.equal(text.ok, true, JSON.stringify(text));
  assert.deepEqual(JSON.parse(String(text.body)), { text: 'hello' });
  const form = f.gw.audio[1]!;
  assert.equal(form.path, '/v1/audio/transcriptions');
  assert.match(form.contentType, /^multipart\/form-data; boundary=/);
  assert.ok(form.raw.includes(Buffer.concat([SPEECH, Buffer.from(plugin)])));
  assert.ok(!form.raw.includes(Buffer.from(otherPlugin)));

  const theirs = await direct(f, { ...transcribe, audioHash: others }, otherPlugin);
  assert.equal(theirs.ok, true, JSON.stringify(theirs));
  assert.equal(f.a.charged(), 0);
});

test('an unapproved plugin, a model outside the gateway or an unknown operation is refused before any gateway call', async t => {
  const f = await mediaFixture(t);
  assert.deepEqual(await direct(f, drawImage, unapprovedPlugin), SLOT_DENIED);
  assert.deepEqual(await direct(f, { ...drawImage, model: ownImage }), DENIED);
  assert.deepEqual(await direct(f, { ...drawImage, model: gatewaySpeech }), DENIED);
  assert.deepEqual(await direct(f, { ...drawImage, model: gatewayVideo }), DENIED);
  assert.deepEqual(await direct(f, { operation: 'image.edit', model: gatewayImageGenerateOnly, body: { prompt: 'recolor' } }), DENIED);
  assert.equal((await direct(f, { ...drawImage, operation: 'image.upscale' })).errorCode, 'INVALID_INPUT');
  nothingSent(f);
  assert.deepEqual(f.gw.audio, []);
});

test('a closed page, an owner write drain or a profile hold refuses the request without reaching the gateway', async t => {
  const f = await mediaFixture(t);
  f.setLive(false);
  const closed = await direct(f, drawImage);
  assert.equal(closed.errorCode, 'UNAVAILABLE');
  assert.match(String(closed.message), /插件页面已不可用/);
  f.setLive(true);
  f.drainOwnerWrites();
  const drained = await direct(f, drawImage);
  assert.equal(drained.errorCode, 'UNAVAILABLE');
  assert.match(String(drained.message), /本机资料正由桌面端处理/);
  f.holdProfile();
  assert.deepEqual(await direct(f, drawImage), SLOT_DENIED);
  nothingSent(f);

  f.releaseProfile();
  f.endOwnerWriteDrain();
  assert.equal((await direct(f, drawImage)).ok, true);
  assert.equal(f.gw.posts, 1);
  assert.equal(f.a.charged(), 0.25);
});

test('an owner write drain while the gateway draws records no charge, and the next request is charged once', async t => {
  const f = await mediaFixture(t);
  askingTask(f);
  const gateway = f.holdGateway();
  const pending = direct(f, { ...drawImage, callId: 'call-1' });
  await f.reachedGateway(pending);
  f.drainOwnerWrites();
  gateway.open();
  assert.deepEqual(await pending, DENIED);
  assert.equal(f.gw.posts, 1);
  assert.equal(f.a.charged(), 0);
  assert.equal(f.a.sessionCost('task-1'), 0);

  f.endOwnerWriteDrain();
  assert.equal((await direct(f, { ...drawImage, callId: 'call-1' })).ok, true);
  assert.equal(f.gw.posts, 2);
  assert.equal(f.a.charged(), 0.25);
  assert.equal(f.a.sessionCost('task-1'), 0.25);
});

test('a profile hold that starts and ends while the gateway draws still records nothing', async t => {
  const f = await mediaFixture(t);
  const gateway = f.holdGateway();
  const pending = direct(f, drawImage);
  await f.reachedGateway(pending);
  f.holdProfile();
  f.releaseProfile();
  gateway.open();
  assert.deepEqual(await pending, DENIED);
  assert.equal(f.gw.posts, 1);
  assert.equal(f.a.charged(), 0);
});

test('an account switch while the gateway draws writes the charge into neither database', async t => {
  const f = await mediaFixture(t);
  askingTask(f);
  const gateway = f.holdGateway();
  const pending = direct(f, { ...drawImage, callId: 'call-1' });
  await f.reachedGateway(pending);
  const b = await f.switchDatabase();
  gateway.open();
  assert.deepEqual(await pending, SLOT_DENIED);
  assert.equal(f.a.charged(), 0);
  assert.equal(f.a.sessionCost('task-1'), 0);
  assert.equal(b.charged(), 0);
});

test('approval withdrawn while the gateway draws hides the result, keeps the one charge the gateway made and refuses the next request', async t => {
  const f = await mediaFixture(t);
  askingTask(f);
  const gateway = f.holdGateway();
  const pending = direct(f, { ...drawImage, callId: 'call-1' });
  await f.reachedGateway(pending);
  f.revokeApproval();
  gateway.open();
  assert.deepEqual(await pending, SLOT_DENIED);
  assert.equal(f.gw.posts, 1);
  assert.equal(f.a.charged(), 0.25);
  assert.equal(f.a.sessionCost('task-1'), 0.25);

  assert.deepEqual(await direct(f, { ...drawImage, callId: 'call-1' }), SLOT_DENIED);
  assert.equal(f.gw.posts, 1);
  assert.equal(f.a.charged(), 0.25);
});

test('an owner write drain while the gateway accepts the video registers no settlement and charges nothing', async t => {
  const f = await mediaFixture(t);
  askingTask(f);
  const gateway = f.holdGateway();
  const pending = direct(f, { ...makeVideo, callId: 'call-1' });
  await f.reachedGateway(pending);
  f.drainOwnerWrites();
  gateway.open();
  assert.deepEqual(await pending, DENIED);
  assert.deepEqual(f.a.settlements(), []);
  f.endOwnerWriteDrain();
  f.gw.tasks.get('video-task-1')!.settled = true;
  f.videos!.settlement.start();
  await quiet();
  assert.equal(f.a.charged(), 0);
});

test('approval withdrawn while the gateway accepts the video registers no settlement for that plugin, as on Desktop', async t => {
  const f = await mediaFixture(t);
  askingTask(f);
  const gateway = f.holdGateway();
  const pending = direct(f, { ...makeVideo, callId: 'call-1' });
  await f.reachedGateway(pending);
  f.revokeApproval();
  gateway.open();
  assert.deepEqual(await pending, SLOT_DENIED);
  assert.deepEqual(f.a.settlements(), []);
  f.gw.tasks.get('video-task-1')!.settled = true;
  f.videos!.settlement.start();
  await quiet();
  assert.equal(f.a.charged(), 0);
});

test('a page closed while the gateway accepts the video still registers its settlement and charges the asking task once', async t => {
  const f = await mediaFixture(t);
  askingTask(f);
  const gateway = f.holdGateway();
  const pending = direct(f, { ...makeVideo, callId: 'call-1' });
  await f.reachedGateway(pending);
  f.setLive(false);
  gateway.open();
  assert.equal((await pending).ok, true);
  assert.deepEqual(f.a.settlements(), [{ taskId: 'video-task-1', state: 'pending', charged: null, sessionId: 'task-1' }]);
  assert.equal(f.a.charged(), 0);

  f.gw.tasks.get('video-task-1')!.settled = true;
  assert.equal(f.a.makeSettlementsDue(), 1);
  f.videos!.settlement.start();
  await until(() => f.a.settlements()[0]!.state === 'complete', 'the settlement of the accepted task');
  assert.equal(f.a.charged(), 1.5);
  assert.equal(f.a.sessionCost('task-1'), 1.5);
});

test('a 401 from the gateway on media_request reports the rejected key so the Host can re-sync it', async t => {
  const f = await mediaFixture(t);
  const accepted = await direct(f, makeVideo);
  assert.equal(accepted.ok, true, JSON.stringify(accepted));

  f.gw.expectedKey = 'rotated-gateway-key';

  const image = await direct(f, drawImage);
  assert.equal(image.ok, true, JSON.stringify(image));
  assert.equal(image.status, 401);
  assert.deepEqual(f.rejectedKeys, [gatewayKey]);

  const poll = await direct(f, { operation: 'video.poll', model: gatewayVideo, jobRef: accepted.jobRef });
  assert.equal(poll.ok, true, JSON.stringify(poll));
  assert.equal(poll.status, 401);
  assert.deepEqual(f.rejectedKeys, [gatewayKey, gatewayKey]);

  const speech = await direct(f, { operation: 'audio.speech', model: gatewaySpeech, body: { input: 'hello', voice: 'alloy' } });
  assert.equal(speech.ok, true, JSON.stringify(speech));
  assert.equal(speech.status, 401);
  assert.deepEqual(f.rejectedKeys, [gatewayKey, gatewayKey, gatewayKey]);

  const video = await direct(f, makeVideo);
  assert.equal(video.ok, true, JSON.stringify(video));
  assert.equal(video.status, 401);
  assert.deepEqual(f.rejectedKeys, [gatewayKey, gatewayKey, gatewayKey, gatewayKey]);
  assert.equal(f.a.charged(), 0);
  assert.equal(f.a.settlements().length, 1);
});

test('a late 401 after a profile hold or account switch does not report the retired gateway lease key', async t => {
  const f = await mediaFixture(t);
  const heldGateway = f.holdGateway();
  const heldPending = direct(f, drawImage);
  await f.reachedGateway(heldPending);
  f.gw.expectedKey = 'rotated-gateway-key';
  f.holdProfile();
  f.releaseProfile();
  heldGateway.open();
  assert.deepEqual(await heldPending, DENIED);
  assert.deepEqual(f.rejectedKeys, []);

  f.gw.expectedKey = gatewayKey;
  const switchedGateway = f.holdGateway();
  const switchedPending = direct(f, drawImage);
  await f.reachedGateway(switchedPending);
  f.gw.expectedKey = 'rotated-gateway-key';
  configureHostOwner({ userDataDir: f.root, ownerId: ownerB });
  f.switchAccount();
  switchedGateway.open();
  assert.deepEqual(await switchedPending, SLOT_DENIED);
  assert.deepEqual(f.rejectedKeys, []);
});

test('on a standalone Host without an admission lease, media_request and pending video settlement still work and report 401', async t => {
  const f = await imageFixture(t, { video: ['generate', 'edit'], mediaRequest: true, admission: 'standalone' });
  askingTask(f);
  const image = await direct(f, { ...drawImage, callId: 'call-1' });
  assert.equal(image.ok, true, JSON.stringify(image));
  assert.equal(image.status, 200);
  assert.equal(f.a.charged(), 0.25);

  const accepted = await direct(f, { ...makeVideo, callId: 'call-1' });
  assert.equal(accepted.ok, true, JSON.stringify(accepted));
  assert.equal(f.a.settlements()[0]?.state, 'pending');
  const taskId = JSON.parse(String(accepted.body)).task_id as string;
  f.gw.tasks.get(taskId)!.settled = true;
  assert.equal(f.a.makeSettlementsDue(), 1);
  f.videos!.settlement.start();
  await until(() => f.a.settlements()[0]?.state === 'complete', 'standalone settlement completion');
  assert.equal(f.a.charged(), 1.75);

  f.gw.expectedKey = 'rotated-gateway-key';
  const unauthorized = await direct(f, drawImage);
  assert.equal(unauthorized.ok, true, JSON.stringify(unauthorized));
  assert.equal(unauthorized.status, 401);
  assert.deepEqual(f.rejectedKeys, [gatewayKey]);

  const heldGateway = f.holdGateway();
  const heldPending = direct(f, drawImage);
  await f.reachedGateway(heldPending);
  f.holdProfile();
  f.releaseProfile();
  heldGateway.open();
  assert.deepEqual(await heldPending, DENIED);
  assert.deepEqual(f.rejectedKeys, [gatewayKey]);

  const switchedGateway = f.holdGateway();
  const switchedPending = direct(f, drawImage);
  await f.reachedGateway(switchedPending);
  configureHostOwner({ userDataDir: f.root, ownerId: ownerB });
  f.switchAccount();
  switchedGateway.open();
  assert.deepEqual(await switchedPending, SLOT_DENIED);
  assert.deepEqual(f.rejectedKeys, [gatewayKey]);
});

test('on an admitted Host, a retired admission lease blocks media_request and suppresses late 401 reports', async t => {
  const f = await mediaFixture(t);
  const gateway = f.holdGateway();
  const pending = direct(f, drawImage);
  await f.reachedGateway(pending);
  f.gw.expectedKey = 'rotated-gateway-key';
  f.retireLease();
  gateway.open();
  await pending;
  assert.deepEqual(f.rejectedKeys, []);

  const afterRetire = await direct(f, drawImage);
  assert.equal(afterRetire.ok, false);
  assert.equal(afterRetire.errorCode, 'CONNECTION_UNAVAILABLE');
  assert.deepEqual(f.rejectedKeys, []);
});

test('an approved plugin edits a gateway image via sync JSON and is charged once without leaking into gallery', async t => {
  const f = await mediaFixture(t);
  askingTask(f);
  const jsonEdit = {
    operation: 'image.edit',
    model: gatewayImage,
    body: { prompt: 'turn sky crimson', image: 'data:image/png;base64,AQID' },
    callId: 'call-1',
  };
  const rejectedWithFiles = await direct(f, { ...jsonEdit, files: { image: 'a'.repeat(64) } });
  assert.equal(rejectedWithFiles.errorCode, 'INVALID_INPUT', JSON.stringify(rejectedWithFiles));
  nothingSent(f);

  const result = await direct(f, jsonEdit);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.status, 200);
  assert.deepEqual(f.gw.paths, ['/images/edits']);
  assert.deepEqual(f.gw.bodies, [{ prompt: 'turn sky crimson', image: 'data:image/png;base64,AQID', model: gatewayImage }]);
  assert.equal(f.a.charged(), 0.25);
  assert.equal(f.a.sessionCost('task-1'), 0.25);
  assert.equal(f.a.gallery(), 0);
});

test('multipart image.edit enforces plugin ownership, MIME, ordering, mask, and async refusal before billing', async t => {
  const f = await mediaFixture(t);
  askingTask(f);
  const firstHash = await f.imageOf(plugin);
  const secondHash = await f.imageOf(plugin, JPEG, 'image/jpeg');
  const maskHash = await f.imageOf(plugin, WEBP, 'image/webp');
  const othersHash = await f.imageOf(otherPlugin, Buffer.concat([JPEG, Buffer.from('other')]), 'image/jpeg');
  const audioHash = await f.audioOf(plugin);

  const refusedCrossPlugin = await direct(f, {
    operation: 'image.edit', model: gatewayImageMultipart, body: { prompt: 'steal' }, files: { image: othersHash },
  });
  assert.equal(refusedCrossPlugin.errorCode, 'INVALID_INPUT', JSON.stringify(refusedCrossPlugin));

  const refusedLocalPath = await direct(f, {
    operation: 'image.edit', model: gatewayImageMultipart, body: { prompt: 'path' }, files: { image: '/etc/passwd' },
  });
  assert.equal(refusedLocalPath.errorCode, 'INVALID_INPUT', JSON.stringify(refusedLocalPath));

  const refusedNonImage = await direct(f, {
    operation: 'image.edit', model: gatewayImageMultipart, body: { prompt: 'audio' }, files: { image: audioHash },
  });
  assert.equal(refusedNonImage.errorCode, 'INVALID_INPUT', JSON.stringify(refusedNonImage));

  const largeJpegHash = await f.imageOf(plugin, Buffer.concat([JPEG, Buffer.alloc(2_500_000, 0)]), 'image/jpeg');
  const refusedOversize = await direct(f, {
    operation: 'image.edit', model: gatewayImageMultipart, body: { prompt: 'too big' }, files: { image: [largeJpegHash, largeJpegHash] },
  });
  assert.equal(refusedOversize.errorCode, 'INVALID_INPUT', JSON.stringify(refusedOversize));

  const refusedAsync = await direct(f, {
    operation: 'image.edit', model: gatewayImageAsyncEdit, body: { prompt: 'async' },
  });
  assert.equal(refusedAsync.errorCode, 'UNAVAILABLE', JSON.stringify(refusedAsync));
  nothingSent(f);

  const edited = await direct(f, {
    operation: 'image.edit',
    model: gatewayImageMultipart,
    body: { prompt: 'combine in order', watermark: false, n: 2 },
    files: { image: [firstHash, secondHash], mask: maskHash },
    callId: 'call-1',
  });
  assert.equal(edited.ok, true, JSON.stringify(edited));
  assert.equal(edited.status, 200);
  assert.equal(f.gw.multipartEdits.length, 1);
  const sent = f.gw.multipartEdits[0]!;
  assert.equal(sent.path, '/images/edits');
  assert.match(sent.contentType, /^multipart\/form-data; boundary=/);
  const wire = sent.raw.toString('latin1');
  assert.ok(wire.includes(`name="model"\r\n\r\n${gatewayImageMultipart}`));
  assert.ok(wire.includes('name="prompt"\r\n\r\ncombine in order'));
  assert.ok(wire.includes('name="watermark"\r\n\r\nfalse'));
  assert.ok(wire.includes('name="n"\r\n\r\n2'));
  const firstPos = wire.indexOf('name="image[]"; filename="image-1.png"');
  const secondPos = wire.indexOf('name="image[]"; filename="image-2.jpg"');
  const maskPos = wire.indexOf('name="mask"; filename="mask-1.webp"');
  assert.ok(firstPos > 0 && secondPos > firstPos && maskPos > secondPos, 'multipart image order and mask must be preserved');
  assert.ok(sent.raw.includes(JPEG));
  assert.ok(sent.raw.includes(WEBP));
  assert.equal(f.a.charged(), 0.25);
  assert.equal(f.a.sessionCost('task-1'), 0.25);

  const theirs = await direct(f, {
    operation: 'image.edit', model: gatewayImageMultipart, body: { prompt: 'own edit' }, files: { image: othersHash },
  }, otherPlugin);
  assert.equal(theirs.ok, true, JSON.stringify(theirs));
  assert.equal(f.a.charged(), 0.5);
});

test('multipart image.edit respects approval revocation, account switch, owner write drain, and 401 reporting on Host', async t => {
  const f = await mediaFixture(t);
  askingTask(f);
  const hash = await f.imageOf(plugin);
  const multipartEdit = {
    operation: 'image.edit',
    model: gatewayImageMultipart,
    body: { prompt: 'snowy' },
    files: { image: hash },
    callId: 'call-1',
  };

  const drainedGateway = f.holdGateway();
  const drainedPending = direct(f, multipartEdit);
  await f.reachedGateway(drainedPending);
  f.drainOwnerWrites();
  drainedGateway.open();
  assert.deepEqual(await drainedPending, DENIED);
  assert.equal(f.a.charged(), 0);
  f.endOwnerWriteDrain();

  const revokedGateway = f.holdGateway();
  const revokedPending = direct(f, multipartEdit);
  await f.reachedGateway(revokedPending);
  f.revokeApproval();
  revokedGateway.open();
  assert.deepEqual(await revokedPending, SLOT_DENIED);
  assert.equal(f.a.charged(), 0.25);
  assert.equal(f.a.sessionCost('task-1'), 0.25);
  assert.deepEqual(await direct(f, multipartEdit), SLOT_DENIED);

  const otherHash = await f.imageOf(otherPlugin);
  const otherEdit = {
    operation: 'image.edit',
    model: gatewayImageMultipart,
    body: { prompt: 'other snowy' },
    files: { image: otherHash },
  };
  f.gw.expectedKey = 'rotated-gateway-key';
  const unauthorized = await direct(f, otherEdit, otherPlugin);
  assert.equal(unauthorized.ok, true, JSON.stringify(unauthorized));
  assert.equal(unauthorized.status, 401);
  assert.deepEqual(f.rejectedKeys, [gatewayKey]);

  f.gw.expectedKey = gatewayKey;
  const switchedGateway = f.holdGateway();
  const switchedPending = direct(f, otherEdit, otherPlugin);
  await f.reachedGateway(switchedPending);
  const b = await f.switchDatabase();
  switchedGateway.open();
  assert.deepEqual(await switchedPending, SLOT_DENIED);
  assert.equal(f.a.charged(), 0.25);
  assert.equal(b.charged(), 0);
});

test('a page closed or aborted during catalog, guide, or billing preparation never dispatches a billable media request', async t => {
  await t.test('page closed during catalog preparation', async sub => {
    const duringModels = await mediaFixture(sub);
    askingTask(duringModels);
    duringModels.gw.onModels = () => duringModels.setLive(false);
    const modelsResult = await direct(duringModels, { ...drawImage, callId: 'call-1' });
    assert.equal(modelsResult.ok, false);
    assert.equal(modelsResult.errorCode, 'UNAVAILABLE');
    assert.match(String(modelsResult.message), /插件页面已不可用/);
    nothingSent(duringModels);
  });

  await t.test('page closed during guide lookup', async sub => {
    const duringGuide = await mediaFixture(sub);
    askingTask(duringGuide);
    duringGuide.gw.onGuide = () => duringGuide.setLive(false);
    const guideResult = await direct(duringGuide, { ...drawImage, callId: 'call-1' });
    assert.equal(guideResult.ok, false);
    assert.equal(guideResult.errorCode, 'UNAVAILABLE');
    assert.match(String(guideResult.message), /插件页面已不可用/);
    nothingSent(duringGuide);
  });

  await t.test('page closed during billing preparation', async sub => {
    const duringBilling = await mediaFixture(sub);
    askingTask(duringBilling);
    const originalQueryOne = duringBilling.a.client.queryOne.bind(duringBilling.a.client);
    let closedOnBilling = false;
    sub.mock.method(duringBilling.a.client, 'queryOne', async (...args: Parameters<typeof originalQueryOne>) => {
      if (!closedOnBilling && String(args[0]).includes('FROM messages')) {
        closedOnBilling = true;
        duringBilling.setLive(false);
      }
      return originalQueryOne(...args);
    });
    const billingResult = await direct(duringBilling, { ...drawImage, callId: 'call-1' });
    assert.equal(closedOnBilling, true);
    assert.equal(billingResult.ok, false);
    assert.equal(billingResult.errorCode, 'UNAVAILABLE');
    assert.match(String(billingResult.message), /插件页面已不可用/);
    nothingSent(duringBilling);
  });

  await t.test('call signal aborted during guide lookup', async sub => {
    const abortedGuide = await mediaFixture(sub);
    askingTask(abortedGuide);
    abortedGuide.gw.onGuide = () => abortedGuide.controller.abort();
    const abortedResult = await direct(abortedGuide, { ...makeVideo, callId: 'call-1' });
    assert.equal(abortedResult.ok, false);
    assert.equal(abortedResult.errorCode, 'UNAVAILABLE');
    assert.match(String(abortedResult.message), /插件页面已不可用/);
    nothingSent(abortedGuide);
  });
});
