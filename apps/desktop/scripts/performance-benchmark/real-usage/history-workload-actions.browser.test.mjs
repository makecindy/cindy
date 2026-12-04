// Test value: production openHistory returns click-to-owned-DOM timing, while
// pre-existing rows, wrong owners and failed actions cannot fabricate endpoints.
// Rule: performance-collection-sdk.md same-clock/real-boundary requirements.
// Existing desktop-workload tests cover receipts, not actual DOM event ordering.
// Minimum failure: one trusted sidebar click followed by delayed owned content.
// Tier: browser (offline synthetic DOM, one fresh headless browser, no Cindy,
// IPC, accounts or network); this is not packaged-client performance evidence.
// Observed standalone duration: 3.5 seconds on Windows headless Edge.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { chromium } from 'playwright-core';
import {exerciseComposition} from './desktop-workload-input.mjs';
import {extractDesktopScoreMeasurements} from './desktop-score-measurements.mjs';
import { openHistory,scrollHistory,searchHistory,openBuddy } from './history-workload-actions.mjs';

test('history click timing observes owned DOM endpoints and always releases listeners', async t => {
 const edge=join(process.env['ProgramFiles(x86)']??'','Microsoft','Edge','Application','msedge.exe');
 const browser=await chromium.launch({headless:true,...(process.env.CINDY_TEST_CHROMIUM?{executablePath:process.env.CINDY_TEST_CHROMIUM}:process.platform==='win32'&&existsSync(edge)?{channel:'msedge'}:{})});
 t.after(()=>browser.close());
 const entry={id:'owned-session-001',tag:'owned-history-fixture',title:'Owned history fixture'};
 await t.test('search waits for its snippet and companion ignores identically named task',async()=>{
  const page=await browser.newPage();
  try{
   await page.setContent('<input aria-label="Search titles or content"><div data-sidebar-session-row="true" data-session-id="owned-session-001"><button>Existing task</button></div><button id="task">Same buddy</button><div data-sidebar-section="teammates"><button id="buddy">Same buddy</button></div>');
   await page.evaluate(()=>{
    window.electronAPI={localDb:{bots:{get:async()=>({canonicalSessionId:'canonical'})}}};
    document.getElementById('task').onclick=()=>{location.hash='/cc-agent/canonical';};
    document.getElementById('buddy').onclick=()=>{location.hash='/bots/owned-buddy/session/canonical';};
   });
   let settled=false;const pending=searchHistory(page,entry).then(value=>{settled=true;return value;});
   await page.waitForFunction(()=>document.querySelector('input').value==='owned-history-fixture');
   await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
   assert.equal(settled,false,'An existing row cannot confirm an unfinished search');
   await page.evaluate(tag=>{const b=document.createElement('button');b.textContent=tag;document.querySelector('[data-sidebar-session-row]').append(b);},entry.tag);
   const result=await pending;assert.equal(result.dom.ownedSnippetVisible,true);
   const buddy=await openBuddy(page,{buddy:{id:'owned-buddy',name:'Same buddy'}});
   assert.equal(buddy.confirmed,true);assert.equal(buddy.canonicalSessionId,'canonical');
  }finally{await page.close();}
 });
 // Real CDP composition with controlled local event delivery. Only the same
 // owner's event after trusted composition begins may confirm overlap.
 await t.test('concurrent input waits inside real composition for the exact owner',async()=>{
  const page=await browser.newPage();
  try{
   await page.setContent('<textarea></textarea>');
   await page.evaluate(()=>{
    const composer=document.querySelector('textarea');
    window.electronAPI={maker:{onEvent(listener){
     const emit=sessionId=>listener({sessionId,event:{type:'text',data:{text:'synthetic'}}});
     emit('owned');
     const during=()=>requestAnimationFrame(()=>emit('foreign'));
     composer.addEventListener('compositionstart',during,{once:true});
     return ()=>composer.removeEventListener('compositionstart',during);
    }}};
   });
   const editor=page.locator('textarea');
   const without=await exerciseComposition({page,editor,streamSessionId:'owned',streamOverlapWaitMs:120});
   assert.equal(without.overlapsStream,false);
   assert(without.stream.some(event=>event.at<without.compositionStartedAt));
   await page.evaluate(()=>{
    window.electronAPI.maker.onEvent=listener=>{
     const composer=document.querySelector('textarea');
     const during=()=>requestAnimationFrame(()=>listener({sessionId:'owned',event:{type:'text',data:{text:'synthetic'}}}));
     composer.addEventListener('compositionstart',during,{once:true});
     return ()=>composer.removeEventListener('compositionstart',during);
    };
   });
   const withOverlap=await exerciseComposition({page,editor,streamSessionId:'owned',streamOverlapWaitMs:1000});
   assert.equal(withOverlap.overlapsStream,true);
   assert(withOverlap.stream.some(event=>event.at>=withOverlap.compositionStartedAt&&event.at<=withOverlap.end));
   assert(withOverlap.inputTimings.every(row=>row.confirmed&&row.trusted));
  }finally{await page.close();}
 });
 const fixture=async mode=>{
  const page=await browser.newPage();
  await page.route('**/*',route=>route.abort());
  await page.setContent('<button id="open">Owned history fixture</button><main data-scroll-container></main>');
  await page.evaluate(({entry,mode})=>{
   location.hash='/cc-agent/other';
   const button=document.getElementById('open'),main=document.querySelector('main');
   window.fixture={pointerDown:null,click:null,ownedDom:null,foreignDom:null,revealed:null,activeObservers:0,clickListeners:0,hashListeners:0};
   const OriginalObserver=MutationObserver;
   window.MutationObserver=class extends OriginalObserver{
    active=false;
    constructor(callback){super(callback);this.owned=callback.name==='check';}
    observe(...args){if(this.owned&&!this.active){window.fixture.activeObservers++;this.active=true;}return super.observe(...args);}
    disconnect(){if(this.owned&&this.active){window.fixture.activeObservers--;this.active=false;}return super.disconnect();}
   };
   const add=window.addEventListener.bind(window),remove=window.removeEventListener.bind(window);
   const clicks=new Set(),hashes=new Set();
   const track=(kind,args,adding)=>{if(kind==='click'&&args[0]?.name==='onClick')(adding?clicks.add(args[0]):clicks.delete(args[0]));if(kind==='hashchange'&&args[0]?.name==='check')(adding?hashes.add(args[0]):hashes.delete(args[0]));window.fixture.clickListeners=clicks.size;window.fixture.hashListeners=hashes.size;};
   window.addEventListener=(kind,...args)=>{track(kind,args,true);return add(kind,...args);};
   window.removeEventListener=(kind,...args)=>{track(kind,args,false);return remove(kind,...args);};
   const message=owner=>{const element=document.createElement('p');element.dataset.messageClientId=owner+'-1';element.textContent='Private fixture text must never enter timing';main.append(element);};
   if(mode==='hidden-fallback')Element.prototype.checkVisibility=undefined;
   if(mode==='already-present')message(entry.tag);
   button.onpointerdown=()=>{window.fixture.pointerDown=performance.now();};
   button.onclick=()=>{
    window.fixture.click=performance.now();location.hash='/cc-agent/'+entry.id+(mode==='wrong-route'?'-other':'');
    if(mode==='timeout'||mode==='click-failure')return;
    if(mode==='already-present')return;
    message('foreign-owner');window.fixture.foreignDom=performance.now();
    // Browser-tier scheduling boundary, not a performance threshold or sleep.
    requestAnimationFrame(()=>{
     if(mode==='hidden-display')main.style.display='none';
     if(mode==='hidden-visibility'||mode==='hidden-fallback')main.style.visibility='hidden';
     if(mode==='hidden-opacity')main.style.opacity='0';
     if(mode==='hidden-attribute')main.hidden=true;
     message(entry.tag);window.fixture.ownedDom=performance.now();
    });
   };
   if(mode==='click-failure')button.disabled=true;
  },{entry,mode});
  return page;
 };
 await t.test('interactive endpoint waits for uncovered editor; trusted input and scroll yield same-clock samples',async()=>{
  const page=await fixture('success');
  try{
   await page.evaluate(()=>{const root=document.createElement('div');root.dataset.chatInputRoot='';root.innerHTML='<div contenteditable="true" style="height:40px;background:white"></div>';document.body.append(root);const overlay=document.createElement('div');overlay.id='overlay';overlay.style.cssText='position:fixed;inset:40px 0 0;background:white;z-index:100';document.body.append(overlay);});
   const pending=openHistory(page,entry,{requireInteractive:true});
   await page.waitForFunction(()=>window.fixture.ownedDom!==null);
   await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(resolve)));
   assert.equal(await page.evaluate(()=>[...window.__cindyWorkloadHistoryTiming.values()][0].interactiveTiming.confirmed),false);
   const reveal=await page.evaluate(()=>{document.getElementById('overlay').remove();return performance.now();});
   const result=await pending;
   assert.ok(result.interactiveTiming.end>=reveal);
   assert.equal(extractDesktopScoreMeasurements(result,'ordinary-open').measurements[0].confirmed,true);
   const input=await exerciseComposition({page,editor:page.locator('[contenteditable="true"]')});
   assert.ok(input.inputTimings.length>0);
   assert.equal(input.inputTimings.every(row=>row.trusted&&row.confirmed&&row.end>=row.start),true,JSON.stringify(input.inputTimings));
   assert.equal(extractDesktopScoreMeasurements(input,'input').measurements[0].confirmed,true);
   assert.equal(JSON.stringify(input).includes('中文输入'),false);
   assert.equal(await page.evaluate(()=>typeof window.__cindyWorkloadInput),'undefined');
   await page.evaluate(tag=>{const main=document.querySelector('main');main.style.cssText='height:150px;overflow:auto';main.replaceChildren();for(let i=1;i<=50;i++){const p=document.createElement('p');p.dataset.messageClientId=tag+'-'+i;p.textContent='row';p.style.height='40px';main.append(p);}main.scrollTop=main.scrollHeight;},entry.tag);
   const scrolled=await scrollHistory(page,entry);
   assert.equal(scrolled.confirmed,true);
   assert.equal(extractDesktopScoreMeasurements(scrolled,'scroll').measurements[0].confirmed,true);
   assert.equal(await page.evaluate(()=>typeof window.__cindyWorkloadScrollTiming),'undefined');
  }finally{await page.close();}
 });
 for(const mode of ['success','already-present','hidden-display','hidden-visibility','hidden-opacity','hidden-attribute','hidden-fallback','wrong-route','timeout','click-failure'])await t.test(mode,async()=>{
  const page=await fixture(mode);
  try{
   if(mode==='timeout'||mode==='click-failure'){
    page.setDefaultTimeout(80);
    await assert.rejects(openHistory(page,entry),{name:'TimeoutError'});
   }else{
    const pending=openHistory(page,entry);
    if(mode.startsWith('hidden')||mode==='wrong-route'){
     await page.waitForFunction(()=>window.fixture.ownedDom!==null);
     await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(resolve)));
     assert.equal(await page.evaluate(()=>[...window.__cindyWorkloadHistoryTiming.values()][0].timing.confirmed),false);
     await page.evaluate(entry=>{const main=document.querySelector('main');main.style.cssText='';main.hidden=false;location.hash='/cc-agent/'+entry.id;window.fixture.revealed=performance.now();},entry);
    }
    const result=await pending,observed=await page.evaluate(()=>window.fixture);
    assert.equal(result.confirmed,true);
    const timing=result.timing;
    assert.equal(timing.ownerId,entry.id);
    assert.equal(timing.clockDomain,'renderer:'+timing.timeOrigin);
    assert.equal(timing.metricId,'history.firstContent');
    assert.equal(JSON.stringify(timing).includes('Private fixture'),false);
    assert.ok(timing.start>=observed.pointerDown);
    assert.ok(timing.start<=observed.click);
    if(mode!=='already-present'){
     assert.equal(timing.confirmed,true);
     assert.equal(timing.endpoint,'first-visible-owned-message-dom');
     assert.equal(timing.missingReason,null);
     assert.ok(timing.end>=observed.ownedDom);
     assert.ok(timing.end>observed.foreignDom);
     assert.ok(timing.end>=timing.start);
     if(observed.revealed!==null)assert.ok(timing.end>=observed.revealed);
    }else{
     assert.equal(timing.confirmed,false);
     assert.equal(timing.end,null);
     assert.equal(timing.missingReason,'owned-message-already-present-at-click');
    }
   }
   const cleaned=await page.evaluate(()=>({registry:typeof window.__cindyWorkloadHistoryTiming,observers:window.fixture.activeObservers,clicks:window.fixture.clickListeners,hashes:window.fixture.hashListeners}));
   assert.deepEqual(cleaned,{registry:'undefined',observers:0,clicks:0,hashes:0});
  }finally{await page.close();}
 });
});
