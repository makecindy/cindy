import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {mkdtemp,mkdir,writeFile,readFile,rm,stat} from 'node:fs/promises';
import {main,execute,suiteAcceptance} from './suite.mjs';
import {checkPriorProbe,installProbe} from './real-usage/lookup-probe.mjs';
import {promisify} from 'node:util';
import {execFile} from 'node:child_process';
import {withDelivery} from './suite-deliveries.mjs';
import {physicalEffectiveConfig,sceneAccountContext} from './suite-physical-selection.mjs';
import {collectionEnvironment,withCollectionConfiguration,withPhysicalCollectionConfiguration} from './collection-handoff.mjs';
import {prepareCollectionWindow} from './collection-window.mjs';

const account=['--account-profile','fresh'];
const selected=(...ids)=>main(['list',...account,'--physical-scenes',ids.join(',')]);
const a='terminal-codex-cancel',b='codex-native-stdio',c='tool-result-restore';

function useFreshProfileRoot(t, root) {
  // The injected dispatcher exercises ownership and cleanup without launching SSO.
  const previous=process.env.LOCALAPPDATA;
  process.env.LOCALAPPDATA=root;
  t.after(()=>{
    if(previous===undefined)delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA=previous;
  });
}

test('physical selection projects the same frozen owners, fields, aliases and specialists in canonical order',async()=>{
  const full=await main(['list',...account]);
  assert.equal(full.scenes.length,53);
  for(const ids of [[a],[b],[c],[a,b],[b,a],[c,b,a],full.scenes.map(s=>s.id).reverse()]){
    const projection=await selected(...ids),expected=full.scenes.filter(s=>ids.includes(s.id));
    assert.deepEqual(projection.scenes,expected);
    for(const scene of expected){
      assert.deepEqual(projection.physicalSelection.contracts[scene.id],full.physicalSelection.contracts[scene.id]);
      assert.deepEqual(projection.physicalSelection.fieldOwnership[scene.id],full.physicalSelection.fieldOwnership[scene.id]);
    }
    assert.equal(projection.physicalSelection.kind,ids.length===53?'full-suite':'physical-subset');
    if(ids.length===53)assert.deepEqual(projection.requested,full.requested);
  }
  await assert.rejects(selected(a,a),/duplicate/);
  await assert.rejects(selected(a,''),/Empty/);
  await assert.rejects(selected('misnamed'),/Unknown physical scene/);
  await assert.rejects(main(['list',...account,'--physical-scenes',a,'--physical-scene',b]),/one physical/);
  const logical=await main(['list',...account,'--scenes',[b,a].join(',')]);
  assert.deepEqual(logical.scenes.find(s=>s.id===b).experienceIds,[b]);
  assert.equal(logical.physicalSelection,undefined);
});

test('a failing account operation releases its generation and the next scene receives only its own setup',async t=>{
  const temp=await mkdtemp(path.join(tmpdir(),'cindy-scene-selection-'));t.after(()=>rm(temp,{recursive:true,force:true}));
  useFreshProfileRoot(t, temp);
  const plan=await selected(c,b,a);
  plan.scenes=plan.scenes.map(scene=>({...scene,dependencies:[],optionalDependencies:[]}));
  const lifecycle=[],homes=[];
  const out=path.join(temp,'run');
  await execute(plan,{out,candidateBuild:{},'account-profile':'fresh','sso-org':'test','sso-flow':'unattended'},async(scene,ctx,slot)=>{
    lifecycle.push('open:'+scene.id);homes.push(ctx.freshAccountHome);
    assert.deepEqual(ctx.accountEngines,[scene.accountVariant.engine]);
    assert.equal(ctx.accountBlock,undefined);assert.equal(ctx.experienceSessions,undefined);
    ctx.closeAccount=async()=>{lifecycle.push('close:'+scene.id);return {exited:true};};
    ctx.removeProbe=async()=>{lifecycle.push('release:'+scene.id);};
    assert.deepEqual([!!ctx.probeCodex,!!ctx.probeClaude,!!ctx.probePi],[scene.id===b,false,scene.id===c]);
    slot.executed=true;
    if(scene.id===c){ctx.accountBlock='previous challenge';ctx.experienceSessions=new Set(['old']);throw Error('controlled first scene failure');}
    return {blocked:'end controlled dispatch without model or desktop'};
  });
  assert.deepEqual(lifecycle,plan.scenes.flatMap(s=>['open:'+s.id,'close:'+s.id,'release:'+s.id]));
  assert.equal(new Set(homes).size,1);
  assert.equal(path.dirname(homes[0]),path.join(temp,'CindyPerformance','account-profiles'));
  const journal=JSON.parse(await readFile(path.join(out,'run.json')));
  assert.equal(journal.scenarios.find(s=>s.id===c).reason,'controlled first scene failure');
  assert.equal(journal.scenarios.find(s=>s.id===b).status,'blocked');
  assert.equal(journal.cleanupIssue,undefined);
  const preflight=JSON.parse(await readFile(path.join(out,'preflight.json')));
  for(const scene of preflight.scenes)assert.deepEqual(journal.scenarios.find(s=>s.id===scene.id).effectiveConfig,scene.effectiveConfig);
});

test('every registered physical owner starts with its own identical settings alone, with peers and in the full suite',async t=>{
  const out=await mkdtemp(path.join(tmpdir(),'cindy-physical-startup-'));t.after(()=>rm(out,{force:true,recursive:true}));
  const options=[...account,'--test-profile','test-only','--growth-turns','5'];
  const full=await main(['list',...options]);
  const mixed=await main(['list',...options,'--physical-scenes',[b,c,'package-history',a].join(',')]);
  for(const scene of full.scenes){
    const single=await main(['list',...options,'--physical-scene',scene.id]);
    const config=scene.effectiveConfig;
    assert.deepEqual(single.scenes[0],scene);
    const peer=mixed.scenes.find(s=>s.id===scene.id);if(peer)assert.deepEqual(peer,scene);
    assert(Object.isFrozen(config.retention));assert(Object.isFrozen(config.collectionPolicy.capabilities));
    assert.deepEqual(config.packageSampling,scene.packaged&&!scene.accountRun?{warmup:1,measured:3,independentProcesses:true}:null);
    if(config.account?.task==='growth')assert.equal(config.account.growthTurns,5);
    const ctx=sceneAccountContext({out,runId:'contracts'},scene);
    await withPhysicalCollectionConfiguration(ctx,()=>withDelivery({root:out,runId:'contracts',sceneId:scene.id},async()=>{
      const env=collectionEnvironment({buildId:'test',collectionRequired:true});
      const request=JSON.parse(await readFile(path.join(path.dirname(env.CINDY_PERFORMANCE_DELIVERY_DIR),'request.json')));
      assert.deepEqual(request.effectiveConfig,config);
      assert.deepEqual(request.retention,{maxBytes:scene.id==='package-history'?8388608:4194304,slots:[b,c].includes(scene.id)?16:scene.id==='package-history'?12:8});
      assert.deepEqual(request.collectionPolicy,config.collectionPolicy);
      assert.deepEqual(JSON.parse(await readFile(request.deliveryRequestFile)),request);
    }));
  }
  const singleSampling=await main(['list',...options,'--package-sampling','single','--physical-scene','package-history']);
  assert.equal(singleSampling.scenes[0].effectiveConfig.packageSampling,null);
});

test('physical owners reject suite-wide and runtime drift through real child and window receipts',async t=>{
  const out=await mkdtemp(path.join(tmpdir(),'cindy-physical-owner-'));t.after(()=>rm(out,{force:true,recursive:true}));
  const [scene]=(await selected(b)).scenes,normal=(await selected(a)).scenes[0],runId='owner-test',buildId='test-build';
  const small={maxBytes:2097152,slots:8},ordinary={maxBytes:4194304,slots:8};
  for(const owner of [scene,normal]){
    for(const batch of [{collectionRetention:small},{collectionConfig:{modules:{'desktop.renderer':false}}},{collectionEnabled:false}]){
      assert.throws(()=>physicalEffectiveConfig(owner,{},batch),/ByScene/);
      assert.throws(()=>physicalEffectiveConfig(owner,batch),/ByScene/);
    }
    assert.deepEqual(physicalEffectiveConfig(owner,{}, {collectionRetention:ordinary}).retention,owner.effectiveConfig.retention);
    const byScene={[owner.id]:small};
    withCollectionConfiguration({out,runId,collectionRetentionByScene:byScene},()=>{});
    assert.deepEqual(physicalEffectiveConfig(owner,{}, {collectionRetentionByScene:byScene}).retention,small);
  }
  assert.throws(()=>physicalEffectiveConfig(normal,{collectionRetentionByScene:{[a]:scene.effectiveConfig.retention}}),/Invalid collectionRetention/);
  const explicit={collectionConfigByScene:{[b]:{capabilities:{D02:false}}},collectionRetentionByScene:{[b]:small}};
  const config=physicalEffectiveConfig(scene,explicit);
  assert.equal(config.retentionSource,'explicit-scene');assert.equal(config.policySource,'explicit-scene');
  const ctx=sceneAccountContext({out,runId},{...scene,effectiveConfig:config});
  let env;
  await withPhysicalCollectionConfiguration(ctx,()=>withDelivery({root:out,runId,sceneId:b},async()=>{
    for(const changes of [{collectionConfig:{capabilities:{D02:true}}},{collectionEnabled:false},{collectionRetention:ordinary}]){
      assert.throws(()=>collectionEnvironment(changes),/frozen physical scene/);
      assert.throws(()=>withCollectionConfiguration({out,runId,...changes},()=>collectionEnvironment({})),/frozen physical scene/);
    }
    assert.throws(()=>collectionEnvironment({},a),/scene mismatch/);
    env=collectionEnvironment({buildId,collectionRequired:true});
  }));
  const staging=path.join(path.dirname(env.CINDY_PERFORMANCE_DELIVERY_DIR),'request.json'),request=JSON.parse(await readFile(staging));
  const launchFile=path.join(out,'launch.json');await writeFile(launchFile,JSON.stringify({collectionDeliveryDirectory:env.CINDY_PERFORMANCE_DELIVERY_DIR}));
  const capture=(sceneId,owner=sceneId)=>withDelivery({root:out,runId,sceneId:owner},()=>prepareCollectionWindow({launchFile,sceneId,runId,buildId}));
  const window=await capture(b);
  assert.deepEqual(window.effectiveConfig,config);
  const sdkCheck=`import path from 'node:path';import * as collectionWindows from ${JSON.stringify(new URL('../../src/main/performance-trace/collection-windows.ts',import.meta.url).href)};
    const {startupCollectionRetention,authorizeCollectionWindow}=collectionWindows.default??collectionWindows;
    const [scene,windowId]=process.argv.slice(1),exp=process.env.CINDY_PERFORMANCE_DELIVERY_DIR;
    const scope={scenarioId:scene,buildId:process.env.CINDY_PERFORMANCE_BUILD_ID,runId:process.env.CINDY_PERFORMANCE_RUN_ID,windowId:'startup'};
    const capture=await authorizeCollectionWindow(path.dirname(exp),windowId,scope);
    process.stdout.write(JSON.stringify([await startupCollectionRetention(exp,scope),capture.retention,capture.scope.scenarioId]));`;
  const sdk=await promisify(execFile)(process.execPath,['--import',new URL('../../../../node_modules/tsx/dist/loader.mjs',import.meta.url).href,
    '--input-type=module','-e',sdkCheck,b,window.windowId],{env:{...process.env,...env},windowsHide:true});
  assert.deepEqual(JSON.parse(sdk.stdout),[small,small,b]);
  await assert.rejects(capture(a),/authorized scene/);await assert.rejects(capture(b,a),/different delivery/);
  const code=`import {collectionEnvironment} from ${JSON.stringify(new URL('./collection-handoff.mjs',import.meta.url).href)};
    const [scene,ctx]=process.argv.slice(1);const env=collectionEnvironment(JSON.parse(ctx),scene);
    process.stdout.write(env.CINDY_PERFORMANCE_CONFIG);`;
  const child=(sceneId,settings={},extra={})=>promisify(execFile)(process.execPath,['--input-type=module','-e',code,sceneId,JSON.stringify(settings)],
    {env:{...process.env,...env,...extra},windowsHide:true});
  assert.equal(JSON.parse((await child(b)).stdout).capabilities.D02,false);
  await assert.rejects(child(a),/authorized scene/);
  await assert.rejects(child(b,{collectionRetention:ordinary}),/frozen physical scene/);
  await assert.rejects(child(b,{}, {CINDY_PERFORMANCE_CONFIG:'{"enabled":true}'}),/policy mismatch/);
  await assert.rejects(child(b,{}, {CINDY_PERFORMANCE_COLLECTION:'0'}),/physical scene|policy mismatch/);
  for(const mutate of [v=>v.retention=ordinary,v=>v.collectionPolicy.enabled=false,v=>delete v.effectiveConfig]){
    const drift=structuredClone(request);mutate(drift);await writeFile(staging,JSON.stringify(drift));
    await assert.rejects(capture(b),/authorized scene/);await assert.rejects(child(b),/authorized scene/);
  }
  await writeFile(staging,JSON.stringify(request));
  const changed={...request,scenarioId:a};await writeFile(request.deliveryRequestFile,JSON.stringify(changed));
  await assert.rejects(capture(b),/authorized scene/);await assert.rejects(child(b),/authorized scene/);
});

test('owned lookup configuration is removed per scene; stale/foreign files survive and cannot supply a new measurement',async t=>{
  const home=await mkdtemp(path.join(tmpdir(),'cindy-probe-selection-'));t.after(()=>rm(home,{recursive:true,force:true}));
  const profile=path.join(home,'profile'),out=path.join(home,'out');await mkdir(profile);await mkdir(out);
  const config=path.join(profile,'codex-home/config.toml');
  const scene=id=>({accountSceneId:id,out,probeCodex:true});
  const first=scene('first');await checkPriorProbe(home,'codex');await installProbe(home,first);
  await assert.rejects(checkPriorProbe(home,'codex'),/ownership unresolved/);
  const owned=await readFile(config,'utf8');
  await writeFile(config,'# replaced while operation was active');
  await assert.rejects(first.removeProbe(),/preserving it/);
  assert.equal(await readFile(config,'utf8'),'# replaced while operation was active');
  await writeFile(config,owned);await first.removeProbe();await first.removeProbe();
  await checkPriorProbe(home,'codex');
  const second=scene('second');await installProbe(home,second);
  assert.notEqual(first.lookups.codex.scope,second.lookups.codex.scope);
  assert.notEqual(first.lookups.codex.directory,second.lookups.codex.directory);
  await second.removeProbe();await assert.rejects(stat(config),{code:'ENOENT'});
  await writeFile(config,'# unrelated configuration');
  const third=scene('third');await installProbe(home,third);
  await assert.rejects(checkPriorProbe(home,'codex'),/ownership unresolved/);await third.removeProbe();
  assert.equal(await readFile(config,'utf8'),'# unrelated configuration');
});
test('an unreleased account generation blocks reuse of that profile while independent scene records are preserved',async t=>{
  const temp=await mkdtemp(path.join(tmpdir(),'cindy-unreleased-account-'));t.after(()=>rm(temp,{recursive:true,force:true}));
  useFreshProfileRoot(t, temp);
  const plan=await selected(a,b);
  plan.scenes=plan.scenes.map(s=>({...s,dependencies:[],optionalDependencies:[]}));
  const out=path.join(temp,'run');let opens=0,releases=0,removed=false;
  await execute(plan,{out,candidateBuild:{},'account-profile':'fresh','sso-org':'test','sso-flow':'unattended'},async(s,ctx)=>{
    opens++;
    ctx.closeAccount=async()=>({exited:++releases===3});
    ctx.removeProbe=async()=>{removed=true;};
    throw Error('controlled failure before cleanup');
  });
  const journal=JSON.parse(await readFile(path.join(out,'run.json')));
  assert.equal(opens,1);assert.equal(releases,3);assert(removed);
  assert.equal(journal.scenarios[0].status,'failed');assert.equal(journal.scenarios[1].status,'blocked');
  assert.match(journal.scenarios[1].reason,/cleanup unconfirmed/);
});

test('scoped operations require their own verified rounds and specialist, and whole-suite field gates stay active',async()=>{
  const full=await main(['list',...account]),subset=await selected(b),runId='run';
  const sha='a'.repeat(64),spec=subset.scenes[0],supp=spec.supplements[0];
  const slot={id:b,metrics:spec.metrics,status:'collected',executed:true,driverUnchanged:true,required:true,
    observed:['B1.firstDom','B3.terminal'],eligibleObserved:[],attempts:['1','2','3','4'],
    acceptance:{kind:'cindy-account-experience-v1',engine:'codex',task:'tool',attemptIds:['1','2','3','4']},
    supplements:[{id:supp.id,scope:supp.scope,runId:'specialist',receiptSha256:sha,status:'collected',files:1}],
    artifacts:[{sha256:sha,adapter:'account-ui',file:b+'/t1-accepted.json'},{sha256:sha,specialist:{id:supp.id,runId:'specialist',receiptSha256:sha}}]};
  const base={acceptancePolicy:'suite-required-v2',runId,requested:subset.requested,
    metrics:subset.requested.map(id=>({id})),scenarios:[slot],physicalSelection:subset.physicalSelection};
  assert.equal(suiteAcceptance(base).status,'passed');
  const evaluate=mutate=>{const v=structuredClone(base);mutate(v);return suiteAcceptance(v);};
  assert.equal(evaluate(s=>s.scenarios[0].supplements=[]).status,'incomplete');
  assert.equal(evaluate(s=>s.scenarios[0].acceptance.attemptIds.pop()).status,'incomplete');
  assert.equal(evaluate(s=>{s.scenarios[0].acceptance.attemptIds.pop();s.scenarios[0].attempts.pop();}).status,'incomplete');
  assert.equal(evaluate(s=>s.scenarios[0].artifacts.shift()).status,'incomplete');
  assert.equal(evaluate(s=>s.scenarios[0].observed=['B3.terminal']).status,'incomplete');
  assert.equal(evaluate(s=>s.scenarios[0].artifacts[1].specialist.runId='other').status,'incomplete');
  assert.equal(evaluate(s=>s.cleanupIssue='unconfirmed close').status,'failed');
  assert.equal(evaluate(s=>delete s.physicalSelection).status,'incomplete');
  assert.equal(evaluate(s=>s.physicalSelection.kind=full.physicalSelection.kind).status,'incomplete');
});
