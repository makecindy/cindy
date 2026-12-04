/** Execute the fixed S4/S5 plan serially; fresh outputs only. */
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {spawn} from 'node:child_process';
import {createReadStream,createWriteStream} from 'node:fs';
import {mkdir,readFile,writeFile,appendFile,stat,copyFile} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
const repo=path.resolve(fileURLToPath(new URL('../../../..',import.meta.url)));
const raw=path.resolve(repo,'../../outputs/cindy-performance-benchmark');
const manifestFile=path.join(raw,'s4-s5-dry-run-02.json');
const hash=async file=>{const h=createHash('sha256');for await(const b of createReadStream(file))h.update(b);return h.digest('hex');};
assert.equal(await hash(manifestFile),'60e238dbcd6595fad8941eb6fc4415dd9f029b5450fca8022a58b9df65bb131e');
const manifest=JSON.parse(await readFile(manifestFile,'utf8'));
const [phase,outArg]=process.argv.slice(2);assert(['--check','--short','--soak'].includes(phase)&&outArg,'Expected --check|--short|--soak NEW_BATCH_DIRECTORY');
const out=path.resolve(outArg);const rel=path.relative(raw,out);assert(rel&&!rel.startsWith('..')&&!path.isAbsolute(rel));
const selected=manifest.jobs.filter(j=>j.scheduled&&(phase==='--soak'?j.id==='soak-30m':j.id!=='soak-30m'));
assert.equal(selected.length,phase==='--soak'?1:44);
const jobs=selected.map(j=>{const outputDirectory=path.join(out,j.group,j.id);const args=[...j.command.args];const k=args.indexOf('--out');assert(k>=0);args[k+1]=outputDirectory;return {...j,outputDirectory,command:{program:process.execPath,cwd:repo,args}};});
for(const j of jobs){assert.equal(j.command.cwd,repo);await stat(path.join(repo,j.command.args[0]));}
if(phase==='--check'){console.log(JSON.stringify({passed:true,jobs:jobs.length,dispatch:0,plannedRoot:out}));process.exit(0);}
if(phase==='--short'){await mkdir(out);await mkdir(path.join(out,'S4'));await mkdir(path.join(out,'S5'));await copyFile(manifestFile,path.join(out,'fixed-plan.json'));}
else {const previous=JSON.parse(await readFile(path.join(out,'short-execution.json'),'utf8'));assert(previous.finishedUtc,'Short batch must finish first');}
const tag=phase.slice(2);const journal=path.join(out,tag+'-journal.jsonl');await writeFile(journal,'',{flag:'wx'});
const entries=manifest.entryFiles.filter(f=>/\.(mjs|cjs|ts|tsx)$/.test(f.path));
const fingerprints=async()=>Object.fromEntries(await Promise.all(entries.map(async f=>[f.path,await hash(path.resolve(repo,f.path))])));
const execution={schema:'cindy-s4-s5-execution',phase:tag,startedUtc:new Date().toISOString(),fixedPlanSha256:await hash(manifestFile),out,collectorJobsPlanned:jobs.length,runnerSha256:await hash(fileURLToPath(import.meta.url)),baselineSources:await fingerprints(),sourceDriftFromHistoricalPlan:[],jobs:[]};
for(const f of entries)if(execution.baselineSources[f.path]!==f.sha256)execution.sourceDriftFromHistoricalPlan.push(f.path);
const save=()=>writeFile(path.join(out,tag+'-execution.json'),JSON.stringify(execution,null,2)+'\n');
await copyFile(fileURLToPath(import.meta.url),path.join(out,tag+'-runner-source.mjs'));await save();
for(const job of jobs){
 const receipt={id:job.id,group:job.group,engine:job.engine??null,role:job.role,expected:job.expected,plannedTurns:job.turnsPlanned??null,plannedSessions:job.sessionsPlanned??null,command:job.command,outputDirectory:job.outputDirectory,startedUtc:new Date().toISOString(),sourceBefore:await fingerprints()};execution.jobs.push(receipt);await save();await appendFile(journal,JSON.stringify({type:'start',id:job.id,atUtc:receipt.startedUtc})+'\n');
 let stdout='',stderr='';
 const child=spawn(job.command.program,job.command.args,{cwd:repo,windowsHide:true,stdio:['ignore','pipe','pipe']});receipt.driverPid=child.pid;
 child.stdout.on('data',b=>stdout=(stdout+b.toString()).slice(-4000));child.stderr.on('data',b=>stderr=(stderr+b.toString()).slice(-2000));
 const timeout=setTimeout(()=>{receipt.driverTimeout=true;child.kill('SIGTERM');},tag==='soak'?2000000:600000);
 const exited=await new Promise(resolve=>{child.once('error',e=>resolve({code:null,error:e.message}));child.once('close',(code,signal)=>resolve({code,signal}));});clearTimeout(timeout);receipt.exit=exited;receipt.finishedUtc=new Date().toISOString();receipt.stdoutMetadata=stdout;receipt.stderrTail=stderr;
 receipt.sourceAfter=await fingerprints();receipt.sourcesStable=JSON.stringify(receipt.sourceBefore)===JSON.stringify(receipt.sourceAfter);
 try{const file=path.join(job.outputDirectory,'report.json');const report=JSON.parse(await readFile(file,'utf8'));receipt.reportSha256=await hash(file);receipt.collectorPassed=report.passed??(report.status==='completed');receipt.denominator=report.denominator??{turnsObserved:report.turns?.length??null};receipt.nativePids=report.processes??report.sessions?.flatMap(s=>s.processes)??null;receipt.reportError=report.error??report.failureCode??null;receipt.reportFingerprintsStable=report.sourceBefore===report.sourceAfter&&report.binaryBefore===report.binaryAfter;
 if(tag==='soak')receipt.collectorPassed=report.status==='completed'&&report.activeElapsedMs>=1800000&&report.recoveryElapsedMs>=30000&&report.closed&&report.mainExited;
 }catch(e){receipt.reportMissingOrInvalid=e.message;receipt.collectorPassed=false;}
 receipt.passed=exited.code===0&&receipt.collectorPassed&&receipt.sourcesStable&&!receipt.driverTimeout;
 await appendFile(journal,JSON.stringify({type:'finished',id:job.id,passed:receipt.passed,reportSha256:receipt.reportSha256??null,atUtc:receipt.finishedUtc})+'\n');await save();console.log(JSON.stringify({id:job.id,passed:receipt.passed,finished:execution.jobs.length,total:jobs.length,error:receipt.reportError??receipt.reportMissingOrInvalid}));
 if(receipt.driverTimeout){execution.stopReason='driver deadline; retain partial files, require process cleanup audit before next dispatch';break;}
}
execution.finishedUtc=new Date().toISOString();execution.denominator={planned:jobs.length,dispatched:execution.jobs.length,passed:execution.jobs.filter(j=>j.passed).length,failed:execution.jobs.filter(j=>!j.passed).length,notDispatched:jobs.length-execution.jobs.length};await save();console.log(JSON.stringify({phase:tag,denominator:execution.denominator}));if(execution.denominator.failed||execution.denominator.notDispatched)process.exitCode=1;
