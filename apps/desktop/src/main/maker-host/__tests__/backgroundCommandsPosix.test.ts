import { EventEmitter } from 'node:events';
import { writeSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { afterEach, expect, it, vi } from 'vitest';
import { createBackgroundCommandService } from '../background-commands.js';
import * as scoped from '../../scheduler-host/posix-scoped-process.js';
import { createTestLogDir, removeTestLogDir, noopLogger } from './backgroundCommandsTestHarness.js';

const platform = process.platform;
afterEach(() => {
  Object.defineProperty(process, 'platform', { value: platform });
  vi.restoreAllMocks();
});

it('fails closed when the POSIX launcher is missing', async () => {
  const dir = await createTestLogDir();
  Object.defineProperty(process, 'platform', { value: 'linux' });
  const spawn = vi.spyOn(scoped, 'spawnPosixScopedProcess');
  const service = createBackgroundCommandService({ resolveLogDir: () => dir, enqueueReport: vi.fn(), logger: noopLogger });
  try {
    expect(await service.start({ sessionId: 's', command: 'echo test', cwd: dir })).toMatchObject({ ok: false, errorCode: 'SPAWN_FAILED' });
    expect(spawn).not.toHaveBeenCalled();
    expect(service.ownedCount()).toBe(0);
  } finally {
    await service.dispose();
    await removeTestLogDir(dir);
  }
});

it('preserves natural descendant lifetime and the slot after root exit', async () => {
  const dir = await createTestLogDir();
  Object.defineProperty(process, 'platform', { value: 'linux' });
  const child = Object.assign(new EventEmitter(), { pid: 456, stdin: null, stdout: null, stderr: null });
  let empty = false;
  const terminate = vi.fn((settled: (confirmed: boolean) => void) => { empty = true; settled(true); });
  vi.spyOn(scoped, 'spawnPosixScopedProcess').mockImplementation(options => {
    expect(options.launcher).toBe('/launcher');
    expect(options.stdio?.[0]).toBe('ignore');
    expect(options.stdio?.[1]).toBe(options.stdio?.[2]);
    writeSync(options.stdio![1] as number, 'stdout and stderr\n');
    return { child, scopeEmpty: () => empty, terminate };
  });
  const service = createBackgroundCommandService({ resolveLogDir: () => dir, enqueueReport: vi.fn(), logger: noopLogger, posixScopeLauncher: '/launcher', startGraceMs: 0 });
  try {
    const started = await service.start({ sessionId: 's', command: 'echo test', cwd: dir });
    expect(started.ok).toBe(true);
    if (!started.ok) throw new Error(started.message);
    expect(await readFile(started.logPath, 'utf8')).toBe('stdout and stderr\n');
    child.emit('exit', 0, null);
    await vi.waitFor(() => expect(service.runningCount()).toBe(1));
    expect(terminate).not.toHaveBeenCalled();
    empty = true;
    await service.whenReleased();
    expect(service.runningCount()).toBe(0);
    expect(terminate).not.toHaveBeenCalled();
  } finally {
    empty = true;
    await service.dispose();
    await removeTestLogDir(dir);
  }
});

it('keeps spawn failures owned until the POSIX scope is confirmed empty', async () => {
  const dir = await createTestLogDir();
  Object.defineProperty(process, 'platform', { value: 'linux' });
  const child = Object.assign(new EventEmitter(), { pid: undefined, stdin: null, stdout: null, stderr: null });
  let empty = false;
  const terminate = vi.fn((settled: (confirmed: boolean) => void) => settled(false));
  vi.spyOn(scoped, 'spawnPosixScopedProcess').mockReturnValue({ child, scopeEmpty: () => empty, terminate });
  const service = createBackgroundCommandService({ resolveLogDir: () => dir, enqueueReport: vi.fn(), logger: noopLogger, posixScopeLauncher: '/launcher', startGraceMs: 0 });
  try {
    await service.start({ sessionId: 's', command: 'echo test', cwd: dir });
    child.emit('error', new Error('exec failed'));
    await vi.waitFor(() => expect(terminate).toHaveBeenCalled());
    expect(service.ownedCount()).toBe(1);
    empty = true;
    await service.whenReleased();
  } finally {
    empty = true;
    await service.dispose();
    await removeTestLogDir(dir);
  }
});

it('reports an unconfirmed release without returning its slot', async () => {
  const dir = await createTestLogDir();
  Object.defineProperty(process, 'platform', { value: 'linux' });
  const child = Object.assign(new EventEmitter(), { pid: 456, stdin: null, stdout: null, stderr: null });
  let empty = false;
  vi.spyOn(scoped, 'spawnPosixScopedProcess').mockReturnValue({
    child,
    scopeEmpty: () => empty,
    terminate: settled => settled(false),
  });
  const service = createBackgroundCommandService({ resolveLogDir: () => dir, enqueueReport: vi.fn(), logger: noopLogger, posixScopeLauncher: '/launcher', startGraceMs: 7000 });
  try {
    const starting = service.start({ sessionId: 's', command: 'echo test', cwd: dir });
    child.emit('exit', 7, null);
    const result = await starting;
    expect(result).toMatchObject({ ok: true, completed: { code: 7, treeUnconfirmed: true } });
    expect(service.runningCount()).toBe(1);
    empty = true;
    await service.whenReleased();
  } finally {
    empty = true;
    await service.dispose();
    await removeTestLogDir(dir);
  }
}, 10000);

it.each(['nonzero', 'timeout', 'dispose'])('uses scoped termination for %s', async reason => {
  const dir = await createTestLogDir();
  Object.defineProperty(process, 'platform', { value: 'linux' });
  const child = Object.assign(new EventEmitter(), { pid: 456, stdin: null, stdout: null, stderr: null });
  let empty = false;
  const terminate = vi.fn((settled: (confirmed: boolean) => void) => {
    empty = true;
    if (reason !== 'nonzero') child.emit('exit', null, 'SIGKILL');
    settled(true);
  });
  vi.spyOn(scoped, 'spawnPosixScopedProcess').mockReturnValue({ child, scopeEmpty: () => empty, terminate });
  const service = createBackgroundCommandService({ resolveLogDir: () => dir, enqueueReport: vi.fn(), logger: noopLogger, posixScopeLauncher: '/launcher', startGraceMs: 0 });
  try {
    expect((await service.start({ sessionId: 's', command: 'sleep 30', cwd: dir, timeoutMs: 1000 })).ok).toBe(true);
    if (reason === 'nonzero') child.emit('exit', 7, null);
    if (reason === 'dispose') await service.dispose();
    await vi.waitFor(() => expect(terminate).toHaveBeenCalledTimes(1), { timeout: 3000 });
    await service.whenReleased();
  } finally {
    await service.dispose();
    await removeTestLogDir(dir);
  }
});
