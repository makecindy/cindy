import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterEach, expect, it, vi } from 'vitest';

const spawnScoped = vi.hoisted(() => vi.fn());
vi.mock('../posix-scoped-process.js', () => ({ spawnPosixScopedProcess: spawnScoped }));
import { spawnResidentProcess } from '../resident-process.js';
import { ResidentScriptExecutor } from '../resident-script-runner.js';

function handle() {
  return {
    child: Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() }),
    scopeEmpty: vi.fn(() => false),
    terminate: vi.fn(),
  };
}

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); spawnScoped.mockReset(); });

it('uses the scoped launcher with shell command and preserves its termination handle', () => {
  vi.stubGlobal('process', Object.defineProperty(Object.create(process), 'platform', { value: 'linux' }));
  const scoped = handle();
  spawnScoped.mockReturnValue(scoped);
  const env = { TEST: 'yes' };
  expect(spawnResidentProcess('echo hi', '/work', env, undefined, '/launcher')).toBe(scoped);
  expect(spawnScoped).toHaveBeenCalledWith({ file: '/bin/sh', args: ['-c', 'echo hi'], cwd: '/work', env, launcher: '/launcher' });
  vi.unstubAllGlobals();
});

it('fails closed when no launcher path is supplied', () => {
  vi.stubGlobal('process', Object.defineProperty(Object.create(process), 'platform', { value: 'linux' }));
  expect(() => spawnResidentProcess('echo hi', undefined, {}, undefined)).toThrow('POSIX scope launcher path is required');
  expect(spawnScoped).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
});

it('forwards the executor launcher path to the scoped process', () => {
  vi.stubGlobal('process', Object.defineProperty(Object.create(process), 'platform', { value: 'linux' }));
  const scoped = handle();
  spawnScoped.mockReturnValue(scoped);
  const executor = new ResidentScriptExecutor({
    schedule: { id: 'id', name: 'test', scriptConfig: { command: 'echo hi' } },
    posixScopeLauncher: '/launcher', runId: 'run', firedAt: 0, heartbeatIntervalMs: 1000,
    handleCall: async () => null, onReady: vi.fn(), onHeartbeat: vi.fn(), onComplete: vi.fn(),
    onViolation: vi.fn(), onExit: vi.fn(),
  });
  executor.start();
  expect(spawnScoped).toHaveBeenCalledWith(expect.objectContaining({ launcher: '/launcher' }));
  expect(scoped.child.stdin.read()?.toString()).toContain('"lifecycle":"resident"');
  vi.unstubAllGlobals();
});
