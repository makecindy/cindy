import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi, type MockInstance } from 'vitest';

const mocks = vi.hoisted(() => ({ configure: vi.fn(), fork: vi.fn(), spawn: vi.fn(), adapt: vi.fn(), activeProcesses: vi.fn(), release: vi.fn(), app: { isPackaged: false, getAppPath: () => '/app' } }));
vi.mock('node:child_process', async importOriginal => ({ ...await importOriginal<typeof import('node:child_process')>(), spawn: mocks.spawn }));
vi.mock('electron', () => ({ app: mocks.app, utilityProcess: { fork: mocks.fork } }));
vi.mock('node:module', async importOriginal => ({
  ...await importOriginal<typeof import('node:module')>(),
  createRequire: () => () => ({ UtilityJob: class {
    handle = 'job';
    containsOnlyProcess() { return true; }
    activeProcesses() { return mocks.activeProcesses(); }
    terminate() {}
    release() { return mocks.release(); }
  } }),
}));
vi.mock('../pre-run-hook.js', () => ({ configurePreRunNodeScriptSpawner: mocks.configure }));
vi.mock('../../cindy-brain/nodeRuntimeProcessAdapter.js', () => ({ adaptPluginNodeProcess: mocks.adapt, pluginNodeEnvironment: () => ({}) }));

const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
const resources = Object.getOwnPropertyDescriptor(process, 'resourcesPath');
let kill: MockInstance<typeof process.kill>;

beforeEach(() => {
  vi.useFakeTimers();
  Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
  Object.defineProperty(process, 'resourcesPath', { value: '/resources', configurable: true });
  kill = vi.spyOn(process, 'kill').mockReturnValue(true);
  mocks.activeProcesses.mockReturnValue(0);
  mocks.release.mockReturnValue(true);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  Object.defineProperty(process, 'platform', platform);
  if (resources) Object.defineProperty(process, 'resourcesPath', resources);
  else Reflect.deleteProperty(process, 'resourcesPath');
});

async function setup(packaged = false, spawnNow = true, noPid = false) {
  // reset-modules: reload desktop hook assembly with this test's platform and native process mocks.
  vi.resetModules();
  mocks.app.isPackaged = packaged;
  const child = Object.assign(new EventEmitter(), { pid: noPid ? undefined : 43210, stdout: new PassThrough(), stderr: new PassThrough(), postMessage: vi.fn(), kill: vi.fn() });
  const worker = Object.assign(new EventEmitter(), { pid: child.pid, stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough(), kill: vi.fn(), sendControl: vi.fn() });
  const control = Object.assign(new EventEmitter(), { end: vi.fn(), destroy: vi.fn() });
  const anchor = Object.assign(new EventEmitter(), { pid: 43211, stdio: [null, null, null, control], kill: vi.fn() });
  mocks.spawn.mockReset().mockReturnValue(anchor);
  mocks.fork.mockReset().mockReturnValue(child);
  mocks.adapt.mockImplementation(() => {
    child.on('error', () => worker.emit('error', new Error('utility spawn failed')));
    return worker;
  });
  await import('../pre-run-hook.desktop');
  const spawn = mocks.configure.mock.calls[0][0];
  const handle = spawn('/hook.js', '/tmp');
  if (spawnNow) {
    if (process.platform !== 'win32') {
      anchor.emit('spawn');
      control.emit('data', Buffer.from(`ready ${anchor.pid}\n`));
    }
    child.emit('spawn');
  }
  const start = child.postMessage.mock.calls[0]?.[0];
  return { anchor, control, child, worker, handle, start };
}

it.each([false, true])('verifies the group before allowing execution and retains ownership after root exit (packaged=%s)', async packaged => {
  const { anchor, control, child, handle, start } = await setup(packaged);
  expect(mocks.spawn).toHaveBeenCalledWith(packaged
    ? path.join('/resources', 'posix-scope-launcher', `linux-${process.arch}`, 'cindy-posix-scope-launcher')
    : path.join('/app', 'native', 'posix-scope-launcher', 'dist', `linux-${process.arch}`, 'cindy-posix-scope-launcher'),
  ['--anchor'], expect.objectContaining({ detached: false, stdio: ['ignore', 'ignore', 'ignore', 'pipe'] }));
  expect(start.addon).toBe(packaged
    ? path.join('/resources', 'posix-process-group', `linux-${process.arch}`, 'cindy-posix-process-group.node')
    : path.join('/app', 'native', 'posix-process-group', 'dist', `linux-${process.arch}`, 'cindy-posix-process-group.node'));
  child.emit('message', { type: 'group-opened', nonce: start.nonce, pid: child.pid, pgid: anchor.pid });
  expect(child.postMessage.mock.calls[1][0].type).toBe('group-ack');
  child.emit('message', { type: 'group-joined', nonce: start.nonce, pid: child.pid, pgid: anchor.pid });
  expect(kill).toHaveBeenCalledWith(-anchor.pid, 0);
  expect(child.postMessage.mock.calls[2][0].type).toBe('group-allow');
  child.emit('exit');
  expect(handle.scopeEmpty()).toBe(false);
  handle.terminate(vi.fn());
  expect(control.end).toHaveBeenCalledWith('K');
  expect(kill.mock.calls.every(([, signal]) => signal === 0)).toBe(true);
});

it.each(['linux', 'win32'] as const)('fails closed on %s when the worker exits with code 0 during each handshake phase', async system => {
  Object.defineProperty(process, 'platform', { value: system, configurable: true });
  for (const phase of ['spawn', 'opened', 'joined'] as const) {
    mocks.configure.mockClear();
    const { anchor, control, child, worker, handle } = await setup(false, false);
    if (system !== 'win32') {
      anchor.emit('spawn');
      control.emit('data', Buffer.from(`ready ${anchor.pid}\n`));
    }
    const exit = vi.fn();
    const close = vi.fn();
    handle.child.on('exit', exit);
    handle.child.on('close', close);
    if (phase !== 'spawn') child.emit('spawn');
    if (phase === 'joined') {
      const start = child.postMessage.mock.calls[0][0];
      child.emit('message', { type: system === 'win32' ? 'job-opened' : 'group-opened', nonce: start.nonce, pid: child.pid, pgid: anchor.pid });
    }
    worker.emit('exit', 0, null);
    child.emit('exit', 0);
    worker.stdout.emit('end');
    worker.stderr.emit('end');
    expect(exit).toHaveBeenCalledWith(null, null);
    expect(close).toHaveBeenCalledWith(null, null);
    expect(handle.child.exitCode).toBeNull();
    expect(handle.scopeEmpty()).toBe(system === 'win32');
    expect(child.postMessage.mock.calls.some(([message]) => message.type.endsWith('-allow'))).toBe(false);
  }
});

it.each(['linux', 'win32'] as const)('preserves code 0 after the %s handshake completes', async system => {
  Object.defineProperty(process, 'platform', { value: system, configurable: true });
  const { anchor, child, worker, handle, start } = await setup();
  const prefix = system === 'win32' ? 'job' : 'group';
  child.emit('message', { type: `${prefix}-opened`, nonce: start.nonce, pid: child.pid, pgid: anchor.pid });
  child.emit('message', { type: `${prefix}-joined`, nonce: start.nonce, pid: child.pid, pgid: anchor.pid });
  const exit = vi.fn();
  handle.child.on('exit', exit);
  worker.emit('exit', 0, null);
  child.emit('exit', 0);
  expect(exit).toHaveBeenCalledWith(0, null);
});

it('waits for a fragmented ready frame regardless of utility spawn order', async () => {
  const { anchor, control, child } = await setup(false, false);
  child.emit('spawn');
  control.emit('data', Buffer.from('rea'));
  control.emit('data', Buffer.from(`dy ${anchor.pid}`));
  expect(child.postMessage).not.toHaveBeenCalled();
  control.emit('data', Buffer.from('\n'));
  expect(child.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: 'group-start', pgid: anchor.pid, pid: child.pid }));
});

it.each(['ready 1\n', 'ready 43212\n', 'ready 43211\nextra', 'ready 43211\n\n', 'x'.repeat(33), 'ready 43211\r\n', 'ready 043211\n'])('rejects invalid ready frame %j', async frame => {
  const { control, child, handle } = await setup(false, false);
  const error = vi.fn();
  handle.child.on('error', error);
  control.emit('data', Buffer.from(frame));
  expect(error).toHaveBeenCalledTimes(1);
  expect(control.end).toHaveBeenCalledWith();
  expect(child.kill).toHaveBeenCalled();
  expect(child.postMessage).not.toHaveBeenCalled();
  expect(kill).not.toHaveBeenCalled();
});

it('handles anchor spawn failure with no exit event', async () => {
  const { anchor, child, handle } = await setup(false, false);
  const error = vi.fn();
  handle.child.on('error', error);
  Object.assign(anchor, { pid: undefined });
  anchor.emit('error', new Error('ENOENT'));
  expect(error).toHaveBeenCalledTimes(1);
  expect(handle.scopeEmpty()).toBe(false);
  child.emit('exit');
  expect(handle.scopeEmpty()).toBe(true);
});

it('rejects a wrong nonce without signalling an unverified group', async () => {
  const { anchor, child, start } = await setup();
  child.emit('message', { type: 'group-opened', nonce: start.nonce, pid: child.pid, pgid: anchor.pid });
  child.emit('message', { type: 'group-joined', nonce: 'wrong', pid: child.pid });
  expect(child.kill).toHaveBeenCalled();
  expect(kill).not.toHaveBeenCalled();
  expect(child.postMessage).toHaveBeenCalledTimes(2);
});

it('fails closed when the anchor dies after the handshake', async () => {
  const { anchor, control, child, worker, handle, start } = await setup();
  child.emit('message', { type: 'group-opened', nonce: start.nonce, pid: child.pid, pgid: anchor.pid });
  child.emit('message', { type: 'group-joined', nonce: start.nonce, pid: child.pid, pgid: anchor.pid });
  const error = vi.fn();
  handle.child.on('error', error);
  anchor.emit('exit');
  expect(child.kill).toHaveBeenCalled();
  expect(error).toHaveBeenCalled();
  worker.emit('exit', 0, null);
  child.emit('exit');
  expect(handle.child.exitCode).toBeNull();
  expect(handle.scopeEmpty()).toBe(false);
  kill.mockImplementation(() => { throw Object.assign(new Error('denied'), { code: 'EPERM' }); });
  expect(handle.scopeEmpty()).toBe(false);
  kill.mockImplementation(() => { throw Object.assign(new Error('gone'), { code: 'ESRCH' }); });
  expect(handle.scopeEmpty()).toBe(true);
  expect(kill.mock.calls.every(([pid, signal]) => pid === -anchor.pid && signal === 0)).toBe(true);
  expect(control.end).not.toHaveBeenCalledWith('K');
});

it('confirms cleanup only after worker exit and ESRCH, without duplicate control requests', async () => {
  const { control, child, handle } = await setup();
  handle.terminate(vi.fn());
  handle.terminate(vi.fn());
  expect(control.end).toHaveBeenCalledTimes(1);
  expect(control.end).toHaveBeenCalledWith('K');
  kill.mockImplementation(() => { throw Object.assign(new Error('gone'), { code: 'ESRCH' }); });
  expect(handle.scopeEmpty()).toBe(false);
  child.emit('exit');
  expect(handle.scopeEmpty()).toBe(true);
  expect(kill.mock.calls.every(([, signal]) => signal === 0)).toBe(true);
});

it.each(['child-first', 'anchor-first'] as const)('releases an unready anchor only after both utilities exit (%s)', async order => {
  const { anchor, control, child, handle } = await setup(false, false);
  anchor.emit('spawn');
  const settled = vi.fn();
  handle.terminate(settled);
  handle.terminate(settled);
  expect(control.end).toHaveBeenCalledWith();
  expect(child.kill).toHaveBeenCalled();
  expect(handle.scopeEmpty()).toBe(false);
  const first = order === 'child-first' ? child : anchor;
  const second = order === 'child-first' ? anchor : child;
  first.emit('exit');
  expect(handle.scopeEmpty()).toBe(false);
  control.emit('data', Buffer.from(`ready ${anchor.pid}\n`));
  second.emit('exit');
  expect(handle.scopeEmpty()).toBe(true);
  vi.advanceTimersByTime(50);
  expect(settled).toHaveBeenCalledTimes(2);
  expect(settled).toHaveBeenCalledWith(true);
  expect(kill).not.toHaveBeenCalled();
  expect(child.postMessage).not.toHaveBeenCalled();
});

it.each(['child-first', 'anchor-first'] as const)('cleans up an early utility exit before anchor readiness (%s)', async order => {
  const { anchor, control, child, worker, handle } = await setup(false, false);
  const error = vi.fn();
  handle.child.on('error', error);
  if (order === 'child-first') {
    worker.emit('exit', 0, null);
    child.emit('exit');
    expect(control.end).toHaveBeenCalledWith();
    expect(handle.scopeEmpty()).toBe(false);
    anchor.emit('exit');
  } else {
    anchor.emit('exit');
    expect(child.kill).toHaveBeenCalled();
    expect(handle.scopeEmpty()).toBe(false);
    worker.emit('exit', 0, null);
    child.emit('exit');
  }
  expect(error).toHaveBeenCalledTimes(1);
  expect(handle.child.exitCode).toBeNull();
  expect(handle.scopeEmpty()).toBe(true);
  expect(kill).not.toHaveBeenCalled();
});

it('cleans up an orphan anchor when worker fork throws before anchor spawn', async () => {
  // reset-modules: reload desktop hook assembly with the fork failure fixture.
  vi.resetModules();
  const control = Object.assign(new EventEmitter(), { destroy: vi.fn() });
  const anchor = Object.assign(new EventEmitter(), { stdio: [null, null, null, control], kill: vi.fn() });
  mocks.spawn.mockReset().mockReturnValue(anchor);
  mocks.fork.mockReset().mockImplementationOnce(() => { throw new Error('fork failed'); });
  await import('../pre-run-hook.desktop');
  const spawn = mocks.configure.mock.calls[0][0];
  expect(() => spawn('/hook.js', '/tmp')).toThrow('fork failed');
  expect(control.destroy).toHaveBeenCalledTimes(1);
  expect(() => anchor.emit('error', new Error('spawn failed'))).not.toThrow();
  expect(() => control.emit('error', new Error('closed'))).not.toThrow();
});

it('cleans up both utilities when adapting the worker throws', async () => {
  // reset-modules: reload desktop hook assembly with the adapter failure fixture.
  vi.resetModules();
  const control = Object.assign(new EventEmitter(), { destroy: vi.fn() });
  const anchor = Object.assign(new EventEmitter(), { stdio: [null, null, null, control], kill: vi.fn() });
  const child = Object.assign(new EventEmitter(), { kill: vi.fn().mockImplementationOnce(() => { throw new Error('not spawned'); }) });
  mocks.spawn.mockReset().mockReturnValue(anchor);
  mocks.fork.mockReset().mockReturnValueOnce(child);
  mocks.adapt.mockImplementationOnce(() => { throw new Error('adapter failed'); });
  await import('../pre-run-hook.desktop');
  const spawn = mocks.configure.mock.calls[0][0];
  expect(() => spawn('/hook.js', '/tmp')).toThrow('adapter failed');
  expect(child.kill).toHaveBeenCalledTimes(1);
  expect(control.destroy).toHaveBeenCalledTimes(1);
  expect(() => child.emit('error', new Error('spawn failed'))).not.toThrow();
  expect(() => anchor.emit('error', new Error('spawn failed'))).not.toThrow();
  child.emit('spawn');
  anchor.emit('spawn');
  expect(child.kill).toHaveBeenCalledTimes(2);
});

it('confirms an empty scope after anchor control fails and the group disappears', async () => {
  const { anchor, control, child, handle } = await setup();
  control.end.mockImplementationOnce(() => { throw new Error('disconnected'); });
  handle.terminate(vi.fn());
  child.emit('exit');
  anchor.emit('exit');
  kill.mockImplementation(() => { throw Object.assign(new Error('gone'), { code: 'ESRCH' }); });
  expect(handle.scopeEmpty()).toBe(true);
  expect(kill).toHaveBeenCalledWith(-anchor.pid, 0);
  expect(kill.mock.calls.every(([, signal]) => signal === 0)).toBe(true);
});

it('releases a never-started POSIX utility only after the anchor exits and the group disappears', async () => {
  const { anchor, control, child, handle } = await setup(false, false, true);
  handle.child.on('error', vi.fn());
  control.emit('data', Buffer.from(`ready ${anchor.pid}\n`));
  child.emit('error', new Error('spawn failed'));
  expect(control.end).toHaveBeenCalledWith('K');
  kill.mockImplementation(() => { throw Object.assign(new Error('gone'), { code: 'ESRCH' }); });
  expect(handle.scopeEmpty()).toBe(false);
  expect(kill).not.toHaveBeenCalled();
  anchor.emit('exit');
  kill.mockReturnValueOnce(true);
  expect(handle.scopeEmpty()).toBe(false);
  expect(handle.scopeEmpty()).toBe(true);
  expect(kill.mock.calls.every(([pid, signal]) => pid === -anchor.pid && signal === 0)).toBe(true);
});

it('releases a never-started POSIX utility after an unready anchor exits', async () => {
  const { anchor, child, handle } = await setup(false, false, true);
  handle.child.on('error', vi.fn());
  child.emit('error', new Error('spawn failed'));
  expect(handle.scopeEmpty()).toBe(false);
  anchor.emit('exit');
  expect(handle.scopeEmpty()).toBe(true);
  expect(kill).not.toHaveBeenCalled();
});

it('releases a never-started Windows utility only when the job is empty and released', async () => {
  Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
  const { child, handle } = await setup(false, false, true);
  handle.child.on('error', vi.fn());
  mocks.activeProcesses.mockReturnValue(1);
  child.emit('error', new Error('spawn failed'));
  expect(handle.scopeEmpty()).toBe(false);
  expect(mocks.release).not.toHaveBeenCalled();
  mocks.activeProcesses.mockReturnValue(0);
  mocks.release.mockReturnValueOnce(false);
  expect(handle.scopeEmpty()).toBe(false);
  expect(handle.scopeEmpty()).toBe(true);
});

it.each(['linux', 'win32'] as const)('does not treat %s utility errors with a known pid as exit', async system => {
  Object.defineProperty(process, 'platform', { value: system, configurable: true });
  const { anchor, child, handle } = await setup(false, false);
  handle.child.on('error', vi.fn());
  child.emit('error', new Error('utility error'));
  if (system === 'linux') anchor.emit('exit');
  expect(handle.scopeEmpty()).toBe(false);
  child.emit('exit');
  expect(handle.scopeEmpty()).toBe(true);
});

it('cleans up the anchor on worker spawn error but waits for actual exits', async () => {
  const { anchor, control, child, worker, handle } = await setup(false, false);
  const error = vi.fn();
  handle.child.on('error', error);
  worker.emit('error', new Error('spawn failed'));
  expect(error).toHaveBeenCalledTimes(1);
  expect(control.end).toHaveBeenCalledWith();
  expect(child.kill).toHaveBeenCalled();
  anchor.emit('exit');
  expect(handle.scopeEmpty()).toBe(false);
  child.emit('exit');
  expect(handle.scopeEmpty()).toBe(true);
});

it('reports worker exit before group handshake completion and requests anchor cleanup', async () => {
  const { anchor, control, child, worker, handle } = await setup();
  const error = vi.fn();
  handle.child.on('error', error);
  worker.emit('exit', 0, null);
  child.emit('exit');
  expect(error).toHaveBeenCalledTimes(1);
  expect(control.end).toHaveBeenCalledWith('K');
  expect(handle.scopeEmpty()).toBe(false);
  anchor.emit('exit');
  expect(handle.scopeEmpty()).toBe(false);
  kill.mockImplementation(() => { throw Object.assign(new Error('gone'), { code: 'ESRCH' }); });
  expect(handle.scopeEmpty()).toBe(true);
});

it('cancels before verification without releasing execution or signalling a group', async () => {
  const { child, handle, start } = await setup();
  handle.terminate(vi.fn());
  child.emit('message', { type: 'group-opened', nonce: start.nonce });
  child.emit('message', { type: 'group-joined', nonce: start.nonce, pid: child.pid });
  expect(child.kill).toHaveBeenCalled();
  expect(kill).not.toHaveBeenCalled();
  expect(child.postMessage).toHaveBeenCalledTimes(1);
  child.emit('exit');
});
