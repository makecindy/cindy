import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { processReceipt } from '../suite-package.mjs';
import {setTimeout as delay} from 'node:timers/promises';

/** Playwright waitForFunction tests a Promise's truthiness before it resolves.
 * IPC predicates must instead be awaited, serially, with a total deadline.
 * A pending read may finish after timeout; it cannot publish success or repoll. */
export async function waitForPageReceipt(page,predicate,arg,{signal,timeoutMs=15000,pollMs=25,accept=value=>value===true}={}) {
  assert(Number.isFinite(timeoutMs)&&timeoutMs>0&&Number.isFinite(pollMs)&&pollMs>0);
  signal?.throwIfAborted();
  const deadline=performance.now()+timeoutMs;
  let timer,onAbort;
  const stopped=new Promise((_,reject)=>{
    timer=setTimeout(()=>{const error=new Error('IPC receipt wait timed out');error.name='TimeoutError';reject(error);},timeoutMs);
    onAbort=()=>reject(signal.reason??Object.assign(new Error('IPC receipt wait aborted'),{name:'AbortError'}));
    signal?.addEventListener('abort',onAbort,{once:true});
  });
  try{
    for(;;){
      signal?.throwIfAborted();
      const receipt=await Promise.race([Promise.resolve().then(()=>page.evaluate(predicate,arg)),stopped]);
      signal?.throwIfAborted();
      if(performance.now()>=deadline){const error=new Error('IPC receipt wait timed out');error.name='TimeoutError';throw error;}
      if(accept(receipt)===true)return receipt;
      await Promise.race([delay(Math.min(pollMs,Math.max(1,deadline-performance.now())),undefined,{signal}),stopped]);
    }
  }finally{clearTimeout(timer);signal?.removeEventListener('abort',onAbort);}
}

export async function ownedProcessIdentity(pid,{exe,profile},read=processReceipt) {
  const raw=await read(pid);
  assert(typeof raw?.created==='string'&&Number.isFinite(Date.parse(raw.created)),'Missing OS creation identity');
  assert(typeof raw.exe==='string'&&typeof raw.commandLine==='string'&&raw.exe.toLowerCase()===exe.toLowerCase()&&raw.commandLine.includes(profile),'Process is not the owned candidate');
  return {pid,createdUtc:raw.created,processInstanceId:createHash('sha256').update(`${pid}\0${raw.created}\0${raw.exe.toLowerCase()}`).digest('hex'),identitySource:'OS PID+creation-time+verified executable/profile'};
}
export function verifyClear({ownerId,before,after,projection,dom}) {
  const previous=before?.clearedAt==null?-Infinity:new Date(before.clearedAt).getTime();
  return after?.id===ownerId&&before?.id===ownerId&&projection?.sessionId===ownerId
    &&after.clearedAt!=null&&Number.isFinite(new Date(after.clearedAt).getTime())&&new Date(after.clearedAt).getTime()>previous
    &&projection.clearBoundaryMs===new Date(after.clearedAt).getTime()
    &&projection.turnInProgress===false&&Array.isArray(projection.pendingQueue)&&projection.pendingQueue.length===0
    &&dom?.sessionId===ownerId&&dom.routeMatches===true&&dom.mountedCount===0;
}

export async function clearOwnedSession({page,editor,entry,readViewport,signal,onReceipt=async()=>{}}) {
  signal?.throwIfAborted();
  const before=await page.evaluate(id=>window.electronAPI.localDb.sessions.get(id),entry.id);
  assert.equal(before?.title,entry.title,'Clear target must be this driver dataset');
  assert.equal((await editor.evaluate(el=>el.value??el.innerText)).trim(),'','Clear refuses another draft');
  // Enter selects the slash-palette completion, leaving '/clear ' unsent.
  // Submit through the actual send control; the durable/owner/DOM checks below
  // still decide whether the application cleared anything.
  const requestAt=performance.now();await editor.fill('/clear');
  await page.getByRole('button',{name:/^(发送消息|Send message)$/,exact:true}).click();
  let receipt,lastReadback=null;
  try {
    await waitForPageReceipt(page,async ({id,previous,tag})=>{const s=await window.electronAPI.localDb.sessions.get(id),p=await window.electronAPI.maker.input.getProjection(id);
      const ownedMountedCount=[...document.querySelectorAll('[data-message-client-id]')].filter(e=>e.dataset.messageClientId.startsWith(tag+'-')).length;
      const confirmed=s?.clearedAt!=null&&new Date(s.clearedAt).getTime()>previous&&p?.sessionId===id&&p.turnInProgress===false&&p.pendingQueue?.length===0&&ownedMountedCount===0;
      return {ownerId:id,sessionId:s?.id??null,clearedAt:s?.clearedAt??null,previousClearMs:previous,projectionOwnerId:p?.sessionId??null,clearBoundaryMs:p?.clearBoundaryMs??null,turnInProgress:p?.turnInProgress??null,pendingCount:p?.pendingQueue?.length??null,ownedMountedCount,confirmed};
    },{id:entry.id,previous:before.clearedAt==null?-1:new Date(before.clearedAt).getTime(),tag:entry.tag},{signal,timeoutMs:15000,accept:value=>{lastReadback=value;return value.confirmed===true;}});
    const state=await page.evaluate(async id=>({after:await window.electronAPI.localDb.sessions.get(id),projection:await window.electronAPI.maker.input.getProjection(id)}),entry.id);
    const dom=await readViewport(page,entry);receipt={ownerId:entry.id,before,after:state.after,projection:state.projection,dom,requestAt};
    receipt.confirmed=verifyClear(receipt);return receipt;
  } finally {
    // Bounded diagnostic fields only, even on timeout: no projection payload,
    // session title, draft or message content. Never replace the original error.
    if(lastReadback)await Promise.resolve().then(()=>onReceipt({...lastReadback,kind:'clear-last-readback',requestAt})).catch(()=>{});
    await editor.fill('').catch(()=>{});
  }
}

/** Independent facts only. A request/success boolean cannot stand in for an owner release. */
export function verifyLifecycle(chain) {
  const reasons=[];
  if(!(chain.activityCount>0))reasons.push('zero-activity');
  if(!chain.clear?.confirmed||!verifyClear(chain.clear))reasons.push('clear-not-confirmed');
  const processVerdict=verifyProcessTransition(chain);reasons.push(...processVerdict.reasons);
  if(chain.reopenOwnerId!==chain.ownerId||chain.clear?.ownerId!==chain.ownerId)reasons.push('wrong-session-owner');
  return {confirmed:reasons.length===0,reasons,disposition:processVerdict.disposition};
}

export function verifyProcessTransition(chain) {
 const reasons=[];
  if(!chain.before?.processInstanceId||!chain.before?.createdUtc)reasons.push('missing-process-generation');
  if(chain.close?.processInstanceId!==chain.before?.processInstanceId)reasons.push('wrong-close-owner');
  const exited=chain.close?.exited===true;
  const resident=chain.close?.exited===false&&chain.close?.released===true&&typeof chain.close?.residentReason==='string'&&chain.close.residentReason.length>0;
  if(!exited&&!resident)reasons.push('exit-or-residency-unconfirmed');
  if(!chain.reopened?.processInstanceId||!chain.reopened?.createdUtc|| (exited&&chain.before?.processInstanceId===chain.reopened.processInstanceId))reasons.push('reopen-generation-unconfirmed');
 return {confirmed:reasons.length===0,reasons,disposition:exited?'os-exit':resident?'legitimate-resident':'unknown'};
}

/** Actual process restart has a separate evidence contract from fault restoration.
 * exitMonotonicMs is captured immediately after OS-close confirmation; this is a
 * driver clock, never a calibration of either SDK process clock. */
export async function recordProcessReopenEvidence({save,runId,ownerId,dataOwnerId,oldProcessInstanceId,newProcessInstanceId,before,closed,reopened,reopenedOwner,verdict,exitMonotonicMs}) {
 const clockDomain='driver:'+process.pid;
 const transition=verifyProcessTransition({before,close:closed,reopened});
 const confirmed=verdict.confirmed===true&&transition.confirmed&&transition.disposition==='os-exit'&&oldProcessInstanceId!==newProcessInstanceId&&reopenedOwner?.id===dataOwnerId;
 const common={runId,ownerId,dataOwnerId,clockDomain,requestOnly:false};
 const exit=await save('process-reopen-exit',{...common,processInstanceId:oldProcessInstanceId,native:closed,confirmed:closed.exited===true,monotonicMs:exitMonotonicMs});
 const success=await save('process-reopen-readback',{...common,processInstanceId:newProcessInstanceId,before,reopened,reopenedOwner,verdict,transition,confirmed,productOutcome:confirmed?'success':'failure',monotonicMs:performance.now()});
 return {kind:'process-reopen',confirmed,ownerId,dataOwnerId,oldProcessInstanceId,newProcessInstanceId,disposition:transition.disposition,evidenceRefs:[{...exit,confirmation:{kind:'os-exit',confirmedPointer:'/confirmed'}},{...success,confirmation:{kind:'product-terminal',confirmedPointer:'/confirmed',outcomePointer:'/productOutcome'}}]};
}
