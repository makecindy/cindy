import { readFile, writeFile, readdir, mkdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { scanPerformanceProducers } from './performance-producers.mjs';
const defaultRoot=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const require=createRequire(new URL('../packages/maker-shared/package.json',import.meta.url));
const ts=require('typescript');
const esbuild=createRequire(new URL('../apps/desktop/package.json',import.meta.url))('esbuild');
const stable=value=>Array.isArray(value)?value.map(stable):value&&typeof value==='object'?Object.fromEntries(Object.keys(value).sort().map(k=>[k,stable(value[k])])):value;
const json=value=>JSON.stringify(stable(value),null,2)+'\n';
export function validateSchema(value,schema,at='$') {
  const errors=[];
  const validType=type=>type==='object'?!!value&&typeof value==='object'&&!Array.isArray(value):type==='array'?Array.isArray(value):type==='integer'?Number.isInteger(value):typeof value===type;
  if(schema.type&&!(Array.isArray(schema.type)?schema.type:[schema.type]).some(validType))return [at+':type'];
  if('const'in schema&&value!==schema.const)errors.push(at+':const');
  if(schema.enum&&!schema.enum.includes(value))errors.push(at+':enum');
  if(typeof value==='string'&&((schema.minLength&&value.length<schema.minLength)||(schema.pattern&&!new RegExp(schema.pattern).test(value))))errors.push(at+':string');
  if(typeof value==='number'&&((schema.minimum!==undefined&&value<schema.minimum)||(schema.maximum!==undefined&&value>schema.maximum)))errors.push(at+':range');
  if(Array.isArray(value)) {
    if(schema.minItems&&value.length<schema.minItems)errors.push(at+':minItems');
    if(schema.uniqueItems&&new Set(value.map(v=>JSON.stringify(v))).size!==value.length)errors.push(at+':duplicate');
    value.forEach((v,i)=>errors.push(...validateSchema(v,schema.items??{},at+'['+i+']')));
  } else if(value&&typeof value==='object') {
    for(const key of schema.required??[])if(!(key in value))errors.push(at+'.'+key+':required');
    if(schema.minProperties&&Object.keys(value).length<schema.minProperties)errors.push(at+':minProperties');
    for(const [key,v]of Object.entries(value)) {
      if(schema.properties?.[key])errors.push(...validateSchema(v,schema.properties[key],at+'.'+key));
      else if(schema.additionalProperties===false)errors.push(at+'.'+key+':unknown');
      else if(typeof schema.additionalProperties==='object')errors.push(...validateSchema(v,schema.additionalProperties,at+'.'+key));
    }
  }
  if(schema.not&&!validateSchema(value,schema.not,at).length)errors.push(at+':not');
  if(schema.oneOf&&schema.oneOf.filter(s=>!validateSchema(value,s,at).length).length!==1)errors.push(at+':oneOf');
  return errors;
}
export function expandNames(point) {
  if(point.names)return point.names;
  let names=[point.family.template];
  const placeholders=[...point.family.template.matchAll(/\{([a-zA-Z][\w]*)\}/g)].map(m=>m[1]);
  if(!placeholders.length||placeholders.some(k=>!point.family.values[k])||Object.keys(point.family.values).some(k=>!placeholders.includes(k)))throw Error(point.id+':family-placeholders');
  for(const [key,values]of Object.entries(point.family.values)) {
    if(values.some(v=>/[{}*]/.test(v)))throw Error(point.id+':unbounded-family');
    names=names.flatMap(name=>values.map(value=>name.replaceAll('{'+key+'}',value)));
    if(names.length>512)throw Error(point.id+':family-budget');
  }
  return names;
}
function textName(node){return node&&ts.isStringLiteralLike(node)?node.text:null;}
export async function compileCatalog({root=defaultRoot,check=false,inventory=true}={}) {
  const base=path.join(root,'packages/maker-shared/src/performance'),directory=path.join(base,'catalog');
  const schema=JSON.parse(await readFile(path.join(base,'catalog.schema.json'),'utf8'));
  const common=JSON.parse(await readFile(path.join(base,'common-attributes.json'),'utf8'));
  const catalog=[],errors=[],used=new Set();
  for(const [group,fields]of Object.entries(common))for(const [name,field]of Object.entries(fields))errors.push(...validateSchema(field,schema.properties.attributes.additionalProperties,'common.'+group+'.'+name));
  const primitiveSource=ts.createSourceFile('performanceObservation.ts',await readFile(path.join(base,'../performanceObservation.ts'),'utf8'),ts.ScriptTarget.Latest,true);
  let wireUnits;
  const unitsVisitor=node=>{if(ts.isVariableDeclaration(node)&&node.name.getText()==='PERFORMANCE_OBSERVATION_UNITS'){
    const init=ts.isAsExpression(node.initializer)?node.initializer.expression:node.initializer;
    wireUnits=ts.isArrayLiteralExpression(init)?init.elements.map(textName):null;
  }ts.forEachChild(node,unitsVisitor);};unitsVisitor(primitiveSource);
  if(JSON.stringify(wireUnits)!==JSON.stringify(schema.properties.measurements.additionalProperties.properties.unit.enum))errors.push('wire-unit-schema-drift');
  for(const filename of (await readdir(directory)).filter(f=>f.endsWith('.json')).sort()) {
    const point=JSON.parse(await readFile(path.join(directory,filename),'utf8'));const invalid=validateSchema(point,schema);
    errors.push(...invalid.map(e=>filename+':'+e));if(invalid.length)continue;
    const inherited={};
    for(const group of point.attributeGroups??[]) {
      if(!common[group]){errors.push('unknown-attribute-group:'+point.id+':'+group);continue;}
      for(const [name,field]of Object.entries(common[group])) {
        if(name in point.attributes || name in inherited)errors.push('duplicate-common-attribute:'+point.id+':'+name);
        inherited[name]=field;
      }
    }
    point.attributes={...inherited,...point.attributes};
    if(catalog.some(p=>p.id===point.id))errors.push('duplicate-id:'+point.id);
    let names=[];try{names=expandNames(point);}catch(error){errors.push(error.message);}
    for(const name of names){if(!/^[a-zA-Z][\w.-]{0,127}$/.test(name))errors.push('invalid-name:'+name);if(used.has(name))errors.push('duplicate-name:'+name);used.add(name);}
    if(point.lifecycle.removed&&!point.lifecycle.deprecated)errors.push('removed-without-deprecation:'+point.id);
    for(const reference of point.validation){const target=path.resolve(root,reference),rel=path.relative(root,target);if(rel.startsWith('..')||path.isAbsolute(rel)||!(await stat(target).catch(()=>null))?.isFile())errors.push('validation-reference-missing:'+point.id+':'+reference);}
    for(const [name,field] of Object.entries(point.attributes)) {
      if(field.privacy==='enum'&&!field.values?.length)errors.push('enum-values-required:'+point.id+':'+name);
      if(field.privacy==='hashed'&&field.type!=='string')errors.push('hash-string-required:'+point.id+':'+name);
      if(field.privacy==='count'&&field.type!=='number')errors.push('count-number-required:'+point.id+':'+name);
    }
    catalog.push(point);
  }
  catalog.sort((a,b)=>a.id.localeCompare(b.id,'en'));
  if(errors.length)return {catalog,errors};
  const projection=Object.fromEntries(catalog.filter(p=>p.renderer&&!p.lifecycle.removed).flatMap(p=>expandNames(p).map(name=>[name,{id:p.id,capability:p.capability,module:p.module,essential:p.essential,attributes:p.attributes,measurements:p.measurements}])));
  const fields=new Map();
  for(const p of catalog)for(const [name,f]of Object.entries(p.measurements)) {
    const key=p.capability+':'+name+':'+f.unit;
    const row=fields.get(key)??{capability:p.capability,name,unit:f.unit,aliases:[],sourceCapabilities:[p.capability],required:false,pointIds:[],applicableWhen:f.missing};
    row.required ||= f.required;row.aliases=[...new Set([...row.aliases,...(f.aliases??[])])].sort();row.pointIds.push(p.id);fields.set(key,row);
  }
  // Wire required and report expected are different contracts. Never turn a
  // conditional event field into a removed coverage requirement.
  for(const row of fields.values()){row.eventRequired=row.required;row.required=false;}
  const expectations=JSON.parse(await readFile(path.join(base,'report-expectations.json'),'utf8'));
  const expectationKeys=new Set();
  if(expectations.schemaVersion!==1||!Array.isArray(expectations.fields))return {catalog,errors:[...errors,'report-expectations-schema']};
  if(expectations.reportPolicy&&(typeof expectations.reportPolicy.version!=='string'||!expectations.reportPolicy.version))return {catalog,errors:[...errors,'report-policy-version']};
  for(const expected of expectations.fields) {
    const key=expected.capability+':'+expected.name+':'+expected.unit;
    if(!/^D(0[1-9]|1[0-5])$/.test(expected.capability)||typeof expected.name!=='string'||typeof expected.required!=='boolean'||!Array.isArray(expected.aliases)||!expected.aliases.every(v=>typeof v==='string')||!Array.isArray(expected.sourceCapabilities)||!expected.sourceCapabilities.length||!expected.sourceCapabilities.every(v=>/^D(0[1-9]|1[0-5])$/.test(v))||typeof expected.applicableWhen!=='string'){
      errors.push('report-invalid-expectation:'+key);continue;
    }
    if(expectationKeys.has(key))errors.push('report-duplicate-expectation:'+key);expectationKeys.add(key);
    if(!wireUnits.includes(expected.unit)){errors.push('report-invalid-unit:'+expected.name);continue;}
    const inferred=catalog.flatMap(p=>expected.sourceCapabilities.includes(p.capability)?Object.entries(p.measurements).filter(([name,f])=>[expected.name,...expected.aliases].includes(name)&&f.unit===expected.unit).map(([field])=>({pointId:p.id,field})):[]);
    const candidates=expected.explicitBindings??(expected.ledgerSelector?[]:inferred);
    const bindings=Array.isArray(candidates)?candidates:[];
    if(expected.explicitBindings&&(!Array.isArray(candidates)||!bindings.length||bindings.some(b=>!b||!catalog.some(p=>p.id===b.pointId&&expected.sourceCapabilities.includes(p.capability)&&p.measurements[b.field]?.unit===expected.unit))))errors.push('report-invalid-explicit-binding:'+key);
    if(expected.ledgerSelector&&({'component-cpu-v1':'us','stage-bytes-v1':'bytes','sampler-intervals-v1':'ms'}[expected.ledgerSelector]!==expected.unit||expected.capability!=='D15'))errors.push('report-invalid-ledger-selector:'+key);
    if(expected.reportContract&&!['target-isolate-cppheap-v1','postmessage-request-v1','postmessage-response-v1'].includes(expected.reportContract))errors.push('report-invalid-contract:'+key);
    if(expected.policyStatus&&(!['active','deprecated-replaced','optional-deferred'].includes(expected.policyStatus)||expected.policyStatus!=='active'&&(expected.required||!expected.policyReason||!Array.isArray(expected.replacementRefs))))errors.push('report-invalid-policy-status:'+key);
    if(expected.replacementRefs?.some(ref=>!expectations.fields.some(f=>f.capability+':'+f.name===ref&&f.required)))errors.push('report-invalid-replacement:'+key);
    fields.set(expected.capability+':'+expected.name+':'+expected.unit,{...expected,reportExpectation:true,eventRequired:false,bindings,pointIds:[...new Set(bindings.map(b=>b.pointId))],expectationStatus:expected.ledgerSelector?'bound-to-component-ledger':bindings.length?'bound-to-catalog':'legacy-expectation-no-current-point'});
  }
  if(errors.length)return {catalog,errors};
  const outputs=new Map([
    ['catalog.ts',"// Generated by scripts/performance-catalog.mjs. Edit catalog/*.json.\nimport type { PerformancePointDefinition } from '../types.js';\nexport const performanceCatalog: readonly PerformancePointDefinition[] = "+json(catalog).trimEnd()+';\nexport type PerformancePointId = '+catalog.map(p=>JSON.stringify(p.id)).join(' | ')+';\nexport type { PerformanceEventName, PerformanceEventMap } from "./event-types.js";\n'],
    ['catalog.mjs','// Generated. Edit catalog/*.json.\nexport const performanceCatalog = '+json(catalog).trimEnd()+';\n'],
    ['renderer.ts','// Generated.\nexport const rendererPerformanceCatalog = '+json(projection).trimEnd()+' as const;\n'],
    ['renderer.mjs','// Generated.\nexport const rendererPerformanceCatalog = '+json(projection).trimEnd()+';\n'],
    ['report.mjs','// Generated.\nexport const collectionReportPolicy = '+json(expectations.reportPolicy??{version:'collection-v1-legacy-required-66'}).trimEnd()+';\nexport const collectionFieldDefinitions = '+json([...fields.values()]).trimEnd()+';\n'],
    ['report.json',json({schemaVersion:1,reportPolicy:expectations.reportPolicy??null,points:catalog,fields:[...fields.values()]})],
  ]);
  const fieldType=f=>(f.values?.length?f.values.map(v=>JSON.stringify(v)).join(' | '):f.type)+(f.nullable?' | null':'');
  outputs.set('event-types.ts','// Generated exact event/field wire types. Legacy wrappers remain string-based.\nimport type { PerformanceMeasurement } from "../../performanceObservation.js";\nexport interface PerformanceEventMap {\n'+catalog.flatMap(p=>expandNames(p).map(name=>
    JSON.stringify(name)+': { capability: '+JSON.stringify(p.capability)+'; attributes: { '+Object.entries(p.attributes).map(([k,f])=>JSON.stringify(k)+(f.required?'':'?')+': '+fieldType(f)).join('; ')+' }; measurements: '+(Object.keys(p.measurements).length?'('+Object.entries(p.measurements).map(([k,f])=>'Omit<PerformanceMeasurement,"name"|"unit"> & { name:'+JSON.stringify(k)+'; unit:'+JSON.stringify(f.unit)+' }').join(' | ')+')[]':'never[]')+' };')).join('\n')+'\n}\nexport type PerformanceEventName = keyof PerformanceEventMap;\n');
  for(const [name,sourceFile] of [['sdk','sdk.ts'],['config','config.ts'],['observation','../performanceObservation.ts']]) {
    const source=await readFile(path.join(base,sourceFile),'utf8');
    const output=ts.transpileModule(source,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ESNext},fileName:sourceFile}).outputText
      .replaceAll('../performanceObservation.js','./observation.mjs').replaceAll('./config.js','./config.mjs').replaceAll('./types.js','./types.mjs').replaceAll('./generated/catalog.js','./catalog.mjs');
    outputs.set(name+'.mjs','// Generated from pure shared TypeScript; plain Node runtime.\n'+output);
  }
  outputs.set('types.mjs','// Types only.\nexport {};\n');
  const recorder=await esbuild.build({stdin:{contents:'export {createPerformanceSdk,collectionEnabled,collectionMeasurement,pointNames} from "./sdk.ts";',resolveDir:base,sourcefile:'performance-recorder-entry.ts'},bundle:true,write:false,platform:'neutral',format:'iife',globalName:'collectionSdk',target:'es2022',minify:true,legalComments:'none',logLevel:'silent',plugins:[{
    name:'current-catalog',setup(build){
      build.onResolve({filter:/generated\/catalog\.[jt]s$/},()=>({path:'catalog.ts',namespace:'current-catalog'}));
      build.onLoad({filter:/.*/,namespace:'current-catalog'},()=>({contents:outputs.get('catalog.ts'),loader:'ts',resolveDir:base}));
    },
  }]});
  const recorderModule='// Generated pure SDK IIFE for isolated recorder; no runtime imports.\nexport const recorderSdkSource = '+JSON.stringify(recorder.outputFiles[0].text)+';\n';
  outputs.set('recorder-sdk.ts',recorderModule);outputs.set('recorder-sdk.mjs',recorderModule);
  if(!check)await mkdir(path.join(base,'generated'),{recursive:true});
  for(const [name,content]of outputs) {
    const target=path.join(base,'generated',name);
    if(check){if(await readFile(target,'utf8').catch(()=>null)!==content)errors.push('generated-drift:'+name);}
    else await writeFile(target,content);
  }
  let producers={findings:[],errors:[]};
  if(inventory){producers=await scanPerformanceProducers(root,catalog,expandNames);errors.push(...producers.errors);}
  return {catalog,outputs:[...outputs.keys()],producers,errors};
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  const check=process.argv.includes('--check');const result=await compileCatalog({check,inventory:check});
  console.log(JSON.stringify({points:result.catalog.length,producerSites:result.producers?.findings.length??0,errors:result.errors},null,2));
  if(result.errors.length)process.exitCode=1;
}
