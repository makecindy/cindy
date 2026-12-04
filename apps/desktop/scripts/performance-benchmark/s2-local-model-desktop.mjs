import { listenFetchLoopback } from '../../../../packages/maker-core/scripts/performance/fetch-loopback.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { resolvePnpmInvocation } from '../../../../scripts/shared/pnpm-invocation.mjs';
import { devPnpmEnvironment } from './dev-pnpm-environment.mjs';
import { createServer } from 'node:http';
import { randomBytes, createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, lstat, readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { defaultIsolatedUserDataDir } from '../../../../scripts/restart-desktop-remote.mjs';
import { collectDesktopWhoamiReport } from '../../../../scripts/desktop-whoami.mjs';
import { main, ownsBenchmarkInstance } from './full-desktop-startup.mjs';
import { installS2Signals, stopAfterS2Text } from './s2-runtime-signals.mjs';
import { ownedIdle } from './s2-owned-idle.mjs';
import { installForegroundTurnReply } from './foreground-turn-reply.mjs';
import { bindIsolatedRecording, readTurn } from './turn-reply-receipts.mjs';
import { s2ProductTerminal } from './s2-turn-audit.mjs';

import { installCadenceProbe, waitForCadenceVisibility } from './s2-cadence-probe.mjs';
import { fixturePrompt, heldPrimary, layoutObservation, makeFixtureHandler } from './s2-local-fixture-http.mjs';

const root=fileURLToPath(new URL('../../../../',import.meta.url));
const [name,...extra]=process.argv.slice(2);
const preflightOnly=extra.includes('--preflight-only');
const modes=extra.filter(arg=>arg!=='--preflight-only');
assert(extra.length===new Set(extra).size && modes.length<=1 && /^s2-mock-local-[a-z0-9-]{1,40}$/.test(name));
const [mode]=modes;
const plans=new Map([
  [undefined,{engines:['pi','codex','claude-code'],singleSuccess:false}],
  ['--claude-only',{engines:['claude-code'],singleSuccess:false}],
  ['--cadence',{engines:['pi','claude-code'],singleSuccess:true}],
  ['--pi-success-only',{engines:['pi'],singleSuccess:true}],
  ['--codex-success-only',{engines:['codex'],singleSuccess:true}],
]);
assert(plans.has(mode),'unknown scenario');
const {engines,singleSuccess}=plans.get(mode);
const cadenceOnly=mode==='--cadence';
const out=path.resolve(root,'../../outputs/cindy-performance-benchmark',name);
const sandbox='s2mock_'+randomBytes(7).toString('hex');
const model='s2-fixture-'+randomBytes(6).toString('hex');
const providerId='s2-local-'+randomBytes(6).toString('hex');
const save=(name,data)=>writeFile(path.join(out,name+'.json'),JSON.stringify(data,null,2)+'\n',{flag:'wx'});
const rows=engines.flatMap(engine=>(singleSuccess?['success']:['success','cancel','failure']).map(intended=>({engine,intended,dispatch:'not-started',terminal:null,requests:0})));
const result={rows,model,providerId,sandbox,stage:'preflight'};
let active;
const journal=[];
const respond=makeFixtureHandler(model,()=>active,journal);

async function capture({pid,profileDir,processCreatedAtEpochMs}) {
  let browser,page,server,recording;
  try{
    result.stage='verify-registered-isolated-owner';
    result.pid=pid;result.processCreatedAtEpochMs=processCreatedAtEpochMs;
    const who=collectDesktopWhoamiReport({rootDir:root,userDataDir:profileDir});
    assert(who.processScan.ok&&who.instances.some(i=>ownsBenchmarkInstance(i,{pid,profileDir,processCreatedAtEpochMs})&&i.ready&&i.commitVerified));
    result.verifiedIsolatedSandbox=true;result.stage='verify-cdp-browser';
    const [port,ws]=(await readFile(path.join(profileDir,'DevToolsActivePort'),'utf8')).trim().split(/\r?\n/);
    assert(/^\d+$/.test(port)&&/^\/devtools\/browser\/[a-f0-9-]+$/i.test(ws));
    browser=await chromium.connectOverCDP('ws://127.0.0.1:'+port+ws);
    const c=await browser.newBrowserCDPSession();assert((await c.send('SystemInfo.getProcessInfo')).processInfo.some(p=>p.type==='browser'&&p.id===pid));await c.detach();
    const matches=browser.contexts().flatMap(ctx=>ctx.pages()).filter(p=>{try{const u=new URL(p.url());return u.protocol==='http:'&&['localhost','127.0.0.1'].includes(u.hostname)&&u.hash.startsWith('#/cc-agent/ui-mock-');}catch{return false;}});
    result.mockPageCount=matches.length;result.stage='verify-account-free-mock-page';
    assert.equal(matches.length,1);[page]=matches;
    const state=await page.evaluate(async()=>{const a=await window.electronAPI.authInitialize();return {mode:a.mode,authenticated:a.isAuthenticated,canEnter:a.canEnterApp};});
    result.auth=state;assert(['guest','local'].includes(state.mode)&&state.authenticated===false&&state.canEnter,'fresh-local-owner-required');
    server=createServer(respond);
    const fixturePort=await listenFetchLoopback(server);
    const url='http://127.0.0.1:'+fixturePort;
    result.stage='register-local-provider';
    const registered=await page.evaluate(async({url,model,providerId})=>{
      const m={id:model,name:'S2 fixed local model'};
      const runtimes=Object.fromEntries(['pi','codex','claude-code'].map(e=>[e,{baseUrl:url+'/'+e+(e==='claude-code'?'':'/v1'),wireProtocol:e==='claude-code'?'anthropic-messages':'openai-chat',models:[m]}]));
      return (await window.electronAPI.maker.createCustomProvider({id:providerId,name:'S2 loopback fixture',auth:{method:'none'},runtimes},{})).ok;
    },{url,model,providerId});
    assert(registered);result.stage='verify-routes';
    async function routeSnapshot(){
      return page.evaluate(async({providerId,model,url})=>{
        const {providers}=await window.electronAPI.maker.listProviders();
        const p=providers.find(x=>x.id===providerId);
        return Object.fromEntries(['pi','codex','claude-code'].map(e=>{
          const r=p?.routing?.[e];return [e,{present:!!p,connected:p?.connected===true,enabled:!!r&&!r.disabled&&!p.suspended,
            upstream:r?.upstream??null,auth:r?.authStrategy??null,fixed:p?.models?.[e]?.some(m=>m.id===model&&!m.disabled)===true,
            loopback:r?.upstream===url+'/'+e+(e==='claude-code'?'':'/v1')}];
        }));
      },{providerId,model,url});
    }
    result.routes=await routeSnapshot();
    const workspace=path.join(out,'empty-workspace');await mkdir(workspace);
    const command=op=>page.evaluate(op=>window.electronAPI.performanceTrace.command(op),op);
    for(const [i,row] of rows.entries()){
      const engine=row.engine;const key=(i+1)+'-'+engine+'-'+row.intended;
      const r=(await routeSnapshot())[engine];
      if(!(r.connected&&r.enabled&&r.loopback&&r.fixed&&r.auth==='none')){row.reason='unverified-local-runtime-route';continue;}
      if(row.intended!=='success'&&!rows.some(x=>x.engine===engine&&x.intended==='success'&&x.terminal==='success'&&x.requests===1)){row.reason='no-confirmed-local-success';continue;}
      row.attemptId=randomUUID();
      const prompt=fixturePrompt(row.attemptId);
      const marker=randomBytes(16).toString('hex');
      let sid,armed=false,stopInvoked=false;
      try{
        result.stage='create-owned-session';
        sid=await page.evaluate(async({engine,model,providerId,workspace})=>{
          const agentKind=engine==='claude-code'?'cc':engine;
          const s=await window.electronAPI.localDb.sessions.create({title:'S2 local fixture',agentKind,model,providerId,workingDir:workspace,permissionMode:'default'});
          if(s.model!==model||s.agentKind!==agentKind||s.providerId!==providerId)throw Error('session-route');
          location.hash='/cc-agent/'+s.id;return s.id;
        },{engine,model,providerId,workspace});
        row.sessionId=sid;
        await page.waitForFunction(id=>location.hash==='#/cc-agent/'+id&&document.querySelector('[data-scroll-container]'),sid,{timeout:10000});
        const st=await command('start-task-chain');assert.equal(st.phase,'recording');recording=st.reportId;row.reportId=recording;
        await page.evaluate(installForegroundTurnReply,{sessionId:sid,engine,marker,attempt:i+1});
        await page.evaluate(installS2Signals,{sid,engine});armed=true;if(cadenceOnly)await page.evaluate(installCadenceProbe,{sessionId:sid,engine,marker});active={cadenceOnly,row,marker,prompt,attemptId:row.attemptId,receipts:[]};
        row.dispatch='unknown';
        await page.evaluate(async({sid,engine,model,providerId,workspace,clientId,text})=>{
          await window.electronAPI.maker.input.enqueue(sid,{clientId,text,persistedContent:text,model,permissionMode:'default',workingDir:workspace,
            chatMessage:{clientId,role:'user',content:text},createOpts:{agentKind:engine,model,providerId,workingDir:workspace,permissionMode:'default'}});
        },{sid,engine,model,providerId,workspace,clientId:randomUUID(),text:prompt});
        row.dispatch='acknowledged';
        if(row.intended==='cancel'){
          await page.waitForFunction(()=>window.__foregroundTurnReply.markerSeen()||window.__s2Live.signals.length>0,undefined,{timeout:15000});
          const held=heldPrimary(active);
          if(!held){row.reason='no-unique-open-primary-at-stop';throw Error('stop-boundary');}
          stopInvoked=true;row.controlledStop={boundary:'driver-evaluate',requestId:held.requestId,issued:null,enteredAtMs:performance.now(),returnedAtMs:null};
          row.stop=await page.evaluate(stopAfterS2Text,sid);row.controlledStop.returnedAtMs=performance.now();row.controlledStop.issued=row.stop.issued;
        }
        await page.waitForFunction(()=>window.__s2Live.signals.length>0,undefined,{timeout:18000});
        await page.waitForTimeout(450);
        if(cadenceOnly)row.cadenceWait=await waitForCadenceVisibility(page);
      }catch(e){row.reason??=e.name==='TimeoutError'?'event-timeout':'session-or-dispatch-boundary';}
      finally{
        if(sid){
          try {
          let q=await ownedIdle(page,sid);
          if(!q.settled&&!stopInvoked){stopInvoked=true;row.cleanupStop={enteredAtMs:performance.now(),returnedAtMs:null};
            row.cleanupStop.projection=await page.evaluate(async id=>{const q=await window.electronAPI.maker.input.stop(id,{keepQueue:false});return {matches:q.sessionId===id,pending:q.pendingQueue.length,turn:q.turnInProgress??null};},sid);
            row.cleanupStop.returnedAtMs=performance.now();}
          if(!q.settled){await page.waitForTimeout(400);q=await ownedIdle(page,sid);}
          row.endState=q;
          } catch { row.cleanupBoundary='queue-check-or-cleanup-return-unavailable'; }
        }
        if(armed){const x=await page.evaluate(()=>{const s=window.__s2Live;s.off();delete window.__s2Live;return {...(window.__s2Cadence?{cadence:window.__s2Cadence.finish()}:{}),signals:s.signals,ui:window.__foregroundTurnReply.finish()};});Object.assign(row,x);}
        if(recording){
          const stop=await command('stop');assert(stop.reportId===recording&&stop.phase==='ready');
          assert(/^GLOBAL-[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(recording));
          const owners=path.join(profileDir,'owners');const matches=[];
          for(const owner of await readdir(owners)){const dir=path.join(owners,owner,'diagnostics','performance-traces',recording);try{matches.push([await readFile(path.join(dir,'report.json')),await readFile(path.join(dir,'otel-traces.json'))]);}catch(e){if(e.code!=='ENOENT')throw e;}}
          assert.equal(matches.length,1);const [raw,otel]=matches[0];const report=JSON.parse(raw);assert.equal(report.reportId,recording);assert.deepEqual(report.otel.resourceSpans,JSON.parse(otel).resourceSpans);
          for(const [kind,bytes] of [['report',raw],['otel',otel]]){await writeFile(path.join(out,key+'-'+kind+'.json'),bytes,{flag:'wx'});row[kind+'Sha']=createHash('sha256').update(bytes).digest('hex');}
          const identity=bindIsolatedRecording({attempt:i+1,engine,stoppedReportId:recording},report,null);
          const turn=readTurn(identity,report);const spans=report.otel.resourceSpans.flatMap(r=>r.scopeSpans.flatMap(s=>s.spans)).filter(s=>s.traceId===identity.traceId);
          if(spans.filter(s=>s.name==='agent.sdk_turn.'+engine&&s.parentSpanId===identity.turnSpanId).length===1)row.terminal=s2ProductTerminal(turn,spans.find(s=>s.spanId===identity.turnSpanId),row.signals);
          row.layout=row.terminal==='success'?turn.finalReactLayout:null;
          row.layoutObservation=layoutObservation(spans.filter(s=>s.parentSpanId===identity.turnSpanId),row.layout,row.terminal);
          recording=null;
        }
        active=null;await save(key,row);
      }
      if(sid&&!row.endState?.settled){result.stage='unsettled-owned-task';return result;}
    }
    result.stage='complete';
  }catch(e){result.errorClass=e.name;result.errorCode=String(e.message).match(/\[(INVALID_PARAMS|PRECONDITION_FAILED|UNAUTHORIZED|INTERNAL)\]/)?.[1]??null;}
  finally{if(server){server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}if(browser)await browser.close();await save('server-receipts',{clock:'driver-performance.now-ms',timeOriginMs:performance.timeOrigin,requests:journal});await save('matrix',result);}
  return result;
}
// Only this short-lived driver and its children receive the isolated CLI home.
const cliHome=await mkdtemp(path.join(tmpdir(),'cindy-s2-sdk-'));
const toolchain = devPnpmEnvironment(root);
for(const k of Object.keys(process.env)){
  if(!/^(PATH|SYSTEMDRIVE|SYSTEMROOT|WINDIR|TEMP|TMP|COMSPEC|PATHEXT|APPDATA|LOCALAPPDATA|PROGRAMDATA|PROGRAMFILES|PROGRAMFILES\(X86\)|PROGRAMW6432|PROCESSOR_ARCHITECTURE|NUMBER_OF_PROCESSORS|PNPM_HOME|USERNAME|USERDOMAIN|OS|PUBLIC)$/i.test(k))delete process.env[k];
}
const roaming=path.join(cliHome,'AppData','Roaming');
await mkdir(roaming,{recursive:true});
Object.assign(process.env,toolchain,{USERPROFILE:cliHome,HOME:cliHome,APPDATA:roaming,CLAUDE_CONFIG_DIR:path.join(cliHome,'.claude'),
  CODEX_HOME:path.join(cliHome,'.codex'),PI_CODING_AGENT_DIR:path.join(cliHome,'.pi'),XDT_CDP_PORT:'00',
  NO_PROXY:'127.0.0.1,localhost,::1',HTTP_PROXY:'http://127.0.0.1:1',HTTPS_PROXY:'http://127.0.0.1:1'});
result.cliHome=cliHome;
const toolReceipts=[];
for(const [tool,args] of [['pnpm',['--version']],['forge',['--filter','desktop','exec','electron-forge','--version']],['esbuild',['--filter','desktop','exec','esbuild','--version']]]){
  const invocation=resolvePnpmInvocation(args);
  const r=spawnSync(invocation.command,invocation.args,{env:{...process.env,...invocation.env},cwd:root,encoding:'utf8',
    windowsHide:true,timeout:10000,shell:invocation.shell,windowsVerbatimArguments:invocation.windowsVerbatimArguments});
  const version=r.stdout?.trim();
  toolReceipts.push({tool,exit:r.status,version:/^\d+\.\d+\.\d+$/.test(version)?version:null});
}
result.launchToolchain=toolReceipts;
// The wrapper derives profiles from APPDATA. The Windows app-data known folder
// used by the app must agree even when the native SDK home is isolated.
const folder=spawnSync('powershell.exe',['-NoProfile','-NonInteractive','-Command',
  "[Environment]::GetFolderPath('ApplicationData')"],{encoding:'utf8',windowsHide:true,timeout:10000});
result.roamingFolderMatches=folder.status===0 && path.win32.normalize(folder.stdout.trim()).toLowerCase()===roaming.toLowerCase();
if(!result.roamingFolderMatches||toolReceipts.some(r=>r.exit!==0 || !r.version)){
  await mkdir(out);result.stage='toolchain-preflight-refused';
  for(const row of rows)row.reason=result.stage;
  await save('undispatched',result);process.exit(1);
}
const target=defaultIsolatedUserDataDir(sandbox,'global');
try{await lstat(target);throw Error('fresh-profile-exists');}catch(e){if(e.code!=='ENOENT')throw e;}
result.targetAbsent=true;
if(preflightOnly){await mkdir(out);result.stage='preflight-only';await save('preflight',result);process.exit(0);}
await writeFile(out+'-preflight.json',JSON.stringify({sandbox,targetAbsent:true,toolReceipts,
  roamingFolderMatches:result.roamingFolderMatches,at:new Date()},null,2),{flag:'wx'});
const startup=await main(['--profile','fresh','--sandbox',sandbox,'--hardware-id','local-anonymous','--out',out],capture);
await save('toolchain',toolReceipts);
if(!startup.lazyObservation){
  result.stage='owned-ready-callback-not-reached';
  for(const row of rows) row.reason=result.stage;
  await save('undispatched',result);
}
const allConfirmed = rows.every(row => {
  const expected = {success:'success', failure:'failed', cancel:'cancelled'}[row.intended];
  if (row.dispatch !== 'acknowledged' || row.terminal !== expected || !row.endState?.settled) return false;
  if(cadenceOnly){
    const obs=row.cadence;
    const hits=journal.filter(r=>r.windowAttemptId===row.attemptId&&r.requestId.replaceAll('-','')===obs?.requestKey);
    return row.cadenceWait?.status==='complete' && hits.length===1 && hits[0].cadenceWrites?.length===8 && obs?.ambiguous===false && obs.duplicateIngressOrdinals===0 && obs.persistId &&
      [obs.received,obs.visible].every(list=>list.length===8 && list.every((x,i)=>x.ordinal===i+1));
  }
  const primary = journal.filter(request => request.scope === 'primary' && request.attemptId === row.attemptId);
  if (row.intended === 'cancel') return primary.length === 1 && primary[0].requestId === row.controlledStop?.requestId &&
    row.stop?.issued === true && row.stop.sessionMatches === true && !row.cleanupStop;
  if (row.intended === 'success' && primary.length !== 1) return false;
  return primary.some(request => request.status === (row.intended === 'failure' ? 400 : 200));
});
if (!startup.eligible || startup.lazyObservation?.stage !== 'complete' || !allConfirmed) process.exitCode = 1;
