#!/usr/bin/env node
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {readFile,readdir,lstat,mkdir,writeFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';

const here=path.dirname(fileURLToPath(import.meta.url)),suite=path.resolve(here,'../suite.mjs');
const modes=['off','normal','deep'];
const finite=v=>typeof v==='number'&&Number.isFinite(v)&&v>=0;
const key=p=>p.pid+'/'+p.birth;
const canonical=v=>JSON.stringify(v&&typeof v==='object'&&!Array.isArray(v)?Object.fromEntries(Object.keys(v).sort().map(k=>[k,JSON.parse(canonical(v[k]))])):Array.isArray(v)?v.map(x=>JSON.parse(canonical(x))):v??null);
const sha=v=>createHash('sha256').update(v).digest('hex');
const json=v=>JSON.stringify(v,null,2)+'\n';
const median=a=>{const s=[...a].sort((x,y)=>x-y);return s.length?(s[Math.floor((s.length-1)/2)]+s[Math.floor(s.length/2)])/2:null;};

export function overheadPlan(config,{repeats=3,intervalMs=1000,timeoutMs=1800000}={}) {
  assert(Number.isInteger(repeats)&&repeats>=3&&repeats<=10,'At least three, at most ten independent repeats per mode');
  assert(Number.isInteger(intervalMs)&&intervalMs>=500&&intervalMs<=10000,'Sampling interval must be 500..10000 ms');
  assert(Number.isInteger(timeoutMs)&&timeoutMs>=60000&&timeoutMs<=3600000,'Per-mode timeout must be 60000..3600000 ms');
  assert(config.manifest&&config.profileSource,'Candidate manifest and anonymous profile required');
  assert(!config.drivers||canonical(config.drivers)===canonical(['memory']),'Only the fixed memory workload is supported');
  const base={...config,drivers:['memory'],cycles:1};
  delete base.collectionConfig;delete base.collectionEnabled;delete base.privateMemoryDiagnostics;
  assert(!base.collectionConfigByScene&&!base.collectionRetentionByScene,'Per-scene overrides would confound the mode comparison');
  const entries=[];
  for(let repeat=0;repeat<repeats;repeat++)for(let n=0;n<3;n++) {
    // Rotating order reduces a fixed warm-cache/order bias; it does not control OS cache.
    const mode=modes[(n+repeat)%3];
    entries.push({mode,repeat:repeat+1,config:{...base,collectionEnabled:mode!=='off',collectionConfig:{enabled:mode!=='off'},privateMemoryDiagnostics:mode==='deep'}});
  }
  return {schema:'cindy-observation-overhead-plan-v1',base,entries,repeats,intervalMs,timeoutMs,maxSamples:Math.ceil(timeoutMs/intervalMs)+4};
}

export function validateLaunch(launch,build) {
  assert(launch?.mode==='open-local'&&!launch.accountHome,'Only a new owned anonymous launch is supported');
  assert(/^[a-f0-9-]{36}$/.test(launch.id)&&launch.marker==='suite-'+launch.id,'Launch marker mismatch');
  assert(Number.isSafeInteger(launch.pid)&&launch.pid>0&&launch.processIdentity?.pid===launch.pid,'Launch PID mismatch');
  assert(Number.isFinite(Date.parse(launch.processIdentity.createdUtc))&&/^[a-f0-9]{64}$/.test(launch.processIdentity.processInstanceId),'Missing OS process generation');
  assert(launch.exeSha256===build.exeSha256&&launch.asarSha256===build.asarSha256,'Launch build mismatch');
  assert(path.resolve(launch.exe).toLowerCase()===path.resolve(build.packageDir,'Cindy.exe').toLowerCase(),'Launch executable mismatch');
  return launch;
}

// All OS queries start from the exact owned PID/generation. No process-name search,
// command-line persistence, global environment mutation or unrelated process kill.
const samplerScript=String.raw`
$ErrorActionPreference='Stop'
$known=@{}
$seeded=$false
$gateUsed=$false
function Lookup($target){
 $lookupErrors=@();$process=Get-Process -Id $target -ErrorAction SilentlyContinue -ErrorVariable lookupErrors
 foreach($entry in $lookupErrors){if($entry.FullyQualifiedErrorId -notlike 'NoProcessFoundForGivenId,*'){throw $entry}}
 return $process
}
function Row($p){ [pscustomobject]@{pid=$p.Id;birth=$p.StartTime.ToUniversalTime().Ticks.ToString();createdUtc=$p.StartTime.ToUniversalTime().ToString('o');cpuSeconds=$p.TotalProcessorTime.TotalSeconds;privateBytes=$p.PrivateMemorySize64} }
function Diagnostic($stage,$reason,$role,$target,$err){
 $class='other';$e=$err.Exception
 for($i=0;$i -lt 4 -and $null -ne $e;$i++){$name=$e.GetType().Name;if($name -in @('Win32Exception','InvalidOperationException','CimException','UnauthorizedAccessException','ArgumentException')){$class=$name;break};$e=$e.InnerException}
 [pscustomobject]@{stage=$stage;reasonCode=$reason;processRole=$role;pid=$target;exceptionClass=$class}
}
function AddDiagnostic($entry){
 if($script:diagnostics.Count -lt 127){$script:diagnostics+=$entry}
 elseif($script:diagnostics.Count -eq 127){$script:diagnostics+=[pscustomobject]@{stage='response-encode';reasonCode='diagnostic-budget';processRole='sampler';pid=$PID;exceptionClass='other'}}
}
while($null -ne ($line=[Console]::ReadLine())) {
 $stage='request-parse';$reason='unknown-sampler-error';$role='unknown';$target=0;$diagnostics=@();$fatal=$false;$sequence=0
 try {
  $request=$line|ConvertFrom-Json
  $sequence=$request.sequence
  if(!$seeded){foreach($prior in @($request.known)){$known[[int]$prior.pid]=[string]$prior.birth};$seeded=$true}
  $stage='root-identity';$role='root';$target=[int]$request.pid
  $root=Lookup ([int]$request.pid)
  $rootPath=$null
  if($root){
   if($root.StartTime.ToUniversalTime().Ticks -ne ([DateTime]::Parse($request.createdUtc).ToUniversalTime().Ticks)){$reason='root-generation-mismatch';$fatal=$true;throw 'identity'}
   $rootPath=$root.Path
   if($rootPath -ine $request.exe){$reason='root-path-mismatch';$fatal=$true;throw 'identity'}
  }
  $rows=@();$seen=@{};$activeCount=0;$queue=[Collections.Generic.Queue[object]]::new()
  if($root){$queue.Enqueue(@{pid=$root.Id})}
  foreach($priorTarget in @($known.Keys)){if(!$root -or $priorTarget -ne $root.Id){$queue.Enqueue(@{pid=[int]$priorTarget})}}
  while($queue.Count -gt 0){
   $candidate=$queue.Dequeue();$target=[int]$candidate.pid;if($seen.ContainsKey($target)){continue};$seen[$target]=$true
   $stage='process-identity';$role=if($target -eq [int]$request.pid){'root'}else{'owned-descendant'};$reason='unknown-sampler-error'
   if($seen.Count -gt 1024){$reason='generation-budget';$fatal=$true;throw 'budget'}
   $p=Lookup $target
   if(!$p){if(!$known.ContainsKey($target)){AddDiagnostic ([pscustomobject]@{stage='process-identity';reasonCode='process-exited-during-read';processRole=$role;pid=$target;exceptionClass='other'})};continue}
   $activeCount++;if($activeCount -gt 128){$reason='process-budget';$fatal=$true;throw 'budget'}
   try{
   $birth=$p.StartTime.ToUniversalTime().Ticks.ToString()
   if($target -eq [int]$request.pid -and [long]$birth -ne ([DateTime]::Parse($request.createdUtc).ToUniversalTime().Ticks)){$reason='root-generation-mismatch';$fatal=$true;throw 'identity'}
   if($known.ContainsKey($target) -and $known[$target] -ne $birth){$reason='pid-reused';$fatal=$true;throw 'identity'}
   if(!$known.ContainsKey($target) -and $target -ne [int]$request.pid){
    # Win32_Process CreationDate has microsecond granularity; StartTime has
    # 100ns ticks. Compare exact truncated microseconds, never a fuzzy window.
    $exactTicks=[long]$birth;$cimTicks=[long]$candidate.cimBirthTicks
    if(!$candidate.cimBirthTicks -or ($exactTicks-($exactTicks%10)) -ne ($cimTicks-($cimTicks%10))){AddDiagnostic ([pscustomobject]@{stage='process-identity';reasonCode='child-generation-unconfirmed';processRole=$role;pid=$target;exceptionClass='other'});continue}
    if(!$candidate.parentBirthTicks -or $exactTicks -lt [long]$candidate.parentBirthTicks){AddDiagnostic ([pscustomobject]@{stage='process-identity';reasonCode='child-parent-generation-unconfirmed';processRole=$role;pid=$target;exceptionClass='other'});continue}
   }
   if($p.StartTime.ToUniversalTime().Ticks -lt ([DateTime]::Parse($request.createdUtc).ToUniversalTime().Ticks)){$reason='descendant-before-owner';$fatal=$true;throw 'identity'}
   $known[$target]=$birth;if($known.Count -gt 512){$reason='generation-budget';$fatal=$true;throw 'budget'}
   $stage='process-metrics'
   # Explicit bounded integration gate: tests terminate their own child after
   # identity read. Production never sends this option; no kill occurs here.
   if(!$gateUsed -and $request.testBeforeMetrics -and $target -eq [int]$request.testBeforeMetrics.pid){
    $gateUsed=$true;[IO.File]::WriteAllText($request.testBeforeMetrics.ready,'ready');$gate=[Diagnostics.Stopwatch]::StartNew()
    while(!(Test-Path -LiteralPath $request.testBeforeMetrics.resume)){if($gate.ElapsedMilliseconds -ge 5000){throw 'test-gate-timeout'};Start-Sleep -Milliseconds 10}
    $p.Refresh();if(!(Lookup $target)){throw 'exited-during-read'}
   }
   $rows+=Row $p
   }catch{
    if($fatal){throw}
    $alive=Lookup $target
    if(!$alive){$reason='process-exited-during-read'}elseif($_.Exception -is [UnauthorizedAccessException]){$reason='access-denied'}
    AddDiagnostic (Diagnostic $stage $reason $role $target $_)
    continue
   }
   $stage='child-enumeration';$reason='cim-query-failed'
   $parentBefore=Lookup $target
   if(!$parentBefore -or $parentBefore.StartTime.ToUniversalTime().Ticks.ToString() -ne $birth){AddDiagnostic ([pscustomobject]@{stage=$stage;reasonCode='parent-generation-unconfirmed';processRole=$role;pid=$target;exceptionClass='other'});continue}
   $children=@(Get-CimInstance Win32_Process -Filter ('ParentProcessId='+$target))
   $parentAfter=Lookup $target
   $parentAfterBirth=if($parentAfter){$parentAfter.StartTime.ToUniversalTime().Ticks.ToString()}else{$null}
   if($request.testChildIdentity -and $request.testChildIdentity.kind -eq 'parent-enumeration' -and @($children|Where-Object {$_.ProcessId -eq [int]$request.testChildIdentity.pid}).Count){$parentAfterBirth=([long]$birth+10).ToString()}
   # Both witnesses must be the same exact parent generation. A replacement
   # parent can have perfectly valid new children; discard that entire batch.
   if($parentAfterBirth -ne $birth){AddDiagnostic ([pscustomobject]@{stage=$stage;reasonCode='parent-generation-unconfirmed';processRole=$role;pid=$target;exceptionClass='other'});continue}
   foreach($c in $children){
    if($queue.Count -ge 512){$reason='generation-budget';$fatal=$true;throw 'budget'}
    $cimBirth=if($c.CreationDate){$c.CreationDate.ToUniversalTime().Ticks}else{$null};$parentBirth=[long]$birth
    # Explicit identity-mismatch injection for real owned-child integration.
    if($request.testChildIdentity -and [int]$c.ProcessId -eq [int]$request.testChildIdentity.pid){
     if($request.testChildIdentity.kind -eq 'cim-birth'){$cimBirth=[long]$cimBirth+10}
     if($request.testChildIdentity.kind -eq 'parent-birth'){$parentBirth=[long]$cimBirth+100}
    }
    $queue.Enqueue(@{pid=[int]$c.ProcessId;cimBirthTicks=$cimBirth;parentBirthTicks=$parentBirth;parentPid=$target})
   }
  }
  # A process object can remain truthy after its root exits during metrics.
  # Distinguish observed disappearance from an unreadable still-live root.
  $rootState='exited';$rootPresent=$false
  if(@($rows|Where-Object {$_.pid -eq [int]$request.pid}).Count){$rootState='present';$rootPresent=$true}
  elseif($root){$stage='root-identity';$role='root';$target=[int]$request.pid;$reason='unknown-sampler-error';$remaining=Lookup $target
   if($remaining){
    if($remaining.StartTime.ToUniversalTime().Ticks -ne ([DateTime]::Parse($request.createdUtc).ToUniversalTime().Ticks)){$reason='root-generation-mismatch';$fatal=$true;throw 'identity'}
    $rootState='unknown';$rootPresent=$null
   }
  }
  $stage='observer-metrics';$reason='unknown-sampler-error';$role='sampler';$target=$PID
  $probe=Get-Process -Id $PID
  $observers=@();foreach($observer in @($request.observers)){$role=[string]$observer.role;$target=[int]$observer.pid;$p=Lookup $target;if($p){$row=Row $p;$row|Add-Member -NotePropertyName role -NotePropertyValue $role;$observers+=$row}}
  $at=[Diagnostics.Stopwatch]::GetTimestamp()*1000.0/[Diagnostics.Stopwatch]::Frequency
  $stage='response-encode'
  $role='sampler';$target=$PID
  @{sequence=$sequence;attemptStatus=$(if($diagnostics.Count){'partial'}else{'complete'});fatal=$false;diagnostics=@($diagnostics);rootState=$rootState;rootPresent=$rootPresent;rows=@($rows);probe=(Row $probe);observers=@($observers);atMs=$at;atUtc=[DateTime]::UtcNow.ToString('o')}|ConvertTo-Json -Depth 5 -Compress|ForEach-Object{[Console]::WriteLine($_)}
 }catch{
  if($stage -eq 'root-identity'){
   $fatal=$true
   # A dead root can expose a null Path or throw on StartTime. Preserve a gap,
   # not a false executable mismatch; actual wrong birth/path stays fatal.
   $absent=$false;try{$absent=$null -eq (Lookup ([int]$request.pid))}catch{}
   if(($reason -eq 'unknown-sampler-error' -or ($reason -eq 'root-path-mismatch' -and !$rootPath)) -and $absent){$reason='process-exited-during-read';$fatal=$false}
  }
  AddDiagnostic (Diagnostic $stage $reason $role $target $_)
  @{sequence=$sequence;attemptStatus='failed';fatal=$fatal;diagnostics=@($diagnostics)}|ConvertTo-Json -Depth 5 -Compress|ForEach-Object{[Console]::WriteLine($_)}
 }
}`;

const diagnosticStages=new Set(['request-parse','root-identity','process-identity','process-metrics','child-enumeration','observer-metrics','response-encode']);
const diagnosticReasons=new Set(['unknown-sampler-error','root-generation-mismatch','root-path-mismatch','process-budget','pid-reused','descendant-before-owner','generation-budget','process-exited-during-read','access-denied','cim-query-failed','diagnostic-budget','child-generation-unconfirmed','child-parent-generation-unconfirmed','parent-generation-unconfirmed']);
const diagnosticClasses=new Set(['other','Win32Exception','InvalidOperationException','CimException','UnauthorizedAccessException','ArgumentException']);
export function validateSamplerDiagnostics(value){
 assert(['complete','partial','failed'].includes(value?.attemptStatus)&&typeof value.fatal==='boolean'&&Array.isArray(value.diagnostics)&&value.diagnostics.length<=128,'Sampler diagnostic envelope invalid');
 for(const d of value.diagnostics)assert(d&&Object.keys(d).every(k=>['stage','reasonCode','exceptionClass','processRole','pid'].includes(k))&&diagnosticStages.has(d.stage)&&diagnosticReasons.has(d.reasonCode)&&diagnosticClasses.has(d.exceptionClass)&&['root','owned-descendant','wrapper','workload-driver','sampler','unknown'].includes(d.processRole)&&Number.isSafeInteger(d.pid)&&d.pid>=0,'Sampler diagnostic invalid');
 assert(value.attemptStatus==='complete'?value.diagnostics.length===0&&!value.fatal:value.diagnostics.length>0,'Sampler diagnostic completeness invalid');
}

export function createOwnedTreeSampler({driverPid,known=[],testBeforeMetrics,testChildIdentity}={}) {
  assert(known.length<=512&&known.every(p=>Number.isSafeInteger(p.pid)&&p.pid>0&&typeof p.birth==='string'),'Invalid prior owned generation set');
  if(testBeforeMetrics)assert(Number.isSafeInteger(testBeforeMetrics.pid)&&testBeforeMetrics.pid>0&&['ready','resume'].every(k=>typeof testBeforeMetrics[k]==='string'&&path.isAbsolute(testBeforeMetrics[k])),'Invalid integration gate');
  if(testChildIdentity)assert(Number.isSafeInteger(testChildIdentity.pid)&&testChildIdentity.pid>0&&['cim-birth','parent-birth','parent-enumeration'].includes(testChildIdentity.kind),'Invalid integration identity case');
  const observers=[{pid:process.pid,role:'wrapper'},...(Number.isSafeInteger(driverPid)&&driverPid>0?[{pid:driverPid,role:'workload-driver'}]:[])];
  const child=spawn('powershell.exe',['-NoLogo','-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(samplerScript,'utf16le').toString('base64')],{windowsHide:true,stdio:['pipe','pipe','pipe']});
  const lines=createInterface({input:child.stdout});let waiting,closed=false,dead=false,sequence=0,identityLost=false;
  const exit=new Promise(resolve=>{child.once('exit',()=>{dead=true;resolve();});child.once('error',()=>{dead=true;resolve();});});
  const fail=e=>{waiting?.reject(e);waiting=null;};
  child.on('error',fail);child.on('exit',()=>fail(Error('Sampler exited')));child.stdin.on('error',fail);child.stderr.on('data',()=>{});
  lines.on('line',line=>{const w=waiting;if(!w)return;waiting=null;try{assert(Buffer.byteLength(line)<256*1024,'Sampler response budget');const v=JSON.parse(line.replace(/^\uFEFF/,''));assert(v.sequence===sequence,'Sampler sequence mismatch');validateSamplerDiagnostics(v);identityLost||=v.fatal===true;w.resolve(v);}catch(e){w.reject(e);}});
  return {
    read(launch){assert(!waiting&&!closed&&!identityLost,'Sampler is closed, identity lost or already has an in-flight read');sequence++;return new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>{closed=true;fail(Error('Sampler deadline'));child.kill();},15000);
      waiting={resolve:v=>{clearTimeout(timer);resolve(v);},reject:e=>{clearTimeout(timer);reject(e);}};
      child.stdin.write(JSON.stringify({sequence,pid:launch.pid,createdUtc:launch.processIdentity.createdUtc,exe:launch.exe,observers,known,...(testBeforeMetrics?{testBeforeMetrics}:{}),...(testChildIdentity?{testChildIdentity}:{})})+'\n',e=>{if(e)fail(e);});
    });},
    async close(){closed=true;fail(Error('Sampler closing'));child.stdin.end();let timer;try{await Promise.race([exit,new Promise(resolve=>{timer=setTimeout(()=>{if(!dead)child.kill();resolve();},2000);})]);if(!dead)await Promise.race([exit,delay(2000).then(()=>{throw Error('Sampler cleanup unconfirmed');})]);}finally{clearTimeout(timer);lines.close();}}
  };
}

/** Public collector boundary, dependency-injected only for deterministic tests. */
export async function observeOwnedRun({readLaunch,sampler,finished,intervalMs,maxSamples,now=()=>performance.now(),wait=delay}) {
  const samples=[],issues=[],attempts=[];let launch,last=now(),rootGone=false,finishedAt,inFlight=null;
  try {
    for(let n=0;n<maxSamples;n++) {
      launch??=await readLaunch();
      if(launch){
        const before=now();inFlight={sequence:attempts.length+1,startedAtMs:before};
        const snapshot=await sampler.read(launch),after=now();
        const status=snapshot.attemptStatus??'complete';
        if(snapshot.attemptStatus)validateSamplerDiagnostics(snapshot);
        const attempt={sequence:attempts.length+1,status,startedAtMs:before,endedAtMs:after,clockDomain:'driver:'+process.pid,diagnostics:snapshot.diagnostics??[]};attempts.push(attempt);
        if(status!=='complete')issues.push(...attempt.diagnostics.map(d=>'sampler:'+d.stage+':'+d.reasonCode));
        if(snapshot.fatal){issues.push('sampler-identity-or-budget-fatal');break;}
        if(status!=='failed'){
        assert(Array.isArray(snapshot.rows)&&snapshot.rows.length<=128&&finite(snapshot.atMs),'Invalid sampler response');
        assert(snapshot.rows.every(p=>Number.isSafeInteger(p.pid)&&p.pid>0&&typeof p.birth==='string'&&finite(p.cpuSeconds)&&finite(p.privateBytes)),'Malformed process sample');
        assert(new Set(snapshot.rows.map(p=>p.pid)).size===snapshot.rows.length,'Duplicate sampled PID');
        if(snapshot.rootPresent){const root=snapshot.rows.find(p=>p.pid===launch.pid);assert(root&&Date.parse(root.createdUtc)===Date.parse(launch.processIdentity.createdUtc),'Root generation mismatch');}
        if(rootGone&&snapshot.rootPresent)throw Error('Owner reappeared after exit');
        rootGone||=snapshot.rootPresent===false;
        samples.push({...snapshot,attemptSequence:attempt.sequence,attemptStatus:status,readWallMs:after-before});
        if(finished()&&status==='complete'&&!snapshot.rootPresent&&snapshot.rows.length===0)break;
        }
        inFlight=null;
      }else if(finished())break;
      if(finished()){finishedAt??=now();if(now()-finishedAt>=10000){issues.push('owned-processes-remain-after-driver');break;}}
      if(n===maxSamples-1)issues.push('sample-budget-exhausted');
      const next=last+intervalMs;await wait(Math.max(0,next-now()));last=now();
    }
  }catch(error){
    const reason=['Sampler deadline','Sampler exited','Owner reappeared after exit','Root generation mismatch','Invalid sampler response','Malformed process sample','Duplicate sampled PID'].includes(error.message)?error.message:'sampler-transport-or-validation-failed';
    issues.push(reason);const attempt={sequence:inFlight?.sequence??attempts.length+1,status:'failed',startedAtMs:inFlight?.startedAtMs??now(),endedAtMs:now(),clockDomain:'driver:'+process.pid,reason,diagnostics:[]};
    if(attempts.at(-1)?.sequence===attempt.sequence)attempts[attempts.length-1]=attempt;else attempts.push(attempt);
  }finally{try{await sampler.close();}catch{issues.push('sampler-close-failed');}}
  return {launch,samples,issues,attempts,requestedIntervalMs:intervalMs};
}

export function summarizeObservation({samples,issues=[],attempts=[],requestedIntervalMs}) {
  const errors=[...issues],processes=new Map(),births=new Map(),intervals=[],cpuIntervals=[];let cpu=0,peak=null,cpuPairs=0;
  for(const [index,s]of samples.entries()){
    if(index&&s.atMs<=samples[index-1].atMs)errors.push('nonmonotonic-clock');
    if(index&&s.atMs>samples[index-1].atMs)intervals.push(s.atMs-samples[index-1].atMs);
    const complete=!s.attemptStatus||s.attemptStatus==='complete';
    if(!complete)errors.push('partial-sample');
    // Empty samples can prove exit but cannot establish a live resource peak.
    else if(s.rows.length)peak=Math.max(peak??0,s.rows.reduce((n,p)=>n+p.privateBytes,0));
    for(const p of s.rows){if(births.has(p.pid)&&births.get(p.pid)!==p.birth)errors.push('pid-reused');births.set(p.pid,p.birth);
      const sequence=s.attemptSequence??index+1,previous=processes.get(key(p));if(previous){if(p.cpuSeconds<previous.last.cpuSeconds)errors.push('cpu-counter-regressed');else if(complete&&previous.complete&&sequence===previous.sequence+1&&s.atMs>previous.lastAtMs){const delta=p.cpuSeconds-previous.last.cpuSeconds;cpu+=delta;cpuPairs++;cpuIntervals.push({pid:p.pid,birth:p.birth,fromAttempt:previous.sequence,toAttempt:sequence,wallMs:s.atMs-previous.lastAtMs,cpuSeconds:delta});}previous.last=p;previous.lastAtMs=s.atMs;previous.samples++;previous.sequence=sequence;previous.complete=complete;}
      else processes.set(key(p),{first:p,last:p,firstAtMs:s.atMs,lastAtMs:s.atMs,samples:1,sequence,complete});
    }
  }
  const first=samples[0],last=samples.at(-1),wallMs=last&&first?last.atMs-first.atMs:null;
  if(samples.length<2)errors.push('insufficient-samples');
  if(peak===null)errors.push('live-memory-sample-missing');
  const cleanupConfirmed=last?.rootPresent===false&&last.rows.length===0&&(!last.attemptStatus||last.attemptStatus==='complete');
  if(!cleanupConfirmed)errors.push('owned-process-exit-unconfirmed');
  const probeFirst=first?.probe,probeLast=last?.probe;
  const probeMatched=probeFirst&&probeLast&&key(probeFirst)===key(probeLast)&&probeLast.cpuSeconds>=probeFirst.cpuSeconds;
  const probePeaks=samples.map(s=>s.probe?.privateBytes).filter(finite);
  if(!probeMatched)errors.push('observer-generation-unconfirmed');
  const adjacentCpu=pick=>{let total=0,count=0;for(let i=1;i<samples.length;i++){const a=samples[i-1],b=samples[i],x=pick(a),y=pick(b);if((a.attemptStatus??'complete')==='complete'&&(b.attemptStatus??'complete')==='complete'&&(b.attemptSequence??i+1)===(a.attemptSequence??i)+1&&x&&y&&key(x)===key(y)&&finite(y.cpuSeconds-x.cpuSeconds)&&b.atMs>a.atMs){total+=y.cpuSeconds-x.cpuSeconds;count++;}}return count?total:null;};
  const observers=['wrapper','workload-driver'].map(role=>{const rows=samples.flatMap(s=>(s.observers??[]).filter(p=>p.role===role));if(!rows.length)return {role,observed:false};const a=rows[0],matched=rows.every(p=>key(p)===key(a));if(!matched)errors.push('observer-pid-reused');return {role,observed:true,pid:a.pid,birth:a.birth,cpuSecondsObservedLowerBound:matched?adjacentCpu(s=>s.observers?.find(p=>p.role===role)):null,sampledPeakPrivateBytes:Math.max(...rows.map(p=>p.privateBytes))};});
  for(const attempt of attempts)if(attempt.status!=='complete')errors.push('sample-attempt-incomplete');
  return {protocol:'owned-tree-observation-v2',valid:errors.length===0,issues:[...new Set(errors)],cleanupConfirmed,samples:samples.length,wallMs,
    attempts:attempts.length,requestedIntervalMs,actualIntervals:{count:intervals.length,minMs:intervals.length?Math.min(...intervals):null,medianMs:median(intervals),maxMs:intervals.length?Math.max(...intervals):null},cadence:'singleflight; requested interval is not guaranteed sampling frequency',cpuIntervals,
    cpuSecondsObservedLowerBound:cpuPairs?cpu:null,cpuPercentOneCoreObservedLowerBound:cpuPairs&&wallMs>0?cpu/wallMs*100000:null,
    sampledPeakPrivateBytes:peak,processes:[...processes.values()],
    externalObserver:{cpuSeconds:probeMatched?adjacentCpu(s=>s.probe):null,sampledPeakPrivateBytes:probePeaks.length?Math.max(...probePeaks):null,readWallMs:attempts.length?attempts.reduce((n,a)=>n+(finite(a.endedAtMs-a.startedAtMs)?a.endedAtMs-a.startedAtMs:0),0):samples.reduce((n,s)=>n+s.readWallMs,0),otherProcesses:observers},
    completeness:'sampled-window-only',limitations:['CPU before the first observation of each process is excluded.','CPU between the last observation and process exit is unobserved; short-lived descendants may be missed.','Parent-child attribution is bounded to the verified owned root and previously observed generations; no process-name adoption.','Private memory is a sampled simultaneous sum, not an allocation total or a true peak between samples.','All modes include this external sampler and the existing memory-workload checkpoint probes; SDK-off is not a zero-observer run.']};
}

/** Only requests the existing product's graceful close after the workload driver
 * has settled. A lost generation or failed natural close stops the whole matrix. */
export async function cleanupOwnedRecording({launch,sampler,close,wait=delay}){
  const snapshots=[],issues=[];let receipt=null;
  const read=async()=>{const snapshot=await sampler.read(launch);snapshots.push(snapshot);if(snapshot.attemptStatus){validateSamplerDiagnostics(snapshot);assert(snapshot.attemptStatus==='complete'&&!snapshot.fatal,'cleanup-sample-incomplete');}return snapshot;};
  try{
    const before=await read();
    if(before.rootPresent){
      receipt=await close();
      if(receipt?.released!==true||receipt.exited!==true||receipt.processInstanceId!==launch.processIdentity.processInstanceId)issues.push('cleanup-natural-close-unconfirmed');
    }
    for(let n=0;n<5;n++){
      const snapshot=await read();
      if(snapshot.rootPresent===false&&snapshot.rows.length===0)break;
      if(n<4)await wait(500);
    }
    const last=snapshots.at(-1);if(last?.rootPresent!==false||last.rows.length!==0)issues.push('cleanup-owned-descendants-remain');
  }catch(e){issues.push(e.message);}finally{try{await sampler.close();}catch(e){issues.push(e.message);}}
  return {confirmed:issues.length===0,receipt,snapshots,issues,scope:'exact prior PID+birth generations; graceful Browser.close only; no process-name kill'};
}

async function readJson(file,max=4*1024*1024){const info=await lstat(file);assert(info.isFile()&&!info.isSymbolicLink()&&info.size<=max,'Evidence file outside bounded regular-file contract');const b=await readFile(file);assert(b.length<=max,'Evidence grew beyond budget');return {value:JSON.parse(b.toString('utf8').replace(/^\uFEFF/,'')),origin:{file,sha256:sha(b)}};}
async function entries(dir){try{const s=await lstat(dir);assert(s.isDirectory()&&!s.isSymbolicLink(),'Evidence directory is not owned regular directory');const a=await readdir(dir,{withFileTypes:true});assert(a.length<=512,'Directory entry budget');return a;}catch(e){if(e.code==='ENOENT')return [];throw e;}}
async function evidenceFiles(dir,depth=0){assert(depth<=5,'Evidence depth budget');let out=[];for(const e of await entries(dir)){assert(!e.isSymbolicLink(),'Evidence links are not followed');const f=path.join(dir,e.name);if(e.isDirectory()&&e.name!=='work'&&e.name!=='node_modules')out.push(...await evidenceFiles(f,depth+1));else if(e.isFile()&&(/^(collector-manifest|config-policy|request)\.json$/.test(e.name)||e.name.endsWith('.jsonl')))out.push(f);assert(out.length<=1024,'Evidence file budget');}return out;}

export function verifyModeEvidence(mode,{launch,requests,runtimePolicies,driver,closed,offContract,collectorArtifacts=[]}) {
  const reasons=[],expected=mode!=='off',results=driver?.results??[];
  if(launch?.privateMemoryDiagnostics!==(mode==='deep'))reasons.push('private-diagnostic-launch-mismatch');
  if(!requests.length||requests.some(r=>r.collectionPolicy?.enabled!==expected||r.collectionPolicy?.invalidOverrides))reasons.push('requested-policy-mismatch');
  if(mode==='off'){
    if(!offContract?.verified||collectorArtifacts.length||runtimePolicies.length||requests.some(r=>r.collectionPolicy?.absoluteOff!==true))reasons.push('off-launch-policy-or-runtime-absence-unconfirmed');
  }else if(!runtimePolicies.length)reasons.push('runtime-policy-unobserved');
  else if(runtimePolicies.some(p=>p.enabled!==expected||p.invalidOverrides))reasons.push('runtime-policy-mismatch');
  if(results.length!==1||results.some(r=>r?.completed!==true||r.deep!==(mode==='deep')||r.gcPerturbed!==(mode==='deep')||r.providerRequest!==false))reasons.push('workload-completion-or-mode-unconfirmed');
  if(closed?.released!==true||closed?.exited!==true||closed.processInstanceId!==launch?.processIdentity?.processInstanceId)reasons.push('natural-close-unconfirmed');
  return {valid:reasons.length===0,reasons,proofLevel:mode==='off'?'launch-policy-and-runtime-absence':'runtime-effective-policy',runtimeAck:mode!=='off',boundary:mode==='off'?'Launch-owned request plus source-bound disabled early-return contract and absence of collector artifacts; not a runtime acknowledgement or proof about processes missed between samples.':'Actual collector manifest effectivePolicy, paired with launch/driver/close receipts.'};
}

export async function collectModeEvidence(run,launch,mode,offContract){
  const requestRows=[],policyRows=[],origins=[],collectorArtifacts=[];
  const staging=path.resolve(run,'.collection-staging'),runtime=path.dirname(launch.collectionDeliveryDirectory??'');
  assert(path.isAbsolute(launch.collectionDeliveryDirectory??''),'No launch-bound collection directory');
  const relative=path.relative(staging,runtime);assert(relative&&relative!=='.'&&!relative.startsWith('..')&&!path.isAbsolute(relative)&&!relative.includes(path.sep),'Launch collection directory outside this run');
  const startup=await readJson(path.join(runtime,'request.json'));origins.push(startup.origin);
  assert(startup.value.buildId===launch.asarSha256&&startup.value.scenarioId==='collection-client-memory','Launch-bound policy identity mismatch');
  for(const file of await evidenceFiles(path.join(run,'.collection-staging'))){if(file.endsWith('.jsonl')){collectorArtifacts.push({file});continue;}const {value,origin}=await readJson(file);origins.push(origin);
    if(path.basename(file)==='request.json')requestRows.push(value);
    else if(value.effectivePolicy){assert(value.buildId===launch.asarSha256&&value.runId===startup.value.runId,'Runtime policy build/run mismatch');policyRows.push(value.effectivePolicy);collectorArtifacts.push(origin);}
    else if(path.basename(file)==='config-policy.json'&&value.policy){assert(value.buildId===launch.asarSha256&&value.runId===startup.value.runId,'Runtime policy build/run mismatch');policyRows.push(value.policy);}
    else if(path.basename(file)==='collector-manifest.json')collectorArtifacts.push(origin);
  }
  const driver=await readJson(path.join(run,'collection-client-memory','driver-result.json'));origins.push(driver.origin);
  const closes=[];for(const e of await entries(path.join(run,'client-launch')))if(e.isFile()&&e.name.startsWith(launch.id+'-close-')){const v=await readJson(path.join(run,'client-launch',e.name));closes.push(v.value);origins.push(v.origin);}
  const requests=requestRows.filter(r=>r.buildId===launch.asarSha256&&r.scenarioId==='collection-client-memory');
  assert(requests.length&&requests.every(r=>r.runId===startup.value.runId),'Ambiguous policy run');
  return {verdict:verifyModeEvidence(mode,{launch,requests,runtimePolicies:policyRows,driver:driver.value,closed:closes.length===1?closes[0]:null,offContract,collectorArtifacts}),requests,runtimePolicies:policyRows,offContract,driver:driver.value,closes,origins};
}

async function executeMode(entry,plan,out,build,offContract){
  const name=String(entry.repeat).padStart(2,'0')+'-'+entry.mode,run=path.join(out,name),configFile=path.join(out,name+'-config.json');
  await writeFile(configFile,json(entry.config),{flag:'wx'});
  const env={...process.env};for(const k of Object.keys(env))if(k.startsWith('CINDY_PERFORMANCE_'))delete env[k];
  const began=performance.now(),cpuBefore=process.cpuUsage();
  const child=spawn(process.execPath,[suite,'collection-client','--config',configFile,'--out',run],{windowsHide:true,stdio:['ignore','pipe','pipe'],env});
  let settled=false,exitCode=null,signal=null,error=null,log='',logBytes=0;
  const capture=b=>{logBytes+=b.length;if(Buffer.byteLength(log)<65536)log+=b.toString().slice(0,65536-log.length);};child.stdout.on('data',capture);child.stderr.on('data',capture);
  const done=new Promise(resolve=>{child.once('error',e=>{error=e.message;settled=true;resolve();});child.once('close',(c,s)=>{exitCode=c;signal=s;settled=true;resolve();});});
  let timedOut=false;const timer=setTimeout(()=>{timedOut=true;child.kill();},plan.timeoutMs);
  const readLaunch=async()=>{const files=(await entries(path.join(run,'client-launch'))).filter(e=>e.isFile()&&e.name.endsWith('-launch.json'));assert(files.length<=1,'Multiple launches invalidate a single-process-root recording');if(!files.length)return null;return validateLaunch((await readJson(path.join(run,'client-launch',files[0].name))).value,build);};
  let observed;
  try{observed=await observeOwnedRun({readLaunch,sampler:createOwnedTreeSampler({driverPid:child.pid}),finished:()=>settled,intervalMs:plan.intervalMs,maxSamples:plan.maxSamples});await done;}
  finally{clearTimeout(timer);}
  const cpuAfter=process.cpuUsage(cpuBefore),summary=summarizeObservation(observed);
  if(timedOut||error||exitCode===1||signal)summary.issues.push(timedOut?'driver-timeout':error??'driver-failed');
  let cleanup=null;
  if(!summary.cleanupConfirmed){
    try{
      observed.launch??=await readLaunch();assert(observed.launch,'No exact launch identity available for cleanup');
      const known=[...new Map(observed.samples.flatMap(s=>s.rows).map(p=>[p.pid,{pid:p.pid,birth:p.birth}])).values()];
      const {runUi}=await import('./candidate-ui.mjs');
      cleanup=await cleanupOwnedRecording({launch:observed.launch,sampler:createOwnedTreeSampler({known}),close:()=>runUi({base:path.join(run,'client-launch'),repo:path.resolve(here,'../../../../..'),manifest:path.resolve(entry.config.manifest),source:path.resolve(entry.config.profileSource),mode:'close',id:observed.launch.id,focusOnOpen:false,signal:AbortSignal.timeout(70000)})});
    }catch(e){cleanup={confirmed:false,issues:[e.message]};}
  }
  let evidence;
  try{assert(observed.launch,'No owned launch');evidence=await collectModeEvidence(run,observed.launch,entry.mode,offContract);}catch(e){evidence={verdict:{valid:false,reasons:[e.message]}};}
  summary.valid=summary.issues.length===0&&evidence.verdict.valid;
  const stopMatrixReason=!summary.cleanupConfirmed&&!cleanup?.confirmed?'owned-cleanup-unconfirmed':evidence.verdict.reasons?.includes('natural-close-unconfirmed')?'natural-close-unconfirmed':null;
  const receipt={schema:'cindy-observation-overhead-recording-v1',observerProtocol:'owned-tree-observation-v2',mode:entry.mode,repeat:entry.repeat,run,configFile,exitCode,signal,error,timedOut,stopMatrixReason,driverWallMs:performance.now()-began,
    wrapperCpuSeconds:(cpuAfter.user+cpuAfter.system)/1e6,wrapperPrivateBoundary:'Node process.memoryUsage is not private commit; wrapper RSS is reported separately',wrapperRssBytes:process.memoryUsage().rss,
    logBytes,summary,cleanup,evidence,launch:observed.launch,samples:observed.samples,attempts:observed.attempts};
  await writeFile(path.join(out,name+'-driver.log'),log,{flag:'wx'});await writeFile(path.join(out,name+'-observation.json'),json(receipt),{flag:'wx'});
  // Never launch the next recording while an owned process may still be alive.
  return receipt;
}

export function compareOverhead(records,plan,fingerprint){
  const uniqueRuns=new Set(records.map(r=>r.run)),uniqueOwners=new Set(records.map(r=>r.launch?.processIdentity?.processInstanceId));
  const protocolMatched=fingerprint?.observerProtocol==='owned-tree-observation-v2'&&records.every(r=>r.observerProtocol===fingerprint.observerProtocol);
  const independent=uniqueRuns.size===records.length&&!uniqueRuns.has(undefined)&&uniqueOwners.size===records.length&&!uniqueOwners.has(undefined);
  const groups=modes.map(mode=>{const rows=records.filter(r=>r.mode===mode),eligible=rows.filter(r=>r.summary.valid&&r.evidence?.verdict?.valid!==false&&fingerprint?.observerProtocol==='owned-tree-observation-v2'&&r.observerProtocol===fingerprint.observerProtocol),metricCounts={},metricSources={},metrics={};
    for(const [name,get]of Object.entries({driverWallMsMedian:r=>r.driverWallMs,sampledPeakPrivateBytesMedian:r=>r.summary.sampledPeakPrivateBytes,cpuSecondsObservedLowerBoundMedian:r=>r.summary.cpuSecondsObservedLowerBound,observerCpuSecondsMedian:r=>r.summary.externalObserver.cpuSeconds,wrapperCpuSecondsMedian:r=>r.wrapperCpuSeconds})){const contributing=eligible.filter(r=>finite(get(r)));metrics[name]=median(contributing.map(get));metricCounts[name]=contributing.length;metricSources[name]=contributing.map(r=>r.run);}
    const valid=protocolMatched&&independent&&rows.length===plan.repeats&&new Set(rows.map(r=>r.repeat)).size===plan.repeats&&eligible.length===rows.length&&Object.values(metricCounts).every(n=>n===plan.repeats);
    return {mode,independentRecordings:rows.length,plannedRecordings:plan.repeats,validRecordings:eligible.length,invalidRecordings:rows.filter(r=>!eligible.includes(r)).map(r=>({run:r.run,repeat:r.repeat,issues:r.summary.issues,modeReasons:r.evidence?.verdict?.reasons??[]})),valid,...metrics,metricCounts,metricSources,issues:[...(!protocolMatched?['observer-protocol-unknown-or-mixed']:[]),...(!independent?['recording-or-owner-reused']:[]),...rows.flatMap(r=>[...r.summary.issues,...(r.evidence.verdict.reasons??[])])]};});
  const baseline=groups[0],comparisonValid=groups.every(g=>g.valid);
  return {schema:'cindy-observation-overhead-comparison-v1',fingerprint,comparisonValid,observationCompleteness:'sampled-window-only',groups,deltas:groups.slice(1).map(g=>({mode:g.mode,baseline:'off',status:comparisonValid?'comparable-sampled-cost':'observation-incomplete',driverWallMs:comparisonValid?g.driverWallMsMedian-baseline.driverWallMsMedian:null,sampledPeakPrivateBytes:comparisonValid?g.sampledPeakPrivateBytesMedian-baseline.sampledPeakPrivateBytesMedian:null,cpuSecondsObservedLowerBound:comparisonValid?g.cpuSecondsObservedLowerBoundMedian-baseline.cpuSecondsObservedLowerBoundMedian:null})),limitations:['Independent recordings use rotating off/normal/deep order and one fixed memory workload; OS cache and background load are uncontrolled.','CPU values exclude each process startup-to-first-sample and last-sample-to-exit tails; do not interpret them as complete process CPU totals.','Observed descendants can be born or exit within sample gaps. Private memory peaks are sampled only.','Deep mode includes explicit diagnostic work and GC perturbation; it is never a natural performance score.','Off disables the SDK, not the common workload/CDP checkpoints or this external OS sampler.','Differences are descriptive at this sample count; no statistical significance or product-wide conclusion.']};
}

export async function main(args){
  const o={};for(let i=0;i<args.length;i+=2){assert(['--config','--out','--repeats','--interval-ms','--timeout-ms'].includes(args[i])&&args[i+1]&&!o[args[i]],'Use --config FILE --out NEW_DIRECTORY [--repeats 3 --interval-ms 1000 --timeout-ms 1800000]');o[args[i]]=args[i+1];}
  assert(process.platform==='win32','Owned Windows OS sampler required');assert(o['--config']&&o['--out'],'Config and new output directory required');
  const config=(await readJson(path.resolve(o['--config']),1024*1024)).value,options={};for(const [flag,key]of [['--repeats','repeats'],['--interval-ms','intervalMs'],['--timeout-ms','timeoutMs']])if(o[flag])options[key]=Number(o[flag]);
  const plan=overheadPlan(config,options),build=(await readJson(path.resolve(config.manifest))).value,out=path.resolve(o['--out']);
  const sourceManifest=await readJson(path.resolve(path.dirname(config.manifest),build.sourceFiles)),contractFile='apps/desktop/src/main/performance-trace/collection-desktop.ts';
  const contract=sourceManifest.value.files?.find(f=>f.path===contractFile),repo=path.resolve(here,'../../../../..');
  assert(contract&&sha(await readFile(path.join(repo,contractFile)))===contract.sha256,'Disabled source contract differs from built candidate');
  assert(sourceManifest.origin.sha256===build.buildSourceDigest,'Source manifest does not match candidate build');
  const offContract={verified:true,symbol:'startDesktopCollection',behavior:'policy.enabled=false returns before sinks, observers and recorder construction',file:contractFile,sha256:contract.sha256,origin:sourceManifest.origin};
  const machine={platform:process.platform,arch:process.arch,release:os.release(),cpus:os.cpus().map(c=>c.model),totalMemoryBytes:os.totalmem()},files=[];
  for(const file of [fileURLToPath(import.meta.url),suite,path.resolve(here,'../collection-client-drivers.mjs'),path.join(here,'candidate-ui.mjs'),path.join(here,'memory-lifecycle.mjs'),path.join(here,'resource-window.mjs')])files.push({file,sha256:sha(await readFile(file))});
  const fingerprint={observerProtocol:'owned-tree-observation-v2',build:{asarSha256:build.asarSha256,exeSha256:build.exeSha256},machine,configSha256:sha(canonical(plan.base)),intervalMs:plan.intervalMs,files};fingerprint.sha256=sha(canonical(fingerprint));
  await mkdir(out,{recursive:false});await writeFile(path.join(out,'plan.json'),json({...plan,fingerprint}),{flag:'wx'});
  const records=[];let stopped=null;for(const entry of plan.entries){records.push(await executeMode(entry,plan,out,build,offContract));for(const f of files)if(sha(await readFile(f.file))!==f.sha256)stopped='driver-changed-during-matrix';await writeFile(path.join(out,'progress.json'),json({completed:records.length,total:plan.entries.length,last:entry.mode}));stopped??=records.at(-1).stopMatrixReason;if(stopped)break;}
  const report={...compareOverhead(records,plan,fingerprint),stopped};if(stopped)report.comparisonValid=false;await writeFile(path.join(out,'comparison.json'),json(report),{flag:'wx'});console.log(json({output:out,comparisonValid:report.comparisonValid,recordings:records.length,stopped}));return report.comparisonValid?0:2;
}
if(process.argv[1]&&import.meta.url===pathToFileURL(path.resolve(process.argv[1])).href)main(process.argv.slice(2)).then(code=>{process.exitCode=code;}).catch(e=>{console.error(e.message);process.exitCode=1;});
