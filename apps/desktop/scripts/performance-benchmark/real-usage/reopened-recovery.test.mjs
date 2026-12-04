import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { hideOthers } from 'aria-hidden';
import { deferReopenedInterruptedTasks } from './account-route.mjs';

test('late startup dialog hides the application root; only its non-resume choice precedes recall',async()=>{
  for (const kind of ['late','none','unknown','second-modal','owner-changed']) {
    const sid='10000000-0000-4000-8000-000000000001';
    const dom=new JSDOM('<body><div id="root"><section data-scroll-container><div data-message-client-id="prior"><p>answer</p></div></section></div></body>',
      {runScripts:'outside-only',url:'https://fixture.local/#/cc-agent/'+sid});
    const w=dom.window; let modal,undo,clicked=0;
    try {
      w.electronAPI={localDb:{sessions:{interruptedResumeCandidates:async()=>kind==='none'||kind==='unknown'?[]:[{sessionId:'synthetic'}],
        getMany:async()=>[{id:'synthetic'}]}}};
      const alert={
        count:async()=>modal?1:0,
        waitFor:async({state})=>{
          if(state==='hidden'){assert(!modal);return;}
          modal=w.document.createElement('aside');modal.setAttribute('role','alertdialog');w.document.body.appendChild(modal);
          undo=hideOthers(modal,w.document.body);
          assert.equal(w.document.getElementById('root').getAttribute('aria-hidden'),'true');
          if(kind==='owner-changed') w.location.hash='/cc-agent/foreign';
        },
        getByRole:(role,{name,exact})=>{
          assert.equal(role,'button');assert(exact && name.test('暂不继续') && !name.test('继续所选任务'));
          return {count:async()=>1,click:async()=>{clicked++;undo();modal.remove();modal=null;}};
        }
      };
      const page={evaluate:async(fn,arg)=>w.eval('('+fn.toString()+')')(arg),
        getByRole:(role,{name})=>{assert(role==='alertdialog' && name.test('继续上次中断的任务'));return alert;},
        locator:()=>({count:async()=>kind==='unknown'?1:modal?(kind==='second-modal'?2:1):0})};
      const result=deferReopenedInterruptedTasks(page,sid,'prior');
      if(kind==='late'){
        const receipt=await result;
        assert(receipt.deferred && receipt.hiddenOwner.appRoot && receipt.hiddenOwner.radixIsolation);
        assert.equal(clicked,1);assert(!w.document.getElementById('root').hasAttribute('aria-hidden'));
      } else if(kind==='none'){assert.deepEqual(await result,{expected:false,deferred:false});assert.equal(clicked,0);}
      else {await assert.rejects(result,/modal|ambiguous/);assert.equal(clicked,0);}
    } finally {if(modal && undo)undo();w.close();}
  }
});
