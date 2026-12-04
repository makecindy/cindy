// Unit: real private capture ownership and publication; protects against stopping
// another Chromium trace or publishing timeout/partial evidence. Existing CPU
// capture tests do not exercise the memory-infra path. Minimal regressions are a
// busy lease, a mismatched native destination and one late start (fake time).
import {afterEach,expect,it,vi} from 'vitest';
import {mkdtemp,rm,writeFile,readFile} from 'node:fs/promises';
import path from 'node:path';import os from 'node:os';
vi.mock('electron',()=>({app:{getAppMetrics:()=>[]},contentTracing:{}}));
import {captureNativeMemory,type NativeMemoryPorts} from '../collection-native-memory';
import {acquireChromiumTrace,chromiumTraceBusy} from '../chromium-trace-owner';
afterEach(()=>vi.useRealTimers());
const identity={runId:'run',buildId:'build'};
const makePorts=():NativeMemoryPorts=>({
 tracing:{enableHeapProfiling:vi.fn(async()=>{}),startRecording:vi.fn(async()=>{}),getTraceBufferUsage:async()=>({percentage:0.2}),
  stopRecording:vi.fn(async file=>{await writeFile(file,'{"traceEvents":[]}');return file;})},
 processes:()=>[{pid:17,creationTime:1,role:'Browser'}],virtualMemory:async()=>({status:'collected',processes:[]}),wait:async()=>{},
});
it('seals a bounded private trace with identity and releases only its lease',async()=>{
 const directory=await mkdtemp(path.join(os.tmpdir(),'cindy-native-memory-'));
 try{const ports=makePorts();const result=await captureNativeMemory({directory,stage:'archived-idle',identity},ports);
  expect(result).toMatchObject({stage:'archived-idle',status:'collected',bufferFull:false,runId:'run',stableProcessIdentities:[{pid:17,creationTime:1,role:'Browser'}]});
  expect(result.sha256).toMatch(/^[a-f0-9]{64}$/);expect(JSON.parse(await readFile(result.file,'utf8'))).toEqual({traceEvents:[]});
  expect(chromiumTraceBusy()).toBe(false);expect(ports.tracing.stopRecording).toHaveBeenCalledTimes(1);
  const release=acquireChromiumTrace();try{await expect(captureNativeMemory({directory,stage:'baseline',identity},ports)).rejects.toThrow('busy');expect(chromiumTraceBusy()).toBe(true);}finally{release?.();}
 }finally{await rm(directory,{recursive:true,force:true});}
});
it('does not publish mismatched destinations or stale process identities',async()=>{
 const directory=await mkdtemp(path.join(os.tmpdir(),'cindy-native-memory-'));
 try{const ports=makePorts();ports.tracing.stopRecording=vi.fn(async()=>path.join(directory,'foreign.json'));
  await expect(captureNativeMemory({directory,stage:'baseline',identity},ports)).rejects.toThrow('path-mismatch');
  await expect(readFile(path.join(directory,'baseline','receipt.json'))).rejects.toMatchObject({code:'ENOENT'});
  expect(chromiumTraceBusy()).toBe(false);
  const next=makePorts();let n=0;next.processes=()=>[{pid:17,creationTime:++n,role:'Browser'}];
  const result=await captureNativeMemory({directory,stage:'loaded',identity},next);expect(result.stableProcessIdentities).toEqual([]);
 }finally{await rm(directory,{recursive:true,force:true});}
});
it('keeps the lease through a timed-out native start and seals no success receipt',async()=>{
 const directory=await mkdtemp(path.join(os.tmpdir(),'cindy-native-memory-'));
 let finish!:()=>void;let began!:()=>void;
 const ready=new Promise<void>(r=>began=r),ports=makePorts();ports.tracing.startRecording=()=>{began();return new Promise<void>(r=>finish=r);};
 vi.useFakeTimers();
 try{const job=captureNativeMemory({directory,stage:'left-idle',identity},ports);const failed=expect(job).rejects.toThrow('deadline');
  await ready;await vi.advanceTimersByTimeAsync(15001);await failed;expect(chromiumTraceBusy()).toBe(true);
  finish();await vi.waitFor(()=>expect(chromiumTraceBusy()).toBe(false));
  expect(ports.tracing.stopRecording).toHaveBeenCalledTimes(1);
  await expect(readFile(path.join(directory,'left-idle','receipt.json'))).rejects.toMatchObject({code:'ENOENT'});
 }finally{vi.useRealTimers();await rm(directory,{recursive:true,force:true});}
});
