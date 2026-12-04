import { mkdir,writeFile,readFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { collectionEnvironment } from './collection-handoff.mjs';
import { withDelivery } from './suite-deliveries.mjs';

/** Controlled actual recorder/export entry through ordinary execute -> finishRun. No account/UI/suite lock. */
export async function collectionControl(out,execute,{crash=false}={}){
  const root=fileURLToPath(new URL('../../../../',import.meta.url));
  const scene={id:'collection-runtime-control',family:'collection',metrics:[],scope:'source production recorder; isolated Node child; not packaged client',dependencies:[]};
  return execute({scenes:[scene],requested:[],unselected:[]},{out},async(s,ctx,slot)=>{
    const scratch=path.join(ctx.out,'.control');await mkdir(scratch);
    const script=path.join(scratch,'runtime.mjs');
    const module=name=>JSON.stringify(new URL('../../src/main/performance-trace/'+name,import.meta.url).href);
    await writeFile(script,`import {startCollectionRecorder} from ${module('collection-recorder.ts')};
import {exportCollectionWindow} from ${module('collection-export.ts')};
import {setCollectionSink,observeCollection,metric,collectionRunContext} from ${module('collection-context.ts')};
import {mkdir,writeFile} from 'node:fs/promises';import path from 'node:path';import {randomUUID} from 'node:crypto';
const directory=process.env.CINDY_PERFORMANCE_SOURCE_DIR;await mkdir(directory,{recursive:true});
const identity=collectionRunContext(),recorder=startCollectionRecorder({directory,instance:randomUUID(),...identity});
await writeFile(path.join(directory,'collector-manifest.json'),JSON.stringify({schemaVersion:'collection-v1',collectorId:'source-control',...identity,packageIncluded:false,platform:process.platform,capabilities:[{capability:'D01',supported:true},{capability:'D15',supported:true}]}));
setCollectionSink(recorder.emit);
const before=process.memoryUsage();const allocation=Buffer.alloc(8*1024*1024,1);
observeCollection('control.memory','D01',[metric('rssBytes',process.memoryUsage().rss,'bytes'),metric('externalBytes',process.memoryUsage().external,'bytes')],{controlledNativeBytes:allocation.length});
observeCollection('control.complete','D15',[],{state:'completed',scope:'isolated-production-recorder'});
${crash?"const deadline=performance.now()+1000;while(recorder.stats().pending && performance.now()<deadline)await new Promise(setImmediate);process.exit(7);":''}
setCollectionSink(undefined);const closed=await recorder.close();
await exportCollectionWindow(directory,process.env.CINDY_PERFORMANCE_DELIVERY_DIR,{...identity,...closed,rendererDrained:true,...recorder.stats()});
`,{flag:'wx'});
    await withDelivery({root:ctx.out,runId:ctx.runId,sceneId:s.id,kind:'process'},async()=>{
      const env=collectionEnvironment({...ctx,collectionRequired:true},s.id);
      const code=await new Promise((resolve,reject)=>{const child=spawn(process.execPath,['--import',new URL('../../../../node_modules/tsx/dist/loader.mjs',import.meta.url).href,script,scratch],{cwd:root,windowsHide:true,env:{...process.env,...env},stdio:['ignore','pipe','pipe']});
        let output='';child.stdout.on('data',b=>{output+=b;});child.stderr.on('data',b=>{output+=b;});
        child.once('spawn',()=>{slot.executed=true;slot.pids=[child.pid];});child.once('error',reject);child.once('close',async code=>{await writeFile(path.join(scratch,'runtime.log'),output);resolve(code);});});
      if(code!==0)throw Error('Controlled recorder failed; inspect .control/runtime.log');
    });
    return {files:[],acceptance:{kind:'functional-contract',scope:s.scope,checks:1}};
  });
}
