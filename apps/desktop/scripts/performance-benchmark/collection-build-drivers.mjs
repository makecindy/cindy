import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {access,mkdir,writeFile,cp} from 'node:fs/promises';
import {observeBuild} from './build-observation.mjs';
import {createRequire} from 'node:module';
const require=createRequire(new URL('../../package.json',import.meta.url));
const repo=fileURLToPath(new URL('../../../../',import.meta.url));
export function classifyBuildRun(run,expectedCancellation=false){
  if(run.reason)return {status:'failed',reason:run.reason};
  if(expectedCancellation)return run.cancelRequested===true&&(!!run.signal||(Number.isInteger(run.code)&&run.code!==0))
    ?{status:'expected-cancelled',scope:'root process only; descendant state in post-exit observations'}:{status:'failed',reason:'expected-cancellation-not-observed'};
  return run.code===0&&!run.signal&&!run.cancelRequested?{status:'succeeded'}:{status:'failed',reason:run.cancelRequested?'unexpected-cancellation':'nonzero-or-signalled-exit'};
}
/** Explicit build driver: package/make really enters Forge; never publishes. */
export async function buildDriverPlan({driver='forge-package',cancelAfterMs=1500,tailMs=5000}={}){
  if(!['forge-package','forge-make','forge-cancel','forge-restart','swift','native-menubar'].includes(driver))throw Error('Unknown build driver');
  if(driver==='swift'||driver==='native-menubar')return {driver,supported:process.platform==='darwin',missingReason:process.platform==='darwin'?null:'swift-native-menubar-requires-macOS-toolchain',prerequisites:['macOS14+','installed Swift compiler and desktop dependencies'],scope:'actual MacMenubarNativeHost prepare/publish/open/suspend'};
  const script=fileURLToPath(new URL('./collection-forge-command.mjs',import.meta.url));await access(script);
  if(!Number.isFinite(cancelAfterMs)||cancelAfterMs<100||cancelAfterMs>60000||!Number.isFinite(tailMs)||tailMs<0||tailMs>30000)throw Error('Invalid bounded build window');
  return {driver,supported:true,command:process.execPath,args:[script,driver==='forge-make'?'make':'package'],cwd:path.join(repo,'apps/desktop'),cancelAfterMs,tailMs,
    prerequisites:['installed workspace/native build dependencies','exclusive local build output window; no global suite lock is taken'],scope:'actual Forge command; may modify build outputs; no publish/signing submission'};
}
export async function runBuildDriver({out,...config}){
  const plan=await buildDriverPlan(config);await mkdir(out,{recursive:false});
  await writeFile(path.join(out,'plan.json'),JSON.stringify(plan,null,2));
  if(!plan.supported)return {blocked:plan.missingReason,exitCode:2};
  if(plan.driver==='swift'||plan.driver==='native-menubar'){
    const appDirectory=path.join(out,'native-app');await mkdir(appDirectory);
    await writeFile(path.join(appDirectory,'package.json'),JSON.stringify({name:'cindy-collection-native-driver',version:'0.0.0',main:'main.cjs'}));
    await cp(path.join(repo,'apps/desktop/native/menubar'),path.join(appDirectory,'native/menubar'),{recursive:true,errorOnExist:true,force:false});
    const script=path.join(appDirectory,'main.cjs');
    await require('esbuild').build({entryPoints:[fileURLToPath(new URL('./collection-menubar-control.ts',import.meta.url))],outfile:script,bundle:true,platform:'node',format:'cjs',external:['electron'],define:{'import.meta.env':'{}'}});
    const run=await observeBuild({command:require('electron'),args:[appDirectory,out],cwd:path.join(repo,'apps/desktop'),out:path.join(out,'build'),tool:'native-menubar-swift',afterExitMs:5000});
    const acceptance=classifyBuildRun(run);await writeFile(path.join(out,'result.json'),JSON.stringify({run,acceptance},null,2));return {run,acceptance,exitCode:acceptance.status==='failed'?1:0};
  }
  const runs=[];
  for(let i=0;i<(plan.driver==='forge-restart'?2:1);i++){
    const abort=new AbortController();const cancel=plan.driver==='forge-cancel'||(plan.driver==='forge-restart'&&i===0);
    const timer=cancel?setTimeout(()=>abort.abort(),plan.cancelAfterMs):null;
    try{const run=await observeBuild({...plan,out:path.join(out,'run-'+i),tool:plan.driver,signal:abort.signal,afterExitMs:plan.tailMs});runs.push({...run,expectedCancellation:cancel,acceptance:classifyBuildRun(run,cancel)});}
    finally{clearTimeout(timer);}
  }
  await writeFile(path.join(out,'result.json'),JSON.stringify({plan,runs,scope:'cancellation observes surviving descendants; does not claim confirmed whole-tree termination'},null,2));
  return {runs,exitCode:runs.some(r=>r.acceptance.status==='failed')?1:0};
}
