import assert from 'node:assert/strict';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {readFile, realpath} from 'node:fs/promises';
import {readWaitBounds} from './wait-analysis.mjs';

// Validates the product endpoint only. Neither upstream request is eligible for attribution.
export async function verifyClaudeEndpoint(dir, runId, build, pids) {
  const ui = path.join(dir,'ui');
  const read = async file => JSON.parse(await readFile(file,'utf8'));
  const [l,c,r] = await Promise.all(['launch.json','cleanup.json','ui/receipt.json'].map(f=>read(path.join(dir,f))));
  assert.equal(l.runId,runId);
  assert.equal(l.marker,'suite-'+runId);
  assert.equal(l.sceneId,'package-reply');
  assert.equal(l.b3Probe,true);
  assert(pids.includes(l.mainPid));
  assert.equal(c.mainExited,true);
  assert.equal(c.mainPid,l.mainPid);
  assert.equal(c.observedCreation,l.mainCreatedUtc);
  for (const k of ['exeSha256','asarSha256','buildSourceDigest','sourceRevision','packageDir']) assert.equal(l[k],build[k]);
  for (const k of ['marker','runId','sceneId','mainPid','profileDir']) assert.equal(l[k],r[k]);
  assert.equal(r.passed,false);
  assert.equal(await realpath(l.profileDir),await realpath(path.join(dir,'profile')));
  const sources = new Map();
  for (const s of r.sources) {
    assert(/^[\w-]+\.json$/.test(s.file) && !sources.has(s.file));
    const file=path.join(ui,s.file);
    assert.equal(path.dirname(await realpath(file)),await realpath(ui));
    const bytes=await readFile(file);
    assert.equal(createHash('sha256').update(bytes).digest('hex'),s.sha256);
    sources.set(s.file,{sha:s.sha256,value:JSON.parse(bytes)});
  }
  const get=f=>sources.get(f).value;
  const owner=get('ownership.json'), index=get('index.json'), server=get('server-receipts.json');
  for(const k of ['mainCreatedUtc','cdpPort','runId','exeSha256','asarSha256']) assert.equal(owner[k],l[k]);
  assert(owner.auth.allowed && owner.auth.after.mode==='local' && owner.auth.after.canEnter && owner.auth.after.authenticated===false);
  assert(index.engine==='claude-code' && index.intended==='success' && index.productTerminal==='success' && index.passed===false);
  assert.deepEqual(index.signals,['success']);
  assert(index.requests===0 && index.endState.settled && index.route.upstreamMatches && index.dispatch==='activation-issued');
  assert(server.attempt===index.attempt && server.engine===index.engine && server.intended===index.intended);
  assert(server.requests.length===2 && new Set(server.requests.map(x=>x.requestId)).size===2);
  assert(server.requests.every(x=>x.windowAttemptId===index.attempt && x.engine===index.engine && x.scope==='other' && x.attemptId===null && x.status===200 && Number.isFinite(x.finishedAtMs)));
  const evidence=get('run1-b3-bound.json');
  assert(evidence.runId===runId && evidence.attempt===index.attempt && evidence.reportId===index.reportId && evidence.mainPid===l.mainPid);
  for(const k of ['mainBefore','mainAfter']) assert.deepEqual(evidence[k],index[k]);
  for(const [key,f] of [['reportSha256','run1-report.json'],['otelSha256','run1-otel.json']])
    assert(index[key]===evidence[key] && evidence[key]===sources.get(f).sha);
  const wrapper={kind:'cindy-b3-submit-terminal-evidence',version:1,reportFile:'run1-report.json',evidence};
  const [bound]=await readWaitBounds(wrapper,sources.get('run1-b3-bound.json').sha,path.join(ui,'run1-b3-bound.json'));
  assert(bound?.outcome==='success' && bound.traceId===index.bound.traceId && bound.spanId===index.bound.spanId);
  assert.deepEqual(bound.intervalMs,index.bound.intervalMs);
  return {wrapper, intervalMs:bound.intervalMs, runId, reportId:index.reportId, collectorStatus:'rejected',primaryRequestQualified:false,scope:'functional-product-endpoint-only', raw:ui, sources:r.sources};
}
