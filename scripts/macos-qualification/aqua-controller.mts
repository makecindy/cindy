import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID, createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { prepareCopy } from './fixture-package.mts';
import { withRegistration, type Instance, type RecoveryPorts } from './aqua-registration.mts';
import { ownerRows, verifyLifecycle, type Observation } from './aqua-lifecycle.mts';
import { renderAgent } from './launchagent-plist.mts';
import { inventory, type Policy } from './verify-candidate.mts';
import { diagnostic } from './diagnostics.mts';

const owner = 'qualification-owner';
const runTool = (file: string, args: string[]) => execFileSync(file,args,{encoding:'utf8',timeout:15_000,stdio:['ignore','pipe','pipe']}).trim();
const blocked = (why: string): never => { throw Object.assign(new Error(why),{blocked:true}); };
const wait = () => delay(1000);
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
function launchPrint(target: string) {
  const r = spawnSync('/bin/launchctl',['print',target],{encoding:'utf8',timeout:5000});
  if (r.status === 0) return r.stdout;
  if (!r.error && /Could not find (service|domain)|Domain does not exist/.test(r.stderr)) return null;
  return blocked('launchd observation unavailable');
}

export function admit(platform: string, user: string, uid: number, approved: number, consoleUid: number) {
  if (platform !== 'darwin' || user !== 'cindy-qualification' || uid < 501 || uid !== approved || uid !== consoleUid)
    blocked('Dedicated console session required');
}

export function assertCandidate(policy: Buffer, pinned: string) {
  if (!/^[0-9a-f]{64}$/.test(pinned) || sha(policy)!==pinned) blocked('Pinned release evidence required');
}

export function recoveryJob(s: Observation & { pid: number; plist: string; argv: string[] }, uid: number) {
  if (s.pid && !s.host) blocked('Process identity not proven');
  if (!s.loaded) return null;
  const instance = s.host && { pid: s.host.pid, started: s.host.started, instanceId: s.host.instanceId };
  return { domain: s.domain, launches: s.launches, lastExit: s.lastExit, uid, plist: s.plist, argv: s.argv, instance };
}

export async function createQualificationMarker(baseUrl: string, token: string, instanceId: string, marker: string) {
  const response = await fetch(baseUrl + '/api/task-tags/execute', {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10000),
    headers: { authorization: 'Bearer ' + token, 'x-cindy-host-instance': instanceId, 'content-type': 'application/json' },
    body: JSON.stringify({ request: { action: 'create', name: marker, color: 'blue' } }),
  });
  assert(response.ok);
}

async function qualify() {
  if (process.platform !== 'darwin' || os.userInfo().username !== 'cindy-qualification') blocked('Dedicated Mac required');
  const uid = process.getuid!(), home = os.userInfo().homedir, domain = 'gui/'+uid;
  if (process.env.HOME===home || process.env.XDT_OFFICIAL_SHARED_PROFILE) blocked('Isolated environment required');
  const configPath = '/Library/Application Support/CindyQualification/policy.json';
  for (let p=configPath; p!=='/'; p=path.dirname(p)) {
    const s=fs.lstatSync(p); assert(!s.isSymbolicLink() && s.uid===0 && !(s.mode&0o022));
  }
  const cfg = JSON.parse(fs.readFileSync(configPath,'utf8'));
  const state = path.join(home,'Library/Application Support/CindyQualification');
  assert(fs.realpathSync(state) === state && fs.statSync(state).uid===uid && !(fs.statSync(state).mode&0o077));
  const sweep = process.argv[2] === 'watch';
  const pending = path.join(state,'deadline.json'), witness = path.join(state,'watch.json');
  const report = path.join(state,'service.json');
  const write = (file:string,value:unknown) => {
    const tmp=file+'.'+randomUUID(); fs.writeFileSync(tmp,JSON.stringify(value),{mode:0o600,flag:'wx'}); fs.renameSync(tmp,file);
  };
  if (sweep && !fs.existsSync(pending)) return;
  const checkConsole=()=>admit(process.platform,os.userInfo().username,uid,cfg.uid,launchPrint(domain)?fs.statSync('/dev/console').uid:-1);
  if (!sweep) checkConsole();
  else assert(uid===cfg.uid && uid>=501);
  if (sweep) {
    const previous=JSON.parse(fs.readFileSync(pending,'utf8'));
    write(witness,{run:previous.run,time:Date.now()});
    if (Date.now()<previous.deadline) return;
    write(report,diagnostic({stage:'service',status:'blocked',reason:'environment'}));
  }
  const load = (file:string) => import(new URL('../../apps/host/src/'+file,import.meta.url).href);
  const ctl = await load('control.mjs'), locks = await load('runtime-lock.ts');
  await withRegistration(state,home,async journal=>{
    let run='', label='', dir='', bundle='', profile='', target='';
    function select(value:string) {
      assert.match(value,/^app\.cindy\.host\.qualification\.[0-9a-f-]{36}$/);
      label=value; run=value.slice(-36); target=domain+'/'+label;
      dir=path.join(state,run); bundle=path.join(dir,'copy'); profile=path.join(dir,'runtime/profile');
    }
    const executable = () => path.join(bundle,'bin/node');
    const count = () => runTool('/bin/ps',['-axww','-o','uid=,command=']).split('\n')
      .filter(s=>s.trimStart().startsWith(uid+' ') && s.includes(bundle+'/')).length;
    const held = (service=false) => {
      if (!fs.existsSync(path.join(profile,service?'cindy-host-service.lock.db':'cindy-host-runtime-'+owner+'.lock.db'))) return false;
      const l=service?locks.acquireHostServiceLease(profile):locks.acquireHostRuntimeLease(profile,owner);
      if (l.held) { l.release(); return false; }
      assert.equal(l.reason,'held-by-other-process'); return true;
    };
    async function observation() {
      const d=launchPrint(domain), job=d && launchPrint(target);
      const field=(name:string)=>job?.match(new RegExp('^\\s*'+name+' = (.+)$','m'))?.[1]?.trim();
      const args=job?.match(/^\s*arguments = \{\n([^}]+)\}/m)?.[1].trim().split('\n').map(s=>s.trim());
      const plist=path.join(home,'Library/LaunchAgents',label+'.plist');
      if (job) { assert.equal(field('path'),plist); assert.deepEqual(args,[path.join(bundle,'cindy-host'),'serve']); }
      const pid=Number(field('pid')), endpoint=ctl.readHostEndpoint(profile);
      let instance=null;
      if (pid && endpoint?.pid===pid) {
        const started=runTool('/bin/ps',['-p',String(pid),'-o','lstart=']);
        assert.equal(Number(runTool('/bin/ps',['-p',String(pid),'-o','uid='])),uid);
        assert(runTool('/usr/sbin/lsof',['-a','-p',String(pid),'-d','txt','-Fn']).split('\n').includes('n'+executable()));
        const status=await ctl.readHostProcessStatus(profile);
        if (status.running===true && status.instanceId===endpoint.instanceId)
          instance={pid,started,instanceId:status.instanceId,owner:status.runtime?.owner,ready:status.runtime?.storage==='ready'};
      }
      const session=d?.match(/^\s*(?:asid|handle) = (\d+)/m)?.[1];
      if (d && !session) blocked('Login session identity unavailable');
      const reason=field('last exit code'), signal=field('last terminating signal');
      const lastExit=reason && /^\d+$/.test(reason)?Number(reason):/kill|^9$/i.test(signal??'')?9:null;
      if (job && !Number.isInteger(Number(field('runs')))) blocked('Launch counter unavailable');
      return {domain:session??null,loaded:!!job,host:instance,pid,launches:Number(field('runs')),lastExit,
        endpointPresent:!!endpoint,ownerLocked:held(),processCount:count(),plist,argv:args??[]};
    }
    async function pinned(i:Instance) {
      const s=await observation(); assert(s.host && s.host.pid===i.pid && s.host.started===i.started && s.host.instanceId===i.instanceId);
      return s;
    }
    const stop=async (i:Instance)=>{
      await pinned(i);
      const endpoint=ctl.readHostEndpoint(profile); assert.equal(endpoint?.instanceId,i.instanceId);
      const token=fs.readFileSync(path.join(profile,'host-api-token'),'utf8').trim();
      const res=await fetch(endpoint.baseUrl+'/control/stop',{method:'POST',redirect:'error',signal:AbortSignal.timeout(5000),
        headers:{authorization:'Bearer '+token,'x-cindy-host-instance':i.instanceId,'content-type':'application/json'},body:JSON.stringify({instanceId:i.instanceId})});
      assert(res.ok); return await res.json() as {stopping:boolean};
    };
    const ports:RecoveryPorts={
      async lookup(v){ select(v); return recoveryJob(await observation(), uid); },
      stop, async waitForExit(){for(let n=0;n<30;n++){if(!count())return;await wait();} blocked('Stop unconfirmed');},
      async bootout(){ runTool('/bin/launchctl',['bootout',target]); },
      async resourcesReleased(){return !ctl.readHostEndpoint(profile) && !count() && !held() && !held(true);},
    };
    await journal.recover(ports);
    if(sweep){fs.rmSync(pending,{force:true});return;}
    select('app.cindy.host.qualification.'+randomUUID());
    const deadline=Date.now()+20*60_000;
    write(pending,{run,deadline}); write(report,diagnostic({stage:'service',status:'blocked',reason:'missing-evidence'}));
    for(let n=0;n<30;n++){if(fs.existsSync(witness)&&JSON.parse(fs.readFileSync(witness,'utf8')).run===run)break;await wait();}
    const checkWitness=()=>{const w=JSON.parse(fs.readFileSync(witness,'utf8'));assert(w.run===run && Math.abs(Date.now()-w.time)<60_000);};
    checkWitness();
    const policyFile=fs.readFileSync(cfg.releasePolicy); assertCandidate(policyFile,cfg.policySha256);
    const policy:Policy=JSON.parse(policyFile.toString());
    const verification=spawnSync(process.execPath,[...process.execArgv,path.join(import.meta.dirname,'verify-candidate.mts'),cfg.original,cfg.releasePolicy,cfg.policySha256],{stdio:'pipe',timeout:10*60_000});
    if(verification.status!==0)blocked('Qualified original not proven');
    fs.mkdirSync(dir,{mode:0o700});fs.mkdirSync(path.join(dir,'logs'));
    const digest=await prepareCopy(cfg.original,bundle,dir,policy.payloadSha256).catch(()=>blocked('Functional copy could not be qualified'));
    const cold=JSON.parse(runTool(path.join(bundle,'cindy-host'),['status','--json']));
    assert(cold.authenticated===true && cold.running===false);
    const deniedMarker=path.join(dir,'runtime/denials');
    const noDenials=()=>{if(fs.existsSync(deniedMarker))blocked('Process guard denied an auxiliary entry');};
    noDenials();
    assert.equal((await inventory(bundle)).digest,digest);
    const xml=renderAgent(bundle,dir,label);
    checkConsole();assert(!launchPrint(target)); const plist=await journal.prepare(run,bundle,digest,xml);
    try {
      runTool('/bin/launchctl',['bootstrap',domain,plist]);
      for(let n=0;n<60;n++){if((await observation()).host?.ready)break;await wait();}
      const marker='qualification-'+run;
      let rows: ReturnType<typeof ownerRows> | undefined;
      await verifyLifecycle({now:Date.now,wait,async sample(){checkWitness();noDenials();return observation();},
        expectRestart:journal.expectRestart,
        async crash(i){assert.equal((await inventory(bundle)).digest,digest);await pinned(i);
          fs.writeFileSync(path.join(dir,'runtime/crash-instance'),i.instanceId,{flag:'wx',mode:0o600});},
        restarted:journal.record,stop,disable:()=>journal.recover(ports)},deadline,owner,async i=>{
        journal.record(i);await pinned(i);assert(held()&&held(true)); const ep=ctl.readHostEndpoint(profile);
        rows=ownerRows(path.join(profile,'cindy-'+owner+'.db'),marker,marker+'-other','tag');
        const token = fs.readFileSync(path.join(profile, 'host-api-token'), 'utf8').trim();
        await createQualificationMarker(ep.baseUrl, token, i.instanceId, marker);
        rows(1,0);
        const rival=spawnSync(path.join(bundle,'cindy-host'),['serve'],{encoding:'utf8',timeout:15_000});
        assert(!rival.error && rival.status!==0 && rival.stderr.includes('held-by-other-process'));
        await pinned(i);rows(1,0);
      },()=>{assert(rows);rows(1,0);});
    }finally{await journal.recover(ports);}
    write(report,diagnostic({status:'passed',stage:'service',commit:policy.commit,artifactSha256:digest,writers:1,ownerMatches:true,endpointPresent:false}));
    fs.unlinkSync(pending);
    console.log(fs.readFileSync(report,'utf8'));
  });
}
function invokedDirectly(entry: string | undefined) {
  if (!entry) return false;
  const modulePath = fileURLToPath(import.meta.url);
  try { return fs.realpathSync(modulePath) === fs.realpathSync(entry); }
  catch { return path.resolve(modulePath) === path.resolve(entry); }
}

if (invokedDirectly(process.argv[1])) qualify().catch(e=>{
  console.log(JSON.stringify(diagnostic({status:e.blocked || e.code==='ENOENT'?'blocked':'failed',stage:'service'})));process.exitCode=4;
});
