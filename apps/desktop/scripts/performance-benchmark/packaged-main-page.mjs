import assert from 'node:assert/strict';
import {readOwnedStartupProgress} from './packaged-startup-progress.mjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

export function isCandidateMainPage(url,packageDir) {
  try {
    const u=new URL(url);
    if(u.protocol!=='file:' || u.search || ['#/resource-usage-window','#/sidebar-window'].some(route=>u.hash.startsWith(route))) return false;
    const expected=path.join(packageDir,'resources','app.asar','.vite','renderer','main_window','index.html');
    return path.relative(expected,fileURLToPath(u))==='';
  } catch { return false; }
}

// Called after the owner, browser PID and candidate package have been verified.
// CDP becomes reachable before the product finishes the startup endpoint lookup.
export async function waitForPackagedMainPage(browser,packageDir,{timeoutMs=30000,pollMs=150,onEvidence,launch,
  readProgress=readOwnedStartupProgress,now=()=>performance.now(),sleep=delay}={}) {
  const start=now();
  let deadline=start+timeoutMs;
  const softDeadline=deadline;
  const evidence={polls:0,firstMatches:null,lastMatches:0,maxMatches:0,bridgeReady:false};
  function matches() {
    const pages=browser.contexts().flatMap(c=>c.pages()).filter(p=>!p.isClosed() && isCandidateMainPage(p.url(),packageDir));
    evidence.polls++;
    evidence.firstMatches??=pages.length;
    evidence.lastMatches=pages.length;
    evidence.maxMatches=Math.max(evidence.maxMatches,pages.length);
    assert(pages.length<=1,'ambiguous-packaged-main-renderer');
    return pages;
  }
  try {
    while(true) {
      assert(browser.isConnected(),'candidate-cdp-disconnected');
      if(now()>=deadline){
        if(launch){
          const progress=await readProgress(launch);
          assert(browser.isConnected(),'candidate-cdp-disconnected');
          evidence.startupProgressAtDeadline=progress??null;
          // One more observation interval only after independently verifying
          // current-process startup progress. A stalled launch still expires.
          if(deadline===softDeadline&&progress){
            deadline=softDeadline+timeoutMs;
            evidence.extendedForOwnedStartup=true;
          }
        }
        if(now()>=deadline)break;
      }
      const [page]=matches();
      if(page) {
        let bridgeReady=false;
        try {
          const ready=await page.waitForFunction(()=>
            document.readyState!=='loading' && typeof window.electronAPI?.localDb?.sessions?.get==='function' &&
            typeof window.electronAPI?.maker?.listProviders==='function',undefined,
          {timeout:Math.max(1,Math.min(pollMs,deadline-now()))});
          await ready.dispose();
          bridgeReady=true;
        } catch(error) {
          if(error.name!=='TimeoutError' && !page.isClosed() && !/Execution context was destroyed/i.test(error.message))throw error;
        }
        if(bridgeReady && matches()[0]===page) {
          evidence.bridgeReady=true;
          return page;
        }
      }
      const remaining=deadline-now();
      if(remaining>0)await sleep(Math.min(remaining,pollMs));
    }
    assert.fail(evidence.lastMatches===1?'packaged-main-bridge-timeout':'packaged-main-renderer-timeout');
  } finally {
    onEvidence?.({...evidence,waitMs:Math.round(now()-start),
      ...(launch&&Number.isFinite(Date.parse(launch.mainCreatedUtc))?{processAgeAtSelectionEndMs:Date.now()-Date.parse(launch.mainCreatedUtc)}:{})});
  }
}
