/** Read-only native-file identity binding for centralized resource trials. */
import assert from 'node:assert/strict';
import {readFile,readdir,realpath,writeFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import path from 'node:path';
const [rootArg,output]=process.argv.slice(2);assert(rootArg&&output);
const root=await realpath(rootArg);const sha=b=>createHash('sha256').update(b).digest('hex');const json=async f=>JSON.parse(await readFile(f,'utf8'));
const execution=await json(path.join(root,'short-execution.json'));const records=[],seen=new Set();
async function scan(dir){let files=[];for(const entry of await readdir(dir,{withFileTypes:true})){assert(!entry.isSymbolicLink());const p=path.join(dir,entry.name);if(entry.isDirectory())files.push(...await scan(p));else if(entry.name.endsWith('.jsonl'))files.push(p);}return files;}
for(const job of execution.jobs.filter(j=>j.group==='S5')){
 const reportBytes=await readFile(path.join(job.outputDirectory,'report.json'));assert.equal(sha(reportBytes),job.reportSha256);const r=JSON.parse(reportBytes);
 const active=r.resourceSamples.find(s=>s.phase==='all-model-requests-held');
 for(const s of r.sessions){
  const profile=await realpath(path.join(job.outputDirectory,`session-${s.index}`,'home'));const files=await scan(profile);
  const matches=files.filter(f=>r.engine==='pi'?path.resolve(f)===path.resolve(s.sdkSessionId):path.basename(f).endsWith(s.sdkSessionId+'.jsonl'));assert.equal(matches.length,1);
  const file=await realpath(matches[0]),relative=path.relative(profile,file);assert(relative&&!relative.startsWith('..')&&!path.isAbsolute(relative));
  const bytes=await readFile(file);const entries=bytes.toString('utf8').trim().split('\n').map(JSON.parse);
  const assistant=entries.map(e=>r.engine==='codex'?e.type==='response_item'&&e.payload?.role==='assistant'?e.payload:null:r.engine==='pi'?e.type==='message'&&e.message?.role==='assistant'?e.message:null:e.type==='assistant'?e.message:null).filter(Boolean).at(-1);assert(assistant);
  const requests=r.requests.filter(q=>q.sessionId===s.id&&q.status===200);assert.equal(requests.length,1);
  assert.equal(r.engine==='pi'?assistant.responseId:assistant.id,requests[0].messageId);
  const key=r.engine+':'+s.sdkSessionId;assert(!seen.has(key),'native identity reused across profiles');seen.add(key);
  const native=active.processes.find(p=>p.sessionId===s.id&&p.role==='native-engine-child');assert(native.createdAt&&s.processes.some(p=>p.pid===native.pid));assert(s.processExited&&s.closed&&s.terminal==='completed');
  records.push({job:job.id,role:job.role,engine:r.engine,sessionId:s.id,nativeSdkSessionId:s.sdkSessionId,profile,file,sha256:sha(bytes),reportSha256:sha(reportBytes),processIdentity:{pid:native.pid,createdAt:native.createdAt},wireMetadataResponseId:requests[0].responseId,nativeAssistantId:r.engine==='pi'?assistant.responseId:assistant.id,terminal:s.terminal,processExited:s.processExited});
 }
}
assert.equal(records.length,84);const result={schema:'cindy-s5-native-identity-verification',passed:true,records,denominator:{profiles:84,uniqueNativeIdentities:seen.size,completed:84},appTaskId:null,traceId:null};await writeFile(output,JSON.stringify(result,null,2)+'\n',{flag:'wx'});console.log(JSON.stringify({passed:true,records:records.length,sha256:sha(await readFile(output))}));
