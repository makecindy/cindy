import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {historyViewport,releaseHistoryRoute} from './history-workload.mjs';
import {waitForPageReceipt} from './lifecycle-workload.mjs';
import {editableViewportReady} from './desktop-workload-startup.mjs';

async function closeOwnedSearch(page){
 if(await page.evaluate(()=>window.__cindyWorkloadSearch===true)){const search=page.getByRole('textbox',{name:/搜索标题或内容|Search titles or content/}).first();if(await search.isVisible())await search.fill('');await page.keyboard.press('Escape');await page.evaluate(()=>{delete window.__cindyWorkloadSearch;});}
}
export async function openHistory(page,entry,{requireInteractive=false}={}){
 await closeOwnedSearch(page);
 const target=page.getByText(entry.title,{exact:true}).filter({visible:true}).first(),token=randomUUID();
 // Both endpoints are observed inside this renderer. Playwright actionability,
 // transport and post-click polling are deliberately outside the measured span.
 await target.evaluate((element,{token,id,tag,requireInteractive})=>{
  const probes=window.__cindyWorkloadHistoryTiming??=new Map();
  const timeOrigin=performance.timeOrigin;
  const timing={schemaVersion:1,metricId:'history.firstContent',unit:'ms',start:null,end:null,
   clockDomain:'renderer:'+timeOrigin,timeOrigin,ownerId:id,endpoint:'first-visible-owned-message-dom',
   confirmed:false,missingReason:'target-click-not-observed'};
  const interactiveTiming={...timing,metricId:'entry.openInteractive',endpoint:'click-to-visible-editable-owned-view'};
  let observer=null,frame=null,done=false;
  const ownsMessage=()=>[...document.querySelectorAll('[data-message-client-id]')].some(node=>node.dataset.messageClientId.startsWith(tag+'-'));
  const routeMatches=()=>{try{return decodeURIComponent(location.hash.slice(1).split(/[?#]/)[0]).replace(/\/$/,'')==='/cc-agent/'+id;}catch{return false;}};
  const visible=node=>{
   if(document.visibilityState!=='visible'||!node.isConnected)return false;
   if(typeof node.checkVisibility==='function'&&!node.checkVisibility({checkOpacity:true,checkVisibilityCSS:true,contentVisibilityAuto:true}))return false;
   for(let parent=node;parent;parent=parent.parentElement){const style=getComputedStyle(parent);if(parent.hidden||style.display==='none'||['hidden','collapse'].includes(style.visibility)||Number(style.opacity)===0)return false;}
   const rect=node.getBoundingClientRect(),scroll=node.closest('[data-scroll-container]')?.getBoundingClientRect();
   return rect.width>0&&rect.height>0&&rect.bottom>Math.max(0,scroll?.top??0)&&rect.top<Math.min(innerHeight,scroll?.bottom??innerHeight)&&rect.right>Math.max(0,scroll?.left??0)&&rect.left<Math.min(innerWidth,scroll?.right??innerWidth);
  };
  const ready=()=>routeMatches()&&[...document.querySelectorAll('[data-message-client-id]')].some(node=>node.dataset.messageClientId.startsWith(tag+'-')&&visible(node));
  const interactiveReady=()=>ready()&&[...document.querySelectorAll('[data-chat-input-root] [contenteditable="true"]')].some(el=>{if(!visible(el)||el.getAttribute('aria-disabled')==='true')return false;const r=el.getBoundingClientRect(),hit=document.elementFromPoint(Math.max(0,Math.min(innerWidth-1,r.left+r.width/2)),Math.max(0,Math.min(innerHeight-1,r.top+r.height/2)));return hit&&(hit===el||el.contains(hit));});
  const cleanup=()=>{window.removeEventListener('click',onClick,true);window.removeEventListener('hashchange',check);observer?.disconnect();if(frame!==null)cancelAnimationFrame(frame);frame=null;};
  const finish=()=>{done=true;cleanup();};
  const check=()=>{
   if(done||timing.start===null||!ready())return;
   const end=performance.now();
   if(!timing.confirmed&&Number.isFinite(end)&&end>=timing.start){timing.end=end;timing.confirmed=true;timing.missingReason=null;}
   if(interactiveReady()&&Number.isFinite(end)&&end>=timing.start){interactiveTiming.end=end;interactiveTiming.confirmed=true;interactiveTiming.missingReason=null;}
   if(timing.confirmed&&(!requireInteractive||interactiveTiming.confirmed))finish();
  };
  const onClick=event=>{
   if(done||timing.start!==null||!event.isTrusted||!event.composedPath().includes(element))return;
   timing.start=performance.now();interactiveTiming.start=timing.start;
   if(!Number.isFinite(timing.start)){timing.start=null;timing.missingReason='renderer-clock-invalid';finish();return;}
   // A currently mounted target is a revisit, not a new first-content endpoint.
   if(ownsMessage()){timing.missingReason=interactiveTiming.missingReason='owned-message-already-present-at-click';finish();return;}
   timing.missingReason='first-visible-owned-message-dom-not-observed';
   observer=new MutationObserver(check);
   observer.observe(document.documentElement,{childList:true,subtree:true,attributes:true,attributeFilter:['data-message-client-id','class','style','hidden']});
   window.addEventListener('hashchange',check);
   // CSS animations and layout can reveal a mounted row without a mutation.
   const nextFrame=()=>{frame=null;check();if(!done)frame=requestAnimationFrame(nextFrame);};
   frame=requestAnimationFrame(nextFrame);
  };
  probes.set(token,{timing,interactiveTiming,cleanup,ready:requireInteractive?interactiveReady:ready});
  window.addEventListener('click',onClick,true);
 },{token,id:entry.id,tag:entry.tag,requireInteractive});
 try{
  await target.click();
  await page.waitForFunction(token=>window.__cindyWorkloadHistoryTiming?.get(token)?.ready()===true,token);
  const dom=await historyViewport(page,entry);assert(dom.routeMatches&&dom.mountedCount>0);
  const timing=await page.evaluate(token=>window.__cindyWorkloadHistoryTiming?.get(token)?.timing??null,token);
  const interactiveTiming=await page.evaluate(token=>window.__cindyWorkloadHistoryTiming?.get(token)?.interactiveTiming??null,token);
  return {ownerId:entry.id,dom,confirmed:true,activityCount:1,timing,interactiveTiming,correctness:{contractVersion:1,checks:[{id:'owned-route',expected:true,actual:dom.routeMatches,passed:dom.routeMatches},{id:'owned-content',expected:true,actual:dom.mountedCount>0,passed:dom.mountedCount>0}]}};
 }finally{
  // Navigation/renderer destruction can remove the entire context. Never mask
  // the original action failure with cleanup in that already-destroyed context.
  await page.evaluate(token=>{const probes=window.__cindyWorkloadHistoryTiming;probes?.get(token)?.cleanup();probes?.delete(token);if(probes?.size===0)delete window.__cindyWorkloadHistoryTiming;},token).catch(()=>{});
 }
}
export async function scrollHistory(page,entry,{paginate=false,signal}={}){
 const before=await historyViewport(page,entry);
 const list=page.locator('[data-scroll-container]').filter({has:page.locator(`[data-message-client-id^="${entry.tag}-"]`)}).first();
 const ordinal=ids=>Math.min(...ids.map(id=>Number(id.slice(entry.tag.length+1))));
 const start=ordinal(before.visibleIds);let after=before;
 await list.evaluate(el=>{
  const points=[];let active=false,frame=null;const timeOrigin=performance.timeOrigin;
  const tick=t=>{if(active&&points.length<256)points.push(t);frame=requestAnimationFrame(tick);};
  const wheel=e=>{if(e.isTrusted)active=true;};el.addEventListener('wheel',wheel,{capture:true});frame=requestAnimationFrame(tick);
  window.__cindyWorkloadScrollTiming={finish:()=>{cancelAnimationFrame(frame);el.removeEventListener('wheel',wheel,true);return {schemaVersion:1,points,intervals:points.slice(1).map((v,i)=>v-points[i]),unit:'ms',timeOrigin,clockDomain:'renderer:'+timeOrigin,endpoint:'raf-interval-during-owned-scroll',visibility:document.visibilityState,trustedWheel:active};}};
 });
 let frameTiming;
 try{
 for(let n=0;n<(paginate?8:1);n++){
  signal?.throwIfAborted();await list.hover();await page.mouse.wheel(0,-1200);
  await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));
  after=await historyViewport(page,entry);if(ordinal(after.visibleIds)<start)break;
 }
 }finally{frameTiming=await page.evaluate(()=>{const r=window.__cindyWorkloadScrollTiming?.finish();delete window.__cindyWorkloadScrollTiming;return r;}).catch(()=>null);}
 const changed=JSON.stringify(after.visibleIds)!==JSON.stringify(before.visibleIds);
 if(frameTiming)Object.assign(frameTiming,{ownerId:entry.id,confirmed:changed&&frameTiming.trustedWheel&&frameTiming.visibility==='visible'&&frameTiming.intervals.length>0});
 return {ownerId:entry.id,before,after,frameTiming,correctness:{contractVersion:1,checks:[{id:'owned-scroll-advanced',expected:true,actual:changed,passed:changed}]},confirmed:changed,activityCount:changed?1:0,boundary:paginate?'rendered older history; actual DB request separately evidenced by SDK operation receipts':'visible scroll advancement',missingReason:changed?null:'no-older-visible-row-in-bounded-scroll'};
}
export async function searchHistory(page,entry,{preview=false}={}){
 const input=page.getByRole('textbox',{name:/搜索标题或内容|Search titles or content/}).first();
 if(!await input.isVisible())await page.getByRole('button',{name:/^(搜索|Search)$/}).first().click();
 // Every assistant row contains this owned marker; never query a user's content.
 await input.fill(entry.tag);await page.evaluate(()=>{window.__cindyWorkloadSearch=true;});
 const result=page.locator(`[data-sidebar-session-row="true"][data-session-id="${entry.id}"]`).filter({visible:true}).first();
 await result.waitFor({state:'visible'});
 // The session row exists before the asynchronous search completes. Only its
 // owned snippet proves this query returned, rather than the pre-search list.
 const hit=result.locator('button').filter({hasText:entry.tag}).filter({visible:true}).first();
 await hit.waitFor({state:'visible'});
 const before=await result.evaluate((el,tag)=>({resultVisible:el.getBoundingClientRect().height>0,ownerId:el.getAttribute('data-session-id'),ownedSnippetVisible:el.textContent.includes(tag),buttons:el.querySelectorAll('button').length}),entry.tag);
 assert(before.ownerId===entry.id&&before.resultVisible&&before.ownedSnippetVisible);
 if(!preview)return {ownerId:entry.id,dom:before,confirmed:true,activityCount:1};
 await hit.click();
 await page.waitForFunction(id=>location.hash.includes(id),entry.id);
 const dom=await historyViewport(page,entry);assert(dom.routeMatches&&dom.mountedCount>0);
 return {ownerId:entry.id,search:before,dom,confirmed:true,activityCount:1,boundary:'production search snippet select to history anchor DOM'};
}
/** Fixture refresh re-enters production startup/environment gates. Its actual
 * cost is retained separately; it is never a buddy-click latency measurement. */
export async function reloadOwnedFixturePage(page,onSetup=async()=>{}){
 const start=performance.now();let confirmed=false;
 try{await page.reload();await page.waitForFunction(editableViewportReady,null,{timeout:60000});confirmed=true;}
 finally{await onSetup({kind:'fixture-reload-readiness',confirmed,elapsedMs:performance.now()-start,clockDomain:'driver:'+process.pid,notScoreMeasurement:true,boundary:'fixture reload to production visible editable viewport; includes startup environment and DB readiness'});}
}
export async function ensureBuddy(page,state,{reload=true,onSetup}={}){
 if(!state.buddy){
  const id=randomUUID(),name='WorkloadBuddy-'+id;
  const route=state.dataset?.route;assert(route?.providerId&&route?.model,'history-buddy-route-required');
  const created=await page.evaluate(async({id,name,route})=>{const b=await window.electronAPI.localDb.bots.create({id,name,description:'Synthetic isolated navigation workload',prepareInvitation:false,capabilities:{modelChainOverride:[{harness:'codex',providerId:route.providerId,model:route.model}]}});return {id:b.id??id};},{id,name,route});
  assert(created.id===id);state.buddy={id,name};if(reload)await reloadOwnedFixturePage(page,onSetup);
 }
 return state.buddy;
}
export async function openBuddy(page,state,{onSetup}={}){
 await closeOwnedSearch(page);
 // A canonical task can have the same title as its companion. The global
 // button/name locator can click that task and correctly enter /cc-agent/*.
 const bot=await ensureBuddy(page,state,{onSetup});await page.locator('[data-sidebar-section="teammates"]').getByRole('button').filter({has:page.getByText(bot.name,{exact:true})}).filter({visible:true}).first().click();
 await page.waitForFunction(id=>location.hash.split('?')[0].endsWith('/bots/'+id)||location.hash.includes('/bots/'+id+'/'),bot.id);
 await waitForPageReceipt(page,async id=>typeof (await window.electronAPI.localDb.bots.get(id))?.canonicalSessionId==='string',bot.id,{});
 const receipt=await page.evaluate(async id=>{const b=await window.electronAPI.localDb.bots.get(id);return {ownerId:id,canonicalSessionId:b?.canonicalSessionId??null,routeMatches:location.hash.includes('/bots/'+id),visibility:document.visibilityState};},bot.id);
 return {...receipt,confirmed:receipt.routeMatches,activityCount:receipt.routeMatches?1:0};
}
export async function exerciseUnread(page,state,entry,{signal,onSetup}={}){
 const opened=await openBuddy(page,state,{onSetup}),bot=state.buddy;
 // Opening the canonical view lets the product create/resolve its session. Do not invent a session link.
 await waitForPageReceipt(page,async id=>!!(await window.electronAPI.localDb.bots.get(id))?.canonicalSessionId,bot.id,{signal});
 const before=await page.evaluate(async id=>{const b=await window.electronAPI.localDb.bots.get(id),r=await window.electronAPI.localDb.bots.readState.get();return {canonicalSessionId:b.canonicalSessionId,readAt:r.acknowledgedPositions?.[id]??null,hasOwner:!!r.ownerId};},bot.id);
 assert(before.hasOwner);await openHistory(page,entry);
 const marker='workload-unread-'+randomUUID();
 const reply=await page.evaluate(async({id,marker})=>{const m=await window.electronAPI.localDb.messages.create(id,{clientId:marker,role:'assistant',content:'Synthetic unread reply '+marker});return {clientId:m.clientId,createdAt:m.createdAt};},{id:before.canonicalSessionId,marker});assert(reply.clientId===marker);
 await openBuddy(page,state);
 await page.locator(`[data-message-client-id="${marker}"]`).waitFor({state:'visible'});
 await waitForPageReceipt(page,async({id,at})=>{const r=await window.electronAPI.localDb.bots.readState.get();return (r.acknowledgedPositions?.[id]??0)>=at;},{id:bot.id,at:Date.parse(reply.createdAt)},{signal});
 const after=await page.evaluate(async id=>{const r=await window.electronAPI.localDb.bots.readState.get();return {readAt:r.acknowledgedPositions?.[id]??null,hasOwner:!!r.ownerId};},bot.id);
 return {ownerId:bot.id,sessionId:before.canonicalSessionId,before,reply,after,confirmed:after.hasOwner&&after.readAt>=Date.parse(reply.createdAt),activityCount:1,boundary:'production canonical reply visible then persisted read-through acknowledgement; not a manually marked read receipt'};
}
/** Final run cleanup: only exact IDs + titles/names created by this driver. Retain archived
 * synthetic rows as originals; do not enumerate/delete arbitrary profile data. */
export async function releaseOwnedDesktopFixtures(page,entries,buddy,route){
 const result=await page.evaluate(async({entries,buddy})=>{
  const receipts=[];
  for(const entry of entries){
   const current=await window.electronAPI.localDb.sessions.get(entry.id);if(current?.title!==entry.title)throw Error('Owned fixture title changed; cleanup refused');
   await window.electronAPI.maker.closeSession(entry.id,{preserveWorkspace:true});await window.electronAPI.localDb.sessions.update(entry.id,{status:'archived'});
   const after=await window.electronAPI.localDb.sessions.get(entry.id),p=await window.electronAPI.maker.input.getProjection(entry.id);
   receipts.push({ownerId:entry.id,archived:after?.status==='archived',projection:{sessionId:p.sessionId,turnInProgress:p.turnInProgress,pendingCount:p.pendingQueue?.length??null},confirmed:after?.status==='archived'&&p.sessionId===entry.id&&p.turnInProgress===false&&p.pendingQueue?.length===0});
  }
  if(buddy){const b=await window.electronAPI.localDb.bots.get(buddy.id);if(b?.name!==buddy.name)throw Error('Owned buddy name changed; cleanup refused');if(b.canonicalSessionId)await window.electronAPI.maker.closeSession(b.canonicalSessionId,{preserveWorkspace:true});await window.electronAPI.localDb.bots.update({id:buddy.id,enabled:false});const after=await window.electronAPI.localDb.bots.get(buddy.id);receipts.push({ownerId:buddy.id,paused:after?.status==='paused'||after?.enabled===false,confirmed:after?.status==='paused'||after?.enabled===false});}
  return {confirmed:receipts.length>0&&receipts.every(r=>r.confirmed),receipts,boundary:'owned synthetic sessions archived, native sessions closed, owned bot paused; persistent fixture rows retained, no unrelated owner scanned'};
 },{entries,buddy});
 const provider=route?await releaseHistoryRoute(page,route):null;
 return {...result,provider,confirmed:result.confirmed&&(!provider||provider.confirmed)};
}
