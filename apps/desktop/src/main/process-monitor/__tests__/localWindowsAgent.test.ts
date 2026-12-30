import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: {
    getPath: vi.fn(() => ''),
    isPackaged: false,
  },
}));

vi.mock('../../logger', () => ({
  createLogger: () => ({
    info: vi.fn(),
    warn: vi.fn(),
    debug: vi.fn(),
    error: vi.fn(),
  }),
}));

vi.mock('../../maker-host/logger-adapter.js', () => ({
  desktopMakerLogger: {
    child: () => ({
      info: vi.fn(),
      warn: vi.fn(),
    }),
  },
}));

import {
  buildWindowsScanScript,
  parseWindowsAgentProcesses,
} from '../../agent-process-priority.js';
import { killPinnedWindowsProcessTreeAsync } from '../../claude-orphan-reaper.js';
import * as win32NativeProbe from '../../utils/win32NativeProbe.js';
import * as codexProcessRegistry from '../codex-process-registry.js';
import {
  buildChildrenByParent,
  parseWindowsProcessTable,
  type OsProcessRow,
  type OsProcessSnapshot,
} from '../agent-scan.js';
import {
  _resetCodexProcessRegistryForTests,
  listRegisteredLocalAgentProcesses,
  registerAgentProcess,
  resolveAgentProcessRegistration,
  type AgentProcessRegistration,
  type RegisteredLocalAgentProcess,
} from '../codex-process-registry.js';
import { localWindowsAgentKind } from '../localWindowsAgent.js';
import { createProcessMonitorSampler } from '../sampler.js';
import {
  createAgentProcessTermination,
  createAsyncWindowsAgentProcessTermination,
} from '../terminateAgentCore.js';
import { WINDOWS_PROCESS_SCAN_SCRIPT } from '../windowsProcessScanProtocol.js';

const SELF_PID = 1000;
const START_V1 = '638901092960000000';
const START_V2 = '638901092970000000';
const EXE_JUNCTION = 'C:\\Users\\dev\\scoop\\apps\\codex\\current\\codex.exe';
const EXE_V1 = 'C:\\Users\\dev\\scoop\\apps\\codex\\1.0.0\\codex.exe';
const EXE_V2 = 'C:\\Users\\dev\\scoop\\apps\\codex\\2.0.0\\codex.exe';
const CMD_V1 = `"${EXE_JUNCTION}" app-server`;
const CMD_HASH_V1 = createHash('sha256').update(CMD_V1).digest('hex');

function osRow(partial: Partial<OsProcessRow> & { pid: number; ppid: number }): OsProcessRow {
  return {
    state: null,
    cmdLineLower: CMD_V1.toLowerCase(),
    executablePath: EXE_JUNCTION,
    memoryKb: 1024,
    cpuPercent: 5,
    cpuTimeMs: null,
    startIdentity: START_V1,
    ...partial,
  };
}

function snapshotOf(rows: OsProcessRow[]): OsProcessSnapshot {
  return { rows, childrenByParent: buildChildrenByParent(rows) };
}

function makeRegistration(
  overrides: Partial<AgentProcessRegistration> = {},
): AgentProcessRegistration {
  return {
    kind: 'codex',
    role: 'task-host',
    sessionId: 'sess-1',
    instanceId: 'inst-v1',
    osIdentity: {
      start: START_V1,
      executable: EXE_V1.toLowerCase(),
      commandHash: CMD_HASH_V1,
    },
    ...overrides,
  };
}

function makeEntry(
  overrides: Partial<RegisteredLocalAgentProcess> = {},
): RegisteredLocalAgentProcess {
  return {
    pid: 2001,
    kind: 'codex',
    executablePath: EXE_V1.toLowerCase(),
    ...overrides,
  };
}

function runPriorityParse(
  stdout: string,
  entries: readonly RegisteredLocalAgentProcess[],
  registrationByPid: (pid: number) => AgentProcessRegistration | null,
) {
  return parseWindowsAgentProcesses(stdout, SELF_PID, [], entries.map((entry) => {
    const reg = registrationByPid(entry.pid);
    return reg?.osIdentity && entry.osIdentity === undefined
      ? { ...entry, osIdentity: reg.osIdentity }
      : entry;
  }));
}

function removeDirectoryJunction(junctionPath: string): void {
  if (!fs.existsSync(junctionPath)) return;
  try {
    fs.rmdirSync(junctionPath);
    return;
  } catch {
  }
  try {
    execFileSync('cmd.exe', ['/c', 'rmdir', junctionPath], { windowsHide: true, stdio: 'pipe' });
  } catch {
  }
}

async function waitForProcessIdentity(pid: number, timeoutMs = 5_000, pollMs = 25): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (win32NativeProbe.readWin32ProcessIdentityNative(pid).status === 'ok') return;
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
  throw new Error(`process identity did not become readable for pid ${pid}`);
}

async function waitForExit(child: ChildProcess, timeoutMs = 5_000): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) return true;
  return await new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => resolve(false), timeoutMs);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve(true);
    });
  });
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const readRegisteredProcessIdentityForHostPlatform = codexProcessRegistry.readRegisteredProcessIdentity;

beforeEach(() => {
  _resetCodexProcessRegistryForTests();
  vi.spyOn(codexProcessRegistry, 'readRegisteredProcessIdentity').mockImplementation((pid, options) => {
    if (process.platform === 'win32') return readRegisteredProcessIdentityForHostPlatform(pid, options);
    const native = win32NativeProbe.readWin32ProcessIdentityNative(pid);
    if (native.status !== 'ok') return null;
    return {
      start: native.creationTimeTicks,
      executable: win32NativeProbe.normalizeWin32ExecutablePath(native.executablePath),
      commandHash: createHash('sha256').update(native.commandLine).digest('hex'),
    };
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  _resetCodexProcessRegistryForTests();
});

describe('localWindowsAgent junction matching and identity guards', () => {
  it('普通路径启动时，按 PID 原生读取次数为 0（采样、终止与优先级）', async () => {
    const nativeSpy = vi.spyOn(win32NativeProbe, 'readWin32ProcessIdentityNative');
    const row = osRow({
      pid: 2001,
      ppid: SELF_PID,
      executablePath: EXE_V1,
      cmdLineLower: `"${EXE_V1}" app-server`.toLowerCase(),
      startIdentity: START_V1,
    });
    const reg = makeRegistration();
    const entries = [makeEntry()];

    expect(localWindowsAgentKind(row, reg, entries)).toBe('codex');
    expect(
      runPriorityParse(
        `LOCAL|2001|${SELF_PID}|${EXE_V1}|"${EXE_V1}" app-server`,
        entries,
        () => reg,
      ),
    ).toEqual([{ pid: 2001, kind: 'codex' }]);
    expect(nativeSpy).toHaveBeenCalledTimes(0);
  });

  it('联接启动后改指新版本或删掉联接，旧进程在采样、同步/异步终止与优先级中仍全部匹配，新版本进程不受影响', async () => {
    const regV1 = makeRegistration();
    const entries = [makeEntry()];
    const rowV1 = osRow({ pid: 2001, ppid: SELF_PID, executablePath: EXE_JUNCTION, startIdentity: START_V1 });
    const rowV2 = osRow({
      pid: 2002,
      ppid: SELF_PID,
      executablePath: EXE_JUNCTION,
      startIdentity: START_V2,
    });

    vi.spyOn(win32NativeProbe, 'readWin32ProcessIdentityNative').mockImplementation((pid) => {
      if (pid === 2001) {
        return {
          status: 'ok',
          creationTimeTicks: START_V1,
          executablePath: EXE_V1,
          commandLine: CMD_V1,
        };
      }
      if (pid === 2002) {
        return {
          status: 'ok',
          creationTimeTicks: START_V2,
          executablePath: EXE_V2,
          commandLine: CMD_V1,
        };
      }
      return { status: 'missing' };
    });

    const sampler = createProcessMonitorSampler({
      getMetrics: () => [],
      scanOsProcesses: async () => snapshotOf([rowV1, rowV2]),
      describeRendererProcess: () => null,
      listLocalAgentProcesses: () => entries,
      classify: () => null,
      resolveAgentProcessRegistration: (pid) => (pid === 2001 ? regV1 : null),
      selfPid: SELF_PID,
      log: { warn: vi.fn() },
    });
    const sample = await sampler.sample();
    expect(sample.entries).toMatchObject([
      { pid: 2001, kind: 'agent-codex', terminable: true, processInstanceId: 'inst-v1' },
    ]);
    expect(sample.entries.find((e) => e.pid === 2002)).toBeUndefined();

    expect(
      runPriorityParse(
        [
          `LOCAL|2001|${SELF_PID}|${EXE_JUNCTION}|${CMD_V1}`,
          `LOCAL|2002|${SELF_PID}|${EXE_JUNCTION}|${CMD_V1}`,
        ].join('\n'),
        entries,
        (pid) => (pid === 2001 ? regV1 : null),
      ),
    ).toEqual([{ pid: 2001, kind: 'codex' }]);

    const killSync = vi.fn().mockReturnValue({ status: 'terminated' });
    const terminateSync = createAgentProcessTermination({
      selfPid: SELF_PID,
      listLocalAgentProcesses: () => entries,
      classify: () => null,
      isAcpHarnessCmd: () => false,
      resolveAgentRegistration: (pid) => (pid === 2001 ? regV1 : null),
      ownershipScanSync: () => snapshotOf([rowV1, rowV2]),
      killTree: killSync,
      signalProcess: vi.fn(),
      platform: 'win32',
      log: { info: vi.fn(), warn: vi.fn() },
    });
    expect(terminateSync({ pid: 2001, processInstanceId: 'inst-v1' })).toEqual({
      pid: 2001,
      kind: 'codex',
    });
    expect(killSync).toHaveBeenCalledWith(2001, expect.any(Map), regV1.osIdentity);
    expect(() => terminateSync({ pid: 2002, processInstanceId: 'inst-v1' })).toThrow('NOT_FOUND');

    const killAsync = vi.fn().mockResolvedValue({ status: 'terminated' });
    const terminateAsync = createAsyncWindowsAgentProcessTermination({
      selfPid: SELF_PID,
      listLocalAgentProcesses: () => entries,
      classify: () => null,
      isAcpHarnessCmd: () => false,
      resolveAgentRegistration: (pid) => (pid === 2001 ? regV1 : null),
      ownershipScan: async () => snapshotOf([rowV1, rowV2]),
      killTreeAsync: killAsync,
      readIdentityAsync: async () => regV1.osIdentity ?? null,
      log: { info: vi.fn(), warn: vi.fn() },
    });
    await expect(terminateAsync({ pid: 2001, processInstanceId: 'inst-v1' })).resolves.toEqual({
      pid: 2001,
      kind: 'codex',
    });
    expect(killAsync).toHaveBeenCalledWith(2001, regV1.osIdentity);
    await expect(terminateAsync({ pid: 2002, processInstanceId: 'inst-v1' })).rejects.toThrow(
      'NOT_FOUND',
    );
  });

  it('PID 被复用（真实路径相同但启动时间不同）：采样、同步/异步终止、优先级三处都不匹配', async () => {
    const reg = makeRegistration();
    const entries = [makeEntry()];
    const rowReused = osRow({
      pid: 2001,
      ppid: SELF_PID,
      executablePath: EXE_JUNCTION,
      startIdentity: START_V2,
    });
    const rowStaleScan = osRow({
      pid: 2001,
      ppid: SELF_PID,
      executablePath: EXE_JUNCTION,
      startIdentity: START_V1,
    });

    vi.spyOn(win32NativeProbe, 'readWin32ProcessIdentityNative').mockReturnValue({
      status: 'ok',
      creationTimeTicks: START_V2,
      executablePath: EXE_V1,
      commandLine: CMD_V1,
    });

    expect(localWindowsAgentKind(rowReused, reg, entries)).toBeNull();
    expect(localWindowsAgentKind(rowStaleScan, reg, entries)).toBeNull();
    expect(
      runPriorityParse(
        `LOCAL|2001|${SELF_PID}|${EXE_JUNCTION}|${CMD_V1}`,
        entries,
        () => reg,
      ),
    ).toEqual([]);

    const killSync = vi.fn().mockReturnValue({ status: 'terminated' });
    const terminateSync = createAgentProcessTermination({
      selfPid: SELF_PID,
      listLocalAgentProcesses: () => entries,
      classify: () => null,
      isAcpHarnessCmd: () => false,
      resolveAgentRegistration: () => reg,
      ownershipScanSync: () => snapshotOf([rowReused]),
      killTree: killSync,
      signalProcess: vi.fn(),
      platform: 'win32',
      log: { info: vi.fn(), warn: vi.fn() },
    });
    expect(() => terminateSync({ pid: 2001, processInstanceId: 'inst-v1' })).toThrow('NOT_FOUND');
    expect(killSync).not.toHaveBeenCalled();

    const killAsync = vi.fn().mockResolvedValue({ status: 'terminated' });
    const terminateAsync = createAsyncWindowsAgentProcessTermination({
      selfPid: SELF_PID,
      listLocalAgentProcesses: () => entries,
      classify: () => null,
      isAcpHarnessCmd: () => false,
      resolveAgentRegistration: () => reg,
      ownershipScan: async () => snapshotOf([rowStaleScan]),
      killTreeAsync: killAsync,
      readIdentityAsync: async () => ({
        start: START_V2,
        executable: EXE_V1.toLowerCase(),
        commandHash: CMD_HASH_V1,
      }),
      log: { info: vi.fn(), warn: vi.fn() },
    });
    await expect(terminateAsync({ pid: 2001, processInstanceId: 'inst-v1' })).rejects.toThrow(
      'NOT_FOUND',
    );
    expect(killAsync).not.toHaveBeenCalled();
  });

  it('启动时间相同但真实路径不同：三处都不匹配', async () => {
    const reg = makeRegistration();
    const entries = [makeEntry()];
    const row = osRow({
      pid: 2001,
      ppid: SELF_PID,
      executablePath: EXE_JUNCTION,
      startIdentity: START_V1,
    });

    vi.spyOn(win32NativeProbe, 'readWin32ProcessIdentityNative').mockReturnValue({
      status: 'ok',
      creationTimeTicks: START_V1,
      executablePath: EXE_V2,
      commandLine: CMD_V1,
    });

    expect(localWindowsAgentKind(row, reg, entries)).toBeNull();
    expect(
      runPriorityParse(
        `LOCAL|2001|${SELF_PID}|${EXE_JUNCTION}|${CMD_V1}`,
        entries,
        () => reg,
      ),
    ).toEqual([]);

    const killAsync = vi.fn().mockResolvedValue({ status: 'terminated' });
    const terminateAsync = createAsyncWindowsAgentProcessTermination({
      selfPid: SELF_PID,
      listLocalAgentProcesses: () => entries,
      classify: () => null,
      isAcpHarnessCmd: () => false,
      resolveAgentRegistration: () => reg,
      ownershipScan: async () => snapshotOf([row]),
      killTreeAsync: killAsync,
      readIdentityAsync: async () => ({
        start: START_V1,
        executable: EXE_V2.toLowerCase(),
        commandHash: CMD_HASH_V1,
      }),
      log: { info: vi.fn(), warn: vi.fn() },
    });
    await expect(terminateAsync({ pid: 2001, processInstanceId: 'inst-v1' })).rejects.toThrow(
      'NOT_FOUND',
    );
    expect(killAsync).not.toHaveBeenCalled();
  });

  it.each<readonly [string, win32NativeProbe.Win32NativeProcessIdentityResult]>([
    ['原生读取失败(fallback)', { status: 'fallback' }],
    ['进程已退出(missing)', { status: 'missing' }],
  ])(
    '按 PID %s：不显示为可终止、不终止、不抛错；下次读取恢复后立即重新认出',
    async (_label, failedProbe) => {
      const reg = makeRegistration();
      const entries = [makeEntry()];
      const row = osRow({
        pid: 2001,
        ppid: SELF_PID,
        executablePath: EXE_JUNCTION,
        startIdentity: START_V1,
      });

      let currentProbe: win32NativeProbe.Win32NativeProcessIdentityResult = failedProbe;
      vi.spyOn(win32NativeProbe, 'readWin32ProcessIdentityNative').mockImplementation(
        () => currentProbe,
      );

      const sampler = createProcessMonitorSampler({
        getMetrics: () => [],
        scanOsProcesses: async () => snapshotOf([row]),
        describeRendererProcess: () => null,
        listLocalAgentProcesses: () => entries,
        classify: () => null,
        resolveAgentProcessRegistration: () => reg,
        selfPid: SELF_PID,
        log: { warn: vi.fn() },
      });
      expect((await sampler.sample()).entries).toEqual([]);
      expect(
        runPriorityParse(
          `LOCAL|2001|${SELF_PID}|${EXE_JUNCTION}|${CMD_V1}`,
          entries,
          () => reg,
        ),
      ).toEqual([]);

      const killSync = vi.fn().mockReturnValue({ status: 'terminated' });
      const terminateSync = createAgentProcessTermination({
        selfPid: SELF_PID,
        listLocalAgentProcesses: () => entries,
        classify: () => null,
        isAcpHarnessCmd: () => false,
        resolveAgentRegistration: () => reg,
        ownershipScanSync: () => snapshotOf([row]),
        killTree: killSync,
        signalProcess: vi.fn(),
        platform: 'win32',
        log: { info: vi.fn(), warn: vi.fn() },
      });
      expect(() => terminateSync({ pid: 2001, processInstanceId: 'inst-v1' })).toThrow('NOT_FOUND');
      expect(killSync).not.toHaveBeenCalled();

      currentProbe = {
        status: 'ok',
        creationTimeTicks: START_V1,
        executablePath: EXE_V1,
        commandLine: CMD_V1,
      };
      expect((await sampler.sample()).entries).toMatchObject([
        { pid: 2001, kind: 'agent-codex', terminable: true },
      ]);
      expect(
        runPriorityParse(
          `LOCAL|2001|${SELF_PID}|${EXE_JUNCTION}|${CMD_V1}`,
          entries,
          () => reg,
        ),
      ).toEqual([{ pid: 2001, kind: 'codex' }]);
      expect(terminateSync({ pid: 2001, processInstanceId: 'inst-v1' })).toEqual({
        pid: 2001,
        kind: 'codex',
      });
    },
  );

  it('扫描之后、终止之前进程换了：同步与异步终止均返回 NOT_FOUND 且不调用终止', async () => {
    const reg = makeRegistration();
    const entries = [makeEntry()];
    const row = osRow({
      pid: 2001,
      ppid: SELF_PID,
      executablePath: EXE_JUNCTION,
      startIdentity: START_V1,
    });

    const nativeSpy = vi
      .spyOn(win32NativeProbe, 'readWin32ProcessIdentityNative')
      .mockReturnValueOnce({
        status: 'ok',
        creationTimeTicks: START_V1,
        executablePath: EXE_V1,
        commandLine: CMD_V1,
      })
      .mockReturnValueOnce({
        status: 'ok',
        creationTimeTicks: START_V2,
        executablePath: EXE_V1,
        commandLine: CMD_V1,
      });

    const killSync = vi.fn().mockReturnValue({ status: 'terminated' });
    const terminateSync = createAgentProcessTermination({
      selfPid: SELF_PID,
      listLocalAgentProcesses: () => entries,
      classify: () => null,
      isAcpHarnessCmd: () => false,
      resolveAgentRegistration: () => reg,
      ownershipScanSync: () => snapshotOf([row]),
      killTree: killSync,
      signalProcess: vi.fn(),
      platform: 'win32',
      log: { info: vi.fn(), warn: vi.fn() },
    });
    expect(() => terminateSync({ pid: 2001, processInstanceId: 'inst-v1' })).toThrow('NOT_FOUND');
    expect(killSync).not.toHaveBeenCalled();

    nativeSpy.mockReturnValue({
      status: 'ok',
      creationTimeTicks: START_V1,
      executablePath: EXE_V1,
      commandLine: CMD_V1,
    });
    const killAsync = vi.fn().mockResolvedValue({ status: 'terminated' });
    const terminateAsync = createAsyncWindowsAgentProcessTermination({
      selfPid: SELF_PID,
      listLocalAgentProcesses: () => entries,
      classify: () => null,
      isAcpHarnessCmd: () => false,
      resolveAgentRegistration: () => reg,
      ownershipScan: async () => snapshotOf([row]),
      killTreeAsync: killAsync,
      readIdentityAsync: async () => ({
        start: START_V2,
        executable: EXE_V1.toLowerCase(),
        commandHash: CMD_HASH_V1,
      }),
      log: { info: vi.fn(), warn: vi.fn() },
    });
    await expect(terminateAsync({ pid: 2001, processInstanceId: 'inst-v1' })).rejects.toThrow(
      'NOT_FOUND',
    );
    expect(killAsync).not.toHaveBeenCalled();
  });

  it('没有 osIdentity 且两边都是联接路径时：行为与原逻辑一致（能显示但不可终止，优先级字符串匹配不调原生读取）', async () => {
    const nativeSpy = vi.spyOn(win32NativeProbe, 'readWin32ProcessIdentityNative');
    const regWithoutOsId = makeRegistration({ osIdentity: null });
    const entries = [makeEntry({ executablePath: EXE_JUNCTION })];
    const row = osRow({
      pid: 2001,
      ppid: SELF_PID,
      executablePath: EXE_JUNCTION,
      startIdentity: START_V1,
    });

    const sampler = createProcessMonitorSampler({
      getMetrics: () => [],
      scanOsProcesses: async () => snapshotOf([row]),
      describeRendererProcess: () => null,
      listLocalAgentProcesses: () => entries,
      classify: () => null,
      resolveAgentProcessRegistration: () => regWithoutOsId,
      selfPid: SELF_PID,
      log: { warn: vi.fn() },
    });
    expect((await sampler.sample()).entries).toMatchObject([
      { pid: 2001, kind: 'agent-codex', terminable: false },
    ]);
    expect(
      runPriorityParse(
        `LOCAL|2001|${SELF_PID}|${EXE_JUNCTION}|${CMD_V1}`,
        entries,
        () => regWithoutOsId,
      ),
    ).toEqual([{ pid: 2001, kind: 'codex' }]);
    expect(nativeSpy).toHaveBeenCalledTimes(0);

    const killSync = vi.fn().mockReturnValue({ status: 'terminated' });
    const terminateSync = createAgentProcessTermination({
      selfPid: SELF_PID,
      listLocalAgentProcesses: () => entries,
      classify: () => null,
      isAcpHarnessCmd: () => false,
      resolveAgentRegistration: () => regWithoutOsId,
      ownershipScanSync: () => snapshotOf([row]),
      killTree: killSync,
      signalProcess: vi.fn(),
      platform: 'win32',
      log: { info: vi.fn(), warn: vi.fn() },
    });
    expect(() => terminateSync({ pid: 2001, processInstanceId: 'inst-v1' })).toThrow('NOT_FOUND');
    expect(killSync).not.toHaveBeenCalled();

    const killAsync = vi.fn().mockResolvedValue({ status: 'terminated' });
    const terminateAsync = createAsyncWindowsAgentProcessTermination({
      selfPid: SELF_PID,
      listLocalAgentProcesses: () => entries,
      classify: () => null,
      isAcpHarnessCmd: () => false,
      resolveAgentRegistration: () => regWithoutOsId,
      ownershipScan: async () => snapshotOf([row]),
      killTreeAsync: killAsync,
      log: { info: vi.fn(), warn: vi.fn() },
    });
    await expect(terminateAsync({ pid: 2001, processInstanceId: 'inst-v1' })).rejects.toThrow(
      'NOT_FOUND',
    );
    expect(killAsync).not.toHaveBeenCalled();
  });

  it.skipIf(process.platform !== 'win32')(
    '真实 Windows 目录联接全链路：联接改指新版本及删除联接后旧进程仍可采样、优先级识别并安全终止，且不影响新版本进程',
    async () => {
      const tmpRoot = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'pm-junc-918-'));
      const v1Dir = path.join(tmpRoot, 'v1');
      const v2Dir = path.join(tmpRoot, 'v2');
      const currentJunction = path.join(tmpRoot, 'current');
      const exeName = path.basename(process.execPath);
      const v1Exe = path.join(v1Dir, exeName);
      const v2Exe = path.join(v2Dir, exeName);
      const currentExe = path.join(currentJunction, exeName);
      const children: ChildProcess[] = [];
      let unregisterV1: (() => void) | null = null;
      let unregisterV2: (() => void) | null = null;

      try {
        fs.mkdirSync(v1Dir, { recursive: true });
        fs.mkdirSync(v2Dir, { recursive: true });
        fs.copyFileSync(process.execPath, v1Exe);
        fs.copyFileSync(process.execPath, v2Exe);
        execFileSync('cmd.exe', ['/c', 'mklink', '/J', currentJunction, v1Dir], {
          windowsHide: true,
          stdio: 'pipe',
        });

        const childV1 = spawn(currentExe, ['-e', 'setTimeout(() => {}, 60000)'], {
          windowsHide: true,
        });
        children.push(childV1);
        const pidV1 = childV1.pid!;
        // real-wait: 轮询等待新启动进程暴露原生身份，可读后立即登记
        await waitForProcessIdentity(pidV1);
        expect(pidV1).toBeGreaterThan(0);

        unregisterV1 = registerAgentProcess(pidV1, 'claude', 'task-host', 'sess-junc-v1');
        const regV1 = resolveAgentProcessRegistration(pidV1);
        expect(regV1?.osIdentity).toBeTruthy();
        expect(regV1!.osIdentity!.executable).toBe(
          win32NativeProbe.normalizeWin32ExecutablePath(v1Exe),
        );

        removeDirectoryJunction(currentJunction);
        execFileSync('cmd.exe', ['/c', 'mklink', '/J', currentJunction, v2Dir], {
          windowsHide: true,
          stdio: 'pipe',
        });

        const childV2 = spawn(currentExe, ['-e', 'setTimeout(() => {}, 60000)'], {
          windowsHide: true,
        });
        children.push(childV2);
        const pidV2 = childV2.pid!;
        // real-wait: 轮询等待新启动进程暴露原生身份，可读后立即登记
        await waitForProcessIdentity(pidV2);
        expect(pidV2).toBeGreaterThan(0);
        unregisterV2 = registerAgentProcess(pidV2, 'claude', 'task-host', 'sess-junc-v2');
        const regV2 = resolveAgentProcessRegistration(pidV2);
        expect(regV2?.osIdentity?.executable).toBe(
          win32NativeProbe.normalizeWin32ExecutablePath(v2Exe),
        );

        const scanCim = (): OsProcessSnapshot => {
          const out = execFileSync(
            'powershell.exe',
            ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_PROCESS_SCAN_SCRIPT],
            { encoding: 'utf8', timeout: 15_000, windowsHide: true, maxBuffer: 8 * 1024 * 1024 },
          );
          const rows = parseWindowsProcessTable(out);
          return snapshotOf(rows);
        };

        const snapAfterRepoint = scanCim();
        const cimRowV1 = snapAfterRepoint.rows.find((r) => r.pid === pidV1);
        expect(cimRowV1?.executablePath?.toLowerCase()).toContain('\\current\\');

        const localEntries = listRegisteredLocalAgentProcesses();
        const makeSampler = (snap: OsProcessSnapshot) =>
          createProcessMonitorSampler({
            getMetrics: () => [],
            scanOsProcesses: async () => snap,
            describeRendererProcess: () => null,
            listLocalAgentProcesses: () => localEntries,
            classify: () => null,
            resolveAgentProcessRegistration: (p, purpose) =>
              resolveAgentProcessRegistration(p, purpose),
            selfPid: process.pid,
            log: { warn: vi.fn() },
          });

        const sampleRepointed = await makeSampler(snapAfterRepoint).sample();
        expect(sampleRepointed.entries.find((e) => e.pid === pidV1)).toMatchObject({
          pid: pidV1,
          kind: 'agent-claude',
          terminable: true,
          processInstanceId: regV1!.instanceId,
        });
        expect(sampleRepointed.entries.find((e) => e.pid === pidV2)).toMatchObject({
          pid: pidV2,
          kind: 'agent-claude',
          terminable: true,
          processInstanceId: regV2!.instanceId,
        });

        const prioScript = buildWindowsScanScript(process.pid, [], localEntries);
        const prioOut = execFileSync(
          'powershell.exe',
          ['-NoProfile', '-NonInteractive', '-Command', prioScript],
          { encoding: 'utf8', timeout: 15_000, windowsHide: true, maxBuffer: 8 * 1024 * 1024 },
        );
        expect(
          parseWindowsAgentProcesses(prioOut, process.pid, [], localEntries)
            .map((r) => r.pid)
            .sort((a, b) => a - b),
        ).toEqual([pidV1, pidV2].sort((a, b) => a - b));

        removeDirectoryJunction(currentJunction);
        expect(fs.existsSync(currentJunction)).toBe(false);

        const snapAfterDelete = scanCim();
        const sampleDeleted = await makeSampler(snapAfterDelete).sample();
        expect(sampleDeleted.entries.find((e) => e.pid === pidV1)).toMatchObject({
          pid: pidV1,
          kind: 'agent-claude',
          terminable: true,
        });
        expect(sampleDeleted.entries.find((e) => e.pid === pidV2)).toMatchObject({
          pid: pidV2,
          kind: 'agent-claude',
          terminable: true,
        });
        expect(
          parseWindowsAgentProcesses(prioOut, process.pid, [], localEntries)
            .map((r) => r.pid)
            .sort((a, b) => a - b),
        ).toEqual([pidV1, pidV2].sort((a, b) => a - b));

        const terminateAsync = createAsyncWindowsAgentProcessTermination({
          selfPid: process.pid,
          listLocalAgentProcesses: () => localEntries,
          classify: () => null,
          isAcpHarnessCmd: () => false,
          resolveAgentRegistration: (p) => resolveAgentProcessRegistration(p),
          ownershipScan: async () => snapAfterDelete,
          killTreeAsync: (pid, original) =>
            original
              ? killPinnedWindowsProcessTreeAsync(pid, original)
              : Promise.resolve({ status: 'identity-mismatch' as const, via: 'native' as const }),
          log: { info: vi.fn(), warn: vi.fn() },
        });
        const terminated = await terminateAsync({
          pid: pidV1,
          processInstanceId: regV1!.instanceId,
        });
        expect(terminated).toEqual({ pid: pidV1, kind: 'claude' });
        expect(await waitForExit(childV1, 5_000)).toBe(true);
        expect(isPidAlive(pidV2)).toBe(true);
      } finally {
        unregisterV1?.();
        unregisterV2?.();
        for (const child of children) {
          try {
            if (child.pid && isPidAlive(child.pid)) child.kill('SIGKILL');
          } catch {
          }
          await waitForExit(child, 3_000);
        }
        removeDirectoryJunction(currentJunction);
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      }
    },
    60_000,
  );
});
