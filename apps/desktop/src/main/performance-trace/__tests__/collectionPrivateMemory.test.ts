// Unit tier: production phase coordinator, fake FS/V8 only. Protects the previous
// early-final-snapshot bug plus opt-in/file-owner boundary. Four elapsed ticks must
// never replace an archive request; malformed/replayed requests cannot capture.
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import path from 'node:path';
const ports = vi.hoisted(() => ({ mkdir:vi.fn(), write:vi.fn(), snapshot:vi.fn(), rename:vi.fn(),
  read:vi.fn(), lstat:vi.fn(), stat:vi.fn(()=>({size:42})), requests:new Map<string,unknown>() }));
vi.mock('node:fs',()=>({mkdirSync:ports.mkdir,writeFileSync:ports.write,readFileSync:ports.read,lstatSync:ports.lstat,statSync:ports.stat,renameSync:ports.rename}));
vi.mock('node:v8',()=>({writeHeapSnapshot:ports.snapshot}));
vi.mock('../collection-context',()=>({captureCollectionScope:()=>({runId:'run',buildId:'build',windowId:'window'})}));
import { startPrivateMainMemoryDiagnostic, PRIVATE_MEMORY_STAGES } from '../collection-private-memory';
const root=path.resolve('private');
const request=(stage:string,patch:Record<string,unknown>={})=>ports.requests.set(path.join(root,`request-${stage}.json`),{
  schema:'cindy-private-memory-request-v1',stage,runId:'run',buildId:'build',requestId:'11111111-1111-4111-8111-111111111111',...patch});
beforeEach(()=>{vi.useFakeTimers();vi.clearAllMocks();ports.requests.clear();
  ports.lstat.mockImplementation(file=>{if(!ports.requests.has(file))throw Object.assign(Error('missing'),{code:'ENOENT'});return {size:100,isFile:()=>true,isSymbolicLink:()=>false};});
  ports.read.mockImplementation(file=>JSON.stringify(ports.requests.get(file)));});
afterEach(()=>vi.useRealTimers());
it.each([undefined,'relative'])('does no work for absent or relative directory %s',directory=>{
  const stop=startPrivateMainMemoryDiagnostic(directory);vi.advanceTimersByTime(150000);stop();
  expect(ports.mkdir).not.toHaveBeenCalled();expect(ports.snapshot).not.toHaveBeenCalled();
});
it('rejects existing destinations and never captures merely because time passed',async()=>{
  ports.mkdir.mockImplementationOnce(()=>{throw Error('exists');});startPrivateMainMemoryDiagnostic(root);
  const stop=startPrivateMainMemoryDiagnostic(root);await vi.advanceTimersByTimeAsync(150000);stop();
  expect(ports.snapshot).not.toHaveBeenCalled();expect(ports.write).not.toHaveBeenCalled();
});
it('captures each explicit phase once, including archive after two minutes, with matching identity',async()=>{
  const native=vi.fn(async()=>({status:'collected'})),workers=vi.fn(async()=>({status:'collected'}));
  const stop=startPrivateMainMemoryDiagnostic(root,{captureNative:native,captureWorkers:workers});
  await vi.advanceTimersByTimeAsync(150000);
  for(const stage of PRIVATE_MEMORY_STAGES){request(stage);await vi.advanceTimersByTimeAsync(1000);}
  await vi.advanceTimersByTimeAsync(15000);stop();
  expect(ports.snapshot).toHaveBeenCalledTimes(4);expect(native).toHaveBeenCalledTimes(4);expect(workers).toHaveBeenCalledTimes(4);
  const last=JSON.parse(ports.write.mock.calls.at(-1)![1]);expect(last).toMatchObject({stage:'archived-idle',requestId:'11111111-1111-4111-8111-111111111111',runId:'run',buildId:'build',status:'collected',bytes:42,native:{status:'collected'},workers:{status:'collected'}});
  expect(ports.snapshot.mock.calls.at(-1)![0]).toBe(path.join(root,'main-archived-idle.heapsnapshot.partial'));
});
it('rejects mismatched identity, invalid UUID and symlink without V8 work',async()=>{
  const stop=startPrivateMainMemoryDiagnostic(root);request('baseline',{buildId:'other'});request('loaded',{requestId:'../../bad'});
  request('left-idle');ports.lstat.mockImplementation(file=>({size:100,isFile:()=>true,isSymbolicLink:()=>String(file).includes('left-idle')}));
  await vi.advanceTimersByTimeAsync(1000);stop();expect(ports.snapshot).not.toHaveBeenCalled();
});
it('preserves snapshot and extra diagnostic failures without raw exception content',async()=>{
  ports.snapshot.mockImplementationOnce(()=>{throw Error('private-content');});request('baseline');
  const stop=startPrivateMainMemoryDiagnostic(root,{captureNative:async()=>{throw Error('secret');}});await vi.advanceTimersByTimeAsync(1000);stop();
  const text=ports.write.mock.calls[0][1],receipt=JSON.parse(text);expect(receipt).toMatchObject({status:'snapshot-failed',bytes:null,native:{status:'capture-failed'}});expect(text).not.toContain('private-content');expect(text).not.toContain('secret');
});
it('stopping during native capture prevents a subsequent snapshot',async()=>{
  let finish!:()=>void;const native=()=>new Promise<void>(r=>{finish=r;});request('baseline');
  const stop=startPrivateMainMemoryDiagnostic(root,{captureNative:native});await vi.advanceTimersByTimeAsync(500);stop();finish();await vi.advanceTimersByTimeAsync(1000);
  expect(ports.snapshot).not.toHaveBeenCalled();expect(JSON.parse(ports.write.mock.calls[0][1]).status).toBe('stopped');
});
it('does not turn a successful main graph into complete when either other diagnostic failed',async()=>{
  request('baseline');request('loaded');
  const native=vi.fn().mockResolvedValueOnce({status:'unavailable'}).mockResolvedValueOnce({status:'collected'});
  const workers=vi.fn().mockResolvedValueOnce({status:'collected'}).mockResolvedValueOnce({status:'no-workers'});
  const stop=startPrivateMainMemoryDiagnostic(root,{captureNative:native,captureWorkers:workers});await vi.advanceTimersByTimeAsync(1500);stop();
  expect(ports.write.mock.calls).toHaveLength(2);
  for(const row of ports.write.mock.calls)expect(JSON.parse(row[1])).toMatchObject({mainStatus:'collected',status:'incomplete'});
});
