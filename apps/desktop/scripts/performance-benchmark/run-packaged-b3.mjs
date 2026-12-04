import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readPackageIdentity } from './startup-package-identity.mjs';
import { readCandidateBuild, runPackagedScene } from './suite-package.mjs';

const script=fileURLToPath(import.meta.url);
const root=path.resolve(path.dirname(script),'../../../..');
const args=Object.fromEntries(process.argv.slice(2).map((x,i,a)=>x.startsWith('--')&&a[i+1]&&!a[i+1].startsWith('--')?[x.slice(2),a[i+1]]:[]).filter(x=>x.length));
const engine=args.engine, outcome=args.outcome, out=args.out, buildFile=args.build;
assert(['codex','pi','claude-code'].includes(engine));
assert(['success','failure','cancel'].includes(outcome));
assert(path.isAbsolute(out)&&path.isAbsolute(buildFile));
const b=JSON.parse(await readFile(buildFile));
const pkg=b.packageDir;
const identity=await readPackageIdentity(pkg);
const candidateBuild=await readCandidateBuild(pkg,buildFile,identity);
await mkdir(out);
const runId=randomUUID();
const ctx={out,package:pkg,'package-build':buildFile,candidateBuild,packageIdentity:identity,
  packageDriver:path.join(root,'apps/desktop/scripts/performance-benchmark/packaged-ui-driver.mjs'),runId,b3Probe:true,b3Engine:engine};
const slot={id:'package-reply',executed:false,pids:[]};
let result;
try{
  result=await runPackagedScene({id:'package-reply'},ctx,slot,async (argv)=>{
    const child=spawn(process.execPath,argv,{cwd:root,env:{...process.env,CINDY_B3_ENGINE:engine,CINDY_B3_OUTCOME:outcome},
      windowsHide:true,stdio:['ignore','pipe','pipe']});
    const chunks=[];for(const [stream,name] of [[child.stdout,'stdout'],[child.stderr,'stderr']])
      stream.on('data',b=>chunks.push({name,body:b.toString('utf8')}));
    const code=await new Promise((resolve,reject)=>{child.once('error',reject);child.once('exit',resolve)});
    await writeFile(path.join(out,'collector-log.json'),JSON.stringify({code,chunks},null,2)+'\n',{flag:'wx'});
    if(code!==0)throw Error('B3 collector rejected: '+code);
  });
  await writeFile(path.join(out,'run.json'),JSON.stringify({runId,engine,outcome,status:'accepted',slot,files:result.files},null,2)+'\n',{flag:'wx'});
}catch(e){
  await writeFile(path.join(out,'run.json'),JSON.stringify({runId,engine,outcome,status:'rejected',slot,reason:e.message},null,2)+'\n',{flag:'wx'});
  process.exitCode=1;
}
