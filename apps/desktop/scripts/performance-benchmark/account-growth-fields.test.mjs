import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { appendFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { accountGrowthFields, growthSnapshot, validGrowthPair } from './account-growth-fields.mjs';
import { fieldRow } from './real-usage/observation-fields.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');
const ids = ['F4.nativeBytes','F4.deltaBytes'];

test('account file growth verifies the actual same-turn write window and hashed turn sources', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(),'growth-field-proof-'));
  t.after(() => rm(dir, {recursive:true, force:true}));
  const file = path.join(dir,'native.jsonl'), sceneId = 'pi-growth', engine = 'pi', runId = 'run';
  const docs = new Map(), turns = [], endpoints = [];
  const save = async (name, data) => {
    const bytes = JSON.stringify(data);
    await writeFile(path.join(dir,name),bytes);
    docs.set(name,{data,ref:{name,file:name,sha256:hash(bytes)}});
  };
  await writeFile(file,'header\n');
  for (let i = 1; i <= 3; i++) {
    if (i > 1) await appendFile(file,'between turns\n');
    const before = i > 1 ? (await growthSnapshot(file,endpoints.at(-1).bytes)).stamp : null;
    const startedUtc = new Date().toISOString();
    await appendFile(file,'reply\n');
    const finishedUtc = new Date().toISOString(), after = (await growthSnapshot(file,before?.bytes)).stamp;
    const attemptId = 'attempt-'+i, sid = 'session', traceSha256 = hash('trace'+i);
    const accepted = 't'+i+'-accepted.json', uiReceipt = 't'+i+'-ui.json', nativeReceipt = 't'+i+'-native-receipt.json';
    turns.push({accepted,attemptId,sid,traceSha256});
    endpoints.push({file:after.file,bytes:after.bytes,line:i,write:{sid,attemptId,before,after}});
    await save(accepted,{sceneId,runId,engine,terminal:'success',sid,attemptId,traceSha256,uiReceipt,nativeReceipt});
    await save(uiReceipt,{sid,attemptId,startedUtc,finishedUtc});
    await save(nativeReceipt,{source:file,line:i,sha256:hash('reply')});
  }
  const exp = {task:'growth',scope:'packaged-account-ui',engine,attempts:turns,
    facts:{completed:true,observedTurns:3,plannedTurns:3,transcriptEndpoints:endpoints}};
  async function inputs(e) {
    await save('experience.json',e);
    const receipt = {runId,sceneId,sources:[...docs.values()].map(d=>({file:d.ref.file,sha256:d.ref.sha256}))};
    const receiptBytes = JSON.stringify(receipt);
    await writeFile(path.join(dir,'receipt.json'),receiptBytes);
    const row = fieldRow({id:sceneId,engine,runId,owner:sceneId,root:dir,docs,ledger:[],attempts:[],
      units:new Map(ids.map(id=>[id,'B']))});
    const fields = row.fields.filter(f=>ids.includes(f.key)).flatMap(f=>f.samples.map(s=>({
      id:f.key,sample:s.sample,value:s.value,unit:f.unit,
      evidence:{file:path.basename(s.file),sha256:s.sha256,pointer:s.pointer,inputs:s.inputs??[]},
    })));
    return {file:path.join(dir,'account-physical-fields.json'),engine,runId,sceneId,adapter:'account-physical-fields',
      proof:{verifiedAccountFields:true},raw:{schema:'cindy-account-physical-fields-v1',sceneId,runId,engine,
        receiptSha256:hash(receiptBytes),fields}};
  }
  const good = await inputs(exp);
  assert.deepEqual(good.raw.fields.filter(f=>f.id===ids[1]).map(f=>f.value),[6,6]);
  assert.deepEqual(await accountGrowthFields(good),ids);
  for (const patch of [{proof:{}},{sceneId:'tool-result-restore'},{engine:'claude-code'},{adapter:'unknown'}])
    assert.deepEqual(await accountGrowthFields({...good,...patch}),[]);
  for (const change of [
    e=>{e.facts.transcriptEndpoints[1].write.before.instance=hash('different inode');},
    e=>{e.facts.transcriptEndpoints[1].write.before.contentSha256=hash('truncated then regrown');},
    e=>{e.facts.transcriptEndpoints[1].write.before.beforePrefixSha256=hash('previous bytes replaced between turns');},
    e=>{e.facts.transcriptEndpoints[1].write.before.atMs=Date.now()+10000;},
  ]) {
    const invalid=structuredClone(exp);
    change(invalid);
    assert.deepEqual(await accountGrowthFields(await inputs(invalid)),[ids[0]]);
  }
  const mixed=structuredClone(exp);
  delete mixed.facts.transcriptEndpoints[1].write;
  assert.deepEqual(await accountGrowthFields(await inputs(mixed)),[]);
  const foreign=structuredClone(exp);
  foreign.attempts[1].sid='other';
  assert.deepEqual(await accountGrowthFields(await inputs(foreign)),[]);
  const legacy=structuredClone(exp);
  for (const endpoint of legacy.facts.transcriptEndpoints) delete endpoint.write;
  const old = await inputs(legacy);
  assert.deepEqual(old.raw.fields.filter(f=>f.id===ids[1]).map(f=>f.value),[20,20]);
  assert.deepEqual(await accountGrowthFields(old),[ids[0]]);
  const retained=await inputs(exp);
  await writeFile(path.join(dir,'t2-native-receipt.json'),'{}');
  assert.deepEqual(await accountGrowthFields(retained),[]);
  const previous=endpoints.at(-1);
  const before=(await growthSnapshot(file,previous.bytes)).stamp;
  await writeFile(file,'x');
  const after=(await growthSnapshot(file,before.bytes)).stamp;
  assert.equal(validGrowthPair({file:after.file,bytes:after.bytes,write:{before,after}},previous),false);
});
