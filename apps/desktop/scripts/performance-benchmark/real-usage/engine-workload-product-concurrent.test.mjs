// Protocol unit tier: failed input overlap must retain observations without
// dispatching cancellation, accepting provider text, or fabricating a terminal.
import test from 'node:test';
import assert from 'node:assert/strict';
import {captureFailedConcurrentInteraction} from './engine-workload-product-concurrent.mjs';
import {localWorkloadFailure,concurrentOverlapFailure} from './engine-workload-local.mjs';

test('fixed overlap failure retains bounded identity evidence and safe phase without business success',async()=>{
 const saved=[],save=async(name,raw)=>{saved.push({name,raw});return {uri:name+'.json',sha256:'a'.repeat(64),runId:'run',locator:{kind:'json',pointer:''}};};
 const checks={streamOverlap:false,scrollChanged:true,switchConfirmed:true,ownersActive:true},error=concurrentOverlapFailure(3,checks),identity={runId:'run',buildId:'build',scenarioId:'scene',captureWindowId:'capture',ownerId:'owner',roundIndex:3};
 const event={schemaVersion:'collection-v1',runId:'run',buildId:'build',scenarioId:'scene',processRole:'main',processInstanceId:'main',eventName:'turn.prepare',operationId:'op',attributes:{ownerSessionId:'owner',captureWindowId:'capture',operationWindowId:'capture',secret:'must-not-save'},secret:'must-not-save'};
 await captureFailedConcurrentInteraction({error,identity,interactionRef:await save('interaction',{}),windowRef:await save('window',{}),readEvents:async()=>[event],save});
 assert.equal(error.failedInteractionEvidenceRefs.length,1);const raw=saved.at(-1).raw;assert.equal(raw.processInstanceId,'main');assert.equal(raw.cancelDispatched,false);assert.equal(raw.phase,'before-cancel');assert.equal(raw.reason,'stream-overlap-unproven');assert.equal(raw.roundIndex,3);assert(!JSON.stringify(saved).includes('must-not-save'));
 assert.deepEqual(Object.fromEntries(['phase','roundIndex','reason'].map(k=>[k,localWorkloadFailure(error)[k]])),{phase:'before-cancel',roundIndex:3,reason:'stream-overlap-unproven'});
 for(const value of [-1,1001,null,'3'])assert.throws(()=>concurrentOverlapFailure(value,checks));
 for(const invalid of [null,{}, {...checks,streamOverlap:true},{...checks,ownersActive:'true'}])assert.throws(()=>concurrentOverlapFailure(3,invalid));
 const other=concurrentOverlapFailure(3,{...checks,streamOverlap:true,scrollChanged:false});assert.equal(localWorkloadFailure(other).reason,'concurrent-interaction-unproven');assert.deepEqual(localWorkloadFailure(other).failedChecks,['scrollChanged']);
 const missing=concurrentOverlapFailure(3,checks);await captureFailedConcurrentInteraction({error:missing,identity,interactionRef:raw.interactionRef,windowRef:raw.windowRef,readEvents:async()=>{throw Error('private');},save});assert.equal(localWorkloadFailure(missing).reason,'stream-overlap-unproven');assert.equal(missing.failedInteractionEvidenceRefs,undefined);
});
