import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { verifiedReplyFiles } from './account-field-proof.mjs';
import { verifiedPhysicalFields } from './physical-inventory-fields.mjs';
import { suiteAcceptance } from './suite.mjs';

const runId='test-run', sceneId='package-reply', traceFile='task-otel.json', uiFile='stream-abcd.json';
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const fieldsByFile={
  'accepted.json':['B1.firstDom','B3.terminal'],
  'task-otel.json':['B3.turnTerminal','B3.awaitAcceptance','B3.queueResidence','B3.beforeEnqueue','B3.afterDequeue','B4.union'],
};

// The source manifest is rebuilt on each write so mismatched clocks and session
// identities can be tested independently of file corruption.
async function saveReply(dir,{wrongClock=false,wrongSession=false}={}) {
  const sid='pi-session', attemptId='pi-attempt', reportId='pi-report';
  const task={name:'task.turn',spanId:'1'.repeat(16),traceId:'2'.repeat(32),attributes:[
    {key:'task.terminal_event_observed',value:{intValue:1}}]};
  const trace={reportId,otel:{resourceSpans:[{scopeSpans:[{spans:[task]}]}]}};
  const documents={
    'intent.json':{runId,sceneId,sid,attemptId},
    'login.json':{runId,sceneId,authenticated:true},
    'native-receipt.json':{provider:'cindy',stop:'stop',line:1,sha256:'5'.repeat(64)},
    [traceFile]:trace,
    [uiFile]:{sid:wrongSession?'foreign-session':sid,attemptId,result:{engine:'pi',signals:['success'],submitted:true,
      visibleAtDom:true,inViewport:true,submitToMarkerDomMs:4,terminalAt:17,click:10}},
    'accepted.json':{kind:'cindy-account-turn-v1',runId,sceneId,sid,attemptId,reportId,engine:'pi',provider:'cindy',
      terminal:'success',uiReceipt:uiFile,nativeReceipt:'native-receipt.json',firstDomMs:wrongClock?3:4,
      submitToTerminalMs:7,traceSha256:sha(JSON.stringify(trace))},
  };
  const sources=[];
  for(const [file,doc] of Object.entries(documents)){
    const bytes=JSON.stringify(doc);await writeFile(path.join(dir,file),bytes);sources.push({file,sha256:sha(bytes)});
  }
  await writeFile(path.join(dir,'receipt.json'),JSON.stringify({runId,sceneId,sources}));
  return Object.fromEntries(sources.map(s=>[s.file,s.sha256]));
}

test('Pi reply inventory verifies the registered UI, native and trace inputs and their clocks',async t=>{
  const dir=await mkdtemp(path.join(os.tmpdir(),'cindy-reply-fields-'));
  t.after(()=>rm(dir,{force:true,recursive:true}));
  const files=await saveReply(dir);
  const reply=await verifiedReplyFiles(dir,runId);
  assert.deepEqual(reply,{accepted:files['accepted.json'],trace:files[traceFile]});
  for(const [file,expected] of Object.entries(fieldsByFile)){
    const context={sceneId,runId,engine:'pi',file:path.join(dir,file),sha256:files[file],
      adapter:file===traceFile?'performance-summary-v1':'account-ui'};
    const read=()=>reply;
    assert.deepEqual(await verifiedPhysicalFields(context,read),expected);
    for(const delta of [{engine:'codex'},{sha256:'0'.repeat(64)},{file:path.join(dir,'other.json')},{sceneId:'idle-login'}]){
      assert.deepEqual(await verifiedPhysicalFields({...context,...delta},read),[]);
    }
  }
  await assert.rejects(verifiedReplyFiles(dir,'foreign-run'));
  await writeFile(path.join(dir,traceFile),'{}');
  await assert.rejects(verifiedReplyFiles(dir,runId),/Changed registered evidence/);
  await saveReply(dir,{wrongClock:true});await assert.rejects(verifiedReplyFiles(dir,runId),/Reply UI clock mismatch/);
  await saveReply(dir,{wrongSession:true});await assert.rejects(verifiedReplyFiles(dir,runId));
});

test('B groups accept owned single-window inventory and reject missing or foreign evidence',()=>{
  const groups=['B1','B3','B4'],hashes=['a'.repeat(64),'b'.repeat(64)];
  const registeredFields=Object.entries(fieldsByFile).flatMap(([file,ids],i)=>ids.map(id=>({id,runId,sceneId,
    kind:'physical-field',adapter:file===traceFile?'performance-summary-v1':'account-ui',sha256:hashes[i],pointer:'/value'})));
  const slot={id:sceneId,status:'collected',metrics:groups,observed:[...registeredFields.map(r=>r.id),'B3.layout'],
    eligibleObserved:['B3.layout'],registeredFields,
    artifacts:[{adapter:'account-ui',sha256:hashes[0]},{adapter:'performance-summary-v1',sha256:hashes[1]}]};
  const check=scene=>suiteAcceptance({runId,acceptancePolicy:'suite-required-v2',requested:groups,
    metrics:groups.map(id=>({id})),scenarios:[scene]});
  const accepted=check(slot);
  assert.equal(accepted.passed,true);
  assert.ok(accepted.requiredMetricResults.every(g=>g.status==='partial'));
  assert.deepEqual(slot.eligibleObserved,['B3.layout']);
  for(const override of [{runId:'foreign'},{sceneId:'other'},{sha256:hashes[1]},{adapter:'performance-summary-v1'},{pointer:null}]){
    const candidate=structuredClone(slot);Object.assign(candidate.registeredFields[0],override);
    assert.equal(check(candidate).passed,false);
  }
  for(const id of ['B1.firstDom','B3.terminal','B4.union']){
    const candidate=structuredClone(slot);
    candidate.registeredFields=candidate.registeredFields.filter(r=>r.id!==id);
    assert.equal(check(candidate).passed,false);
  }
});
