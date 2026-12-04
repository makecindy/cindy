/** Runtime evidence gate only. Independent negative-control review is deliberately external. */
import { workloadWindows } from './workload-plan.mjs';

export const localJointJourneys=Object.freeze(['desktop-entry','engine-project','desktop-history','engine-concurrent','fault-recovery','desktop-release']);

function summarizeJourneyCoverage(plan, windows, journeyChecks) {
 const proofs = new Map();
 const key = (id, windowId, phase) => JSON.stringify([id, windowId, phase]);
 for (const check of journeyChecks) {
  if (check.phase === 'warmup' || typeof check.windowId !== 'string') continue;
  const id = key(check.journeyId, check.windowId, check.phase);
  proofs.set(id, proofs.has(id) ? null : check);
 }
 const observed = new Map();
 for (const window of windows) observed.set(window.id, observed.has(window.id) ? null : window);
 const planned = new Map();
 let ordinal = 0, planTruncated = false;
 for (const spec of workloadWindows(plan)) {
  if (ordinal >= plan.config.parameters.maxWindows) { planTruncated = true; break; }
  const journeyId = spec.journey.id;
  const id = journeyId + '-' + ordinal++;
  if (spec.phase === 'warmup') continue;
  const window = observed.get(id);
  const matches = window?.receipt?.journey.id === journeyId && window.receipt.window.phase === spec.phase;
  const entry = { id, window, proof: matches ? proofs.get(key(journeyId, id, spec.phase)) : null };
  if (!planned.has(journeyId)) planned.set(journeyId, []);
  planned.get(journeyId).push(entry);
 }
 const journeys = localJointJourneys.map(journeyId => {
  const own = planned.get(journeyId) ?? [];
  const included = plan.journeys.some(journey => journey.id === journeyId);
  const started = own.filter(({window}) => window?.executed === true || window?.status === 'executed');
  const auxiliaryStopped = started.filter(({window,proof}) => window.status === 'failed' && window.receipt?.partialWorkloadEvidenceRef
   && proof?.auxiliaryAcceptance?.some(a => a.pointId === 'desktop-quota.refresh-request' && a.status === 'missing'));
  return {
   journeyId,
   selected: included,
   executed: included && started.length > 0,
   primaryComplete: included && !planTruncated && own.length > 0 && own.length === started.length
    && own.every(({proof}) => proof?.complete === true),
   successfulWindow: included && own.some(({window}) => window?.status === 'executed'),
   auxiliaryStoppedWindows: auxiliaryStopped.length,
   auxiliaryStopExamples: auxiliaryStopped.slice(0, 8).map(({id}) => ({windowId: id, pointId: 'desktop-quota.refresh-request'})),
  };
 });
 return {
  executed: journeys.filter(j => j.executed).length,
  primaryComplete: journeys.filter(j => j.primaryComplete).length,
  successfulWindow: journeys.filter(j => j.successfulWindow).length,
  total: journeys.length,
  planTruncated,
  journeys,
 };
}

export function assessLocalCandidateJoint({plan,state,index,analyzable,totals,cleanup,layeredRealPaths,journeyChecks=[]}){
 const selected=plan.journeys.map(j=>j.id),contexts=plan.executionContexts??[],measured=state.windows.filter(w=>w.receipt?.window.phase!=='warmup');
 const receipts=index?.continuity?.receipts??[];
 const rejected=diagnostics=>diagnostics==null||Object.entries(diagnostics).some(([key,value])=>key!=='disabled'&&value>0);
 const lossFree=receipts.length>0&&receipts.every(r=>r.status==='verified'&&r.frozen&&r.drops?.count===0&&r.retentionReceipt?.data?.evictedBytes===0&&r.collectionIntegrity?.invalid===0&&r.collectionIntegrity?.transitionDropped===0&&r.collectionIntegrity?.failed===false&&r.collectionIntegrity?.rendererDrained===true&&!rejected(r.collectionIntegrity?.sdkDiagnostics)&&!(r.collectionIntegrity?.engineSdkDiagnostics?.totals?.invalid>0)&&!(r.collectionIntegrity?.engineSdkDiagnostics?.totals?.failed>0)&&!rejected(r.collectionIntegrity?.recorderSdkDiagnostics));
 const checks={
  requestedLocalBoundary:plan.config.adapter==='candidate'&&plan.config.clientProfile==='anonymous'&&plan.config.dataset.engine?.providerBoundary==='synthetic-loopback',
  windowsPlatform:plan.config.environment.platform==='win32',
  allSixJourneys:localJointJourneys.every(id=>selected.includes(id)&&measured.some(w=>w.receipt?.journey.id===id&&w.status==='executed')),
  sharedCandidateContext:contexts.length>=6&&new Set(contexts.map(c=>c.id)).size===1&&contexts.every(c=>c.adapter==='candidate'&&c.providerBoundary==='synthetic-loopback'),
  exactVariant:plan.config.variants.length===1&&plan.config.variants.every(v=>v.engine==='pi'&&v.route==='direct'&&v.mode==='ordinary'),
  businessTriggerCollectionAnalysis:analyzable===true&&totals.measured>0&&journeyChecks.length>=6&&journeyChecks.every(j=>j.complete),
  realClientProductPaths:layeredRealPaths===true,
  cleanup:cleanup.length>0&&cleanup.every(c=>c.complete),
  boundedOutput:state.outputBudget?.inventoryComplete===true&&!state.outputBudget.exceeded,
  frozenHandoff:state.handoff?.complete===true,
  mainRendererCoverage:receipts.length>0&&receipts.every(r=>r.collectionIntegrity?.rendererCoverage?.mainRequired===true&&r.collectionIntegrity.rendererCoverage.mainReady===true),
  fullIndex:index?.observer?.rawRecordsFullyScanned===true&&index?.aggregation?.complete===true&&index?.files?.every(f=>f.invalid===0&&f.state==='scanned'),
  noUnexplainedLoss:lossFree&&(index?.lossEvidence?.positiveCounters??1)===0&&(index?.collectionIssuesByKind?.['sequence-gap']??0)===0,
  localClockOrder:(index?.timestampOrder?.otherInversions??1)===0,
  stableDriver:state.driverUnchanged===true,
 };
 return {acceptanceScope:'windows-local-candidate-synthetic-provider-v1',journeyCoverage:summarizeJourneyCoverage(plan,measured,journeyChecks),runtimeChecks:checks,localCandidateJointDataComplete:Object.values(checks).every(v=>v===true),localCandidateJointAccepted:false,independentReview:{status:'required',reason:'Supervisor must verify original hashes and existing negative controls; runtime cannot attest its own tests'},unverified:['real-account-provider-end-to-end','macOS','mobile-native','8h/24h-soak'],clockLimit:'Local monotonic domains retained; cross-process calibration unknown, no cross-domain duration claim'};
}
