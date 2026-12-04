import {readdir,readFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {performanceCatalog} from '../../../../../packages/maker-shared/src/performance/generated/catalog.mjs';
import {resolveWorkloadConfig} from './workload-config.mjs';
const points=new Map(performanceCatalog.map(p=>[p.id,p]));
/** One finite family subset, tied to the current authoritative definition. */
export async function bindWorkloadEventSubset(expectation){
 if(expectation.eventNames===undefined)return;
 if(expectation.pointId!=='engine-pi-request-control'||JSON.stringify(expectation.eventNames)!=='["pi.request.failed"]')throw Error('Unsupported workload event subset');
 const catalogPath='packages/maker-shared/src/performance/catalog/engine-pi-request-control.json';
 const bytes=await readFile(new URL('../../../../../'+catalogPath,import.meta.url)),catalog=JSON.parse(bytes);
 if(catalog.id!==expectation.pointId||!expectation.eventNames.every(n=>catalog.names.includes(n)&&points.get(catalog.id)?.names.includes(n)))throw Error('Unknown workload family event');
 expectation.eventAuthority={catalogPath,sha256:createHash('sha256').update(bytes).digest('hex'),names:catalog.names};
}
export async function loadJourneys(){
 const directory=new URL('./journeys/',import.meta.url),rows=[];
 for(const f of (await readdir(directory)).filter(f=>f.endsWith('.json')).sort())rows.push(JSON.parse(await readFile(new URL(f,directory),'utf8')));
 return rows.sort((a,b)=>a.order-b.order);
}
export async function planWorkloads(input={}){
 const config=resolveWorkloadConfig(input),registry=await loadJourneys();
 const localCandidate=config.adapter==='candidate'&&config.clientProfile==='anonymous'&&config.dataset.engine?.providerBoundary==='synthetic-loopback';
 if(localCandidate&&config.variants.some(v=>v.engine!=='pi'||v.route!=='direct'||v.mode!=='ordinary'))throw Error('Anonymous loopback candidate supports only pi/direct/ordinary; no implicit variant substitution');
 const journeys=config.journeys?config.journeys.map(id=>{const j=registry.find(j=>j.id===id);if(!j)throw Error('Unknown journey: '+id);return j;}):registry;
 if(journeys.some(j=>j.id==='engine-project')&&config.parameters.turns<4)throw Error('engine-project requires at least4 turns: read/search/edit/structured output');
 if(journeys.some(j=>j.id==='engine-concurrent')&&(config.journeyParameters['engine-concurrent']?.concurrency??config.parameters.concurrency)<2)throw Error('engine-concurrent requires concurrency >= 2');
 if(localCandidate&&journeys.some(j=>j.id==='fault-recovery')&&(config.journeyParameters['fault-recovery']?.concurrency??config.parameters.concurrency)!==1)throw Error('Local fault-recovery requires explicit concurrency1; use journeyParameters');
 if(!journeys.length||new Set(journeys.map(j=>j.id)).size!==journeys.length)throw Error('Empty/duplicate journeys');
 for(const j of journeys)for(const e of j.expectedSdk){const p=points.get(e.pointId);if(!p||p.lifecycle.removed)throw Error('Unknown/removed SDK point '+e.pointId);for(const field of e.fields)if(!p.measurements[field]&&!p.attributes[field])throw Error('Unknown SDK field '+field);await bindWorkloadEventSubset(e);}
 const coverage=Array.from({length:15},(_,i)=>{const capability='D'+String(i+1).padStart(2,'0');const ids=journeys.filter(j=>j.expectedSdk.some(e=>points.get(e.pointId).capability===capability||e.coverageFor?.includes(capability))).map(j=>j.id);
  return {capability,journeys:ids,requiredRetained:true,currentTrigger:'not-executed',applicability:i===12?'requires-mobile-native-device':i===13?'requires-build-driver-window':ids.length?'selected-journey':'no-specific-trigger-in-selected-plan',nextEntry:i===12?'apps/mobile/src/debug/performanceObservation.ts':i===13?'suite.mjs collection-build --driver forge | vite | native-menubar':null};});
 const mechanisms=JSON.parse(await readFile(new URL('../collection-scenarios.json',import.meta.url),'utf8')).issues.map(issue=>({issue:issue.issue,capabilities:issue.capabilities,platforms:issue.platform,mechanism:issue.trigger,journeys:journeys.filter(j=>j.expectedSdk.some(e=>issue.capabilities.includes(points.get(e.pointId).capability))).map(j=>j.id),status:'mechanism-mapping-only',notAReproductionClaim:true,separateEntry:issue.capabilities.some(c=>['D13','D14'].includes(c))?'mobile/build platform-specific driver; not credited by desktop':null}));
 const executionContexts=journeys.map(j=>({journeyId:j.id,effectiveParameters:{...config.parameters,...config.journeyParameters[j.id]},id:localCandidate?'anonymous-local-client':config.adapter==='candidate'?(j.driver==='fault'?'isolated-fault':config.clientProfile==='account-owned'?'account-owned-client':j.driver==='desktop'?'anonymous-ui':'account-engine'):config.adapter==='isolated-native'?'isolated-native':'isolated-'+j.driver,adapter:config.adapter==='candidate'&&j.driver==='fault'&&!localCandidate?'isolated-native':config.adapter,providerBoundary:localCandidate?'synthetic-loopback':null,ownedSyntheticOnly:localCandidate||config.clientProfile==='account-owned',clientProfile:config.clientProfile==='account-owned'?'account':config.clientProfile==='split'?(j.driver==='engine'?'account':'anonymous'):config.clientProfile,crossProfileContinuity:false}));
 return {schemaVersion:'cindy-workload-plan-v1',config,journeys,executionContexts,mechanisms,coverage,supportMatrix:config.variants.map(v=>({...v,status:'requires-driver-preflight',prerequisites:[v.route==='proxy'?'owned provider/proxy route':'direct provider route',v.mode==='buddy'?'owned benchmark buddy':v.mode==='worker'?'owned background Worker entry':'ordinary task entry'],notCartesian:true})),issueBoundary:'38 issues are trigger-mechanism references only, never a reproduction score; mobile D13/build D14 not credited by Desktop journeys',sha256:createHash('sha256').update(JSON.stringify({config,journeys})).digest('hex')};
}
export function* workloadWindows(plan){
 const p=plan.config.parameters,steady=plan.journeys.filter(j=>!j.requiresClearConfirmation),release=plan.journeys.filter(j=>j.requiresClearConfirmation);
 const variants=j=>j.driver==='desktop'?[plan.config.variants[0]]:plan.config.variants;
 for(let i=0;i<p.warmup;i++)for(const journey of steady)for(const [variantIndex,variant]of variants(journey).entries())yield {journey,variant,variantIndex,phase:'warmup',lifecycleBoundary:'retain',iteration:i,seed:(plan.config.seed+i*2654435761+variantIndex)>>>0};
 for(let i=0;i<p.cycles;i++){
  for(const journey of steady)for(const [variantIndex,variant]of variants(journey).entries())yield {journey,variant,variantIndex,phase:journey.requiresRecovery?'recovery':'measured',lifecycleBoundary:'retain',iteration:i,seed:(plan.config.seed+i*2654435761+variantIndex)>>>0};
  if(p.reuseMode==='reopen-cycles')for(const journey of release)yield {journey,variant:plan.config.variants[0],phase:'measured',lifecycleBoundary:'release-reopen',iteration:i,seed:(plan.config.seed+i)>>>0};
 }
 if(p.reuseMode==='persistent')for(const journey of release)yield {journey,variant:plan.config.variants[0],phase:'measured',lifecycleBoundary:'final-release-reopen',iteration:p.cycles-1,seed:plan.config.seed};
}
