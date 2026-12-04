// Test value: production environment resolution gates scoring on observed facts.
// Bug: one valid observation masked another incomplete observation; declared facts
// could substitute for missing collection. Existing exporter tests cover legacy
// projection, not this new resolver's hostile/mixed environment input matrix.
// Minimal failure: two runtime observations, one missing Electron version.
// Tier: unit; pure in-memory records, no app, sockets, child process or real waits.
// Measured runtime: node --test this file completes below 1 second locally.
import assert from 'node:assert/strict';
import test from 'node:test';
import {resolveJourneyEnvironment} from './journey-score-environment.mjs';

const renderer=()=>({schemaVersion:1,source:'observed-renderer',runtime:{electron:'40.0.0',chromium:'144.0.0.0'},viewport:{width:1280,height:800,deviceScaleFactor:1},visibility:'visible'});
const host=()=>({schemaVersion:1,platform:'win32',arch:'x64',hardware:{cpuModels:['fixture-cpu'],logicalCpus:8,totalMemoryBytes:16*1024**3},backgroundObservation:{source:'host-run-start',controlled:false,freeMemoryBytes:8*1024**3,loadAverage:[0,0,0]},driverRuntime:{node:'22.23.1'}});
const resolve=(observations=[renderer()],environment={},hostEnvironment=host())=>resolveJourneyEnvironment({state:{hostEnvironment},config:{environment},observations});
const hasGate=(result,id,status)=>result.gates.some(g=>g.id==='environment.'+id&&g.status===status);

test('mixed valid and incomplete renderer facts cannot silently become comparable',()=>{
 for(const [field,bad]of [['runtime',{chromium:'144.0.0.0'}],['viewport',{width:0,height:800,deviceScaleFactor:1}],['visibility',null]]){
  const incomplete=renderer();incomplete[field]=bad;
  const result=resolve([renderer(),incomplete]);
  assert.ok(hasGate(result,field,'unknown'),field);
 }
});

test('absent or unsupported renderer records remain incomplete even beside a valid record',()=>{
 for(const missing of [null,{...renderer(),schemaVersion:2},{...renderer(),source:'declared'}]){
  assert.ok(hasGate(resolve([renderer(),missing]),'renderer','unknown'));
 }
 assert.ok(hasGate(resolve([]),'runtime','unknown'));
 assert.ok(hasGate(resolve([{...renderer(),runtime:{electron:'',chromium:'144.0.0.0'}}]),'runtime','unknown'));
});

test('actual runtime and viewport changes and conflicting declarations fail comparability',()=>{
 for(const [field,other]of [['runtime',{electron:'41.0.0',chromium:'144.0.0.0'}],['viewport',{width:1200,height:800,deviceScaleFactor:1}],['visibility','hidden']]){
  assert.ok(hasGate(resolve([renderer(),{...renderer(),[field]:other}]),field,'failed'));
  assert.ok(hasGate(resolve([renderer()],{[field]:other}),field,'failed'));
 }
 assert.ok(hasGate(resolve([renderer()],{platform:'darwin'}),'platform','failed'));
 assert.ok(hasGate(resolve([renderer()],{hardware:{...host().hardware,logicalCpus:4}}),'hardware','failed'));
});

test('unknown declarations permit actual observations, with uncontrolled background stated honestly',()=>{
 const result=resolve([renderer(),renderer()],{visibility:'unknown',runtime:null,backgroundLoad:'unknown'});
 assert.deepEqual(result.gates,[]);
 assert.deepEqual(result.runtime,renderer().runtime);
 assert.deepEqual(result.hardware,host().hardware);
 assert.equal(result.backgroundLoad,'observed-host-uncontrolled');
 assert.equal(result.hostObservation.controlled,false);
 assert.ok(hasGate(resolve([renderer()],{backgroundLoad:'idle-clean-machine'}),'backgroundLoad','unknown'));
});

test('host declarations cannot replace missing or malformed actual hardware and identity',()=>{
 const declared={platform:'win32',arch:'x64',hardware:host().hardware};
 const missing=resolve([renderer()],declared,{});
 for(const field of ['platform','arch','hardware']){
  assert.equal(missing[field],null);
  assert.ok(hasGate(missing,field,'unknown'));
 }
 for(const hardware of [{...host().hardware,logicalCpus:0},{...host().hardware,totalMemoryBytes:NaN},{...host().hardware,cpuModels:[]}]){
  const result=resolve([renderer()],{}, {...host(),hardware});
  assert.equal(result.hardware,null);
  assert.ok(hasGate(result,'hardware','unknown'));
 }
});
