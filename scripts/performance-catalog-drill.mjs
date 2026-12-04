// Explicit maintenance/guard drill: real producer-source mutations in a disposable
// isolated copy, never disguised as unit behavior tests or applied to the checkout.
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,readFile,writeFile,copyFile,readdir,rename,rm} from 'node:fs/promises';
import path from 'node:path';import os from 'node:os';import {fileURLToPath} from 'node:url';
import {compileCatalog} from './performance-catalog.mjs';
import {scanPerformanceProducers} from './performance-producers.mjs';
const repo=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
export async function maintenanceDrill(){
  const root=await mkdtemp(path.join(os.tmpdir(),'cindy-catalog-drill-')),checks=[];
  const base='packages/maker-shared/src/performance',source='apps/desktop/scripts/performance-benchmark/build-observation.mjs';
  const copy=async name=>{await mkdir(path.dirname(path.join(root,name)),{recursive:true});await copyFile(path.join(repo,name),path.join(root,name));};
  try{
    for(const file of ['catalog.schema.json','common-attributes.json','report-expectations.json','sdk.ts','config.ts','types.ts'])await copy(base+'/'+file);
    await copy('packages/maker-shared/src/performanceObservation.ts');await copy(source);
    const validationFiles=new Set(),producerFiles=new Set([source]),fixtureCapabilities=new Set();
    const available=[];
    for(const file of await readdir(path.join(repo,base,'catalog'))){
      if(file.endsWith('.json'))available.push({file,point:JSON.parse(await readFile(path.join(repo,base,'catalog',file),'utf8'))});
    }
    const selected=new Set();let changed=true;
    // Include all points emitted by copied producers, and all producers declared
    // by those points. A build wrapper may share events with a Vite plugin.
    while(changed){
      changed=false;
      for(const {file,point}of available)if(!selected.has(file)&&point.producers.some(p=>producerFiles.has(p.file))){
        selected.add(file);changed=true;
        for(const producer of point.producers)producerFiles.add(producer.file);
      }
    }
    for(const {file,point}of available)if(selected.has(file)){
      await copy(base+'/catalog/'+file);fixtureCapabilities.add(point.capability);
      for(const entry of point.validation)validationFiles.add(entry);
    }
    // Definitions own their validation references. Copy those files rather than
    // maintaining a second list that becomes stale when a point gains a test.
    for(const file of validationFiles)await copy(file);
    for(const file of producerFiles)await copy(file);
    // This isolated fixture exercises build-wrapper producers, not Desktop heap
    // or database producers. Project only its report requirements into the copy;
    // the preceding full-repository catalog CI check validates ALL requirements.
    const expectationsFile=path.join(root,base,'report-expectations.json');
    const expectations=JSON.parse(await readFile(expectationsFile,'utf8'));
    expectations.fields=expectations.fields.filter(f=>fixtureCapabilities.has(f.capability));
    assert.ok(expectations.fields.length>0,'build report requirements must remain in the fixture');
    await writeFile(expectationsFile,JSON.stringify(expectations,null,2));
    const fresh=await compileCatalog({root});assert.deepEqual(fresh.errors,[]);checks.push({case:'fresh-generate-without-generated-directory',passed:true});
    assert.deepEqual((await compileCatalog({root,check:true})).errors,[]);checks.push({case:'single-pass-deterministic-check',passed:true});
    const original=await readFile(path.join(root,source),'utf8');
    const sourceProbe=async(name,change,expected)=>{
      const next=change(original);assert.notEqual(next,original,name+' mutation must apply');await writeFile(path.join(root,source),next);
      const result=await compileCatalog({root,check:true});assert.ok(result.errors.some(e=>e.startsWith(expected)),name+': '+JSON.stringify(result.errors));
      checks.push({case:name,passed:true,detected:result.errors.filter(e=>e.startsWith(expected))});await writeFile(path.join(root,source),original);
    };
    await sourceProbe('unknown-point',s=>s.replace("emit('build.start');","emit('build.unregistered');"),'unregistered-producer:');
    await sourceProbe('unknown-attribute',s=>s.replace("emit('build.start');","emit('build.start',[],{unregisteredField:1});"),'unknown-attribute:');
    await sourceProbe('wrong-unit',s=>s.replace("metric('workingSet',row.rss,'bytes')","metric('workingSet',row.rss,'ms')"),'invalid-unit:');
    await sourceProbe('conditional-wrong-unit',s=>s.replace("metric('workingSet',row.rss,'bytes')","metric('workingSet',row.rss,process.platform==='win32'?'bytes':'ms')"),'invalid-unit:');
    await sourceProbe('conditional-unresolved-unit',s=>s.replace("metric('workingSet',row.rss,'bytes')","metric('workingSet',row.rss,process.platform==='win32'?'bytes':process.env.UNKNOWN_UNIT)"),'unresolved-measurement-unit:');
    await sourceProbe('new-unresolved-dynamic-call',s=>s.replace("emit('build.start');","emit(process.env.UNKNOWN_POINT);"),'unresolved-dynamic-call:');
    await sourceProbe('removed-producer',s=>s.replace("emit('build.start');",''),'orphan-definition:');
    // Maintenance guard for performance-collection-sdk.md: moving a real
    // producer without updating its declared location must fail even though
    // the event still exists. Existing deletion tests do not cover relocation.
    // Minimal mutation: rename this build wrapper inside the isolated copy;
    // then update every affected definition and prove the same scanner accepts it.
    const relocated=source.replace('build-observation.mjs','build-observation-relocated.mjs');
    await rename(path.join(root,source),path.join(root,relocated));
    const moved=await compileCatalog({root,check:true});
    assert.ok(moved.errors.some(e=>e.startsWith('orphan-definition:')&&e.includes(source)));
    checks.push({case:'moved-producer-with-stale-location-rejected',passed:true});
    const originals=new Map();
    for(const name of await readdir(path.join(root,base,'catalog'))){
      const file=path.join(root,base,'catalog',name),raw=await readFile(file,'utf8'),point=JSON.parse(raw);
      if(point.producers.some(p=>p.file===source)){
        originals.set(file,raw);
        point.producers=point.producers.map(p=>p.file===source?{...p,file:relocated}:p);
        await writeFile(file,JSON.stringify(point,null,2));
      }
    }
    assert.ok(originals.size>0,'relocation must update actual producer definitions');
    assert.deepEqual((await compileCatalog({root})).errors,[]);
    assert.deepEqual((await compileCatalog({root,check:true})).errors,[]);
    checks.push({case:'moved-producer-with-updated-locations-accepted',passed:true});
    await rename(path.join(root,relocated),path.join(root,source));
    for(const [file,raw]of originals)await writeFile(file,raw);
    assert.deepEqual((await compileCatalog({root})).errors,[]);
    const definitionFile=path.join(root,base,'catalog/platform-build-start.json'),definition=JSON.parse(await readFile(definitionFile,'utf8'));
    const edit=async value=>writeFile(definitionFile,JSON.stringify(value,null,2));
    await edit({...definition,names:[...definition.names,'build.orphan']});
    assert.ok((await compileCatalog({root,check:true})).errors.some(e=>e.startsWith('orphan-definition:')));checks.push({case:'extra-name-in-definition-is-orphan',passed:true});await edit(definition);
    const generated=path.join(root,base,'generated/catalog.mjs');await writeFile(generated,(await readFile(generated,'utf8'))+'// drift\n');
    assert.ok((await compileCatalog({root,check:true})).errors.includes('generated-drift:catalog.mjs'));checks.push({case:'generated-drift',passed:true});
    // Existing point maintenance: change/disable/deprecate/remove without inventing
    // a new permanent production point or removing historical read support.
    await edit({...definition,description:definition.description+' revised',lifecycle:{introduced:'collection-v1',deprecated:'drill-v2'}});
    assert.deepEqual((await compileCatalog({root})).errors,[]);
    const generatedSdk=await import(new URL('file:///'+path.join(root,base,'generated/sdk.mjs').replaceAll('\\','/')).href);
    const catalog=JSON.parse(await readFile(path.join(root,base,'generated/report.json'),'utf8')).points;
    const off=generatedSdk.resolveCollectionPolicy({defaultEnabled:true,host:{enabled:false}});let called=false;
    const sdk=generatedSdk.createPerformanceSdk({catalog,policy:off,sink:()=>{called=true;}});
    assert.equal(sdk.emit('build.start',()=>{called=true;throw Error('must stay lazy');}),'disabled');assert.equal(called,false);
    await edit({...definition,lifecycle:{introduced:'collection-v1',deprecated:'drill-v2',removed:'drill-v3'}});
    assert.ok((await compileCatalog({root})).errors.some(e=>e.startsWith('removed-live-producer:')));
    checks.push({case:'removed-tombstone-with-live-emitter-rejected',passed:true});
    await writeFile(path.join(root,source),original.replace("emit('build.start');",''));
    assert.deepEqual((await compileCatalog({root})).errors,[]);
    const tombstones=JSON.parse(await readFile(path.join(root,base,'generated/report.json'),'utf8')).points;
    assert.equal(tombstones.find(p=>p.id===definition.id).lifecycle.removed,'drill-v3');
    const observation={schemaVersion:'collection-v1',eventName:'build.start',capability:'D14',source:'build-wrapper',processInstanceId:'fixture',processRole:'build',clockDomain:'fixture',monotonicMs:0,wallClockAnchor:{unixMs:0,monotonicMs:0,uncertaintyMs:null},measurements:[],quality:{status:'collected',tier:'fixture'}};
    const reader=await import(new URL('file:///'+path.join(root,base,'generated/observation.mjs').replaceAll('\\','/')).href);
    assert.deepEqual(reader.validatePerformanceObservation(observation),[]);
    checks.push({case:'change-disable-deprecate-remove-existing-build-start-preserves-history',passed:true});
    await edit({...definition,validation:['missing-validation-entry.test.ts']});
    assert.ok((await compileCatalog({root})).errors.some(e=>e.includes('validation')));
    checks.push({case:'nonexistent-validation-reference-rejected',passed:true});await edit(definition);
    // Scan the actual renderer transport and caller source, isolated from other
    // producers; this is a static boundary guard, not a simulated client test.
    const rendererSource='apps/desktop/src/renderer/lib/continuousCollection.ts';
    await copy(rendererSource);await copy('apps/desktop/src/shared/performanceTrace.ts');
    const rendererText=await readFile(path.join(root,rendererSource),'utf8');
    const report=JSON.parse(await readFile(path.join(repo,base,'generated/report.json'),'utf8'));
    const expand=p=>p.names??[];
    const before=await scanPerformanceProducers(root,report.points,expand);
    const hit=before.findings.find(f=>f.file===rendererSource&&f.renderer&&f.names.length);
    assert.ok(hit,'actual renderer emitter located');
    // Inject an additional call using the existing real event and real API.
    await writeFile(path.join(root,rendererSource),rendererText+`\nrecordContinuousCollection(${JSON.stringify(hit.names[0])},{unregisteredWireField:1});\n`);
    const after=await scanPerformanceProducers(root,report.points,expand);
    assert.ok(after.errors.some(e=>e.startsWith('unknown-renderer-field:')&&e.endsWith(':unregisteredWireField')));
    checks.push({case:'renderer-unknown-wire-field-rejected',passed:true});
    return {tier:'explicit-source-mutation-maintenance-guard',checks,passed:checks.every(c=>c.passed)};
  }finally{
    const parent=path.resolve(os.tmpdir()),target=path.resolve(root);assert.equal(path.dirname(target),parent);assert.ok(path.basename(target).startsWith('cindy-catalog-drill-'));await rm(target,{recursive:true,force:true});
  }
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){const result=await maintenanceDrill();console.log(JSON.stringify(result,null,2));}
