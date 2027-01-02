import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

import * as probe from '../../utils/win32NativeProbe.js';
import {
  _resetCodexProcessRegistryForTests,
  listCodexProcessReapTargets,
  listRegisteredAgentProcessRoots,
  listRegisteredLocalAgentProcesses,
  listTaskExecutorProcesses,
  normalizeProcessExecutable,
  readInitialTaskHostIdentity,
  registerAgentProcess,
  registerCodexProcessRole,
  resolveAgentProcessRegistration,
  resolveCodexProcessRole,
  trackTaskExecutionProcess,
} from '../codex-process-registry.js';

beforeEach(() => {
  _resetCodexProcessRegistryForTests();
});

function mockProcessIdentity(result: probe.Win32NativeProcessIdentityResult) {
  const platform = process.platform;
  const read = vi.spyOn(probe, 'readWin32ProcessIdentityNative').mockReturnValue(result);
  onTestFinished(() => {
    Object.defineProperty(process, 'platform', { value: platform, configurable: true });
    read.mockRestore();
  });
  Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
}

describe('codex process registry', () => {
  it('tracks only live execution children without making them engine or cleanup targets', () => {
    const child = (pid?: number) =>
      Object.assign(new EventEmitter(), { pid, exitCode: null, signalCode: null }) as ChildProcess;
    const first = child(307);
    const second = child(307);
    trackTaskExecutionProcess(child(), 'codex', 'failed');
    trackTaskExecutionProcess(first, 'codex', 'build');
    const original = resolveAgentProcessRegistration(307, 'sample');
    expect(original).toMatchObject({
      kind: 'codex', role: 'task-executor', sessionId: 'build', registeredAtMs: expect.any(Number),
    });
    expect(listRegisteredLocalAgentProcesses()).toEqual([]);
    expect(listCodexProcessReapTargets()).toEqual([]);
    expect(resolveCodexProcessRole(307)).toBeNull();
    const unregisterEngine = registerCodexProcessRole(308, 'task-host', undefined, 'a');
    expect(listTaskExecutorProcesses()).toEqual([{ pid: 307, kind: 'codex' }]);
    unregisterEngine();
    first.emit('exit', 0, null);
    expect(resolveAgentProcessRegistration(307)).toBeNull();
    expect(listTaskExecutorProcesses()).toEqual([]);
    trackTaskExecutionProcess(second, 'claude', 'test');
    first.emit('close', 0, null);
    const replacement = resolveAgentProcessRegistration(307);
    expect(replacement).toMatchObject({ kind: 'claude', role: 'task-executor', sessionId: 'test' });
    expect(replacement?.instanceId).not.toBe(original?.instanceId);
    expect(listRegisteredLocalAgentProcesses()).toEqual([]);
    second.emit('close', 1, null);
    expect(resolveAgentProcessRegistration(307)).toBeNull();
  });

  it('keeps the dedicated session and registration time, protecting shared hosts', () => {
    registerCodexProcessRole(102, 'task-host', undefined, 'a');
    expect(resolveAgentProcessRegistration(102)).not.toHaveProperty('registeredAtMs');
    expect(resolveAgentProcessRegistration(102, 'sample')).toMatchObject({
      sessionId: 'a', registeredAtMs: expect.any(Number), role: 'task-host',
    });
    registerCodexProcessRole(103, 'task-host', undefined, null);
    expect(resolveAgentProcessRegistration(103)).toMatchObject({ role: 'shared', sessionId: null });
  });

  it('Windows 服务登记使用系统解析后的镜像路径', () => {
    mockProcessIdentity({
      status: 'ok', creationTimeTicks: '123', executablePath: 'D:\\v2\\codex.exe',
      commandLine: 'D:\\current\\codex.exe app-server',
    });
    registerCodexProcessRole(305, 'control-plane-service');
    expect(listRegisteredLocalAgentProcesses()).toEqual([
      { pid: 305, kind: 'codex', executablePath: 'd:\\v2\\codex.exe' },
    ]);
  });

  it('Windows 共享宿主通过目录联接启动时保留系统映像路径，不归属单一任务', () => {
    mockProcessIdentity({
      status: 'ok', creationTimeTicks: '456', executablePath: 'D:\\v2\\codex.exe',
      commandLine: 'D:\\current\\codex.exe app-server',
    });
    registerCodexProcessRole(306, 'task-host', undefined, null);
    expect(listRegisteredLocalAgentProcesses()).toEqual([
      { pid: 306, kind: 'codex', executablePath: 'd:\\v2\\codex.exe' },
    ]);
    expect(resolveAgentProcessRegistration(306, 'sample')).toMatchObject({ role: 'shared', sessionId: null });
  });

  it('登记角色并在 disposer 时清理', () => {
    const dispose = registerCodexProcessRole(101, 'task-host');
    expect(resolveCodexProcessRole(101)).toBe('task-host');
    dispose();
    dispose();
    expect(resolveCodexProcessRole(101)).toBeNull();
  });

  it('PID 复用后旧 disposer 不会删除新登记', () => {
    const disposeOld = registerCodexProcessRole(101, 'task-host');
    const disposeNew = registerCodexProcessRole(101, 'control-plane-service');
    disposeOld();
    expect(resolveCodexProcessRole(101)).toBe('control-plane-service');
    disposeNew();
    expect(resolveCodexProcessRole(101)).toBeNull();
  });

  it('同一 PID 的每次实际 spawn 都获得不同 generation，旧 disposer 不影响新实例', () => {
    const disposeOld = registerAgentProcess(202, 'claude', 'task-host');
    const oldRegistration = resolveAgentProcessRegistration(202);
    const disposeNew = registerAgentProcess(202, 'claude', 'task-host');
    const newRegistration = resolveAgentProcessRegistration(202);

    expect(oldRegistration).toMatchObject({ kind: 'claude', role: 'task-host' });
    expect(newRegistration).toMatchObject({ kind: 'claude', role: 'task-host' });
    expect(newRegistration?.instanceId).not.toBe(oldRegistration?.instanceId);

    disposeOld();
    expect(resolveAgentProcessRegistration(202)).toEqual(newRegistration);
    disposeNew();
    expect(resolveAgentProcessRegistration(202)).toBeNull();
  });

  it('登记的宿主 sessionId 随登记可查;未传时为 null,换 spawn 时随新值替换', () => {
    registerAgentProcess(203, 'pi', 'task-host');
    expect(resolveAgentProcessRegistration(203)?.sessionId).toBeNull();

    registerAgentProcess(204, 'pi', 'task-host', 'session-a');
    expect(resolveAgentProcessRegistration(204)?.sessionId).toBe('session-a');
    registerAgentProcess(204, 'pi', 'task-host', 'session-b');
    expect(resolveAgentProcessRegistration(204)?.sessionId).toBe('session-b');
  });

  it('未采集到 OS 身份时不附带 osIdentity 键，并规范化 Windows 可执行路径', () => {
    mockProcessIdentity({ status: 'missing' });
    const dispose = registerAgentProcess(999_991, 'claude', 'task-host', 'claude-task');
    try {
      const registration = resolveAgentProcessRegistration(999_991);
      expect(registration).not.toBeNull();
      expect('osIdentity' in registration!).toBe(false);
    } finally {
      dispose();
    }
    expect(normalizeProcessExecutable('\\\\?\\C:\\Tools\\Node.EXE', 'win32')).toBe('c:\\tools\\node.exe');
    expect(normalizeProcessExecutable('\\\\?\\UNC\\Server\\Share\\Node.EXE', 'win32')).toBe('\\\\server\\share\\node.exe');
  });

  it('Windows 原生身份探测失败时保持缺省不晚采样回填', () => {
    expect(
      readInitialTaskHostIdentity(4321, {
        platform: 'win32',
        readWindowsNative: () => ({ status: 'fallback' }),
      }),
    ).toBeNull();
    expect(
      readInitialTaskHostIdentity(4321, {
        platform: 'win32',
        readWindowsNative: () => ({ status: 'missing' }),
      }),
    ).toBeNull();
    const ok = readInitialTaskHostIdentity(4321, {
      platform: 'win32',
      readWindowsNative: () => ({
        status: 'ok',
        creationTimeTicks: '639000000000000000',
        executablePath: '\\\\?\\C:\\Tools\\Node.EXE',
        commandLine: '"C:\\Tools\\Node.EXE" app.js',
      }),
    });
    expect(ok?.start).toBe('639000000000000000');
    expect(ok?.executable).toBe('c:\\tools\\node.exe');
    expect(ok?.commandHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('仅列出未退出的 claude 与 codex 登记进程', () => {
    mockProcessIdentity({ status: 'missing' });
    registerAgentProcess(301, 'claude', 'task-host');
    registerAgentProcess(302, 'pi', 'task-host');
    registerAgentProcess(303, 'acp', 'task-host');
    registerCodexProcessRole(304, 'control-plane-service', { exitCode: null, signalCode: null } as never);
    registerCodexProcessRole(305, 'control-plane-service', { exitCode: 0, signalCode: null } as never);
    registerCodexProcessRole(306, 'control-plane-service', { exitCode: null, signalCode: 'SIGTERM' } as never);
    expect(listRegisteredLocalAgentProcesses()).toEqual([
      { pid: 301, kind: 'claude' },
      { pid: 304, kind: 'codex' },
    ]);
  });

  it('列出所有登记的根进程时排除已退出的 codex 子进程句柄', () => {
    mockProcessIdentity({ status: 'missing' });
    registerAgentProcess(401, 'claude', 'task-host');
    registerAgentProcess(402, 'pi', 'task-host');
    registerAgentProcess(403, 'acp', 'task-host');
    registerAgentProcess(404, 'claude', 'task-executor', 'task');
    registerCodexProcessRole(405, 'task-host', { exitCode: null, signalCode: null } as never, 'task');
    registerCodexProcessRole(406, 'task-host', { exitCode: 0, signalCode: null } as never, 'task');
    registerCodexProcessRole(407, 'control-plane-service', { exitCode: null, signalCode: 'SIGTERM' } as never);
    expect(listRegisteredAgentProcessRoots()).toEqual([
      { pid: 401, kind: 'claude' },
      { pid: 402, kind: 'pi' },
      { pid: 403, kind: 'acp' },
      { pid: 404, kind: 'claude' },
      { pid: 405, kind: 'codex' },
    ]);
  });
});
