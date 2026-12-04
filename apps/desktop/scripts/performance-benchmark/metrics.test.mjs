import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { summarizeReport, summarizeHeadlessReport, validateManifest } from './metrics.mjs';
import { analyze, readBoundedJson } from './analyze.mjs';
import { summarizeCompanionReport } from './companion-metrics.mjs';
const manifest={scenario:'open',workloadId:'fixed-1',scope:'local-desktop',cacheState:'warm',platform:'win32',arch:'x64',runtimeVersion:'node22',hardwareId:'machine-a',revision:'abc123',viewport:{width:1200,height:800}};
const source={sha256:'a'.repeat(64)};
const report=()=>({version:1,mode:'performance',platform:'win32',arch:'x64',scope:'local-desktop',startedAt:1000,durationMs:5000,partial:false,droppedEvents:0,events:[{at:1000,kind:'visibility',label:'visible',durationMs:0}],samples:[]});
const sample=(at,processes)=>({at,loopDelayMs:2,processes});
const proc=(pid,cpu,memoryKB,type='Tab')=>({pid,cpu,memoryKB,type});

// 测试价值：M2 离屏 CPU 只统计完全落在操作窗内、同一进程的区间。
// M1 的整段进程汇总无法检验边界裁切。最小反例为跨操作起点或 PID 复用的采样区间。
// 纯数值输入直接走生产摘要入口，属于 unit。
test('companion CPU excludes boundary overlap, reused process identity, and missing counters', () => {
  const config = { ...manifest, scenario: 'companion-open', scope: 'offscreen-electron-companion', runtimeVersion: '41.0.0' };
  const raw = {
    kind: 'cindy-companion-electron-report', version: 1, scenario: config.scenario,
    platform: config.platform, arch: config.arch, viewport: config.viewport, runtimeVersion: config.runtimeVersion,
    hidden: true, offscreen: true, documentVisible: true, networkBlockedRequests: 0,
    startEpochMs: 1000, durationMs: 250, phases: [{ name: 'action', startMs: 0, endMs: 250 }],
    operationDurationsMs: [250], frameIntervalsMs: [], longTaskDurationsMs: [], domNodeCounts: [30],
    processSamples: [
      [950, 0, 1, null], [1050, 1, 1, null], [1150, 1.05, 1, null],
      [1230, 2, 2, null], [1270, 2.25, 2, null],
    ].map(([atEpochMs, cpuSeconds, createdAt, rendererCpu]) => ({
      atEpochMs, collectionMs: 1,
      processes: [
        { role: 'main', pid: 5, createdAt, cpuSeconds, workingSetKB: 3072 },
        { role: 'renderer', pid: 6, createdAt: 1, cpuSeconds: rendererCpu, workingSetKB: 1024 },
      ],
    })),
  };
  const summary = summarizeCompanionReport(raw, config, source);
  assert.equal(summary.quality.eligible, true);
  assert.equal(summary.metrics['companion.cpu.main.corePercent'].count, 1);
  assert.ok(Math.abs(summary.metrics['companion.cpu.main.corePercent'].median - 50) < 1e-9);
  assert.equal(summary.metrics['companion.cpu.renderer.corePercent'].unavailable, 'no-complete-in-action-interval');
  assert.equal(summary.metrics['companion.memory.renderer.workingSetMiB'].count, 3);
  assert.equal(summarizeCompanionReport({ ...raw, hidden: false }, config, source).quality.eligible, false);
});
test('stream DOM commit latency counts every emitted increment without calling it paint latency', () => {
  const config = { ...manifest, scenario: 'companion-stream', scope: 'offscreen-electron-companion', runtimeVersion: '41.0.0' };
  const raw = {
    kind: 'cindy-companion-electron-report', version: 1, scenario: 'companion-stream',
    platform: config.platform, arch: config.arch, viewport: config.viewport, runtimeVersion: config.runtimeVersion,
    hidden: true, offscreen: true, documentVisible: true, networkBlockedRequests: 0,
    startEpochMs: 1000, durationMs: 100, phases: [
      { name: 'action', startMs: 0, endMs: 100 },
      { name: 'first-increment', startMs: 0, endMs: 20 },
    ],
    workload: { increments: 3 }, streamDomCommitLatencyMs: [4, 8, 9], streamDomCommitBatchCount: 2,
    operationDurationsMs: [100], frameIntervalsMs: [16], longTaskDurationsMs: [], domNodeCounts: [30],
    processSamples: [{ atEpochMs: 1050, collectionMs: 1, processes: [
      { role: 'main', pid: 5, createdAt: 1, cpuSeconds: 1, workingSetKB: 1024 },
      { role: 'renderer', pid: 6, createdAt: 1, cpuSeconds: 1, workingSetKB: 1024 },
    ] }],
  };
  const result = summarizeCompanionReport(raw, config, source);
  assert.equal(result.metrics['companion.streamDomCommitLatencyMs'].count, 3);
  assert.equal(result.metrics['companion.streamDomCommitLatencyMs'].median, 8);
  assert.equal(result.metrics['companion.streamDomCommitBatchCount'].median, 2);
  assert.throws(() => summarizeCompanionReport({ ...raw, streamDomCommitLatencyMs: [4, 8] }, config, source));
  assert.throws(() => summarizeCompanionReport({ ...raw, streamDomCommitBatchCount: 4 }, config, source));
  assert.equal(summarizeCompanionReport({ ...raw, streamDomCommitLatencyMs: undefined, streamDomCommitBatchCount: undefined }, config, source).metrics['companion.streamDomCommitLatencyMs'], undefined);
});
test('sum simultaneous process types before distributions and do not concatenate PID growth',()=>{
 const raw=report();raw.samples=[sample(1000,[proc(1,10,1024),proc(2,20,2048)]),sample(2000,[proc(1,30,3072),proc(2,10,1024)]),sample(3000,[proc(3,50,4096)])];
 const s=summarizeReport(raw,manifest,source);
 assert.deepEqual(s.metrics['cpu.renderer.percent'],{unit:'percent',count:3,median:40,p95:50,max:50});
 assert.equal(s.metrics['memory.renderer.MiB'].median,4);
 assert.deepEqual(s.metrics['memory.renderer.pidGrowthMiB'],{unit:'MiB',count:2,median:.5,p95:2,max:2});
 assert.equal(s.quality.eligible,true);
});
test('single timestamp PID and task-chain resources remain unavailable',()=>{
 const raw=report();raw.samples=[sample(1000,[proc(1,1,1024)]),sample(1000,[proc(1,1,2048)])];
 assert.equal(summarizeReport(raw,manifest,source).metrics['memory.renderer.pidGrowthMiB'].count,0);
 raw.mode='task-chain';const s=summarizeReport(raw,manifest,source);
 assert.deepEqual(s.metrics['cpu.renderer.percent'],{unit:'percent',count:0,unavailable:'disabled-task-chain-mode'});
});
test('invalid process numbers do not silently undercount one sample total',()=>{
 const raw=report();raw.samples=[sample(1000,[proc(1,5,1000),proc(2,NaN,Infinity)])];
 const s=summarizeReport(raw,manifest,source);
 assert.equal(s.metrics['cpu.renderer.percent'].count,0);assert.equal(s.metrics['memory.renderer.MiB'].count,0);
 assert.equal(s.quality.eligible,false);assert.ok(s.quality.reasons.includes('invalid-resource-data'));
});
test('partial and background and unverified visibility exclude strong comparison',()=>{
 for(const label of ['hidden','blurred','minimized']){const r=report();r.events.push({kind:'visibility',at:1200,label,durationMs:0});assert.ok(summarizeReport(r,manifest,source).quality.reasons.includes('background-observed'));}
 const r=report();r.events=[];r.partial=true;r.coverage={resources:{status:'partial'}};
 const s=summarizeReport(r,manifest,source);assert.equal(s.quality.eligible,false);assert.ok(s.quality.reasons.includes('foreground-unverified'));
});
test('fixed labels only and no report text/profile/path enters summary',()=>{
 const r=report();r.secret='C:/private/user';r.events.push({kind:'operation',at:1200,label:'private-title',durationMs:3},{kind:'operation',at:1200,label:'composer.submit.prepare',durationMs:9});
 const s=summarizeReport(r,{...manifest,privateText:'secret'},source);
 assert.equal(s.metrics['operation.durationMs'].median,9);assert.ok(!JSON.stringify(s).includes('private'));
 assert.throws(()=>validateManifest({...manifest,hardwareId:'C:/private/user'}));
});
test('headless metrics remain separately scoped with heap units and invalid visibility',()=>{
 const r={kind:'cindy-headless-performance-report',version:1,partial:false,documentVisible:true,longTaskSupported:true,durationMs:100,errors:0,networkBlockedRequests:0,operationDurationsMs:[9,11],longTaskDurationsMs:[],frameIntervalsMs:[16],domNodeCounts:[20],heapSamples:[{at:0,usedJSHeapSize:2097152},{at:5,usedJSHeapSize:1048576}]};
 const s=summarizeHeadlessReport(r,{...manifest,scope:'fixture-renderer'},source);
 assert.equal(s.source.mode,'headless-fixture');assert.equal(s.metrics['headless.heapGrowthMiB'].median,-1);assert.equal(s.metrics['headless.longTaskMs'].count,0);assert.equal(s.quality.eligible,true);
 assert.equal(summarizeHeadlessReport({...r,documentVisible:false},manifest,source).quality.eligible,false);
});
test('CLI production entry writes new outputs, refuses overwrite and limits input',async()=>{
 const dir=await mkdtemp(path.join(os.tmpdir(),'cindy-benchmark-test-'));
 try {const r=path.join(dir,'report.json'),m=path.join(dir,'manifest.json'),out=path.join(dir,'output');
 await writeFile(r,JSON.stringify(report()));await writeFile(m,JSON.stringify(manifest));
 const s=await analyze({report:r,manifest:m,out});assert.equal(JSON.parse(await readFile(path.join(out,'summary.json'),'utf8')).source.sha256,s.source.sha256);
 await assert.rejects(analyze({report:r,manifest:m,out}));await assert.rejects(readBoundedJson(r,4));
 }finally{await rm(dir,{recursive:true,force:true});}
});

test('unrecorded conditions cannot qualify even when numeric samples exist',()=>{
 const r=report();r.samples=[sample(1000,[proc(1,1,1024)])];
 const s=summarizeReport(r,{...manifest,runtimeVersion:'unrecorded',hardwareId:'unknown'},source);
 assert.equal(s.quality.eligible,false);assert.ok(s.quality.reasons.includes('manifest-unknown:runtimeVersion'));
});

test('unrecognized process labels cannot access object prototype properties',()=>{
 const r=report();r.samples=[sample(1000,[proc(1,1,1024,'__proto__'),proc(2,2,1024,'toString')])];
 const s=summarizeReport(r,manifest,source);assert.equal(s.metrics['cpu.other.percent'].count,0);
 assert.ok(s.quality.reasons.includes('unclassified-process-type'));
 assert.ok(!JSON.stringify(s).includes('__proto__'));
});

test('unrecorded viewport is explicit null and cannot qualify for comparison',()=>{
 const r=report();r.samples=[sample(1000,[proc(1,1,1024)])];
 for(const viewport of [null,{width:null,height:null}]){
  const s=summarizeReport(r,{...manifest,viewport},source);
  assert.equal(s.manifest.viewport,null);assert.equal(s.quality.eligible,false);
  assert.ok(s.quality.reasons.includes('viewport-unrecorded'));
 }
 assert.throws(()=>validateManifest({...manifest,viewport:{width:null,height:800}}));
});
test('task-chain resource disablement alone does not invalidate available operation metrics',()=>{
 const r=report();r.mode='task-chain';r.coverage={resources:{status:'disabled',reason:'task-chain-mode'}};
 r.events.push({kind:'operation',at:1200,label:'composer.submit.prepare',durationMs:9});
 const s=summarizeReport(r,manifest,source);
 assert.equal(s.metrics['main.loopDelayMs'].unavailable,'disabled-task-chain-mode');
 assert.equal(s.metrics['operation.durationMs'].median,9);assert.equal(s.quality.eligible,true);
});

test('known source platform, architecture and scope cannot be overridden by manifest',()=>{
 const r=report();r.samples=[sample(1000,[proc(1,1,1024)])];
 for(const key of ['platform','arch','scope']) {
  const s=summarizeReport(r,{...manifest,[key]:'different'},source);
  assert.equal(s.quality.eligible,false);assert.ok(s.quality.reasons.includes(`source-manifest-${key}-mismatch`));
 }
 const missing={...r};delete missing.platform;
 assert.ok(summarizeReport(missing,manifest,source).quality.reasons.includes('source-platform-unrecorded'));
});
test('headless distinguishes unsupported unknown and observed-empty longtask probes',()=>{
 const r={kind:'cindy-headless-performance-report',version:1,partial:false,documentVisible:true,durationMs:100,errors:0,networkBlockedRequests:0,operationDurationsMs:[9],longTaskDurationsMs:[],frameIntervalsMs:[16],domNodeCounts:[20],heapSamples:[]};
 const m={...manifest,scope:'fixture-renderer'};
 for(const [support,reason] of [[false,'long-task-probe-unsupported'],[undefined,'long-task-probe-support-unknown'],[true,'supported-no-long-task-events']]){
  const s=summarizeHeadlessReport({...r,longTaskSupported:support},m,source);
  assert.deepEqual(s.metrics['headless.longTaskMs'],{unit:'ms',count:0,unavailable:reason});
 }
 assert.equal(summarizeHeadlessReport(r,manifest,source).quality.eligible,false);
 const broken=summarizeHeadlessReport({...r,frameIntervalsMs:'invalid'},m,source);
 assert.equal(broken.quality.eligible,false);assert.equal(broken.metrics['headless.frameIntervalMs'].unavailable,'probe-data-missing-or-invalid');
});
