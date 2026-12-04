import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { WebContents } from 'electron';
import { beginNativeTrace, chromiumTempRoot } from '../capture';
import type { TraceCapture } from '../controller';
import { buildTraceCoverage, type TraceReport } from '../report';

// Native-adapter unit tier: Electron/inspector responses are controlled while files use a
// unique OS temp directory. Controller tests cannot see raw profiler writes. Review regression:
// switch accounts while native start/stop is pending; no cross-account files may remain.
// Separate file isolates Electron/inspector mocks from the pure controller/upload tests.
// Standalone Vitest: 0.533s on Windows (2026-10-30), execution 23ms.
const native = vi.hoisted(() => ({
  start: vi.fn(),
  stop: vi.fn(),
  post: vi.fn(),
  disconnect: vi.fn(),
  copy: vi.fn(),
}));
vi.mock('node:fs/promises', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  return {...fs, copyFile: (...args: Parameters<typeof fs.copyFile>) =>
    native.copy.getMockImplementation() ? native.copy(...args) : fs.copyFile(...args)};
});
vi.mock('electron', () => ({
  app: { getAppPath: () => '/test-app', getAppMetrics: () => [] },
  BrowserWindow: { fromWebContents: () => null },
  contentTracing: { startRecording: native.start, stopRecording: native.stop },
}));
vi.mock('node:inspector', () => ({
  Session: class {
    connect() {}
    disconnect = native.disconnect;
    post = native.post;
  },
}));

let dir: string;
let valid: boolean;
let captures: TraceCapture[];
const profile = { nodes: [], samples: [], timeDeltas: [], startTime: 0, endTime: 1 };
beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'cindy-native-trace-'));
  valid = true;
  native.copy.mockReset();
  captures = [];
  vi.stubGlobal('MAIN_WINDOW_VITE_DEV_SERVER_URL', undefined);
  native.start.mockReset().mockResolvedValue(undefined);
  native.stop.mockReset().mockImplementation(async (file: string = path.join(dir, 'native-temporary.json')) => {
    await writeFile(file, '{"traceEvents":[]}');
    return file;
  });
  native.post
    .mockReset()
    .mockImplementation((_method, _params, callback) => callback(null, { profile }));
});
afterEach(async () => {
  for (const capture of captures) await capture.stop({ discard: true });
  await rm(dir, { recursive: true, force: true });
  vi.unstubAllGlobals();
});
function sender() {
  return {
    isDestroyed: () => false,
    once: vi.fn(),
    removeListener: vi.fn(),
    debugger: {
      isAttached: vi.fn().mockReturnValueOnce(false).mockReturnValue(true),
      attach: vi.fn(),
      detach: vi.fn(),
      sendCommand: vi.fn(async () => ({ profile })),
    },
  };
}
async function begin(source = sender()) {
  const capture = await beginNativeTrace({
    dir,
    source: source as unknown as WebContents,
    startedAt: Date.now(),
    isCurrent: () => valid,
    onSample: vi.fn(),
    onEvent: vi.fn(),
    onStop: async () => {},
  });
  captures.push(capture);
  return capture;
}

it('keeps complete raw files for a capture whose owner remains current', async () => {
  const capture = await begin();
  const result = await capture.stop();
  expect(result.profiles).toHaveLength(2);
  expect(result.chromium).toMatchObject({ exportStatus: 'published', artifactBytes: 18 });
  expect((await readdir(dir)).sort()).toEqual([
    'chromium-trace.json',
    'main.cpuprofile',
    'renderer.cpuprofile',
  ]);
});
it('does not start native tracing for an already-invalidated session', async () => {
  valid = false;
  await expect(begin()).rejects.toThrow('Recording session changed');
  expect(native.start).not.toHaveBeenCalled();
  expect(await readdir(dir)).toEqual([]);
});
it('binds the optional host temp directory to the actual launch marker', () => {
  const marker = 'suite-29728026-c50f-46d0-a3bc-774a56b72d00';
  const root = path.join(dir, 'cindy-trace-' + marker + '-abcdef');
  const argv = ['cindy', '--cindy-benchmark-marker=' + marker];
  expect(chromiumTempRoot(root, argv)).toBe(root);
  expect(() => chromiumTempRoot(root, [])).toThrow();
  expect(() => chromiumTempRoot(dir, argv)).toThrow();
  expect(() => chromiumTempRoot(path.basename(root), argv)).toThrow();
});
it('preserves native bytes and all recording categories across separate private and report directories', async () => {
  const fixture = Buffer.from(JSON.stringify({traceEvents: [{name:'ProfileChunk',pid:31,tid:4,ts:5,ph:'P'},
    {name:'RunTask',pid:37,tid:9,ts:11,ph:'X'}],metadata:{'product-version':'148'}}));
  let scratch = '';
  native.stop.mockImplementationOnce(async (source: string) => {
    scratch = path.dirname(source);
    expect(path.relative(path.toNamespacedPath(dir), scratch)).toMatch(/^\.\./);
    await writeFile(source, fixture);
    return source;
  });
  const result = await (await begin()).stop();
  expect(native.start.mock.calls[0][0].included_categories).toEqual([
    'devtools.timeline','v8','latencyInfo','blink.user_timing','disabled-by-default-v8.cpu_profiler']);
  expect(result.chromium).toMatchObject({artifactBytes:fixture.length,exportStage:'publish',
    nativeFlushMs:expect.any(Number),copyMs:expect.any(Number)});
  expect(await readFile(path.join(dir,'chromium-trace.json'))).toEqual(fixture);
  await expect(lstat(scratch)).rejects.toMatchObject({code:'ENOENT'});
});
it.skipIf(process.platform !== 'win32').each([
  ['plain', 'extended', true],
  ['extended', 'plain', true],
  ['plain', 'foreign', false],
  ['extended', 'foreign-extended', false],
  ['plain', 'relative', false],
] as const)('binds a long Windows export from %s to %s only within its recording directory',async(input,output,accepted)=>{
  const root=dir;
  const deep=path.join(root,...Array(3).fill('directory-'.repeat(8)));
  await mkdir(deep,{recursive:true});
  dir=input==='extended'?path.toNamespacedPath(deep):deep;
  const foreign=path.join(root,'foreign.part');
  await writeFile(foreign,'independent artifact');
  native.stop.mockImplementationOnce(async (file:string)=>{
    const plain=file.slice(4);
    expect(path.join(deep,'chromium-trace.json').length).toBeGreaterThan(260);
    expect(file).toBe(path.toNamespacedPath(plain));
    await writeFile(file,'{"traceEvents":[]}');
    if(output==='relative')return path.basename(plain);
    if(output==='foreign')return foreign;
    if(output==='foreign-extended')return path.toNamespacedPath(foreign);
    return output==='extended'?file:plain;
  });
  try {
    const result=await (await begin()).stop();
    expect(result.chromium?.exportStatus).toBe(accepted?'published':'failed');
    const names=await readdir(deep);
    expect(names.includes('chromium-trace.json')).toBe(accepted);
    expect(names.some(n=>n.endsWith('.part'))).toBe(false);
    expect(await readdir(root)).toContain('foreign.part');
  } finally {dir=root;}
});
it('discards raw profiles and Chromium output after invalidation during startup', async () => {
  native.start.mockImplementationOnce(async () => {
    valid = false;
  });
  const capture = await begin();
  expect((await capture.stop()).profiles).toEqual([]);
  expect(native.stop).toHaveBeenCalledOnce();
  expect(await readdir(dir)).toEqual([]);
});
it('discards pending stop results when the account changes before they finish', async () => {
  const source = sender();
  const capture = await begin(source);
  source.debugger.sendCommand.mockImplementationOnce(async () => {
    valid = false;
    return { profile };
  });
  expect((await capture.stop()).profiles).toEqual([]);
  expect(await readdir(dir)).toEqual([]);
});
it('honors explicit cancellation even before a new owner generation is committed', async () => {
  const capture = await begin();
  expect((await capture.stop({ discard: true })).profiles).toEqual([]);
  expect(await readdir(dir)).toEqual([]);
});

function deferredFlush() {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  native.stop.mockImplementationOnce(async (file: string) => {
    await gate;
    await writeFile(file, '{"traceEvents":[]}');
    return file;
  });
  return release;
}
function coverage(result: Awaited<ReturnType<TraceCapture['stop']>>) {
  return buildTraceCoverage({ ...result, samples: [], mode: 'performance' } as unknown as TraceReport).chromium;
}
it('publishes a slow acknowledged flush once; export time is separate from the capture window', async () => {
  vi.useFakeTimers();
  try {
    const release = deferredFlush(), capture = await begin();
    const result = capture.stop();
    expect(capture.stop()).toBe(result);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(await readdir(dir)).not.toContain('chromium-trace.json');
    release();
    const done = await result;
    expect(done.partial).toBe(false);
    expect(done.chromium).toMatchObject({durationMs:0,exportStatus:'published',exportDurationMs:20_000,artifactBytes:18});
    expect(coverage(done)).toMatchObject({status:'complete'});
    expect(native.stop).toHaveBeenCalledOnce();
  } finally { vi.useRealTimers(); }
});
it('bounds an unacknowledged flush and never publishes late native bytes', async () => {
  vi.useFakeTimers();
  const release = deferredFlush();
  try {
    const capture = await begin(), pending = capture.stop();
    await vi.advanceTimersByTimeAsync(45_001);
    const result = await pending;
    expect(result.partial).toBe(true);
    expect(result.chromium).toMatchObject({stopReason:'recording-ended',exportStatus:'timed-out'});
    expect(result.chromium?.artifactBytes).toBeUndefined();
    expect(coverage(result)).toMatchObject({status:'unavailable',reason:'export-timed-out'});
    // Electron still owns the global trace. A second capture cannot restart it.
    const second = await begin();
    await second.stop();
    expect(native.start).toHaveBeenCalledTimes(1);
    const nativePending = native.stop.mock.results[0].value;
    release();
    await nativePending;
    vi.useRealTimers();
    await vi.waitFor(async () => {
      const names = await readdir(dir);
      expect(names.some(n=>n.endsWith('.part') || n==='chromium-trace.json')).toBe(false);
    });
    expect(result.chromium?.exportStatus).toBe('timed-out');
  } finally { release(); vi.useRealTimers(); }
});
it('times out an in-flight bulk copy without publishing its later bytes', async () => {
  let entered!: () => void, release!: () => void;
  const copying = new Promise<void>(r => {entered=r});
  const wait = new Promise<void>(r => {release=r});
  let copyTarget = '', sourceDir = '';
  native.copy.mockImplementationOnce(async (source:string,target:string) => {
    sourceDir = path.dirname(source); copyTarget = target;
    entered();
    await wait;
    await writeFile(target, await readFile(source));
  });
  vi.useFakeTimers();
  try {
    const capture = await begin(), pending = capture.stop();
    await copying;
    await vi.advanceTimersByTimeAsync(45_001);
    const result = await pending;
    expect(result.chromium).toMatchObject({exportStatus:'timed-out', exportStage:'copy', nativeFlushMs:expect.any(Number)});
    expect(result.chromium?.artifactBytes).toBeUndefined();
    release();
    vi.useRealTimers();
    await vi.waitFor(async () => {
      await expect(lstat(sourceDir)).rejects.toMatchObject({code:'ENOENT'});
      await expect(lstat(copyTarget)).rejects.toMatchObject({code:'ENOENT'});
      await expect(lstat(path.join(dir,'chromium-trace.json'))).rejects.toMatchObject({code:'ENOENT'});
    });
  } finally { release(); vi.useRealTimers(); }
});
it.each(['empty','foreign','reject'] as const)('refuses a %s native export without trusting its destination', async kind => {
  const foreign=path.join(dir,'unrelated.json');
  await writeFile(foreign,'retained');
  native.stop.mockImplementationOnce(async (file: string) => {
    if(kind==='reject')throw Error('flush failed');
    if(kind==='foreign')return foreign;
    await writeFile(file,'');return file;
  });
  const result=await (await begin()).stop();
  expect(result.partial).toBe(true);
  expect(result.chromium?.exportStatus).toBe('failed');
  expect(coverage(result)).toMatchObject({status:'unavailable',reason:'export-failed'});
  const names=await readdir(dir);
  expect(names).toContain('unrelated.json');
  expect(names.some(n=>n.endsWith('.part') || n==='chromium-trace.json')).toBe(false);
});
it.each(['discard','owner-change'] as const)('revokes publication when %s happens during a flush',async mode=>{
  const release=deferredFlush(),capture=await begin(),pending=capture.stop();
  if(mode==='discard')expect(capture.stop({discard:true})).toBe(pending);
  else valid=false;
  release();
  const done=await pending;
  expect(done.chromium?.exportStatus).toBe('discarded');
  expect(done.chromium?.artifactBytes).toBeUndefined();
  expect(coverage(done)).toMatchObject({status:'unavailable',reason:'export-discarded'});
  expect(await readdir(dir)).toEqual([]);
});
