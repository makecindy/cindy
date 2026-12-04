import os from 'node:os';

// Only capture bounded, non-content environment facts. Never persist browser
// URLs, host names, account ids, model credentials or process command lines.
export async function captureJourneyPageEnvironment(page) {
 return page.evaluate(()=>{
  const ua=navigator.userAgent;
  return {schemaVersion:1,source:'observed-renderer',runtime:{electron:/Electron\/([\d.]+)/.exec(ua)?.[1]??null,chromium:/Chrome\/([\d.]+)/.exec(ua)?.[1]??null},
   viewport:{width:innerWidth,height:innerHeight,deviceScaleFactor:devicePixelRatio},visibility:document.visibilityState,
   clockDomain:'renderer:'+performance.timeOrigin,observedAtMs:performance.now()};
 });
}

export function captureJourneyHostEnvironment(){
 const cpus=os.cpus();
 return {schemaVersion:1,platform:process.platform,arch:process.arch,osRelease:os.release(),hardware:{cpuModels:[...new Set(cpus.map(c=>c.model))],logicalCpus:cpus.length,totalMemoryBytes:os.totalmem()},
  backgroundObservation:{source:'host-run-start',loadAverage:os.loadavg(),freeMemoryBytes:os.freemem(),controlled:false},
  driverRuntime:{node:process.versions.node}};
}

const stable=v=>JSON.stringify(v&&typeof v==='object'&&!Array.isArray(v)?Object.fromEntries(Object.keys(v).sort().map(k=>[k,JSON.parse(stable(v[k]))])):Array.isArray(v)?v.map(x=>JSON.parse(stable(x))):v??null);
export function resolveJourneyEnvironment({state,config,observations=[]}){
 const h=state.hostEnvironment??{},declared=config.environment??{},gates=[],evidence=[];
 const observed=observations.filter(e=>e?.schemaVersion===1&&e.source==='observed-renderer');
 const isDeclared=key=>declared[key]!==undefined&&declared[key]!==null&&declared[key]!=='unknown';
 const missing=(key,reason)=>gates.push({id:'environment.'+key,status:'unknown',reason});
 const compare=(key,value)=>{
  if(isDeclared(key)&&stable(declared[key])!==stable(value))gates.push({id:'environment.'+key,status:'failed',reason:'Declared and observed environment disagree'});
 };
 if(observed.length!==observations.length)missing('renderer','One or more supplied renderer observations have missing or unsupported provenance');
 function one(key,validate){
  const values=observed.map(e=>e[key]).filter(validate),unique=[...new Map(values.map(v=>[stable(v),v])).values()];
  // A valid sibling cannot repair an incomplete capture. Keep the known value
  // for investigation, while the gate prevents using it as a complete run.
  if(values.length<observed.length)missing(key,'One or more actual renderer observations are incomplete');
  if(unique.length>1){gates.push({id:'environment.'+key,status:'failed',reason:'Observed environment changed within this recording'});return null;}
  const value=unique[0]??null;
  if(value){evidence.push({field:key,source:'observed-renderer',validObservations:values.length,totalObservations:observations.length});compare(key,value);}
  else if(values.length===observed.length)missing(key,'Actual renderer environment was not captured');
  return value;
 }
 const version=v=>typeof v==='string'&&/^\d+(?:\.\d+)+$/.test(v);
 const runtime=one('runtime',r=>version(r?.electron)&&version(r.chromium));
 const viewport=one('viewport',v=>Number.isFinite(v?.width)&&v.width>0&&Number.isFinite(v.height)&&v.height>0&&Number.isFinite(v.deviceScaleFactor)&&v.deviceScaleFactor>0);
 const visibility=one('visibility',v=>v==='visible'||v==='hidden');
 function hostValue(key,validate){
  if(h.schemaVersion!==1||!validate(h[key])){missing(key,'Actual run-start host fact was not captured or is invalid');return null;}
  evidence.push({field:key,source:'observed-host-run-start'});compare(key,h[key]);return h[key];
 }
 const nonempty=v=>typeof v==='string'&&v.trim().length>0;
 const platform=hostValue('platform',nonempty),arch=hostValue('arch',nonempty);
 const hardware=hostValue('hardware',v=>Array.isArray(v?.cpuModels)&&v.cpuModels.length>0&&v.cpuModels.every(nonempty)&&Number.isInteger(v.logicalCpus)&&v.logicalCpus>0&&Number.isFinite(v.totalMemoryBytes)&&v.totalMemoryBytes>0);
 const background=h.backgroundObservation;
 const hostObservation=h.schemaVersion===1&&background?.source==='host-run-start'&&background.controlled===false&&Number.isFinite(background.freeMemoryBytes)&&background.freeMemoryBytes>=0&&Array.isArray(background.loadAverage)&&background.loadAverage.length===3&&background.loadAverage.every(v=>Number.isFinite(v)&&v>=0)?background:null;
 const backgroundLoad=hostObservation?'observed-host-uncontrolled':'unknown';
 if(!hostObservation)missing('backgroundLoad','Actual run-start background observation was not captured');
 else if(isDeclared('backgroundLoad')&&declared.backgroundLoad!==backgroundLoad)missing('backgroundLoad','Declared background control is not established by the uncontrolled host snapshot');
 return {platform,arch,hardware,runtime,viewport,visibility,backgroundLoad,gates,evidence,hostObservation};
}
