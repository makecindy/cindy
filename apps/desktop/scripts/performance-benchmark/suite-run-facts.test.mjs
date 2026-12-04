import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { writeFacts, verifyFacts, buildFacts } from './suite-run-facts.mjs';
import { withDelivery } from './suite-deliveries.mjs';

// Unit with temporary registered files: buildFacts must bind B3 runtime exports via
// their actual launch receipt, not the nested helper's scene label. Existing tests
// have no nested runtime delivery. Missing/tampered/foreign links must stay unbound.
test('nested runtime delivery requires a verified launch-to-journal chain',async t=>{
 const root=await mkdtemp(path.join(tmpdir(),'facts-nested-'));t.after(()=>rm(root,{recursive:true,force:true}));
 const state={runId:'unit',scenarios:[{id:'terminal-pi-failure',status:'failed',executed:true,deliveryCalls:[]}]};
 const manifest={runId:'unit',sources:[]};let launchId,freezeId,originFile,requestFile,exportFile;
 await withDelivery({root,runId:'unit',sceneId:state.scenarios[0].id,onStart:id=>state.scenarios[0].deliveryCalls.push(id)},async parent=>{
  await withDelivery({root,runId:'unit',sceneId:parent.sceneId,kind:'process'},async call=>{
   launchId=call.id;requestFile=path.join(call.dir,'collection-request.json');
   await writeFile(requestFile,JSON.stringify({runId:'unit',scenarioId:'package-reply',buildId:'build',launchCallId:call.id,required:true}));
  });
 });
 await withDelivery({root,runId:'unit',sceneId:'package-reply',kind:'runtime-freeze'},async call=>{
  freezeId=call.id;originFile=path.join(call.dir,'collection-origin.json');await mkdir(path.join(call.dir,'collection'));
  exportFile=path.join(call.dir,'collection/export-manifest.json');
  await writeFile(originFile,JSON.stringify({runId:'unit',scenarioId:'package-reply',launchCallId:launchId,registrationCallId:call.id}));
  await writeFile(exportFile,JSON.stringify({schemaVersion:'collection-export-v1',runId:'unit',scenarioId:'package-reply',buildId:'build'}));
 });
 const assess=()=>buildFacts({state,manifest,raw:root,out:root,deliveryOnly:true});
 const original=await assess();assert(!original.audit.issues.some(i=>i.kind==='unbound-delivery-call'));
 assert.equal(original.scenarios[0].deliveries.find(c=>c.callId===freezeId).sceneId,'package-reply');
 assert.equal(original.scenarios[0].deliveries.find(c=>c.callId===freezeId).logicalBinding.launchCallId,launchId);
 const rewrite=async(file,transform,registered=true)=>{
  const bytes=await readFile(file),changed=Buffer.from(JSON.stringify(transform(JSON.parse(bytes))));await writeFile(file,changed);
  const callFile=path.join(file===exportFile?path.dirname(path.dirname(path.dirname(file))):path.dirname(path.dirname(file)),'call.json');
  const receipt=await readFile(callFile),doc=JSON.parse(receipt);const name=path.relative(path.join(path.dirname(callFile),'files'),file).replaceAll('\\','/');
  if(registered){Object.assign(doc.artifacts.find(a=>a.file===name),{sha256:createHash('sha256').update(changed).digest('hex'),bytes:changed.length});await writeFile(callFile,JSON.stringify(doc));}
  assert((await assess()).audit.issues.some(i=>i.kind==='unbound-delivery-call'&&i.callId===freezeId));
  await writeFile(file,bytes);await writeFile(callFile,receipt);
 };
 await rewrite(originFile,x=>({...x,launchCallId:'absent'}));
 await rewrite(originFile,x=>({...x,runId:'foreign'}));
 await rewrite(exportFile,x=>({...x,buildId:'foreign'}));
 await rewrite(requestFile,x=>({...x,scenarioId:'unrelated'}));
 await rewrite(originFile,x=>({...x,registrationCallId:'foreign'}),false);
 state.scenarios[0].deliveryCalls=[];assert((await assess()).audit.issues.some(i=>i.kind==='unbound-delivery-call'&&i.callId===freezeId));
});

// Unit: E3 endpoint status describes reconstruction, not HTTP request status.
// Joining the real same-attempt receipts must not invent a status conflict.
test('reconstruction status stays separate from request status on the same attempt',async()=>{
 const tmp=await mkdtemp(path.join(tmpdir(),'cindy-reconstruct-facts-'));
 try{
  const raw=path.join(tmp,'raw'),out=path.join(tmp,'report'),scene='native-compaction';await mkdir(path.join(raw,scene),{recursive:true});await mkdir(out);
  const sources=[];
  for(const [name,data] of [['request',{attemptId:'a',sid:'s',engine:'pi',status:200}],['reconstruction',{kind:'cindy-native-reconstruction-v1',attemptId:'a',sid:'s',engine:'pi',status:'completed',durationMs:0}]]){
   const file=scene+'/'+name+'.json',bytes=JSON.stringify(data);await writeFile(path.join(raw,file),bytes);sources.push({file,sha256:createHash('sha256').update(bytes).digest('hex'),sceneId:scene,runId:'unit'});
  }
  const state={runId:'unit',scenarios:[{id:scene,status:'collected',executed:true,artifacts:sources}]},manifest={runId:'unit',sources};
  await writeFile(path.join(raw,'run.json'),JSON.stringify(state));await writeFile(path.join(raw,'inputs.json'),JSON.stringify(manifest));
  const pack=await writeFacts({state,manifest,raw,out});
  assert.equal(pack.scenarios[0].attempts.length,1);assert.equal(pack.scenarios[0].attempts[0].requestStatus,200);
  assert.equal(pack.scenarios[0].attempts[0].locations.length,2);
  assert(!pack.audit.issues.some(i=>i.kind==='attempt-fact-conflict'&&i.field==='requestStatus'));
 }finally{await rm(tmp,{recursive:true,force:true});}
});

test('independent directory, plan and journal reconciliation survives identity substitutions', async (t) => {
  const tmp = await mkdtemp(path.join(tmpdir(), 'suite-facts-'));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const raw = path.join(tmp, 'raw'),
    out = path.join(tmp, 'report'),
    scene = 'interaction';
  await mkdir(path.join(raw, scene), { recursive: true });
  await mkdir(out);
  const file = scene + '/measure.json',
    bytes = JSON.stringify({ attempt: 'pi-stop', engine: 'pi', productTerminal: 'cancelled' });
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const state = {
    runId: 'unit',
    scenarios: [
      {
        id: scene,
        status: 'collected',
        executed: true,
        windows: [{ sampleName: 'r1', status: 'collected' }],
        artifacts: [{ file, sha256 }],
      },
      { id: 'blocked', status: 'blocked', executed: false },
    ],
  };
  const manifest = { runId: 'unit', sources: [{ file, sceneId: scene, runId: 'unit', sha256 }] };
  for (const [f, d] of [
    ['run', state],
    ['inputs', manifest],
    [
      'preflight',
      {
        runId: 'unit',
        scenes: [{ id: scene, sampling: { warmup: 1, measured: 1 } }, { id: 'unlogged' }],
      },
    ],
  ])
    await writeFile(path.join(raw, f + '.json'), JSON.stringify(d));
  await writeFile(path.join(raw, file), bytes);
  await writeFile(path.join(raw, scene, 'orphan.json'), '{"attemptId":"orphan","engine":"codex"}');
  await writeFile(path.join(raw, scene, 'comparison.json'), '{}');
  const pack = await writeFacts({ state, manifest, raw, out });
  assert.equal(pack.audit.unattributed.length, 1);
  assert.equal(pack.audit.unattributed[0].candidates[0].attempt, 'orphan');
  assert.equal(pack.audit.notTested[0], 'blocked');
  assert.ok(
    pack.audit.issues.some(
      (i) => i.kind === 'planned-scene-not-in-journal' && i.scene === 'unlogged',
    ),
  );
  assert.ok(
    pack.audit.issues.some(
      (i) => i.kind === 'planned-window-not-in-journal' && i.window === 'warmup',
    ),
  );
  assert.deepEqual((await verifyFacts(raw, out)).differences, []);
  const json = path.join(out, 'run-facts.json'),
    original = await readFile(json);
  pack.scenarios[0].attempts[0].attemptKey = 'substituted';
  await writeFile(json, JSON.stringify(pack));
  const swapped = await verifyFacts(raw, out);
  assert.ok(
    swapped.differences.some(
      (i) => i.kind === 'missing-from-index' && i.identity.includes('pi-stop'),
    ),
  );
  assert.ok(
    swapped.differences.some(
      (i) => i.kind === 'unattributed' && i.identity.includes('substituted'),
    ),
  );
  pack.scenarios[0].windows = [];
  await writeFile(json, JSON.stringify(pack));
  assert.ok((await verifyFacts(raw, out)).differences.some((i) => i.identity.includes('r1')));
  await writeFile(json, original);
  await rename(path.join(raw, file), path.join(tmp, 'hidden.json'));
  assert.ok(
    (await verifyFacts(raw, out)).issues.some((i) => i.kind === 'missing' && i.file.endsWith(file)),
  );
  await writeFile(path.join(raw, file), '{}');
  assert.ok(
    (await verifyFacts(raw, out)).issues.some(
      (i) => i.kind === 'hash-mismatch' && i.file.endsWith(file),
    ),
  );
});
