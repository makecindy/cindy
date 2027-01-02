import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';
import { nativeInputs } from './native-inputs-fixture.mjs';
import { AbortController as BundledAbortController } from './abort-controller.mjs';
import traditionalStrings from '../entry/src/main/resources/lzh/element/string.json' with { type: 'json' };
import simplifiedStrings from '../entry/src/main/resources/lzh_CN/element/string.json' with { type: 'json' };

test('drawer content avoids the innermost edge of overlapping window obstructions at display density', async () => {
  const source = new URL('../entry/src/main/ets/pages/homeDrawerInsets.ts', import.meta.url);
  const bundle = await build({ entryPoints: [fileURLToPath(source)], write: false, format: 'esm' });
  const { homeDrawerInsets } = await import('data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].text).toString('base64'));
  const rect = (left, top, width, height) => ({ left, top, width, height });
  const empty = rect(0, 0, 0, 0);
  const clear = { leftRect: empty, topRect: empty, rightRect: empty, bottomRect: empty };
  const system = { ...clear, topRect: rect(0, 0, 720, 48) };
  const cutout = { ...clear, leftRect: rect(8, 80, 54, 36), topRect: rect(160, 10, 60, 50) };
  const navigation = { ...clear, rightRect: rect(700, 0, 20, 400), bottomRect: rect(50, 372, 220, 18) };
  assert.deepEqual(homeDrawerInsets([system, cutout, navigation], 720, 400, 2), { left: 31, top: 30, right: 10, bottom: 14 });
  assert.deepEqual(homeDrawerInsets([system, clear, clear], 720, 400, 2), { left: 0, top: 24, right: 0, bottom: 0 });
});

test('notification navigation removes stacked account and task pages while ordinary navigation retains account pages', async () => {
  const source = new URL('../entry/src/main/ets/pages/navigationPanels.ts', import.meta.url);
  const bundle = await build({ entryPoints: [fileURLToPath(source)], write: false, format: 'esm' });
  const { isAccountPanel, panelAfterNotification } = await import('data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].text).toString('base64'));
  for (const panel of ['manage-devices', 'manage-desktop', 'manage-plugins', 'shared-guest']) {
    assert.equal(isAccountPanel(panel), true);
    assert.equal(panelAfterNotification(panel), '', panel);
  }
  for (const panel of ['task-files', 'task-desktop', 'settings', 'device-name', 'display']) {
    assert.equal(isAccountPanel(panel), false);
    assert.equal(panelAfterNotification(panel), '', panel);
  }
  assert.equal(panelAfterNotification('rename'), 'rename');
});

test('report companion playback when AudioKit renders PCM, and retire its progress on flush', async t => {
  const callbacks = new Map();
  const device = {
    on: (event, listener) => callbacks.set(event, listener),
    start: async () => {}, stop: async () => {}, release: async () => {}, flush: async () => {},
  };
  globalThis.harmonyPlaybackAudio = {
    createAudioCapturer: async () => device, createAudioRenderer: async () => device,
    AudioSampleFormat: {}, AudioEncodingType: {}, SourceType: {}, StreamUsage: {}, AudioDataCallbackResult: {},
  };
  t.after(() => { delete globalThis.harmonyPlaybackAudio; });
  const ports = {
    '@ohos.multimedia.audio': 'export default globalThis.harmonyPlaybackAudio',
    '@ohos.abilityAccessCtrl': 'export default {}',
    '@ohos.util': 'export default {Base64Helper: class {decodeSync(s) {return Buffer.from(s, "base64");}}}',
  };
  const bundle = await build({
    entryPoints: [fileURLToPath(new URL('../entry/src/main/ets/services/callAudio.js', import.meta.url))],
    bundle: true, write: false, format: 'esm',
    plugins: [{ name: 'playback-ports', setup(builder) {
      builder.onResolve({ filter: /^@ohos\./ }, args => ({ path: args.path, namespace: 'port' }));
      builder.onLoad({ filter: /.*/, namespace: 'port' }, args => ({ contents: ports[args.path] }));
    } }],
  });
  const { callAudio } = await import('data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].text).toString('base64'));
  const events = [], captured = [];
  const call = await callAudio({
    onChunk: chunk => captured.push(chunk),
    sampleRate: 16000, playbackSampleRate: 24000, canStart: () => true,
    onPlaybackLevel: event => events.push({ type: 'playing', ...event }),
    onPlaybackFinished: event => events.push({ type: 'finished', ...event }),
  });
  t.after(() => call.stop());
  const samples = new Int16Array(240).fill(8192);
  const encoded = Buffer.from(samples.buffer).toString('base64');
  const output = new Int16Array(480);
  const render = () => callbacks.get('writeData')(output.buffer);

  render();
  await call.playCue('connected');
  render();
  assert.ok(output.some(v => v !== 0));
  const speak = () => callbacks.get('readData')(samples.buffer);
  speak();
  await call.setCaptureMuted(true);
  speak();
  await call.setCaptureMuted(false);
  for (let i = 0; i < 6; i++) render();
  speak();
  assert.deepEqual(captured.map(({ trace }) => [trace.chunkIndex, trace.durationMs]), [[0, 15], [1, 15]]);
  assert.deepEqual(new Int16Array(captured[0].pcm16), samples);
  assert.ok(output.every(v => v === 0));
  assert.deepEqual(events, []);
  await call.enqueuePlayback('reply', encoded, 24000, true);
  assert.deepEqual(events, []);
  render();
  assert.deepEqual(output.subarray(0, samples.length), samples);
  assert.deepEqual(events.map(e => [e.type, e.itemId, e.playedMs]), [['playing', 'reply', 10]]);
  assert.ok(events[0].level > 0 && events[0].level <= 1);
  render();
  assert.deepEqual(events[1], { type: 'finished', itemId: 'reply', playedMs: 10 });

  events.length = 0;
  await call.enqueuePlayback('stream', encoded, 24000, false);
  await call.enqueuePlayback('stream', encoded, 24000, false);
  render();
  await call.enqueuePlayback('stream', '', 24000, true);
  render();
  assert.deepEqual(events.map(e => [e.type, e.playedMs]), [['playing', 10], ['finished', 20]]);

  events.length = 0;
  await call.enqueuePlayback('empty', '', 24000, true);
  render();
  assert.deepEqual(events, [{ type: 'finished', itemId: 'empty', playedMs: 0 }]);
  events.length = 0;
  await call.enqueuePlayback('interrupted', encoded, 24000, true);
  render();
  assert.deepEqual(await call.stopPlayback(), { itemId: 'interrupted', playedMs: 10 });
  render();
  assert.deepEqual(events.map(e => e.type), ['playing']);
});

test('the bundled AbortController cancels shared connection code the same way as the standard one', () => {
  const observe = Controller => {
    const controller = new Controller();
    const { signal } = controller;
    const calls = [];
    const removed = () => calls.push('removed');
    const repeated = () => calls.push('repeated');
    signal.addEventListener('abort', event => calls.push([event.type, signal.aborted, signal.reason]), { once: true });
    signal.addEventListener('abort', repeated);
    signal.addEventListener('abort', repeated);
    signal.addEventListener('abort', removed);
    signal.removeEventListener('abort', removed);
    signal.throwIfAborted();
    const before = [signal.aborted, signal.reason, calls.length];
    controller.abort('timeout');
    controller.abort('later');
    signal.addEventListener('abort', () => calls.push('late'));
    let thrown;
    try { signal.throwIfAborted(); } catch (error) { thrown = error; }
    const unspecified = new Controller();
    unspecified.abort();
    return { before, calls, thrown, reason: signal.reason, defaultName: unspecified.signal.reason.name };
  };
  const bundled = observe(BundledAbortController);
  assert.deepEqual(bundled, observe(AbortController));
  assert.deepEqual(bundled.calls, [['abort', true, 'timeout'], 'repeated']);
});

async function nativeEntryFixture(t, readSession) {
  const store = new Map(), calls = [], rotations = [], pushCalls = [], callbacks = new Set();
  const cleanup = { failChat: false, failToken: false };
  const ability = { context: { abilityInfo: { bundleName: 'org.test.cindy' } } };
  const notification = { allowed: false, isNotificationEnabled: async () => notification.allowed, requestEnableNotification: async () => {} };
  const preferences = new Map();
  t.after(() => { delete globalThis.nativeInputTest; });
  globalThis.nativeInputTest={
    bundleManager: {
      BundleFlag: { GET_BUNDLE_INFO_DEFAULT: 0 },
      getBundleInfoForSelfSync: () => ({ versionName: '1.2.3' }),
    },
    notificationPreferences: () => ({ getSync: (k,v) => preferences.get(k) ?? v, putSync: (k,v) => preferences.set(k,v), flush: async () => {} }),
    notification,
    push: {
      getToken: async () => { pushCalls.push('getToken'); return 'one'; },
      deleteToken: async () => {
        pushCalls.push('deleteToken');
        if (cleanup.failToken) throw new Error('Token deletion failed');
      },
      on(event, target, cb) {
        pushCalls.push(['on', event, target === ability]);
        callbacks.add(cb);
      },
      off(event, cb) { pushCalls.push(['off', event, callbacks.delete(cb)]); }
    },
    sessionKeys: async prefix => [...store.keys()].filter(key => key.startsWith(prefix)),
    readSession: readSession ?? (async key => store.get(key)),
    saveSession: async (value, key) => store.set(key, value),
    request:async(url,body,token,method)=>{
      assert.ok(url.endsWith('/push-token'));assert.equal(token,'access');
      calls.push({ body, method });
      if (method === 'PUT') return { registered: true, deliveryConfigured: true };
      if (url.includes('chat.test.invalid')) {
        await cleanup.unbindChat?.();
        if (cleanup.failChat) throw new Error('Chat unbind failed');
      }
      return url.includes('device-link') ? { deleted: true } : { registered: false };
    }
  };
  const { installInputs, launch } = await nativeInputs(encodeURIComponent(t.name));
  const ws = { session: null, authEpoch: 0, token: async () => 'access', refreshPush: token => rotations.push(token) };
  launch({}, ability);
  installInputs(ws);
  return { ws, launch, ability, installInputs, notification, store, calls, pushCalls, rotations, callbacks, cleanup };
}

test('Push Kit stays idle before login, without opt-in, and when notification permission is denied', async t => {
  const { ws, pushCalls, notification, calls } = await nativeEntryFixture(t);
  assert.deepEqual(pushCalls, []);
  ws.session = { id: 'owner' };
  await assert.rejects(ws.native.enablePush(ws, 'owner', true), /未开启/);
  assert.equal(await ws.native.restorePush('owner'), 'disabled');
  notification.allowed = true;
  await ws.native.enablePush(ws, 'owner', false);
  assert.deepEqual(pushCalls, []);
  assert.deepEqual(calls, []);
});

test('register, rotate and unbind one device with exactly one push token listener', async t => {
  const { ws, notification, callbacks, rotations, calls, pushCalls } = await nativeEntryFixture(t);
  ws.session = { id: 'owner' };
  notification.allowed = true;
  await ws.native.enablePush(ws, 'owner', true);
  assert.equal(calls[0].body.preview, true);
  await ws.native.savePushPreview(ws.context, false);
  const [rotate] = callbacks;
  rotate('two');
  assert.deepEqual(rotations, ['two']);
  await ws.native.enablePush(ws, 'owner', false, rotations[0]);
  assert.equal(calls[2].body.preview, false);
  assert.deepEqual(calls.map(c => [c.method, c.body.platform, c.body.provider, c.body.token]),
    ['one', 'one', 'two', 'two'].map(token => ['PUT', 'harmonyos', 'huawei', token]));
  await ws.native.disablePush('owner', 'access');
  assert.deepEqual(calls.slice(4), [1, 2].map(() => ({ method: 'DELETE', body: { token: 'two' } })));
  assert.deepEqual(pushCalls, [['on', 'tokenUpdate', true], 'getToken', 'deleteToken', ['off', 'tokenUpdate', true]]);
  assert.equal(await ws.native.restorePush('owner'), 'disabled');
  rotate('late');
  assert.deepEqual(rotations, ['two']);
});

test('failed opt-out keeps one rotation listener until both channels can unbind the refreshed token', async t => {
  const { ws, notification, callbacks, rotations, calls, cleanup } = await nativeEntryFixture(t);
  ws.session = { id: 'owner' };
  notification.allowed = true;
  await ws.native.enablePush(ws, 'owner', true);
  cleanup.failChat = cleanup.failToken = true;
  await assert.rejects(ws.native.disablePush('owner', 'access'), { feedbackKey: 'push_retry' });
  assert.equal(await ws.native.restorePush('owner'), 'enabled');
  assert.equal(callbacks.size, 1);
  const [rotate] = callbacks;
  rotate('renewed');
  assert.deepEqual(rotations, ['renewed']);
  await ws.native.enablePush(ws, 'owner', false, rotations[0]);
  assert.deepEqual(calls.slice(-2).map(c => [c.method, c.body.token]), [['PUT', 'renewed'], ['PUT', 'renewed']]);
  assert.equal(callbacks.size, 1);
  cleanup.failChat = false;
  await ws.native.disablePush('owner', 'access');
  assert.deepEqual(calls.slice(-2).map(c => [c.method, c.body.token]), [['DELETE', 'renewed'], ['DELETE', 'renewed']]);
  assert.equal(await ws.native.restorePush('owner'), 'disabled');
  assert.equal(callbacks.size, 0);
  rotate('late');
  assert.deepEqual(rotations, ['renewed']);
});

test('token invalidation completes opt-out even if chat unbind fails', async t => {
  const { ws, notification, callbacks, cleanup, rotations } = await nativeEntryFixture(t);
  ws.session = { id: 'owner' };
  notification.allowed = true;
  await ws.native.enablePush(ws, 'owner', true);
  const [rotate] = callbacks;
  cleanup.failChat = true;
  await ws.native.disablePush('owner', 'access');
  assert.equal(await ws.native.restorePush('owner'), 'disabled');
  assert.equal(callbacks.size, 0);
  rotate('late');
  assert.deepEqual(rotations, []);
});

test('failed cleanup on permission loss keeps an enabled watcher but never binds until reauthorized', async t => {
  const { ws, notification, callbacks, cleanup, calls, rotations, pushCalls } = await nativeEntryFixture(t);
  ws.session = { id: 'owner' };
  ws.access = 'access';
  notification.allowed = true;
  await ws.native.enablePush(ws, 'owner', true);
  const [rotate] = callbacks;
  cleanup.failChat = cleanup.failToken = true;
  notification.allowed = false;
  await assert.rejects(ws.native.enablePush(ws, 'owner', false), { feedbackKey: 'push_retry' });
  assert.equal(await ws.native.restorePush('owner'), 'enabled');
  assert.deepEqual([...callbacks], [rotate]);
  rotate('blocked');
  assert.deepEqual(rotations, ['blocked']);
  await assert.rejects(ws.native.enablePush(ws, 'owner', false, rotations[0]), { feedbackKey: 'push_retry' });
  assert.deepEqual(calls.map(c => c.method), ['PUT', 'PUT', 'DELETE', 'DELETE', 'DELETE', 'DELETE']);
  assert.equal(pushCalls.filter(c => c === 'getToken').length, 1);
  cleanup.failChat = cleanup.failToken = false;
  notification.allowed = true;
  rotate('renewed');
  assert.deepEqual(rotations, ['blocked', 'renewed']);
  await ws.native.enablePush(ws, 'owner', false, rotations[1]);
  assert.deepEqual(calls.slice(-2).map(c => [c.method, c.body.token]), [['PUT', 'renewed'], ['PUT', 'renewed']]);
  assert.deepEqual([...callbacks], [rotate]);
  notification.allowed = false;
  await assert.rejects(ws.native.enablePush(ws, 'owner', false), { feedbackKey: 'push_permission' });
  assert.equal(callbacks.size, 0);
  assert.equal(await ws.native.restorePush('owner'), 'disabled');
});

test('failed cleanup does not retain a listener for an unconfirmed opt-in', async t => {
  const { ws, notification, callbacks, cleanup, store } = await nativeEntryFixture(t);
  ws.session = { id: 'owner' };
  notification.allowed = true;
  await ws.native.enablePush(ws, 'owner', true);
  assert.equal(callbacks.size, 1);
  cleanup.failChat = cleanup.failToken = true;
  store.set('cn.push.owner', { enabled: false, confirmed: false, token: 'pending' });
  await assert.rejects(ws.native.disablePush('owner', 'access'), { feedbackKey: 'push_retry' });
  assert.equal(await ws.native.restorePush('owner'), 'pending');
  assert.equal(callbacks.size, 0);
});

test('late unbind cleans only the former account when another workspace has claimed the app token', async t => {
  const { ws, notification, callbacks, installInputs, cleanup, pushCalls, store, rotations } = await nativeEntryFixture(t);
  ws.session = { id: 'owner' };
  notification.allowed = true;
  await ws.native.enablePush(ws, 'owner', true);
  const [stale] = callbacks;
  const unbinding = Promise.withResolvers();
  const finish = Promise.withResolvers();
  cleanup.unbindChat = () => { unbinding.resolve(); return finish.promise; };
  const disabling = ws.native.disablePush('owner', 'access');
  await unbinding.promise;
  const replacement = { ...ws, session: { id: 'other' } };
  installInputs(replacement);
  globalThis.nativeInputTest.push.getToken = async () => 'newly-issued';
  await replacement.native.enablePush(replacement, 'other', true);
  const [current] = callbacks;
  finish.resolve();
  await disabling;
  assert.equal(pushCalls.includes('deleteToken'), false);
  assert.equal(await ws.native.restorePush('owner'), 'disabled');
  assert.equal(await replacement.native.restorePush('other'), 'enabled');
  assert.equal(store.get('cn.push.other').token, 'newly-issued');
  assert.deepEqual([...callbacks], [current]);
  stale('obsolete');
  current('renewed');
  assert.deepEqual(rotations, ['renewed']);
});

test('a replacement cannot reuse the same token while the former account is still unbinding', async t => {
  const { ws, notification, installInputs, cleanup, calls, pushCalls, store } = await nativeEntryFixture(t);
  ws.session = { id: 'owner' };
  notification.allowed = true;
  await ws.native.enablePush(ws, 'owner', true);
  const started = Promise.withResolvers(), finish = Promise.withResolvers();
  cleanup.unbindChat = () => { started.resolve(); return finish.promise; };
  const disabling = ws.native.disablePush('owner', 'access');
  await started.promise;
  const replacement = { ...ws, session: { id: 'other' } };
  installInputs(replacement);
  const registering = replacement.native.enablePush(replacement, 'other', true);
  await new Promise(resolve => setImmediate(resolve));
  const early = calls.filter(c => c.method === 'PUT').length;
  finish.resolve();
  await Promise.all([disabling, registering]);
  assert.equal(early, 2);
  assert.equal(pushCalls.includes('deleteToken'), false);
  assert.equal(store.get('cn.push.other').token, 'one');
  assert.equal(await ws.native.restorePush('owner'), 'disabled');
  assert.equal(await replacement.native.restorePush('other'), 'enabled');
});

for (const automatic of [false, true]) {
  test('legacy push upgrade isolates a signed-out account during ' + (automatic ? 'restore' : 'manual opt-in'), async t => {
    const { ws, store, calls, notification, callbacks, rotations, pushCalls } = await nativeEntryFixture(t);
    notification.allowed = true;
    ws.session = { id: 'B' };
    const old = { enabled: true, confirmed: true, token: 'one', preview: true };
    store.set('cn.push.A', old);
    if (automatic) store.set('cn.push.B', { enabled: true, token: 'previous' });
    globalThis.nativeInputTest.push.getToken = async () => pushCalls.includes('deleteToken') ? 'fresh' : 'one';
    assert.equal(await ws.native.enablePush(ws, 'B', !automatic), 'push_enabled');
    assert.deepEqual(calls.map(c => [c.method, c.body.token]), [['PUT', 'fresh'], ['PUT', 'fresh']]);
    assert.equal(pushCalls.filter(op => op === 'deleteToken').length, 1);
    assert.deepEqual(store.get('cn.push-device'), { owner: 'B', token: 'fresh' });
    assert.deepEqual(store.get('cn.push.A'), old);
    assert.equal(store.get('cn.push.B').token, 'fresh');
    const [rotate] = callbacks;
    rotate('one');
    rotate('next');
    assert.deepEqual(rotations, ['next']);
  });
}

test('legacy push upgrade blocks stale and pending tokens through deletion failure and restart', async t => {
  const { ws, store, calls, notification, cleanup, callbacks } = await nativeEntryFixture(t);
  notification.allowed = true;
  ws.session = { id: 'B' };
  store.set('cn.push.A', { enabled: true, token: 'one' });
  store.set('cn.push.C', { enabled: false, confirmed: false, token: 'pending' });
  cleanup.failToken = true;
  await assert.rejects(ws.native.enablePush(ws, 'B', true), { feedbackKey: 'push_retry' });
  cleanup.failToken = false;
  const { installInputs } = await nativeInputs('legacy-push-after-restart');
  installInputs(ws);
  await assert.rejects(ws.native.enablePush(ws, 'B', true), { feedbackKey: 'push_retry' });
  const results = ['one', 'pending'];
  globalThis.nativeInputTest.push.getToken = async () => results.shift();
  await assert.rejects(ws.native.enablePush(ws, 'B', true), { feedbackKey: 'push_retry' });
  assert.deepEqual(calls, []);
  assert.equal(callbacks.size, 0);
  assert.equal(store.has('cn.push.B'), false);
  globalThis.nativeInputTest.push.getToken = async () => 'fresh';
  await ws.native.enablePush(ws, 'B', true);
  assert.deepEqual(calls.map(c => c.body.token), ['fresh', 'fresh']);
});

test('legacy push lookup fails closed on unreadable storage and discards a late result after switching accounts', async t => {
  const started = Promise.withResolvers(), pending = Promise.withResolvers();
  let locked = true;
  const { ws, store, calls, callbacks, pushCalls, notification } = await nativeEntryFixture(t, async key => {
    if (key !== 'cn.push.A') return store.get(key);
    if (locked) throw new Error('locked');
    started.resolve();
    return pending.promise;
  });
  store.set('cn.push.A', { enabled: true, token: 'one' });
  notification.allowed = true;
  ws.session = { id: 'B' };
  await assert.rejects(ws.native.enablePush(ws, 'B', true), { feedbackKey: 'push_retry' });
  assert.equal(callbacks.size, 0);
  locked = false;
  const obsolete = ws.native.enablePush(ws, 'B', true);
  await started.promise;
  ws.native.invalidateExternal();
  ws.authEpoch++;
  ws.session = { id: 'C' };
  pending.resolve(store.get('cn.push.A'));
  await obsolete;
  assert.equal(pushCalls.includes('deleteToken'), false);
  assert.deepEqual(calls, []);
  assert.equal(callbacks.size, 0);
  assert.deepEqual([...store.keys()], ['cn.push.A']);
});

test('an uncleared token stays blocked across restarts, failed deletion and stale SDK results until a fresh token arrives', async t => {
  const { ws, notification, cleanup, calls, store, callbacks } = await nativeEntryFixture(t);
  ws.session = { id: 'owner' };
  notification.allowed = true;
  await ws.native.enablePush(ws, 'owner', true);
  cleanup.failChat = cleanup.failToken = true;
  await assert.rejects(ws.native.disablePush('owner', 'access'), { feedbackKey: 'push_retry' });
  ws.native.invalidateExternal();
  const { installInputs } = await nativeInputs('uncleared-after-restart');
  const replacement = { ...ws, session: { id: 'other' } };
  installInputs(replacement);
  const enable = () => replacement.native.enablePush(replacement, 'other', true);
  await assert.rejects(enable(), { feedbackKey: 'push_retry' });
  cleanup.failToken = false;
  await assert.rejects(enable(), { feedbackKey: 'push_retry' });
  assert.equal(callbacks.size, 0);
  assert.equal(await replacement.native.restorePush('other'), 'disabled');
  assert.equal(calls.filter(c => c.method === 'PUT').length, 2);
  globalThis.nativeInputTest.push.getToken = async () => 'fresh';
  await enable();
  assert.deepEqual(calls.slice(-2).map(c => [c.method, c.body.token]), [['PUT', 'fresh'], ['PUT', 'fresh']]);
  assert.equal(store.get('cn.push.other').token, 'fresh');
  assert.equal(callbacks.size, 1);
});

test('failed late unbind keeps the former account retryable before the replacement starts watching', async t => {
  const { ws, notification, installInputs, cleanup, pushCalls, callbacks } = await nativeEntryFixture(t);
  ws.session = { id: 'owner' };
  notification.allowed = true;
  await ws.native.enablePush(ws, 'owner', true);
  cleanup.failChat = true;
  cleanup.unbindChat = () => installInputs({ ...ws, session: { id: 'other' } });
  await assert.rejects(ws.native.disablePush('owner', 'access'), { feedbackKey: 'push_retry' });
  assert.equal(pushCalls.includes('deleteToken'), false);
  assert.equal(await ws.native.restorePush('owner'), 'enabled');
  assert.equal(callbacks.size, 0);
});

test('cleaning an unrelated saved registration cannot clear a failed unbind for the current device token', async t => {
  const { ws, store, notification, cleanup, installInputs, calls } = await nativeEntryFixture(t);
  ws.session = { id: 'owner' };
  notification.allowed = true;
  await ws.native.enablePush(ws, 'owner', true);
  cleanup.failChat = cleanup.failToken = true;
  await assert.rejects(ws.native.disablePush('owner', 'access'), { feedbackKey: 'push_retry' });
  const replacement = { ...ws, session: { id: 'other' } };
  installInputs(replacement);
  store.set('cn.push.other', { enabled: false, confirmed: false, token: 'obsolete' });
  cleanup.failChat = false;
  await replacement.native.disablePush('other', 'access');
  assert.equal(await replacement.native.restorePush('other'), 'disabled');
  await assert.rejects(replacement.native.enablePush(replacement, 'other', true), { feedbackKey: 'push_retry' });
  assert.equal(calls.filter(c => c.method === 'PUT').length, 2);
});

test('a replacement account obtains a fresh token after an in-flight device deletion', async t => {
  const { ws, notification, installInputs, store, calls, callbacks } = await nativeEntryFixture(t);
  ws.session = { id: 'owner' };
  notification.allowed = true;
  await ws.native.enablePush(ws, 'owner', true);
  const deleting = Promise.withResolvers();
  const finish = Promise.withResolvers();
  let deleted = false;
  globalThis.nativeInputTest.push.deleteToken = async () => { deleting.resolve(); await finish.promise; deleted = true; };
  globalThis.nativeInputTest.push.getToken = async () => deleted ? 'fresh' : 'stale';
  const disabling = ws.native.disablePush('owner', 'access');
  await deleting.promise;
  const replacement = { ...ws, session: { id: 'other' } };
  installInputs(replacement);
  const registering = replacement.native.enablePush(replacement, 'other', true);
  await new Promise(resolve => setImmediate(resolve));
  finish.resolve();
  await Promise.all([disabling, registering]);
  assert.equal(store.get('cn.push.other').token, 'fresh');
  assert.deepEqual(calls.slice(-2).map(c => [c.method, c.body.token]), [['PUT', 'fresh'], ['PUT', 'fresh']]);
  assert.equal(callbacks.size, 1);
});

test('a second account change during forced token renewal can only register the final account', async t => {
  const { ws, notification, cleanup, installInputs, callbacks, calls, store } = await nativeEntryFixture(t);
  notification.allowed = true;
  ws.session = { id: 'owner' };
  await ws.native.enablePush(ws, 'owner', true);
  cleanup.failChat = cleanup.failToken = true;
  await assert.rejects(ws.native.disablePush('owner', 'access'), { feedbackKey: 'push_retry' });
  const deleting = Promise.withResolvers(), finish = Promise.withResolvers();
  let deletions = 0;
  globalThis.nativeInputTest.push.deleteToken = async () => {
    deletions++;
    deleting.resolve();
    await finish.promise;
    globalThis.nativeInputTest.push.getToken = async () => 'safe';
  };
  const second = { ...ws, session: { id: 'second' } };
  installInputs(second);
  const obsolete = second.native.enablePush(second, 'second', true);
  await deleting.promise;
  const last = { ...ws, session: { id: 'last' } };
  installInputs(last);
  const registering = last.native.enablePush(last, 'last', true);
  finish.resolve();
  await Promise.all([obsolete, registering]);
  assert.equal(deletions, 1);
  assert.equal(await second.native.restorePush('second'), 'disabled');
  assert.equal(store.get('cn.push.last').token, 'safe');
  assert.deepEqual(calls.filter(c => c.method === 'PUT').map(c => c.body.token), ['one', 'one', 'safe', 'safe']);
  assert.equal(callbacks.size, 1);
});

test('late push cleanup cannot remove a replacement workspace listener for the same owner', async t => {
  const { ws, notification, callbacks, installInputs, rotations, store } = await nativeEntryFixture(t);
  ws.session = { id: 'owner' };
  notification.allowed = true;
  await ws.native.enablePush(ws, 'owner', true);
  const deleting = Promise.withResolvers();
  const finish = Promise.withResolvers();
  globalThis.nativeInputTest.push.deleteToken = () => { deleting.resolve(); return finish.promise; };
  globalThis.nativeInputTest.push.getToken = async () => 'fresh';
  const disabling = ws.native.disablePush('owner', 'access');
  await deleting.promise;
  const replacement = { ...ws };
  installInputs(replacement);
  const registering = replacement.native.enablePush(replacement, 'owner', true, 'replacement');
  finish.resolve();
  await Promise.all([disabling, registering]);
  const [current] = callbacks;
  assert.equal(callbacks.size, 1);
  assert.equal(await replacement.native.restorePush('owner'), 'enabled');
  assert.equal(store.get('cn.push.owner').token, 'fresh');
  current('new');
  assert.deepEqual(rotations, ['new']);
});

test('restored push drops old listeners on permission loss, account change and workspace replacement', async t => {
  const { ws, notification, callbacks, store, rotations, installInputs } = await nativeEntryFixture(t);
  ws.session = { id: 'owner' };
  ws.access = 'access';
  store.set('cn.push.owner', { enabled: true, token: 'saved' });
  notification.allowed = true;
  await ws.native.enablePush(ws, 'owner', false);
  const [first] = callbacks;
  first('renewed');
  notification.allowed = false;
  await assert.rejects(ws.native.enablePush(ws, 'owner', false), /未开启/);
  assert.equal(callbacks.size, 0);
  assert.equal(await ws.native.restorePush('owner'), 'disabled');
  store.set('cn.push.owner', { enabled: true, confirmed: true, token: 'saved' });
  notification.allowed = true;
  await ws.native.enablePush(ws, 'owner', false);
  const [restored] = callbacks;
  first('obsolete');
  ws.session = { id: 'other' };
  restored('wrong-account');
  ws.native.invalidateExternal();
  assert.equal(callbacks.size, 0);
  await assert.rejects(ws.native.enablePush(ws, 'other', true), { feedbackKey: 'push_retry' });
  assert.equal(callbacks.size, 0);
  globalThis.nativeInputTest.push.getToken = async () => 'other-device-token';
  await ws.native.enablePush(ws, 'other', true);
  const [current] = callbacks;
  restored('late');
  current('current');
  installInputs(ws);
  assert.equal(callbacks.size, 0);
  current('replaced');
  assert.deepEqual(rotations, ['renewed', 'current']);
});

test('signing out during push preference restoration cannot start a token listener or request a token', async t => {
  const pending = Promise.withResolvers();
  const reading = Promise.withResolvers();
  const { ws, notification, pushCalls, calls } = await nativeEntryFixture(t, () => {
    reading.resolve();
    return pending.promise;
  });
  ws.session = { id: 'owner' };
  notification.allowed = true;
  const restoring = ws.native.enablePush(ws, 'owner', false);
  await reading.promise;
  ws.native.invalidateExternal();
  ws.authEpoch++;
  ws.session = null;
  pending.resolve({ enabled: true, token: 'saved' });
  await restoring;
  assert.deepEqual(pushCalls, []);
  assert.deepEqual(calls, []);
});

test('import only granted share URIs and route task notifications without initializing Push Kit', async t => {
  const { ws, launch, ability, pushCalls } = await nativeEntryFixture(t);
  const events = [];
  ws.native.listen(e => events.push(e));
  assert.equal(ws.native.readAppVersion(), '1.2.3');
  launch({action:'ohos.want.action.sendData',records:[
    {uri:'file://org.test.cindy/data/storage/el2/base/files/private'},
    {uri:'file://docs/Download/%2E%2E/private'},{uri:'file:///data/private'},
    {utd:'general.plain-text',content:'shared text'}, {uri:'file://org.test.sender/data/storage/el2/base/files/sample.png'}
  ]},ability);
  await Promise.resolve();await Promise.resolve();
  assert.deepEqual(events[0].share,{text:'shared text',uris:['file://org.test.sender/data/storage/el2/base/files/sample.png']});
  launch({parameters:{accountId:'owner',deepLink:'/sessions/task?deviceId=mac'}},ability);
  assert.deepEqual(events[1].target,{owner:'owner',task:'task',host:'mac'});
  assert.deepEqual(pushCalls, []);
});

test('register, rotate and unbind one device and import only granted share URIs', async () => {
  const store=new Map(), calls=[], rotations=[], events=[];
  let rotate, permission=false, deleted=0, tokenError=false, failDelete=false, interrupted;
  const tasks = 'https://test.invalid/api/device-link/push-token', chat = 'https://chat.test.invalid/v1/push-token';
  const failures = new Set();
  const preferences = new Map();
  globalThis.nativeInputTest={
    bundleManager: {
      BundleFlag: { GET_BUNDLE_INFO_DEFAULT: 0 },
      getBundleInfoForSelfSync: () => ({ versionName: '1.2.3' }),
    },
    notificationPreferences: () => ({ getSync: (k,v) => preferences.get(k) ?? v, putSync: (k,v) => preferences.set(k,v), flush: async () => {} }),
    notification:{isNotificationEnabled:async()=>permission,requestEnableNotification:async()=>{}},
    push:{getToken:async()=>{ if (tokenError) throw Object.assign(new Error(), {code:1000900010}); return 'one'; },
      deleteToken:async()=>{if(failDelete)throw new Error();deleted++;},on:(event,obj,cb)=>{rotate=cb;}},
    sessionKeys: async prefix => [...store.keys()].filter(key => key.startsWith(prefix)),
    readSession:async key=>store.get(key),saveSession:async(value,key)=>store.set(key,value),
    request:async(url,body,token,method)=>{
      assert.ok(url.endsWith('/push-token'));assert.equal(token,'access');
      calls.push({url,body,method});
      if (method === 'DELETE') {
        if (failDelete && url === chat) throw new Error();
        return url === tasks ? {deleted:true} : {registered:false};
      }
      if (url === chat && !interrupted) interrupted = structuredClone(store.get('cn.push.owner'));
      if (failures.has(url) && url === tasks) throw Object.assign(new Error(), {httpStatus:400});
      return {registered:true,deliveryConfigured:!failures.has(url)};
    }
  };
  try {
    const {installInputs,launch}=await nativeInputs('register');
    const ws={session:{id:'owner'},token:async()=>'access',refreshPush:t=>rotations.push(t)};
    const ability={context:{abilityInfo:{bundleName:'org.test.cindy'}}};
    launch({},ability);installInputs(ws);ws.native.listen(e=>events.push(e));
    assert.equal(ws.native.readAppVersion(), '1.2.3');
    await assert.rejects(ws.native.enablePush(ws,'owner',true),/未开启/);assert.deepEqual(calls,[]);
    permission = true;
    tokenError = true;
    await assert.rejects(ws.native.enablePush(ws,'owner',true), { code: 1000900010 });
    assert.equal(await ws.native.restorePush('owner'), 'disabled');
    tokenError = false;
    assert.equal(await ws.native.enablePush(ws,'owner',true),'push_enabled');
    assert.equal(await ws.native.restorePush('owner'),'enabled');
    await ws.native.savePushPreview(ws.context, false);
    rotate('two');assert.deepEqual(rotations,['two']);await ws.native.enablePush(ws,'owner',false,rotations[0]);
    await ws.native.disablePush('owner','access');
    assert.deepEqual(calls, ['one','two'].flatMap(token => [tasks,chat].map(url => ({
      url, method:'PUT', body:{token,platform:'harmonyos',provider:'huawei',appVariant:'cn',preview:token==='one'}
    }))).concat([tasks,chat].map(url=>({url,method:'DELETE',body:{token:'two'}}))));
    assert.equal(deleted,1);
    assert.equal(await ws.native.restorePush('owner'),'disabled');
    store.set('cn.push.owner', interrupted);
    const restarted = { session: { id: 'owner' } };
    installInputs(restarted);
    assert.equal(await restarted.native.restorePush('other'), 'disabled');
    assert.equal(await restarted.native.restorePush('owner'), 'pending');
    failDelete = true;
    await assert.rejects(restarted.native.disablePush('owner','access'), { feedbackKey:'push_retry' });
    assert.equal(await restarted.native.restorePush('owner'), 'pending');
    failDelete = false;
    await restarted.native.disablePush('owner','access');
    assert.deepEqual(calls.slice(-2), [tasks,chat].map(url=>({url,method:'DELETE',body:{token:'one'}})));
    assert.equal(await restarted.native.restorePush('owner'), 'disabled');
    installInputs(ws);
    ws.native.listen(e => events.push(e));
    ws.settings = { relays: { route: { name: 'Studio' } } };
    assert.equal(await ws.native.enablePush(ws,'owner',true),'push_chat_only');
    assert.deepEqual(calls.slice(-2).map(c => [c.url, c.method]), [[tasks, 'DELETE'], [chat, 'PUT']]);
    ws.settings.relays.route = undefined;
    launch({ uri: 'cindycn://relay/join?test' }, ability);
    assert.deepEqual(events.pop(), { relayInvitation: 'cindycn://relay/join?test' });
    failures.add(chat);
    assert.equal(await ws.native.enablePush(ws,'owner',true),'push_task_only');
    failures.clear();
    failures.add(tasks);
    assert.equal(await ws.native.enablePush(ws,'owner',true),'push_chat_only');
    failDelete = true;
    await assert.rejects(ws.native.disablePush('owner','access'), {feedbackKey:'push_retry'});
    assert.equal(await ws.native.restorePush('owner'),'enabled');
    failDelete = false;
    await ws.native.disablePush('owner','access');
    failures.add(chat);
    await assert.rejects(ws.native.enablePush(ws,'owner',true), {feedbackKey:'push_unconfigured'});
    assert.equal(await ws.native.restorePush('owner'),'disabled');
    failures.clear();
    await ws.native.savePushPreview(ws.context,true);
    await ws.native.enablePush(ws,'owner',true);
    await ws.native.savePushPreview(ws.context,false);
    failures.add(tasks);
    await assert.rejects(ws.native.enablePush(ws,'owner',false), {feedbackKey:'push_unavailable'});
    assert.equal(await ws.native.restorePush('owner'),'disabled');
    assert.deepEqual(calls.slice(-2).map(c=>[c.method,c.url]), [['DELETE',tasks],['DELETE',chat]]);
    const before = calls.length;
    ws.token = async () => { ws.session = {id:'switched'}; return 'access'; };
    await ws.native.enablePush(ws,'owner',true);
    assert.equal(calls.length,before);
    launch({action:'ohos.want.action.sendData',records:[
      {uri:'file://org.test.cindy/data/storage/el2/base/files/private'},
      {uri:'file://docs/Download/%2E%2E/private'},{uri:'file:///data/private'},
      {utd:'general.plain-text',content:'shared text'}, {uri:'file://org.test.sender/data/storage/el2/base/files/sample.png'}
    ]},ability);
    await Promise.resolve();await Promise.resolve();
    assert.deepEqual(events[0].share,{text:'shared text',uris:['file://org.test.sender/data/storage/el2/base/files/sample.png']});
    for (const scheme of ['cindy', 'cindycn', 'xdt-maker']) {
      launch({uri:scheme + '://session/session%2Fwith%20space?message=client%2F9&device=device%2F1'}, ability);
      assert.deepEqual(events.pop(), {taskLink:{host:'device/1',task:'session/with space',message:'client/9'}});
      launch({uri: scheme + '://session/t%2E1?message=m%3A2&device=desk'}, ability);
      assert.deepEqual(events.pop(), {taskLink:{host:'desk',task:'t.1',message:'m:2'}});
      launch({uri: scheme + '://session/t1?device=desk'}, ability);
      assert.deepEqual(events.pop(), {taskLink:{host:'desk',task:'t1',message:''}});
    }
    for (const uri of ['cindy://session/%2f?device=a', 'xdt-maker://session/a%2F..%2Fb',
      'xdt-maker://session/task?message=%20', 'xdt-maker://session/task?device=a%0Ab',
      'xdt-maker://session/task?device=..', 'xdt-maker://project/task','cindy://session/session?device=a&device=b',
      'cindy://session/task?message=bad%','cindy://session/task?device=desk&action=send']) launch({uri}, ability);
    assert.equal(events.length, 1);
    launch({parameters:{accountId:'owner',deepLink:'/sessions/task?deviceId=mac'}},ability);
    assert.deepEqual(events[1].target,{owner:'owner',task:'task',host:'mac'});
    launch({action:'ohos.want.action.viewData',uri:'file://docs/storage/Users/currentUser/Download/report.pdf'},ability);
    assert.deepEqual(events[2].share,{text:'',uris:['file://docs/storage/Users/currentUser/Download/report.pdf']});
    launch({
      action:'ohos.want.action.viewData',
      uri:'file://org.test.sender/data/storage/el2/base/files/spec.md',
      parameters:{'ability.params.stream':[
        'file://org.test.sender/data/storage/el2/base/files/spec.md',
        'file://org.test.cindy/data/storage/el2/base/files/private',
        'file://docs/Download/%2E%2E/secret.txt',
      ]},
    },ability);
    assert.deepEqual(events[3].share,{text:'',uris:['file://org.test.sender/data/storage/el2/base/files/spec.md']});
    launch({action:'ohos.want.action.viewData',uri:'file://org.test.cindy/data/storage/el2/base/files/private'},ability);
    assert.ok(typeof events[4].error === 'string' && events[4].error.length > 0);
    launch({action:'ohos.want.action.viewData',uri:'file://docs/Download/%E0%A4%A/broken.pdf'},ability);
    assert.ok(typeof events[5].error === 'string' && events[5].error.length > 0);
    launch({action:'ohos.want.action.viewData',uri:'file://../data/secret.pdf'},ability);
    assert.ok(typeof events[6].error === 'string' && events[6].error.length > 0);
    launch({action:'ohos.want.action.viewData',uri:'file://./data/secret.pdf'},ability);
    assert.ok(typeof events[7].error === 'string' && events[7].error.length > 0);
    launch({action:'ohos.want.action.viewData',uri:'file://docs/Download/report.pdf'},{context:{abilityInfo:{}}});
    assert.ok(typeof events[8].error === 'string' && events[8].error.length > 0);
    const countBeforeAuth = events.length;
    launch({action:'ohos.want.action.viewData',uri:'cindycn://auth?code=1&state=2'},ability);
    assert.equal(events.length, countBeforeAuth);
    const [chatActorId, conversation, message, thread] = [1,2,3,4].map(i=>'00000000-0000-4000-a000-00000000000'+i);
    const deepLink = '/companions/groups/'+conversation+'?messageId='+message;
    launch({parameters:{chatActorId, deepLink:deepLink+'&threadRootId='+thread}},ability);
    assert.deepEqual(events[9].target,{chatActorId,conversation,message,thread});
    const buddyLink = '/sessions/t?deviceId=mac&resourceCollectionId=teammates&resourceId=bot%2F1&resourceKind=bot';
    launch({parameters:{accountId:'owner',deepLink:buddyLink}},ability);
    assert.deepEqual(events[10].target,{owner:'owner',task:'t',host:'mac',botId:'bot/1'});
    launch({parameters:{accountId:'owner',deepLink:'/companions/groups/g?deviceId=mac'}},ability);
    assert.deepEqual(events[11].target,{owner:'owner',localGroup:'g',host:'mac'});
    for (const id of ['%', '%00', '%20', 'bot&resourceId=other']) {
      launch({parameters:{accountId:'owner',deepLink:buddyLink.replace('bot%2F1',id)}},ability);
    }
    for (const parameters of [{chatActorId,deepLink:deepLink+'&extra=x'}, {chatActorId,deepLink,accountId:'owner'},
      {chatActorId,deepLink:'https://example.invalid'+deepLink}, {chatActorId,deepLink:'/sessions/t?deviceId=mac'},
      {chatActorId:'invalid',deepLink}, {accountId:'owner',deepLink}]) launch({parameters},ability);
    assert.equal(events.length,12);
  } finally {delete globalThis.nativeInputTest;}
});

async function legacyPushFixture(t, name, preview = true) {
  const calls = [];
  const records = new Map([['cn.push.owner', { enabled: true, token: 'legacy' }]]);
  let online = false;
  globalThis.nativeInputTest = {
    notificationPreferences: () => ({ getSync: () => preview }),
    notification: { isNotificationEnabled: async () => true },
    push: { getToken: async () => 'legacy', deleteToken: async () => calls.push('invalidate'), on() {} },
    sessionKeys: async prefix => [...records.keys()].filter(key => key.startsWith(prefix)),
    readSession: async key => records.get(key),
    saveSession: async (value, key) => records.set(key, value),
    request: async (url, body, access, method) => {
      calls.push(method);
      if (method === 'DELETE') return url.includes('device-link') ? { deleted: true } : { registered: false };
      if (!online) throw new Error('offline');
      return { registered: true, deliveryConfigured: true };
    },
  };
  t.after(() => { delete globalThis.nativeInputTest; });
  const { installInputs } = await nativeInputs(name);
  const launch = () => {
    const app = { session: { id: 'owner' }, token: async () => 'access' };
    installInputs(app);
    return app;
  };
  return { launch, calls, records, recover: () => { online = true; } };
}

test('legacy push opt-in survives a failed refresh and is confirmed only after recovery', async t => {
  const { launch, calls, records, recover } = await legacyPushFixture(t, 'upgrade');
  const app = launch();
  assert.equal(await app.native.restorePush('owner'), 'enabled');
  await assert.rejects(app.native.enablePush(app, 'owner', false), { feedbackKey: 'push_unavailable' });
  assert.deepEqual(calls, ['PUT', 'PUT']);
  assert.deepEqual(records.get('cn.push.owner'), { enabled: true, token: 'legacy' });
  const restarted = launch();
  assert.equal(await restarted.native.restorePush('owner'), 'enabled');
  recover();
  assert.equal(await restarted.native.enablePush(restarted, 'owner', false, 'rotated'), 'push_enabled');
  assert.deepEqual(records.get('cn.push.owner'), { enabled: true, confirmed: true, token: 'rotated', preview: true });
  assert.deepEqual(calls, ['PUT', 'PUT', 'PUT', 'PUT']);
});

test('legacy push migration preserves preview protection and excludes incomplete registrations', async t => {
  const { launch, calls, records } = await legacyPushFixture(t, 'upgrade-preview', false);
  const app = launch();
  await assert.rejects(app.native.enablePush(app, 'owner', false), { feedbackKey: 'push_unavailable' });
  assert.deepEqual(calls, ['PUT', 'PUT', 'DELETE', 'DELETE', 'invalidate']);
  assert.equal(await app.native.restorePush('owner'), 'disabled');
  records.set('cn.push.owner', { enabled: true });
  assert.equal(await app.native.restorePush('owner'), 'disabled');
  records.set('cn.push.owner', { enabled: false, confirmed: false, token: 'interrupted' });
  assert.equal(await app.native.restorePush('owner'), 'pending');
});

test('module.json5 declares separate HarmonyOS viewData FileOpen skill with whitelisted UTDs', () => {
  const manifest = JSON.parse(readFileSync(new URL('../entry/src/main/module.json5', import.meta.url), 'utf8'));
  const entry = manifest.module.abilities.find(ability => ability.name === 'EntryAbility');
  assert.ok(entry);
  const browsable = entry.skills.find(skill =>
    skill.actions?.includes('ohos.want.action.viewData') && skill.entities?.includes('entity.system.browsable'),
  );
  assert.ok(browsable);
  assert.ok(browsable.uris.every(uri => uri.scheme === 'cindycn'));
  assert.ok(browsable.uris.some(uri => uri.host === 'session'));
  assert.deepEqual(entry.skills.flatMap(skill => skill.uris || []).filter(uri => uri.scheme === 'cindy'),
    [{scheme:'cindy',host:'session'}]);
  const legacy = entry.skills.find(skill => skill.uris?.some(uri => uri.scheme === 'xdt-maker'));
  assert.ok(legacy?.actions.includes('ohos.want.action.viewData') && legacy.entities.includes('entity.system.browsable'));
  assert.deepEqual(entry.skills.flatMap(skill => skill.uris || []).filter(uri => uri.scheme === 'xdt-maker'),
    [{scheme:'xdt-maker',host:'session'}]);

  const fileOpen = entry.skills.find(skill =>
    skill.actions?.includes('ohos.want.action.viewData') && !skill.entities?.includes('entity.system.browsable'),
  );
  assert.ok(fileOpen);
  assert.ok(fileOpen.uris.length > 0);
  for (const uri of fileOpen.uris) {
    assert.equal(uri.scheme, 'file');
    assert.equal(uri.linkFeature, 'FileOpen');
    assert.equal(uri.maxFileSupported, 1);
  }
  const utds = fileOpen.uris.map(uri => uri.utd);
  for (const expected of [
    'general.text',
    'com.adobe.pdf',
    'org.openxmlformats.wordprocessingml.document',
    'org.openxmlformats.spreadsheetml.sheet',
    'org.openxmlformats.presentationml.presentation',
    'org.oasis.opendocument.text',
    'general.image',
    'general.zip-archive',
  ]) {
    assert.ok(utds.includes(expected), `Missing UTD ${expected}`);
  }
  for (const disallowed of [
    'general.file',
    'general.object',
    'general.archive',
    'com.android.apk',
    'general.audio',
    'general.video',
    'general.media',
  ]) {
    assert.ok(!utds.includes(disallowed), `Disallowed UTD ${disallowed}`);
  }
});

test('retry an ambiguous PUT against one private object and release staging files', async () => {
  const routes = {
    '@ohos.file.fs': 'export default globalThis.mediaTest.fs;',
    '@ohos.file.fileuri': "export default {FileUri:class {name='retry.txt'}};",
    '@ohos.multimedia.cameraPicker':'export default {};', '@ohos.multimedia.camera':'export default {};',
    '@ohos.file.hash': "export default {hash:async()=>'a'.repeat(64)};",
    '@ohos.util': "export default {generateRandomUUID:()=>crypto.randomUUID()};",
    '@ohos.file.picker':'export default {};','@ohos.file.photoAccessHelper':'export default globalThis.mediaTest.photos;',
    '@ohos.data.uniformTypeDescriptor':"export default {getUniformDataTypeByFilenameExtension:()=>1,getTypeDescriptor:()=>({mimeTypes:['text/plain']})};",
    '@hms.collaboration.rcp':'export default globalThis.mediaTest.rcp;',
    './protocol.generated':"export const deviceLinkApiBaseUrl='https://test.invalid'; export const ossApiBaseUrl='https://oss.test.invalid'; export const GROUP_AVATAR_MAX_BYTES=5*1024*1024; export const uploadPublicAvatar=async()=>'https://cdn.test.invalid/a.png';",
    './media':'export const uploadedFile=(meta,key)=>({...meta,id:key});',
    './platform':'export const request=globalThis.mediaTest.presign;'
  };
  const bundle = await build({entryPoints:[fileURLToPath(new URL('../entry/src/main/ets/services/nativeMedia.js',import.meta.url))],
    format:'esm',bundle:true,write:false,plugins:[{name:'staged-upload',setup(b) {
      b.onResolve({filter:/.*/},a=>a.path in routes?{namespace:'test',path:a.path}:null);
      b.onLoad({filter:/.*/,namespace:'test'},a=>({contents:routes[a.path]}));
    }}]});
  let presigns=0, closed=0, attempts=0;
  const copies=new Set();
  const fs={open:async()=>({fd:1}),OpenMode:{READ_ONLY:0},stat:async()=>({size:4,isFile:()=>true}),
    copyFile:async(fd,path)=>copies.add(path),close:async()=>{closed++;},accessSync:p=>copies.has(p),unlink:async p=>copies.delete(p)};
  globalThis.mediaTest={fs,presign:async(url,body,bearer)=>{
    presigns++;assert.equal(bearer,'secret');assert.equal(body.size,4);
    return {key:'object',putUrl:'https://oss.invalid/signed',expiresAt:new Date(Date.now()+60000).toISOString()};
  },rcp:{Request:class { constructor(url,method,headers,body){Object.assign(this,{url,method,headers,body});} },
    UploadFromFile:class {},createSession:()=>({close(){},async fetch(req){
      assert.equal(req.method,'PUT');assert.equal(req.url,'https://oss.invalid/signed');
      assert.deepEqual(req.headers,{'Content-Type':'text/plain','x-oss-object-acl':'private'});
      if (++attempts===1) throw new Error('lost reply');return {statusCode:200};
    }})}};
  globalThis.mediaTest.photos = {
    PhotoViewMIMETypes: {IMAGE_VIDEO_TYPE:'*/*'}, PhotoViewPicker: class {
      async select(options) {
        assert.deepEqual(options, {MIMEType:'*/*', maxSelectNumber:2});
        return {photoUris:['second','first']};
      }
    }
  };
  try {
    const {uploadFile,pickFile}=await import('data:text/javascript;base64,'+Buffer.from(bundle.outputFiles[0].text).toString('base64'));
    const ctx={cacheDir:'/cache'},tickets=new Map();
    assert.deepEqual(await pickFile(ctx,true,2), ['second','first']);
    const pick = files=>uploadFile(ctx,'file://docs/retry.txt',async()=>'secret',{tickets},files);
    await assert.rejects(pick([]),/lost reply/);
    const file=await pick([]);await pick([file]);
    assert.equal(presigns,1);assert.equal(attempts,2);assert.equal(closed,3);assert.equal(copies.size,0);
    const bareTransfer = { cancelled: false };
    const bareFile = await uploadFile(ctx, 'file://docs/retry.txt', async () => 'secret', bareTransfer, []);
    assert.equal(bareFile.name, file.name);
    assert.equal(bareFile.sha256, file.sha256);
    assert.equal(bareFile.ossRef, file.ossRef);
    assert.ok(bareTransfer.tickets instanceof Map);
    assert.equal(presigns, 2);

    const id = 'aa000000-0000-4000-8000-000000000098', calls = [];
    const transfer = { tickets: new Map() };
    const api = async (path, body) => {
      calls.push([path, body]);
      return path === '/media' ? { id, uploadUrl: 'https://uploads.invalid/group' } : {};
    };
    globalThis.mediaTest.rcp.createSession = () => ({ close() {}, fetch: async req => {
      assert.equal(req.url, 'https://uploads.invalid/group');
      assert.deepEqual(req.headers, { 'Content-Type': 'text/plain' });
      return { statusCode: 201 };
    } });
    const uploaded = await uploadFile(ctx, 'file://docs/retry.txt', null, transfer, [], api);
    assert.equal(uploaded.id, id);
    assert.deepEqual(calls.map(([path]) => path), ['/media', '/media/' + id + '/complete']);
    assert.equal(calls[1][1].operationId, 'seal:' + id);
    assert.equal(copies.size, 0);
    globalThis.mediaTest.rcp.createSession = () => ({ close() {}, fetch: async () => {
      transfer.cancelled = true;
      return { statusCode: 201 };
    } });
    await assert.rejects(uploadFile(ctx, 'file://docs/retry.txt', null, transfer, [], api), /取消/);
    assert.equal(calls.length, 3);
    assert.equal(copies.size, 0);
  } finally {delete globalThis.mediaTest;}
});

test('browse the last tall message, distinguish incoming messages from history, and jump back to the tail', async () => {
  const files = await build({
    entryPoints: [fileURLToPath(new URL('../entry/src/main/ets/pages/MessageScroll.ets', import.meta.url))],
    bundle: true, write: false, format: 'esm', loader: { '.ets': 'ts' },
    tsconfigRaw: { compilerOptions: { experimentalDecorators: true } },
    banner: { js: "const Observed = type => type, ScrollSource = {DRAG:'drag',SCROLLER:'scroller'}, Edge = {Bottom:'bottom'}, ScrollAlign = {END:'end'};" }
  });
  const { MessageScrollPosition } = await import('data:text/javascript;base64,' + Buffer.from(files.outputFiles[0].text).toString('base64'));
  const viewport = new MessageScrollPosition();
  let bottom = 600;
  const jumps = [];
  const list = {
    isAtEnd: () => false,
    getItemRect: () => ({ y: bottom - 1200, height: 1200 }),
    scrollToIndex: (...args) => jumps.push(args),
    scrollEdge: edge => jumps.push([edge])
  };
  viewport.resize(list, 1, 600);
  viewport.beforeScroll('drag');
  bottom = 606; viewport.measure(list, 1, -6);
  assert.equal(viewport.away, false);
  bottom = 640; viewport.measure(list, 1, -34);
  assert.equal(viewport.away, true);
  viewport.observeTail({ id: 'last' }, [{ id: 'older' }, { id: 'last' }]);
  assert.equal(viewport.unread, false);
  viewport.observeTail({ id: 'streaming' }, [{ id: 'final' }]);
  assert.equal(viewport.unread, true);
  viewport.resize(list, 2, 360);
  assert.deepEqual(jumps, []);
  viewport.jump(list, 2);
  assert.deepEqual(jumps, [[2, true, 'end']]);
  assert.equal(viewport.away || viewport.unread, false);

  viewport.resize(list, 2, 600, true);
  viewport.beforeScroll('drag');
  bottom = 640; viewport.measure(list, 2, -40, true);
  assert.equal(viewport.away, false);
  bottom = 670; viewport.measure(list, 2, -30, true);
  assert.equal(viewport.away, true);
  const seen = { id: 'last', seq: '9007199254740992' };
  const ownMessage = { id: 'own', seq: '9007199254740993', role: 'user' };
  const notice = { id: 'notice', seq: '9007199254740994', interactive: false };
  viewport.observeTail(seen, [ownMessage, notice], true);
  assert.equal(viewport.unread, false);
  viewport.observeTail(seen, [ownMessage, notice, { id: 'incoming', seq: '9007199254740995', role: 'assistant' }], true);
  assert.equal(viewport.unread, true);
  bottom = 615; viewport.measure(list, 2, 55, true);
  assert.equal(viewport.following, true);
  bottom = 700; viewport.measure(list, 2, -85, true);
  viewport.observeTail({ id: 'anchor' }, [{ id: 'older' }, { id: 'anchor' }], true);
  assert.equal(viewport.unread, false);
  viewport.observeTail({ id: 'anchor' }, [{ id: 'anchor' }, { id: 'host-reply', role: 'assistant' }], true);
  assert.equal(viewport.unread, true);
});

test('share message screenshot stays readable within retention window and is cleaned after expiry or failure', async () => {
  const routes = {
    '@kit.AbilityKit': 'export {};',
    '@kit.ArkUI': 'export {};',
    '@kit.ImageKit': 'export const image = globalThis.shareTest.image;',
    '@ohos.file.fs': 'export default globalThis.shareTest.fs;',
    '@ohos.file.fileuri': 'export default { getUriFromPath: p => "file://org.test.cindy" + p };',
    '@ohos.util': 'export default { generateRandomUUID: () => globalThis.shareTest.nextUuid() };',
    '@ohos.file.hash': 'export default {};',
    '@ohos.file.picker': 'export default {};',
    '@ohos.multimedia.cameraPicker': 'export default {};',
    '@ohos.multimedia.camera': 'export default {};',
    '@ohos.file.photoAccessHelper': 'export default {};',
    '@ohos.data.uniformTypeDescriptor': 'export default {};',
    '@hms.collaboration.rcp': 'export default {};',
    '@hms.collaboration.systemShare': 'export default globalThis.shareTest.systemShare;',
    './protocol.generated': 'export const deviceLinkApiBaseUrl = "https://test.invalid"; export const ossApiBaseUrl = "https://oss.test.invalid"; export const GROUP_AVATAR_MAX_BYTES = 5 * 1024 * 1024; export const uploadPublicAvatar = async () => "https://cdn.test.invalid/a.png";',
    './platform': 'export const request = async () => ({});',
    './media': 'export const uploadedFile = (m, k) => ({ ...m, id: k });',
  };
  const bundle = await build({
    stdin: {
      contents: `
        export { sharePixels } from './entry/src/main/ets/pages/ShareMessage.ets';
        export { cleanStaging, cleanExpiredShares, SHARE_RETENTION_MS } from './entry/src/main/ets/services/nativeMedia.js';
      `,
      resolveDir: fileURLToPath(new URL('..', import.meta.url)),
      loader: 'ts',
    },
    format: 'esm',
    bundle: true,
    write: false,
    loader: { '.ets': 'ts' },
    plugins: [{
      name: 'share-cleanup-test',
      setup(b) {
        b.onResolve({ filter: /.*/ }, a => a.path in routes ? { namespace: 'share-stub', path: a.path } : null);
        b.onLoad({ filter: /.*/, namespace: 'share-stub' }, a => ({ contents: routes[a.path] }));
      },
    }],
  });

  const dir = '/cache/attachment-staging';
  const files = new Map();
  const clockMs = Date.now();
  let uuidSeq = 0;
  let showCalls = [];
  let failShow = false;
  let failPack = false;
  let nextFd = 1;
  const openFds = new Map();

  const fsStub = {
    OpenMode: { CREATE: 1, WRITE_ONLY: 2 },
    accessSync: p => p === dir || files.has(p),
    mkdirSync: () => {},
    listFile: async d => d === dir ? [...files.keys()].map(p => p.slice(dir.length + 1)) : [],
    open: async path => {
      const fd = nextFd++;
      openFds.set(fd, path);
      files.set(path, { mtime: Math.floor(clockMs / 1000), bytes: '' });
      return { fd };
    },
    close: async ({ fd }) => { openFds.delete(fd); },
    stat: async path => {
      const entry = files.get(path);
      if (!entry) throw new Error('ENOENT');
      return { mtime: entry.mtime, size: entry.bytes.length };
    },
    unlink: async path => { files.delete(path); },
  };

  globalThis.shareTest = {
    fs: fsStub,
    nextUuid: () => `11111111-1111-4111-8111-${String(++uuidSeq).padStart(12, '0')}`,
    image: {
      createImagePacker: () => ({
        packToFile: async (_pixels, fd) => {
          if (failPack) throw new Error('PACK_FAILED');
          const p = openFds.get(fd);
          if (p && files.has(p)) files.get(p).bytes = 'PNG_MOCK_BYTES';
        },
        release: async () => {},
      }),
    },
    systemShare: {
      SharedData: class { constructor(record) { this.record = record; } },
      ShareController: class {
        constructor(data) { this.data = data; }
        async show(_ctx) {
          showCalls.push(this.data.record.uri);
          if (failShow) throw new Error('SHARE_SHEET_FAILED');
        }
      },
    },
  };

  const ctx = { cacheDir: '/cache' };
  const ui = { getHostContext: () => ctx };
  const fakePixels = () => ({ release: async () => {} });
  let cleanExpiredShares;
  try {
    const mod = await import('data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].text).toString('base64'));
    cleanExpiredShares = mod.cleanExpiredShares;
    const { sharePixels, cleanStaging, SHARE_RETENTION_MS } = mod;

    const uploadPath = `${dir}/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa`;
    const previewPath = `${dir}/preview-bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb.pdf`;
    const legacySharePath = `${dir}/cccccccc-cccc-4ccc-8ccc-cccccccccccc.png`;
    const unrelatedPath = `${dir}/keep-me.txt`;
    files.set(uploadPath, { mtime: Math.floor(clockMs / 1000), bytes: 'u' });
    files.set(previewPath, { mtime: Math.floor(clockMs / 1000), bytes: 'p' });
    files.set(legacySharePath, { mtime: Math.floor((clockMs - SHARE_RETENTION_MS - 5000) / 1000), bytes: 'legacy' });
    files.set(unrelatedPath, { mtime: Math.floor((clockMs - SHARE_RETENTION_MS * 2) / 1000), bytes: 'k' });

    await sharePixels(ui, fakePixels());
    assert.equal(files.has(legacySharePath), false, 'expired legacy <UUID>.png must be swept');
    const sharedPath = `${dir}/share-11111111-1111-4111-8111-000000000001.png`;
    assert.equal(files.get(sharedPath)?.bytes, 'PNG_MOCK_BYTES');
    assert.deepEqual(showCalls, ['file://org.test.cindy' + sharedPath]);

    const freshSweep = await cleanExpiredShares(ctx, clockMs + SHARE_RETENTION_MS - 10_000);
    assert.equal(freshSweep.removed, 0);
    assert.ok(freshSweep.nextDelayMs > 0);
    assert.equal(files.has(sharedPath), true, 'fresh share copy must remain readable for receiving app');

    await cleanStaging(ctx, clockMs + 30_000);
    assert.equal(files.has(uploadPath), false, 'upload staging file must still be cleaned on startup');
    assert.equal(files.has(previewPath), false, 'preview staging file must still be cleaned on startup');
    assert.equal(files.has(sharedPath), true, 'fresh share copy must survive quick restart during hand-off');
    assert.equal(files.has(unrelatedPath), true, 'unrelated files must not be touched');

    const expiredSweep = await cleanExpiredShares(ctx, clockMs + SHARE_RETENTION_MS + 1000);
    assert.equal(expiredSweep.removed, 1);
    assert.equal(expiredSweep.nextDelayMs, 0);
    assert.equal(files.has(sharedPath), false, 'expired share copy must be removed');

    await sharePixels(ui, fakePixels(), () => false);
    assert.equal(files.has(`${dir}/share-11111111-1111-4111-8111-000000000002.png`), false);

    failPack = true;
    await assert.rejects(sharePixels(ui, fakePixels()), /PACK_FAILED/);
    assert.equal(files.has(`${dir}/share-11111111-1111-4111-8111-000000000003.png`), false);
    failPack = false;

    failShow = true;
    await assert.rejects(sharePixels(ui, fakePixels()), /SHARE_SHEET_FAILED/);
    assert.equal(files.has(`${dir}/share-11111111-1111-4111-8111-000000000004.png`), false);
    failShow = false;

    await sharePixels(ui, fakePixels());
    const freshAfterLogoutPath = `${dir}/share-11111111-1111-4111-8111-000000000005.png`;
    assert.equal(files.has(freshAfterLogoutPath), true);
    const forced = await cleanExpiredShares(ctx, clockMs, 0);
    assert.equal(forced.removed, 1);
    assert.equal(files.has(freshAfterLogoutPath), false);
  } finally {
    if (cleanExpiredShares) await cleanExpiredShares(ctx, clockMs, 0).catch(() => {});
    delete globalThis.shareTest;
  }
});

test('uploadFile forwards sharedTaskId to presign-put and isolates presign tickets by scope', async () => {
  const presignBodies = [];
  let putCount = 0;
  const routes = {
    '@ohos.file.fs': 'export default globalThis.uploadTest.fs;',
    '@ohos.file.fileuri': 'export default { FileUri: class { constructor(u) { this.name = u.split("/").pop(); } } };',
    '@ohos.util': 'export default { generateRandomUUID: () => "u-" + (++globalThis.uploadTest.seq) };',
    '@ohos.file.hash': 'export default { hash: async () => "deadbeef" };',
    '@ohos.file.picker': 'export default {};',
    '@ohos.multimedia.cameraPicker': 'export default {};',
    '@ohos.multimedia.camera': 'export default {};',
    '@ohos.file.photoAccessHelper': 'export default {};',
    '@ohos.data.uniformTypeDescriptor': 'export default { getUniformDataTypeByFilenameExtension: ext => ext === ".png" ? "general.png" : "general.plain-text", getTypeDescriptor: t => ({ mimeTypes: [t === "general.png" ? "image/png" : "text/plain"] }) };',
    '@hms.collaboration.rcp': 'export default globalThis.uploadTest.rcp;',
    './protocol.generated': `export const deviceLinkApiBaseUrl = "https://dl.test.invalid"; export const ossApiBaseUrl = "https://oss.test.invalid"; export { uploadPublicAvatar, GROUP_AVATAR_MAX_BYTES } from ${JSON.stringify(fileURLToPath(new URL('../../mobile/src/chat/publicAvatarUpload.ts', import.meta.url)))};`,
    './platform': 'export const request = (url, body) => globalThis.uploadTest.request(url, body);',
    './media': 'export const uploadedFile = (meta, key) => ({ ...meta, id: key, path: key });',
  };
  const bundle = await build({
    entryPoints: [fileURLToPath(new URL('../entry/src/main/ets/services/nativeMedia.js', import.meta.url))],
    format: 'esm', bundle: true, write: false,
    plugins: [{
      name: 'upload-test',
      setup(b) {
        b.onResolve({ filter: /.*/ }, a => a.path in routes ? { namespace: 'upload-stub', path: a.path } : null);
        b.onLoad({ filter: /.*/, namespace: 'upload-stub' }, a => ({ contents: routes[a.path], resolveDir: fileURLToPath(new URL('..', import.meta.url)) }));
      },
    }],
  });
  const staged = new Set();
  globalThis.uploadTest = {
    seq: 0,
    fs: {
      OpenMode: { READ_ONLY: 0 },
      open: async () => ({ fd: 1 }),
      stat: async () => ({ isFile: () => true, size: 12 }),
      copyFile: async (_fd, dest) => { staged.add(dest); },
      close: async () => {},
      mkdirSync: () => {},
      accessSync: p => p === '/cache/attachment-staging' || staged.has(p),
      unlink: async p => { staged.delete(p); },
    },
    rcp: {
      Request: class { constructor(url, method, headers, content) { this.url = url; this.method = method; this.headers = headers; this.content = content; } },
      UploadFromFile: class { constructor(path) { this.path = path; } },
      createSession: () => ({ fetch: async () => { putCount++; return { statusCode: 200 }; }, cancel: () => {}, close: () => {} }),
    },
    request: async (url, body) => {
      if (url === 'https://oss.test.invalid/api/oss/presign-put') {
        presignBodies.push({ url, ...body });
        return {
          putUrl: 'https://oss.test.invalid/put/avatar.png',
          publicUrl: 'https://cdn.test.invalid/avatars/avatar.png',
          headers: { 'x-oss-meta': 'avatar' },
        };
      }
      assert.equal(url, 'https://dl.test.invalid/api/device-link/media/presign-put');
      presignBodies.push(body);
      const key = body.sharedTaskId ? `shared-tasks/${body.sharedTaskId}/file.txt` : 'accounts/me/file.txt';
      return { key, putUrl: 'https://oss.test.invalid/' + key, expiresAt: new Date(Date.now() + 300_000).toISOString() };
    },
  };
  try {
    const { uploadFile, uploadPublicAvatarFile } = await import('data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].text).toString('base64'));
    const ctx = { cacheDir: '/cache' };
    const transfer = { cancelled: false, tickets: new Map() };
    const normal = await uploadFile(ctx, 'file://docs/spec.txt', async () => 'tok', transfer, []);
    const shared = await uploadFile(ctx, 'file://docs/spec.txt', async () => 'tok', transfer, [], undefined, undefined, 'st-42');
    const avatarUrl = await uploadPublicAvatarFile(ctx, 'file://media/avatar.png', async () => 'tok', () => true);
    assert.equal(presignBodies.length, 3);
    assert.equal(presignBodies[0].sharedTaskId, undefined);
    assert.equal(presignBodies[1].sharedTaskId, 'st-42');
    assert.equal(presignBodies[2].scene, 'avatar');
    assert.equal(presignBodies[2].contentType, 'image/png');
    assert.equal(normal.path, 'accounts/me/file.txt');
    assert.equal(shared.path, 'shared-tasks/st-42/file.txt');
    assert.equal(avatarUrl, 'https://cdn.test.invalid/avatars/avatar.png');
    assert.equal(putCount, 3);
  } finally {
    delete globalThis.uploadTest;
  }
});

test('settings cache cleanup preserves unsent work, preferences, offline directory and unrelated accounts', async t => {
  const { DatabaseSync } = await import('node:sqlite');
  const sqlite = new DatabaseSync(':memory:');
  t.after(() => { sqlite.close(); delete globalThis.harmonyCacheStore; });
  globalThis.harmonyCacheStore = {
    executeSql: (sql, args = []) => sqlite.prepare(sql).run(...args),
    beginTransaction: () => sqlite.exec('BEGIN'),
    commit: () => sqlite.exec('COMMIT'),
    rollBack: () => sqlite.exec('ROLLBACK'),
    querySql(sql, args) {
      const rows = sqlite.prepare(sql).all(...args);
      let index = -1;
      return { goToNextRow: () => ++index < rows.length, getString: () => rows[index].body, close() {} };
    },
  };
  const bundle = await build({
    entryPoints: [fileURLToPath(new URL('../entry/src/main/ets/services/cache.js', import.meta.url))],
    bundle: true, write: false, format: 'esm',
    plugins: [{ name: 'local-cache', setup(builder) {
      builder.onResolve({ filter: /^@ohos\.data\.relationalStore$/ }, args => ({ path: args.path, namespace: 'port' }));
      builder.onLoad({ filter: /.*/, namespace: 'port' }, () => ({
        contents: 'export default {SecurityLevel:{S3:3},getRdbStore:async()=>globalThis.harmonyCacheStore}',
      }));
    } }],
  });
  const { openCache } = await import('data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].text).toString('base64'));
  const cache = await openCache({});
  const rows = ['history', 'companion-avatar', 'draft', 'attachments', 'outbox', 'creation', 'devices', 'tasks-v2',
    'model-favorites', 'voice-dictionary', 'future-setting'];
  const data = 'draft'.repeat(4000);
  for (const owner of ['one', 'two']) for (const host of ['mac', 'pc']) {
    for (const name of rows) await cache.write([owner, host, 'task', name], data);
  }
  await cache.clearRebuildable('one');
  const reopened = await openCache({});
  for (const owner of ['one', 'two']) for (const host of ['mac', 'pc']) {
    for (const name of rows) {
      const cleared = owner === 'one' && ['history', 'companion-avatar'].includes(name);
      assert.equal(await reopened.read([owner, host, 'task', name]), cleared ? null : data);
    }
  }
  await reopened.forget('one', 'pc');
  assert.equal(await reopened.read(['one', 'pc', 'task', 'draft']), null);
  assert.equal(await reopened.read(['one', 'mac', 'task', 'draft']), data);
  await reopened.forget('one');
  assert.equal(await reopened.read(['one', 'mac', 'task', 'draft']), null);
});

test('settings appearance, classical script, voice and diagnostics restore saved values and roll back failed writes', async t => {
  const source = new URL('../entry/src/main/ets/services/interfacePreferences.ets', import.meta.url);
  const values = new Map(), storage = new Map(), applied = [];
  let fail = false;
  const ctx = { config: {}, getApplicationContext: () => ({ setColorMode() {}, setLanguage: lang => applied.push(lang) }) };
  globalThis.AppStorage = { get: key => storage.get(key), setOrCreate: (key, value) => storage.set(key, value) };
  globalThis.settingsTestStore = {
    getSync: (key, fallback) => values.get(key) ?? fallback,
    putSync: (key, value) => values.set(key, value),
    flush: async () => { if (fail) { fail = false; throw new Error('flush failed'); } },
  };
  t.after(() => { delete globalThis.AppStorage; delete globalThis.settingsTestStore; });
  const modules = {
    '@kit.AbilityKit': 'export const ConfigurationConstant = {ColorMode:{COLOR_MODE_DARK:0,COLOR_MODE_LIGHT:1,COLOR_MODE_NOT_SET:-1}};',
    '@kit.ArkData': 'export const preferences = { getPreferencesSync: () => globalThis.settingsTestStore };',
    '@kit.LocalizationKit': 'export const i18n = {System:{getSystemLanguage:()=>"en-US"}};',
    './userBubble': 'export const parseUserBubblePreference=()=>"default", bubblePalette=()=>null;',
  };
  const bundle = await build({
    entryPoints: [fileURLToPath(source)], loader: { '.ets': 'ts' },
    bundle: true, write: false, format: 'esm',
    plugins: [{ name: 'settings-test', setup(builder) {
      builder.onResolve({ filter: /.*/ }, arg => modules[arg.path] ? { path: arg.path, namespace: 'settings' } : undefined);
      builder.onLoad({ filter: /.*/, namespace: 'settings' }, arg => ({ contents: modules[arg.path] }));
    } }],
  });
  const prefs = await import('data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].text).toString('base64'));
  prefs.restoreInterface(ctx);
  assert.equal(storage.get('voiceAutoSend'), false);
  assert.equal(storage.get('diagnosticsEnabled'), false);
  await prefs.changeInterfaceLanguage(ctx, 'lzh');
  assert.equal(applied.at(-1), 'lzh');
  await prefs.changeClassicalScript(ctx, 'simplified');
  assert.equal(applied.at(-1), 'lzh-CN');
  const original = new Map(traditionalStrings.string.map(row => [row.name, row.value]));
  const simplified = simplifiedStrings.string;
  const overrides = new Map(simplified.map(row => [row.name, row.value]));
  assert.equal(overrides.get('settings'), '规制');
  assert.equal(overrides.get('feedback_resume_neutral'), '复连');
  assert.equal(overrides.get('feedback_resume_succeeded'), '已复连');
  assert.equal(overrides.get('feedback_resume_failed'), '复连未成');
  for (const row of simplified) {
    assert.ok(original.has(row.name), row.name);
    assert.deepEqual(row.value.match(/%[0-9$]*[dsf]/g), original.get(row.name).match(/%[0-9$]*[dsf]/g), row.name);
  }
  await prefs.changeStringPreference(ctx, 'appWallpaper', 'none', 'aurora');
  await prefs.changeStringPreference(ctx, 'wallpaperMotion', 'subtle', 'still');
  const toggles = ['colorBlindFriendly', 'voiceAutoSend', 'diagnosticsEnabled'];
  for (const key of toggles) await prefs.changeBooleanPreference(ctx, key, true);
  storage.clear();
  prefs.restoreInterface(ctx);
  assert.equal(storage.get('interfaceLocale'), 'zh-Hans-x-lzh');
  assert.equal(storage.get('wallpaperMotion'), 'still');
  assert.equal(storage.get('appWallpaper'), 'aurora');
  for (const key of toggles) {
    assert.equal(storage.get(key), true);
    fail = true;
    await assert.rejects(prefs.changeBooleanPreference(ctx, key, false), /flush failed/);
    assert.equal(storage.get(key), true);
    assert.equal(values.get(key), 'true');
  }
  await prefs.changeClassicalScript(ctx, 'traditional');
  assert.equal(storage.get('interfaceLocale'), 'zh-Hant-x-lzh');
  assert.equal(applied.at(-1), 'lzh');
});
