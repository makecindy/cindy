export const workloadProfiles=Object.freeze({
 smoke:{durationMs:120000,stepTimeoutMs:30000,cleanupTimeoutMs:10000,warmup:0,cycles:1,turns:4,concurrency:2,historyRows:100,historySessions:3,idleMs:1000,tailMs:1000,repeatUntilBudget:false},
 'representative-first':{durationMs:45*60000,stepTimeoutMs:8*60000,cleanupTimeoutMs:30000,warmup:1,cycles:2,turns:8,concurrency:2,historyRows:10000,historySessions:24,idleMs:30000,tailMs:10000,repeatUntilBudget:false},
 'soak-8h':{durationMs:8*3600000,stepTimeoutMs:10*60000,cleanupTimeoutMs:30000,warmup:1,cycles:10000,turns:8,concurrency:2,historyRows:10000,historySessions:100,idleMs:60000,tailMs:10000,repeatUntilBudget:true},
 'soak-24h':{durationMs:24*3600000,stepTimeoutMs:10*60000,cleanupTimeoutMs:30000,warmup:1,cycles:30000,turns:8,concurrency:2,historyRows:10000,historySessions:100,idleMs:60000,tailMs:10000,repeatUntilBudget:true},
});
export const workloadResourceDefaults=Object.freeze({maxActionBytes:65536,maxLedgerBytes:16777216,maxEvidenceFiles:4096,maxEvidenceBytes:268435456,maxEvidenceCacheBytes:33554432,maxEvidenceRecords:50000,maxOutputBytes:536870912,maxWorkspaceBytes:0,maxTotalBytes:0,maxOutputFiles:10000,maxSummaryActions:100,maxReferences:100000});
const bounds={maxActionBytes:[1024,1048576],maxLedgerBytes:[1024,67108864],maxEvidenceFiles:[1,20000],maxEvidenceBytes:[1024,1073741824],maxEvidenceCacheBytes:[1024,134217728],maxEvidenceRecords:[1,200000],maxOutputBytes:[1024,2147483648],maxOutputFiles:[1,50000],maxSummaryActions:[0,1000],maxReferences:[1,500000],maxWindows:[1,10000],maxActions:[1,100000],durationMs:[1,86400000],stepTimeoutMs:[1,3600000],cleanupTimeoutMs:[1,60000],warmup:[0,10],cycles:[1,30000],turns:[1,1000],concurrency:[1,16],historyRows:[1,140000],historySessions:[1,1000],idleMs:[0,3600000],tailMs:[0,60000]};
export const firstRoundRationale='representative-first uses two measured passes after warmup, eight evolving turns, two owned concurrent tasks and10000 total history rows across24 sessions (one5000-row long session plus seeded short/medium sessions): exercises growth, transitions and cleanup within45min without assuming pressure/OOM. Run only in the next authorized dedicated candidate window; compare routes only under equal build/data/visibility/provider conditions.';
export function validateCollectionRetention(value,sceneId){
 if(value===undefined)return undefined;
 const maxSegment=sceneId==='package-history'?8388608:4194304;
 const toolWindow = sceneId === 'tool-result-restore' || sceneId === 'codex-native-stdio';
 const maxWindow=sceneId==='package-history'?100663296:toolWindow?67108864:33554432;
 if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).some(k=>!['maxBytes','slots'].includes(k))||!Number.isSafeInteger(value.maxBytes)||value.maxBytes<262144||value.maxBytes>maxSegment||!Number.isSafeInteger(value.slots)||value.slots<2||value.slots>16||value.maxBytes*value.slots>maxWindow)throw Error('Invalid collectionRetention');
 return {maxBytes:value.maxBytes,slots:value.slots};
}
Object.assign(bounds,{maxWorkspaceBytes:[0,2147483648],maxTotalBytes:[0,4294967296],entryObservationMs:[0,60000]});
export function resolveWorkloadConfig(input={}){
 const profile=input.profile??'smoke',defaults=workloadProfiles[profile];if(!defaults)throw Error('Unknown workload profile');
 const allowed=new Set(['profile','seed','journeys','variants','parameters','journeyParameters','environment','dataset','collectionConfig','collectionRetention','suite','adapter','clientProfile']);
 for(const key of Object.keys(input))if(!allowed.has(key))throw Error('Unknown workload config key: '+key);
 const parameters={...workloadResourceDefaults,maxWindows:4096,maxActions:20000,reuseMode:'persistent',entryObservationMs:0,...defaults,...input.parameters};
 for(const [key,value]of Object.entries(parameters)){
  if(key==='reuseMode'){if(!['persistent','reopen-cycles'].includes(value))throw Error('Invalid reuseMode');continue;}
  if(key==='repeatUntilBudget'){if(typeof value!=='boolean')throw Error('Invalid repeatUntilBudget');continue;}
  if(!bounds[key]||!Number.isSafeInteger(value)||value<bounds[key][0]||value>bounds[key][1])throw Error('Invalid workload parameter: '+key);
 }
 if(parameters.historySessions>parameters.historyRows)throw Error('historySessions exceeds total historyRows');
 if(parameters.maxWorkspaceBytes>0&&parameters.maxTotalBytes<=0)throw Error('Split workspace budget requires explicit maxTotalBytes');
 const journeyParameters=input.journeyParameters??{};
 if(!journeyParameters||typeof journeyParameters!=='object'||Array.isArray(journeyParameters))throw Error('Invalid journeyParameters');
 for(const [id,overrides]of Object.entries(journeyParameters))if(!['engine-project','engine-concurrent','fault-recovery'].includes(id)||!overrides||typeof overrides!=='object'||Array.isArray(overrides)||Object.keys(overrides).some(k=>k!=='concurrency')||!Number.isSafeInteger(overrides.concurrency)||overrides.concurrency<1||overrides.concurrency>16)throw Error('Invalid journeyParameters concurrency: '+id);
 const variants=input.variants??[{engine:'pi',route:'direct',mode:'ordinary'}];
 if(!Array.isArray(variants)||!variants.length||variants.length>12)throw Error('Invalid workload variants');
 for(const v of variants)if(!['pi','codex','claude-code'].includes(v.engine)||!['direct','proxy'].includes(v.route)||!['ordinary','buddy','worker'].includes(v.mode))throw Error('Invalid engine/route/mode');
 const seed=input.seed??20261127;if(!Number.isSafeInteger(seed)||seed<0||seed>0xffffffff)throw Error('Invalid workload seed');
 const suite=input.suite??{};
 const suiteKeys=new Set(['package-build','package-driver','test-profile','account-profile','sso-flow']);
 for(const key of Object.keys(suite))if(!suiteKeys.has(key))throw Error('Unsupported workload suite option: '+key);
 const clientProfile=input.clientProfile??'split';if(!['anonymous','account','split','account-owned'].includes(clientProfile))throw Error('Invalid clientProfile');
 if(clientProfile==='anonymous'&&suite['account-profile'])throw Error('Anonymous workload cannot consume account-profile');
 if(['account','account-owned'].includes(clientProfile)&&suite['test-profile'])throw Error('Account workload cannot consume anonymous test-profile');
 if(clientProfile==='account-owned'&&input.dataset?.ownedSyntheticOnly!==true)throw Error('account-owned requires explicit dataset.ownedSyntheticOnly:true');
 const adapter=input.adapter??'candidate';if(!['candidate','isolated-native','production-seam'].includes(adapter))throw Error('Unknown workload adapter');
 let random=seed||1;
 const count=parameters.historySessions,longRows=count===1?parameters.historyRows:Math.max(1,Math.floor(parameters.historyRows/2));
 const weights=Array.from({length:count-1},()=>{random=(Math.imul(random,1664525)+1013904223)>>>0;return 1+random%7;});
 const available=parameters.historyRows-longRows-weights.length,totalWeight=weights.reduce((a,b)=>a+b,0);
 const rowsPerSession=[longRows,...weights.map(w=>1+Math.floor(available*w/totalWeight))];
 let remainder=parameters.historyRows-rowsPerSession.reduce((a,b)=>a+b,0);for(let i=1;remainder>0;i++,remainder--)rowsPerSession[count===1?0:1+(i-1)%(count-1)]++;
 if(rowsPerSession.some(n=>n<1))throw Error('Insufficient total rows for long-tail history session count');
 const dataset={...(input.dataset??{id:'synthetic-project-v1'}),seed,generatorVersion:'history-long-tail-v1',history:{totalRows:parameters.historyRows,sessionCount:parameters.historySessions,rowsPerSession,distribution:'seeded-long-tail-50-percent-first'}};
 return {schemaVersion:'cindy-workload-config-v1',profile,adapter,clientProfile,seed,parameters,journeyParameters,variants,journeys:input.journeys??null,environment:input.environment??{visibility:'unknown',backgroundLoad:'unknown',platform:process.platform},dataset,collectionConfig:input.collectionConfig??{},collectionRetention:validateCollectionRetention(input.collectionRetention),suite,defaultRationale:firstRoundRationale,executionBudgetNotPerformanceThreshold:true};
}
