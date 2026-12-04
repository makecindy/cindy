import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { beginLocalTrace } from '../../src/main/performance-trace/otel.ts';
import { prepareTaskTrace, dispatchTaskTrace, finishTaskTrace, disposeTaskTrace, observeTaskInputQueue } from '../../src/main/performance-trace/task-chain.ts';
import { s2ProductTerminal } from './s2-turn-audit.mjs';
import { bindIsolatedRecording, readTurn } from './turn-reply-receipts.mjs';

const [out] = process.argv.slice(2);
await mkdir(out);
const reportId = 'fixture-lifecycle';
const host = {id:'fixture-session',instanceId:'fixture-instance',agentKind:'pi'};
const index = {scope:'local production recorder callbacks with synthetic inputs',sources:{},cases:[]};
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
for(const file of ['./run-s2-terminal-lifecycle.mjs','./s2-turn-audit.mjs','../../src/main/performance-trace/task-chain.ts','../../src/main/performance-trace/otel.ts']){
  index.sources[file]=sha(await readFile(new URL(file,import.meta.url)));
}
for (const scenario of ['queue-only','prepared-only','undispatched','dispose-without-event','active-at-stop','success','failed','cancelled','silent-stop','foreign-generation','retry-error']){
  const recording=beginLocalTrace('task-chain');
  if(scenario==='queue-only'){
    observeTaskInputQueue(host.id,'fixture-input','enqueued');
    observeTaskInputQueue(host.id,'fixture-input','dequeued');
  }else{
    prepareTaskTrace(host,1);
    if(!['prepared-only','undispatched'].includes(scenario))dispatchTaskTrace(host);
    if(scenario==='undispatched')finishTaskTrace(host,1);
    else if(scenario==='dispose-without-event')disposeTaskTrace(host);
    else if(!['prepared-only','active-at-stop'].includes(scenario)){
      const isError=['failed','retry-error'].includes(scenario);
      finishTaskTrace(host,1,{type:isError?'error':'done',source:'pi',sessionInstanceId:host.instanceId,
        sessionTurnGeneration:scenario==='foreign-generation'?2:1,data:isError?{isTerminal:scenario==='failed'}:
          {cancelled:scenario==='cancelled',silentStop:scenario==='silent-stop'}});
    }
  }
  const otel=recording.finish();
  const spans=otel.resourceSpans.flatMap(r=>r.scopeSpans.flatMap(s=>s.spans));
  const root=spans.find(s=>s.name==='task.turn');
  const observed=root?.attributes.find(a=>a.key==='task.terminal_event_observed')?.value.doubleValue??null;
  const report={reportId,otel,partial:otel.incompleteSpans>0,droppedEvents:0,coverage:{otel:{status:otel.incompleteSpans?'partial':'complete'}}};
  const identity=bindIsolatedRecording({attempt:1,engine:'pi',stoppedReportId:reportId},report,null);
  const turn=readTurn(identity,report);
  const terminal=s2ProductTerminal(turn,root,[]);
  const positive=['success','failed','cancelled'].includes(scenario);
  assert.equal(observed,positive?1:null,scenario);
  assert.equal(terminal,positive?scenario:null,scenario);
  if(['queue-only','prepared-only'].includes(scenario))assert(!root,scenario);
  if(scenario==='active-at-stop')assert(root && otel.incompleteSpans>0,scenario);
  if(['undispatched','dispose-without-event'].includes(scenario))assert.equal(root.status.code,2);
  const bytes=JSON.stringify(report,null,2)+'\n';
  await writeFile(path.join(out,scenario+'.json'),bytes,{flag:'wx'});
  index.cases.push({scenario,rootStatus:root?.status.code??null,incomplete:otel.incompleteSpans,observed,terminal,sha256:sha(bytes)});
}
await writeFile(path.join(out,'index.json'),JSON.stringify(index,null,2)+'\n',{flag:'wx'});
