// Value: prevent false SDK acceptance, wrong-root joins, sequence identities and cross-clock durations during offline audit.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {inspectDesktopInputSpans,inspectDesktopInputRequests,isRecordedNativeUser} from './cde-desktop-input-boundaries.mjs';
const span=(name,id,start,end,parent='root',traceId='trace')=>({name,spanId:id,traceId,parentSpanId:parent,startTimeUnixNano:String(start),endTimeUnixNano:String(end),status:{code:1}});
const fixture=()=>[span('task.turn','root',0,1000,undefined),span('task.prepare.input_acceptance','host',10,20),span('agent.sdk_turn.pi','sdk',25,900),span('task.local_input_conversion','conversion',30,40)];
test('returns direct same-root intervals but never labels host/group spans as SDK acceptance',()=>{
 const r=inspectDesktopInputSpans(fixture(),'pi');assert.equal(r.localInputConversion.durationMs,0.00001);assert(r.hostAcceptanceEndsBeforeConversion);assert(r.sdkGroupingStartsBeforeConversion);assert.equal(r.sdkInputAcceptance,null);assert.equal(r.sessionTurnGeneration,null);assert.equal(r.actualResponseModel,null);
});
test('does not borrow a conversion from another trace with a colliding parent ID',()=>{
 const s=fixture();s[3].traceId='other-trace';const r=inspectDesktopInputSpans(s,'pi');assert.equal(r.localInputConversion,null);assert.equal(r.conversionToSdkAcceptedMs,null);
});
test('duplicate or truncated conversion remains unknown',()=>{
 const s=fixture();s.push({...s[3],spanId:'duplicate'});assert.equal(inspectDesktopInputSpans(s,'pi').localInputConversion,null);
 const t=fixture();t[3].attributes=[{key:'cindy.recording_truncated',value:{boolValue:true}}];assert.equal(inspectDesktopInputSpans(t,'pi').localInputConversion,null);
});
test('requires exact engine, attempt and original primary scope; an other response cannot become first primary',()=>{
 const row={engine:'pi',attemptId:'A'},receipts=[{engine:'pi',windowAttemptId:'A',attemptId:null,scope:'other',requestId:'other',receivedAtMs:1},
  {engine:'codex',windowAttemptId:'A',attemptId:'A',scope:'primary',requestId:'wrong-engine',receivedAtMs:2},
  {engine:'pi',windowAttemptId:'A',attemptId:'A',scope:'primary',requestId:'right',receivedAtMs:3,status:200}];
 const r=inspectDesktopInputRequests(receipts,row);assert.equal(r.firstObservedPrimary.requestId,'right');assert.equal(r.onlineOtherCount,1);assert.equal(r.conversionToRequestMs,null);assert.equal(r.clockJoinValidated,false);
});
test('keeps two actual requests and chooses earliest server receipt without inferring retries',()=>{
 const row={engine:'pi',attemptId:'A'},receipts=[9,4].map(t=>({engine:'pi',windowAttemptId:'A',attemptId:'A',scope:'primary',requestId:'request-'+t,receivedAtMs:t,status:400}));
 const r=inspectDesktopInputRequests(receipts,row);assert.equal(r.onlinePrimaryCount,2);assert.equal(r.firstObservedPrimary.requestId,'request-4');assert.equal(r.firstActualNativeRequest,null);
});
test('duplicate request IDs or local sequence alone cannot create a request identity',()=>{
 const base={engine:'pi',windowAttemptId:'A',attemptId:'A',scope:'primary',requestId:'same',receivedAtMs:1};
 assert.equal(inspectDesktopInputRequests([base,{...base,receivedAtMs:2}],{engine:'pi',attemptId:'A'}).firstObservedPrimary,null);
 assert.equal(inspectDesktopInputRequests([{...base,requestId:undefined,sequence:1}],{engine:'pi',attemptId:'A'}).firstObservedPrimary,null);
});
test('terminal-only native observation and ordinal task.turn attributes do not become input acceptance',()=>{
 const s=fixture();s[0].attributes=[{key:'task.turn',value:{doubleValue:1}}];s.push(span('task.native_terminal.claude-code','terminal',700,800));
 const r=inspectDesktopInputSpans(s,'pi');assert.equal(r.sdkInputAcceptance,null);assert.equal(r.sessionTurnGeneration,null);assert.equal(r.conversionToFirstRequestMs,null);
});

test('SDK api-request-blob holding a user-shaped message is not an additional accepted user input',()=>{
 const message={role:'user',content:[{type:'text',text:'synthetic-attempt'}]};
 assert.equal(isRecordedNativeUser({type:'user',message},'claude-code','synthetic-attempt'),true);
 assert.equal(isRecordedNativeUser({type:'api-request-blob',message},'claude-code','synthetic-attempt'),false);
 assert.equal(isRecordedNativeUser({type:'response_item',payload:message},'codex','synthetic-attempt'),true);
 assert.equal(isRecordedNativeUser({type:'event_msg',payload:message},'codex','synthetic-attempt'),false);
});
