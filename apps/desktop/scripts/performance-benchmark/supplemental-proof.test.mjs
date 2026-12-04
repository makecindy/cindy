import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { scenes } from './suite-scenes.mjs';
import { supplementalOwners } from './supplemental-scenes.mjs';
import { supplementalProof } from './supplemental-proof.mjs';

async function put(file,value) {
  await mkdir(path.dirname(file),{recursive:true});
  const bytes = JSON.stringify(value);
  await writeFile(file,bytes);
  return createHash('sha256').update(bytes).digest('hex');
}

async function fixture(t,id,name,raw) {
  const batch = await mkdtemp(path.join(tmpdir(),'cindy-child-proof-'));
  t.after(()=>rm(batch,{recursive:true,force:true}));
  const s = scenes.find(s=>s.id===id), owner = supplementalOwners.get(id);
  const dir = path.join(batch,owner,'specialists',id), file = path.join(dir,name);
  const sha = await put(file,raw);
  const doc = {schema:'cindy-supplemental-scene-v1',id,sceneId:owner,suiteRunId:randomUUID(),runId:randomUUID(),
    scope:s.scope,status:'collected',artifacts:[{file:name,sha256:sha}]};
  const receiptSha256=await put(path.join(dir,'specialist-receipt.json'),doc);
  const source={sceneId:owner,runId:doc.suiteRunId,sha256:sha,specialist:{id,runId:doc.runId,scope:s.scope,receiptSha256}};
  return {dir,file,sha,doc,source};
}

test('ordinary suite sources do not acquire specialist proof', async () => {
  assert.equal(await supplementalProof('no-file-required',null,{}),null);
});

test('generic specialist binds both runs, registered parent, scope, path, and digests',async t=>{
  const {dir,file,sha,doc,source}=await fixture(t,'responses-body','stream.json',{mode:'stream'});
  assert.deepEqual(await supplementalProof(file,sha,source),{specialist:source.specialist});
  await assert.rejects(supplementalProof(file,sha,{...source,specialist:undefined}),/metadata missing/);
  for (const changed of [{...source,runId:randomUUID()},{...source,sceneId:'wrong-owner'},
    {...source,specialist:{...source.specialist,scope:'account route'}},
    {...source,specialist:{...source.specialist,runId:source.runId}},
    {...source,specialist:{...source.specialist,receiptSha256:'a'.repeat(64)}}]) {
    await assert.rejects(supplementalProof(file,sha,changed));
  }
  const other=path.join(dir,'not-registered.json');
  await put(other,{mode:'stream'});
  await assert.rejects(supplementalProof(other,sha,source),/artifact register/);
  await assert.rejects(supplementalProof(file,'b'.repeat(64),source));
  for (const row of [{file:'../stream.json',sha256:sha},{file:'sub\\stream.json',sha256:sha},doc.artifacts[0]]) {
    const changed={...doc,artifacts:[...doc.artifacts,row]};
    const receiptSha256=await put(path.join(dir,'specialist-receipt.json'),changed);
    await assert.rejects(supplementalProof(file,sha,{...source,specialist:{...source.specialist,receiptSha256}}));
  }
});

test('pinned nested diagnostic revalidates the plan, measured process and report', async t=>{
  const id='sdk-next-turn', relative=id+'/measured-1/result/report.json';
  const {dir,file,sha,source}=await fixture(t,id,relative,{kind:'diagnostic',samples:[]});
  const resultDirectory=path.dirname(file),role='measured-1',slotId=randomUUID();
  const plan={slots:[{role,id:slotId,family:id,resultDirectory,args:['diagnostic']}]};
  const planSha256=await put(path.join(dir,'plan.json'),plan);
  const batch={schema:'cindy-cde-pinned-batch-result-v1',status:'collected-not-accepted',sourceUnchanged:true,
    sourceBefore:{revision:'rev'},sourceAfter:{revision:'rev'},planSha256,
    runs:[{role,id:slotId,family:id,resultDirectory,state:'collected',process:{code:0},
      artifacts:[{path:'report.json',sha256:sha}],reportSha256:sha}]};
  await put(path.join(dir,'batch.json'),batch);
  assert.equal((await supplementalProof(file,sha,source)).scene,id);
  await put(path.join(dir,'batch.json'),{...batch,sourceUnchanged:false});
  await assert.rejects(supplementalProof(file,sha,source),/Unverified pinned/);
});

test('a valid wrapper cannot qualify an invalid renderer or dev specialist output',async t=>{
  const layout=await fixture(t,'renderer-final-layout','stable-row.json',{passed:true});
  await assert.rejects(supplementalProof(layout.file,layout.sha,layout.source));
  const dev=await fixture(t,'dev-reply-cadence','1-pi-success-report.json',{partial:false});
  const label='s2-mock-local-'+dev.doc.runId.slice(0,22)+'-cad';
  await put(path.join(dev.dir,label,'1-pi-success-report.json'),{partial:false});
  await put(path.join(dev.dir,label,'report.json'),{eligible:false});
  await assert.rejects(supplementalProof(dev.file,dev.sha,dev.source));
});
