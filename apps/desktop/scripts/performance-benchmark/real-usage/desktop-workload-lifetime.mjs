/** A timeout and driver finally may request cleanup concurrently. Share the in-flight result,
 * stop new receipts synchronously, then wait for the cancelled page invocation to settle. */
export function createDesktopFinalizer({stop,settled,close}){
 let pending;
 return ()=>{if(pending)return pending;stop();pending=Promise.resolve().then(()=>settled()).then(()=>close());return pending;};
}
export async function recordDesktopAction({record,signal,isStopping},value){
 if(signal?.aborted||isStopping())return false;
 await record(value);return true;
}
/** Finish already-started work, but never advance or publish its result after cancellation. */
export async function runDesktopFinalStep(signal,work){
 signal?.throwIfAborted();
 const result=await work();
 signal?.throwIfAborted();
 return result;
}

/** Failure-only cleanup of the exact ChildProcess returned by our own spawn.
 * This does not accept a PID or discover processes. Keep the existing 4s limit. */
const ownedStops=new WeakMap();
export function stopOwnedDesktopChild(child){
 let pending=ownedStops.get(child);if(pending)return pending;
 pending=(async()=>{
 const exited=()=>child.exitCode!==null||child.signalCode!==null;
 if(!exited()){
  child.kill();
  for(let i=0;i<40&&!exited();i++)await new Promise(resolve=>setTimeout(resolve,100));
 }
 return {pid:child.pid,exited:exited(),confirmed:exited(),boundary:'exact-owned-child-handle',exitCode:child.exitCode,signalCode:child.signalCode};
 })();ownedStops.set(child,pending);return pending;
}
/** Successful open transfers its live child to this scope until final close.
 * Abort also starts cleanup while a status read is still pending. */
export async function withOwnedDesktopReopen({signal,onCleanup},work){
 let child,pending;
 const cleanup=()=>{if(!child)return Promise.resolve();return pending??=(async()=>{
  let receipt;try{receipt=await stopOwnedDesktopChild(child);}catch{receipt={pid:child.pid,exited:false,confirmed:false,boundary:'exact-owned-child-handle',reason:'owned-child-close-failed'};}
  await onCleanup(receipt);
 })();};
 const aborted=()=>{void cleanup().catch(()=>{});};
 signal?.throwIfAborted();signal?.addEventListener('abort',aborted,{once:true});
 try{return await runDesktopFinalStep(signal,()=>work(owned=>{if(child&&child!==owned)throw Error('reopen-child-already-owned');child=owned;if(signal?.aborted)aborted();}));}
 catch(error){await cleanup().catch(()=>{});throw error;}
 finally{signal?.removeEventListener('abort',aborted);}
}
