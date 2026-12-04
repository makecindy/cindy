import {randomUUID} from 'node:crypto';
export const WORKLOAD_SCHEMA='cindy-workload-v1';
export const productOutcomes=['success','failure','cancelled','not_triggered','unknown'];
export const observationStatuses=['collected','disabled','unsupported','missing','partial'];
export function actionReceipt(value,{runId,journeyId,window}={}){
 if(!value||typeof value!=='object'||!productOutcomes.includes(value.productOutcome))throw Error('Invalid workload productOutcome');
 if(!Number.isInteger(value.activityCount)||value.activityCount<0)throw Error('Invalid workload activityCount');
 if(![true,false,null].includes(value.triggerObserved))throw Error('Invalid workload triggerObserved');
 if(typeof value.kind!=='string'||!value.kind.length||value.kind.length>96)throw Error('Invalid workload action kind');
 const id=value.driverActionId??randomUUID();if(typeof id!=='string'||!id.length||id.length>160)throw Error('Invalid driverActionId');
 const identity=value.identity??{};
 return {...value,schemaVersion:WORKLOAD_SCHEMA,driverActionId:id,journeyId,window,
  identity:{runId:identity.runId??runId,operationId:identity.operationId??null,attemptId:identity.attemptId??null,processInstanceId:identity.processInstanceId??null,missingReason:identity.missingReason??null},
  evidenceRefs:value.evidenceRefs??[],identityEvidence:value.identityEvidence??[],observations:value.observations??[],lifecycle:value.lifecycle??[],
  terminal:value.terminal??{confirmed:false,outcome:'unknown',evidenceRefs:[]},tier:value.tier??'fixture'};
}
const safeReasons=new Set(['action-ledger-budget','action-byte-budget','ledger-byte-budget','budget-exhausted','total-work-budget-exhausted','output-budget-exhausted','driver-file-budget','workload-reference-budget']);
export function safeWorkloadReason(error){return safeReasons.has(error?.message)?error.message:error?.code==='ABORT_ERR'?'budget-or-cancellation':error?.code??'driver-failed';}
export function workloadGap(kind,detail={}){return {kind,...detail,classification:'workloadOrCollectionGap',experimentRequest:null};}

/** Store each exact evidence reference once per action. No sampling, truncation or ID rewriting. */
export function encodeActionReferences(action){
 const table=[],ids=new Map();let occurrences=0;
 function visit(value,key){
  if(Array.isArray(value)&&['evidenceRefs','identityEvidence'].includes(key))return value.map(ref=>{
   if(++occurrences>100000)throw Error('workload-reference-budget');
   const signature=JSON.stringify(ref);let id=ids.get(signature);
   if(id===undefined){id=table.length;ids.set(signature,id);table.push(ref);}return {reference:id};
  });
  if(Array.isArray(value))return value.map(v=>visit(v,''));
  if(value&&typeof value==='object')return Object.fromEntries(Object.entries(value).map(([k,v])=>[k,visit(v,k)]));
  return value;
 }
 return {...visit(action,''),referenceEncoding:'interned-v1',referenceTable:table};
}
export function decodeActionReferences(action){
 if(!action.referenceEncoding)return action;
 if(action.referenceEncoding!=='interned-v1'||!Array.isArray(action.referenceTable)||action.referenceTable.length>100000)throw Error('invalid-action-reference-table');
 function visit(value,key){
  if(Array.isArray(value)&&['evidenceRefs','identityEvidence'].includes(key))return value.map(item=>{if(!Number.isSafeInteger(item.reference)||item.reference<0||item.reference>=action.referenceTable.length)throw Error('invalid-action-reference-index');return action.referenceTable[item.reference];});
  if(Array.isArray(value))return value.map(v=>visit(v,''));
  if(value&&typeof value==='object')return Object.fromEntries(Object.entries(value).filter(([k])=>!['referenceTable','referenceEncoding'].includes(k)).map(([k,v])=>[k,visit(v,k)]));
  return value;
 }return visit(action,'');
}
