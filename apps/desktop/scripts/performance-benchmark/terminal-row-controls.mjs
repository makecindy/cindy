import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {armTerminalRowReceipt} from './terminal-row-receipt.mjs';

export async function checkTerminalRows(page, report) {
  report.terminalCases=[];
  for (const [index,condition] of ['changed','already-present','cancelled','failed','ambiguous'].entries()) {
    const engine=['pi','codex','claude-code','pi','codex'][index];
    const scope={attempt:index+1,engine,sessionId:'fixture-session-beta',marker:randomBytes(16).toString('hex')};
    await page.evaluate(armTerminalRowReceipt,scope);
    await page.evaluate(async ({attempt,engine,sessionId,marker,condition})=>{
      const emit=(id,type,data,session=sessionId)=>window.__uiPage.emit('maker-event',{
        sessionId:session,persistId:id,event:{source:engine,type,data},
      });
      const id='terminal-fixture-'+attempt;
      const text=marker+' complete';
      emit(id,'text',{text,isFinal:true,isFullText:true},'other-session');
      if (condition==='failed') { emit(undefined,'error',{message:'fixture failure',isTerminal:true}); return; }
      if (condition==='cancelled') { emit(undefined,'done',{cancelled:true}); return; }
      if (condition==='changed' || condition==='already-present') {
        const initial = condition === 'changed' ? marker : text;
        emit(id,'text',{text:initial,isFinal:false});
        const deadline=performance.now()+2500;
        while(![...document.querySelectorAll('[data-message-client-id="'+id+'"] p')].some(p=>p.textContent.trim()===initial)){
          if(performance.now()>deadline)throw Error('Initial expected row missing');
          await new Promise(resolve=>requestAnimationFrame(resolve));
        }
      }
      emit(id,'text',{text,isFinal:true,isFullText:true});
      if(condition==='ambiguous') emit(id+'-second','text',{text,isFinal:true,isFullText:true});
      emit(undefined,'done',{});
    },{...scope,condition});
    await page.waitForTimeout(350);
    const receipt=await page.evaluate(()=>window.__terminalRowReceipt.finish());
    const diagnostic=await page.evaluate(({attempt,marker})=>{
      const r=document.querySelector('[data-message-client-id="terminal-fixture-'+attempt+'"]');
      const expected=marker+' complete';
      return {rowPresent:!!r,markdownCount:r?.querySelectorAll('.msg-markdown').length??0,
        exactParagraphs:[...(r?.querySelectorAll('p')??[])].filter(p=>p.textContent.trim()===expected).length,
        exactBlocks:[...(r?.querySelectorAll('.msg-markdown')??[])].filter(p=>p.textContent.trim()===expected).length};
    },scope);
    report.terminalCases.push({condition,...receipt,diagnostic});
    assert.equal(receipt.productTerminalToFinalReactCommitMs,null);
    if(condition==='changed') {
      assert.equal(receipt.finalEvents,1);
      assert(receipt.finalSnapshotToExpectedRowMutationMs!==null);
    } else assert.equal(receipt.finalSnapshotToExpectedRowMutationMs,null);
    if(condition==='already-present') assert.equal(receipt.alreadyPresent,true);
    if(condition==='failed' || condition==='cancelled') {
      assert.equal(receipt.finalEvents,0);assert.equal(receipt.terminals[condition],1);
    }
    if(condition==='ambiguous') assert(receipt.ambiguous && receipt.finalEvents===2);
  }
}
