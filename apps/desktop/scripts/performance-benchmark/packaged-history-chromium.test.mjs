import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { historyTraceFile, publishHistoryTrace, verifyHistoryTrace, verifyHistoryWindow } from './packaged-history-chromium.mjs';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
async function fixture(t, {staged = false, browserPid = 123} = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'cindy-history-trace-'));
  t.after(() => rm(dir, {recursive:true, force:true}));
  const ui = path.join(dir, 'ui'), profileDir = path.join(dir, 'profile'), reportId = 'GLOBAL-1ABC-ABCD';
  const source = path.join(profileDir, 'owners', 'ab12', 'diagnostics', 'performance-traces', reportId);
  await mkdir(source, {recursive:true}); await mkdir(ui);
  const trace = Buffer.from(JSON.stringify({traceEvents:[{ph:'X', name:'Layout', pid:23, tid:42, ts:10, dur:3},
    ...(staged ? [{ph:'M',name:'process_name',pid:browserPid,tid:0,ts:0,args:{name:'Browser'}}] : [])]}));
  const report = {reportId, partial:false, chromium:{exportStatus:'published', artifactBytes:trace.length,
    ...(staged ? {exportStage:'publish',nativeFlushMs:1900,copyMs:35,exportDurationMs:1950} : {})}};
  const ownerReport = Buffer.from(JSON.stringify(report));
  await writeFile(path.join(source, 'chromium-trace.json'), trace);
  await writeFile(path.join(source, 'report.json'), ownerReport);
  const artifact = await publishHistoryTrace(source, ui, report);
  const otel = Buffer.from('{}');
  const runId = 'fixture-run', asarSha256 = 'a'.repeat(64);
  const attempt = {name:'run1', status:'passed', reportId, rawSha256:sha(ownerReport), otelSha256:sha(otel), chromiumArtifact:artifact};
  const index = Buffer.from(JSON.stringify({runId, sceneId:'package-history', status:'passed', attempts:[attempt]}));
  const facts = {runId, sceneId:'package-history', marker:'owned', mainPid:123, profileDir};
  const delivery = [{file:'index.json',sha256:sha(index)}, {file:'run1-report.json',sha256:attempt.rawSha256},
    {file:'run1-otel.json',sha256:attempt.otelSha256}, {...artifact, role:'chromium-trace'}];
  for (const [name, data] of [['index.json',index],['run1-report.json',ownerReport],['run1-otel.json',otel],
    ['receipt.json',JSON.stringify({...facts,passed:true,sources:delivery})]]) await writeFile(path.join(ui,name),data);
  await writeFile(path.join(dir,'launch.json'), JSON.stringify({...facts,asarSha256,mainCreatedUtc:'2026-01-01T12:00:00Z'}));
  await writeFile(path.join(dir,'cleanup.json'), JSON.stringify({mainPid:facts.mainPid, mainExited:true,
    observedCreation:'2026-01-01T12:00:00Z',...(staged ? {chromiumScratch:'removed'} : {})}));
  return {ui,source,report,attempt,artifact,profileDir,trace,delivery,runId,asarSha256};
}
test('history delivers the published Chromium artifact and verifies the original and copy after cleanup', async t => {
  const f = await fixture(t);
  assert.deepEqual(await verifyHistoryWindow(f.ui,f), {reportId:f.report.reportId,bytes:f.trace.length,sha256:sha(f.trace)});
  await assert.rejects(verifyHistoryWindow(f.ui,{...f,runId:'another'}));
  await assert.rejects(verifyHistoryWindow(f.ui,{...f,asarSha256:'b'.repeat(64)}));
  await assert.rejects(verifyHistoryTrace(f.ui,f.attempt,f.report,{...f,delivery:f.delivery.slice(0,3)}));
  for (const mutate of [{reportId:'CN-ABCD-1234'}, {owner:'../other'}, {file:'staging.json'}, {bytes:0}])
    await assert.rejects(verifyHistoryTrace(f.ui,{...f.attempt,chromiumArtifact:{...f.artifact,...mutate}},f.report,f));
  await writeFile(path.join(f.source,'chromium-trace.json'),Buffer.alloc(f.trace.length,0x20));
  await assert.rejects(verifyHistoryWindow(f.ui,f),/owner-hash/);
  await writeFile(path.join(f.source,'chromium-trace.json'),f.trace);
  await unlink(path.join(f.ui,historyTraceFile));
  await assert.rejects(verifyHistoryWindow(f.ui,f),{code:'ENOENT'});
});
test('reject missing, partial, malformed and empty viewer data even if export bytes match', async t => {
  const f = await fixture(t);
  const output = path.join(f.ui,'invalids');
  await mkdir(output);
  for(const exportStatus of ['failed', 'timed-out', 'discarded', undefined]) {
    await assert.rejects(publishHistoryTrace(f.source,output,{...f.report,chromium:{artifactBytes:f.trace.length,exportStatus}}),/unpublished/);
  }
  for(const bad of ['{','{}','{"traceEvents":[]}','{"traceEvents":[{}]}']){
    await writeFile(path.join(f.source,'chromium-trace.json'),bad);
    await assert.rejects(publishHistoryTrace(f.source,output,{...f.report,chromium:{exportStatus:'published',artifactBytes:Buffer.byteLength(bad)}}));
  }
});
test('staged export binds phase timings, native browser PID and scratch retirement', async t => {
  const f = await fixture(t,{staged:true});
  assert.equal((await verifyHistoryWindow(f.ui,f)).sha256, sha(f.trace));
  const foreign = await fixture(t,{staged:true,browserPid:124});
  await assert.rejects(verifyHistoryWindow(foreign.ui,foreign), /chromium-browser-pid/);
  await assert.rejects(verifyHistoryTrace(f.ui,f.attempt,{...f.report,chromium:{...f.report.chromium,copyMs:500}},f),
    /chromium-export-stages/);
  await writeFile(path.join(path.dirname(f.ui),'cleanup.json'),JSON.stringify({mainPid:123,mainExited:true,
    observedCreation:'2026-01-01T12:00:00Z',chromiumScratch:'cleanup-failed'}));
  await assert.rejects(verifyHistoryWindow(f.ui,f), /chromium-scratch-publication/);
});
