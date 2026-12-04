import assert from 'node:assert/strict';
import test from 'node:test';
import {require as tsRequire} from 'tsx/cjs/api';
const core='../../../../packages/maker-core/src/';
const {Session}=tsRequire(core+'session.ts',import.meta.url);
const {createAsyncQueue}=tsRequire(core+'agents/shared/async-queue.ts',import.meta.url);
const {NativeTurnObservations}=tsRequire(core+'agents/codex/native-turn-observation.ts',import.meta.url);

for(const engine of ['pi','codex']){
  for(const token of [undefined,7]){
    test(engine+' production Session full final with '+(token===undefined?'ordinary send':'explicit retry token'),async()=>{
      const q=createAsyncQueue();
      const log={child(){return this;},trace(){},debug(){},info(){},warn(){},error(){},fatal(){}};
      const handle={id:'thread',agentKind:engine,model:'fixture',events:()=>q,async send(){},
        isTurnRunning:()=>false,setInteractionResolver(){},async close(){q.end();},
        getUsageSnapshot:()=>({tokenUsage:0,contextTokens:0,contextWindow:0,costUsd:0})};
      const session=new Session({id:'session',agentKind:engine,workDir:'.',handle,capabilities:{},logger:log,turnStallMs:0});
      try{
        let resolve;
        const arrived=new Promise(r=>{resolve=r;});
        session.onEvent(e=>{if(e.type==='text')resolve(e);});
        await session.send('fixture',token===undefined?{}:{turnAttemptToken:token});
        const final={type:'text',source:engine,data:{text:'fixture',isFullText:true,isFinal:true}};
        q.push(final);
        const event=await arrived;
        assert.equal(event.sessionInstanceId,session.instanceId);
        assert.ok(Number.isSafeInteger(event.sessionTurnGeneration));
        assert.equal(event.turnAttemptToken,token);
      }finally{q.end();await session.close();}
    });
  }
}

test('Codex native scope only binds events from an accepted, still-open exact notification',async()=>{
  const book=new NativeTurnObservations();
  const seen=new WeakMap();
  const bind=turnId=>book.accept({engine:'codex',threadId:'thread',turnId},{onAccepted:()=>({
    onEvent:event=>seen.set(event,turnId),onClosed(){}
  })});
  const handlers=book.wrap({
    itemCompleted:(_ids,event)=>book.observe(event),turnCompleted:(_ids,event)=>book.observe(event),
    async delayed(_ids,event){await Promise.resolve();book.observe(event);}
  });
  const ids=turnId=>({threadId:'thread',turnId});
  const before={},first={},second={},late={},foreign={},background={turnScope:'background'},asyncEvent={};
  handlers.itemCompleted(ids('a'),before); bind('a');bind('b');
  handlers.itemCompleted(ids('a'),first);handlers.itemCompleted(ids('b'),second);
  handlers.itemCompleted({threadId:'other',turnId:'b'},foreign);
  handlers.itemCompleted(ids('b'),background);
  await handlers.delayed(ids('b'),asyncEvent);
  handlers.turnCompleted(ids('a'),{});
  handlers.itemCompleted(ids('a'),late);
  assert.equal(seen.get(first),'a');assert.equal(seen.get(second),'b');
  for(const v of [before,late,foreign,background,asyncEvent,{...second}])assert.equal(seen.has(v),false);
  book.close();
});
