import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { summarizeHeadlessReport } from './metrics.mjs';
import { withDelivery, publishFile } from './suite-deliveries.mjs';
import { longScrollHeapFields } from './long-scroll-heap-proof.mjs';

const sha=value=>createHash('sha256').update(value).digest('hex');
const runId='heap-proof-test', sceneId='long-scroll', adapter='performance-summary-v1';
const fields=['H3.heap','H4.heapGrowth'];
async function fixture(t,{count=3,changeReport,changeManifest,warmups=1}={}) {
  const root=await mkdtemp(path.join(os.tmpdir(),'long-scroll-proof-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const dir=path.join(root,sceneId);
  await mkdir(dir);
  const samples=[], rows=[];
  const workload={messages:60,scrollSteps:2};
  const save=(file,value)=>writeFile(file,JSON.stringify(value));
  await withDelivery({root,sceneId,runId},async call=>{
    await save(path.join(root,'run.json'),{schema:'cindy-suite-run-v1',runId,scenarios:[{id:sceneId,deliveryCalls:[call.id]}]});
    for(let n=1;n<=count;n++) {
      const sub=sceneId+'-'+n, dest=path.join(dir,sub);
      await mkdir(dest);
      samples.push({scenario:sceneId,run:n,path:sub});
      const manifest={scenario:sceneId,scope:'fixture-renderer',mode:'headless-fixture',
        cacheState:'fresh-context-after-discarded-warmup',revision:'a'.repeat(40),dirtyFingerprint:'b'.repeat(64),
        arch:'x64',platform:'win32',hardwareId:'test',runtimeVersion:'152',
        viewport:{width:1000,height:700},workloadId:'message-component-v1-'+sha(JSON.stringify(workload)).slice(0,16)};
      const report={kind:'cindy-headless-performance-report',version:1,mode:'headless-fixture',headless:true,
        documentVisible:true,partial:false,errors:0,networkBlockedRequests:0,durationMs:5,
        workload,operationDurationsMs:[2,3],domNodeCounts:[30],frameIntervalsMs:[16],longTaskDurationsMs:[],
        longTaskSupported:true,heapSamples:[{at:10*n,usedJSHeapSize:2097152+n},{at:10*n+5,usedJSHeapSize:1048576+n}]};
      changeManifest?.(manifest,n);
      changeReport?.(report,n);
      const summary=summarizeHeadlessReport(report,manifest,{sha256:sha(JSON.stringify(report))});
      const file=path.join(dest,'summary.json');
      await save(file,summary);
      await save(path.join(dest,'manifest.json'),manifest);
      await save(path.join(dest,'report.json'),report);
      await publishFile(call,dir,file);
      rows.push({file,raw:summary,sha256:sha(JSON.stringify(summary)),sceneId,runId,adapter});
    }
  });
  await save(path.join(dir,'index.json'),{schemaVersion:1,mode:'headless-fixture',scope:'fixture-renderer',
    status:'passed',samples,warmups,cleanup:{browserClosed:true},errors:[]});
  return rows;
}

test('three registered long-scroll reports prove their headless JS heap distributions including negative growth',async t=>{
  for(const row of await fixture(t)) {
    assert.equal(row.raw.metrics['headless.heapGrowthMiB'].median,-1);
    assert.deepEqual(await longScrollHeapFields(row),fields);
  }
});
test('a foreign descriptor, run, adapter, SHA or altered peer report cannot grant either field',async t=>{
  const rows=await fixture(t);
  for (const change of [{sha256:'0'.repeat(64)},{runId:'other'},{adapter:'account-ui'},{sceneId:'package-reply'},
    {file:rows[1].file},{raw:{...rows[0].raw,source:{mode:'other'}}}]) {
    assert.deepEqual(await longScrollHeapFields({...rows[0],...change}),[]);
  }
  const file=path.join(path.dirname(rows[2].file),'report.json');
  await writeFile(file,'{}');
  assert.deepEqual(await longScrollHeapFields(rows[0]),[]);
});
for(const [label,opts] of [
  ['one formal window',{count:1}],
  ['no discarded warm-up',{warmups:0}],
  ['missing JS heap endpoint in another formal window',{changeReport:(r,n)=>{if(n===2)r.heapSamples.pop();}}],
  ['repeated timestamps',{changeReport:(r,n)=>{if(n===2)r.heapSamples[1].at=r.heapSamples[0].at;}}],
  ['a second digest of an overlapping window',{changeReport:(r,n)=>{if(n===2)for(const p of r.heapSamples)p.at-=10;}}],
  ['same index with changed hardware',{changeManifest:(m,n)=>{if(n===3)m.hardwareId='other';}}],
]) test(label+' rejects the three-window proof',async t=>{
  const [row]=await fixture(t,opts);
  assert.deepEqual(await longScrollHeapFields(row),[]);
});
