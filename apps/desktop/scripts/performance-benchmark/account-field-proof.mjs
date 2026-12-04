import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile,realpath,writeFile} from 'node:fs/promises';
import path from 'node:path';
import {isDeepStrictEqual} from 'node:util';
import {definitions} from './report-catalog.mjs';
import {relatedExperienceIds} from './real-usage/experience-plan.mjs';
import {accountExperience} from './real-usage/experience-report.mjs';

// The account reporter already binds accepted native/UI turns and matches
// host MCP spans to the corresponding service process, peer and JSON-RPC ID.
// Publish only catalog fields with compatible physical boundaries and units.
const acceptedFields = new Set(['A3.list','A3.initializeList','D1.rpc','D1.toolService',
  'F4.nativeBytes','F4.deltaBytes','F4.databaseBytes','F4.walBytes','F4.shmBytes']);
const name = 'account-physical-fields.json';
const hash = bytes => createHash('sha256').update(bytes).digest('hex');

async function readAccountEvidence(directory, runId, sceneId, engine) {
  const dir = await realpath(directory), bytes = await readFile(path.join(dir,'receipt.json'));
  const receipt = JSON.parse(bytes);
  assert.equal(receipt.runId,runId);
  assert.equal(receipt.sceneId,sceneId);
  assert(relatedExperienceIds(sceneId,engine).length > 0);
  const names = new Set(), artifacts = [];
  for (const source of receipt.sources) {
    assert(typeof source.file === 'string' && /^[\w.-]+\.json$/.test(source.file) &&
      !names.has(source.file) && /^[0-9a-f]{64}$/.test(source.sha256), 'Invalid account source');
    names.add(source.file);
    // accountExperience reopens the matching members and verifies their bytes
    // before inspecting any payload. Preserve paths relative to the scene.
    artifacts.push({file:source.file,name:source.file,sha256:source.sha256,
      expectedSha256:source.sha256,status:'registered'});
  }
  const spec = {id:sceneId,accountRun:true,accountVariant:{engine},experienceIds:relatedExperienceIds(sceneId,engine)};
  const run = {runId,scenarios:[{id:sceneId}]};
  const facts = {scenarios:[{id:sceneId,deliveries:[{artifacts}]}]};
  const units = new Map([...definitions].map(([id,d])=>[id,d.unit]));
  const batch = await accountExperience(dir,run,{scenes:[spec]},facts,[],units);
  assert(batch.attempts.some(a=>a.accepted && a.scene === sceneId), 'Account measurement lacks an accepted native/UI turn');
  const sources = new Map(artifacts.map(s => [s.file,s.sha256]));
  return {dir,bytes,batch,sources};
}

export async function verifiedReplyFiles(directory,runId) {
  const sceneId='package-reply';
  const {dir,batch,sources}=await readAccountEvidence(directory,runId,sceneId,'pi');
  const read = async name=>{
    assert(sources.has(name),'Unregistered account evidence');
    const bytes=await readFile(path.join(dir,name));
    assert.equal(hash(bytes),sources.get(name),'Account evidence changed');
    return JSON.parse(bytes);
  };
  const accepted=await read('accepted.json'), ui=await read(accepted.uiReceipt), trace=await read('task-otel.json');
  const [attempt]=batch.attempts, result=ui.result;
  assert(batch.attempts.length===1 && attempt.accepted && attempt.runId===runId && attempt.scene===sceneId &&
    attempt.engine==='pi' && attempt.attemptId===accepted.attemptId && accepted.terminal==='success' &&
    attempt.trace?.sha256===sources.get('task-otel.json') && accepted.reportId===trace.reportId,'Reply graph identity mismatch');
  assert(result.submitted===true && result.visibleAtDom===true && result.inViewport===true &&
    Number.isFinite(result.submitToMarkerDomMs) && result.submitToMarkerDomMs>=0 &&
    result.submitToMarkerDomMs===accepted.firstDomMs && Number.isFinite(result.terminalAt) && Number.isFinite(result.click) &&
    result.terminalAt>=result.click && result.terminalAt-result.click===accepted.submitToTerminalMs,'Reply UI clock mismatch');
  return {accepted:sources.get('accepted.json'),trace:sources.get('task-otel.json')};
}

export async function projectAccountFields(directory, runId, sceneId, engine) {
  const {dir,bytes,batch,sources}=await readAccountEvidence(directory,runId,sceneId,engine);
  const measured = new Map();
  for (const row of batch.fieldRows) for (const field of row.fields) {
    if (!acceptedFields.has(field.key) || field.unit !== definitions.get(field.key).unit) continue;
    for (const sample of field.samples) {
      if (!Number.isFinite(sample.value) || sample.value < 0 || sample.externalInputs?.length) continue;
      const file = path.relative(dir,sample.file).replaceAll('\\','/');
      assert(sources.get(file) === sample.sha256 && typeof sample.pointer === 'string');
      const evidence = {file,sha256:sample.sha256,pointer:sample.pointer,inputs:sample.inputs??[]};
      const entry = {id:field.key,unit:field.unit,value:sample.value,sample:sample.sample,
        formula:sample.formula??null,evidence};
      const key = JSON.stringify([field.key,sample.sha256,sample.pointer]);
      const previous = measured.get(key);
      if (previous) assert.equal(previous.value,entry.value,'Conflicting measures for the same source endpoint');
      else measured.set(key,entry);
    }
  }
  return {schema:'cindy-account-physical-fields-v1',runId,sceneId,engine,receiptSha256:hash(bytes),fields:[...measured.values()]};
}

export async function addAccountFieldReceipt(result,directory,runId,scene) {
  if (result.acceptance?.kind !== 'cindy-account-experience-v1' ||
    !['tool','growth'].includes(scene.accountVariant.task)) return result;
  const data = await projectAccountFields(directory,runId,scene.id,scene.accountVariant.engine);
  if (!data.fields.length) return result;
  const file = path.join(directory,name);
  await writeFile(file,JSON.stringify(data,null,2)+'\n',{flag:'wx'});
  return {...result,files:[...result.files,{file}]};
}

export async function accountFieldProof(raw,file,expected) {
  if (raw?.schema !== 'cindy-account-physical-fields-v1') return null;
  assert(path.basename(file) === name && expected?.runId === raw.runId &&
    expected?.sceneId === raw.sceneId, 'Account field identity mismatch');
  const rebuilt = await projectAccountFields(path.dirname(file),raw.runId,raw.sceneId,raw.engine);
  assert(isDeepStrictEqual(rebuilt,raw), 'Account field source or derivation changed');
  return {verifiedAccountFields:true};
}
