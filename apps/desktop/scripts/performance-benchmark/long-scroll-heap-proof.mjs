import path from 'node:path';
import { createHash } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { isDeepStrictEqual as equal } from 'node:util';
import { readBoundedJson } from './analyze.mjs';
import { summarizeHeadlessReport } from './metrics.mjs';

const scene = 'long-scroll';
const hash = value => createHash('sha256').update(value).digest('hex');
const rounds = [1, 2, 3];
const samples = rounds.map(run => ({scenario:scene, run, path:scene+'-'+run}));
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;

async function readLocal(root, ...parts) {
  const file = path.join(root, ...parts);
  if (path.relative(file, await realpath(file))) throw Error('Redirected heap evidence');
  return readBoundedJson(file, 8 * 1024 * 1024);
}

// The three published summaries bind the raw report hashes. Each summary is
// independently recomputed from the original JS heap bytes and its manifest.
export async function longScrollHeapFields({sceneId,runId,file,sha256,raw,adapter}) {
  if (sceneId!==scene || adapter!=='performance-summary-v1' || !runId || !path.isAbsolute(file) ||
      path.basename(file)!=='summary.json' || raw?.kind!=='cindy-performance-summary') return [];
  const sample = path.basename(path.dirname(file)), dir = path.dirname(path.dirname(file));
  if (path.basename(dir)!==scene || !samples.some(s=>s.path===sample)) return [];
  const root = path.dirname(dir);
  try {
    const {value:run} = await readLocal(root,'run.json');
    const slots = run.scenarios?.filter(s=>s.id===scene);
    if (run.schema!=='cindy-suite-run-v1' || run.runId!==runId || slots?.length!==1) return [];
    const calls = slots[0].deliveryCalls;
    if (calls?.length!==1 || !uuid.test(calls[0])) return [];
    const {value:call} = await readLocal(root,'delivery-calls',hash(runId),calls[0],'call.json');
    if (call.schema!=='cindy-delivery-call-v1' || call.callId!==calls[0] || call.runId!==runId ||
        call.sceneId!==scene || call.kind!=='scene' || call.status!=='completed' ||
        call.registration!=='closed' || call.issues?.length!==0) return [];
    const {value:index} = await readLocal(dir,'index.json');
    if (index.schemaVersion!==1 || index.mode!=='headless-fixture' || index.scope!=='fixture-renderer' ||
        index.status!=='passed' || index.warmups<1 || !Number.isSafeInteger(index.warmups) ||
        index.interrupted || index.cleanup?.browserClosed!==true || index.errors?.length!==0 ||
        !equal(index.samples,samples)) return [];
    let conditions, previousEnd = -Infinity;
    const distinctReports = new Set();
    for (const item of samples) {
      const [summary,report,manifest] = await Promise.all(['summary','report','manifest'].map(name=>
        readLocal(dir,item.path,name+'.json')));
      const registered = call.artifacts.filter(a=>a.file===item.path+'/summary.json');
      if (registered.length!==1 || registered[0].sha256!==summary.sha256 ||
          (item.path===sample && (summary.sha256!==sha256 || !equal(summary.value,raw)))) return [];
      const m=manifest.value, x=report.value;
      if (m.mode!=='headless-fixture' || m.scope!=='fixture-renderer' || m.scenario!==scene ||
          m.cacheState!=='fresh-context-after-discarded-warmup' || !/^[a-f0-9]{64}$/.test(m.dirtyFingerprint) ||
          !/^[a-f0-9]{40,64}$/.test(m.revision) || x.mode!==m.mode || x.headless!==true ||
          !Number.isSafeInteger(x.workload?.scrollSteps) || x.workload.scrollSteps<1 ||
          x.operationDurationsMs?.length!==x.workload.scrollSteps ||
          m.workloadId!=='message-component-v1-'+hash(JSON.stringify(x.workload)).slice(0,16) ||
          (conditions && !equal(conditions,m))) return [];
      conditions=m;
      const points=x.heapSamples;
      if (!Array.isArray(points) || points.length!==2 || points.some(p=>
          !Number.isSafeInteger(p?.at) || p.at<0 || !Number.isSafeInteger(p.usedJSHeapSize) || p.usedJSHeapSize<0) ||
          points[0].at<previousEnd || points[1].at<=points[0].at || distinctReports.has(report.sha256)) return [];
      previousEnd=points[1].at;
      distinctReports.add(report.sha256);
      const projection=summarizeHeadlessReport(x,m,{sha256:report.sha256});
      if (!projection.quality.eligible || !equal(projection,summary.value)) return [];
    }
    return ['H3.heap','H4.heapGrowth'];
  } catch {
    // Missing, malformed or unreadable evidence grants no formal field.
    return [];
  }
}
