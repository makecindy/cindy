import assert from 'node:assert/strict';

export function compositionOverlapStart(input) {
  if (input.streamOverlapBoundary === undefined) return input.start;
  if (input.streamOverlapBoundary !== 'trusted-composition-start-v1' || !Array.isArray(input.events)) return null;
  const at = input.events.find(event => event.type === 'compositionstart' && event.trusted === true)?.at;
  return Number.isFinite(at) && at === input.compositionStartedAt && at >= input.start && at <= input.end ? at : null;
}

/** Browser IME protocol drives the real focused editor. No dispatchEvent composition shim. */
export async function exerciseComposition({page,editor,signal,streamSessionId=null,streamOverlapWaitMs=0,onReceipt=async()=>{}}) {
  const key='__cindyWorkloadInput';signal?.throwIfAborted();
  assert(Number.isInteger(streamOverlapWaitMs)&&streamOverlapWaitMs>=0&&streamOverlapWaitMs<=1000,'Invalid stream overlap wait');
  assert.equal((await editor.evaluate(el=>el.value??el.innerText)).trim(),'','Workload refuses to overwrite an existing draft');
  await editor.click();
  await editor.evaluate((el,{key,streamSessionId})=>{
    if(window[key])throw Error('Another workload owns the composer probe');
    const events=[],stream=[],inputTimings=[];let dropped=0,pending=null,frame=null,stopped=false;
    const visible=()=>{if(document.visibilityState!=='visible'||!el.isConnected)return false;const rect=el.getBoundingClientRect();if(!rect.width||!rect.height)return false;for(let p=el;p;p=p.parentElement){const s=getComputedStyle(p);if(p.hidden||s.display==='none'||['hidden','collapse'].includes(s.visibility)||Number(s.opacity)===0)return false;}return rect.bottom>0&&rect.top<innerHeight;};
    const readText=()=>el.value??el.innerText;
    const feedback=()=>{if(!pending||stopped||!visible()||readText()===pending.before)return;const end=performance.now();pending.row.end=end;pending.row.confirmed=Number.isFinite(end)&&end>=pending.row.start;pending.row.missingReason=pending.row.confirmed?null:'renderer-clock-invalid';pending=null;};
    const capture=e=>{
      if(stopped||!e.isTrusted||!e.composedPath().includes(el))return;
      if(e.type==='beforeinput'){
        if(pending)pending.row.missingReason='next-input-before-visible-feedback';
        if(inputTimings.length>=256){dropped++;pending=null;return;}
        const row={schemaVersion:1,start:performance.now(),end:null,unit:'ms',clockDomain:'renderer:'+performance.timeOrigin,timeOrigin:performance.timeOrigin,endpoint:'beforeinput-to-visible-editor-dom',trusted:true,inputType:e.inputType??null,composing:e.isComposing===true,confirmed:false,missingReason:'visible-editor-feedback-not-observed'};
        inputTimings.push(row);pending={row,before:readText()};
      }else queueMicrotask(feedback);
    };
    window.addEventListener('beforeinput',capture,true);window.addEventListener('input',capture,true);
    const observer=new MutationObserver(feedback);observer.observe(el,{childList:true,subtree:true,characterData:true});
    const tick=()=>{frame=null;feedback();if(!stopped)frame=requestAnimationFrame(tick);};frame=requestAnimationFrame(tick);
    const listener=e=>{if(events.length>=256){dropped++;return;}events.push({type:e.type,trusted:e.isTrusted,composing:e.isComposing??null,at:performance.now()});};
    for(const name of ['compositionstart','compositionupdate','compositionend','beforeinput','input'])el.addEventListener(name,listener);
    const off=streamSessionId?window.electronAPI.maker.onEvent(({sessionId,persistId,event})=>{
      if(sessionId===streamSessionId&&event?.type==='text'&&typeof event.data?.text==='string'&&event.data.text&&!event.data.isFinal){if(stream.length<256)stream.push({at:performance.now(),persistId});else dropped++;}
    }):()=>{};
    window[key]={events,stream,start:null,finish:()=>{feedback();stopped=true;off();observer.disconnect();if(frame!==null)cancelAnimationFrame(frame);window.removeEventListener('beforeinput',capture,true);window.removeEventListener('input',capture,true);for(const name of ['compositionstart','compositionupdate','compositionend','beforeinput','input'])el.removeEventListener(name,listener);return {events,stream,inputTimings,dropped,start:window[key].start,end:performance.now(),timeOrigin:performance.timeOrigin,visibility:document.visibilityState,text:readText()};}};
  },{key,streamSessionId});
  let cdp,result;
  try {
    cdp=await page.context().newCDPSession(page);
    signal?.throwIfAborted();
    await page.evaluate(key=>{window[key].start=performance.now();},key);
    await cdp.send('Input.imeSetComposition',{text:'中',selectionStart:1,selectionEnd:1});
    if(streamSessionId&&streamOverlapWaitMs){
      // Keep the real IME composition open until the exact owner emits a new
      // renderer event. This wait is outside the individual input endpoint pairs.
      try{
        await page.waitForFunction(key=>{
          const {events,stream}=window[key];
          const begin=events.find(e=>e.type==='compositionstart'&&e.trusted)?.at;
          return Number.isFinite(begin)&&stream.some(e=>e.at>=begin);
        },key,{timeout:streamOverlapWaitMs});
      }catch(error){if(error.name!=='TimeoutError')throw error;}
    }
    for(const text of ['中文','中文输']){signal?.throwIfAborted();await cdp.send('Input.imeSetComposition',{text,selectionStart:text.length,selectionEnd:text.length});}
    await cdp.send('Input.insertText',{text:'中文输入'});
    result=await page.evaluate(key=>window[key].finish(),key);
    await onReceipt({...result,text:undefined,committedTextMatches:result.text.trim()==='中文输入'});
    const types=result.events.map(e=>e.type);
    assert(types.includes('compositionstart')&&types.includes('compositionupdate')&&types.includes('compositionend'),'Incomplete real IME sequence');
    assert(result.events.filter(e=>['compositionstart','compositionupdate'].includes(e.type)).every(e=>e.trusted)&&result.events.some(e=>e.type==='input'&&e.trusted),'Trusted native composition and input are required; component synchronization input is retained separately');
    assert(result.text.trim()==='中文输入','IME commit absent from actual editor');
    const compositionStartedAt=result.events.find(e=>e.type==='compositionstart'&&e.trusted)?.at??null;
    const overlapStart=streamOverlapWaitMs?compositionStartedAt:result.start;
    result={...result,committed:true,committedTextMatches:true,overlapsStream:Number.isFinite(overlapStart)&&result.stream.some(e=>e.at>=overlapStart&&e.at<=result.end),...(streamOverlapWaitMs?{streamOverlapBoundary:'trusted-composition-start-v1',compositionStartedAt,streamOverlapWaitMs}:{}),compositionEndTrusted:result.events.find(e=>e.type==='compositionend')?.trusted??null,boundary:'CDP imeSetComposition + insertText to production editor; Chromium insertText compositionend may be isTrusted=false; not physical keyboard or OS IME acceptance'};
    delete result.text;return result;
  } finally {
    await page.evaluate(key=>{window[key]?.finish();delete window[key];},key).catch(()=>{});
    await cdp?.detach().catch(()=>{});
    // Only this driver's unsent synthetic draft is removed.
    await editor.fill('').catch(()=>{});
  }
}
