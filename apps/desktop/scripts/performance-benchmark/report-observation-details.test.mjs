import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { fieldLedger } from './suite-fields.mjs';
import { joinReconstruction, reconstructionFor, validReconstruction } from './real-usage/reconstruction.mjs';
import { mkdtemp, writeFile, open, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { adapt } from './report-adapters.mjs';
import { desktopOtherCoverage } from './desktop-other-coverage.mjs';
import { detailsFor, otherWindows } from './report-observation-details.mjs';

const sha = 'a'.repeat(64);
const proc = (pid, nativeType, role, cpuSeconds, workingSetBytes) => ({
  pid,
  nativeType,
  role,
  createdAt: 1234,
  cpuSeconds,
  workingSetBytes,
});
const row = (i, processes) => ({ phase: 'active', atMs: 1000 * i, processes });
const main = proc(1, 'Browser', 'main', 0, 1);
const example = (samples) => ({
  schema: 'cindy-resource-role-fixture-v1',
  mainPid: 1,
  status: 'completed',
  sourceBefore: sha,
  sourceAfter: sha,
  sourceStable: true,
  exit: { code: 0 },
  cleanup: { mainExited: true, allObservedExited: true },
  externalRequests: 0,
  samples,
});
const result = (r, id) => otherWindows(r, sha).find((x) => x.id === id);

// E3 fixed native sidecar was not registered by this branch: valid zero disappeared
// and fieldLedger unconditionally deferred it. Unit: actual adapter/details/ledger,
// no runtime launch. Missing/forged pairs must remain visible nonnumeric gaps.
test('native reconstruction report accepts a verified pair including zero and retains gaps',async()=>{
 const rawRecord=JSON.stringify({schema:'pi-reconstruct-v1',session:'s',entry:'c',pid:123,turnIndex:1,trigger:'manual',startNs:'100',endNs:'100',status:'completed'});
 const valid={kind:'cindy-native-reconstruction-v1',engine:'pi',...JSON.parse(rawRecord),sid:'desktop',attemptId:'attempt',nativeUserEntry:'user',nativeRecordSha256:createHash('sha256').update(rawRecord).digest('hex'),rawRecord,durationMs:0};
 const adapted=adapt(valid,sha);
 assert.equal(adapted.rows.find(r=>r.id==='E3.reconstruct')?.data.median,0);
 assert.equal(adapted.rows[0].eligible,false);
 const wrapped={kind:'cindy-unified-performance',schemaVersion:1,protocolVersion:1,evidence:adapted.rows.map(r=>({...r,side:'baseline',eligible:true})),health:{side:'baseline'}};
 const replay=adapt(wrapped,sha);assert.equal(replay.rows[0]?.data.median,0);assert.equal(replay.rows[0].eligible,false);
 const state={runId:'fixture',requested:['E3'],scenarios:[{id:'native-reconstruction',metrics:['E3'],status:'collected'}]};
 const ledger=await fieldLedger({evidence:adapted.rows},state);
 assert.equal(ledger.fields.find(r=>r.id==='E3.reconstruct').status,'numeric');
 for(const bad of [{...valid,durationMs:1},{...valid,pid:999},{...valid,status:'missing-endpoints',durationMs:null},{...valid,rawRecord:'{'}]){
  assert.equal(adapt(bad,sha).rows.filter(r=>r.id==='E3.reconstruct').length,0);
  const detail=await detailsFor(bad,sha);
  assert.equal(detail[0]?.id,'E3.reconstruct');assert.equal(detail[0].state,'invalid');
  const roundtrip=await detailsFor({kind:'cindy-unified-performance',health:{side:'baseline'},observationDetails:detail.map(d=>({...d,side:'baseline'}))},sha);
  assert.equal(roundtrip[0]?.reason,detail[0].reason);
  const missing=await fieldLedger({evidence:[],observationDetails:detail},state);
  assert.equal(missing.fields.find(r=>r.id==='E3.reconstruct').status,'blocked');
  assert.equal(missing.fields.find(r=>r.id==='E3.reconstruct').rows.length,1);
 }
});

// Unit: native E3 identity must come from the current accepted physical transcript
// line and compaction parent chain, not a nearby summary or an arbitrary sidecar.
test('native reconstruction joins physical lines and rejects missing, duplicate or wrong-owner pairs',async()=>{
 const raw={schema:'pi-reconstruct-v1',session:'s',entry:'c',pid:123,turnIndex:1,trigger:'manual',startNs:'100',endNs:'200',status:'completed'};
 const assistant=JSON.stringify({id:'a',parentId:'u',type:'message',message:{role:'assistant'}});
 const history=[JSON.stringify({type:'session',id:'s'}),'',JSON.stringify({id:'u',type:'message',message:{role:'user'}}),assistant,JSON.stringify({id:'c',parentId:'a',type:'compaction'})].join('\n');
 const turns=[{native:{line:4,sha256:createHash('sha256').update(assistant).digest('hex')},acceptance:{sid:'desktop',attemptId:'attempt'}}];
 const join=(pair=raw,t=turns)=>joinReconstruction(history,JSON.stringify(pair),'c',t);
 assert.equal(validReconstruction(join()),true);assert.equal(join().durationMs,0.0001);
 for(const [pair,expected] of [[{...raw,session:'foreign'},'missing-endpoints'],[{...raw,endNs:'99'},'invalid-endpoints'],[{...raw,status:'failed'},'reconstruction-failed']])assert.equal(join(pair).status,expected);
 assert.equal(join(raw,[{...turns[0],native:{...turns[0].native,line:3}}]).status,'unbound-turn');
 assert.equal(join(raw,[...turns,...turns]).status,'unbound-turn');
 assert.equal(joinReconstruction(history,JSON.stringify(raw)+'\n'+JSON.stringify(raw),'c',turns).status,'ambiguous-instance');
 assert.equal(joinReconstruction(history,'{','c',turns).status,'invalid-records');
 const duplicatePrivate='{"session":"C:/private/secret",'+JSON.stringify(raw).slice(1);
 const duplicateResult=joinReconstruction(history,duplicatePrivate,'c',turns);
 assert.equal(duplicateResult.durationMs,null);assert(!JSON.stringify(duplicateResult).includes('private/secret'));
 for(const bad of [{...raw,prompt:'PRIVATE_PROMPT'}, {...raw,path:'C:/private/secret'}, {...raw,session:'C:/private/secret'}, {...raw,trigger:'PRIVATE_PROMPT'}, {...raw,status:'failed',prompt:'PRIVATE_PROMPT'}, {...raw,status:'failed'}]){
  const rejected=join(bad);
  assert.equal(rejected.durationMs,null);assert.equal(rejected.rawRecord,undefined);
  assert(!/PRIVATE_PROMPT|private\/secret/.test(JSON.stringify(rejected)));
  const forged={...join(),...bad,nativeRecordSha256:createHash('sha256').update(JSON.stringify(bad)).digest('hex'),rawRecord:JSON.stringify(bad)};
  assert.equal(validReconstruction(forged),false);
 }
 const dir=await mkdtemp(path.join(tmpdir(),'cindy-reconstruct-reader-'));
 try{
  const file=path.join(dir,'owned.jsonl');await writeFile(file,history);
  assert.equal((await reconstructionFor(file,'c',turns)).status,'missing-endpoints');
  await writeFile(file+'.reconstruct.ndjson',JSON.stringify(raw));assert.equal(validReconstruction(await reconstructionFor(file,'c',turns)),true);
  const handle=await open(file+'.reconstruct.ndjson','w');try{await handle.truncate(4*1024*1024+1);}finally{await handle.close();}
  assert.equal((await reconstructionFor(file,'c',turns)).status,'read-budget-exceeded');
  const controller=new AbortController();controller.abort(Error('test-cancelled'));await assert.rejects(reconstructionFor(file,'c',turns,{signal:controller.signal}),/test-cancelled/);
 }finally{await rm(dir,{recursive:true,force:true});}
});
test('an absent role, an empty inventory and an unmapped label have different validity', () => {
  const report = example([row(1, [main]), row(2, [main])]);
  assert.equal(result(report, 'H3.other').state, 'absent-at-samples');
  assert.equal(result(report, 'H3.other').data, null);
  for (const list of [[], [main, proc(2, 'Other', null, 0, 1)]]) {
    const broken = example([row(1, [main]), row(2, list)]);
    assert.equal(result(broken, 'H3.other').state, 'invalid');
    assert.equal(result(broken, 'H3.other').validInventories, 1);
    assert(!adapt(broken, sha).rows.some((r) => r.id.endsWith('.other')));
  }
});
test('numeric zero is a reading only with a positively typed and identified process', () => {
  const p = proc(2, 'Zygote', 'other', 5, 1048576);
  const report = example([row(1, [main, p]), row(2, [main, p])]);
  assert.equal(result(report, 'H2.other').data.median, 0);
  assert.equal(result(report, 'H3.other').data.median, 1);
  assert.equal(result(report, 'H4.other').data.median, 0);
  assert.equal(result(report, 'H4.other').state, 'measured');
  const mixed = example([...report.samples, row(3, [])]);
  assert.equal(result(mixed, 'H2.other').state, 'partial');
  const reborn = example([row(1, [main, p]), row(2, [main, { ...p, createdAt: 9999 }])]);
  assert.equal(result(reborn, 'H4.other').state, 'invalid');
  const changed = example([row(1, [main, p]), row(2, [main, { ...p, workingSetBytes: 0 }])]);
  assert.equal(result(changed, 'H4.other').data.median, -1);
});
test('a Desktop snapshot requires a complete inventory; retained membership alone cannot establish PID growth', () => {
  const sample = (at, type) => ({
    at,
    resourceQuality: { status: 'sampled', droppedProcesses: 0 },
    processes: [{ pid: 1, type, createdAt: 10, cpu: 0, memoryKB: 8 }],
  });
  const raw = {
    version: 1,
    mode: 'performance',
    samples: [sample(1, 'Zygote'), sample(2, 'Zygote')],
  };
  assert.deepEqual(desktopOtherCoverage(raw).growth, [0]);
  delete raw.samples[1].processes[0].createdAt;
  assert.deepEqual(desktopOtherCoverage(raw).growth, []);
  raw.samples[1].resourceQuality.droppedProcesses = 1;
  assert.equal(desktopOtherCoverage(raw).valid, 1);
  assert.equal(desktopOtherCoverage({ samples: [sample(1, 'Other')] }).valid, 0);
});
test('details from a report stay separate from scalar data and cannot disclose arbitrary type labels', async () => {
  const detail = result(example([row(1, [main])]), 'H3.other');
  const wrapped = {
    kind: 'cindy-unified-performance',
    health: { side: 'baseline' },
    observationDetails: [
      { ...detail, side: 'baseline' },
      { ...detail, side: 'candidate' },
    ],
  };
  assert.deepEqual(
    (await detailsFor(wrapped, sha, 'unused')).map((x) => x.state),
    ['absent-at-samples'],
  );
  wrapped.observationDetails[0].nativeTypes = ['untrusted'];
  assert.deepEqual(await detailsFor(wrapped, sha, 'unused'), []);
});
