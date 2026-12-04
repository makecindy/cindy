// Vite-response instrumentation only: both APIs must preserve their original
// return objects. SDK-enabled calls wrap the history result in a receipt.
export function instrumentHistoryCalls(source) {
  const plain='window.electronAPI.localDb.messages.historyView(sessionId, args[1])';
  const observed='window.electronAPI.localDb.messages.historyViewObserved(sessionId, args[1])';
  if(source.split(plain).length!==2 || source.split(observed).length>2)
    throw Error('History observation call-site contract changed');
  let output=source;
  for(const [target,wrapped] of [[plain,false],[observed,true]]){
    if(!output.includes(target))continue;
    output=output.replace(target,'(window.__f2Call ? window.__f2Call(sessionId,args[1],()=>'+target+','+wrapped+') : '+target+')');
  }
  return output;
}
