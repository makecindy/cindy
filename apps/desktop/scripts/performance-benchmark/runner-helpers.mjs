import path from 'node:path';
import { existsSync } from 'node:fs';
export const SCENARIOS = ['component-mount', 'long-scroll', 'stream-deltas', 'mount-cycles'];
export function parseArgs(argv) {
  const value = {};
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i];
    if (!['--scenario','--runs','--warmups','--out','--browser','--hardware-id'].includes(key) || !argv[i+1] || argv[i+1].startsWith('--') || value[key] !== undefined) throw Error(`Invalid argument: ${key}`);
    value[key] = argv[i+1];
  }
  const scenario=value['--scenario']??'all', runs=Number(value['--runs']??3), warmups=Number(value['--warmups']??1);
  if (scenario!=='all'&&!SCENARIOS.includes(scenario)) throw Error('Unknown scenario');
  if (!Number.isInteger(runs)||runs<3||runs>30||!Number.isInteger(warmups)||warmups<1||warmups>10) throw Error('runs must be 3–30; warmups 1–10');
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(value['--hardware-id']??'')) throw Error('--hardware-id requires an anonymous alphanumeric label');
  return {scenarios:scenario==='all'?SCENARIOS:[scenario],runs,warmups,out:value['--out']&&path.resolve(value['--out']),browser:value['--browser'],hardwareId:value['--hardware-id']};
}
export function findBrowser(explicit,bundled) {
  const candidates=explicit?[explicit]:[bundled,process.platform==='win32'&&'C:/Program Files/Google/Chrome/Application/chrome.exe',process.platform==='win32'&&'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',process.platform==='darwin'&&'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',process.platform==='linux'&&'/usr/bin/chromium'];
  const found=candidates.find(p=>p&&existsSync(p));
  if(!found)throw Error('Headless Chromium unavailable: pass --browser with an installed Chromium executable. No download or visible fallback.');
  return found;
}
/** Runs only inside an isolated page containing the real message fixture. */
export async function measureScenario(scenario) {
  const fixture=window.__performanceFixture;
  if(!fixture)throw Error('Fixture unavailable');
  const frame=()=>new Promise(resolve=>requestAnimationFrame(resolve));
  const settle=async()=>{await frame();await frame();};
  const workload={textRevision:1,messages:60,scrollSteps:24,deltas:24,deltaIntervalMs:16,cycles:8};
  if(scenario==='long-scroll'){fixture.mount(workload.messages);await settle();}
  const frames=[],longTasks=[],operationDurationsMs=[];let previousFrame;
  const observer=typeof PerformanceObserver==='function'&&PerformanceObserver.supportedEntryTypes.includes('longtask')?new PerformanceObserver(list=>longTasks.push(...list.getEntries().map(e=>e.duration))):null;
  observer?.observe({type:'longtask'});
  const tick=timestamp=>{
    if(previousFrame!==undefined)frames.push(timestamp-previousFrame);
    previousFrame=timestamp;
    frameRequest=requestAnimationFrame(tick);
  };
  let frameRequest=requestAnimationFrame(tick);
  const start=performance.now();
  try {
    if(scenario==='component-mount'){fixture.mount(8);await settle();operationDurationsMs.push(performance.now()-start);}
    else if(scenario==='long-scroll'){const el=document.querySelector('[data-perf-scroll]');if(el.scrollHeight<=el.clientHeight)throw Error('Long-scroll content is not scrollable');for(let i=0;i<workload.scrollSteps;i++){const t=performance.now();el.scrollTop=(el.scrollHeight-el.clientHeight)*(i%12)/11;await frame();operationDurationsMs.push(performance.now()-t);}}
    else if(scenario==='stream-deltas'){let text='';for(let i=0;i<workload.deltas;i++){const t=performance.now();text+=`Measured increment ${i+1}. **Fixed text**.\n`;fixture.stream(text,true);await new Promise(r=>setTimeout(r,workload.deltaIntervalMs));operationDurationsMs.push(performance.now()-t);}fixture.stream(text,false);await settle();}
    else if(scenario==='mount-cycles'){for(let i=0;i<workload.cycles;i++){const t=performance.now();fixture.mount(8);await settle();fixture.unmount();await settle();operationDurationsMs.push(performance.now()-t);}}
    else throw Error('Unknown scenario');
    const expected=scenario==='mount-cycles'?0:scenario==='component-mount'?8:scenario==='long-scroll'?workload.messages:1;
    if(document.querySelectorAll('[data-perf-message]').length!==expected)throw Error('Actual message component count mismatch');
    if(scenario==='stream-deltas'&&!document.body.innerText.includes('Measured increment 24.'))throw Error('Final streamed text missing');
    await new Promise(r=>setTimeout(r,0));
    return {durationMs:performance.now()-start,operationDurationsMs,longTaskDurationsMs:observer?[...longTasks,...observer.takeRecords().map(e=>e.duration)]:[],frameIntervalsMs:frames,domNodeCounts:[document.querySelectorAll('*').length],documentVisible:document.visibilityState==='visible',workload,longTaskSupported:!!observer};
  } finally {cancelAnimationFrame(frameRequest);observer?.disconnect();}
}
