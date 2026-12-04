import assert from 'node:assert/strict';
import {mkdtemp, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {measurementPartitions} from './collection-measurement-partitions.mjs';

const point=(value, time, line)=>({value,monotonicMs:time,file:'sample.jsonl',line});
function row(name, ref) {
  return {name, samples:1,missing:0,errorSamples:0,attributedSamples:1,
    first:ref,last:ref,min:ref,max:ref,examples:[ref]};
}
test('restores one exact series across hot-map flushes and retains rounded-out original scope keys', async t=>{
  const dir=await mkdtemp(path.join(tmpdir(),'cindy-aggregate-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const p=measurementPartitions(dir,2,2);
  const first=point(3,40,1),earlier=point(7,15,3),latest=point(1,50,4);
  assert.equal(await p.spill(new Map([['a',row('a',first)],['b',row('b',first)]])),true);
  assert.equal(await p.spill(new Map([['c',row('c',first)],['a',row('a',earlier)]])),true);
  const result=await p.finish(new Map([['a',row('a',latest)]]));
  assert.equal(result.length,3);
  assert.deepEqual(result.find(r=>r.name==='a'),{name:'a',samples:3,missing:0,errorSamples:0,attributedSamples:3,
    first:earlier,last:latest,min:latest,max:earlier,examples:[first,earlier]});
  assert.equal(p.cost.omittedMeasurements,0); assert.equal(p.cost.bytesRead,p.cost.bytesWritten);
  assert.equal((await readFile(path.join(dir,p.cost.parts[0].file))).length,p.cost.parts[0].bytes);
});
test('disk and presentation caps remain finite and expose unretained measurements',async t=>{
  const dir=await mkdtemp(path.join(tmpdir(),'cindy-aggregate-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const map=n=>new Map([[String(n),row(String(n),point(n,n,n))]]);
  const tiny=measurementPartitions(dir,1,2,1);
  assert.equal(await tiny.spill(map(1)),false); assert.equal(tiny.cost.parts.length,0);
  const p=measurementPartitions(dir,1,2);
  for(let i=0;i<4;i++)assert.equal(await p.spill(map(i)),true);
  assert.equal((await p.finish(map(4))).length,p.cost.maxReportSeries);
  assert.equal(p.cost.omittedMeasurements,1);
});
