/** Isolated Electron fixture + genuine production file DBWorker; not full Desktop bootstrap. */
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {createRequire} from 'node:module';
import {mkdir,readFile,writeFile,cp,readdir,realpath} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {build} from 'esbuild';
import {launch} from './resource-stability.mjs';
const repo=path.resolve(fileURLToPath(new URL('../../../..',import.meta.url)));
const require=createRequire(import.meta.url);
const [outArg,bundleArg]=process.argv.slice(2);assert(outArg&&bundleArg,'Expected NEW_DIRECTORY EXISTING_SYNTHETIC_UI_BUNDLE');
const out=path.resolve(outArg),raw=path.resolve(repo,'../../outputs/cindy-performance-benchmark');
function contains(parent,file){const rel=path.relative(parent,file);return rel&&!rel.startsWith('..')&&!path.isAbsolute(rel);}
assert(contains(raw,out));const oldBundle=await realpath(bundleArg);assert(contains(raw,oldBundle));
await mkdir(out);const runtime=path.join(out,'runtime');await mkdir(runtime);const bundle=path.join(runtime,'bundle');
await cp(oldBundle,bundle,{recursive:true,errorOnExist:true,force:false});
async function bundleFiles(dir){const list=[];for(const e of await readdir(dir,{withFileTypes:true})){assert(!e.isSymbolicLink());const f=path.join(dir,e.name);if(e.isDirectory())list.push(...await bundleFiles(f));else list.push(f);}return list;}
const sha=b=>createHash('sha256').update(b).digest('hex');const hash=async f=>sha(await readFile(f));
const report={schema:'cindy-file-worker-resource-fixture',scope:'isolated Electron Main/Renderer + production WorkerThreadTransport/file dbWorker; no complete Desktop bootstrap',passed:false,samples:[],queries:{attempted:0,completed:0,failed:0},modelRequests:0,workerMemoryScope:'same Main PID; working set not independently attributable',dbPath:':memory:'};
const adapter=path.join(runtime,'adapter.cjs'),worker=path.join(runtime,'dbWorker.cjs');const production='apps/desktop/src/main/localDb/';
const external=['electron','sqlite-vec','drizzle-orm/better-sqlite3'];
const absoluteNative={name:'native-absolute-entry',setup(b){b.onResolve({filter:/^better-sqlite3$/},()=>({path:require.resolve('better-sqlite3'),external:true}));}};
const options={bundle:true,platform:'node',format:'cjs',logLevel:'silent',metafile:true,external,plugins:[absoluteNative],define:{'import.meta.url':'__observationModuleUrl'},banner:{js:'const __observationModuleUrl=require("node:url").pathToFileURL(__filename).href;'}};
let app,page,cdp,inputFiles=[];
async function fingerprints(){return Object.fromEntries(await Promise.all(inputFiles.map(async f=>[f,await hash(f)])));}
async function bounded(promise,label){let timer;try{return await Promise.race([promise,new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error('timeout-'+label)),10000);})]);}finally{clearTimeout(timer);}}
async function sample(phase){
 const main=await bounded(app.evaluate(async({app,BrowserWindow})=>{
  const state=globalThis.__cindyWorkerObservation;const win=BrowserWindow.getAllWindows()[0];if(!win||win.isVisible()||win.isFocused())throw new Error('window-isolation-lost');
  const rendererPid=win.webContents.getOSProcessId();const metrics=app.getAppMetrics();const w=state?.worker;
  const publicRead=state ? await state.transport.sampleWorkerResources() : null;
  const publicObservation=publicRead ? { data:publicRead.data,current:publicRead.isCurrent() } : null;
  let cpu=null,heap=null;if(w&&w.threadId>0){if(typeof w.cpuUsage==='function')cpu=await w.cpuUsage();if(typeof w.getHeapStatistics==='function')heap=await w.getHeapStatistics();}
  return {mainPid:process.pid,rendererPid,publicObservation,versions:{electron:process.versions.electron,node:process.versions.node},processes:metrics.filter(m=>m.pid===process.pid||m.pid===rendererPid).map(m=>({role:m.pid===process.pid?'main':'renderer',pid:m.pid,createdAt:m.creationTime,cpuSeconds:m.cpu.cumulativeCPUUsage,workingSetKB:m.memory?.workingSetSize??null})),mainHeap:process.memoryUsage(),worker:w?{status:w.threadId>0?'present':'exited',pid:process.pid,nodeThreadId:w.threadId,originalThreadId:state.threadId,exitObserved:state.exitObserved,workingSetKB:null,sharedWorkingSetWithPid:process.pid,cpu:cpu?{source:'worker.cpuUsage microseconds',userMicroseconds:cpu.user,systemMicroseconds:cpu.system,totalSeconds:(cpu.user+cpu.system)/1000000}:null,heap:heap?{source:'worker.getHeapStatistics',usedBytes:heap.used_heap_size,totalBytes:heap.total_heap_size}:null,eventLoopUtilization:w.threadId>0?w.performance.eventLoopUtilization():null}:{status:'not-present',pid:null,nodeThreadId:null,workingSetKB:null,cpu:null,heap:null}};
 }),phase);
 const heap=await cdp.send('Runtime.getHeapUsage');report.samples.push({phase,...main,rendererHeap:{usedBytes:heap.usedSize,totalBytes:heap.totalSize}});
 await writeFile(path.join(out,'resources-'+phase+'.json'),JSON.stringify(report.samples.at(-1),null,2)+'\n',{flag:'wx'});
}
try{
 const a=await build({...options,stdin:{contents:`export { WorkerThreadTransport } from ${JSON.stringify(path.join(repo,production,'client/WorkerThreadTransport.ts'))}; export { resolveBetterSqliteNativeBinding } from ${JSON.stringify(path.join(repo,production,'betterSqliteFactory.ts'))};`,resolveDir:repo,sourcefile:'synthetic-worker-adapter.ts',loader:'ts'},outfile:adapter});
 const b=await build({...options,entryPoints:[path.join(repo,production,'worker/dbWorker.ts')],outfile:worker});
 inputFiles=[...new Set([...Object.keys(a.metafile.inputs),...Object.keys(b.metafile.inputs)].filter(f=>!f.includes('synthetic-worker-adapter')).map(f=>path.resolve(repo,f)))];
 inputFiles.push(fileURLToPath(import.meta.url),...await bundleFiles(bundle));report.uiBundleOrigin=oldBundle;report.sourceBefore=await fingerprints();report.build={adapterSha256:await hash(adapter),workerSha256:await hash(worker),inputs:inputFiles.length};
 app=await launch(bundle,runtime);report.launcherPid=app.process().pid;
 const identity=await app.evaluate(({app})=>({pid:process.pid,userData:app.getPath('userData'),execPath:process.execPath}));
 assert.equal(await realpath(identity.userData),await realpath(path.join(runtime,'profile')));report.mainPid=identity.pid;report.mainIdentity=identity;
 page=await app.firstWindow({timeout:15000});await page.goto('http://cindy-ui.test/soak.html');await page.waitForFunction(()=>window.__uiPage?.ready&&window.__companionPerformance);cdp=await page.context().newCDPSession(page);
 await sample('before-worker');
 report.workerStart=await app.evaluate(async(_,args)=>{
  const {WorkerThreadTransport,resolveBetterSqliteNativeBinding}=process.mainModule.require(args.adapter);
  const binding=resolveBetterSqliteNativeBinding({},process.versions,{roots:[args.repo]});
  const transport=new WorkerThreadTransport({workerScriptPath:args.worker,dbPath:':memory:',betterSqliteModulePath:args.sqliteModule,...(binding?{nativeBinding:binding}:{}),rpcTimeoutMs:5000});
  const worker=Reflect.get(transport,'worker');if(!worker||worker.threadId<1)throw new Error('production-worker-not-created');
  const state={transport,worker,threadId:worker.threadId,exitObserved:false};globalThis.__cindyWorkerObservation=state;worker.once('exit',()=>{state.exitObserved=true;});
  const reply=await transport.send('query',{sql:'SELECT 42 AS marker'});if(reply?.[0]?.marker!==42)throw new Error('production-worker-query-mismatch');
  return {pid:process.pid,nodeThreadId:worker.threadId,fileWorker:true,workerScriptPath:args.worker,binding:binding??null,sqliteModule:args.sqliteModule,queryReplyVerified:true};
 },{adapter,worker,repo,sqliteModule:require.resolve('better-sqlite3')});
 if(report.workerStart.binding)report.nativeBindingSha256=await hash(report.workerStart.binding);
 await sample('worker-ready');
 for(let i=0;i<10;i++){report.queries.attempted++;try{const marker=await app.evaluate(async(_,n)=>{const rows=await globalThis.__cindyWorkerObservation.transport.send('query',{sql:'SELECT ? AS marker',params:[n]});return rows[0]?.marker;},i);assert.equal(marker,i);report.queries.completed++;}catch(e){report.queries.failed++;throw e;}}
 await sample('after-queries');
 await app.evaluate(async()=>{await globalThis.__cindyWorkerObservation.transport.close();});await sample('worker-closed');
 assert.equal(report.samples.at(-1).worker.status,'exited');assert.equal(report.samples.at(-1).worker.exitObserved,true);
 const ids=report.samples.filter(s=>s.worker.status==='present').map(s=>s.worker.nodeThreadId);assert(ids.length>=2&&new Set(ids).size===1);
 for(const sample of report.samples.filter(s=>s.worker.status==='present')){
  assert(sample.publicObservation.current);assert.equal(sample.publicObservation.data.threadId,report.workerStart.nodeThreadId);
  assert.equal(sample.publicObservation.data.workingSetBytes,null);
  assert(!JSON.stringify(sample.publicObservation).includes('userId'));
 }
 assert.equal(report.samples.at(-1).publicObservation.data.status,'unknown');assert(report.samples.every(s=>s.mainPid===report.mainPid));report.passed=true;
}catch(error){report.error={name:error.name,message:error.message};}
finally{
 if(app){await app.evaluate(async()=>{await globalThis.__cindyWorkerObservation?.transport.close();}).catch(()=>{});await app.close().then(()=>{report.closed=true;},()=>{report.closed=false;});}
 if(report.mainPid){const deadline=performance.now()+5000;const exited=()=>{try{process.kill(report.mainPid,0);return false;}catch(e){return e.code==='ESRCH';}};while(!exited()&&performance.now()<deadline)await new Promise(r=>setTimeout(r,25));report.mainExited=exited();}
 report.launcherExited=report.launcherPid?(()=>{try{process.kill(report.launcherPid,0);return false;}catch(e){return e.code==='ESRCH';}})():null;
 if(inputFiles.length){report.sourceAfter=await fingerprints();report.sourcesStable=JSON.stringify(report.sourceBefore)===JSON.stringify(report.sourceAfter);}
 report.passed=report.passed&&report.closed&&report.mainExited&&report.sourcesStable;
 await writeFile(path.join(out,'report.json'),JSON.stringify(report,null,2)+'\n',{flag:'wx'});
}
console.log(JSON.stringify({passed:report.passed,error:report.error,queries:report.queries,closed:report.closed,mainExited:report.mainExited}));if(!report.passed)process.exitCode=1;
