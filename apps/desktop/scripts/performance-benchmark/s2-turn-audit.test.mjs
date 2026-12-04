import assert from 'node:assert/strict';
import test from 'node:test';
import { auditS2Turn, s2ProductTerminal } from './s2-turn-audit.mjs';
import { installS2Signals, stopAfterS2Text } from './s2-runtime-signals.mjs';

test('only foreground streaming text in the enrolled session opens the stop boundary', async t => {
  let emit, stops=0;
  const maker={onEvent:f=>{emit=f;return ()=>{};},input:{stop:async id=>{
    stops++;return {sessionId:id,pendingQueue:[],queueAbortPending:false,turnInProgress:true};
  }}};
  t.mock.method(globalThis.performance,'now',()=>10);
  globalThis.window={electronAPI:{maker},__foregroundTurnReply:{start(){}}};
  t.after(()=>{delete globalThis.window;});
  installS2Signals({sid:'s',engine:'pi'});
  function text(sessionId='s',event={},data={}) {
    emit({sessionId,persistId:'r',event:{source:'pi',type:'text',data:{text:'x',...data},...event}});
  }
  text('other');text('s',{source:'codex'});text('s',{turnScope:'background'});text('s',{hostProjection:true});
  text('s',{runtimeRecovery:true});text('s',{}, {isFullText:true});text('s',{}, {isFinal:true});
  assert.equal((await stopAfterS2Text('s')).issued,false);
  text();
  await assert.rejects(stopAfterS2Text('other'), /ambiguous stop scope/);
  assert.deepEqual(await stopAfterS2Text('s'),{issued:true,firstTextAt:10,requestedAt:10,returnedAt:10,sessionMatches:true,hostTurn:true,pending:0,abortPending:false});
  assert.deepEqual(window.__s2Live.signals,[]);
  await assert.rejects(stopAfterS2Text('s'), /ambiguous stop scope/);
  installS2Signals({sid:'s',engine:'pi'});
  text();
  emit({sessionId:'s',event:{source:'pi',type:'done',data:{status:'cancelled'}}});
  assert.deepEqual(window.__s2Live.signals,['cancelled']);
  assert.equal((await stopAfterS2Text('s')).issued,false);
  assert.equal(stops,1);
});

for(const [terminal,code,cancelled] of [['failed',2,0],['cancelled',2,1]]) {
  test('raw same-engine product turn confirms '+terminal+' independently of stop',()=>{
    const root={name:'task.turn',spanId:'t',traceId:'x',status:{code},
      attributes:[{key:'task.terminal_event_observed',value:{doubleValue:1}},{key:'task.cancelled',value:{intValue:String(cancelled)}}]};
    const sdk={name:'agent.sdk_turn.pi',traceId:'x',spanId:'sdk',parentSpanId:'t'};
    const report={reportId:'r',partial:false,coverage:{otel:{status:'complete'}},droppedEvents:0,
      otel:{incompleteSpans:0,droppedSpans:0,resourceSpans:[{scopeSpans:[{spans:[root,sdk]}]}]}};
    const row={engine:'pi',reportId:'r',terminal,turn:{finalReactLayout:null}};
    assert.equal(auditS2Turn(row,report,1).terminal,terminal);
    assert.throws(()=>auditS2Turn({...row,turn:{finalReactLayout:{upperMs:0}}},report,1),/layout inconsistent/);
    sdk.name='agent.sdk_turn.codex';
    assert.throws(()=>auditS2Turn(row,report,1),/terminal inconsistent/);
  });
}

test('legacy close errors never establish failure; new recordings require the direct event marker', () => {
  const root={attributes:[]};
  assert.equal(s2ProductTerminal({terminal:'failed'},root,['failed'],true),null);
  assert.equal(s2ProductTerminal({terminal:'success'},root,['success']),null);
  assert.equal(s2ProductTerminal({terminal:'success'},root,['success'],true),'success');
});

test('rejected renderer stop records entry and rejection once without a terminal signal', async t => {
  let calls=0;
  globalThis.window={__s2Live:{sid:'test',firstTextAt:1,signals:[],stopIssued:false},
    electronAPI:{maker:{input:{stop:async()=>{calls++;throw Error('opaque');}}}}};
  t.after(()=>{delete globalThis.window;});
  const result=await stopAfterS2Text('test');
  assert.equal(result.issued,true);
  assert.ok(result.rejectedAt>=result.requestedAt);
  assert.equal(result.returnedAt,undefined);
  await assert.rejects(stopAfterS2Text('test'),/ambiguous stop scope/);
  assert.equal(calls,1);
  assert.deepEqual(window.__s2Live.signals,[]);
});
