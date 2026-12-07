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

// scanWindows 经 execFileAsync 拉 powershell;测试里喂 CIM 输出行,不真起进程。
// 真实 execFile 的 promisify 版走 custom symbol 解析成 {stdout, stderr},mock 同构;
// lastArgs 记录实际调用参数,供断言查询脚本真的由名单常量拼出(greptile P2)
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
    expect(apply).toHaveBeenCalledTimes(2); // 已在目标档,不重复调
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
    // prevTier='lowest' 让实现知道要清 macOS taskpolicy 背景钳制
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
      { pid: 33, kind: 'claude' }, // 从未被动过的进程,normal 下绝不碰
    ];
    await watcher.tickOnce();
    expect(apply).toHaveBeenCalledTimes(2);
    expect(apply).toHaveBeenLastCalledWith(11, 'normal', 'low');

    // 恢复完成后账本清空 → 回到零成本快路径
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
      applyResult: (pid) => (pid === 22 ? 'process-gone' : 'applied'), // 22 在 apply 时已退出
    });
    await watcher.tickOnce();
    expect(apply).toHaveBeenCalledTimes(2);

    // 22 未入账 → 再次出现会重试;11 已入账不重试
    await watcher.tickOnce();
    expect(apply).toHaveBeenCalledTimes(3);
    expect(apply).toHaveBeenLastCalledWith(22, 'low', undefined);

    // 11 退出后从账本移除;若再回来(pid 复用)会重新降档
    rows = [];
    await watcher.tickOnce();
    rows = [{ pid: 11, kind: 'claude' }];
    await watcher.tickOnce();
    expect(apply).toHaveBeenLastCalledWith(11, 'low', undefined);
  });

  it('records nice-stuck raises truthfully and does not retry them every tick', async () => {
    // lowest → low 是 POSIX 升档:nice 卡在 19,只有钳制被调整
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
    // 不写"lowered"假成功日志,改记 warn 说明 nice 卡档
    expect(fakeLog.info).not.toHaveBeenCalledWith(
      'agent process priority lowered',
      expect.anything(),
    );
    expect(fakeLog.warn).toHaveBeenCalledWith(
      expect.stringContaining('nice stuck'),
      expect.objectContaining({ pid: 11, requestedTier: 'low', stuckAtTier: 'lowest' }),
    );

    // 已按目标档入账:下一 tick 不再空转重试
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
  // userData 目录名按当前构建区域取(测试环境默认 global → CindyGlobal),不写死区域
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
    // 回归依据:pi 会话此前对治理完全失明(2026-10-25 本机:pi 会话全速清理
    // 脚本占满一核,设置里降优先级对它无效)。最小失败输入 = 托管安装的 pi 命令行
    expect(classifyAgentCommandLine(piCmd)).toBe('pi');
    expect(
      classifyAgentCommandLine(
        `c:\\users\\me\\appdata\\roaming\\${userDataDir}\\pi\\1.3.0-9272a77\\pi.exe --mode rpc`,
      ),
    ).toBe('pi');
    expect(classifyAgentCommandLine(devPiCmd)).toBe('pi');
    expect(classifyAgentCommandLine(`/home/u/.config/${userDataDir}/pi/1.3.0-9272a77/pi`)).toBe('pi');
    // 外部自装的 pi(如全局 npm)不认领,与 claude/codex 同一条安全边界
    expect(classifyAgentCommandLine('/usr/local/bin/pi --mode rpc')).toBeNull();
  });

  it('classifies packaged Linux layouts (legacy managed + agent-runtime fallback)', () => {
    // Linux userData 在 ~/.config/<dir>/;linux-runtime-fallback 的 privateBinaryPath
    // 布局是 <userData>/agent-runtime/<kind>/bin/<cmd>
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
    // 外部安装(不带 userData 目录)仍不认领
    expect(classifyAgentCommandLine('/home/u/.local/bin/claude')).toBeNull();
  });

  it('classifies redirected userData layouts after registerUserDataMarkers (XDG/--user-data-dir)', () => {
    // XDG_CONFIG_HOME 重定向后 userData 不在 ~/.config 下,静态品牌 marker 失配
    const redirected = '/mnt/data/xdg-alt/CindyCustom';
    expect(
      classifyAgentCommandLine(`${redirected.toLowerCase()}/agent-runtime/claude-code/bin/claude`),
    ).toBeNull(); // 注册前:不认识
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
    // 重复注册整组替换(幂等):旧路径不残留
    registerUserDataMarkers('/somewhere/else/Cindy2');
    expect(
      classifyAgentCommandLine(`${redirected.toLowerCase()}/agent-runtime/claude-code/bin/claude`),
    ).toBeNull();
  });

  it('maps setPriority errno to apply results (default implementation)', async () => {
    const applyPriority = __testing.makeDefaultApplyPriority(fakeLog);
    const errWith = (code: string) => Object.assign(new Error(code), { code });
    // Node 真实形态:libuv 失败被包成 SystemError,顶层 code 恒为 ERR_SYSTEM_ERROR,
    // 真 errno 在 info.code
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
      `  102  9999 ${claudeCmd}`, // 别的进程的孩子(如另一个 Cindy 实例)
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
    // Windows 侧按进程名过滤;pi.exe 不在查询名单 = 整条 pi 治理在 Windows 失明
    expect([...WINDOWS_AGENT_PROCESS_NAMES]).toContain('pi.exe');
    const piCmdLine = `C:\\Users\\u\\AppData\\Roaming\\${userDataDir}\\pi\\1.3.0\\pi.exe --mode rpc`;
    cpMock.stdout = [
      `9001|${process.pid}|${piCmdLine}`,
      `9002|999999|${piCmdLine}`, // 别的实例的孩子,绝不碰
      `9003|${process.pid}|C:\\Windows\\System32\\cmd.exe /c dir`, // 非 agent 子进程
    ].join('\r\n');
    await expect(__testing.scanWindows()).resolves.toEqual([{ pid: 9001, kind: 'pi' }]);
    // #15682: keep large CIM snapshots above Node's default 1 MiB buffer readable.
    expect(cpMock.lastArgs[2]).toMatchObject({ maxBuffer: 8 * 1024 * 1024 });
    // 查询脚本必须真的由名单常量拼出:若实现改回硬编码绕开常量,这里即红
    const argv = (cpMock.lastArgs[1] as string[] | undefined) ?? [];
    const script = String(argv[argv.indexOf('-Command') + 1] ?? '');
    for (const name of WINDOWS_AGENT_PROCESS_NAMES) {
      expect(script).toContain(`Name='${name}'`);
    }
    // 无活体 ACP harness 时不附加额外 CIM 查询,零开销
    expect(script).not.toContain('ParentProcessId=');
  });

  // 测试价值
  // - 生产入口与可观察结果：parsePosixAgentProcesses 与 scanWindows(acpHarnessPids) 对活体 ACP
  //   插件引擎(如 agy / dsh)定位其拉起的实际 CLI 子进程并返回 kind='acp',供 watcher 统一按用户设置
  //   降档;同时严守安全边界,不降 harness utilityProcess 宿主、共享插件 worker 或外部自装 CLI。
  // - Bug／规则依据：2026-12-02 实测 18 个 ACP(agy) 会话跑在 Electron Helper utilityProcess 下,
  //   此前 agent-process-priority 只认主进程直接子进程的内置二进制 marker,ACP 完全处于治理盲区。
  // - 现有覆盖缺口：既有测试仅覆盖内置 claude / codex / pi 直接子进程。
  // - 最小失败输入：主进程 → ACP harness utilityProcess → agy(及壳包装 sh/cmd.exe → agy)树。
  // - tier：unit(纯解析与 CIM 输出 mock,无真实子进程)。
  it('discovers POSIX ACP harness child processes and wrapper grandchildren while isolating shared workers and recycled PIDs', () => {
    const selfPid = 4242;
    const harnessPid = 5100;
    const wrapperHarnessPid = 5200;
    const sharedWorkerPid = 5300;
    const recycledHarnessPid = 5400; // 已退出被无关进程复用(ppid !== selfPid)
    const psOutput = [
      `  ${harnessPid} ${selfPid} /applications/cindy.app/contents/frameworks/electron helper --type=utility --utility-sub-type=node.mojom.nodeservice`,
      `  6100 ${harnessPid} /users/me/.local/bin/agy --settings {} acp`,
      `  6101 6100 /bin/zsh -c pnpm test`, // agy 自身孙进程靠 OS 继承,不单独入账防日志风暴
      `  ${wrapperHarnessPid} ${selfPid} /applications/cindy.app/contents/frameworks/electron helper --type=utility`,
      `  6200 ${wrapperHarnessPid} /bin/sh -c /users/me/.local/bin/dsh --profile acp`,
      `  6201 6200 /users/me/.local/bin/dsh --profile acp`,
      `  6202 6201 /usr/bin/make -j8`, // 超过 1 层壳穿透不再展开
      `  ${sharedWorkerPid} ${selfPid} /applications/cindy.app/contents/frameworks/electron helper --type=utility`,
      `  6300 ${sharedWorkerPid} /usr/bin/node shared-plugin-helper.js`, // 共享插件 worker 的孩子绝不降档
      `  ${recycledHarnessPid} 9999 /usr/bin/something-else`,
      `  6400 ${recycledHarnessPid} /users/me/.local/bin/agy acp`, // 复用 PID 的孩子绝不降档
      `  6500 8888 /users/me/.local/bin/agy acp`, // 外部终端自启的 agy 绝不降档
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
    const harnessPid = 7100;
    const wrapperHarnessPid = 7200;
    cpMock.stdout = [
      `ACP|8100|${harnessPid}|agy.exe`,
      `ACP|8101|${harnessPid}|conhost.exe`, // Windows 控制台宿主跳过
      `ACP|8200|${wrapperHarnessPid}|cmd.exe`,
      `ACP|8201|8200|dsh.exe`,
      `ACP|8202|8200|conhost.exe`,
      `ACP|8203|8201|cargo.exe`, // 非壳孙进程不单独入账
      `ACP|8900|9999|agy.exe`, // 父 PID 不在活体 harness 名单内,TS 侧二次拒绝
      `ACP|${harnessPid}|${process.pid}|cindy.exe`, // 绝不降 harness 宿主本身
    ].join('\r\n');

    await expect(__testing.scanWindows([harnessPid, wrapperHarnessPid])).resolves.toEqual([
      { pid: 8100, kind: 'acp' },
      { pid: 8200, kind: 'acp' },
      { pid: 8201, kind: 'acp' },
    ]);

    const argv = (cpMock.lastArgs[1] as string[] | undefined) ?? [];
    const script = String(argv[argv.indexOf('-Command') + 1] ?? '');
    expect(script).toContain(`ProcessId=${harnessPid} OR ProcessId=${wrapperHarnessPid}`);
    expect(script).toContain(`ParentProcessId -eq ${process.pid}`);
    expect(script).toContain('ParentProcessId=$');
  });
});
