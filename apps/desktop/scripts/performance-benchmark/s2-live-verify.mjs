import { auditS2Turn } from './s2-turn-audit.mjs';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const base=fileURLToPath(new URL('../../../../../../outputs/cindy-performance-benchmark/',import.meta.url));
const args=process.argv.slice(2);
const includeCoverage=args[0]==='--coverage';
const [output,...inputs]=includeCoverage?args.slice(1):args;
export async function replayS2Reports(base, output, inputs, coverage=false) {
  const audits=[], blockedFailures=new Set();
  assert(/^s2-live-accept-[a-z0-9-]+\.json$/.test(output)&&inputs.length);
  const files={}, rows=[], attempts=new Set(), sessions=new Set(), reports=new Set();
  const hash=b=>createHash('sha256').update(b).digest('hex');
  for(const dir of inputs){
    assert(/^s2-live-[a-z0-9-]+$/.test(dir));
    const records=new Map();
    for(const name of await readdir(path.join(base,dir))){
      if(!name.endsWith('.json'))continue;
      const raw=await readFile(path.join(base,dir,name));
      files[dir+'/'+name]=hash(raw);records.set(name,JSON.parse(raw));
    }
    const index=records.get('index.json');
    assert.equal(index.rows.length,9);
    for(const row of index.rows){
      if(row.dispatch==='not-started'){
        if(row.intended==='failure' && row.reason==='no-session-scoped-controlled-provider-failure-endpoint')blockedFailures.add(row.engine);
        continue;
      }
      assert.equal(row.dispatch,'acknowledged');
      const key=row.engine+'/'+row.intended;
      assert(!attempts.has(key)&&!sessions.has(row.sessionId)&&!reports.has(row.reportId));
      attempts.add(key);sessions.add(row.sessionId);reports.add(row.reportId);
      const prefix=(index.rows.indexOf(row)+1)+'-'+row.engine+'-'+row.intended;
      assert.deepEqual(records.get(prefix+'.json'),row);
      assert.equal(files[dir+'/'+prefix+'-report.json'],row.reportSha);
      assert.equal(files[dir+'/'+prefix+'-otel.json'],row.otelSha);
      const report=records.get(prefix+'-report.json'),otel=records.get(prefix+'-otel.json');
      assert.equal(report.reportId,row.reportId);assert.deepEqual(otel.resourceSpans,report.otel.resourceSpans);
      audits.push(auditS2Turn(row,report,index.rows.indexOf(row)+1,index.terminalEvidenceVersion===undefined));
      const spans=otel.resourceSpans.flatMap(r=>r.scopeSpans.flatMap(s=>s.spans));
      const roots=spans.filter(s=>s.name==='task.turn');
      if(row.terminal==='success'){
        assert(!report.partial&&!report.otel.incompleteSpans&&!report.otel.droppedSpans&&!report.droppedEvents);
        assert.equal(roots.length,1);assert.equal(roots[0].spanId,row.turn.turnSpanId);assert.equal(roots[0].traceId,row.turn.traceId);
        assert.equal(spans.filter(s=>s.name==='agent.sdk_turn.'+row.engine&&s.parentSpanId===roots[0].spanId&&s.traceId===roots[0].traceId).length,1);
        assert.deepEqual(row.signals,['success']);assert(row.ui.inViewport&&row.ui.visibleAtDom&&row.ui.focusAtDom&&!row.ui.ambiguous&&row.ui.submitToMarkerDomMs>0);
      }
      const billing=report.taskSummary?.find(s=>row.turn?.traceId&&s.traceId===row.turn.traceId)?.billing??null;
      rows.push({engine:row.engine,intended:row.intended,reportId:row.reportId,terminal:row.terminal,partial:report.partial,startedAt:report.startedAt,durationMs:report.durationMs,sdkUsdReceipts:row.reportedCosts,billing,requestCount:row.requestCount,actualModel:row.actualModel,domMs:row.ui?.submitToMarkerDomMs,presentationMs:row.ui?.submitToMarkerPresentationMs,finalReactLayout:row.turn.finalReactLayout});
    }
  }
  await writeFile(path.join(base,output),JSON.stringify(coverage?{files,rows,audits,undispatchedFailures:[...blockedFailures].filter(e=>!attempts.has(e+'/failure'))}:{files,rows},null,2)+'\n',{flag:'wx'});
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await replayS2Reports(base, output, inputs, includeCoverage);
}
