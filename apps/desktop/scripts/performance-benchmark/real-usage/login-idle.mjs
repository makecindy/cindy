import assert from 'node:assert/strict';
import path from 'node:path';
import {mkdir} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {runUi} from './candidate-ui.mjs';
import {sampleIdle} from './desktop-samples.mjs';
import {saveDeliveredJson} from '../suite-deliveries.mjs';

export async function collectLoginIdle(options) {
  for(let n=1;n<=2;n++) {
    const result=await sampleWindow({...options,dest:path.join(options.dest,'window-'+n)});
    if (!result.interrupted)return result;
    if(n===2)return {blocked:result.interrupted};
  }
}

async function sampleWindow({ctx,slot,dest,root}) {
  await mkdir(dest,{recursive:true});
  const id=randomUUID(), base=path.join(dest,'launch');
  const options={id,base,repo:root,manifest:ctx['package-build'],focusOnOpen:false,
    ownedHome:path.join(ctx.out,'work','login-idle',id)};
  const initial=await runUi({...options,mode:'open',idleLoginHeapOnce:true});
  try {
    assert(initial.loginVisible && !initial.editorVisible,'Fresh candidate did not present a visible login page');
    slot.executed=true;
    const save=(name,data)=>saveDeliveredJson(dest,name+'.json',data);
    const samples=await runUi({...options,mode:'status',onPage:({page,browser})=>
      sampleIdle({page,browser,save,requireLogin:true})});
    const continuous=samples.length===11 && samples.every(s=>s.view.actions===0 && s.view.loginLost===false &&
      s.view.visibility==='visible' && s.view.hash===samples[0].view.hash &&
      s.processInfo.some(p=>p.type==='browser' && p.id===initial.pid));
    if(!continuous) {
      const interrupted='Signed-out login idle interrupted: samples='+samples.length+', observed inputs='+samples.at(-1)?.view.actions+
        ', visible login lost='+samples.at(-1)?.view.loginLost;
      save('interruption',{runId:ctx.runId,sceneId:slot.id,interrupted});
      return {interrupted};
    }
    const elapsed=samples.at(-1).at-samples[0].at;
    assert(elapsed>=299000 && elapsed<=315000 && samples.slice(1).every((s,i)=>s.at-samples[i].at<40000),'Incomplete five-minute idle window');
    const cpu={};
    for(const [role,type] of Object.entries({main:'browser',renderer:'renderer',gpu:'GPU',utility:'utility'})) {
      const groups=samples.map(s=>s.processInfo.filter(p=>p.type===type || type==='utility' && p.type.includes('.mojom.')).sort((a,b)=>a.id-b.id));
      const stable=groups[0].length && groups.every((g,i)=>g.length===groups[0].length && g.every((p,j)=>
        p.id===groups[0][j].id && Number.isFinite(p.cpuTime) && (!i || p.cpuTime>=groups[i-1][j].cpuTime)));
      if (stable) cpu[role]=100000*groups.at(-1).reduce((delta,p,j)=>delta+p.cpuTime-groups[0][j].cpuTime,0)/elapsed;
    }
    assert(Number.isFinite(cpu.main),'No stable main process');
    const acceptance={kind:'candidate-login-idle-v1',sceneId:slot.id,runId:ctx.runId,
      executableSha256:ctx.candidateBuild.exeSha256,asarSha256:ctx.candidateBuild.asarSha256,
      elapsedMs:elapsed,cpu,sampleCount:samples.length};
    save('accepted',acceptance);
    return {files:[{file:path.join(dest,'accepted.json')}],acceptance};
  } finally {await runUi({...options,mode:'close'});}
}
