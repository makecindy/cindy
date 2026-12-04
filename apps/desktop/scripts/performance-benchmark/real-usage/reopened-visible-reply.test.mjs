import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { forkRecall, reopenedReplyState } from './experience-task.mjs';
import { installForegroundTurnReply } from '../foreground-turn-reply.mjs';

const sid = '10000000-0000-4000-8000-000000000001';
const marker = '0123456789abcdef0123456789abcdef';
function fixture() {
  const dom = new JSDOM('<main data-scroll-container></main>', {runScripts:'outside-only',
    pretendToBeVisual:true,url:'https://fixture.local/#/cc-agent/'+sid});
  const w = dom.window, parent = w.document.querySelector('main');
  const rect = {left:0,right:200,top:0,bottom:80,width:200,height:80};
  w.HTMLElement.prototype.getBoundingClientRect = () => rect;
  return {w,parent,rect,close:()=>w.close()};
}
for (const engine of ['codex','claude-code']) test(engine+' fork must emit the prefixed blind code in a unique new child paragraph', () => {
  const challenge = forkRecall(marker);
  assert.equal(challenge.marker, 'FORK-' + marker);
  assert(!challenge.prompt.includes(marker));
  for (const variant of ['child', 'unprefixed', 'old-row', 'duplicate', 'foreign-session', 'foreign-engine', 'one-char-short']) {
    const {w, parent, close} = fixture();
    try {
      let dispatch;
      w.PerformanceObserver = {supportedEntryTypes: []};
      w.electronAPI = {maker: {onEvent: cb => { dispatch = cb; return () => {}; }}};
      if (variant === 'old-row') parent.innerHTML = '<div data-message-client-id="row"></div>';
      w.eval('(' + installForegroundTurnReply.toString() + ')')({
        sessionId: sid, engine, marker: challenge.marker, attempt: 1, requireViewport: true,
      });
      const probe = w.__foregroundTurnReply;
      probe.start();
      const reply = variant === 'unprefixed' ? marker : variant === 'one-char-short' ? challenge.marker.slice(0,-1) : challenge.marker;
      const paragraph = '<p>' + reply + '</p>';
      parent.innerHTML = '<div data-message-client-id="row">' + paragraph +
        (variant === 'duplicate' ? paragraph : '') + '</div>';
      dispatch({sessionId: variant === 'foreign-session' ? 'other' : sid, persistId: 'row',
        event: {type: 'text', source: variant === 'foreign-engine' ? 'pi' : engine, data: {text: reply}}});
      assert.equal(probe.domSeen(), variant === 'child');
      probe.finish();
    } finally { close(); }
  }
});

test('reopened prior answer requires owner, unique real paragraph and visible content',()=>{
  const {w,parent,close} = fixture();
  try {
    parent.innerHTML = '<div data-message-client-id="prior" data-message-placeholder aria-hidden="true"></div>';
    const state=w.eval('('+reopenedReplyState.toString()+')'), q={sid,id:'prior',marker};
    assert.equal(state(q).hidden,true); assert.equal(state({...q,readyOnly:true}),false);
    const row=parent.firstChild;
    row.innerHTML='<p>'+marker+'</p>';
    assert.equal(state({...q,readyOnly:true}),false);
    row.removeAttribute('aria-hidden'); row.removeAttribute('data-message-placeholder');
    assert.equal(state({...q,readyOnly:true}),true);
    assert.equal(state({...q,sid:'foreign',readyOnly:true}),false);
    row.innerHTML+='<p>'+marker+'</p>';
    assert.equal(state({...q,readyOnly:true}),false);
  } finally {close();}
});
test('frame poll sees real geometry-only reveal and refuses placeholder/non-paragraph/absent text',()=>{
  for (const variant of ['geometry','placeholder','non-paragraph','absent']) {
    const {w,parent,rect,close}=fixture();
    try {
      let ingress;
      w.PerformanceObserver={supportedEntryTypes:[]};
      w.electronAPI={maker:{onEvent:cb=>{ingress=cb;return ()=>{};}}};
      w.eval('('+installForegroundTurnReply.toString()+')')({sessionId:sid,engine:'pi',marker,attempt:1,requireViewport:true});
      const probe=w.__foregroundTurnReply; probe.start();
      parent.innerHTML='<div data-message-client-id="new"></div>';
      const row=parent.firstChild;
      const tag=variant==='non-paragraph'?'span':'p';
      row.innerHTML='<'+tag+'>'+(variant==='absent'?'other':marker)+'</'+tag+'>';
      if (variant==='placeholder') row.setAttribute('data-message-placeholder','');
      const el=row.firstChild;
      if (variant==='geometry') el.getBoundingClientRect=()=>({...rect,top:1000,bottom:1080});
      ingress({sessionId:sid,persistId:'new',event:{source:'pi',type:'text',data:{text:marker}}});
      assert.equal(probe.domSeen(),false);
      if (variant==='geometry') el.getBoundingClientRect=()=>rect;
      assert.equal(probe.domSeen(),variant==='geometry');
      const receipt=probe.finish();
      assert.equal(Number.isFinite(receipt.submitToMarkerDomMs),variant==='geometry');
      if (variant!=='geometry') {
        assert.equal(receipt.missingParagraph.rowCount,1);
        assert.equal(receipt.missingParagraph.placeholder,variant==='placeholder');
        assert.equal(receipt.missingParagraph.rowContainsMarker,variant!=='absent');
        assert(!JSON.stringify(receipt.missingParagraph).includes(marker));
      }
    } finally {close();}
  }
});
