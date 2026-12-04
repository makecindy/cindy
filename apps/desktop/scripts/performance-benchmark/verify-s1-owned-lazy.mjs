import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import path from 'node:path';
import {pathToFileURL} from 'node:url';

const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
export function verify(startup,receipt,raw,otel){
  assert.deepEqual(startup.lazyObservation,receipt);
  assert.equal(startup.profile,'fresh');
  assert.equal(startup.conditions.isolated,true);
  assert.equal(startup.conditions.mock,true);
  assert(['stopped','already-exited'].includes(startup.cleanup));
  assert.equal(receipt.stage,'complete');
  assert.equal(receipt.sameMain,true);
  assert.equal(receipt.pid,startup.verdict.pid);
  assert.equal(receipt.processCreatedAtEpochMs,startup.processCreatedAtEpochMs);
  assert.equal(receipt.traceSha,sha(raw));
  assert.equal(receipt.otelSha,sha(otel));
  const trace=JSON.parse(raw);
  assert.equal(trace.reportId,receipt.reportId);
  assert.deepEqual(trace.otel.resourceSpans,JSON.parse(otel).resourceSpans);
  assert.equal(trace.partial,false);
  assert.equal(trace.otel.droppedSpans,0);
  assert.equal(trace.otel.incompleteSpans,0);
  assert(receipt.A2.inspectedExactPackage && Number.isFinite(receipt.A2.inspectInvokeMs));
  assert(receipt.A4.valid && Number.isFinite(receipt.A4.rendererInvokeMs) && receipt.A4.requests===1);
  assert.equal(receipt.A2.runtimeMs,null);
  assert.equal(receipt.A3.initializeMs,null);
  return {functionallyJoined:true,startupEligible:startup.eligible,
    pluginScanObserved:startup.phases['plugin-first-async-scan']?.status==='ok',
    bridgeListenObserved:startup.phases['mcp-local-http-bridge-listen']?.status==='ok'};
}
if(process.argv[1]&&pathToFileURL(path.resolve(process.argv[1])).href===import.meta.url){
  const dir=process.argv[2];
  const [parent,child,raw,otel]=await Promise.all(
    ['report.json','lazy-receipt.json','lazy-trace.json','lazy-otel.json'].map(f=>readFile(path.join(dir,f))));
  console.log(verify(JSON.parse(parent),JSON.parse(child),raw,otel));
}
