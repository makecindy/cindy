import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {createRequire} from 'node:module';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {setTimeout as delay} from 'node:timers/promises';
import {exerciseComposition} from './desktop-workload-input.mjs';
import {indexDesktopExports,mapDesktopObservations} from './desktop-workload-evidence.mjs';
import {ownedProcessIdentity,verifyProcessTransition} from './lifecycle-workload.mjs';

// Explicit developer integration, separate from candidate and unit tiers. Real SQLite
// transport/history reader + production Markdown/editor/collection ports; the small
// shell/fixture schema is NOT the full client, model runtime, or account acceptance.
export async function runDesktopProductionSeam({out,root=fileURLToPath(new URL('../../../../..',import.meta.url))}) {
  out=path.resolve(out);await fs.mkdir(out);const temp=await fs.mkdtemp(path.join(os.tmpdir(),'cindy-desktop-workload-'));
  try {
  const desktop=path.join(root,'apps/desktop'),req=createRequire(path.join(desktop,'package.json')),{build}=req('esbuild');
  const src=path.join(desktop,'src').replaceAll('\\','/'),dbModule=req.resolve('better-sqlite3');
  const profile=path.join(temp,'profile');await fs.mkdir(profile);
  const backendSource=`
import fs from 'node:fs';import http from 'node:http';import {randomUUID} from 'node:crypto';
import {WorkerThreadTransport} from '${src}/main/localDb/client/WorkerThreadTransport';
import {createHistoryViewReader} from '${src}/main/localDb/ipc/historyViewReader';
import {withDbCollection,noteDbSnapshot} from '${src}/main/localDb/collection';
import {setCollectionSink,configureCollectionPolicy} from '${src}/main/performance-trace/collection-context';
export async function startBackend(out,module){
configureCollectionPolicy();setCollectionSink(e=>fs.appendFileSync(out+'/db-observations.jsonl',JSON.stringify(e)+'\\n'));
const db=new WorkerThreadTransport({useInlineWorker:true,betterSqliteModulePath:module,maxInFlightRpcs:2});
await db.send('exec',{sql:'CREATE TABLE workload_rows(id TEXT, clientId TEXT, owner TEXT, ordinal INTEGER, role TEXT, content TEXT, createdAt TEXT)'});
for(const owner of ['a','b'])for(let i=1;i<=160;i++)await db.send('exec',{sql:'INSERT INTO workload_rows VALUES (?,?,?,?,?,?,?)',params:[String(i),owner+'-'+i,owner,i,i%2?'user':'assistant','## Synthetic '+owner+' '+i+'\\n\\n|row|value|\\n|---|---|\\n|'+i+'|safe|',new Date(1700000000000+i).toISOString()]});
let revision=0,sequence=0;const token=randomUUID();
const list=async(owner,opts)=>db.send('query',{sql:'SELECT * FROM workload_rows WHERE owner=? AND ordinal<? ORDER BY ordinal DESC LIMIT ?',params:[owner,Number(opts.before??161),opts.limit]});
const reader=createHistoryViewReader({list,anchor:async(owner,id)=>{const rows=await db.send('query',{sql:'SELECT * FROM workload_rows WHERE owner=? AND id=?',params:[owner,id]});if(!rows[0])throw Error('anchor-not-found');return rows[0];},running:()=>false});
const server=http.createServer(async(request,response)=>{try{
if(request.method!=='POST'||request.headers.authorization!==token){response.writeHead(403).end();return;}
const chunks=[];let size=0;for await(const b of request){size+=b.length;if(size>4096)throw Error('request-size');chunks.push(b);}const value=JSON.parse(Buffer.concat(chunks).toString());
if(!['a','b'].includes(value.owner)||!['list','clear'].includes(value.action))throw Error('invalid');
let result;
if(value.action==='clear'){const changed=await db.send('exec',{sql:'DELETE FROM workload_rows WHERE owner=?',params:[value.owner]});revision++;const remaining=await db.send('query',{sql:'SELECT count(*) AS n FROM workload_rows WHERE owner=?',params:[value.owner]});result={owner:value.owner,changes:changed.changes,remaining:remaining[0].n,revision};}
else {if(value.before!==undefined&&!/^\\d{1,3}$/.test(value.before))throw Error('cursor');const operationId='db:'+Math.trunc(performance.timeOrigin)+':'+(++sequence);const page=await withDbCollection('collection-control.synthetic-page',{before:value.before},operationId,async()=>{noteDbSnapshot(String(revision));return reader.page(value.owner,value.before);});
result={page,operationId};}
response.setHeader('content-type','application/json');response.end(JSON.stringify(result));}catch{response.writeHead(500).end(JSON.stringify({error:'seam-request-failed'}));}});
await new Promise(r=>server.listen(0,'127.0.0.1',r));return {url:'http://127.0.0.1:'+server.address().port,token,close:async()=>{await new Promise(r=>server.close(r));await db.close();setCollectionSink(undefined);}};
}`;
  const mainSource=`
import {app,BrowserWindow,ipcMain} from 'electron';import path from 'node:path';import fs from 'node:fs';
import {startDesktopCollection} from '${src}/main/performance-trace/collection-desktop';
import {markAppContentWindow} from '${src}/main/windowFocusClassifier';
app.setPath('userData',process.env.SEAM_PROFILE);app.disableHardwareAcceleration();app.commandLine.appendSwitch('remote-debugging-port','0');
app.whenReady().then(async()=>{let win;const collection=await startDesktopCollection(()=>win);
const handle=async(event,value)=>{if(event.sender!==win.webContents||event.senderFrame!==win.webContents.mainFrame||!value||!['a','b'].includes(value.owner)||!['list','clear'].includes(value.action))throw Error('invalid-seam-request');
const response=await fetch(process.env.SEAM_URL,{method:'POST',headers:{authorization:process.env.SEAM_TOKEN},body:JSON.stringify(value)});if(!response.ok)throw Error('seam-backend-failed');return response.json();};ipcMain.handle('workload:query',handle);
win=new BrowserWindow({width:900,height:700,show:true,webPreferences:{preload:path.join(__dirname,'../preload.cjs'),sandbox:true,contextIsolation:true,nodeIntegration:false,nodeIntegrationInSubFrames:false,nodeIntegrationInWorker:false,webSecurity:true,allowRunningInsecureContent:false,experimentalFeatures:false,plugins:false,navigateOnDragDrop:false,backgroundThrottling:false}});markAppContentWindow(win);
win.webContents.setWindowOpenHandler(()=>({action:'deny'}));win.webContents.on('will-navigate',event=>event.preventDefault());
await win.loadFile(path.join(__dirname,'../renderer/workload/index.html'));let closing=false;app.on('before-quit',event=>{if(closing)return;event.preventDefault();closing=true;void collection.close().then(()=>app.quit());});
}).catch(e=>{fs.writeFileSync(process.env.SEAM_OUT+'/main-error.txt',String(e));app.exit(1)});
`;
  const preloadSource=`
import {contextBridge,ipcRenderer} from 'electron';import {createCollectionPreloadBridge} from '${src}/preload/collectionBridge';
const bridge=createCollectionPreloadBridge(ipcRenderer);
async function query(owner,opts){const e=await ipcRenderer.invoke('workload:query',{owner,action:'list',before:opts?.before});function rows(items){return items.flatMap(i=>i.type==='work'?rows(i.children??[]):i.messages??[]);}return {result:rows(e.page.items),operationId:e.operationId};}
contextBridge.exposeInMainWorld('electronAPI',{performanceTrace:bridge.api,localDb:{messages:{listObserved:query,list:async(owner,opts)=>(await query(owner,opts)).result}}});
contextBridge.exposeInMainWorld('workload',{clear:owner=>ipcRenderer.invoke('workload:query',{owner,action:'clear'})});
`;
  const rendererSource=`
import React,{useState,useEffect,useLayoutEffect,useRef} from 'react';import {createRoot} from 'react-dom/client';
import {ListComposerTextarea} from '${src}/renderer/components/new-chat/ListComposerTextarea';
import {MarkdownRenderer} from '${src}/renderer/components/chat/MarkdownRenderer';
import {list} from '${src}/renderer/lib/messageService';
import {installContinuousCollection,continuousCollectionEnabled,noteDatabaseRendered,noteDatabaseResultAccepted} from '${src}/renderer/lib/continuousCollection';
let stop;window.electronAPI.performanceTrace.onCollectionState(on=>{try{if(on&&!stop)stop=installContinuousCollection(events=>{window.__workloadBatches=(window.__workloadBatches??0)+1;window.electronAPI.performanceTrace.collection(events);});if(!on){stop?.();stop=undefined;}window.__workloadCollection={on,active:continuousCollectionEnabled()};}catch(e){window.__workloadCollection={error:String(e)};}});
function App(){const [owner,setOwner]=useState('a'),[rows,setRows]=useState([]),[input,setInput]=useState(''),[revision,setRevision]=useState(0),[clear,setClear]=useState(null),root=useRef(null);
const load=async(before)=>{const r=await list(owner,before?{before}:undefined);setRows(r);};useEffect(()=>{void load();},[owner,revision]);
useLayoutEffect(()=>{if(rows.length)noteDatabaseRendered(rows,root.current);else noteDatabaseResultAccepted(rows);},[rows]);
return <main><button onClick={()=>setOwner('a')}>Session A</button><button onClick={()=>setOwner('b')}>Session B</button><button onClick={()=>load(rows[0]?.id)}>Older page</button><button onClick={async()=>{setClear(await window.workload.clear(owner));setRevision(r=>r+1);}}>Clear owned rows</button><output id="clear-result">{JSON.stringify(clear)}</output><div ref={root} data-scroll-container style={{height:400,overflow:'auto'}}>{rows.map(row=><article key={row.clientId} data-message-client-id={row.clientId}><MarkdownRenderer content={row.content} allowPrivilegedLinks={false}/></article>)}</div><ListComposerTextarea aria-label="Production composer seam" value={input} onChange={e=>setInput(e.target.value)}/></main>;}
createRoot(document.getElementById('root')).render(<App/>);
`;
  const bundle=async(source,name,options)=>{const file=path.join(temp,name);await fs.mkdir(path.dirname(file),{recursive:true});await build({stdin:{contents:source,resolveDir:desktop,loader:name.endsWith('.js')?'tsx':'ts'},outfile:file,bundle:true,logLevel:'silent',...options});return file;};
  const backendFile=await bundle(backendSource,'backend.cjs',{platform:'node',format:'cjs'});
  const mainFile=await bundle(mainSource,'main/index.cjs',{platform:'node',format:'cjs',external:['electron'],define:{MAIN_WINDOW_VITE_DEV_SERVER_URL:'null',MAIN_WINDOW_VITE_NAME:'"workload"'}});
  await bundle(preloadSource,'preload.cjs',{platform:'node',format:'cjs',external:['electron']});
  await bundle(rendererSource,'renderer/workload/index.js',{platform:'browser',format:'iife',plugins:[{name:'vite-url-assets',setup(b){b.onResolve({filter:/\?url$/},a=>({path:req.resolve(a.path.replace(/^@\//,src+'/renderer/').replace(/\?url$/,'')),namespace:'asset-url'}));b.onLoad({filter:/.*/,namespace:'asset-url'},async a=>({contents:await fs.readFile(a.path),loader:'file'}));}}],alias:{'@':src+'/renderer'},define:{'import.meta.env.DEV':'false','import.meta.env.PROD':'true','import.meta.env.MODE':'"production"'},loader:{'.woff2':'dataurl','.woff':'dataurl','.ttf':'dataurl','.svg':'dataurl','.png':'dataurl','.gif':'dataurl','.wasm':'dataurl'}});
  await fs.writeFile(path.join(temp,'renderer/workload/index.html'),'<html><head><meta http-equiv="Content-Security-Policy" content="default-src \'self\'; script-src \'self\'; style-src \'self\' \'unsafe-inline\'; img-src \'self\' data:; connect-src \'none\'"><link rel="stylesheet" href="index.css"></head><body><div id="root"></div><script src="index.js"></script></body></html>');
  await fs.mkdir(path.join(out,'fixture-bundle'));for(const name of ['backend.cjs','preload.cjs','main','renderer'])await fs.cp(path.join(temp,name),path.join(out,'fixture-bundle',name),{recursive:true,errorOnExist:true,force:false});
  const backend=await import(pathToFileURL(backendFile));const service=await backend.startBackend(out,dbModule);
  const exe=req('electron'),env={};for(const k of ['PATH','SystemRoot','windir','ComSpec','PATHEXT'])if(process.env[k])env[k]=process.env[k];
  Object.assign(env,{HOME:temp,USERPROFILE:temp,APPDATA:path.join(temp,'appdata'),LOCALAPPDATA:path.join(temp,'localappdata'),TEMP:temp,TMP:temp,SEAM_PROFILE:profile,SEAM_OUT:out,SEAM_URL:service.url,SEAM_TOKEN:service.token,CINDY_PERFORMANCE_RUN_ID:'production-seam',CINDY_PERFORMANCE_BUILD_ID:'source-development',CINDY_PERFORMANCE_SCENARIO_ID:'desktop-seam',CINDY_PERFORMANCE_SOURCE_DIR:path.join(out,'source'),CINDY_PERFORMANCE_DELIVERY_DIR:path.join(out,'export')});
  let child=spawn(exe,[mainFile,'--user-data-dir='+profile],{env,cwd:temp,windowsHide:true,stdio:'ignore'});let browser;
  const result={tier:'isolated-production-path',scope:'Real SQLite worker/history reader/messageService/MarkdownRenderer/ListComposerTextarea and Electron collection, synthetic shell/schema; not full-client or engine lifecycle',counts:{seededRows:320},checks:[],errors:[]};
  try{
    await once(child,'spawn');const identity=await ownedProcessIdentity(child.pid,{exe,profile});result.identity=identity;
    let endpoint;for(let i=0;i<120;i++){try{const [port,ws]=(await fs.readFile(path.join(profile,'DevToolsActivePort'),'utf8')).trim().split(/\r?\n/);endpoint='ws://127.0.0.1:'+port+ws;break;}catch{}if(child.exitCode!==null)throw Error('seam-exited');await delay(100);}
    assert(endpoint);browser=await req('playwright-core').chromium.connectOverCDP(endpoint);
    const page=browser.contexts()[0].pages()[0];page.on('pageerror',error=>result.errors.push(error.message));
    await page.locator('[data-message-client-id]').first().waitFor({timeout:15000});result.counts.first=await page.locator('[data-message-client-id]').count();assert(result.counts.first>0);await page.waitForFunction(()=>window.__workloadBatches>0);const firstBatch=await page.evaluate(()=>window.__workloadBatches);
    const before=await page.locator('[data-message-client-id]').first().getAttribute('data-message-client-id');await page.getByText('Older page',{exact:true}).click();await page.waitForFunction(before=>document.querySelector('[data-message-client-id]')?.getAttribute('data-message-client-id')!==before,before);result.checks.push('actual SQLite page cursor changed rendered production rows');await page.waitForFunction(n=>window.__workloadBatches>n,firstBatch);const pageBatch=await page.evaluate(()=>window.__workloadBatches);
    await page.getByText('Session B',{exact:true}).click();await page.locator('[data-message-client-id^="b-"]').first().waitFor();await page.waitForFunction(n=>window.__workloadBatches>n,pageBatch);
    result.collectionState=await page.evaluate(()=>window.__workloadCollection);
    result.ime=await exerciseComposition({page,editor:page.getByLabel('Production composer seam'),onReceipt:async r=>{result.imeRaw=r;}});
    const imeBatch=await page.evaluate(()=>window.__workloadBatches);await page.waitForFunction(n=>window.__workloadBatches>n,imeBatch);
    result.beforeClear={owner:'b',rendered:await page.locator('[data-message-client-id^="b-"]').count()};assert(result.beforeClear.rendered>0);
    await page.getByText('Clear owned rows',{exact:true}).click();await page.waitForFunction(()=>document.querySelectorAll('[data-message-client-id]').length===0);
    result.clear=JSON.parse(await page.locator('#clear-result').innerText());assert(result.clear.owner==='b'&&result.clear.changes===160&&result.clear.remaining===0);result.checks.push('actual worker DELETE outcome plus empty production renderer');
    result.negativeBeforeExit=verifyProcessTransition({before:identity,close:{exited:false,processInstanceId:identity.processInstanceId,released:null},reopened:identity});assert(!result.negativeBeforeExit.confirmed);
    const cdp=await browser.newBrowserCDPSession();void cdp.send('Browser.close').catch(()=>{});await Promise.race([once(child,'exit'),delay(10000).then(()=>{throw Error('exit-not-confirmed');})]);result.close={exited:true,processInstanceId:identity.processInstanceId,createdUtc:identity.createdUtc};
    await browser.close().catch(()=>{});browser=undefined;
    await fs.rm(path.join(profile,'DevToolsActivePort'),{force:true});
    env.CINDY_PERFORMANCE_SOURCE_DIR=path.join(out,'reopened','source');env.CINDY_PERFORMANCE_DELIVERY_DIR=path.join(out,'reopened','export');
    child=spawn(exe,[mainFile,'--user-data-dir='+profile],{env,cwd:temp,windowsHide:true,stdio:'ignore'});await once(child,'spawn');
    result.reopened=await ownedProcessIdentity(child.pid,{exe,profile});let nextEndpoint;
    for(let i=0;i<100;i++){try{const [port,ws]=(await fs.readFile(path.join(profile,'DevToolsActivePort'),'utf8')).trim().split(/\r?\n/);nextEndpoint='ws://127.0.0.1:'+port+ws;break;}catch{}await delay(100);}assert(nextEndpoint);
    browser=await req('playwright-core').chromium.connectOverCDP(nextEndpoint);const reopenedPage=browser.contexts()[0].pages()[0];
    await reopenedPage.locator('[data-message-client-id^="a-"]').first().waitFor();await reopenedPage.getByText('Session B',{exact:true}).click();
    await reopenedPage.waitForFunction(()=>document.querySelectorAll('[data-message-client-id]').length===0);
    result.reopenOwner={owner:'b',empty:true,otherOwnerRowsBeforeSwitch:true,boundary:'backend SQLite worker retained across owned Electron process reopen'};
    result.processTransition=verifyProcessTransition({before:identity,close:result.close,reopened:result.reopened});assert(result.processTransition.confirmed);
    const nextCdp=await browser.newBrowserCDPSession();void nextCdp.send('Browser.close').catch(()=>{});await Promise.race([once(child,'exit'),delay(10000).then(()=>{throw Error('reopen-exit-not-confirmed');})]);
    result.finalClose={exited:true,processInstanceId:result.reopened.processInstanceId};
    const index=await indexDesktopExports({root:out,dest:path.join(out,'sdk-index-raw'),exports:[path.join(out,'export'),path.join(out,'reopened','export')],runId:'production-seam',buildId:'source-development',scenarioIds:['desktop-seam']});
    const expectations=[{pointId:'desktop-input.handler',associationScope:'process-window'},{pointId:'desktop-resource.sample',associationScope:'process-window'},{pointId:'desktop-db.render-proxy',associationScope:'operation'},{pointId:'desktop-db.result-accepted',associationScope:'operation'}];
    result.sdk={records:index.rows.length,issues:index.issues,points:[...new Set(index.rows.map(r=>r.pointId))],refs:index.rows.map(r=>({pointId:r.pointId,ref:r.ref})),dbOperations:index.rows.filter(r=>r.event.eventName.startsWith('db.')).map(r=>({operationId:r.event.operationId,boundary:r.event.attributes.boundary,measurements:r.event.measurements,observations:mapDesktopObservations(index,expectations,{operationId:r.event.operationId})}))};
    assert(result.sdk.points.includes('desktop-input.handler')&&result.sdk.points.includes('desktop-db.render-proxy')&&result.sdk.points.includes('desktop-db.result-accepted'),'Expected actual production SDK points missing');

  }catch(error){result.errors.push(String(error));throw error;}finally{
    if(child.exitCode===null&&child.signalCode===null){const exited=once(child,'exit');child.kill();await Promise.race([exited,delay(5000)]);}await browser?.close().catch(()=>{});await service.close();await fs.writeFile(path.join(out,'result.json'),JSON.stringify(result,null,2));
  }
  assert.equal(result.errors.length,0);return result;
  }finally{
    // Exact freshly-created tree only, including failed builds. Historical outputs stay intact.
    if(!path.resolve(temp).startsWith(path.resolve(os.tmpdir())+path.sep))throw Error('temp ownership');
    await fs.rm(temp,{recursive:true,force:true,maxRetries:5,retryDelay:200}).catch(async error=>{await fs.writeFile(path.join(out,'temp-cleanup.json'),JSON.stringify({removed:false,reason:error.code}));});
  }
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url))runDesktopProductionSeam({out:process.argv[2]}).then(r=>console.log(JSON.stringify(r))).catch(e=>{console.error(e);process.exitCode=1});
