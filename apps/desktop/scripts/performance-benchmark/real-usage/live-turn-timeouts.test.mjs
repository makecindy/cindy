import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { run, summarizeClaudeInput } from './live-turn.mjs';

for (const [mode,stage] of [['cancel','visible-reply-before-stop'],['stream','stream-terminal']]) {
  test(mode+' records the real timed-out stage and propagates failure',async () => {
    const sid='11111111-1111-4111-8111-111111111111', saved=[], listeners=new Set();
    const original = Object.fromEntries(['window','document','location'].map(k => [k,globalThis[k]]));
    let click;
    globalThis.location={hash:'#/cc-agent/'+sid};
    globalThis.document={querySelector:()=>({addEventListener:(_type,fn)=>{ click=fn; }})};
    globalThis.window={electronAPI:{maker:{onEvent:fn=>{ listeners.add(fn); return ()=>listeners.delete(fn); }}}};
    const page={
      bringToFront:async()=>{},
      evaluate:async(fn,args)=>{
        if(fn.name==='installForegroundTurnReply') {
          window.__foregroundTurnReply={start:()=>{},domSeen:()=>false,finish:()=>({submitted:true,persistId:null})};
          return;
        }
        return fn(args);
      },
      getByRole:role=>role==='button'?{click:async()=>{
        click();
        for(const fn of listeners)fn({sessionId:'other',event:{type:'done',source:'claude-code'}});
      }}:{filter:()=>({count:async()=>0})},
      waitForFunction:async fn=>{
        assert(!fn());
        throw Object.assign(new Error('fixture timeout'),{name:'TimeoutError'});
      },
    };
    try {
      await assert.rejects(run({page,repo:fileURLToPath(new URL('../../../../../',import.meta.url)),mode,engine:'claude-code',
        editor:{innerText:async()=>'',fill:async()=>{}},save:(name,data)=>saved.push(data)}),{name:'TimeoutError'});
      assert.equal(saved.length,1);
      assert.equal(saved[0].status,'timed-out');
      assert.equal(saved[0].waitStage,stage);
      assert.equal(saved[0].stopAt,null);
      assert.deepEqual(saved[0].result.signals,[]);
      assert.equal(listeners.size,0);
    } finally {
      for (const [k,v] of Object.entries(original)) if(v===undefined) delete globalThis[k]; else globalThis[k]=v;
    }
  });
}
test('acceptance requires one exact Claude dispatch, independently of terminal',()=>{
  const h='a'.repeat(64);
  const q={runId:'r',buildId:'b',scenarioId:'s',windowId:'w',sid:'session',promptSha256:h};
  const row={runId:'r',buildId:'b',scenarioId:'s',operationId:'op',attemptId:'a',processInstanceId:'p',
    clockDomain:'monotonic:p',source:'claude.sdk-input',processRole:'main',eventName:'request.input-dispatch',
    attributes:{producerId:'engine:p',captureWindowId:'w',operationWindowId:'w',engine:'claude-code',ownerSessionId:'session',
      sourceInputSha256:h,nativeInputIdSha256:h,nativeSessionIdSha256:h,dispatchedTextSha256:h,sourceInputMissingReason:null,
      boundary:'sdk-accepted-user-input-not-http',raw:'private-input'}};
  const accepted=summarizeClaudeInput([row],q);
  assert.equal(accepted.status,'accepted');
  assert(!JSON.stringify(accepted).includes('private-input'));
  assert.equal(summarizeClaudeInput([row,row],q).status,'ambiguous');
  for(const mismatch of [{scenarioId:'other'},{buildId:'other'},{sid:'other'},{promptSha256:'b'.repeat(64)},{windowId:'other'}])
    assert.equal(summarizeClaudeInput([row],{...q,...mismatch}).status,'missing');
});
