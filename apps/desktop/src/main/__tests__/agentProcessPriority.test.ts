import { describe, expect, it, onTestFinished, vi } from 'vitest';

vi.mock('electron', () => ({
  app: {
    getPath: vi.fn(() => ''),
    isPackaged: false,
  },
}));

vi.mock('../logger', () => ({
  createLogger: () => ({
    info: vi.fn(),
    warn: vi.fn(),
    debug: vi.fn(),
    error: vi.fn(),
  }),
}));

vi.mock('../maker-host/logger-adapter.js', () => ({
  desktopMakerLogger: {
    child: () => ({
      info: vi.fn(),
      warn: vi.fn(),
    }),
  },
}));

const osMock = vi.hoisted(() => ({
  setPriority: vi.fn(),
  getPriority: vi.fn(() => 0),
}));
vi.mock('node:os', () => {
  const constants = { priority: { PRIORITY_BELOW_NORMAL: 10, PRIORITY_LOW: 19, PRIORITY_NORMAL: 0 } };
  return {
    default: { setPriority: osMock.setPriority, getPriority: osMock.getPriority, availableParallelism: () => 8, constants },
    setPriority: osMock.setPriority,
    getPriority: osMock.getPriority,
    constants,
  };
});

const cpMock = vi.hoisted(() => ({
  stdout: '',
  lastArgs: [] as unknown[],
  failing: false,
}));
vi.mock('node:child_process', () => ({
  execFile: Object.assign(
    (
      _file: unknown,
      _args: unknown,
      _opts: unknown,
      cb: (err: null, stdout: string, stderr: string) => void,
    ) => {
      cb(null, cpMock.stdout, '');
    },
    {
      [Symbol.for('nodejs.util.promisify.custom')]: (...callArgs: unknown[]) => {
        cpMock.lastArgs = callArgs;
        if (cpMock.failing) return Promise.reject(new Error('command failed'));
        return Promise.resolve({ stdout: cpMock.stdout, stderr: '' });
      },
    },
  ),
}));

const win32ProbeMock = vi.hoisted(() => ({
  listWin32ProcessesNative: vi.fn<() => Array<{ pid: number; ppid: number; executableName: string; creationTimeTicks: string | null }> | null>(() => null),
}));
vi.mock('../utils/win32NativeProbe.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../utils/win32NativeProbe.js')>();
  return {
    ...actual,
    listWin32ProcessesNative: win32ProbeMock.listWin32ProcessesNative,
  };
});

import { allUserDataDirNames } from '@cindy/maker-shared/brand-identity';

import {
  __testing,
  classifyAgentCommandLine,
  createAgentProcessPriorityWatcher,
  findPosixAgentRoots,
  registerUserDataMarkers,
  WINDOWS_AGENT_PROCESS_NAMES,
  type ApplyPriorityResult,
} from '../agent-process-priority';
import type { AgentProcessRow } from '../process-monitor/agent-process-tree';
import { parsePosixProcessTable } from '../process-monitor/agent-scan';
import type { AgentProcessPriority } from '../maker-host/agent-resource-settings-store';
import { CURRENT_CINDY_REGION } from '../../shared/brandRegion.js';

const fakeLog = { info: vi.fn(), warn: vi.fn(), debug: vi.fn() };

function engine(pid: number, kind: AgentProcessRow['kind'] = 'claude'): AgentProcessRow {
  return { pid, kind, rootPid: pid, startIdentity: `start:${pid}` };
}

function command(pid: number, rootPid: number, startIdentity = `start:${pid}`): AgentProcessRow {
  return { pid, kind: 'claude', rootPid, startIdentity };
}

function usePlatform(platform: NodeJS.Platform): void {
  const original = process.platform;
  onTestFinished(() => {
    Object.defineProperty(process, 'platform', { value: original, configurable: true });
  });
  Object.defineProperty(process, 'platform', { value: platform, configurable: true });
}

function processTable(rows: ReadonlyArray<readonly [number, number, string]>): string {
  return rows
    .map(([pid, ppid, cmd]) => `${pid} ${ppid} S 0.0 1024 Thu Dec 31 13:27:48 2026 ${cmd}`)
    .join('\n');
}

function makeWatcher(opts: {
  priority: () => AgentProcessPriority;
  rows: () => AgentProcessRow[];
  applyResult?: (pid: number) => ApplyPriorityResult;
}) {
  const scan = vi.fn(async (_tracked: readonly AgentProcessRow[]) => opts.rows());
  const apply = vi.fn(
    async (
      pid: number,
      _tier: AgentProcessPriority,
      _prev: AgentProcessPriority | undefined,
    ): Promise<ApplyPriorityResult> => (opts.applyResult ? opts.applyResult(pid) : 'applied'),
  );
  const watcher = createAgentProcessPriorityWatcher({
    readPriority: opts.priority,
    scanAgentProcesses: scan,
    applyPriority: apply,
    log: fakeLog,
  });
  return { watcher, scan, apply };
}

describe('agent process priority watcher', () => {
  it('reports how many processes it manages at each tier', async () => {
    let tier: AgentProcessPriority = 'lowest';
    const onManaged = vi.fn();
    const watcher = createAgentProcessPriorityWatcher({
      readPriority: () => tier,
      scanAgentProcesses: async () => [engine(1), command(2, 1)],
      applyPriority: async () => 'applied',
      onManaged,
      log: fakeLog,
    });
    await watcher.tickOnce();
    expect(onManaged).toHaveBeenLastCalledWith('lowest', 2);
    tier = 'normal';
    await watcher.tickOnce();
    expect(onManaged).toHaveBeenLastCalledWith('normal', 2);
  });

  it('does not even scan when priority is normal and nothing was touched', async () => {
    const { watcher, scan, apply } = makeWatcher({
      priority: () => 'normal',
      rows: () => [engine(1)],
    });
    await watcher.tickOnce();
    expect(scan).not.toHaveBeenCalled();
    expect(apply).not.toHaveBeenCalled();
  });

  it('lowers discovered agent processes once and does not re-apply the same tier', async () => {
    const { watcher, apply } = makeWatcher({
      priority: () => 'low',
      rows: () => [
        engine(11),
        engine(22, 'codex'),
      ],
    });
    await watcher.tickOnce();
    expect(apply).toHaveBeenCalledTimes(2);
    expect(apply).toHaveBeenCalledWith(11, 'low', undefined);
    expect(apply).toHaveBeenCalledWith(22, 'low', undefined);

    await watcher.tickOnce();
    expect(apply).toHaveBeenCalledTimes(2);
  });

  it('re-applies when the tier changes and passes the previous tier through', async () => {
    let tier: AgentProcessPriority = 'lowest';
    const { watcher, apply } = makeWatcher({
      priority: () => tier,
      rows: () => [engine(11)],
    });
    await watcher.tickOnce();
    expect(apply).toHaveBeenLastCalledWith(11, 'lowest', undefined);

    tier = 'low';
    await watcher.tickOnce();
    expect(apply).toHaveBeenLastCalledWith(11, 'low', 'lowest');
  });

  it('restores only processes it previously touched when switching back to normal', async () => {
    let tier: AgentProcessPriority = 'low';
    let rows: AgentProcessRow[] = [engine(11)];
    const { watcher, apply, scan } = makeWatcher({ priority: () => tier, rows: () => rows });
    await watcher.tickOnce();

    tier = 'normal';
    rows = [
      engine(11),
      engine(33),
    ];
    await watcher.tickOnce();
    expect(apply).toHaveBeenCalledTimes(2);
    expect(apply).toHaveBeenLastCalledWith(11, 'normal', 'low');

    await watcher.tickOnce();
    expect(apply).toHaveBeenCalledTimes(2);
    const scanCallsSoFar = scan.mock.calls.length;
    await watcher.tickOnce();
    expect(scan.mock.calls.length).toBe(scanCallsSoFar);
  });

  it('lowers commands that were already running under an engine', async () => {
    const { watcher, apply } = makeWatcher({
      priority: () => 'lowest',
      rows: () => [engine(11), command(12, 11), command(13, 11)],
    });
    await watcher.tickOnce();
    expect(apply.mock.calls).toEqual([
      [11, 'lowest', undefined],
      [12, 'lowest', undefined],
      [13, 'lowest', undefined],
    ]);
  });

  it('restores commands that inherited the lowered tier between sweeps', async () => {
    let tier: AgentProcessPriority = 'lowest';
    let rows = [engine(11), command(12, 11)];
    const { watcher, apply, scan } = makeWatcher({ priority: () => tier, rows: () => rows });
    await watcher.tickOnce();

    tier = 'normal';
    rows = [engine(11), command(12, 11), command(14, 11), engine(50), command(51, 50)];
    await watcher.tickOnce();
    rows = [...rows, command(15, 11)];
    await watcher.tickOnce();
    expect(apply.mock.calls.slice(2)).toEqual([
      [11, 'normal', 'lowest'],
      [12, 'normal', 'lowest'],
      [14, 'normal', 'lowest'],
      [15, 'normal', 'lowest'],
    ]);

    await watcher.tickOnce();
    const scansWhenSettled = scan.mock.calls.length;
    await watcher.tickOnce();
    expect(scan.mock.calls.length).toBe(scansWhenSettled);
  });

  it('stops confirming the restore after a bounded number of sweeps under constant churn', async () => {
    let tier: AgentProcessPriority = 'lowest';
    let nextPid = 100;
    const { watcher, scan } = makeWatcher({
      priority: () => tier,
      rows: () => [engine(11), command((nextPid += 1), 11)],
    });
    await watcher.tickOnce();
    tier = 'normal';
    for (let sweep = 0; sweep < 10; sweep += 1) await watcher.tickOnce();
    expect(scan).toHaveBeenCalledTimes(4);
  });

  it('remembers that new commands may still be in the background tier after two quick changes', async () => {
    let tier: AgentProcessPriority = 'lowest';
    let rows = [engine(11)];
    const { watcher, apply } = makeWatcher({ priority: () => tier, rows: () => rows });
    await watcher.tickOnce();
    tier = 'low';
    await watcher.tickOnce();
    tier = 'normal';
    rows = [engine(11), command(12, 11)];
    await watcher.tickOnce();
    expect(apply).toHaveBeenLastCalledWith(12, 'normal', 'lowest');
  });

  it('treats a reused pid as a new process', async () => {
    let rows = [engine(11), command(12, 11, 'first')];
    const { watcher, apply } = makeWatcher({ priority: () => 'low', rows: () => rows });
    await watcher.tickOnce();
    rows = [engine(11), command(12, 11, 'second')];
    await watcher.tickOnce();
    expect(apply).toHaveBeenCalledTimes(3);
    expect(apply).toHaveBeenLastCalledWith(12, 'low', undefined);
  });

  it('retries a process whose policy change failed', async () => {
    let result: ApplyPriorityResult = 'failed';
    const { watcher, apply } = makeWatcher({
      priority: () => 'lowest',
      rows: () => [engine(11)],
      applyResult: () => result,
    });
    await watcher.tickOnce();
    result = 'applied';
    await watcher.tickOnce();
    await watcher.tickOnce();
    expect(apply).toHaveBeenCalledTimes(2);
  });

  it('hands tracked processes to the scanner so orphaned commands can be restored', async () => {
    const { watcher, scan } = makeWatcher({
      priority: () => 'low',
      rows: () => [engine(11), command(12, 11)],
    });
    await watcher.tickOnce();
    await watcher.tickOnce();
    expect(scan).toHaveBeenLastCalledWith([engine(11), command(12, 11)]);
  });

  it('drops processes that disappeared and ones apply reports as gone', async () => {
    let rows: AgentProcessRow[] = [
      engine(11),
      engine(22, 'codex'),
    ];
    const { watcher, apply } = makeWatcher({
      priority: () => 'low',
      rows: () => rows,
      applyResult: (pid) => (pid === 22 ? 'process-gone' : 'applied'),
    });
    await watcher.tickOnce();
    expect(apply).toHaveBeenCalledTimes(2);

    await watcher.tickOnce();
    expect(apply).toHaveBeenCalledTimes(3);
    expect(apply).toHaveBeenLastCalledWith(22, 'low', undefined);

    rows = [];
    await watcher.tickOnce();
    rows = [engine(11)];
    await watcher.tickOnce();
    expect(apply).toHaveBeenLastCalledWith(11, 'low', undefined);
  });

  it('records nice-stuck raises truthfully and does not retry them every tick', async () => {
    let tier: AgentProcessPriority = 'lowest';
    const { watcher, apply } = makeWatcher({
      priority: () => tier,
      rows: () => [engine(11)],
      applyResult: () => (tier === 'low' ? 'nice-raise-refused' : 'applied'),
    });
    await watcher.tickOnce();
    expect(fakeLog.info).toHaveBeenCalledWith(
      'agent process priority lowered',
      expect.objectContaining({ pid: 11, tier: 'lowest' }),
    );

    tier = 'low';
    fakeLog.info.mockClear();
    await watcher.tickOnce();
    expect(fakeLog.info).not.toHaveBeenCalledWith(
      'agent process priority lowered',
      expect.anything(),
    );
    expect(fakeLog.warn).toHaveBeenCalledWith(
      expect.stringContaining('nice stuck'),
      expect.objectContaining({ pid: 11, requestedTier: 'low', stuckAtTier: 'lowest' }),
    );

    const applyCalls = apply.mock.calls.length;
    await watcher.tickOnce();
    expect(apply.mock.calls.length).toBe(applyCalls);
  });

  it('survives a throwing scan without breaking later ticks', async () => {
    let shouldThrow = true;
    const apply = vi.fn(async (): Promise<ApplyPriorityResult> => 'applied');
    const watcher = createAgentProcessPriorityWatcher({
      readPriority: () => 'low',
      scanAgentProcesses: async () => {
        if (shouldThrow) throw new Error('ps blew up');
        return [engine(11)];
      },
      applyPriority: apply,
      log: fakeLog,
    });
    await watcher.tickOnce();
    expect(fakeLog.warn).toHaveBeenCalled();
    shouldThrow = false;
    await watcher.tickOnce();
    expect(apply).toHaveBeenCalledWith(11, 'low', undefined);
  });
});

describe('agent process discovery', () => {
  const userDataDir = allUserDataDirNames(CURRENT_CINDY_REGION)[0].toLowerCase();
  const claudeCmd = `/users/me/library/application support/${userDataDir}/claude-code/2.1.219/claude --setting-sources user`;
  const codexCmd = `/users/me/library/application support/${userDataDir}/codex/0.145.0/codex app-server`;
  const codexPackageCmd = `/users/me/library/application support/${userDataDir}/codex-package/0.153.0/bin/codex app-server`;
  const devClaudeCmd = '/repo/apps/claude-code-bin/darwin-arm64/claude';
  const devCodexPackageCmd = '/repo/apps/codex-package-bin/darwin-arm64/bin/codex app-server';
  const externalClaudeCmd = '/usr/local/bin/claude';
  const piCmd = `/users/me/library/application support/${userDataDir}/pi/1.3.0-9272a77/pi --mode rpc`;
  const devPiCmd = '/repo/apps/pi-bin/darwin-arm64/pi --mode rpc';

  it('classifies bundled claude/codex command lines and rejects external installs', () => {
    expect(classifyAgentCommandLine(claudeCmd)).toBe('claude');
    expect(classifyAgentCommandLine(codexCmd)).toBe('codex');
    expect(classifyAgentCommandLine(codexPackageCmd)).toBe('codex');
    expect(classifyAgentCommandLine(devClaudeCmd)).toBe('claude');
    expect(classifyAgentCommandLine(devCodexPackageCmd)).toBe('codex');
    expect(classifyAgentCommandLine(externalClaudeCmd)).toBeNull();
    expect(classifyAgentCommandLine('/usr/bin/node some-script.js')).toBeNull();
  });

  it('classifies bundled pi command lines (priority governance covers pi sessions)', () => {
    expect(classifyAgentCommandLine(piCmd)).toBe('pi');
    expect(
      classifyAgentCommandLine(
        `c:\\users\\me\\appdata\\roaming\\${userDataDir}\\pi\\1.3.0-9272a77\\pi.exe --mode rpc`,
      ),
    ).toBe('pi');
    expect(classifyAgentCommandLine(devPiCmd)).toBe('pi');
    expect(classifyAgentCommandLine(`/home/u/.config/${userDataDir}/pi/1.3.0-9272a77/pi`)).toBe('pi');
    expect(classifyAgentCommandLine('/usr/local/bin/pi --mode rpc')).toBeNull();
  });

  it('classifies packaged Linux layouts (legacy managed + agent-runtime fallback)', () => {
    expect(
      classifyAgentCommandLine(`/home/u/.config/${userDataDir}/agent-runtime/claude-code/bin/claude`),
    ).toBe('claude');
    expect(
      classifyAgentCommandLine(`/home/u/.config/${userDataDir}/agent-runtime/codex/bin/codex`),
    ).toBe('codex');
    expect(
      classifyAgentCommandLine(`/home/u/.config/${userDataDir}/claude-code/2.1.219/claude`),
    ).toBe('claude');
    expect(
      classifyAgentCommandLine(`/home/u/.config/${userDataDir}/codex/0.145.0/codex app-server`),
    ).toBe('codex');
    expect(
      classifyAgentCommandLine(`/home/u/.config/${userDataDir}/codex-package/0.153.0/bin/codex app-server`),
    ).toBe('codex');
    expect(classifyAgentCommandLine('/home/u/.local/bin/claude')).toBeNull();
  });

  it('classifies redirected userData layouts after registerUserDataMarkers (XDG/--user-data-dir)', () => {
    const redirected = '/mnt/data/xdg-alt/CindyCustom';
    expect(
      classifyAgentCommandLine(`${redirected.toLowerCase()}/agent-runtime/claude-code/bin/claude`),
    ).toBeNull();
    expect(classifyAgentCommandLine(`${redirected.toLowerCase()}/pi/1.3.0/pi --mode rpc`)).toBeNull();
    registerUserDataMarkers(redirected);
    expect(
      classifyAgentCommandLine(`${redirected.toLowerCase()}/agent-runtime/claude-code/bin/claude`),
    ).toBe('claude');
    expect(classifyAgentCommandLine(`${redirected.toLowerCase()}/pi/1.3.0/pi --mode rpc`)).toBe('pi');
    expect(
      classifyAgentCommandLine(`${redirected.toLowerCase()}/agent-runtime/codex/bin/codex`),
    ).toBe('codex');
    expect(
      classifyAgentCommandLine(`${redirected.toLowerCase()}/codex-package/0.153.0/bin/codex`),
    ).toBe('codex');
    expect(
      classifyAgentCommandLine(`${redirected.toLowerCase()}/claude-code/2.1.219/claude`),
    ).toBe('claude');
    registerUserDataMarkers('/somewhere/else/Cindy2');
    expect(
      classifyAgentCommandLine(`${redirected.toLowerCase()}/agent-runtime/claude-code/bin/claude`),
    ).toBeNull();
  });

  it('uses only the reversible background policy for the lowest tier on macOS', async () => {
    usePlatform('darwin');
    osMock.setPriority.mockClear();
    const applyPriority = __testing.makeDefaultApplyPriority(fakeLog);

    await expect(applyPriority(11, 'lowest', undefined)).resolves.toBe('applied');
    expect(cpMock.lastArgs[1]).toEqual(['-b', '-p', '11']);
    await expect(applyPriority(11, 'normal', 'lowest')).resolves.toBe('applied');
    expect(cpMock.lastArgs[1]).toEqual(['-B', '-p', '11']);
    expect(osMock.setPriority).not.toHaveBeenCalled();
  });

  it('reports a failed macOS policy change so the watcher can retry it', async () => {
    usePlatform('darwin');
    cpMock.failing = true;
    onTestFinished(() => {
      cpMock.failing = false;
    });
    const applyPriority = __testing.makeDefaultApplyPriority(fakeLog);
    await expect(applyPriority(11, 'lowest', undefined)).resolves.toBe('failed');
    await expect(applyPriority(11, 'normal', 'lowest')).resolves.toBe('failed');
  });

  it('never raises a process that chose a lower priority itself', async () => {
    usePlatform('linux');
    osMock.setPriority.mockClear();
    const applyPriority = __testing.makeDefaultApplyPriority(fakeLog);

    osMock.getPriority.mockReturnValueOnce(19);
    await applyPriority(11, 'low', undefined);
    osMock.getPriority.mockReturnValueOnce(5);
    await applyPriority(11, 'normal', 'low');
    expect(osMock.setPriority).not.toHaveBeenCalled();

    osMock.getPriority.mockReturnValueOnce(19);
    await applyPriority(11, 'low', 'lowest');
    osMock.getPriority.mockReturnValueOnce(10);
    await applyPriority(11, 'normal', 'low');
    expect(osMock.setPriority.mock.calls).toEqual([[11, 10], [11, 0]]);
  });

  it('leaves the irreversible nice value alone on macOS', async () => {
    usePlatform('darwin');
    osMock.setPriority.mockClear();
    const applyPriority = __testing.makeDefaultApplyPriority(fakeLog);
    await expect(applyPriority(11, 'low', undefined)).resolves.toBe('applied');
    await expect(applyPriority(11, 'normal', 'low')).resolves.toBe('applied');
    expect(osMock.setPriority).not.toHaveBeenCalled();
  });

  it('maps setPriority errno to apply results (default implementation)', async () => {
    usePlatform('linux');
    const applyPriority = __testing.makeDefaultApplyPriority(fakeLog);
    const errWith = (code: string) => Object.assign(new Error(code), { code });
    const systemErrWith = (code: string) =>
      Object.assign(new Error(`A system error occurred: uv_os_setpriority returned ${code}`), {
        code: 'ERR_SYSTEM_ERROR',
        info: { code, errno: -1, syscall: 'uv_os_setpriority' },
      });

    for (const make of [errWith, systemErrWith]) {
      osMock.setPriority.mockImplementationOnce(() => {
        throw make('ESRCH');
      });
      await expect(applyPriority(11, 'low', undefined)).resolves.toBe('process-gone');

      osMock.setPriority.mockImplementationOnce(() => {
        throw make('EPERM');
      });
      await expect(applyPriority(11, 'low', undefined)).resolves.toBe('nice-raise-refused');

      osMock.setPriority.mockImplementationOnce(() => {
        throw make('EACCES');
      });
      await expect(applyPriority(11, 'low', undefined)).resolves.toBe('nice-raise-refused');
    }

    osMock.setPriority.mockImplementationOnce(() => {});
    await expect(applyPriority(11, 'low', undefined)).resolves.toBe('applied');
  });

  it('keeps only direct children of this process as engine roots', () => {
    const selfPid = 4242;
    const rows = parsePosixProcessTable(
      `${processTable([
        [100, selfPid, claudeCmd],
        [101, selfPid, codexCmd],
        [105, selfPid, piCmd],
        [102, 9999, claudeCmd],
        [103, selfPid, externalClaudeCmd],
        [104, selfPid, '/applications/cindy.app/contents/macos/cindy helper'],
      ])}\ngarbage line`,
    );
    expect(findPosixAgentRoots(rows, selfPid)).toEqual([
      { pid: 100, kind: 'claude' },
      { pid: 101, kind: 'codex' },
      { pid: 105, kind: 'pi' },
    ]);
  });

  it('scans engines, their running commands and directly started task commands together', async () => {
    usePlatform('darwin');
    const selfPid = process.pid;
    const [engineChild, grandchild, task, taskChild, recycledTask, stranger] = [1, 2, 3, 4, 5, 6]
      .map((offset) => selfPid + offset);
    cpMock.stdout = processTable([
      [selfPid, 1, '/applications/cindy.app/contents/macos/cindy'],
      [engineChild, selfPid, `${codexCmd} app-server`],
      [grandchild, engineChild, 'node render.mjs'],
      [task, selfPid, 'zsh script.sh'],
      [taskChild, task, 'node ./tools/levels.mjs'],
      [recycledTask, 1, 'some unrelated process'],
      [stranger, selfPid, '/applications/cindy.app/contents/frameworks/cindy helper'],
    ]);
    const rows = await __testing.scanAgentProcessTree(
      {
        listTaskExecutorProcesses: () => [
          { pid: task, kind: 'claude' },
          { pid: recycledTask, kind: 'claude' },
        ],
      },
      [],
    );
    expect(rows.map(({ pid, rootPid, kind }) => ({ pid, rootPid, kind }))).toEqual([
      { pid: engineChild, rootPid: engineChild, kind: 'codex' },
      { pid: grandchild, rootPid: engineChild, kind: 'codex' },
      { pid: task, rootPid: task, kind: 'claude' },
      { pid: taskChild, rootPid: task, kind: 'claude' },
    ]);
  });

  it('windows CIM scan queries pi.exe and keeps only direct children', async () => {
    expect([...WINDOWS_AGENT_PROCESS_NAMES]).toContain('pi.exe');
    const piCmdLine = `C:\\Users\\u\\AppData\\Roaming\\${userDataDir}\\pi\\1.3.0\\pi.exe --mode rpc`;
    cpMock.stdout = [
      `9001|${process.pid}|${piCmdLine}`,
      `9002|999999|${piCmdLine}`,
      `9003|${process.pid}|C:\\Windows\\System32\\cmd.exe /c dir`,
    ].join('\r\n');
    await expect(__testing.scanWindows()).resolves.toEqual([{ pid: 9001, kind: 'pi' }]);
    expect(cpMock.lastArgs[2]).toMatchObject({ maxBuffer: 8 * 1024 * 1024 });
    const argv = (cpMock.lastArgs[1] as string[] | undefined) ?? [];
    const script = String(argv[argv.indexOf('-Command') + 1] ?? '');
    for (const name of WINDOWS_AGENT_PROCESS_NAMES) {
      expect(script).toContain(`Name='${name}'`);
    }
    expect(script).not.toContain('ParentProcessId=');
  });

  it('discovers POSIX ACP engines under verified harnesses while isolating shared workers and recycled PIDs', () => {
    const selfPid = 4242;
    const harnessPid = 5100;
    const wrapperHarnessPid = 5200;
    const sharedWorkerPid = 5300;
    const recycledHarnessPid = 5400;
    const helper = '/applications/cindy.app/contents/frameworks/electron helper --type=utility';
    const rows = parsePosixProcessTable(
      processTable([
        [harnessPid, selfPid, helper],
        [6100, harnessPid, '/users/me/.local/bin/agy --settings {} acp'],
        [wrapperHarnessPid, selfPid, helper],
        [6200, wrapperHarnessPid, 'sh -c /users/me/.local/bin/dsh --profile acp'],
        [6201, 6200, '/users/me/.local/bin/dsh --profile acp'],
        [sharedWorkerPid, selfPid, helper],
        [6300, sharedWorkerPid, 'node shared-plugin-helper.js'],
        [recycledHarnessPid, 9999, 'something-else'],
        [6400, recycledHarnessPid, '/users/me/.local/bin/agy acp'],
        [6500, 8888, '/users/me/.local/bin/agy acp'],
      ]),
    );
    expect(
      findPosixAgentRoots(rows, selfPid, [harnessPid, wrapperHarnessPid, recycledHarnessPid]),
    ).toEqual([
      { pid: 6100, kind: 'acp' },
      { pid: 6200, kind: 'acp' },
    ]);
  });

  it('discovers Windows ACP harness children through cmd.exe wrappers while skipping conhost and unverified rows', async () => {
    const selfPid = process.pid;
    const harnessPid = selfPid + 4;
    const wrapperHarnessPid = selfPid + 8;
    const agentPid = selfPid + 12;
    const wrapperPid = selfPid + 16;
    const wrappedAgentPid = selfPid + 20;
    cpMock.stdout = [
      `ACP|${agentPid}|${harnessPid}|agy.exe`,
      `ACP|${selfPid + 24}|${harnessPid}|conhost.exe`,
      `ACP|${wrapperPid}|${wrapperHarnessPid}|cmd.exe`,
      `ACP|${wrappedAgentPid}|${wrapperPid}|dsh.exe`,
      `ACP|${selfPid + 28}|${wrapperPid}|conhost.exe`,
      `ACP|${selfPid + 32}|${wrappedAgentPid}|cargo.exe`,
      `ACP|${selfPid + 36}|${selfPid + 40}|agy.exe`,
      `ACP|${harnessPid}|${selfPid}|cindy.exe`,
    ].join('\r\n');

    await expect(__testing.scanWindows([harnessPid, wrapperHarnessPid])).resolves.toEqual([
      { pid: agentPid, kind: 'acp' },
      { pid: wrapperPid, kind: 'acp' },
      { pid: wrappedAgentPid, kind: 'acp' },
    ]);

    const argv = (cpMock.lastArgs[1] as string[] | undefined) ?? [];
    const script = String(argv[argv.indexOf('-Command') + 1] ?? '');
    expect(script).toContain(`ProcessId=${harnessPid} OR ProcessId=${wrapperHarnessPid}`);
    expect(script).toContain(`ParentProcessId -eq ${process.pid}`);
    expect(script).toContain('ParentProcessId=$');
  });

  it('discovers Windows registered local CLI processes without matching unrelated runs or recycled PIDs', async () => {
    const selfPid = process.pid;
    const codexExe = 'D:\\开发 工具\\my-codex.exe';
    const claudeExe = 'E:\\Tools\\claude.exe';
    const codexPid = selfPid + 10;
    const claudePid = selfPid + 11;
    const recycledPid = selfPid + 12;
    const unrelatedPid = selfPid + 13;
    cpMock.stdout = [
      `${unrelatedPid}|999999|"${codexExe}" app-server`,
      `LOCAL|${codexPid}|${selfPid}|${codexExe}|"${codexExe}" app-server`,
      `LOCAL|${claudePid}|${selfPid}||"${claudeExe}" --print`,
      `LOCAL|${recycledPid}|${selfPid}|C:\\Windows\\System32\\git.exe|git status`,
      `LOCAL|${unrelatedPid}|999999|${codexExe}|"${codexExe}" app-server`,
    ].join('\r\n');

    await expect(
      __testing.scanWindows([], [
        { pid: codexPid, kind: 'codex', executablePath: codexExe },
        { pid: claudePid, kind: 'claude', executablePath: claudeExe },
        { pid: recycledPid, kind: 'codex', executablePath: codexExe },
      ]),
    ).resolves.toEqual([
      { pid: codexPid, kind: 'codex' },
      { pid: claudePid, kind: 'claude' },
    ]);

    const argv = (cpMock.lastArgs[1] as string[] | undefined) ?? [];
    const script = String(argv[argv.indexOf('-Command') + 1] ?? '');
    expect(script.split(/\r?\n/, 1)[0]).toBe('[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false)');
    expect(cpMock.lastArgs[2]).toMatchObject({ encoding: 'utf8' });
    expect(script).toContain(`ProcessId=${codexPid} OR ProcessId=${claudePid} OR ProcessId=${recycledPid}`);
    expect(script).not.toContain(codexExe);
    expect(script).not.toContain(claudeExe);
  });

  it('falls back to PowerShell process tree on Windows when native snapshot is unavailable', async () => {
    usePlatform('win32');
    win32ProbeMock.listWin32ProcessesNative.mockReturnValueOnce(null);
    const selfPid = process.pid;
    const enginePid = selfPid + 10;
    const childPid = selfPid + 11;
    const conhostPid = selfPid + 12;
    const recycledPid = selfPid + 13;
    cpMock.stdout = [
      `TREE|${selfPid}|1|node.exe|1000`,
      `TREE|${enginePid}|${selfPid}|codex.exe|2000`,
      `TREE|${childPid}|${enginePid}|node.exe|2500`,
      `TREE|${conhostPid}|${enginePid}|conhost.exe|2600`,
      `TREE|${recycledPid}|999999|other.exe|3000`,
    ].join('\r\n');

    const rows = await __testing.scanAgentProcessTree(
      {
        listTaskExecutorProcesses: () => [
          { pid: enginePid, kind: 'codex' },
          { pid: recycledPid, kind: 'claude' },
        ],
      },
      [],
    );
    expect(rows).toEqual([
      { pid: enginePid, kind: 'codex', rootPid: enginePid, startIdentity: '2000' },
      { pid: childPid, kind: 'codex', rootPid: enginePid, startIdentity: '2500' },
    ]);

    const argv = (cpMock.lastArgs[1] as string[] | undefined) ?? [];
    const script = String(argv[argv.indexOf('-Command') + 1] ?? '');
    expect(script).toContain('Get-Process');
    expect(script).toContain('$p.StartTime.ToUniversalTime().Ticks.ToString()');
    expect(script).not.toContain('CreationDate');
    expect(script).toContain('TREE|{0}|{1}|{2}|{3}');

    win32ProbeMock.listWin32ProcessesNative.mockReturnValueOnce([
      { pid: selfPid, ppid: 1, executableName: 'node.exe', creationTimeTicks: '1000' },
      { pid: enginePid, ppid: selfPid, executableName: 'codex.exe', creationTimeTicks: '2000' },
      { pid: childPid, ppid: enginePid, executableName: 'node.exe', creationTimeTicks: '2500' },
    ]);
    cpMock.stdout = '';
    const nativeRows = await __testing.scanAgentProcessTree(
      {
        listTaskExecutorProcesses: () => [{ pid: enginePid, kind: 'codex' }],
      },
      [],
    );
    expect(nativeRows).toEqual([
      { pid: enginePid, kind: 'codex', rootPid: enginePid, startIdentity: '2000' },
      { pid: childPid, kind: 'codex', rootPid: enginePid, startIdentity: '2500' },
    ]);
    const nativeArgv = (cpMock.lastArgs[1] as string[] | undefined) ?? [];
    const nativeScript = String(nativeArgv[nativeArgv.indexOf('-Command') + 1] ?? '');
    expect(nativeScript).not.toContain('TREE|');
  });

  it('fails the Windows sweep instead of dropping Host roots when both native and fallback tree snapshots are unavailable', async () => {
    usePlatform('win32');
    win32ProbeMock.listWin32ProcessesNative.mockReturnValueOnce(null);
    cpMock.stdout = '';

    await expect(
      __testing.scanAgentProcessTree(
        {
          listTaskExecutorProcesses: () => [{ pid: process.pid + 10, kind: 'codex' }],
        },
        [],
      ),
    ).rejects.toThrow('Windows process tree snapshot unavailable');
  });
});
