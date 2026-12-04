import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {lstat,mkdir,readFile,readdir,writeFile} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {verify} from './verify-s1-owned-lazy.mjs';

const [batch,...rest]=process.argv.slice(2);
assert(rest.length===0 && /^s1-lazy-[a-z0-9-]{1,32}$/.test(batch));
const here=path.dirname(fileURLToPath(import.meta.url));
const root=path.resolve(here,'../../../..');
const evidence=path.resolve(root,'../../outputs/cindy-performance-benchmark');
const dest=path.join(evidence,batch);
await mkdir(dest);
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const save=(key,obj)=>writeFile(path.join(dest,key+'.json'),JSON.stringify(obj,null,2)+'\n',{flag:'wx'});
const roles=['warmup','sample1','sample2','sample3'];
const result={batch,roles,conditions:{profile:'fresh',mock:true,osCache:'uncontrolled',hardware:'local-anonymous'},
  rows:[],status:'partial',summary:null};
for(const role of roles){
  try {
    await lstat(path.join(evidence,batch+'-'+role));
    throw Error('pre-existing sample directory');
  } catch(error){if(error.code!=='ENOENT') throw error;}
}
await save('plan',{batch,roles});
try{
  for(const role of roles){
    const name=batch+'-'+role;
    const child=spawnSync(process.execPath,[path.join(here,'s1-owned-lazy.mjs'),name],{
      cwd:root,windowsHide:true,stdio:['ignore','ignore','inherit']});
    const row={role,name,exit:child.status,accepted:false};
    result.rows.push(row);
    const dir=path.join(evidence,name);
    try{
      const files=['report.json','lazy-receipt.json','lazy-trace.json','lazy-otel.json'];
      const [parent,childReceipt,raw,otel]=await Promise.all(files.map(f=>readFile(path.join(dir,f))));
      const startup=JSON.parse(parent);
      const receipt=JSON.parse(childReceipt);
      row.parentSha=sha(parent);
      row.receiptSha=sha(childReceipt);
      row.reasons=startup.reasons;
      row.functional=verify(startup,receipt,raw,otel);
      assert(child.status===0 && startup.eligible && startup.sourceFingerprint.stable);
      const buildDir=path.join(root,'apps/desktop/.vite/build');
      const artifacts=(await readdir(buildDir)).filter(f=>/^(bootstrap-electron-[\w-]+|preload|index|dbWorker)\.js$/.test(f)).sort();
      assert(artifacts.includes('preload.js') && artifacts.includes('index.js') && artifacts.includes('dbWorker.js') && artifacts.some(f=>f.startsWith('bootstrap-electron-')));
      row.build={};
      for(const f of artifacts) row.build[f]=sha(await readFile(path.join(buildDir,f)));
      row.revision=startup.conditions.revision;
      row.source=startup.sourceFingerprint.beforeDigest;
      row.profile=startup.sandbox;
      row.pid=receipt.pid;
      row.created=receipt.processCreatedAtEpochMs;
      row.recording=receipt.reportId;
      row.metrics={startup:startup.metrics,packageInspectionMs:receipt.A2.inspectInvokeMs,
        modelDirectoryMs:receipt.A4.rendererInvokeMs,
        bridgeListenMs:startup.phases['mcp-local-http-bridge-listen']?.durationMs??null};
      if(result.rows.length>1){
        const first=result.rows[0];
        assert.equal(row.revision,first.revision);
        assert.equal(row.source,first.source);
        assert.deepEqual(row.build,first.build);
        for(const prior of result.rows.slice(0,-1)){
          assert(prior.profile!==row.profile && prior.recording!==row.recording);
          assert(prior.pid!==row.pid || prior.created!==row.created);
        }
      }
      row.accepted=true;
    } finally {await save(role,row);}
  }
  const measured=result.rows.slice(1);
  const stats=values=>{
    if(!values.every(v=>Number.isFinite(v)&&v>=0)) return null;
    const [min,median,max]=values.sort((a,b)=>a-b);
    return {min,median,max};
  };
  result.summary={};
  for(const key of ['packageInspectionMs','modelDirectoryMs','bridgeListenMs']){
    result.summary[key]=stats(measured.map(r=>r.metrics[key]));
  }
  result.status='complete';
} finally {
  await save('index',result);
  console.log(result.status,dest);
}
