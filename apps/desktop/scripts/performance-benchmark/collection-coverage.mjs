import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { scenes } from './suite-scenes.mjs';
const read=async file=>JSON.parse((await readFile(file,'utf8')).replace(/^\uFEFF/,''));

/** Register all trigger requirements; execution success does not assert trigger success. */
export async function collectionCoverage({groupResults={},triggerReceipts=[],indexes=[]}={}) {
  const registry=await read(new URL('./collection-scenarios.json',import.meta.url));
  const definitions=await read(new URL('./collection-capabilities.json',import.meta.url));
  return {schemaVersion:'collection-coverage-v1',generatedUtc:new Date().toISOString(),
    tasks:definitions.tasks.map(task=>({...task,implementation:groupResults[task.owner]?.tasks?.[task.id]??
      (Array.isArray(groupResults[task.owner]?.coverage)?groupResults[task.owner].coverage.filter(c=>c.id===task.id||c.tasks?.includes(task.id)):'see-group-result; no task completion inferred')})),
    existingScenes:scenes.map(s=>s.id),existingSceneCount:scenes.length,
    issues:registry.issues.map(issue=>({...issue,receipts:triggerReceipts.filter(r=>r.issue===issue.issue),
      triggerStatus:triggerReceipts.some(r=>r.issue===issue.issue&&r.triggered===true&&r.evidence)?'verified':'not-verified'})),
    capabilities:definitions.capabilities.map(definition=>({ ...definition,
      implementation:Array.isArray(groupResults[definition.owner]?.coverage)?groupResults[definition.owner].coverage.filter(c=>c.id===definition.id):groupResults[definition.owner]?.implementedCapabilities??[],
      contributors:Object.entries(groupResults).flatMap(([group,result])=>Array.isArray(result.coverage)?result.coverage.filter(c=>c.id===definition.id).map(coverage=>({group,...coverage})):[]),
      validation:groupResults[definition.owner]?.validation??[],
      unverified:groupResults[definition.owner]?.unverified??['group result not delivered'],
      evidence:indexes.flatMap(index=>index.capabilities.filter(c=>c.capability===definition.id&&c.records).map(c=>({runId:index.runId,evidenceScope:index.evidenceScope??null,...c}))),
    })),groups:groupResults,
    boundaries:['No alarm/threshold/health verdict','Fixture, real path, packaged build and device proof remain separate','A successful scenario is not an issue trigger receipt']};
}
if(process.argv[1]&&import.meta.url===pathToFileURL(path.resolve(process.argv[1])).href){
  const [coord,out]=process.argv.slice(2);if(!coord||!out)throw Error('Usage: collection-coverage.mjs COORDINATION_DIRECTORY OUTPUT');
  const groupResults={};for(const g of ['A','B','C'])try{groupResults[g]=await read(path.join(coord,g+'-result.json'));}catch{try{groupResults[g]=await read(path.join(coord,g+'-status.json'));}catch{}}
  await writeFile(out,JSON.stringify(await collectionCoverage({groupResults}),null,2)+'\n');
}
