import { describe, expect, it, vi } from 'vitest';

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
}));
vi.mock('node:os', () => {
  const constants = { priority: { PRIORITY_BELOW_NORMAL: 10, PRIORITY_LOW: 19, PRIORITY_NORMAL: 0 } };
  return {
    default: { setPriority: osMock.setPriority, constants },
    setPriority: osMock.setPriority,
    constants,
  };
});

const cpMock = vi.hoisted(() => ({ stdout: '', lastArgs: [] as unknown[] }));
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
        return Promise.resolve({ stdout: cpMock.stdout, stderr: '' });
      },
    },
  ),
}));

import { allUserDataDirNames } from '@cindy/maker-shared/brand-identity';

import {
  __testing,
  classifyAgentCommandLine,
  createAgentProcessPriorityWatcher,
  parsePosixAgentProcesses,
  registerUserDataMarkers,
  WINDOWS_AGENT_PROCESS_NAMES,
  type AgentProcessRow,
  type ApplyPriorityResult,
} from '../agent-process-priority';
import type { AgentProcessPriority } from '../maker-host/agent-resource-settings-store';
import type { AgentProcessRegistration } from '../process-monitor/codex-process-registry';
import { CURRENT_CINDY_REGION } from '../../shared/brandRegion.js';

const fakeLog = { info: vi.fn(), warn: vi.fn(), debug: vi.fn() };

function makeWatcher(opts: {
  priority: () => AgentProcessPriority;
  rows: () => AgentProcessRow[];
  applyResult?: (pid: number) => ApplyPriorityResult;
}) {
  const scan = vi.fn(async () => opts.rows());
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
  it('does not even scan when priority is normal and nothing was touched', async () => {
    const { watcher, scan, apply } = makeWatcher({
      priority: () => 'normal',
      rows: () => [{ pid: 1, kind: 'claude' }],
    });
    await watcher.tickOnce();
    expect(scan).not.toHaveBeenCalled();
    expect(apply).not.toHaveBeenCalled();
  });

  it('lowers discovered agent processes once and does not re-apply the same tier', async () => {
    const { watcher, apply } = makeWatcher({
      priority: () => 'low',
      rows: () => [
        { pid: 11, kind: 'claude' },
        { pid: 22, kind: 'codex' },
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
      rows: () => [{ pid: 11, kind: 'claude' }],
    });
    await watcher.tickOnce();
    expect(apply).toHaveBeenLastCalledWith(11, 'lowest', undefined);

    tier = 'low';
    await watcher.tickOnce();
    expect(apply).toHaveBeenLastCalledWith(11, 'low', 'lowest');
  });

  it('restores only processes it previously touched when switching back to normal', async () => {
    let tier: AgentProcessPriority = 'low';
    let rows: AgentProcessRow[] = [{ pid: 11, kind: 'claude' }];
    const { watcher, apply, scan } = makeWatcher({ priority: () => tier, rows: () => rows });
    await watcher.tickOnce();

    tier = 'normal';
    rows = [
      { pid: 11, kind: 'claude' },
      { pid: 33, kind: 'claude' },
    ];
    await watcher.tickOnce();
    expect(apply).toHaveBeenCalledTimes(2);
    expect(apply).toHaveBeenLastCalledWith(11, 'normal', 'low');

    const scanCallsSoFar = scan.mock.calls.length;
    await watcher.tickOnce();
    expect(scan.mock.calls.length).toBe(scanCallsSoFar);
  });

  it('drops processes that disappeared and ones apply reports as gone', async () => {
    let rows: AgentProcessRow[] = [
      { pid: 11, kind: 'claude' },
      { pid: 22, kind: 'codex' },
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
    rows = [{ pid: 11, kind: 'claude' }];
    await watcher.tickOnce();
    expect(apply).toHaveBeenLastCalledWith(11, 'low', undefined);
  });

  it('records nice-stuck raises truthfully and does not retry them every tick', async () => {
    let tier: AgentProcessPriority = 'lowest';
    const { watcher, apply } = makeWatcher({
      priority: () => tier,
      rows: () => [{ pid: 11, kind: 'claude' }],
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
        return [{ pid: 11, kind: 'claude' as const }];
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

  it('maps setPriority errno to apply results (default implementation)', async () => {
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

  it('parses ps output and keeps only direct children of this process', () => {
    const selfPid = 4242;
    const psOutput = [
      `  100  ${selfPid} ${claudeCmd}`,
      `  101  ${selfPid} ${codexCmd}`,
      `  105  ${selfPid} ${piCmd}`,
      `  102  9999 ${claudeCmd}`,
      `  103  ${selfPid} ${externalClaudeCmd}`,
      `  104  ${selfPid} /applications/cindy.app/contents/macos/cindy helper`,
      'garbage line',
    ].join('\n');
    expect(parsePosixAgentProcesses(psOutput, selfPid)).toEqual([
      { pid: 100, kind: 'claude' },
      { pid: 101, kind: 'codex' },
      { pid: 105, kind: 'pi' },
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

  it('discovers POSIX ACP harness child processes and wrapper grandchildren while isolating shared workers and recycled PIDs', () => {
    const selfPid = 4242;
    const harnessPid = 5100;
    const wrapperHarnessPid = 5200;
    const sharedWorkerPid = 5300;
    const recycledHarnessPid = 5400;
    const psOutput = [
      `  ${harnessPid} ${selfPid} /applications/cindy.app/contents/frameworks/electron helper --type=utility --utility-sub-type=node.mojom.nodeservice`,
      `  6100 ${harnessPid} /users/me/.local/bin/agy --settings {} acp`,
      `  6101 6100 /bin/zsh -c pnpm test`,
      `  ${wrapperHarnessPid} ${selfPid} /applications/cindy.app/contents/frameworks/electron helper --type=utility`,
      `  6200 ${wrapperHarnessPid} /bin/sh -c /users/me/.local/bin/dsh --profile acp`,
      `  6201 6200 /users/me/.local/bin/dsh --profile acp`,
      `  6202 6201 /usr/bin/make -j8`,
      `  ${sharedWorkerPid} ${selfPid} /applications/cindy.app/contents/frameworks/electron helper --type=utility`,
      `  6300 ${sharedWorkerPid} /usr/bin/node shared-plugin-helper.js`,
      `  ${recycledHarnessPid} 9999 /usr/bin/something-else`,
      `  6400 ${recycledHarnessPid} /users/me/.local/bin/agy acp`,
      `  6500 8888 /users/me/.local/bin/agy acp`,
    ].join('\n');

    expect(
      parsePosixAgentProcesses(psOutput, selfPid, [harnessPid, wrapperHarnessPid, recycledHarnessPid]),
    ).toEqual([
      { pid: 6100, kind: 'acp' },
      { pid: 6200, kind: 'acp' },
      { pid: 6201, kind: 'acp' },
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

  it('matches junction-launched Windows local CLI processes via resolveRegistration identity while rejecting reused PIDs, mismatched start/path, missing identity, and query failures', () => {
    const selfPid = 4242;
    const juncExe = 'C:\\Users\\dev\\scoop\\apps\\codex\\current\\codex.exe';
    const v1Exe = 'C:\\Users\\dev\\scoop\\apps\\codex\\1.0.0\\codex.exe';
    const v2Exe = 'C:\\Users\\dev\\scoop\\apps\\codex\\2.0.0\\codex.exe';
    const pids = [7001, 7002, 7003, 7004, 7005, 7006, 7007, 7008];
    const stdout = pids
      .map((pid) => {
        const exe = pid === 7005 ? v1Exe : juncExe;
        return `LOCAL|${pid}|${selfPid}|${exe}|"${exe}" app-server`;
      })
      .join('\r\n');

    const readNativeIdentity = vi.fn((pid: number) => {
      if (pid === 7001) {
        return { status: 'ok' as const, creationTimeTicks: '100', executablePath: v1Exe, commandLine: juncExe };
      }
      if (pid === 7002) {
        return { status: 'ok' as const, creationTimeTicks: '200', executablePath: v1Exe, commandLine: juncExe };
      }
      if (pid === 7003) {
        return { status: 'ok' as const, creationTimeTicks: '100', executablePath: v2Exe, commandLine: juncExe };
      }
      if (pid === 7006) return { status: 'missing' as const };
      if (pid === 7007) return { status: 'fallback' as const };
      return { status: 'missing' as const };
    });

    const registration = (pid: number): AgentProcessRegistration => ({
      kind: 'codex',
      role: 'task-host',
      sessionId: `sess-${pid}`,
      instanceId: `inst-${pid}`,
      osIdentity: { start: '100', executable: v1Exe.toLowerCase(), commandHash: `h${pid}` },
    });
    const registrations = new Map<number, AgentProcessRegistration | null>([
      [7001, registration(7001)],
      [7002, registration(7002)],
      [7003, registration(7003)],
      [7004, null],
      [7005, registration(7005)],
      [7006, registration(7006)],
      [7007, registration(7007)],
      [7008, { ...registration(7008), osIdentity: null }],
    ]);

    const rows = __testing.parseWindowsAgentProcesses(
      stdout,
      selfPid,
      [],
      pids.map((pid) => ({ pid, kind: 'codex' as const, executablePath: v1Exe.toLowerCase() })),
      {
        resolveRegistration: (pid) => registrations.get(pid) ?? null,
        readNativeIdentity,
      },
    );

    expect(rows).toEqual([
      { pid: 7001, kind: 'codex' },
      { pid: 7005, kind: 'codex' },
    ]);
    expect(readNativeIdentity).toHaveBeenCalledTimes(5);
    for (const pid of [7001, 7002, 7003, 7006, 7007]) {
      expect(readNativeIdentity).toHaveBeenCalledWith(pid);
    }
    for (const pid of [7004, 7005, 7008]) {
      expect(readNativeIdentity).not.toHaveBeenCalledWith(pid);
    }
  });
});
