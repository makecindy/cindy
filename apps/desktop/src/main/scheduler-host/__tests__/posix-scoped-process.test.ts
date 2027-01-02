import { EventEmitter } from 'node:events';
import { constants } from 'node:os';
import { PassThrough } from 'node:stream';
import { getSystemErrorMap } from 'node:util';
import { afterEach, expect, it, vi } from 'vitest';

const spawn = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', () => ({ spawn }));
import { spawnPosixScopedProcess } from '../posix-scoped-process';
import { ownChildProcess } from '../../utils/process-observation';

function setup(sendAnchor = true) {
  const control = new PassThrough();
  const anchor = Object.assign(new EventEmitter(), {
    pid: 1234, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
    stdio: [null, null, null, control],
  });
  spawn.mockReturnValue(anchor);
  const handle = spawnPosixScopedProcess({ launcher: '/launcher', file: '/command', args: ['arg'], cwd: '/dir', env: { TEST: 'yes' } });
  const events: unknown[][] = [];
  handle.child.once('exit', (code, signal) => events.push(['exit', code, signal]));
  handle.child.once('close', (code, signal) => events.push(['close', code, signal]));
  handle.child.on('error', error => events.push(['error', error.message]));
  if (sendAnchor) control.emit('data', Buffer.from('anchor 2345\n'));
  return { anchor, control, handle, events };
}

afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); spawn.mockReset(); });

it('maps streams and emits root exit before output closes', () => {
  const { anchor, control, handle, events } = setup();
  expect(spawn).toHaveBeenCalledWith('/launcher', ['/command', 'arg'], { cwd: '/dir', env: { TEST: 'yes' }, detached: true, stdio: ['pipe', 'pipe', 'pipe', 'pipe'] });
  expect(handle.child.stdout).toBe(anchor.stdout);
  expect(handle.child.stderr).toBe(anchor.stderr);
  expect(handle.child.stdin).toBe(anchor.stdin);
  control.emit('data', Buffer.from('spa'));
  control.emit('data', Buffer.from('wn 4567\nexit 0\n'));
  expect(handle.child.pid).toBe(4567);
  expect(events).toEqual([['exit', 0, null]]);
  anchor.stdout.emit('end');
  expect(events).toHaveLength(1);
  anchor.stderr.emit('end');
  expect(events).toEqual([['exit', 0, null], ['close', 0, null]]);
});

it('passes custom descriptors and treats redirected outputs as closed', () => {
  const kill = vi.spyOn(process, 'kill').mockImplementation(() => { throw Object.assign(new Error(), { code: 'ESRCH' }); });
  const control = new PassThrough();
  const anchor = Object.assign(new EventEmitter(), { pid: 1234, stdin: null, stdout: null, stderr: null, stdio: [null, null, null, control] });
  spawn.mockReturnValue(anchor);
  const handle = spawnPosixScopedProcess({ launcher: '/launcher', file: '/command', args: [], stdio: ['ignore', 12, 0] });
  const events: unknown[][] = [];
  handle.child.once('exit', (code, signal) => events.push(['exit', code, signal]));
  handle.child.once('close', (code, signal) => events.push(['close', code, signal]));
  expect(spawn).toHaveBeenCalledWith('/launcher', ['/command'], expect.objectContaining({ stdio: ['ignore', 12, 0, 'pipe'] }));
  expect(handle.child.stdin).toBeNull();
  expect(handle.child.stdout).toBeNull();
  expect(handle.child.stderr).toBeNull();
  control.emit('data', Buffer.from('anchor 2345\nspawn 4567\nexit 0\n'));
  expect(events).toEqual([['exit', 0, null], ['close', 0, null]]);
  control.emit('close');
  expect(handle.scopeEmpty()).toBe(true);
  expect(kill).toHaveBeenCalledWith(-2345, 0);
});

it('waits for the remaining piped output when the other output is ignored', () => {
  const control = new PassThrough();
  const stdout = new PassThrough();
  const anchor = Object.assign(new EventEmitter(), { pid: 1234, stdin: null, stdout, stderr: null, stdio: [null, stdout, null, control] });
  spawn.mockReturnValue(anchor);
  const handle = spawnPosixScopedProcess({ launcher: '/launcher', file: '/command', args: [], stdio: ['ignore', 'pipe', 'ignore'] });
  const events: unknown[][] = [];
  handle.child.once('exit', (code, signal) => events.push(['exit', code, signal]));
  handle.child.once('close', (code, signal) => events.push(['close', code, signal]));
  control.emit('data', Buffer.from('anchor 2345\nspawn 4567\nexit 7\n'));
  expect(events).toEqual([['exit', 7, null]]);
  stdout.emit('end');
  expect(events).toEqual([['exit', 7, null], ['close', 7, null]]);
  expect(spawn).toHaveBeenCalledWith('/launcher', ['/command'], expect.objectContaining({ stdio: ['ignore', 'pipe', 'ignore', 'pipe'] }));
});

it('rejects invalid descriptors before spawning', () => {
  expect(() => spawnPosixScopedProcess({ launcher: '/launcher', file: '/command', args: [], stdio: ['ignore', -1, 'pipe'] })).toThrow(TypeError);
  expect(spawn).not.toHaveBeenCalled();
});

it('accepts output ending before a signal status and maps the signal', () => {
  const { anchor, control, events } = setup();
  anchor.stdout.emit('end'); anchor.stderr.emit('end');
  control.emit('data', Buffer.from(`spawn 4567\nsignal ${constants.signals.SIGTERM}\n`));
  expect(events).toEqual([['exit', null, 'SIGTERM'], ['close', null, 'SIGTERM']]);
});

it('publishes a final root status after control closure and observes release at exit', async () => {
  const probe = vi.spyOn(process, 'kill').mockImplementation(() => { throw Object.assign(new Error(), { code: 'ESRCH' }); });
  const { anchor, control, handle, events } = setup();
  const owner = ownChildProcess(handle.child, { scopeEmpty: handle.scopeEmpty, terminate: handle.terminate });
  control.emit('data', Buffer.from('spawn 4567\nexit 3 emp'));
  control.emit('data', Buffer.from('ty\n'));
  anchor.stdout.emit('end'); anchor.stderr.emit('end');
  control.emit('end');
  expect(events).toEqual([]);
  expect(handle.scopeEmpty()).toBe(false);
  expect(probe).not.toHaveBeenCalled();
  control.emit('close');
  expect(await owner.physicalCompletion).toEqual({ kind: 'exit', code: 3, signal: null });
  expect(owner.treeConfirmed).toBe(true);
  expect(probe).toHaveBeenCalledWith(-2345, 0);
  expect(events).toEqual([['exit', 3, null], ['close', 3, null]]);
});

it('keeps ownership if a final signal status is followed by a visible group', () => {
  const probe = vi.spyOn(process, 'kill').mockReturnValue(true);
  const { control, handle, events } = setup();
  control.emit('data', Buffer.from(`spawn 4567\nsignal ${constants.signals.SIGTERM} empty\n`));
  control.emit('close');
  expect(events).toEqual([['exit', null, 'SIGTERM']]);
  expect(handle.scopeEmpty()).toBe(false);
  expect(probe).toHaveBeenCalledWith(-2345, 0);
});

it('does not consider a live root empty and only probes with signal zero', () => {
  const kill = vi.spyOn(process, 'kill').mockImplementation(() => { throw Object.assign(new Error(), { code: 'ESRCH' }); });
  const { control, handle } = setup();
  control.emit('data', Buffer.from('spawn 4567\n'));
  expect(handle.scopeEmpty()).toBe(false);
  expect(kill).not.toHaveBeenCalled();
  control.emit('data', Buffer.from('exit 2\n'));
  expect(handle.scopeEmpty()).toBe(false);
  expect(kill).not.toHaveBeenCalled();
  control.emit('close');
  expect(handle.scopeEmpty()).toBe(true);
  expect(kill).toHaveBeenCalledWith(-2345, 0);
});

it('shares a bounded termination and confirms only an empty group', async () => {
  vi.useFakeTimers();
  const kill = vi.spyOn(process, 'kill').mockReturnValue(true);
  const { control, handle } = setup();
  const write = vi.spyOn(control, 'write').mockImplementation(() => true);
  control.emit('data', Buffer.from('spawn 4567\n'));
  const first = vi.fn(); const second = vi.fn();
  handle.terminate(first); handle.terminate(second);
  expect(write).toHaveBeenCalledTimes(1);
  expect(write).toHaveBeenCalledWith('K', expect.any(Function));
  control.emit('data', Buffer.from('signal 9\n'));
  control.emit('close');
  kill.mockImplementation(() => { throw Object.assign(new Error(), { code: 'ESRCH' }); });
  await vi.advanceTimersByTimeAsync(25);
  expect(first).toHaveBeenCalledWith(true);
  expect(second).toHaveBeenCalledWith(true);
});

it.each(['exit', 'close'] as const)('does not emit a late control EPIPE after root %s and waits for scope confirmation', async terminal => {
  vi.useFakeTimers();
  const kill = vi.spyOn(process, 'kill').mockReturnValue(true);
  const { anchor, control, handle } = setup();
  const owner = ownChildProcess(handle.child, { scopeEmpty: handle.scopeEmpty, terminate: handle.terminate });
  let writeCallback: ((error?: Error | null) => void) | undefined;
  vi.spyOn(control, 'write').mockImplementation(((_chunk: unknown, callback: (error?: Error | null) => void) => {
    writeCallback = callback;
    return true;
  }) as typeof control.write);
  vi.spyOn(control, 'destroy').mockReturnValue(control);
  control.emit('data', Buffer.from('spawn 4567\nexit 0\n'));
  if (terminal === 'close') { anchor.stdout.emit('end'); anchor.stderr.emit('end'); }
  (handle.child as unknown as EventEmitter).removeAllListeners('error');
  const done = vi.fn();
  handle.terminate(done);
  const error = Object.assign(new Error('broken pipe'), { code: 'EPIPE' });
  expect(() => { writeCallback?.(error); control.emit('error', error); }).not.toThrow();
  expect(done).not.toHaveBeenCalled();
  expect(kill).not.toHaveBeenCalled();
  expect(owner.treeConfirmed).toBe(false);
  control.emit('close');
  await vi.advanceTimersByTimeAsync(25);
  expect(done).not.toHaveBeenCalled();
  kill.mockImplementation(() => { throw Object.assign(new Error(), { code: 'ESRCH' }); });
  await vi.advanceTimersByTimeAsync(25);
  expect(done).toHaveBeenCalledExactlyOnceWith(true);
  expect(kill.mock.calls.every(([pid, signal]) => pid === -2345 && signal === 0)).toBe(true);
});

it('keeps the termination poll referenced until the group disappears', async () => {
  const kill = vi.spyOn(process, 'kill').mockReturnValue(true);
  const timers = vi.spyOn(globalThis, 'setTimeout');
  const { anchor, control, handle } = setup();
  vi.spyOn(control, 'write').mockImplementation(() => true);
  control.emit('data', Buffer.from('spawn 4567\n'));
  const termination = new Promise<boolean>(resolve => handle.terminate(resolve));
  const poll = timers.mock.results.at(-1)?.value as NodeJS.Timeout;
  expect(poll.hasRef()).toBe(true);
  anchor.emit('exit', null, 'SIGKILL');
  control.emit('close');
  kill.mockImplementation(() => { throw Object.assign(new Error(), { code: 'ESRCH' }); });
  await expect(termination).resolves.toBe(true);
});

it('confirms a group that disappears after an earlier termination timed out', async () => {
  vi.useFakeTimers();
  const kill = vi.spyOn(process, 'kill').mockReturnValue(true);
  const { control, handle } = setup();
  const write = vi.spyOn(control, 'write').mockImplementation(() => true);
  control.emit('data', Buffer.from('spawn 4567\nexit 0\n'));
  const first = vi.fn();
  handle.terminate(first);
  await vi.advanceTimersByTimeAsync(2000);
  expect(first).toHaveBeenCalledExactlyOnceWith(false);
  control.emit('close');
  kill.mockImplementation(() => { throw Object.assign(new Error(), { code: 'ESRCH' }); });
  const retry = vi.fn();
  handle.terminate(retry);
  expect(retry).toHaveBeenCalledExactlyOnceWith(true);
  expect(write).toHaveBeenCalledTimes(1);
  expect(kill.mock.calls.every(([pid, signal]) => pid === -2345 && signal === 0)).toBe(true);
});

it('shares a new retry after timeout and confirms all callers once', async () => {
  vi.useFakeTimers();
  const kill = vi.spyOn(process, 'kill').mockReturnValue(true);
  const { control, handle } = setup();
  const write = vi.spyOn(control, 'write').mockImplementation(() => true);
  control.emit('data', Buffer.from('spawn 4567\nexit 0\n'));
  const first = vi.fn();
  handle.terminate(first);
  await vi.advanceTimersByTimeAsync(2000);
  expect(first).toHaveBeenCalledExactlyOnceWith(false);
  const retryA = vi.fn(); const retryB = vi.fn();
  handle.terminate(retryA); handle.terminate(retryB);
  expect(write).toHaveBeenCalledTimes(2);
  control.emit('close');
  kill.mockImplementation(() => { throw Object.assign(new Error(), { code: 'ESRCH' }); });
  await vi.advanceTimersByTimeAsync(25);
  expect(retryA).toHaveBeenCalledExactlyOnceWith(true);
  expect(retryB).toHaveBeenCalledExactlyOnceWith(true);
  expect(first).toHaveBeenCalledTimes(1);
  expect(kill.mock.calls.every(([pid, signal]) => pid === -2345 && signal === 0)).toBe(true);
});

it('times out conservatively if root status is missing', async () => {
  vi.useFakeTimers();
  const { control, handle } = setup();
  vi.spyOn(control, 'write').mockImplementation(() => true);
  const done = vi.fn();
  handle.terminate(done);
  await vi.advanceTimersByTimeAsync(2000);
  expect(done).toHaveBeenCalledWith(false);
  expect(handle.scopeEmpty()).toBe(false);
});

it('does not synthesize success on launcher exit or invalid protocol', () => {
  vi.spyOn(process, 'kill').mockReturnValue(true);
  const { anchor, control, handle, events } = setup();
  control.emit('data', Buffer.from('spawn 4567\n'));
  anchor.emit('exit', 0, null);
  expect(events).toEqual([]);
  control.emit('data', Buffer.from('exit bananas\n'));
  expect(events).toEqual([['error', 'Invalid launcher protocol']]);
  expect(handle.scopeEmpty()).toBe(false);
});

it('does not confirm permission errors when probing the group', () => {
  vi.spyOn(process, 'kill').mockImplementation(() => { throw Object.assign(new Error(), { code: 'EPERM' }); });
  const { control, handle } = setup();
  control.emit('data', Buffer.from('spawn 4567\nexit 1\n'));
  expect(handle.scopeEmpty()).toBe(false);
});

it('treats premature control EOF as an error without inventing an exit', () => {
  const { control, events, handle } = setup();
  control.emit('data', Buffer.from('spawn 4567\n'));
  control.emit('end');
  expect(events).toEqual([['error', 'Launcher control channel closed before root status']]);
  expect(handle.scopeEmpty()).toBe(false);
});

it('reports launcher spawn errors as spawn failures', () => {
  const anchor = Object.assign(new EventEmitter(), { pid: undefined, stdin: null, stdout: null, stderr: null, stdio: [null, null, null, null] });
  spawn.mockReturnValue(anchor);
  const handle = spawnPosixScopedProcess({ launcher: '/missing', file: '/command', args: [] });
  const error = vi.fn();
  handle.child.on('error', error);
  anchor.emit('error', new Error('missing launcher'));
  expect(error).toHaveBeenCalledWith(expect.objectContaining({ message: 'missing launcher' }));
  expect(handle.scopeEmpty()).toBe(true);
});

it('reports exec failure immediately while retaining the scope until cleanup', async () => {
  vi.useFakeTimers();
  const kill = vi.spyOn(process, 'kill').mockReturnValue(true);
  const { anchor, control, events, handle } = setup();
  const write = vi.spyOn(control, 'write').mockImplementation(() => true);
  const errors = vi.fn();
  handle.child.on('error', errors);
  const owner = ownChildProcess(handle.child, { scopeEmpty: handle.scopeEmpty, terminate: handle.terminate });
  const errno = -[...getSystemErrorMap()].find(([, [name]]) => name === 'ENOENT')![0];
  control.emit('data', Buffer.from(`exec-error ${errno}\n`));
  expect(errors).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ code: 'ENOENT', errno: -errno, path: '/command' }));
  expect(events).toEqual([['error', 'spawn /command ENOENT']]);
  expect(await owner.physicalCompletion).toMatchObject({ kind: 'spawn-failure', error: { code: 'ENOENT' } });
  expect(owner.spawnFailed).toBe(true);
  expect(owner.treeConfirmed).toBe(false);
  expect(write).toHaveBeenCalledWith('K', expect.any(Function));
  anchor.stdout.emit('end'); anchor.stderr.emit('end');
  expect(events).toEqual([['error', 'spawn /command ENOENT'], ['close', null, null]]);
  await vi.advanceTimersByTimeAsync(2000);
  expect(owner.treeConfirmed).toBe(false);
  control.emit('close');
  kill.mockImplementation(() => { throw Object.assign(new Error(), { code: 'ESRCH' }); });
  await expect(owner.terminate(100)).resolves.toBe(true);
  expect(await owner.ownershipReleased).toBe(true);
  expect(errors).toHaveBeenCalledTimes(1);
  expect(kill.mock.calls.every(([pid, signal]) => pid === -2345 && signal === 0)).toBe(true);
});

it('releases a cancelled running root only after anchor exit and group disappearance', async () => {
  vi.useFakeTimers();
  const kill = vi.spyOn(process, 'kill').mockReturnValue(true);
  const { anchor, control, handle, events } = setup();
  vi.spyOn(control, 'write').mockImplementation(() => true);
  const owner = ownChildProcess(handle.child, { scopeEmpty: handle.scopeEmpty, terminate: handle.terminate });
  control.emit('data', Buffer.from('spawn 4567\n'));
  const termination = owner.terminate(2000);
  anchor.emit('exit', null, 'SIGKILL');
  control.emit('close');
  expect(events).toContainEqual(['exit', null, null]);
  expect(owner.exit).toEqual({ code: null, signal: null });
  expect(owner.treeConfirmed).toBe(false);
  await vi.advanceTimersByTimeAsync(25);
  expect(owner.treeConfirmed).toBe(false);
  kill.mockImplementation(() => { throw Object.assign(new Error(), { code: 'ESRCH' }); });
  await vi.advanceTimersByTimeAsync(25);
  await expect(termination).resolves.toBe(true);
  expect(owner.treeConfirmed).toBe(true);
  expect(kill.mock.calls.every(([pid, signal]) => pid === -2345 && signal === 0)).toBe(true);
});

it('reports unknown root status without error after stop closes control', async () => {
  vi.useFakeTimers();
  const kill = vi.spyOn(process, 'kill').mockReturnValue(true);
  const { anchor, control, handle, events } = setup();
  vi.spyOn(control, 'write').mockImplementation(() => true);
  control.emit('data', Buffer.from('spawn 4567\n'));
  const done = vi.fn();
  handle.terminate(done);
  control.emit('end');
  expect(events).toEqual([]);
  expect(handle.scopeEmpty()).toBe(false);
  control.emit('close');
  expect(events).toEqual([['exit', null, null]]);
  anchor.emit('exit', null, 'SIGKILL');
  expect(events).toEqual([['exit', null, null]]);
  await vi.advanceTimersByTimeAsync(25);
  expect(done).not.toHaveBeenCalled();
  kill.mockImplementation(() => { throw Object.assign(new Error(), { code: 'ESRCH' }); });
  await vi.advanceTimersByTimeAsync(25);
  expect(done).toHaveBeenCalledWith(true);
});

it('reports truncated protocol even when stopping', async () => {
  vi.useFakeTimers();
  vi.spyOn(process, 'kill').mockReturnValue(true);
  const { control, handle, events } = setup();
  vi.spyOn(control, 'write').mockImplementation(() => true);
  control.emit('data', Buffer.from('spawn 4567\n'));
  handle.terminate(() => {});
  control.emit('data', Buffer.from('exit '));
  control.emit('end');
  expect(events).toEqual([['error', 'Launcher control channel closed before root status']]);
  await vi.advanceTimersByTimeAsync(2000);
  expect(handle.scopeEmpty()).toBe(false);
});

it('waits for buffered root status after an unexpected anchor exit', () => {
  vi.spyOn(process, 'kill').mockReturnValue(true);
  const { anchor, control, handle, events } = setup();
  control.emit('data', Buffer.from('spawn 4567\n'));
  anchor.emit('exit', 1, null);
  expect(events).toEqual([]);
  control.emit('data', Buffer.from('exit 3\n'));
  control.emit('close');
  expect(events).toEqual([['exit', 3, null]]);
  expect(handle.scopeEmpty()).toBe(false);
});

it('retains ownership after anchor crash before root identity until ESRCH', async () => {
  const kill = vi.spyOn(process, 'kill').mockReturnValue(true);
  const { anchor, control, handle } = setup();
  const owner = ownChildProcess(handle.child, { scopeEmpty: handle.scopeEmpty, terminate: handle.terminate });
  control.emit('close');
  anchor.emit('exit', 1, null);
  expect(owner.spawnFailed).toBe(true);
  expect(owner.exit).toBeUndefined();
  expect(await owner.physicalCompletion).toMatchObject({ kind: 'spawn-failure', error: { message: 'Launcher control channel closed before root status' } });
  owner.checkScopeRelease();
  expect(owner.treeConfirmed).toBe(false);
  kill.mockImplementation(() => { throw Object.assign(new Error(), { code: 'ESRCH' }); });
  owner.checkScopeRelease();
  expect(await owner.waitForRelease(1)).toBe(true);
});

it('retains ownership on concurrent control error and cancellation before spawn', async () => {
  vi.useFakeTimers();
  const kill = vi.spyOn(process, 'kill').mockReturnValue(true);
  const { anchor, control, handle } = setup();
  vi.spyOn(control, 'write').mockImplementation(() => true);
  const owner = ownChildProcess(handle.child, { scopeEmpty: handle.scopeEmpty, terminate: handle.terminate });
  const termination = owner.terminate(2000);
  control.emit('error', new Error('control failure'));
  control.emit('close');
  expect(owner.spawnFailed).toBe(true);
  expect(owner.treeConfirmed).toBe(false);
  anchor.emit('exit', null, 'SIGKILL');
  await vi.advanceTimersByTimeAsync(25);
  expect(owner.treeConfirmed).toBe(false);
  kill.mockImplementation(() => { throw Object.assign(new Error(), { code: 'ESRCH' }); });
  await vi.advanceTimersByTimeAsync(25);
  await expect(termination).resolves.toBe(true);
});

it.each(['anchor 0\n', 'anchor 1\n', 'anchor 9007199254740992\n', 'spawn 4567\n', 'exit 0\n', 'exec-error 2\n', 'error pipe\n'])('rejects invalid first protocol message %s without probing the outer pid', line => {
  const kill = vi.spyOn(process, 'kill').mockImplementation(() => { throw Object.assign(new Error(), { code: 'ESRCH' }); });
  const { anchor, control, handle, events } = setup(false);
  control.emit('data', Buffer.from(line));
  anchor.emit('exit', 1, null);
  control.emit('close');
  expect(events).toContainEqual(['error', 'Invalid launcher protocol']);
  expect(handle.scopeEmpty()).toBe(false);
  expect(kill).not.toHaveBeenCalled();
});

it.each([
  ['error fork', 'exit'], ['error fork', 'close'],
  ['error setpgid', 'exit'], ['error setpgid', 'close'],
] as const)('reports pre-anchor %s immediately and waits for outer exit and control close (%s first)', async (line, first) => {
  vi.useFakeTimers();
  const kill = vi.spyOn(process, 'kill');
  const { anchor, control, handle, events } = setup(false);
  const write = vi.spyOn(control, 'write').mockImplementation(() => true);
  const owner = ownChildProcess(handle.child, { scopeEmpty: handle.scopeEmpty, terminate: handle.terminate });
  control.emit('data', Buffer.from(`${line}\n`));
  expect(events).toEqual([['error', `Launcher ${line}`]]);
  expect(await owner.physicalCompletion).toMatchObject({ kind: 'spawn-failure', error: { message: `Launcher ${line}` } });
  expect(owner.treeConfirmed).toBe(false);
  const done = owner.terminate(1000);
  if (first === 'exit') anchor.emit('exit', 125, null);
  else control.emit('close');
  expect(handle.scopeEmpty()).toBe(false);
  await vi.advanceTimersByTimeAsync(25);
  expect(owner.treeConfirmed).toBe(false);
  if (first === 'exit') control.emit('close');
  else anchor.emit('exit', 125, null);
  await vi.advanceTimersByTimeAsync(25);
  await expect(done).resolves.toBe(true);
  expect(await owner.ownershipReleased).toBe(true);
  expect(events).toEqual([['error', `Launcher ${line}`]]);
  expect(write).not.toHaveBeenCalled();
  expect(kill).not.toHaveBeenCalled();
});

it('reports the original pre-anchor control error immediately while retaining ownership', async () => {
  vi.useFakeTimers();
  const kill = vi.spyOn(process, 'kill');
  const { anchor, control, handle, events } = setup(false);
  const owner = ownChildProcess(handle.child, { scopeEmpty: handle.scopeEmpty, terminate: handle.terminate });
  const error = Object.assign(new Error('control failure'), { code: 'EIO' });
  control.emit('error', error);
  expect(await owner.physicalCompletion).toEqual({ kind: 'spawn-failure', error });
  expect(events).toEqual([['error', 'control failure']]);
  expect(owner.spawnFailed).toBe(true);
  expect(owner.treeConfirmed).toBe(false);
  anchor.stdout.emit('end'); anchor.stderr.emit('end');
  expect(events).toEqual([['error', 'control failure']]);
  control.emit('close');
  anchor.emit('exit', 1, null);
  expect(events).toEqual([['error', 'control failure'], ['close', null, null]]);
  expect(handle.scopeEmpty()).toBe(false);
  expect(owner.exit).toBeUndefined();
  expect(owner.treeConfirmed).toBe(false);
  const released = owner.waitForRelease(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(await released).toBeUndefined();
  expect(kill).not.toHaveBeenCalled();
});

it('reports a running root control error only once before unknown exit', () => {
  const { control, events } = setup();
  control.emit('data', Buffer.from('spawn 4567\n'));
  control.emit('error', new Error('control failure'));
  control.emit('close');
  expect(events).toEqual([['error', 'control failure'], ['exit', null, null]]);
});

it('rejects a repeated anchor and never substitutes its identity', () => {
  const kill = vi.spyOn(process, 'kill').mockImplementation(() => { throw Object.assign(new Error(), { code: 'ESRCH' }); });
  const { control, handle, events } = setup();
  control.emit('data', Buffer.from('spawn 4567\nanchor 6789\n'));
  expect(events).toEqual([['error', 'Invalid launcher protocol']]);
  expect(kill).not.toHaveBeenCalled();
  control.emit('close');
  expect(handle.scopeEmpty()).toBe(true);
  expect(kill).toHaveBeenCalledWith(-2345, 0);
});

it('keeps the scope unconfirmed when the outer exits but the inner control remains open', () => {
  const kill = vi.spyOn(process, 'kill').mockImplementation(() => { throw Object.assign(new Error(), { code: 'ESRCH' }); });
  const { anchor, control, handle, events } = setup();
  control.emit('data', Buffer.from('spawn 4567\n'));
  anchor.emit('exit', null, 'SIGKILL');
  expect(handle.scopeEmpty()).toBe(false);
  expect(events).toEqual([]);
  control.emit('data', Buffer.from('exit 0\n'));
  expect(events).toEqual([['exit', 0, null]]);
  expect(handle.scopeEmpty()).toBe(false);
  expect(kill).not.toHaveBeenCalled();
  control.emit('close');
  expect(handle.scopeEmpty()).toBe(true);
  expect(kill).toHaveBeenCalledWith(-2345, 0);
});

it('only probes a potentially reused anchor pgid with signal zero on retries', async () => {
  vi.useFakeTimers();
  const kill = vi.spyOn(process, 'kill').mockReturnValue(true);
  const { control, handle } = setup();
  vi.spyOn(control, 'write').mockImplementation(() => true);
  control.emit('data', Buffer.from('spawn 4567\nexit 0\n'));
  control.emit('close');
  const first = vi.fn();
  handle.terminate(first);
  await vi.advanceTimersByTimeAsync(2000);
  expect(first).toHaveBeenCalledWith(false);
  kill.mockImplementation(() => { throw Object.assign(new Error(), { code: 'ESRCH' }); });
  const second = vi.fn();
  handle.terminate(second);
  expect(second).toHaveBeenCalledWith(true);
  expect(kill.mock.calls.length).toBeGreaterThan(0);
  expect(kill.mock.calls.every(([pid, signal]) => pid === -2345 && signal === 0)).toBe(true);
});

it('releases a scoped owner when the launcher itself cannot start', async () => {
  const anchor = Object.assign(new EventEmitter(), { pid: undefined, stdin: null, stdout: null, stderr: null, stdio: [null, null, null, null] });
  spawn.mockReturnValue(anchor);
  const handle = spawnPosixScopedProcess({ launcher: '/missing', file: '/command', args: [] });
  const owner = ownChildProcess(handle.child, { scopeEmpty: handle.scopeEmpty, terminate: handle.terminate });
  anchor.emit('error', Object.assign(new Error('missing launcher'), { code: 'ENOENT' }));
  expect(await owner.physicalCompletion).toMatchObject({ kind: 'spawn-failure', error: { code: 'ENOENT' } });
  expect(await owner.ownershipReleased).toBe(true);
});
