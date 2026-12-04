import { listenFetchLoopback } from '../../../../packages/maker-core/scripts/performance/fetch-loopback.mjs';
import assert from 'node:assert/strict';
import {createHash,randomBytes} from 'node:crypto';
import {mkdtemp,rm,readFile,readdir,realpath,writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {tmpdir} from 'node:os';
import JSZip from 'jszip';
import {chromium} from 'playwright-core';
import {collectDesktopWhoamiReport} from '../../../../scripts/desktop-whoami.mjs';
import {main,ownsBenchmarkInstance} from './full-desktop-startup.mjs';

const root=fileURLToPath(new URL('../../../../',import.meta.url));
const evidence=path.resolve(root,'../../outputs/cindy-performance-benchmark');
const [name,...rest]=process.argv.slice(2);
assert(!rest.length && /^s1-lazy-[a-z0-9-]{1,48}$/.test(name));
assert.equal((await realpath(evidence)).toLowerCase(),evidence.toLowerCase());
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const save=(dir,key,bytes)=>writeFile(path.join(dir,key),bytes,{flag:'wx'});
const sandbox='s1lazy_'+randomBytes(8).toString('hex');

async function capture({pid,profileDir,processCreatedAtEpochMs,out}){
  const r={pid,processCreatedAtEpochMs,stage:'ownership',sameMain:false,reportId:null,
    A2:{runtimeMs:null,reason:'fresh-profile-no-approved-synthetic-plugin'},
    A3:{initializeMs:null,reason:'no-activated-fixture-mcp-session'},
    A4:{rendererInvokeMs:null,acceptedSockets:0,requests:0,valid:false,oauthMs:null,
      registryCacheMs:null,dnsMs:null,tcpConnectMs:null,tlsMs:null},cleanup:null};
  let browser,page,recordingId,server,scratch;
  try {
    const who=collectDesktopWhoamiReport({rootDir:root,userDataDir:profileDir});
    assert(who.processScan.ok && who.instances.some(i=>ownsBenchmarkInstance(i,{pid,profileDir,processCreatedAtEpochMs}) && i.ready && i.commitVerified && i.commit===who.expected.commit));
    r.stage='owned-devtools-port';
    const [port,ws] = (await readFile(path.join(profileDir,'DevToolsActivePort'),'utf8')).trim().split(/\r?\n/);
    assert(/^\d+$/.test(port) && +port>1023 && +port<65536 && /^\/devtools\/browser\/[a-f0-9-]+$/i.test(ws));
    browser=await chromium.connectOverCDP('ws://127.0.0.1:'+port+ws,{timeout:7000});
    const cdp=await browser.newBrowserCDPSession();
    assert.equal((await cdp.send('SystemInfo.getProcessInfo')).processInfo.find(p=>p.type==='browser')?.id,pid);
    await cdp.detach();
    r.sameMain=true;
    r.stage='mock-main-page';
    const candidates=browser.contexts().flatMap(c=>c.pages()).filter(p=>{
      const u=new URL(p.url());
      return u.protocol==='http:' && ['localhost','127.0.0.1'].includes(u.hostname) && !u.search && u.hash.startsWith('#/cc-agent/ui-mock-');
    });
    assert.equal(candidates.length,1);
    [page]=candidates;
    r.stage='main-window-recording';
    const command=op=>page.evaluate(op=>window.electronAPI.performanceTrace.command(op),op);
    assert.equal((await command('state')).phase,'idle');
    const started=await command('start');
    assert.equal(started.phase,'recording');
    recordingId=started.reportId;
    assert(/^GLOBAL-[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(recordingId));
    r.reportId=recordingId;
    r.stage='inspect-package';
    scratch=await mkdtemp(path.join(tmpdir(),'cindy-s1-package-'));
    const zip=new JSZip();
    const date=new Date(2000,0,1);
    zip.file('ghost.json',JSON.stringify({schemaVersion:2,id:'fixture-lazy-inspect',name:'Fixture',
      version:'1.0.0',kind:'chip',entry:'main.js',slots:['tool'],tools:[{name:'fixture_probe',description:'Fixture'}]}),{date});
    zip.file('main.js','// inert fixture',{date});
    const bytes=await zip.generateAsync({type:'nodebuffer'});
    const file=path.join(scratch,'fixture.cindy');
    await writeFile(file,bytes,{flag:'wx'});
    r.A2.fixtureSha=sha(bytes);
    const inspection=await page.evaluate(async ({file,hash})=>{
      const start=performance.now();
      const result=await window.electronAPI.ghosts.inspect(file);
      return {inspectInvokeMs:performance.now()-start,inspectedExactPackage:result.packageSha256===hash};
    },{file,hash:r.A2.fixtureSha});
    Object.assign(r.A2,inspection);
    assert(r.A2.inspectedExactPackage);
    r.stage='provider-discovery';
    server=createServer((req,res)=>{
      if(req.url!=='/v1/models'||req.method!=='GET'||req.headers.authorization||req.headers['x-api-key']){
        res.writeHead(400).end();return;
      }
      r.A4.requests++;
      res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({data:[{id:'s1-local-fixture',object:'model'}]}));
    });
    const fixturePort = await listenFetchLoopback(server);
    server.on('connection',()=>r.A4.acceptedSockets++);
    const receipt=await page.evaluate(async baseUrl=>{
      const t=performance.now();
      const result=await window.electronAPI.maker.fetchProviderModels({agent:'pi',authMethod:'none',
        baseUrl,modelsUrl:baseUrl+'/v1/models',apiKey:null,redirect:'error'});
      return {rendererInvokeMs:performance.now()-t,valid:result.ok===true && result.models?.some(m=>m.id==='s1-local-fixture')===true};
    },'http://127.0.0.1:'+fixturePort);
    Object.assign(r.A4,receipt);
    r.stage='trace-export';
    const stopped = await page.evaluate(async id => {
      const deadline = performance.now() + 5_000;
      for (;;) {
        const state = await window.electronAPI.performanceTrace.command('stop-if-idle', id);
        if (state.phase === 'ready') return state;
        if (state.phase !== 'recording' || performance.now() >= deadline)
          throw new Error('Owned trace did not reach an idle stop boundary');
        await new Promise(resolve => setTimeout(resolve, 50));
      }
    }, recordingId);
    assert.equal(stopped.phase,'ready');
    assert.equal(stopped.reportId,recordingId);
    recordingId=null;
    const owners=path.join(profileDir,'owners');
    const receipts=[];
    for(const e of await readdir(owners,{withFileTypes:true})){
      if(!e.isDirectory()) continue;
      const dir=path.join(owners,e.name,'diagnostics','performance-traces',r.reportId);
      try{
        const raw=await readFile(path.join(dir,'report.json'));
        const otel=await readFile(path.join(dir,'otel-traces.json'));
        receipts.push({raw,otel});
      } catch(err){if(err.code!=='ENOENT') throw err;}
    }
    assert.equal(receipts.length,1);
    const {raw,otel}=receipts[0];
    const report=JSON.parse(raw);
    assert.equal(report.reportId,r.reportId);
    assert.deepEqual(report.otel.resourceSpans,JSON.parse(otel).resourceSpans);
    await save(out,'lazy-trace.json',raw);
    await save(out,'lazy-otel.json',otel);
    r.traceSha=sha(raw);r.otelSha=sha(otel);
    r.traceHealth={partial:report.partial,dropped:report.otel.droppedSpans,incomplete:report.otel.incompleteSpans};
    r.stage='validate-provider-receipt';
    assert(r.A4.valid && r.A4.requests===1);
    r.stage='complete';
  } catch(err){
    r.failed=true;
    r.errorCode=err.code??err.name;
  } finally {
    if(recordingId && page){
      r.cleanup=await page.evaluate(async id=>{
        const t=window.electronAPI.performanceTrace;
        const current=await t.command('state');
        if(current.reportId!==id || current.phase!=='recording')return 'no-owned-active-recording';
        await t.command('stop');return 'owned-recording-stopped';
      },recordingId).catch(()=> 'stop-unconfirmed');
    }
    if(server){server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
    if(browser)await browser.close();
    if(scratch)await rm(scratch,{recursive:true,maxRetries:3});
    await save(out,'lazy-receipt.json',JSON.stringify(r,null,2)+'\n');
  }
  return r;
}

// Bootstrap accepts two to five decimal digits; Chromium parses 00 as zero and
// writes the OS-selected port and browser WebSocket to this fresh profile.
process.env.XDT_CDP_PORT='00';
const startup=await main(['--profile','fresh','--sandbox',sandbox,'--hardware-id','local-anonymous',
  '--out',path.join(evidence,name)],capture);
if(startup.lazyObservation?.stage!=='complete') process.exitCode=1;
