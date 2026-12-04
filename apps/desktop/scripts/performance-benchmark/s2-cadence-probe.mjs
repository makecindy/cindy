import {setTimeout as delay} from 'node:timers/promises';

// Identical byte count and pacing on both wire protocols; identity bytes vary per request.
export async function writeCadence(slot, receipt, emit, closed) {
  const tag=slot.marker+'X'+receipt.requestId.replaceAll('-','')+'N';
  receipt.cadenceWrites=[];
  for(let n=1;n<=8;n++){
    if(n>1) await delay(100);
    if(closed()) return;
    emit(tag+n+'Z ');
    const at=performance.now();
    receipt.firstTextAtMs??=at;
    receipt.cadenceWrites.push({ordinal:n,atMs:at});
  }
}

// Self-contained because Playwright serializes this into the real renderer.
export function installCadenceProbe({sessionId,engine,marker}) {
  if(window.__s2Cadence || !/^[a-f0-9]{32}$/.test(marker)) throw Error('invalid probe');
  const selector='[data-scroll-container] [data-message-client-id]';
  const rows=()=>[...document.querySelectorAll(selector)];
  const baseline=new Set(rows().map(row=>row.dataset.messageClientId));
  const streams=new Map(), received=[], visible=[];
  let id=null,key=null,ambiguous=false,duplicateIngressOrdinals=0;
  const pattern=new RegExp(marker+'X([a-f0-9]{32})N([1-8])Z','g');
  function project(text, output, rowId, at, carryLength=0){
    for(const match of text.matchAll(pattern)){
      if(match.index+match[0].length<=carryLength)continue;
      if((id && rowId!==id)||(key && key!==match[1])){ambiguous=true;continue;}
      key=match[1];id=rowId;
      const ordinal=Number(match[2]);
      if(!output.some(x=>x.ordinal===ordinal)) output.push({ordinal,atMs:at});
      else if(output===received)duplicateIngressOrdinals++;
    }
  }
  const off=window.electronAPI.maker.onEvent(({sessionId:sid,persistId,event})=>{
    if(sid!==sessionId || !persistId || baseline.has(persistId) || event?.source!==engine ||
      event.type!=='text'||event.hostProjection||event.runtimeRecovery||event.turnScope==='background'||
      event.data?.isFullText||event.data?.isFinal||typeof event.data?.text!=='string')return;
    if(!streams.has(persistId)&&streams.size>=128){ambiguous=true;return;}
    const carry=streams.get(persistId)??'';
    const text=carry+event.data.text;
    project(text,received,persistId,performance.now(),carry.length);
    streams.set(persistId,text.slice(-68));
  });
  // A DOM timestamp is the first time we read that ordinal from the rendered row.
  // Several markers revealed by one commit keep one observation time.
  function inspect(diagnostics=false){
    let finalRow;
    function unavailable(reason){return diagnostics?{reason}:undefined;}
    if(!id||ambiguous)return unavailable(ambiguous?'ambiguous':'no-owner');
    if(location.hash!=='#/cc-agent/'+sessionId)return unavailable('different-session');
    const found=rows().filter(r=>r.dataset.messageClientId===id);
    if(found.length>1){ambiguous=true;return unavailable('duplicate-row');}
    const r=found[0];
    if(!r)return unavailable('row-absent');
    if(diagnostics){
      const text=r.textContent;
      finalRow={textLength:text.length,
        matchingOrdinals:[...text.matchAll(pattern)].filter(m=>m[1]===key).map(m=>Number(m[2]))};
    }
    let reason;
    if(document.visibilityState!=='visible')reason='document-hidden';
    else if(r.closest('[aria-hidden="true"],[data-message-placeholder]')||
      !r.checkVisibility({opacityProperty:true,visibilityProperty:true}))reason='row-hidden';
    else{
      const box=r.getBoundingClientRect(),sc=r.closest('[data-scroll-container]').getBoundingClientRect();
      if(!box.width||!box.height||box.bottom<=Math.max(0,sc.top)||box.top>=Math.min(innerHeight,sc.bottom)||
         box.right<=Math.max(0,sc.left)||box.left>=Math.min(innerWidth,sc.right))reason='offscreen';
      else{
        // innerText excludes display:none descendants of this rendered owner.
        project(r.innerText,visible,id,performance.now());
        reason='in-viewport';
      }
    }
    if(diagnostics)return {...finalRow,reason};
  }
  function status(){
    inspect();
    if(ambiguous||duplicateIngressOrdinals||[received,visible].some(list=>list.some((x,i)=>x.ordinal!==i+1)))return 'invalid-observation';
    return key&&id&&received.length===8&&visible.length===8?'complete':'pending';
  }
  const observer=new MutationObserver(()=>inspect());
  observer.observe(document.body,{childList:true,characterData:true,subtree:true});
  window.__s2Cadence={status,finish(){
    const finalRow=inspect(true);
    observer.disconnect();off();delete window.__s2Cadence;
    return {ambiguous,duplicateIngressOrdinals,persistId:ambiguous?null:id,requestKey:ambiguous?null:key,received,visible,finalRow};
  }};
}

// Terminal IPC and a settled queue can precede the last render. The host deadline
// also expires if a busy or suspended renderer cannot service its own timers.
export async function waitForCadenceVisibility(page) {
  const timeoutMs=10000, started=performance.now();
  let handle,status;
  try{
    handle=await page.waitForFunction(()=>{
      const signals=window.__s2Live.signals;
      if(signals.length!==1 || signals[0]!=='success')return 'invalid-terminal';
      const observed=window.__s2Cadence.status();
      return observed==='pending'?false:observed;
    },undefined,{timeout:timeoutMs,polling:100});
    status=await handle.jsonValue();
  }catch(error){
    if(error.name!=='TimeoutError')throw error;
    status='deadline-expired';
  }finally{if(handle)await handle.dispose();}
  return {status,timeoutMs,durationMs:performance.now()-started};
}
