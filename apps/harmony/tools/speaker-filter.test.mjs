import assert from 'node:assert/strict';
import test from 'node:test';
import {build} from 'esbuild';
import {fileURLToPath} from 'node:url';

const code=await build({
  entryPoints:[fileURLToPath(new URL('../entry/src/main/ets/services/speakerFilter.js',import.meta.url))],
  write:false, bundle:true, format:'esm', platform:'node',
  plugins:[{name:'shared-speaker-contract',setup(b) {
    b.onResolve({filter:/^\.\/protocol\.generated$/},()=>({path:'shared',namespace:'speech'}));
    b.onLoad({filter:/.*/,namespace:'speech'},()=>({
      resolveDir:fileURLToPath(new URL('../../../packages/voice-input-core/src/',import.meta.url)),
      contents:"export * from './SpeakerGate'; export * from './speakerEnrollment'; export * from './speaker-onnx/onnxSpeakerEngine';"
    }));
  }}]
});
const {SpeakerFilter}=await import('data:text/javascript;base64,'+Buffer.from(code.outputFiles[0].text).toString('base64'));

function fixture() {
  const saved=new Map(), log=[];
  const port={
    abiList:'arm64-v8a',
    async read(owner){return saved.get(owner);},
    async write(owner,value){log.push(owner); if(value) saved.set(owner,value); else saved.delete(owner);},
    async ensureModels(){return [{}];},
    async record(){return new Int16Array(4*16000).fill(1234).buffer;},
    async open(){return {
      async run(model) {
        return model==='vad'
          ? {prob:{data:[0.98]},new_h:{data:new Float32Array(128)},new_c:{data:new Float32Array(128)}}
          : {embedding:{data:new Float32Array(192).fill(.25)}};
      },
      close(){log.push('closed');}
    };}
  };
  const app={session:{id:'one'},authEpoch:1,native:{speaker:port}};
  return {filter:new SpeakerFilter(app),app,port,saved,log};
}

test('speaker enrollment and audio filtering require an ARM64 runtime while profile cleanup remains available',async()=>{
  const {filter,port,saved}=fixture();
  const profile={enabled:true,level:'standard',embedding:new Float32Array(192).fill(.2)};
  saved.set('one',profile);
  let reads=0, modelRequests=0, recordings=0;
  port.read=async()=>{reads++;return profile;};
  port.ensureModels=async()=>{modelRequests++;return [{}];};
  port.record=async()=>{recordings++;return new ArrayBuffer(64000);};
  for (const abi of ['armeabi-v7a','x86_64','arm64-v8a-extra','',undefined]) {
    port.abiList=abi;
    assert.equal(filter.supported(),false);
    assert.equal(await filter.gate(),undefined);
    const page=filter.begin();
    for (const action of ['load','download','record']) await assert.rejects(page.run(action),/unavailable/);
    page.close();
  }
  assert.deepEqual([reads,modelRequests,recordings],[0,0,0]);
  await filter.cleanup('one');
  assert.equal(saved.size,0);
  for (const abi of ['arm64-v8a','arm64-v8a,armeabi-v7a','armeabi-v7a, arm64-v8a']) {
    port.abiList=abi;
    assert.equal(filter.supported(),true);
  }
});

test('three clips use the shared enrollment and gate, retain only the vector, allow disabling and deletion', async()=>{
  const {filter,saved,log}=fixture();
  assert.equal(await filter.gate(),undefined);
  const page=filter.begin();
  assert.equal((await page.run('load')).enrolled,false);
  await assert.rejects(page.run('enroll'));
  for(let i=1;i<=3;i++) assert.equal((await page.run('record')).clips,i);
  assert.equal((await page.run('enroll')).enabled,true);
  assert.deepEqual(Object.keys(saved.get('one')).sort(),['embedding','enabled','level']);
  assert.equal(saved.get('one').embedding.length,192);
  assert.equal((await page.run('level','strict')).level,'strict');
  await assert.rejects(page.run('level','other'));
  const gate=await filter.gate();
  let bytes=0;
  gate.begin(pcm=>{bytes+=pcm.byteLength;});
  gate.push(new ArrayBuffer(32000));
  await gate.finish();
  gate.abort();
  assert.equal(bytes,32000);
  assert.deepEqual(log,['one','closed','one','closed']);
  assert.equal((await page.run('toggle','off')).enabled,false);
  assert.equal(await filter.gate(),undefined);
  await page.run('delete');
  assert.equal(saved.size,0);
});

test('a missing model still allows opting out without losing the profile or reactivating on download',async()=>{
  const {filter,saved,port}=fixture();
  let models;
  port.ensureModels=async(_ctx,operation)=>{
    if (operation) models=[{}];
    return models;
  };
  const embedding=new Float32Array(192).fill(.25);
  saved.set('one',{enabled:true,level:'strict',embedding});
  const page=filter.begin();
  const missing=await page.run('load');
  assert.equal(missing.ready,false);
  assert.equal(missing.enrolled,true);
  assert.equal(missing.enabled,true);
  assert.equal(missing.canToggle,true);
  assert.equal(await filter.gate(),undefined);
  const off=await page.run('toggle','off');
  assert.equal(off.enabled,false);
  assert.equal(off.canToggle,false);
  await assert.rejects(page.run('toggle','on'),/unavailable/);
  assert.deepEqual(saved.get('one'),{enabled:false,level:'strict',embedding});
  const reopened=filter.begin();
  assert.equal((await reopened.run('load')).enabled,false);
  const downloaded=await reopened.run('download');
  assert.equal(downloaded.ready,true);
  assert.equal(downloaded.canToggle,true);
  assert.equal(downloaded.enabled,false);
  assert.equal(await filter.gate(),undefined);
  assert.equal((await reopened.run('toggle','on')).enabled,true);
  assert.equal((await filter.begin().run('load')).level,'strict');
});

test('short input, cancellation, account replacement and late recording never replace a profile', async()=>{
  const {filter,port,app,saved}=fixture();
  const page=filter.begin();
  await page.run('load');
  port.record=async()=>new ArrayBuffer(640);
  await assert.rejects(page.run('record'),/too_short/);
  let resolve,stopped=false;
  port.record=async(_,op)=>new Promise(done=>{resolve=done;op.cancel=()=>{stopped=true;};});
  const capture=page.run('record');
  filter.cancel();
  assert.ok(stopped);
  resolve(new ArrayBuffer(64000));
  await assert.rejects(capture,/cancelled/);
  const next=filter.begin();
  await next.run('load');
  app.authEpoch++;
  await assert.rejects(next.run('delete'),/cancelled/);
  assert.equal(saved.size,0);
});

test('sign-out removes only that profile after the last in-flight write, even if the editor has closed', async () => {
  const {filter,app,port,saved}=fixture();
  const before={embedding:new Float32Array(192).fill(.25),level:'standard',enabled:true};
  saved.set('one',before);
  saved.set('two',before);
  const entered=Promise.withResolvers(), release=Promise.withResolvers();
  const write=port.write;
  port.write=async (owner,value)=>{
    if(value){entered.resolve();await release.promise;}
    await write(owner,value);
  };
  const session=filter.begin();
  await session.run('load');
  const saving=session.run('toggle','off');
  await entered.promise;
  filter.cancel();
  app.session=null;
  const removed=filter.cleanup('one');
  release.resolve();
  await assert.rejects(saving,/cancelled/);
  await removed;
  assert.equal(saved.has('one'),false);
  assert.equal(saved.get('two'),before);
});

test('a failed profile removal is retried after restart and blocks reuse until it succeeds', async()=>{
  const {filter,app,port,saved}=fixture();
  const profile={embedding:new Float32Array(192).fill(.25),level:'standard',enabled:true};
  saved.set('one',profile);
  saved.set('two',profile);
  let marker=[], denied=true;
  port.readCleanup=async()=>marker;
  port.saveCleanup=async ids=>{marker=ids;};
  const write=port.write;
  port.write=async (id,value)=>{
    if(denied && !value)throw Error('store unavailable');
    await write(id,value);
  };
  await filter.cleanup('one');
  assert.deepEqual(marker,['one']);
  const restored=new SpeakerFilter(app);
  await restored.cleanup();
  assert.equal(await restored.gate(),undefined);
  await assert.rejects(restored.begin().run('load'));
  assert.equal(saved.get('two'),profile);
  denied=false;
  assert.equal((await restored.begin().run('load')).enrolled,false);
  assert.deepEqual(marker,[]);
  assert.equal(saved.has('one'),false);
  assert.equal(saved.get('two'),profile);
});

test('a locked cleanup list is never overwritten, and is checked before loading a profile', async()=>{
  const {filter,port,saved}=fixture();
  const profile={embedding:new Float32Array(192).fill(.25),level:'standard',enabled:true};
  saved.set('one',profile);
  saved.set('two',profile);
  let marker=['one'], locked=true, reads=0;
  port.readCleanup=async()=>{ if (locked) throw Error('locked'); return marker; };
  port.saveCleanup=async ids=>{ marker=ids; };
  const read=port.read;
  port.read=async id=>{ reads++; return read(id); };
  await filter.cleanup('two');
  assert.deepEqual(marker,['one']);
  assert.equal(saved.has('two'),false);
  assert.equal(await filter.gate(),undefined);
  await assert.rejects(filter.begin().run('load'),/unavailable/);
  assert.equal(reads,0);
  locked=false;
  assert.equal((await filter.begin().run('load')).enrolled,false);
  assert.equal(saved.size,0);
  assert.deepEqual(marker,[]);
});

async function dictationFixture(t) {
  const calls=[];
  let push,listener;
  const mic={on(event,callback){if(event==='readData')push=callback;},off(){},start:async()=>{},stop:async()=>{},release:async()=>{}};
  globalThis.speakerPorts={
    audio:{createAudioCapturer:async()=>mic,AudioSampleFormat:{},AudioEncodingType:{},SourceType:{}},
    access:{createAtManager:()=>({requestPermissionsFromUser:async()=>({authResults:[0]})})},
    util:{generateRandomUUID:()=>'test'},
    speechRecognizer:{createEngine:async()=>({
      setListener:value=>{listener=value;},startListening:()=>listener.onStart(),
      writeAudio:(_,pcm)=>calls.push(['pcm',pcm.length,pcm[0]]),finish:()=>calls.push('finish'),
      cancel(){},shutdown(){}
    })}
  };
  t.after(()=>{delete globalThis.speakerPorts;});
  const bundle=await build({
    entryPoints:[fileURLToPath(new URL('../entry/src/main/ets/services/dictation.js',import.meta.url))],
    write:false, bundle:true, format:'esm', platform:'node',
    plugins:[{name:'mic',setup(b){
      b.onResolve({filter:/^@/},a=>({namespace:'mic',path:a.path}));
      b.onLoad({filter:/.*/,namespace:'mic'},a=>({contents:'export default globalThis.speakerPorts.'+
        (a.path.endsWith('abilityAccessCtrl')?'access':a.path.split('.').at(-1))}));
    }}]
  });
  const {dictation}=await import('data:text/javascript;base64,'+Buffer.from(bundle.outputFiles[0].text).toString('base64')+'#'+encodeURIComponent(t.name));
  return {dictation,calls,push:buffer=>push(buffer),recognizer:globalThis.speakerPorts.speechRecognizer};
}

const flush = () => new Promise(resolve=>setImmediate(resolve));

test('optional filter startup expires independently, discards a late gate and keeps forwarding normal audio', async t=>{
  const {dictation,calls,push}=await dictationFixture(t);
  t.mock.timers.enable({apis:['setTimeout']});
  const delayed=Promise.withResolvers(), states=[], results=[];
  const input=dictation({},state=>states.push(state),(...args)=>results.push(args),()=>delayed.promise);
  t.after(()=>input.cancel());
  await flush();
  t.mock.timers.tick(1499);
  await flush();
  assert.deepEqual(states,[]);
  t.mock.timers.tick(1);
  await flush();
  assert.deepEqual(states,['录音中']);
  t.mock.timers.tick(15000);
  delayed.resolve({begin:()=>calls.push('unexpected begin'),abort:()=>calls.push('disposed')});
  await flush();
  push(new Uint8Array(640).fill(17).buffer);
  assert.deepEqual(calls,['disposed',['pcm',640,17]]);
  assert.deepEqual(results,[]);
});

test('a stalled recognizer gets its full startup time after filter fallback and shuts down if late', async t=>{
  const {dictation,recognizer}=await dictationFixture(t);
  t.mock.timers.enable({apis:['setTimeout']});
  const loading=Promise.withResolvers(), results=[];
  let engines=0, closed=0;
  recognizer.createEngine=async()=>{engines++;return loading.promise;};
  const input=dictation({},()=>{},(...args)=>results.push(args),()=>new Promise(()=>{}));
  t.after(()=>input.cancel());
  await flush();
  t.mock.timers.tick(1500);
  await flush();
  assert.equal(engines,1);
  t.mock.timers.tick(14999);
  assert.deepEqual(results,[]);
  t.mock.timers.tick(1);
  assert.deepEqual(results,[['','设备未能启动离线语音识别']]);
  loading.resolve({shutdown:()=>closed++});
  await flush();
  assert.equal(closed,1);
});

test('cancelling while a filter loads never starts speech recognition or adopts the late filter', async t=>{
  const {dictation,recognizer}=await dictationFixture(t);
  t.mock.timers.enable({apis:['setTimeout']});
  const delayed=Promise.withResolvers(), events=[];
  recognizer.createEngine=async()=>{events.push('engine');};
  const input=dictation({},()=>{},()=>events.push('cancel'),()=>delayed.promise);
  await flush();
  input.cancel();
  delayed.resolve({abort:()=>events.push('disposed')});
  await flush();
  t.mock.timers.tick(20000);
  assert.deepEqual(events,['cancel','disposed']);
});

test('dictation forwards gated audio only, flushes the filter before finishing and drops late frames', async t=>{
  const {dictation,calls,push}=await dictationFixture(t);
  let write,emit,active;
  const ready=new Promise(resolve=>{active=resolve;});
  const input=dictation({},state=>{if(state==='录音中')active();},()=>{},async()=>({
    begin:callback=>{emit=callback;},
    push:buffer=>{write=buffer;},
    finish:async()=>{calls.push('gate');emit(new Uint8Array(write.byteLength).fill(7).buffer);},
    abort:()=>calls.push('abort')
  }));
  t.after(()=>input.cancel());
  await ready;
  push(new Uint8Array(1280).fill(19).buffer);
  assert.deepEqual(calls,[]);
  await input.finish();
  assert.deepEqual(calls,['gate',['pcm',640,7],['pcm',640,7],'finish']);
  input.cancel();
  emit(new ArrayBuffer(640));
  assert.equal(calls.at(-1),'abort');
});
