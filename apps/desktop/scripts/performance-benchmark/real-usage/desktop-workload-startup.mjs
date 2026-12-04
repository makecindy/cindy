import {setTimeout as delay} from 'node:timers/promises';
import {readOwnedStartupProgress} from '../packaged-startup-progress.mjs';

/** DOM state only; no text, drafts, credentials or driver clock enters timing. */
export function editableViewportReady(){
 if(document.visibilityState!=='visible')return false;
 for(const el of document.querySelectorAll('[data-chat-input-root] [contenteditable="true"]')){
  if(el.getAttribute('aria-disabled')==='true'||!el.isConnected)continue;
  const r=el.getBoundingClientRect();if(r.width<=0||r.height<=0||r.bottom<=0||r.top>=innerHeight)continue;
  let hidden=false;for(let p=el;p;p=p.parentElement){const s=getComputedStyle(p);if(p.hidden||s.display==='none'||s.visibility!=='visible'||Number(s.opacity)===0){hidden=true;break;}}
  if(hidden)continue;
  const x=Math.max(0,Math.min(innerWidth-1,r.left+r.width/2)),y=Math.max(0,Math.min(innerHeight-1,r.top+r.height/2)),hit=document.elementFromPoint(x,y);
  if(hit&&(hit===el||el.contains(hit)))return true;
 }
 return false;
}

export async function captureStartupObservation({page,browser,processIdentity,profile,build,exe,signal,readProgress=readOwnedStartupProgress}){
 signal?.throwIfAborted();
 await page.waitForFunction(editableViewportReady,null,{timeout:45000});
 let progress;const deadline=performance.now()+3000;
 do{signal?.throwIfAborted();progress=await readProgress({mainPid:processIdentity.pid,mainCreatedUtc:processIdentity.createdUtc,profileDir:profile,packageDir:build.packageDir,exePath:exe},Date.now(),'main-window-composer-visible-interactive');if(progress?.lastStage==='main-window-composer-visible-interactive')break;await delay(50,undefined,{signal});}while(performance.now()<deadline);
 const ready=await page.evaluate(editableViewportReady);
 const confirmed=ready&&progress?.pid===processIdentity.pid&&progress.lastStage==='main-window-composer-visible-interactive'&&Number.isFinite(progress.stageElapsedMs)&&progress.stageElapsedMs>=0;
 return {startupTiming:{schemaVersion:1,unit:'ms',start:0,end:confirmed?progress.stageElapsedMs:null,
  clockDomain:'main-startup:'+processIdentity.processInstanceId,endpoint:'process-created-to-visible-interactive-composer',confirmed,
  missingReason:confirmed?null:'bound-editable-startup-milestone-unavailable',clockSource:'electron-creation',nativeIdentity:processIdentity,
  startupProgress:progress,source:'bound-production-startup-log',notDriverElapsed:true},
  correctness:{contractVersion:1,checks:[{id:'editor-visible-editable-hit-tested',expected:true,actual:ready,passed:ready},{id:'startup-native-generation-bound',expected:processIdentity.pid,actual:progress?.pid??null,passed:progress?.pid===processIdentity.pid}]}};
}
