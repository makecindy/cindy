import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';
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

async function nativeInputs(name) {
  const modules = {
    '@ohos.bundle.bundleManager': 'export default globalThis.nativeInputTest.bundleManager;',
    '@hms.core.push.pushService': 'export default globalThis.nativeInputTest.push;',
    '@ohos.notificationManager': 'export default globalThis.nativeInputTest.notification;',
    '@hms.collaboration.systemShare': 'export default {getSharedData:async want=>({getRecords:()=>want.records})};',
    './platform': 'export const { request, readSession, saveSession, notificationPreferences }=globalThis.nativeInputTest;',
    './nativeMedia': 'export let cleanStaging,cleanExpiredShares,pickFile,uploadFile,uploadPublicAvatarFile,stageFilePreview,readPreviewBytes,downloadFilePreview;',
    './dictation': 'export let dictation;',
    './callAudio': 'export let callAudio, callPermission;',
    './sso': 'export function receiveWant(){}',
    './protocol.generated': "export const deviceLinkApiBaseUrl='https://test.invalid', chatApiBaseUrl='https://chat.test.invalid';export let buildLegacyAttachmentOssRef; export const parseSharedTaskPeer=()=>null; export const parseSharedTaskInvitationIntent=value=>null;export const parseAgentNetSharingInvitation=value=>null;"
  };
  const files = await build({entryPoints:[fileURLToPath(new URL('../entry/src/main/ets/services/nativeEntry.js',import.meta.url))],
    bundle:true, write:false, format:'esm', plugins:[{name:'native-input-test',setup(b) {
      b.onResolve({filter:/.*/},a=>a.path in modules?{namespace:'port',path:a.path}:null);
      b.onLoad({filter:/.*/,namespace:'port'},a=>({contents:modules[a.path]}));
    }}]});
  return import('data:text/javascript;base64,' + Buffer.from(files.outputFiles[0].text).toString('base64') + '#' + name);
}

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

test('dictation retries denied microphone through settings only after prior denial and aborts if cancelled', async t => {
  let permissionResponse = { authResults: [-1], dialogShownResults: [true] };
  let settingsHandler = async () => [0];
  let pendingPermission = null;
  const settingsCalls = [];
  let engineCreated = 0;
  globalThis.harmonyDictationPermAccess = {
    createAtManager: () => ({
      requestPermissionsFromUser: async (_ctx, perms) => {
        if (pendingPermission) return pendingPermission(perms);
        return permissionResponse;
      },
      requestPermissionOnSetting: async (_ctx, perms) => {
        settingsCalls.push(perms);
        return settingsHandler(perms);
      },
    }),
  };
  globalThis.harmonyDictationPermAudio = {
    createAudioCapturer: async () => ({
      on() {}, off() {}, start: async () => {}, stop: async () => {}, release: async () => {},
    }),
    AudioSampleFormat: { SAMPLE_FORMAT_S16LE: 1 },
    AudioEncodingType: { ENCODING_TYPE_RAW: 0 },
    SourceType: { SOURCE_TYPE_VOICE_RECOGNITION: 1 },
    InterruptType: { INTERRUPT_TYPE_BEGIN: 1, INTERRUPT_TYPE_END: 2 },
    InterruptHint: { INTERRUPT_HINT_NONE: 0, INTERRUPT_HINT_RESUME: 1, INTERRUPT_HINT_PAUSE: 2, INTERRUPT_HINT_STOP: 3, INTERRUPT_HINT_DUCK: 4 },
  };
  globalThis.harmonyDictationPermSpeech = {
    createEngine: async () => {
      engineCreated++;
      let listener;
      return {
        setListener: next => { listener = next; },
        startListening: () => { listener?.onStart?.(); },
        writeAudio() {},
        finish() {},
        cancel() {},
        shutdown() {},
      };
    },
  };
  t.after(() => {
    delete globalThis.harmonyDictationPermAccess;
    delete globalThis.harmonyDictationPermAudio;
    delete globalThis.harmonyDictationPermSpeech;
  });
  const ports = {
    '@ohos.abilityAccessCtrl': 'export default globalThis.harmonyDictationPermAccess',
    '@ohos.multimedia.audio': 'export default globalThis.harmonyDictationPermAudio',
    '@ohos.util': 'export default { generateRandomUUID: () => "dictation-perm-id" }',
    '@hms.ai.speechRecognizer': 'export default globalThis.harmonyDictationPermSpeech',
  };
  const bundle = await build({
    entryPoints: [fileURLToPath(new URL('../entry/src/main/ets/services/dictation.js', import.meta.url))],
    bundle: true, write: false, format: 'esm',
    plugins: [{ name: 'dictation-perm-ports', setup(builder) {
      builder.onResolve({ filter: /^@(?:ohos|hms)\./ }, args => ({ path: args.path, namespace: 'port' }));
      builder.onLoad({ filter: /.*/, namespace: 'port' }, args => ({ contents: ports[args.path] }));
    } }],
  });
  const { dictation } = await import('data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].text).toString('base64'));
  const runToCompletion = () => new Promise(resolve => {
    dictation({}, () => {}, (text, error) => resolve({ text, error }));
  });

  const firstDenied = await runToCompletion();
  assert.deepEqual(firstDenied, { text: '', error: '请在系统设置中允许 Cindy 使用麦克风' });
  assert.equal(settingsCalls.length, 0);
  assert.equal(engineCreated, 0);

  permissionResponse = { authResults: [2], dialogShownResults: [false] };
  assert.deepEqual(await runToCompletion(), { text: '', error: '请在系统设置中允许 Cindy 使用麦克风' });
  assert.equal(settingsCalls.length, 0);

  permissionResponse = { authResults: [], dialogShownResults: [false] };
  assert.deepEqual(await runToCompletion(), { text: '', error: '请在系统设置中允许 Cindy 使用麦克风' });
  assert.equal(settingsCalls.length, 0);

  permissionResponse = { authResults: [-1], dialogShownResults: [false] };
  settingsHandler = async () => [-1];
  const stillDenied = await runToCompletion();
  assert.deepEqual(stillDenied, { text: '', error: '请在系统设置中允许 Cindy 使用麦克风' });
  assert.deepEqual(settingsCalls, [['ohos.permission.MICROPHONE']]);

  let clock = 1000000;
  const warnings = [];
  const originalWarn = console.warn;
  const originalNow = Date.now;
  console.warn = (...args) => warnings.push(args.join(' '));
  Date.now = () => clock;
  t.after(() => {
    console.warn = originalWarn;
    Date.now = originalNow;
  });

  pendingPermission = async () => {
    const err = new Error('request permission secret token');
    err.code = '12100001';
    throw err;
  };
  assert.deepEqual(await runToCompletion(), { text: '', error: '请在系统设置中允许 Cindy 使用麦克风' });
  assert.equal(settingsCalls.length, 1);
  assert.deepEqual(warnings, ['[audioAccess.requestPermissionsFromUser] code=12100001']);
  assert.ok(!warnings[0].includes('secret token'));

  pendingPermission = async () => {
    const err = new Error('non numeric secret');
    err.code = 'E_PERMISSION_DENIED';
    throw err;
  };
  assert.deepEqual(await runToCompletion(), { text: '', error: '请在系统设置中允许 Cindy 使用麦克风' });
  assert.equal(warnings.at(-1), '[audioAccess.requestPermissionsFromUser] code=UNKNOWN');
  assert.ok(!warnings.at(-1).includes('non numeric secret'));
  pendingPermission = null;
  warnings.length = 0;

  settingsHandler = async () => {
    const err = new Error('dialog unavailable secret detail');
    err.code = 12100012;
    throw err;
  };
  const settingsFailed = await runToCompletion();
  assert.deepEqual(settingsFailed, { text: '', error: '请在系统设置中允许 Cindy 使用麦克风' });
  assert.equal(settingsCalls.length, 2);
  assert.deepEqual(warnings, ['[audioAccess.requestPermissionOnSetting] code=12100012']);
  assert.ok(!warnings[0].includes('secret detail'));

  clock += 30000;
  assert.deepEqual(await runToCompletion(), { text: '', error: '请在系统设置中允许 Cindy 使用麦克风' });
  assert.equal(warnings.length, 1);

  clock += 30000;
  assert.deepEqual(await runToCompletion(), { text: '', error: '请在系统设置中允许 Cindy 使用麦克风' });
  assert.deepEqual(warnings, [
    '[audioAccess.requestPermissionOnSetting] code=12100012',
    '[audioAccess.requestPermissionOnSetting] code=12100012',
  ]);

  settingsHandler = async () => {
    const err = new Error('untrusted raw error');
    err.code = 'bad code\nwith newline';
    throw err;
  };
  assert.deepEqual(await runToCompletion(), { text: '', error: '请在系统设置中允许 Cindy 使用麦克风' });
  assert.equal(warnings.at(-1), '[audioAccess.requestPermissionOnSetting] code=UNKNOWN');
  assert.ok(!warnings.at(-1).includes('untrusted raw error'));

  settingsHandler = async () => {
    const err = new Error('float code error');
    err.code = 12.5;
    throw err;
  };
  const beforeFloatWarnings = warnings.length;
  assert.deepEqual(await runToCompletion(), { text: '', error: '请在系统设置中允许 Cindy 使用麦克风' });
  assert.equal(warnings.length, beforeFloatWarnings);

  clock += 100000;
  warnings.length = 0;
  for (let i = 1; i <= 17; i++) {
    clock += 10;
    settingsHandler = async () => {
      const err = new Error(`burst-${i}`);
      err.code = 30000 + i;
      throw err;
    };
    assert.deepEqual(await runToCompletion(), { text: '', error: '请在系统设置中允许 Cindy 使用麦克风' });
  }
  assert.equal(warnings.length, 17);
  for (const activeCode of [30002, 30010, 30017]) {
    settingsHandler = async () => {
      const err = new Error(`repeat-${activeCode}`);
      err.code = activeCode;
      throw err;
    };
    assert.deepEqual(await runToCompletion(), { text: '', error: '请在系统设置中允许 Cindy 使用麦克风' });
  }
  assert.equal(warnings.length, 17);

  settingsHandler = async () => [0];
  let recordingHandle;
  const started = await new Promise(resolve => {
    recordingHandle = dictation({}, status => { if (status === '录音中') resolve(status); }, () => {});
  });
  assert.equal(started, '录音中');
  assert.equal(engineCreated, 1);
  recordingHandle.cancel();

  let releasePending;
  pendingPermission = () => new Promise(resolve => { releasePending = resolve; });
  const beforeCancelCalls = settingsCalls.length;
  const cancelledResult = new Promise(resolve => {
    const handle = dictation({}, () => {}, (text, error) => resolve({ text, error }));
    handle.cancel();
  });
  releasePending({ authResults: [-1], dialogShownResults: [false] });
  assert.deepEqual(await cancelledResult, { text: '', error: '' });
  await new Promise(setImmediate);
  assert.equal(settingsCalls.length, beforeCancelCalls);
});

test('dictation ignores audio ducking, preserves recognized text on interruption, and detaches listeners', async t => {
  let capturerEvents = new Map();
  let offCalls = [];
  let listener;
  let throwWriteAudio = false;
  let engineFinished = 0;
  let stopped = 0;
  let released = 0;
  let startCapturer = async () => {};
  globalThis.harmonyDictationIntAccess = {
    createAtManager: () => ({
      requestPermissionsFromUser: async () => ({ authResults: [0], dialogShownResults: [true] }),
    }),
  };
  globalThis.harmonyDictationIntAudio = {
    createAudioCapturer: async () => {
      capturerEvents = new Map();
      offCalls = [];
      return {
        on: (event, fn) => capturerEvents.set(event, fn),
        off: event => offCalls.push(event),
        start: () => startCapturer(),
        stop: async () => { stopped++; },
        release: async () => { released++; },
      };
    },
    AudioSampleFormat: { SAMPLE_FORMAT_S16LE: 1 },
    AudioEncodingType: { ENCODING_TYPE_RAW: 0 },
    SourceType: { SOURCE_TYPE_VOICE_RECOGNITION: 1 },
    InterruptType: { INTERRUPT_TYPE_BEGIN: 1, INTERRUPT_TYPE_END: 2 },
    InterruptHint: { INTERRUPT_HINT_NONE: 0, INTERRUPT_HINT_RESUME: 1, INTERRUPT_HINT_PAUSE: 2, INTERRUPT_HINT_STOP: 3, INTERRUPT_HINT_DUCK: 4, INTERRUPT_HINT_UNDUCK: 5 },
  };
  globalThis.harmonyDictationIntSpeech = {
    createEngine: async () => ({
      setListener: next => { listener = next; },
      startListening: () => { listener?.onStart?.(); },
      writeAudio: () => { if (throwWriteAudio) throw new Error('write failed'); },
      finish: () => { engineFinished++; },
      cancel: () => {},
      shutdown: () => {},
    }),
  };
  t.after(() => {
    delete globalThis.harmonyDictationIntAccess;
    delete globalThis.harmonyDictationIntAudio;
    delete globalThis.harmonyDictationIntSpeech;
  });
  const ports = {
    '@ohos.abilityAccessCtrl': 'export default globalThis.harmonyDictationIntAccess',
    '@ohos.multimedia.audio': 'export default globalThis.harmonyDictationIntAudio',
    '@ohos.util': 'export default { generateRandomUUID: () => "dictation-int-id" }',
    '@hms.ai.speechRecognizer': 'export default globalThis.harmonyDictationIntSpeech',
  };
  const bundle = await build({
    entryPoints: [fileURLToPath(new URL('../entry/src/main/ets/services/dictation.js', import.meta.url))],
    bundle: true, write: false, format: 'esm',
    plugins: [{ name: 'dictation-int-ports', setup(builder) {
      builder.onResolve({ filter: /^@(?:ohos|hms)\./ }, args => ({ path: args.path, namespace: 'port' }));
      builder.onLoad({ filter: /.*/, namespace: 'port' }, args => ({ contents: ports[args.path] }));
    } }],
  });
  const { dictation } = await import('data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].text).toString('base64'));

  const startSession = () => {
    let completed = null;
    let resolveStarted;
    const ready = new Promise(resolve => { resolveStarted = resolve; });
    const handle = dictation({}, status => { if (status === '录音中') resolveStarted(); }, (text, error) => {
      completed = { text, error };
    });
    return { ready, handle, getCompleted: () => completed };
  };

  const s1 = startSession();
  await s1.ready;
  listener.onResult('dictation-int-id', { result: '明天下午三点', isFinal: true });
  listener.onResult('dictation-int-id', { result: '开会', isFinal: false });
  capturerEvents.get('audioInterrupt')({ eventType: 1, hintType: 4 });
  capturerEvents.get('audioInterrupt')({ eventType: 1, hintType: 0 });
  capturerEvents.get('audioInterrupt')({ eventType: 2, hintType: 3 });
  assert.equal(s1.getCompleted(), null);
  capturerEvents.get('audioInterrupt')({ eventType: 1, hintType: 2 });
  assert.deepEqual(s1.getCompleted(), { text: '明天下午三点开会', error: '录音已中断' });
  await Promise.resolve();
  await Promise.resolve();
  assert.ok(offCalls.includes('audioInterrupt'));
  assert.ok(offCalls.includes('readData'));
  assert.equal(stopped, 1);
  assert.equal(released, 1);

  throwWriteAudio = true;
  const s2 = startSession();
  await s2.ready;
  listener.onResult('dictation-int-id', { result: '已识别前段', isFinal: true });
  capturerEvents.get('readData')(new ArrayBuffer(640));
  assert.deepEqual(s2.getCompleted(), { text: '已识别前段', error: '录音已中断' });
  throwWriteAudio = false;

  const s3 = startSession();
  await s3.ready;
  listener.onResult('dictation-int-id', { result: '即将完成', isFinal: false });
  s3.handle.finish();
  capturerEvents.get('audioInterrupt')({ eventType: 1, hintType: 3 });
  assert.equal(s3.getCompleted(), null);
  listener.onComplete('dictation-int-id');
  assert.deepEqual(s3.getCompleted(), { text: '即将完成', error: '' });

  const s4 = startSession();
  await s4.ready;
  listener.onResult('dictation-int-id', { result: '主动取消丢弃', isFinal: false });
  s4.handle.cancel();
  assert.deepEqual(s4.getCompleted(), { text: '', error: '' });
  await new Promise(setImmediate);

  for (const action of ['cancel', 'finish']) {
    const startEntered = Promise.withResolvers();
    const startGate = Promise.withResolvers();
    startCapturer = () => {
      startEntered.resolve();
      return startGate.promise;
    };
    const beforeStopped = stopped;
    const beforeReleased = released;
    const statuses = [];
    let completed = null;
    const handle = dictation({}, status => statuses.push(status), (text, error) => {
      completed = { text, error };
    });
    await startEntered.promise;
    handle[action]();
    assert.deepEqual(completed, { text: '', error: '' });
    assert.equal(stopped, beforeStopped);
    assert.equal(released, beforeReleased);
    startGate.resolve();
    await new Promise(setImmediate);
    assert.equal(stopped, beforeStopped + 1);
    assert.equal(released, beforeReleased + 1);
    assert.ok(offCalls.includes('audioInterrupt'));
    assert.ok(offCalls.includes('readData'));
    assert.ok(!statuses.includes('录音中'));
  }

  const recognizedEntered = Promise.withResolvers();
  const recognizedGate = Promise.withResolvers();
  startCapturer = () => {
    recognizedEntered.resolve();
    return recognizedGate.promise;
  };
  const beforeRecStopped = stopped;
  const beforeRecReleased = released;
  const beforeEngineFinished = engineFinished;
  const recStatuses = [];
  let recCompleted = null;
  const recHandle = dictation({}, status => recStatuses.push(status), (text, error) => {
    recCompleted = { text, error };
  });
  await recognizedEntered.promise;
  listener.onResult('dictation-int-id', { result: '挂起期间已识别', isFinal: false });
  recHandle.finish();
  assert.equal(engineFinished, beforeEngineFinished + 1);
  assert.equal(recCompleted, null);
  assert.ok(recStatuses.includes('正在转写'));
  assert.equal(stopped, beforeRecStopped);
  assert.equal(released, beforeRecReleased);
  recognizedGate.resolve();
  await new Promise(setImmediate);
  assert.equal(stopped, beforeRecStopped + 1);
  assert.equal(released, beforeRecReleased + 1);
  assert.deepEqual(recStatuses, ['录音中', '正在转写']);
  listener.onComplete('dictation-int-id');
  assert.deepEqual(recCompleted, { text: '挂起期间已识别', error: '' });
  startCapturer = async () => {};
});

test('call permission guides prior denial through settings and call audio reports device-specific interruptions', async t => {
  let permResult = { authResults: [-1], dialogShownResults: [true] };
  let settingsResult = async () => [0];
  const settingsCalls = [];
  const micEvents = new Map();
  const speakerEvents = new Map();
  const micOff = [];
  const speakerOff = [];
  let micStarts = 0;
  let micReleases = 0;
  let speakerReleases = 0;
  let speakerStartHook = async () => {};
  let micReleaseHook = async () => {};
  let speakerReleaseHook = async () => {};
  globalThis.harmonyCallIntAccess = {
    createAtManager: () => ({
      requestPermissionsFromUser: async () => permResult,
      requestPermissionOnSetting: async (_ctx, perms) => {
        settingsCalls.push(perms);
        return settingsResult(perms);
      },
    }),
  };
  globalThis.harmonyCallIntAudio = {
    createAudioCapturer: async () => ({
      on: (event, fn) => micEvents.set(event, fn),
      off: event => micOff.push(event),
      start: async () => { micStarts++; },
      stop: async () => {},
      release: () => { micReleases++; return micReleaseHook(); },
    }),
    createAudioRenderer: async () => ({
      on: (event, fn) => speakerEvents.set(event, fn),
      off: event => speakerOff.push(event),
      start: () => speakerStartHook(),
      stop: async () => {},
      release: () => { speakerReleases++; return speakerReleaseHook(); },
      flush: async () => {},
    }),
    AudioSampleFormat: {}, AudioEncodingType: {}, SourceType: {}, StreamUsage: {}, AudioDataCallbackResult: { VALID: 0 },
    InterruptType: { INTERRUPT_TYPE_BEGIN: 1, INTERRUPT_TYPE_END: 2 },
    InterruptHint: { INTERRUPT_HINT_NONE: 0, INTERRUPT_HINT_RESUME: 1, INTERRUPT_HINT_PAUSE: 2, INTERRUPT_HINT_STOP: 3, INTERRUPT_HINT_DUCK: 4 },
  };
  t.after(() => {
    delete globalThis.harmonyCallIntAccess;
    delete globalThis.harmonyCallIntAudio;
  });
  const ports = {
    '@ohos.abilityAccessCtrl': 'export default globalThis.harmonyCallIntAccess',
    '@ohos.multimedia.audio': 'export default globalThis.harmonyCallIntAudio',
    '@ohos.util': 'export default { Base64Helper: class { decodeSync() { return new Uint8Array(0); } } }',
  };
  const bundle = await build({
    entryPoints: [fileURLToPath(new URL('../entry/src/main/ets/services/callAudio.js', import.meta.url))],
    bundle: true, write: false, format: 'esm',
    plugins: [{ name: 'call-int-ports', setup(builder) {
      builder.onResolve({ filter: /^@ohos\./ }, args => ({ path: args.path, namespace: 'port' }));
      builder.onLoad({ filter: /.*/, namespace: 'port' }, args => ({ contents: ports[args.path] }));
    } }],
  });
  const { callAudio, callPermission } = await import('data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].text).toString('base64'));

  assert.equal(await callPermission({}), 'denied');
  assert.equal(settingsCalls.length, 0);

  permResult = { authResults: [-1], dialogShownResults: [false] };
  assert.equal(await callPermission({}), 'granted');
  assert.deepEqual(settingsCalls, [['ohos.permission.MICROPHONE']]);

  const callWarnings = [];
  const originalCallWarn = console.warn;
  console.warn = (...args) => callWarnings.push(args.join(' '));
  t.after(() => { console.warn = originalCallWarn; });

  settingsResult = async () => { throw new Error('settings closed private detail'); };
  assert.equal(await callPermission({}), 'denied');
  assert.deepEqual(callWarnings, ['[audioAccess.requestPermissionOnSetting] code=UNKNOWN']);
  assert.ok(!callWarnings[0].includes('private detail'));
  assert.equal(await callPermission({}, () => false), 'denied');
  assert.equal(settingsCalls.length, 2);

  const errors = [];
  const openCall = () => callAudio({
    sampleRate: 16000, playbackSampleRate: 24000,
    canStart: () => true,
    onChunk() {}, onPlaybackLevel() {}, onPlaybackFinished() {},
    onError: (error, recovery) => errors.push({ message: error.message, recovery }),
  });
  const micFailure = { message: 'AUDIO_INTERRUPTED', recovery: { canRetry: true, playbackFailed: false } };
  const speakerFailure = { message: 'AUDIO_INTERRUPTED', recovery: { canRetry: true, playbackFailed: true } };
  const pause = { eventType: 1, hintType: 2 };
  const stop = { eventType: 1, hintType: 3 };

  const micFirst = await openCall();
  micEvents.get('audioInterrupt')({ eventType: 1, hintType: 4 });
  speakerEvents.get('audioInterrupt')({ eventType: 1, hintType: 0 });
  assert.deepEqual(errors, []);
  micEvents.get('audioInterrupt')(stop);
  micEvents.get('audioInterrupt')(pause);
  assert.deepEqual(errors, [micFailure]);
  speakerEvents.get('audioInterrupt')(pause);
  speakerEvents.get('audioInterrupt')(stop);
  assert.deepEqual(errors, [micFailure, speakerFailure]);
  await micFirst.stop();
  assert.deepEqual(micOff.splice(0).sort(), ['audioInterrupt', 'readData']);
  assert.deepEqual(speakerOff.splice(0).sort(), ['audioInterrupt', 'writeData']);

  errors.length = 0;
  const speakerFirst = await openCall();
  speakerEvents.get('audioInterrupt')(stop);
  micEvents.get('audioInterrupt')(stop);
  speakerEvents.get('audioInterrupt')(pause);
  assert.deepEqual(errors, [speakerFailure]);
  await speakerFirst.stop();
  assert.deepEqual(micOff.splice(0).sort(), ['audioInterrupt', 'readData']);
  assert.deepEqual(speakerOff.splice(0).sort(), ['audioInterrupt', 'writeData']);

  const chunks = [];
  const mutedCall = await callAudio({
    sampleRate: 16000, playbackSampleRate: 24000,
    canStart: () => true,
    captureState: () => ({ muted: true }),
    onChunk: chunk => chunks.push(chunk),
    onPlaybackLevel() {}, onPlaybackFinished() {},
    onError() {},
  });
  micEvents.get('readData')(new ArrayBuffer(320));
  assert.equal(chunks.length, 0);
  await mutedCall.setCaptureMuted(false);
  micEvents.get('readData')(new ArrayBuffer(320));
  assert.equal(chunks.length, 1);
  micReleaseHook = () => { throw new Error('sync mic release failure'); };
  speakerReleaseHook = () => { throw new Error('sync speaker release failure'); };
  await mutedCall.stop();
  micReleaseHook = async () => {};
  speakerReleaseHook = async () => {};

  for (const mode of ['abort', 'canStart']) {
    const speakerEntered = Promise.withResolvers();
    const speakerGate = Promise.withResolvers();
    speakerStartHook = () => {
      speakerEntered.resolve();
      return speakerGate.promise;
    };
    const abortController = new AbortController();
    let allowStart = true;
    const beforeMicStarts = micStarts;
    const beforeMicReleases = micReleases;
    const beforeSpeakerReleases = speakerReleases;
    const opening = callAudio({
      sampleRate: 16000, playbackSampleRate: 24000,
      signal: mode === 'abort' ? abortController.signal : undefined,
      canStart: () => allowStart,
      onChunk() {}, onPlaybackLevel() {}, onPlaybackFinished() {},
      onError() {},
    });
    await speakerEntered.promise;
    if (mode === 'abort') {
      abortController.abort();
      await new Promise(setImmediate);
      assert.equal(micReleases, beforeMicReleases + 1);
      assert.equal(speakerReleases, beforeSpeakerReleases + 1);
    } else {
      allowStart = false;
    }
    speakerGate.resolve();
    await assert.rejects(opening, /CALL_CANCELLED/);
    assert.equal(micStarts, beforeMicStarts);
    assert.equal(micReleases, beforeMicReleases + 1);
    assert.equal(speakerReleases, beforeSpeakerReleases + 1);
  }
  speakerStartHook = async () => {};
});
