// Serialized into the actual send button's renderer. No preload overrides or
// synthetic application events; the body is used only for exact in-memory match.
export function installB3ClickReceipt(button,{attempt,sessionId,prompt}){
 if(window.__b3ClickReceipt)throw Error('B3 click observer already installed');
 const rows=()=>[...document.querySelectorAll('[data-scroll-container] [data-user-msg-id]')];
 const baseline=new Set(rows().map(row=>row.dataset.userMsgId));
 let clickedAt=null,clicks=0,routeMatches=false;
 const click=event=>{if(!event.isTrusted)return;clicks++;clickedAt??=performance.now();routeMatches=location.hash==='#/cc-agent/'+sessionId;};
 button.addEventListener('click',click,true);
 window.__b3ClickReceipt={finish(){
  button.removeEventListener('click',click,true);delete window.__b3ClickReceipt;
  const candidates=rows().filter(row=>!baseline.has(row.dataset.userMsgId)&&!row.closest('[aria-hidden="true"],[data-message-placeholder]')
   &&[...row.querySelectorAll('.chat-content-text')].some(body=>body.textContent.trim()===prompt));
  const ids=[...new Set(candidates.map(row=>row.dataset.userMsgId).filter(Boolean))];
  return {kind:'driver-click-user-row-v1',attempt,sessionId,clicks,clickedAt,observedAt:performance.now(),
   routeMatches:routeMatches&&location.hash==='#/cc-agent/'+sessionId,clientIds:ids.slice(0,2),candidateCount:ids.length,
   exactNonceMatched:ids.length===1,baselineExcluded:true};
 }};
}
