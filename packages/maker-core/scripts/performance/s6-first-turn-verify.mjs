/** Offline verification of S6 synthetic fork / first-turn receipts. No native dispatch. */
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile,writeFile,realpath} from 'node:fs/promises';
import path from 'node:path';
const [directory,output]=process.argv.slice(2);assert(directory&&output,'Expected SAMPLE_DIRECTORY NEW_RECEIPT.json');
const dir=await realpath(directory);const hash=b=>createHash('sha256').update(b).digest('hex');
const reportFile=path.join(dir,'report.json');const reportBytes=await readFile(reportFile);const r=JSON.parse(reportBytes);
const contained=async file=>{const p=await realpath(file),rel=path.relative(dir,p);assert(rel&&!rel.startsWith('..')&&!path.isAbsolute(rel),'outside sample');return p;};
const source=await readFile(await contained(r.sourceFile)),final=await readFile(await contained(r.childFile)),first=await readFile(path.join(dir,'child-first-read.jsonl'));
assert.equal(hash(source),r.sourceHashAfter);assert.equal(hash(final),r.childFinalSha256);assert.equal(hash(first),r.childFirstReadSha256);
const rows=b=>b.toString('utf8').trim().split('\n').map(JSON.parse);
const logical=b=>{const entries=rows(b),base=entries.find(e=>e.type==='session_meta')?.payload?.history_base;if(base){assert.equal(base.thread_id,r.identity.sourceSdkSessionId);return [...rows(source.subarray(0,base.end_byte_offset)),...entries];}return entries;};
const messages=b=>logical(b).map(e=>r.engine==='codex'?e.type==='response_item'&&e.payload?.type==='message'?e.payload:null:r.engine==='pi'?e.type==='message'?e.message:null:['user','assistant'].includes(e.type)?e.message:null).filter(m=>m&&['user','assistant'].includes(m.role));
const src=messages(source),initial=messages(first),end=messages(final);
assert(src.length>=2);assert(initial.length>=src.length);assert.deepEqual(initial.slice(0,src.length),src,'inherited logical messages changed');
const assistant=end.filter(m=>m.role==='assistant').at(-1);const user=end.filter(m=>m.role==='user').at(-1);
const text=m=>typeof m.content==='string'?m.content:(m.content??[]).map(c=>c.text??'').join('');
assert.equal(text(assistant),'S6 fixed reply.');assert.equal(text(user),'S6 fixed prompt.');
const model=r.requests.filter(q=>q.kind==='model');assert.equal(model.length,2);assert.equal(r.engine==='pi'?assistant.responseId:assistant.id,r.engine==='pi'?model[1].responseId:model[1].messageId);
assert.equal(r.denominator.firstTurnAttempts,1);assert.equal(r.denominator.completed,1);assert.equal(r.denominator.failed,0);assert.equal(r.denominator.timeouts,0);
const names=['clone-method-return','child-history-first-read','child-start-return','child-first-turn'];let previous=-Infinity;
for(const name of names){const p=r.phases.find(p=>p.phase===name);assert(p);assert(p.startedAtMs>=previous);assert(p.endedAtMs>=p.startedAtMs);previous=p.endedAtMs;}
const terminal=r.phases.find(p=>p.phase==='child-first-turn');assert.equal(terminal.terminal,'completed');assert.equal(terminal.sdkSessionId,r.identity.childSdkSessionId);assert(terminal.textEvents>0);
assert(r.processes.length>0&&r.processes.every(p=>Number.isInteger(p.pid)&&p.unregistered));assert(r.cleanupSucceeded&&r.processesExited);assert.equal(r.sourceBefore,r.sourceAfter);assert.equal(r.binaryBefore,r.binaryAfter);
const receipt={schema:'cindy-s6-first-turn-offline-verification',passed:true,sample:dir,engine:r.engine,originalOverallPassed:r.passed,reportSha256:hash(reportBytes),sourceSha256:hash(source),childFirstReadSha256:hash(first),childFinalSha256:hash(final),identity:r.identity,checks:{inheritedLogicalMessages:true,childPromptAndReply:true,providerResponseId:true,orderedStages:true,sameChildNativeIdentity:true,processExitReported:true,sourceAndBinaryFingerprints:true},denominator:{functionalAttempts:1,firstTurnCompleted:1,firstTurnFailed:0,firstTurnTimeout:0,wholeReceiptFailed:r.passed?0:1},sourcePreserved:r.sourcePreserved,sourceAppendedTypes:r.sourceAppendedTypes,limitations:['PID exit is original live receipt; offline verification does not probe recycled PID','No full Desktop task/trace receipt','Functional timing only, no distribution']};
await writeFile(output,JSON.stringify(receipt,null,2)+'\n',{flag:'wx'});console.log(JSON.stringify({passed:true,engine:r.engine,originalOverallPassed:r.passed,reportSha256:receipt.reportSha256,receiptSha256:hash(await readFile(output))}));
