import test from 'node:test';import assert from 'node:assert/strict';
import {analyzeNativeMemory,compareNativeMemory,dumpScalar} from './native-memory-analysis.mjs';
const attr=value=>({type:'scalar',units:'bytes',value});
// Unit protocol fixture: Chromium splits totals, allocator nodes and global edges
// across events. This protects hex units, no parent/child double-count, shared
// ownership and PID-generation matching; it is not a performance measurement.
const trace=(size='10')=>({traceEvents:[
 {ph:'M',name:'process_name',pid:7,args:{name:'GPU Process'}},
 {ph:'v',pid:7,id:'0x1',ts:1,args:{dumps:{level_of_detail:'detailed',process_totals:{private_footprint_bytes:'100'}}}},
 {ph:'v',pid:7,id:'0x1',ts:2,args:{dumps:{level_of_detail:'detailed',allocators:{gpu:{guid:'1',attrs:{size:attr(size),effective_size:attr('8')}},'gpu/image':{guid:'2',attrs:{size:attr('8')}}},allocators_graph:[{type:'ownership',source:'2',target:'3',importance:2}]}}},
 {ph:'v',pid:9,id:'0x1',ts:2,args:{dumps:{allocators:{'shared_memory':{guid:'3',attrs:{size:attr('8')}}}}}},
]});
const receipt={stage:'baseline',bufferFull:false,stableProcessIdentities:[{pid:7,creationTime:10,role:'GPU'}]};
test('preserves split allocator graph with explicit units and no inferred zero or disjoint total',()=>{
 const value=analyzeNativeMemory(trace(),{receipt}),p=value.snapshots[0].processes[0];
 assert.equal(value.dumpCount,1);assert.equal(p.privateFootprintBytes,256);assert.equal(p.roots[0].sizeBytes,16);
 assert.equal(p.roots.length,1);assert.equal(p.allocators.length,2);assert.equal(p.allocators[1].effectiveBytes,null);
 assert.deepEqual(value.snapshots[0].ownershipEdges[0].targetOwners,[{pid:9,name:'shared_memory'}]);
 assert.equal(p.unreconciled.privateMinusReportedRootEffectiveBytes,248);assert.equal(value.coverage.gpuAllocatorDumps,true);
 assert.equal(dumpScalar(attr('invalid')),null);assert.equal(dumpScalar({...attr('10'),units:'objects'}),null);
 assert.equal(analyzeNativeMemory({traceEvents:[]},{receipt}).coverage.complete,false);
});
test('phase deltas require exact process generation and do not sum allocator ancestry',()=>{
 const before=analyzeNativeMemory(trace(),{receipt}),after=analyzeNativeMemory(trace('30'),{receipt:{...receipt,stage:'archived-idle'}});
 assert.equal(compareNativeMemory(before,after)[0].categories[0].sizeDelta,32);
 const reused=analyzeNativeMemory(trace('30'),{receipt:{...receipt,stableProcessIdentities:[{pid:7,creationTime:11}]}});
 assert.equal(compareNativeMemory(before,reused)[0].status,'unmatched-generation');assert.equal(compareNativeMemory(before,reused)[0].categories[0].sizeDelta,null);
});
test('native sample packets have a distinct ID space and missing virtual evidence stays incomplete',()=>{
 const value=trace();value.traceEvents.unshift({ph:'v',pid:7,id:'0x1',ts:0,args:{dumps:{
  allocators:{malloc:{guid:'999',attrs:{size:attr('99')}}},
  heaps_v2:{allocators:{malloc:{sizes:[100000],counts:[4],nodes:[2],types:[0]}}},process_mmaps:{vm_regions:[]}}}});
 const result=analyzeNativeMemory(value,{receipt});
 assert.equal(result.nativeProfiles.length,1);assert.equal(result.snapshots[0].processes[0].roots[0].name,'gpu');
 assert.equal(result.coverage.nativeHeapSampling,true);assert.equal(result.coverage.virtualMemoryComplete,false);assert.equal(result.coverage.complete,false);
});
