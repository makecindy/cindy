import { mcpAppSandboxCommand, mcpAppSandboxPetNotice, mcpAppSandboxNotice } from '../../shared/mcpAppSandboxNotifications.js';

export const MCP_APP_RETENTION_INTERACTION_SCRIPT = `<script data-cindy-retention-interaction>
(()=>{
 const report=event=>{
  if(event.isTrusted&&!event.repeat)parent.postMessage({type:'cindy:resource-interaction'},'*');
 };
 addEventListener('pointerup',report,true);
 addEventListener('keydown',report,true);
})();
</script>`;

export function mcpAppDirectSandboxDocument(resourceUrl: string, bridgeUrl: string, scheme: 'light' | 'dark' = 'light'): string {
  const encode = (value: string) => JSON.stringify(value).replace(/</g, '\\u003c');
  const resource = new URL(resourceUrl);
  const resourceOrigin = resource.protocol + '//' + resource.host;
  return `<!doctype html><html><head><meta charset="utf-8"><style>:root{color-scheme:${scheme === 'dark' ? 'dark' : 'light'}}html,body{margin:0;width:100%;height:100%;overflow:hidden;background:transparent}</style></head><body><script>
const frame=document.createElement('iframe');
frame.setAttribute('sandbox','allow-scripts allow-same-origin allow-forms');
frame.setAttribute('allow',"camera 'none'; microphone 'none'; geolocation 'none'; clipboard-write 'none'");
frame.style.cssText='border:0;width:100%;height:100%;display:block';
let after=0,stopped=false,generation=0,initialized=false,initializationTimer,handshakeDelivery;
const localNotice=method=>window.parent.postMessage({jsonrpc:'2.0',method},'*');
// At most one tool that overlaps the initial result or starts immediately after it.
// No request details leave the wrapper. A POST receipt is not the RPC response.
let initialToolId,firstToolStartUntil,initialToolActive=false;
let windowPaused=false,hiddenActivityReported=false,hiddenContextDelivered=false,resumePolling,pollBackoff,resumeVersion=0;
let pendingVisibleContext,pendingTeardown;
let closingRetained=false,teardownId,finalSaveId,pausedSave,inFlightSave;
let teardownReply,pausedSaveDeadline,pausedSaveTimer,pendingFinalSave,finalSavePending=false;
let messageGrantUntil=-1;
const viewStateSave=message=>['cindy/view-state/set','ui/set-view-state'].includes(message?.method)&&'id' in message;
const rejectUnavailable=id=>frame.contentWindow.postMessage({jsonrpc:'2.0',id,error:{code:-32000,message:'MCP_APP_VIEW_UNAVAILABLE'}},resourceOrigin);
const releaseInFlightSave=()=>{
 const record=inFlightSave;
 if(!record?.settled)return;
 inFlightSave=undefined;
 if(record.deferred&&!pausedSave&&finalSaveId===undefined){
  pausedSave={message:record.message,generation};
  pausedSaveTimer=setTimeout(()=>sendFinalSave(record.message),Math.max(0,pausedSaveDeadline-performance.now()));
 }
 if(record.message.id!==pausedSave?.message.id||record.deferred)rejectUnavailable(record.message.id);
};
const forwardMessage=(message,retainedTeardownId)=>{
 const save=viewStateSave(message)&&(Number.isSafeInteger(message.id)||typeof message.id==='string');
 const request=invoke({op:'message',message,retainedTeardownId:save?(retainedTeardownId??null):undefined});
 if(closingRetained||!save)return request;
 const record=inFlightSave={message,settled:false,deferred:false};
 return request.then(receipt=>{
  record.settled=true;
  record.deferred=receipt?.retainedSaveDeferred===true;
  if(inFlightSave===record&&closingRetained&&!stopped&&teardownId!==undefined){
   releaseInFlightSave();
   advanceClosing();
  }
  return receipt;
 });
};
const advanceClosing=()=>{
 if(stopped||!closingRetained||inFlightSave&&!inFlightSave.settled)return;
 if(pendingFinalSave){
  const message=pendingFinalSave;
  pendingFinalSave=undefined;
  void forwardMessage(message,teardownId).then(receipt=>finalSaveReply(receipt?.reply),fail);
  return;
 }
 if(teardownReply){
  if(pausedSave&&finalSaveId===undefined)sendFinalSave(pausedSave.message);
  else if(!finalSavePending)finishTeardown(teardownReply);
 }
};
const toolActivity=active=>{
 if(initialToolActive===active)return;
 initialToolActive=active;
 window.parent.postMessage({jsonrpc:'2.0',method:'${mcpAppSandboxNotice.initialToolActive}',params:{active}},'*');
};
const state=(message,fromHost=false)=>{
 // App notifications cannot assert Host-owned context such as display mode.
 if(['${mcpAppSandboxNotice.initialized}','${mcpAppSandboxNotice.sizeChanged}','${mcpAppSandboxNotice.escape}'].includes(message.method)||(fromHost&&message.method==='${mcpAppSandboxNotice.hostContextChanged}'))
  window.parent.postMessage(message,'*');
};
const wakePolling=()=>{
 clearTimeout(pollBackoff);
 pollBackoff=undefined;
 const resume=resumePolling;
 resumePolling=undefined;
 resume?.();
};
const stop=()=>{
 stopped=true;
 pendingVisibleContext=pendingTeardown=pausedSave=inFlightSave=teardownReply=pendingFinalSave=undefined;
 clearTimeout(pausedSaveTimer);
 clearTimeout(initializationTimer);
 wakePolling();
};
const relay=reply=>{
 let delivered=false;
 if(inFlightSave&&reply.method===undefined&&reply.id===inFlightSave.message.id&&('result' in reply||'error' in reply)){
  inFlightSave=undefined;
  delivered=true;
 }
 state(reply,true);
 frame.contentWindow.postMessage(reply,resourceOrigin);
 if(delivered&&closingRetained)advanceClosing();
};
const finishTeardown=reply=>{
 stop();
 void forwardMessage(reply).catch(fail);
};
const finalSaveReply=reply=>{
 if(stopped||finalSaveId===undefined||reply?.method!==undefined||reply?.id!==finalSaveId||!('result' in reply||'error' in reply))return;
 finalSavePending=false;
 if(!pausedSave){
  relay(reply);
  if(teardownReply)finishTeardown(teardownReply);
  return;
 }
 pausedSave=undefined;
 if(teardownReply)finishTeardown(teardownReply);
};
const sendFinalSave=message=>{
 clearTimeout(pausedSaveTimer);
 finalSaveId=message.id;
 finalSavePending=true;
 if(inFlightSave&&!inFlightSave.settled){
  pendingFinalSave=message;
  return;
 }
 void forwardMessage(message,teardownId).then(receipt=>finalSaveReply(receipt?.reply),fail);
};
const releaseSaves=()=>{
 if(stopped||windowPaused&&(!closingRetained||teardownId===undefined))return;
 if(pausedSave&&pausedSave.generation!==generation)pausedSave=undefined;
 const save=pausedSave;
 if(closingRetained){
  if(save){
   rejectUnavailable(save.message.id);
   pausedSaveTimer=setTimeout(()=>sendFinalSave(save.message),900);
  }
  releaseInFlightSave();
  return;
 }
 if(!save)return;
 pausedSave=undefined;
 sendAfterHandshake(save.message);
};
const deliverPendingTeardown=()=>{
 const reply=pendingTeardown;
 pendingTeardown=undefined;
 if(!reply)return;
 if(closingRetained){
  teardownId=reply.id;
  pausedSaveDeadline=performance.now()+900;
 }
 relay(reply);
 releaseSaves();
};
const fail=error=>{
 if(stopped)return;
 stop();
 const notice={jsonrpc:'2.0',method:'${mcpAppSandboxNotice.failed}'};
 if(error?.message==='MCP_PLUGIN_UNAVAILABLE'||error?.message==='MCP_APP_SERVER_CHANGED'||error?.message==='MCP_APP_RESOURCE_NAVIGATION_FAILED')notice.params={code:error.message};
 window.parent.postMessage(notice,'*');
};
async function invoke(input){
 const response=await fetch(${encode(bridgeUrl)},{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(input)});
 if(response.status===410)throw new Error((await response.json()).code);
 if(!response.ok)throw new Error('MCP_APP_VIEW_UNAVAILABLE');
 return response.json();
}
window.addEventListener('message',event=>{
 const message=event.data;
 if(event.source===window.parent){
  if(stopped)return;
  if(message?.type==='${mcpAppSandboxCommand.composerPet}'&&!windowPaused&&!closingRetained&&initialized){
   frame.contentWindow.postMessage(message,resourceOrigin);
   return;
  }
  if(message?.type==='${mcpAppSandboxCommand.colorScheme}' && Object.keys(message).length===2 &&
     (message.scheme==='light'||message.scheme==='dark'))document.documentElement.style.colorScheme=message.scheme;
  if(windowPaused&&!closingRetained&&message?.type==='${mcpAppSandboxCommand.closeRetained}'&&Object.keys(message).length===1){
   closingRetained=true;
   pendingVisibleContext=undefined;
   deliverPendingTeardown();
   wakePolling();
  }
  if(!closingRetained&&message?.type==='${mcpAppSandboxCommand.windowPaused}' && Object.keys(message).length===2 && typeof message.paused==='boolean'){
   windowPaused=message.paused;hiddenActivityReported=false;
   if(windowPaused)messageGrantUntil=-1;
   if(!windowPaused){
    hiddenContextDelivered=false;
    resumeVersion++;
    releaseSaves();
    const context=pendingVisibleContext;
    pendingVisibleContext=undefined;
    if(context)relay(context);
    deliverPendingTeardown();
    wakePolling();
   }
  }
  return;
 }
 if(stopped||event.source!==frame.contentWindow||event.origin!==resourceOrigin)return;
 if(message?.type==='${mcpAppSandboxPetNotice.position}'||message?.type==='${mcpAppSandboxPetNotice.visibility}'){
  if(windowPaused||closingRetained||!initialized)return;
  const {type,left,lift,settled,visible}=message;
  if(type==='${mcpAppSandboxPetNotice.visibility}'){
   if(typeof visible==='boolean')window.parent.postMessage({type,visible},'*');
  }else if(Number.isFinite(left)&&Number.isFinite(lift)){
   window.parent.postMessage({type,left,lift,...(settled===true?{settled:true}:{})},'*');
  }
  return;
 }
 if(message?.type==='cindy:resource-presented'){
  localNotice('${mcpAppSandboxNotice.resourceLoaded}');
  return;
 }
 if(message?.type==='cindy:resource-activation'){
  if(!windowPaused&&navigator.userActivation?.isActive)messageGrantUntil=performance.now()+10000;
  return;
 }
 if(message?.type==='cindy:resource-interaction'){
  if(!windowPaused&&navigator.userActivation?.isActive){
   messageGrantUntil=performance.now()+10000;
   localNotice('${mcpAppSandboxNotice.interaction}');
  }
  return;
 }
 if(!message||message.jsonrpc!=='2.0'||typeof message.method==='string'&&message.method.startsWith('ui/notifications/sandbox-'))return;
 if(closingRetained){
  if(teardownId===undefined){
   if(!pausedSave&&viewStateSave(message))pausedSave={message,generation};
   return;
  }
  if(teardownReply||!('id' in message))return;
  if(typeof message.method==='string'){
   if(finalSaveId!==undefined||!viewStateSave(message))return;
   pausedSave=undefined;
   sendFinalSave(message);
  }else{
   if(message.id!==teardownId||!('result' in message||'error' in message))return;
   if(pausedSave){
    teardownReply=message;
    if(finalSaveId===undefined)sendFinalSave(pausedSave.message);
   }else if(finalSavePending||inFlightSave&&!inFlightSave.settled){
    teardownReply=message;
   }else return finishTeardown(message);
  }
  return;
 }
 if(windowPaused){
  if(!pausedSave&&viewStateSave(message)){
   pausedSave={message,generation};
   return;
  }
  if(typeof message.method==='string'&&'id' in message){
   if(!hiddenActivityReported){hiddenActivityReported=true;localNotice('${mcpAppSandboxNotice.hiddenActivity}');}
   rejectUnavailable(message.id);
  }
  return;
 }
 const userActive=Boolean(navigator.userActivation?.isActive);
 const now=performance.now();
 if(message.method==='ui/initialize'){
  messageGrantUntil=-1;
 }
 if(message.method==='ui/initialize'&&initialized){
  generation++;pendingVisibleContext=pendingTeardown=inFlightSave=undefined;initialized=false;initialToolId=undefined;firstToolStartUntil=undefined;toolActivity(false);
  const current=generation;
  clearTimeout(initializationTimer);
  initializationTimer=setTimeout(()=>{if(generation===current&&!initialized)fail();},45000);
 }
 if(message.method==='ui/message'){
  if(!userActive&&now>messageGrantUntil){
   if('id' in message)frame.contentWindow.postMessage({jsonrpc:'2.0',id:message.id,error:{code:-32000,message:'MCP_APP_USER_ACTION_REQUIRED'}},resourceOrigin);
   return;
  }
  messageGrantUntil=-1;
 }else if(message.method!=='ui/initialize'&&userActive){
  messageGrantUntil=now+10000;
 }
 if(message.method==='ui/initialize')localNotice('${mcpAppSandboxNotice.handshakeStarted}');
 if(message.method==='${mcpAppSandboxNotice.initialized}'){initialized=true;clearTimeout(initializationTimer);}
 state(message);
 sendAfterHandshake(message);
});
const sendAfterHandshake=message=>{
 const current=generation;
 const handshake=message.method==='ui/initialize'||message.method==='${mcpAppSandboxNotice.initialized}';
 const send=async()=>{
  if(stopped||!handshake&&generation!==current)return;
  if(windowPaused){
   if(viewStateSave(message)){
    if(pausedSave||finalSaveId!==undefined)return rejectUnavailable(message.id);
    pausedSave={message,generation};
    releaseSaves();
   }
   return;
  }
  if(initialized&&message.method==='tools/call'&&initialToolId===undefined&&
     (Number.isSafeInteger(message.id)||typeof message.id==='string'&&message.id.length<=128)&&
     (firstToolStartUntil===undefined||performance.now()<firstToolStartUntil)){
   initialToolId=message.id;
   if(firstToolStartUntil!==undefined)toolActivity(true);
  }
  const receipt=await forwardMessage(message);
  if(receipt?.reply&&!stopped&&!closingRetained&&generation===current)relay(receipt.reply);
 };
 // Await handshake receipts, not long-running tool calls, before the next document.
 const delivery=handshakeDelivery?handshakeDelivery.then(send):send();
 if(handshake){
  handshakeDelivery=delivery;
  void delivery.then(()=>{if(handshakeDelivery===delivery)handshakeDelivery=undefined;},()=>{});
 }
 void delivery.catch(fail);
};
window.addEventListener('keydown',event=>{
 if(event.key==='Escape'&&!event.isComposing&&!event.repeat&&!event.ctrlKey&&!event.altKey&&!event.metaKey&&!event.shiftKey)
  state({jsonrpc:'2.0',method:'${mcpAppSandboxNotice.escape}',params:{}});
});
async function poll(){
 try{while(!stopped){
  const version=resumeVersion;
  const events=await invoke({op:'poll',after});
  for(const event of events){
   if(stopped)break;
   if(!Number.isSafeInteger(event.seq)||event.seq<=after)continue;
   after=event.seq;
   if(event.generation!==undefined&&event.generation!==generation)continue;
   if(closingRetained){
    const reply=event.message;
    if(reply?.method==='ui/resource-teardown'&&'id' in reply&&teardownId===undefined){
     pendingTeardown=reply;
     deliverPendingTeardown();
    }else finalSaveReply(reply);
    continue;
   }
   if(event.openLink){
    let success=false;
    try{await invoke({op:'open-link',linkId:event.openLink.id,url:event.openLink.url});success=true;}catch{}
    if(event.generation!==undefined&&event.generation!==generation)continue;
    await invoke({op:'link-result',linkId:event.openLink.id,success});
  }else{
   let reply=event.message;
   if(['ui/notifications/tool-result','ui/notifications/tool-cancelled'].includes(reply?.method)){
    localNotice('${mcpAppSandboxNotice.resultDelivered}');
    if(event.generation===generation&&firstToolStartUntil===undefined){
     firstToolStartUntil=performance.now()+500;
     if(initialToolId!==undefined)toolActivity(true);
    }
   }
   if(reply?.method==='${mcpAppSandboxNotice.hostContextChanged}'){
    const visible=reply.params?.cindy?.window?.visible;
    if(typeof visible==='boolean')hiddenContextDelivered=!visible;
    if(pendingVisibleContext)reply={...reply,params:{...pendingVisibleContext.params,...reply.params}};
    if(windowPaused&&visible!==false&&(visible===true||pendingVisibleContext)){
     pendingVisibleContext=reply;
     continue;
    }
    pendingVisibleContext=undefined;
   }
   if(windowPaused&&reply?.method==='ui/resource-teardown'&&'id' in reply){
    pendingTeardown??=reply;
    continue;
   }
   relay(reply);
   if(initialToolId!==undefined&&event.generation===generation&&reply?.method===undefined&&
      reply?.id===initialToolId&&('result' in reply||'error' in reply)){
    initialToolId=undefined;
    if(initialToolActive){firstToolStartUntil=0;toolActivity(false);}
   }
  }
  }
  if(windowPaused&&hiddenContextDelivered&&!closingRetained&&!stopped){
   await new Promise(resolve=>{resumePolling=resolve;});
  }else if(!events.length&&!stopped&&!closingRetained&&version===resumeVersion){
   await new Promise(resolve=>{
    resumePolling=resolve;
    pollBackoff=setTimeout(wakePolling,250);
   });
  }
 }}catch(error){fail(error);}
}
const resourceOrigin=${encode(resourceOrigin)};
frame.src=${encode(resourceUrl)};
document.body.appendChild(frame);
void poll();
</script></body></html>`;
}
