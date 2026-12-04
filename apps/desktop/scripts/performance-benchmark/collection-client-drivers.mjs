import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {readFile,mkdir,writeFile} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {runUi} from './real-usage/candidate-ui.mjs';
import {withCollectionWindow} from './collection-window.mjs';
import {saveDeliveredJson} from './suite-deliveries.mjs';
import {readTestProfile} from './suite-test-profile.mjs';
import {validateCollectionRetention} from './real-usage/workload-config.mjs';
import {withCollectionConfiguration} from './collection-handoff.mjs';
import {resolveLaunchPolicy} from './physical-collection-config.mjs';
const repo=fileURLToPath(new URL('../../../../',import.meta.url));
export const clientDrivers=['blank-input','messages','buddy-preview','task-create','memory','lifecycle','settings-prewarm','menubar','cancel'];
// Client scenes have their own copied suite context and are not accountRun
// scenes. They must release the owned client before execute finalizes delivery.
export async function withClientCleanup(ctx,action){
  let failure;
  try{return await action();}catch(error){failure=error;throw error;}
  finally{
    if(ctx.closeAccount){
      try{await ctx.closeAccount();ctx.clientOptions=null;ctx.closeAccount=null;}
      catch(error){if(failure)throw new AggregateError([failure,error],'Client action and owned cleanup failed');throw error;}
    }
  }
}
export async function clientDriverPlan(config={}){
  const allowed=new Set(['drivers','cycles','messageRows','sessionCount','privateMemoryDiagnostics','memoryRecoveryMs','memoryPayloadCharacters','manifest','profileSource','collectionRetention','collectionConfig','collectionEnabled','providerRunAuthorized','engine']);
  if(!config||typeof config!=='object'||Array.isArray(config))throw Error('Client config must be an object');
  for(const key of Object.keys(config))if(!allowed.has(key))throw Error('Unknown client config key: '+key);
  if(config.collectionEnabled!==undefined&&typeof config.collectionEnabled!=='boolean')throw Error('collectionEnabled must be boolean');
  if(config.collectionConfig!==undefined&&(!config.collectionConfig||typeof config.collectionConfig!=='object'||Array.isArray(config.collectionConfig)))throw Error('collectionConfig must be an object');
  const collectionPolicy=resolveLaunchPolicy(config);
  if(collectionPolicy.invalidOverrides)throw Error('Invalid client collection configuration');
  if(config.collectionConfig?.enabled===false&&collectionPolicy.enabled)throw Error('Client collection off conflicts with inherited environment policy');
  if(config.privateMemoryDiagnostics===true&&!collectionPolicy.enabled)throw Error('Private memory diagnostics require enabled collection for bound stage receipts');
  const drivers=config.drivers??clientDrivers.filter(d=>d!=='cancel');
  if(drivers.some(d=>!clientDrivers.includes(d)))throw Error('Unknown client driver');
  const cycles=config.cycles??3;if(!Number.isInteger(cycles)||cycles<1||cycles>100)throw Error('Client cycles must be1..100');
  const messageRows=config.messageRows??1800,sessionCount=config.sessionCount??1;
  if(!Number.isInteger(messageRows)||messageRows<1||messageRows>140000||!Number.isInteger(sessionCount)||sessionCount<1||sessionCount>1000)throw Error('Client DB load exceeds bounded140000 messages/1000 sessions');
  if(config.privateMemoryDiagnostics!==undefined && typeof config.privateMemoryDiagnostics!=='boolean')throw Error('privateMemoryDiagnostics must be boolean');
  if(config.memoryRecoveryMs!==undefined && (!Number.isInteger(config.memoryRecoveryMs)||config.memoryRecoveryMs<30000||config.memoryRecoveryMs>120000))throw Error('memoryRecoveryMs must be 30000..120000');
  const payload=config.memoryPayloadCharacters??4096;
  if(drivers.includes('memory') && (!Number.isInteger(payload)||payload<0||payload>65536||payload*messageRows>64*1024*1024))throw Error('Bounded synthetic memory payload required');
  const missing=[];let build;
  if(process.platform!=='win32')missing.push('current candidate-ui package adapter requires Windows Cindy.exe');
  if(!config.manifest||!config.profileSource)missing.push('candidate build manifest and accepted anonymous package-reply profile receipt required');
  else{
    build=JSON.parse(await readFile(path.resolve(config.manifest),'utf8'));
    await readTestProfile(path.resolve(config.profileSource),build);
  }
  return {drivers,cycles,messageRows,sessionCount,collectionPolicy,build,missing,supported:missing.length===0,scope:'actual candidate UI/preload/DB; new isolated anonymous profile only; synthetic ingress labelled',
    prerequisites:['candidate includes collection window preload/host API','accepted anonymous profile receipt (no account profile accepted)','native menu requires available macOS host; Windows state must report unavailable']};
}
export async function runClientAction(driver,{page,browser,editor,profile,base,id,save,config,privateDirectory,state}){
  const has=await page.evaluate(()=>({db:!!window.electronAPI?.localDb?.sessions,menu:!!window.electronAPI?.windowBehavior?.getMenubarState}));
  if(driver==='blank-input'){
    const button=page.locator('button[title="新任务"]:visible,button[aria-label="新任务"]:visible').first();
    if(!await button.count())return {blocked:'new-task-control-unavailable'};
    await button.click();await editor.first().waitFor({state:'visible',timeout:15000});
    if((await editor.first().innerText()).trim())return {blocked:'new-editor-has-draft'};
    const start=performance.now();await editor.first().fill('Cindy collection input '.repeat(24));
    await page.keyboard.press('End');await page.keyboard.type('XYZ',{delay:10});
    const length=(await editor.first().innerText()).length;await editor.first().fill('');
    return {inputCharacters:length,wallMs:performance.now()-start,sent:false,entry:'actual new-task button + contenteditable input'};
  }
  if(driver==='task-create'){
    if(!has.db)return {blocked:'local-db-api-unavailable'};
    return page.evaluate(async()=>{const db=window.electronAPI.localDb;
      const created=await db.sessions.create({title:'Collection isolated task',agentKind:'codex',workspaceKind:'dialogue'});
      if(!created?.id)throw Error('Task creation returned no identity');
      const readback=await db.sessions.get(created.id);if(readback?.id!==created.id)throw Error('Task readback mismatch');
      return {created:true,readback:true,entry:'actual localDb.sessions.create/get',providerRequest:false};});
  }
  if(driver==='messages'||driver==='buddy-preview'||driver==='memory'){
    if(!has.db)return {blocked:'local-db-api-unavailable'};
    if(driver==='memory'){
      const {runMemoryLifecycle}=await import('./real-usage/memory-lifecycle.mjs');
      return runMemoryLifecycle({page,browser,profile,base,id,save,config,privateDirectory,mainPid:state?.pid});
    }
    const {run}=await import('./real-usage/navigation.mjs');
    // Existing production navigation driver owns seeding, named IPC and DOM readback.
    await run({mode:driver==='buddy-preview'?'buddy-open':'history',page,profile,save,base,id,historyRows:config.messageRows??1800,sessionCount:config.sessionCount??1});
    return {entry:driver==='messages'?'actual seeded messages list/DOM':'actual seeded buddy preview/route',syntheticData:true};
  }
  if(driver==='settings-prewarm'){
    const before=await page.evaluate(()=>location.hash);
    const trigger=page.locator('button[aria-label="设置"]:visible,button[title="设置"]:visible').first();
    if(!await trigger.count())return {blocked:'settings-control-unavailable-in-this-candidate'};
    const receipts=[];
    for(let n=0;n<2;n++){const start=performance.now();await trigger.click();const dialog=page.getByRole('dialog').last();await dialog.waitFor({state:'visible',timeout:15000});
      receipts.push({iteration:n,wallMs:performance.now()-start,visible:true});const close=dialog.getByRole('button',{name:'关闭',exact:true}).first();if(await close.count())await close.click();else await page.keyboard.press('Escape');}
    return {receipts,routeUnchanged:before===await page.evaluate(()=>location.hash),scope:'actual settings open twice; no config mutation'};
  }
  if(driver==='menubar'){
    if(!has.menu)return {blocked:'menubar-preload-api-unavailable'};
    return page.evaluate(async()=>{const api=window.electronAPI.windowBehavior,original=await api.getMenubarState();if(!original.available)return {blocked:'native-menubar-platform-unavailable',state:original};
      const receipts=[];try{for(const enabled of [false,true,true,false])receipts.push(await api.setMenubarEnabled(enabled));}finally{await api.setMenubarEnabled(original.enabled);}
      return {receipts,scope:'actual host enable/disable and unchanged setting; panel open handled by native-menubar driver'};});
  }
  if(driver==='cancel'){
    if(config.providerRunAuthorized!==true)return {blocked:'provider-run-not-authorized-in-driver-config'};
    const {run}=await import('./real-usage/live-turn.mjs');await run({page,repo,mode:'cancel',save,editor:editor.first(),engine:config.engine??'pi'});
    return {entry:'actual candidate send/stream/cancel',scope:'requires prepared authorized provider route'};
  }
  throw Error('No client action for '+driver);
}
export async function runClientDrivers({config,out,execute}){
  const plan=await clientDriverPlan(config);
  if(!plan.supported){await mkdir(out,{recursive:false});await writeFile(path.join(out,'preflight.json'),JSON.stringify(plan,null,2));return {blocked:plan.missing,exitCode:2};}
  const scenes=plan.drivers.map(driver=>({id:'collection-client-'+driver,driver,family:'collection-client',metrics:[],dependencies:[],scope:plan.scope}));
  return execute({scenes,requested:[],unselected:[]},{out,candidateBuild:plan.build,collectionConfig:config.collectionConfig,collectionEnabled:config.collectionEnabled,collectionRetention:validateCollectionRetention(config.collectionRetention)},async(scene,ctx,slot)=>withCollectionConfiguration(ctx,()=>withClientCleanup(ctx,async()=>{
    const dest=path.join(ctx.out,scene.id);await mkdir(dest);const save=(name,data)=>saveDeliveredJson(dest,name+'.json',data);
    const open=async()=>{
      const options={base:path.join(ctx.out,'client-launch'),repo,manifest:path.resolve(config.manifest),source:path.resolve(config.profileSource),id:randomUUID(),
        deliveryOwner:{root:ctx.out,runId:ctx.runId,sceneId:scene.id},focusOnOpen:false,
        privateMemoryDiagnostics:scene.driver==='memory'&&config.privateMemoryDiagnostics===true};
      await runUi({...options,mode:'open-local'});ctx.clientOptions=options;ctx.closeAccount=()=>runUi({...options,mode:'close'});return options;
    };
    const count=scene.driver==='lifecycle'?plan.cycles:1,results=[];
    for(let n=0;n<count;n++){
      const options=ctx.clientOptions??await open();
      const result=await runUi({...options,deliveryOwner:{root:ctx.out,runId:ctx.runId,sceneId:scene.id},mode:'status',onPage:args=>{
        slot.executed=true;slot.pids=[args.state.pid];
        return withCollectionWindow({page:args.page,launchFile:path.join(options.base,options.id+'-launch.json'),sceneId:scene.id,runId:ctx.runId,buildId:plan.build.asarSha256,
          save:(name,data)=>save(name+'-'+n,data)},()=>scene.driver==='lifecycle'?Promise.resolve({pid:args.state.pid,clientReady:true,cycle:n}):runClientAction(scene.driver,{...args,...options,save,config,privateDirectory:path.join(path.dirname(args.profile),'private-renderer-memory')}));
      }});results.push(result);
      if(scene.driver==='lifecycle'){await ctx.closeAccount();ctx.clientOptions=null;ctx.closeAccount=null;}
    }
    // execute() publishes returned files. Publishing here as well made every
    // successfully completed client driver fail with EEXIST during handoff.
    await writeFile(path.join(dest,'driver-result.json'),JSON.stringify({driver:scene.driver,results,scope:plan.scope},null,2)+'\n',{flag:'wx'});
    if(results.some(r=>r?.blocked))return {blocked:results.find(r=>r?.blocked).blocked};
    return {files:[{file:path.join(dest,'driver-result.json')}],acceptance:{kind:'functional-contract',scope:plan.scope,checks:results.length}};
  })));
}
