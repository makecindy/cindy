import { stripVTControlCharacters } from 'node:util';

// Only these request forms represent the owned renderer-root modules. Query
// modes such as ?raw, workers and query-injected virtual modules are excluded.
export function rendererEntry(name) {
  const file = /^(?:\/|\.\/)?(?:src\/renderer\/)?(index|main-entry|App)\.tsx(?:\?t=\d+)?$/.exec(name)?.[1];
  return ({index:'dispatch','main-entry':'mainEntry',App:'app'})[file] ?? null;
}
export function parseViteStage(line) {
  const clean = stripVTControlCharacters(line).trim();
  const m = /^(?:\d{4}-\d\d-\d\dT[\d:.]+Z\s+)?vite:(load|transform|cache|plugin-transform)\s+(.+?)(?:\s+\+\d+(?:\.\d+)?(?:ms|s|m))?$/.exec(clean);
  if (!m) return null;
  if (m[1] === 'plugin-transform') {
    const hook = /^(\d+(?:\.\d+)?)ms\s+(\S+)\s+(\S+)$/.exec(m[2]);
    const entry = hook && rendererEntry(hook[3]);
    if (!entry) return null;
    const kind = ['vite:esbuild','vite:import-analysis','vite:react-babel','vite:react-refresh'].includes(hook[2]) ?
      hook[2] : 'other';
    return {entry,stage:'transformHook',ms:Number(hook[1]),kind};
  }
  if (m[1] === 'cache') {
    const hit = /^\[memory\]\s+(.+)$/.exec(m[2]);
    const entry = hit && rendererEntry(hit[1]);
    return entry ? {entry,stage:'memoryHit',ms:null} : null;
  }
  const receipt = /^(\d+(?:\.\d+)?)ms\s+(?:\[(fs|plugin|skipped)\]\s+)?(\S+)$/.exec(m[2]);
  if (!receipt) return null;
  const entry = rendererEntry(receipt[3]);
  if (!entry || (m[1] === 'load' && !['fs','plugin'].includes(receipt[2]))) return null;
  return {entry,stage:m[1],ms:Number(receipt[1]),kind:receipt[2] ?? 'transformed'};
}

// Capture during the normal launch using the preselected main-frame target, before
// document navigation. Drop all raw trace args, including scripts, URLs and paths.
export async function startEntryBrowserTrace(cdp, expectedOrigin, rendererPid) {
  if (rendererPid !== undefined && (!Number.isSafeInteger(rendererPid) || rendererPid <= 0)) throw new Error('Expected owned renderer PID');
  const frameId = (await cdp.send('Page.getFrameTree')).frameTree.frame.id;
  const frameProcesses = new Set(), otherFrameProcesses = new Set(), mainThreads = new Set();
  const unboundCounts = new Map();
  const receipts = [];
  let dropped = 0;
  const receive = ({value}) => {
    for (const e of value) {
      if (e.name === 'thread_name' && e.args?.name === 'CrRendererMain') mainThreads.add(e.pid + ':' + e.tid);
      const data = e.args?.data;
      const frames = e.name === 'TracingStartedInBrowser' ? data?.frames : e.name === 'FrameCommittedInBrowser' ? [data] : null;
      for (const f of frames ?? []) {
        if (!f?.frame || !(f.processId > 0)) continue;
        (f.frame === frameId ? frameProcesses : otherFrameProcesses).add(f.processId);
      }
      if (e.ph !== 'X' || !Number.isFinite(e.dur) || e.dur < 0 ||
          !['v8.evaluateModule','v8.compileModule'].includes(e.name)) continue;
      const url = e.args?.data?.url ?? e.args?.fileName;
      if (!url && e.name === 'v8.evaluateModule') { const k = e.pid + ':' + e.tid; unboundCounts.set(k,(unboundCounts.get(k) ?? 0)+1); continue; }
      let u;
      try { u = new URL(url); } catch { continue; }
      const entry = u.origin === expectedOrigin && rendererEntry(u.pathname + u.search);
      if (entry) {
        if (receipts.length >= 4096) { dropped++; continue; }
        receipts.push({pid:e.pid,tid:e.tid,entry,stage:e.name === 'v8.compileModule' ? 'compile':'evaluate',ms:e.dur/1000});
      }
    }
  };
  cdp.on('Tracing.dataCollected',receive);
  try { await cdp.send('Tracing.start',{categories:'devtools.timeline,disabled-by-default-devtools.timeline,v8,disabled-by-default-v8.compile',transferMode:'ReportEvents'}); }
  catch (error) { cdp.off('Tracing.dataCollected',receive); throw error; }
  return async () => {
    let done, timer;
    const complete = new Promise((resolve,reject) => {
      done = resolve; cdp.once('Tracing.tracingComplete',done);
      timer = setTimeout(()=>reject(new Error('Trace completion timeout')),15000);
    });
    try {
      const [,end] = await Promise.all([cdp.send('Tracing.end'), complete]);
      const dataLoss = end.dataLossOccurred === true;
      const pid = frameProcesses.size === 1 ? [...frameProcesses][0] : null;
      const identityConfirmed = pid !== null && !otherFrameProcesses.has(pid) && (rendererPid === undefined || pid === rendererPid);
      const owned = receipts.filter(r=>identityConfirmed && r.pid === pid && mainThreads.has(r.pid + ':' + r.tid));
      const unattributedEvaluation = identityConfirmed ? [...unboundCounts].reduce((n,[k,v]) =>
        n + (k.startsWith(pid + ':') && mainThreads.has(k) ? v : 0), 0) : null;
      const byEntry = {};
      for (const entry of ['dispatch','mainEntry','app']) {
        const select = stage => {
          const values=owned.filter(r=>r.entry===entry && r.stage===stage).map(r=>r.ms);
          return values.length && !dataLoss && !dropped ? values:null;
        };
        byEntry[entry] = {compileMs:select('compile'),evaluationMs:select('evaluate')};
      }
      return {rendererPid:pid,identityConfirmed,byEntry,unattributedEvaluation,discarded:dropped,dataLoss};
    } finally { clearTimeout(timer); cdp.off('Tracing.tracingComplete',done); cdp.off('Tracing.dataCollected',receive); }
  };
}

/** Browser loader clock, joined by requestId, frameId and the selected document's loaderId. */
export async function startEntryRequests(cdp, origin) {
  const frameId = (await cdp.send('Page.getFrameTree')).frameTree.frame.id;
  const requests = new Map();
  let dropped = 0;
  function request(e) {
    if (requests.has(e.requestId)) requests.get(e.requestId).redirected = true;
    if (e.frameId !== frameId || e.type !== 'Script' || e.redirectResponse) return;
    let url;
    try { url = new URL(e.request.url); } catch { return; }
    const entry = url.origin === origin && rendererEntry(url.pathname + url.search);
    if (!entry) return;
    if (requests.size >= 512) { dropped++; return; }
    requests.set(e.requestId,{entry,loader:e.loaderId,start:e.timestamp,redirected:!!e.redirectResponse,
      response:null,end:null,status:null,sendToHeadersEndMs:null,outcome:'unfinished'});
  }
  function response(e) {
    const r = requests.get(e.requestId);
    if (r && r.loader === e.loaderId) {
      r.response=e.timestamp; r.status=e.response.status;
      const t=e.response.timing;
      if (t && Number.isFinite(t.sendStart) && t.sendStart >= 0 && Number.isFinite(t.receiveHeadersEnd) &&
          t.receiveHeadersEnd >= t.sendStart) r.sendToHeadersEndMs=t.receiveHeadersEnd-t.sendStart;
    }
  }
  function finish(e) {
    const r = requests.get(e.requestId);
    if (r) { r.end=e.timestamp; r.outcome=r.status === null ? 'missing-response' : r.status>=400 ? 'http-error' : 'completed'; }
  }
  function fail(e) {
    const r=requests.get(e.requestId);
    if (r) { r.end=e.timestamp; r.outcome=e.canceled ? 'cancelled':'failed'; }
  }
  const handlers = {'Network.requestWillBeSent':request,'Network.responseReceived':response,
    'Network.loadingFinished':finish,'Network.loadingFailed':fail};
  const off=()=>{ for (const [name,fn] of Object.entries(handlers)) cdp.off(name,fn); };
  for (const [name,fn] of Object.entries(handlers)) cdp.on(name,fn);
  try { await cdp.send('Network.enable'); } catch(error) { off(); throw error; }
  return async()=>{
    try {
      const frame = (await cdp.send('Page.getFrameTree')).frameTree.frame;
      const delta=(a,b)=>a!==null && b!==null && b>=a ? (b-a)*1000:null;
      const result={dispatch:null,mainEntry:null,app:null};
      if (frame.id===frameId && frame.loaderId && !dropped) for (const r of requests.values()) {
        if (r.loader !== frame.loaderId || r.redirected) continue;
        (result[r.entry] ??= []).push({outcome:r.outcome,httpStatus:r.status,sendToHeadersEndMs:r.sendToHeadersEndMs,
          requestToResponseEventMs:delta(r.start,r.response),responseToCompletionEventMs:delta(r.response,r.end),
          requestToTerminalEventMs:delta(r.start,r.end)});
      }
      return {byEntry:result,dropped,frameMatched:frame.id===frameId};
    } finally { off(); }
  };
}
