/**
 * lifecycle.test.ts
 * ---------------------------------------------------------------------------
 * 单测覆盖 runQuitDisposers 的三阶段编排语义:
 *   - sync 串行, 抛错不影响后续
 *   - async 并发, 整体超时兜底
 *   - post-async 串行, 必须晚于 async (用于 db close 这种依赖 async 产物的清理)
 *
 * installQuitHandler 通过模拟 Electron 事件和进程退出验证诊断；测试进程不会退出。
 */

import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import ts from 'typescript';
import { EventEmitter } from 'node:events';

const scanFork = vi.hoisted(() => vi.fn());
const electronPaths = vi.hoisted(() => ({ userData: '' }));

// lifecycle.ts 里 import { app } from 'electron' —— 用最小 stub 喂给它。
// getPath / getVersion / crashReporter 供退出诊断用例初始化真实 run marker。
vi.mock('electron', () => ({
  utilityProcess: { fork: scanFork },
  app: {
    on: vi.fn(),
    isReady: () => false,
    quit: vi.fn(),
    exit: vi.fn(),
    getPath: () => electronPaths.userData,
    getVersion: () => '0.0.0-test',
  },
  BrowserWindow: { getAllWindows: () => [] },
  crashReporter: { start: vi.fn() },
}));

const nativePopupWebContentsIds = vi.hoisted(() => new Set<number>());
const resourceUsageWebContentsIds = vi.hoisted(() => new Set<number>());
const rsbWindowWebContentsIds = vi.hoisted(() => new Set<number>());
const reviewArtifactConfirmWebContentsIds = vi.hoisted(() => new Set<number>());

vi.mock('../rsb-browser-bridge/native-popup-surfaces', () => ({
  isRsbNativePopupWebContentsId: (webContentsId: number) =>
    nativePopupWebContentsIds.has(webContentsId),
}));

vi.mock('../resource-usage-window/registry.js', () => ({
  isResourceUsageWebContentsId: (webContentsId: number) =>
    resourceUsageWebContentsIds.has(webContentsId),
}));

vi.mock('../right-sidebar-window/registry.js', () => ({
  isRsbWindowWebContentsId: (webContentsId: number) => rsbWindowWebContentsIds.has(webContentsId),
}));


vi.mock('../reviewer/reviewArtifactConfirmWindowRegistry.js', () => ({
  isReviewArtifactConfirmWebContentsId: (webContentsId: number) =>
    reviewArtifactConfirmWebContentsIds.has(webContentsId),
}));

// lifecycle 只消费这个查询函数；owner-scoped Electron session 会让 adapter
// 依赖 owner 持久化与进程锁，不应把整条运行时链带进退出编排单测。
vi.mock('../cindy-brain/runtime/electronSandboxAdapter', () => ({
  isGhostSandboxWebContentsId: () => false,
}));

const mocks = vi.hoisted(() => ({
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
  disableDevTerminalMirror: vi.fn(),
  flushMainLogSync: vi.fn(),
  // 默认 spawn stub —— beginShutdown 会布防真实 watchdog, 不 mock 的话
  // render-process-gone 等用例会真的 spawn `sleep 20; kill -9 <vitest pid>`,
  // 慢跑/watch 模式下会把测试进程杀掉。
  spawn: vi.fn(() => ({ unref: vi.fn() })),
}));

vi.mock('node:child_process', () => ({
  spawn: mocks.spawn,
}));

vi.mock('../logger', async () => {
  const actual = await vi.importActual<typeof import('../logger')>('../logger');
  return {
    ...actual,
    createLogger: () => mocks.logger,
    disableDevTerminalMirror: mocks.disableDevTerminalMirror,
    flushMainLogSync: mocks.flushMainLogSync,
  };
});

// 每个用例独立的 watchdog 脚本落盘目录 (mkdtemp 唯一路径, 用完即删)。既满足
// 测试资源规则, 也让 win32 宿主上 installQuitHandler 的启动期预生成不会写入
// 真实 os.tmpdir (freshLifecycle 里用本目录预 seed 缓存)。
let watchdogTmpDir: string;
beforeEach(() => {
  watchdogTmpDir = mkdtempSync(join(tmpdir(), 'lifecycle-wd-'));
});
afterEach(() => {
  rmSync(watchdogTmpDir, { recursive: true, force: true });
});

// 因为 registry 是 module-level state, 每个用例需要 reset。简单做法: 用
// vi.resetModules + 动态 import, 拿一份全新的 module 实例。
async function freshLifecycle() {
  vi.resetModules();
  const lifecycle = await import('../lifecycle');
  // win32 宿主上把 watchdog 脚本缓存 seed 到本用例的 mkdtemp 目录; 非 win32
  // 宿主上是 no-op (需要 win32 路径的用例自己显式传 platform + tmpDir)。
  lifecycle.prepareShutdownWatchdogScript({ tmpDir: watchdogTmpDir });
  return lifecycle;
}

type ProcessEventName =
  | 'SIGINT'
  | 'SIGTERM'
  | 'SIGBREAK'
  | 'exit'
  | 'uncaughtException'
  | 'unhandledRejection';

function snapshotProcessListeners(events: ProcessEventName[]) {
  const before = new Map(events.map((event) => [event, new Set(process.listeners(event))]));

  return {
    added(event: ProcessEventName) {
      const previous = before.get(event) ?? new Set();
      return process.listeners(event).filter((listener) => !previous.has(listener));
    },
    restore() {
      for (const event of events) {
        const previous = before.get(event) ?? new Set();
        for (const listener of process.listeners(event)) {
          if (!previous.has(listener)) {
            process.removeListener(event, listener);
          }
        }
      }
    },
  };
}

describe('runQuitDisposers', () => {
  it('disposes pending Skill discovery through the real quit registry', async () => {
    const lifecycle = await freshLifecycle();
    const child = new EventEmitter();
    const kill = vi.fn(() => true);
    scanFork.mockReturnValue(Object.assign(child, { kill, postMessage: vi.fn() }));
    const { scanLocalCustomizations } = await import('../skillhub/customizationScanHost');
    const scan = scanLocalCustomizations('pi', {});
    expect(kill).not.toHaveBeenCalled();
    await lifecycle.runQuitDisposers();
    expect((await scan).errors[0].message).toContain('stopped');
    expect(kill).toHaveBeenCalledOnce();
    expect((await scanLocalCustomizations('pi', {})).errors[0].message).toContain('stopped');
    expect(scanFork).toHaveBeenCalledOnce();
  });

  it('keeps the bootstrap quit budget open for an in-flight mode write and restoration', async () => {
    vi.useFakeTimers();
    const { onQuit, runQuitDisposers, SHUTDOWN_HARD_KILL_GRACE_SECONDS } = await freshLifecycle();
    const source = readFileSync(join(__dirname, '../bootstrap-electron.ts'), 'utf8');
    const budget = Number(source.match(/installQuitHandler\((\d+)(?:,|\);)/)?.[1]);
    expect(budget).toBeLessThan(SHUTDOWN_HARD_KILL_GRACE_SECONDS * 1000);
    const events: string[] = [];
    onQuit('remote-desktop-restore', async () => {
      for (const step of ['in-flight-write', 'restore-mode', 'display-projection']) {
        await new Promise((resolve) => setTimeout(resolve, 5000));
        events.push(step);
      }
    }, 'async');
    onQuit('after-restoration', () => { events.push('post-async'); }, 'post-async');
    const quitting = runQuitDisposers(budget);
    await vi.advanceTimersByTimeAsync(14_999);
    expect(events).toEqual(['in-flight-write', 'restore-mode']);
    await vi.advanceTimersByTimeAsync(1);
    await quitting;
    expect(events).toEqual(['in-flight-write', 'restore-mode', 'display-projection', 'post-async']);
  });

  beforeEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('runs sync → async → post-async in order', async () => {
    const { onQuit, runQuitDisposers } = await freshLifecycle();
    const log: string[] = [];

    onQuit('a-sync', () => { log.push('a-sync'); }, 'sync');
    onQuit('b-async', async () => {
      await new Promise((r) => setTimeout(r, 10));
      log.push('b-async');
    }, 'async');
    onQuit('c-post', async () => {
      await new Promise((r) => setTimeout(r, 5));
      log.push('c-post');
    }, 'post-async');

    await runQuitDisposers(1000);

    expect(log).toEqual(['a-sync', 'b-async', 'c-post']);
  });

  // Unit: an observer learns about every quit step that failed or ran out of time, with no
  // dependence on the log wording; a clean chain reports none.
  it('tells the quit observer about each step that did not finish cleanly', async () => {
    const { onQuit, runQuitDisposers, observeQuitSteps } = await freshLifecycle();
    const observer = { fault: vi.fn(), completed: vi.fn() };
    observeQuitSteps(observer);
    await runQuitDisposers(20);
    expect(observer.fault).not.toHaveBeenCalled();
    onQuit('sync-throws', () => { throw new Error('sync'); }, 'sync');
    onQuit('sync-promise', (() => Promise.resolve()) as never, 'sync');
    onQuit('async-throws', async () => { throw new Error('async'); }, 'async');
    onQuit('async-hangs', () => new Promise<void>(() => {}), 'async');
    onQuit('post-throws', async () => { throw new Error('post'); }, 'post-async');
    onQuit('post-hangs', () => new Promise<void>(() => {}), 'post-async');
    onQuit('post-throws-sync', () => { throw new Error('post sync'); }, 'post-async');
    await runQuitDisposers(20);
    expect(observer.fault).toHaveBeenCalledTimes(7);
    expect(observer.completed).not.toHaveBeenCalled();
  });

  it.each([false, true])('keeps real bootstrap Codex and DB dependencies until Maker settles or times out (timeout=%s)', async (timesOut) => {
    vi.useFakeTimers();
    const { onQuit, runQuitDisposers } = await freshLifecycle();
    // 读取真实注册顺序和 phase，避免测试中的手写编排与 bootstrap 漂移。
    const source = ts.createSourceFile('bootstrap-electron.ts', readFileSync(join(__dirname, '../bootstrap-electron.ts'), 'utf8'), ts.ScriptTarget.Latest, true);
    const names = new Set(['shutdown-maker', 'lsp-pool', 'pi-subagent-final-sweep', 'codex-env', 'codex-proxy', 'remote-ssh-pool', 'db-client', 'local-db-close']);
    const registrations: Array<{ name: string; phase: 'sync' | 'async' | 'post-async' }> = [];
    for (const node of source.statements) {
      if (!ts.isExpressionStatement(node) || !ts.isCallExpression(node.expression)) continue;
      const call = node.expression;
      if (!ts.isIdentifier(call.expression) || call.expression.text !== 'onQuit') continue;
      const [name, , phase] = call.arguments;
      if (!name || !phase || !ts.isStringLiteral(name) || !ts.isStringLiteral(phase) || !names.has(name.text)) continue;
      if (phase.text !== 'sync' && phase.text !== 'async' && phase.text !== 'post-async') throw new Error('invalid quit phase');
      registrations.push({ name: name.text, phase: phase.text });
    }
    expect(registrations).toHaveLength(names.size);
    const events: string[] = [];
    let finish!: () => void;
    const maker = new Promise<void>((resolve) => { finish = resolve; });
    for (const { name, phase } of registrations) {
      onQuit(name, name === 'shutdown-maker' ? async () => { await maker; events.push(name); } : () => { events.push(name); }, phase);
    }
    const quit = runQuitDisposers(100);
    await vi.advanceTimersByTimeAsync(10);
    expect(events).toEqual(['lsp-pool']);
    if (timesOut) await vi.advanceTimersByTimeAsync(100);
    else finish();
    await quit;
    expect(events).toEqual([
      'lsp-pool', ...(timesOut ? [] : ['shutdown-maker']), 'pi-subagent-final-sweep',
      'codex-env', 'codex-proxy', 'remote-ssh-pool', 'db-client', 'local-db-close',
    ]);
    finish();
  });

  it('sync disposer that throws does not block subsequent disposers', async () => {
    const { onQuit, runQuitDisposers } = await freshLifecycle();
    const log: string[] = [];

    onQuit('throws', () => { throw new Error('boom'); }, 'sync');
    onQuit('after', () => { log.push('after'); }, 'sync');

    await runQuitDisposers(1000);

    expect(log).toEqual(['after']);
  });

  it('async disposers run concurrently', async () => {
    const { onQuit, runQuitDisposers } = await freshLifecycle();
    const start = Date.now();

    onQuit('one', () => new Promise<void>((r) => setTimeout(r, 50)), 'async');
    onQuit('two', () => new Promise<void>((r) => setTimeout(r, 50)), 'async');

    await runQuitDisposers(1000);

    // 并发跑应当 ~50ms, 串行会是 ~100ms。给点余量, < 90ms 即视为并发。
    expect(Date.now() - start).toBeLessThan(90);
  });

  it('async phase honors timeout — post-async still runs after timeout', async () => {
    const { onQuit, runQuitDisposers } = await freshLifecycle();
    let postRan = false;

    // 永不 resolve 的 async disposer
    onQuit('hang', () => new Promise(() => { /* never */ }), 'async');
    onQuit('post', () => { postRan = true; }, 'post-async');

    const start = Date.now();
    await runQuitDisposers(50);
    const elapsed = Date.now() - start;

    expect(postRan).toBe(true);
    // 超时 50ms, 实际不应远超 (无其它阻塞)
    expect(elapsed).toBeLessThan(200);
  });

  it('post-async disposer that never resolves is bounded by timeout — later post-async still runs', async () => {
    const { onQuit, runQuitDisposers } = await freshLifecycle();
    let laterRan = false;

    // 永不 resolve 的 post-async disposer (生产事故形态: 无界 await 卡死退出)
    onQuit('hang-post', () => new Promise(() => { /* never */ }), 'post-async');
    onQuit('later-post', () => { laterRan = true; }, 'post-async');

    const start = Date.now();
    await runQuitDisposers(50);
    const elapsed = Date.now() - start;

    expect(laterRan).toBe(true);
    // 单个 post-async 预算 50ms, 实际不应远超 (无其它阻塞)
    expect(elapsed).toBeLessThan(500);
    expect(mocks.logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('post-async disposer "hang-post" timed out after 50ms'),
    );
  });

  it('rejected async disposer does not break the chain', async () => {
    const { onQuit, runQuitDisposers } = await freshLifecycle();
    let postRan = false;

    onQuit('rejects', async () => { throw new Error('async-boom'); }, 'async');
    onQuit('ok', async () => { /* fine */ }, 'async');
    onQuit('post', () => { postRan = true; }, 'post-async');

    await runQuitDisposers(500);

    expect(postRan).toBe(true);
  });
});

describe('armShutdownHardKillWatchdog', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  function fakeSpawn() {
    const child = { once: vi.fn(), unref: vi.fn() };
    const spawn = vi.fn(() => child);
    return { spawn, child };
  }

  it('POSIX (darwin): /bin/sh 捕获 lstart → sleep → lstart+command 双校验后 kill -9 — detached + ignore + unref', async () => {
    const { armShutdownHardKillWatchdog, SHUTDOWN_HARD_KILL_GRACE_SECONDS } =
      await freshLifecycle();
    const { spawn, child } = fakeSpawn();

    armShutdownHardKillWatchdog({
      spawn,
      pid: 12345,
      platform: 'darwin',
      execPath: '/Apps/Cindy Test/Electron',
    });

    expect(spawn).toHaveBeenCalledTimes(1);
    const [cmd, args, opts] = spawn.mock.calls[0] as unknown as [
      string,
      string[],
      Record<string, unknown>,
    ];
    expect(cmd).toBe('/bin/sh');
    // 杀前身份校验(review P1 两轮):命令行匹配区分不了同一 App 的两次运行
    // (更新器重启的新实例复用 PID 会被误杀), 所以布防时先捕获进程创建时间
    // (lstart), 补刀前重取比对;不一致 = PID 已被复用, 放弃。execPath grep 保留
    // 作第二道校验。
    expect(args).toEqual([
      '-c',
      'started="$(ps -p 12345 -o lstart= 2>/dev/null)"; '
      + '[ -n "$started" ] || exit 0; '
      + `sleep ${SHUTDOWN_HARD_KILL_GRACE_SECONDS}; `
      + '[ "$(ps -p 12345 -o lstart= 2>/dev/null)" = "$started" ] && '
      + "ps -p 12345 -o command= 2>/dev/null | grep -qF '/Apps/Cindy Test/Electron' && "
      + 'kill -9 12345 2>/dev/null',
    ]);
    expect(opts).toEqual({ detached: true, stdio: 'ignore' });
    expect(child.unref).toHaveBeenCalledTimes(1);
    expect(mocks.logger.info).toHaveBeenCalledWith(
      expect.stringContaining(`grace=${SHUTDOWN_HARD_KILL_GRACE_SECONDS}s`),
    );
  });

  it('win32: wscript 单进程 watchdog — CreationDate+ExecutablePath 双校验, 无 PowerShell、无子进程', async () => {
    const { armShutdownHardKillWatchdog, prepareShutdownWatchdogScript, SHUTDOWN_HARD_KILL_GRACE_SECONDS } =
      await freshLifecycle();
    const { spawn, child } = fakeSpawn();
    const scriptPath = prepareShutdownWatchdogScript({ platform: 'win32', tmpDir: watchdogTmpDir })!;

    armShutdownHardKillWatchdog({
      spawn,
      pid: 67890,
      platform: 'win32',
      execPath: 'C:\\Cindy\\Cindy.exe',
      tmpDir: watchdogTmpDir,
    });

    expect(spawn).toHaveBeenCalledTimes(1);
    const [cmd, args, opts] = spawn.mock.calls[0] as unknown as [
      string,
      string[],
      Record<string, unknown>,
    ];
    // wscript 是 GUI 子系统程序: 天生无控制台、无窗口, detached 逃出 libuv 的
    // kill-on-close job 才能活过父进程。SystemRoot 绝对路径, 不依赖 PATH。
    expect(cmd).toBe(
      `${process.env.SystemRoot ?? 'C:\\Windows'}\\System32\\wscript.exe`,
    );
    // 路径在 mkdtemp 唯一目录下, 不可被同 tmpdir 下其他进程预测或篡改。
    expect(scriptPath).toMatch(/cindy-wd-/);
    expect(scriptPath).toMatch(/watchdog\.js$/);
    expect(args).toEqual([
      '//B',
      '//E:JScript',
      scriptPath,
      '67890',
      String(SHUTDOWN_HARD_KILL_GRACE_SECONDS * 1000),
      'C:\\Cindy\\Cindy.exe',
    ]);
    expect(opts).toEqual({ detached: true, windowsHide: true, stdio: 'ignore' });
    expect(child.unref).toHaveBeenCalledTimes(1);

    // 脚本已预生成落盘, 且保留原 PowerShell 实现同强度的身份校验 (review P1
    // 两轮的 PID 复用防线): 布防时捕获 CreationDate, 杀前重取比对 + execPath。
    expect(existsSync(scriptPath)).toBe(true);
    const content = readFileSync(scriptPath, 'utf8');
    expect(content).toContain('CreationDate');
    expect(content).toContain('ExecutablePath');
    expect(content).toContain('WScript.Sleep(graceMs)');
    expect(content).toContain('.Terminate()');
    // 回归锁 (2026-08 实证): 隐藏拉起 PowerShell 会被 360 等安全软件当高危动作
    // 拦截, 每次正常退出都弹风控 —— 这条路径永远不许再出现 powershell。
    expect(content.toLowerCase()).not.toContain('powershell');
    // WSH 按系统 ANSI 代码页读文件 + JScript 只有 ES3: 必须纯 ASCII, 且不能有
    // const/let/箭头函数 (踩坑实证: 尾逗号/新语法在 //B 下静默失败, 兜底形同虚设)。
    expect(content).toMatch(/^[\x00-\x7f]*$/);
    expect(content).not.toMatch(/\b(const|let)\b|=>/);
  });

  it('prepareShutdownWatchdogScript: 非 win32 no-op; win32 幂等复用同一路径 (mkdtemp 唯一目录)', async () => {
    const { prepareShutdownWatchdogScript } = await freshLifecycle();

    expect(
      prepareShutdownWatchdogScript({ platform: 'darwin', tmpDir: watchdogTmpDir }),
    ).toBeNull();

    const first = prepareShutdownWatchdogScript({ platform: 'win32', tmpDir: watchdogTmpDir });
    expect(first).not.toBeNull();
    expect(first!).toMatch(/cindy-wd-/);
    expect(first!).toMatch(/watchdog\.js$/);
    expect(existsSync(first!)).toBe(true);
    // 幂等: 第二次 (即使传别的目录) 复用已生成的路径, 不重复写盘
    expect(
      prepareShutdownWatchdogScript({ platform: 'win32', tmpDir: join(watchdogTmpDir, 'other') }),
    ).toBe(first);
  });

  it('win32: 缓存路径被外部删除后重新生成到新目录', async () => {
    const { prepareShutdownWatchdogScript } = await freshLifecycle();
    const first = prepareShutdownWatchdogScript({ platform: 'win32', tmpDir: watchdogTmpDir })!;
    expect(existsSync(first)).toBe(true);
    rmSync(first);
    const second = prepareShutdownWatchdogScript({ platform: 'win32', tmpDir: watchdogTmpDir })!;
    expect(second).not.toBe(first);
    expect(existsSync(second)).toBe(true);
    expect(second).toMatch(/watchdog\.js$/);
  });

  it('win32: watchdog 脚本写盘失败 → 共享 spawn 失败预算, 耗尽打缺席标记, 不 throw', async () => {
    // 不走 freshLifecycle: 那里会预 seed 脚本缓存, 而本用例要的就是"prepare
    // 一直失败"(目标目录不存在) 的路径。
    vi.resetModules();
    const { armShutdownHardKillWatchdog } = await import('../lifecycle');
    const child = { once: vi.fn(), unref: vi.fn() };
    const spawn = vi.fn(() => child);

    expect(() =>
      armShutdownHardKillWatchdog({
        spawn,
        pid: 1,
        platform: 'win32',
        execPath: 'C:\\Cindy\\Cindy.exe',
        tmpDir: join(watchdogTmpDir, 'missing', 'deep'),
      }),
    ).not.toThrow();

    // 写盘失败发生在 spawn 之前: spawn 从未被调用, 预算耗尽后打缺席标记
    expect(spawn).not.toHaveBeenCalled();
    expect(mocks.logger.error).toHaveBeenCalledWith(
      expect.stringContaining('external kill backstop ABSENT'),
      expect.any(Error),
    );
  });

  it('is idempotent — a second arm does not spawn again', async () => {
    const { armShutdownHardKillWatchdog } = await freshLifecycle();
    const { spawn } = fakeSpawn();

    armShutdownHardKillWatchdog({ spawn, pid: 1, platform: 'darwin' });
    armShutdownHardKillWatchdog({ spawn, pid: 1, platform: 'darwin' });

    expect(spawn).toHaveBeenCalledTimes(1);
  });

  it('async spawn "error" event is warn-logged, not an uncaughtException (review P1)', async () => {
    // spawn 可能在返回后经 'error' 事件异步报失败 (ENOENT/EACCES); 必须挂
    // listener 留痕, 否则 watchdog 静默未布防且错误落入 uncaughtException。
    const { armShutdownHardKillWatchdog } = await freshLifecycle();
    const { spawn, child } = fakeSpawn();

    armShutdownHardKillWatchdog({ spawn, pid: 1, platform: 'darwin' });

    expect(child.once).toHaveBeenCalledWith('error', expect.any(Function));
    const errorListener = child.once.mock.calls[0][1] as (err: Error) => void;
    expect(() => errorListener(new Error('ENOENT'))).not.toThrow();
    expect(mocks.logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('watchdog process failed to start'),
      expect.any(Error),
    );
  });

  it('tolerates fake spawn children without once() (listener attach is optional)', async () => {
    const { armShutdownHardKillWatchdog } = await freshLifecycle();
    const child = { unref: vi.fn() };
    const spawn = vi.fn(() => child);

    expect(() =>
      armShutdownHardKillWatchdog({ spawn, pid: 1, platform: 'darwin' }),
    ).not.toThrow();
    expect(child.unref).toHaveBeenCalledTimes(1);
  });

  it('spawn throwing does not propagate (watchdog failure must not block shutdown)', async () => {
    const { armShutdownHardKillWatchdog } = await freshLifecycle();
    const spawn = vi.fn(() => {
      throw new Error('spawn-boom');
    });

    expect(() =>
      armShutdownHardKillWatchdog({ spawn, pid: 1, platform: 'darwin' }),
    ).not.toThrow();
    expect(mocks.logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('watchdog process failed to start'),
      expect.any(Error),
    );
  });

  it('async spawn "error" retries within the 3-attempt budget, then marks the backstop ABSENT (review ×2)', async () => {
    // 异步启动失败(ENOENT/EACCES)时 watchdog 实际不在位:预算内立即重试
    // (吸收 EAGAIN 类瞬时抖动);全部失败 = 环境级问题,进程内不可能布防任何
    // 外部补刀——打明确的缺席标记(error 级)供退出尸检定位,不再无限重试。
    const { armShutdownHardKillWatchdog } = await freshLifecycle();
    const children: Array<{ once: ReturnType<typeof vi.fn>; unref: ReturnType<typeof vi.fn> }> = [];
    const spawn = vi.fn(() => {
      const child = { once: vi.fn(), unref: vi.fn() };
      children.push(child);
      return child;
    });

    armShutdownHardKillWatchdog({ spawn, pid: 1, platform: 'darwin' });
    expect(spawn).toHaveBeenCalledTimes(1);
    // 第 1、2 个 child 异步报错 → 各自立即重试
    (children[0].once.mock.calls[0][1] as (err: Error) => void)(new Error('EACCES'));
    expect(spawn).toHaveBeenCalledTimes(2);
    (children[1].once.mock.calls[0][1] as (err: Error) => void)(new Error('EACCES'));
    expect(spawn).toHaveBeenCalledTimes(3);
    // 第 3 个也报错:预算耗尽 → 缺席标记,不再重试
    (children[2].once.mock.calls[0][1] as (err: Error) => void)(new Error('EACCES'));
    expect(spawn).toHaveBeenCalledTimes(3);
    expect(mocks.logger.error).toHaveBeenCalledWith(
      expect.stringContaining('external kill backstop ABSENT'),
      expect.any(Error),
    );
    // 预算耗尽后再布防:no-op(环境已证实无法 spawn)
    armShutdownHardKillWatchdog({ spawn, pid: 1, platform: 'darwin' });
    expect(spawn).toHaveBeenCalledTimes(3);
  });

  it('sync spawn failure consumes the shared budget and marks ABSENT on exhaustion (review)', async () => {
    // 同步 throw 与异步 error 共享 3 次预算:同一环境级失败在一次布防里就地
    // 重试到耗尽并打缺席标记;之后其它入口的布防调用 no-op,不再空转。
    const { armShutdownHardKillWatchdog } = await freshLifecycle();
    const failingSpawn = vi.fn(() => {
      throw new Error('spawn-boom');
    });
    armShutdownHardKillWatchdog({ spawn: failingSpawn, pid: 1, platform: 'darwin' });
    expect(failingSpawn).toHaveBeenCalledTimes(3);
    expect(mocks.logger.error).toHaveBeenCalledWith(
      expect.stringContaining('external kill backstop ABSENT'),
      expect.any(Error),
    );

    const { spawn } = fakeSpawn();
    armShutdownHardKillWatchdog({ spawn, pid: 1, platform: 'darwin' });
    expect(spawn).not.toHaveBeenCalled();
  });
});

describe('installQuitHandler render-process-gone', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    nativePopupWebContentsIds.clear();
    resourceUsageWebContentsIds.clear();
    rsbWindowWebContentsIds.clear();
    reviewArtifactConfirmWebContentsIds.clear();
  });

  type RenderGoneHandler = (
    event: unknown,
    webContents: { id: number; isDestroyed(): boolean; getType(): string },
    details: { reason: string; exitCode: number },
  ) => void;

  /** 装好 handler 后把 app.on 捕到的 render-process-gone 回调挖出来。 */
  async function installAndGrabHandler(mainContents?: object) {
    const snapshot = snapshotProcessListeners([
      'SIGINT',
      'SIGTERM',
      'SIGBREAK',
      'exit',
      'uncaughtException',
      'unhandledRejection',
    ]);
    const { installQuitHandler, trackMainWindow, onFatalShutdown } = await freshLifecycle();
    const fatal = vi.fn();
    onFatalShutdown(fatal);
    function openWindow(contents: object, isQuitting = () => false) {
      const window = Object.assign(new EventEmitter(), { webContents: contents });
      trackMainWindow(window as unknown as Electron.BrowserWindow, isQuitting);
      return window;
    }
    if (mainContents) openWindow(mainContents);
    installQuitHandler(50);
    const { app } = await import('electron');
    const onMock = vi.mocked(app.on);
    // app.on 的类型是重载联合,TS 会把 event 收窄到第一个重载的字面量;按数据看待。
    const call = (onMock.mock.calls as unknown as Array<[string, unknown]>).find(
      ([event]) => event === 'render-process-gone',
    );
    expect(call).toBeDefined();
    return {
      openWindow, fatal,
      handler: call![1] as unknown as RenderGoneHandler,
      app,
      restore: () => snapshot.restore(),
    };
  }

  // #12758: the window may finish cleanup before Electron delivers the global event.
  it.each(['cleanup first', 'crash first'])('preserves the main crash reason with %s', async (order) => {
    const { openWindow, handler, fatal, app, restore } = await installAndGrabHandler();
    try {
      const contents = { id: 42, isDestroyed: () => true, getType: () => 'window' };
      const window = openWindow(contents);
      window.emit('close'); // No committed quit: a close request may only hide the window.
      if (order === 'cleanup first') window.emit('closed');
      handler(undefined, contents, { reason: 'oom', exitCode: 9 });
      if (order === 'crash first') window.emit('closed');
      await vi.waitFor(() => expect(app.exit).toHaveBeenCalledWith(1));
      expect(fatal.mock.calls).toEqual([['render-process-gone:oom']]);
    } finally {
      restore();
    }
  });

  it.each(['replaced', 'expected close'])('isolates late events from a %s main window', async (reason) => {
    const { openWindow, handler, fatal, app, restore } = await installAndGrabHandler();
    try {
      const old = { id: 42, isDestroyed: () => false, getType: () => 'window' };
      const window = openWindow(old, () => reason === 'expected close');
      if (reason === 'expected close') window.emit('close');
      const replacement = { ...old, id: 43 };
      if (reason === 'replaced') openWindow(replacement);
      window.emit('closed');
      handler(undefined, old, { reason: 'crashed', exitCode: 5 });
      expect(fatal).not.toHaveBeenCalled();
      expect(mocks.spawn).not.toHaveBeenCalled();
      expect(app.exit).not.toHaveBeenCalled();
      if (reason === 'replaced') {
        handler(undefined, replacement, { reason: 'oom', exitCode: 9 });
        await vi.waitFor(() => expect(app.exit).toHaveBeenCalledWith(1));
        expect(fatal.mock.calls).toEqual([['render-process-gone:oom']]);
      }
    } finally {
      restore();
    }
  });

  // Unit regression for #12758: Electron can deliver the global event after
  // native accessors stop working. Only the current main renderer is fatal.
  it.each(['unknown', 'destroyed', 'main'] as const)('handles inaccessible %s contents', async (role) => {
    const contents = {
      id: 42,
      isDestroyed: () => role === 'destroyed',
      getType(): never { throw new TypeError('Object has been destroyed'); },
    };
    const { handler, app, restore } = await installAndGrabHandler(role === 'main' ? contents : undefined);
    try {
      const { onFatalShutdown } = await import('../lifecycle');
      const fatal = vi.fn();
      onFatalShutdown(fatal);
      handler(undefined, contents, { reason: 'oom', exitCode: 9 });
      if (role === 'main') {
        await vi.waitFor(() => expect(app.exit).toHaveBeenCalledWith(1));
        expect(fatal).toHaveBeenCalledWith('render-process-gone:oom');
      } else {
        expect(mocks.spawn).not.toHaveBeenCalled();
        expect(fatal).not.toHaveBeenCalled();
        expect(app.exit).not.toHaveBeenCalled();
      }
    } finally {
      restore();
    }
  });

  it('ignores a late renderer exit notification after its window has closed (#12758)', async () => {
    const { handler, app, restore } = await installAndGrabHandler();
    try {
      handler(
        undefined,
        {
          id: 41,
          isDestroyed: () => true,
          getType: () => {
            throw new TypeError('Object has been destroyed');
          },
        },
        { reason: 'crashed', exitCode: 5 },
      );
      await Promise.resolve();
      expect(app.exit).not.toHaveBeenCalled();
      expect(mocks.spawn).not.toHaveBeenCalled();
    } finally {
      restore();
    }
  });

  it('webview guest crash (e.g. OOM) does NOT shut the app down', async () => {
    const { handler, app, restore } = await installAndGrabHandler();
    try {
      handler(
        undefined,
        { id: 42, isDestroyed: () => false, getType: () => 'webview' },
        { reason: 'oom', exitCode: 1 },
      );
      // beginShutdown 是异步链;等一拍再断言"什么都没发生"。
      await new Promise((r) => setTimeout(r, 20));
      expect(app.exit).not.toHaveBeenCalled();
      expect(mocks.logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('webview guest render-process-gone'),
      );
      expect(mocks.logger.error).not.toHaveBeenCalled();
    } finally {
      restore();
    }
  });

  it('main-owned popup crash does NOT shut the app down', async () => {
    nativePopupWebContentsIds.add(43);
    const { handler, app, restore } = await installAndGrabHandler();
    try {
      handler(undefined, { id: 43, isDestroyed: () => false, getType: () => 'window' }, { reason: 'crashed', exitCode: 5 });
      await new Promise((r) => setTimeout(r, 20));
      expect(app.exit).not.toHaveBeenCalled();
      expect(mocks.logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('native popup render-process-gone'),
      );
      expect(mocks.logger.error).not.toHaveBeenCalled();
    } finally {
      restore();
    }
  });

  it('recoverable auxiliary renderer crashes do NOT shut the app down', async () => {
    resourceUsageWebContentsIds.add(44);
    const { handler, app, restore } = await installAndGrabHandler();
    try {
      handler(undefined, { id: 44, isDestroyed: () => false, getType: () => 'window' }, { reason: 'crashed', exitCode: 5 });
      await new Promise((r) => setTimeout(r, 20));
      expect(app.exit).not.toHaveBeenCalled();
      expect(mocks.logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('resource usage render-process-gone'),
      );
      expect(mocks.logger.error).not.toHaveBeenCalled();
      // Unit regression for the real Windows direct-renderer crash: local
      // cleanup ran, but the app-wide event still disposed DB/device-link.
      // Other auxiliary tests never registered the transport factory's owner.
      const { markCaptureWindowWebContents } = await import('../remote-desktop/captureWindowRegistry');
      const capture = { id: 46, isDestroyed: () => false, getType: () => 'window' };
      markCaptureWindowWebContents(capture as unknown as Electron.WebContents);
      handler(undefined, capture, { reason: 'crashed', exitCode: 5 });
      await Promise.resolve();
      expect(app.exit).not.toHaveBeenCalled();
      expect(mocks.spawn).not.toHaveBeenCalled();
      expect(mocks.logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('capture transport render-process-gone'),
      );
    } finally {
      restore();
    }
  });

  it('right sidebar renderer crash does NOT shut the app down', async () => {
    rsbWindowWebContentsIds.add(45);
    const { handler, app, restore } = await installAndGrabHandler();
    try {
      handler(undefined, { id: 45, isDestroyed: () => false, getType: () => 'window' }, { reason: 'crashed', exitCode: 5 });
      await new Promise((r) => setTimeout(r, 20));
      expect(app.exit).not.toHaveBeenCalled();
      expect(mocks.logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('right sidebar render-process-gone'),
      );
    } finally {
      restore();
    }
  });

  it('Review artifact consent renderer crash denies locally without shutting the app down', async () => {
    reviewArtifactConfirmWebContentsIds.add(47);
    const { handler, app, restore } = await installAndGrabHandler();
    try {
      handler(undefined, { id: 47, isDestroyed: () => false, getType: () => 'window' }, { reason: 'oom', exitCode: 5 });
      await new Promise((r) => setTimeout(r, 20));
      expect(app.exit).not.toHaveBeenCalled();
      expect(mocks.logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('Review artifact consent render-process-gone'),
      );
      expect(mocks.logger.error).not.toHaveBeenCalled();
    } finally {
      restore();
    }
  });

  it('main window renderer crash still shuts the app down with exit(1)', async () => {
    const { handler, app, restore } = await installAndGrabHandler();
    try {
      handler(
        undefined,
        { id: 1, isDestroyed: () => false, getType: () => 'window' },
        { reason: 'crashed', exitCode: 5 },
      );
      await vi.waitFor(() => {
        expect(app.exit).toHaveBeenCalledWith(1);
      });
      // beginShutdown 应布防外部硬杀 watchdog (走默认 spawn, 被顶部 mock 接住)
      expect(mocks.spawn).toHaveBeenCalledTimes(1);
    } finally {
      restore();
    }
  });
});

describe('installQuitHandler', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('disables terminal mirroring before logging broken stdio errors once', async () => {
    const snapshot = snapshotProcessListeners([
      'SIGINT',
      'SIGTERM',
      'exit',
      'uncaughtException',
      'unhandledRejection',
    ]);

    try {
      const { installQuitHandler } = await freshLifecycle();
      installQuitHandler();

      const [handleUncaughtException] = snapshot.added('uncaughtException');
      expect(handleUncaughtException).toBeTypeOf('function');

      const err = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
      handleUncaughtException(err, 'uncaughtException');
      handleUncaughtException(err, 'uncaughtException');

      expect(mocks.disableDevTerminalMirror).toHaveBeenCalledTimes(2);
      expect(mocks.logger.warn).toHaveBeenCalledTimes(1);
      expect(mocks.logger.warn).toHaveBeenCalledWith(
        'disabled dev terminal log mirror after broken stdio',
        err,
      );
    } finally {
      snapshot.restore();
    }
  });

  // #11354: ws reports a timed-out HTTP upgrade as a plain Error without a `code`.
  // A flaky proxy drops the Discord gateway handshake while that channel already owns
  // its retry loop, so this error must not take the whole app down with it.
  it('keeps running when a channel reports a ws handshake timeout without an error code', async () => {
    const snapshot = snapshotProcessListeners([
      'SIGINT',
      'SIGTERM',
      'exit',
      'uncaughtException',
      'unhandledRejection',
    ]);
    try {
      const { installQuitHandler } = await freshLifecycle();
      installQuitHandler();
      const [handleUncaughtException] = snapshot.added('uncaughtException');
      expect(handleUncaughtException).toBeTypeOf('function');

      const err = new Error('Opening handshake has timed out');
      expect((err as NodeJS.ErrnoException).code).toBeUndefined();
      handleUncaughtException(err, 'uncaughtException');
      await new Promise((resolve) => setTimeout(resolve, 20));

      expect(mocks.logger.error).toHaveBeenCalledWith(
        'ignored transient network error (no shutdown)',
        err,
      );
      expect(mocks.logger.error).not.toHaveBeenCalledWith(
        'uncaughtException — shutting down',
        err,
      );
      const { app } = await import('electron');
      expect(app.quit).not.toHaveBeenCalled();
      expect(app.exit).not.toHaveBeenCalled();
      expect(mocks.spawn).not.toHaveBeenCalled();
    } finally {
      snapshot.restore();
    }
  });

  // Guard the match above: any other uncoded Error still shuts down, so a typo or a
  // different ws failure cannot silently turn a real crash into a background log line.
  it('still shuts down for an uncoded WebSocket error that is not a handshake timeout', async () => {
    const snapshot = snapshotProcessListeners([
      'SIGINT',
      'SIGTERM',
      'exit',
      'uncaughtException',
      'unhandledRejection',
    ]);
    try {
      const { installQuitHandler } = await freshLifecycle();
      installQuitHandler(50);
      const [handleUncaughtException] = snapshot.added('uncaughtException');
      const err = new Error('Opening handshake failed: Invalid Sec-WebSocket-Accept header');
      handleUncaughtException(err, 'uncaughtException');
      const { app } = await import('electron');
      await vi.waitFor(() => expect(app.exit).toHaveBeenCalledWith(1));
      expect(mocks.logger.error).toHaveBeenCalledWith(
        'uncaughtException — shutting down',
        err,
      );
    } finally {
      snapshot.restore();
    }
  });

  // #7210: exercise the installed before-quit handler and classify its real persisted marker.
  // The existing exception tests start with an idle app. A pending disposer is the minimal
  // condition needed to reproduce the race in this unit test. The fatal-shutdown
  // notification drives log backfill and must be emitted once even if two exceptions arrive.
  it.each([
    {
      name: 'fatal exception during cleanup',
      timing: 'cleanup',
      error: new TypeError('Object has been destroyed'),
      exitCode: 1,
      kind: 'crash-exit',
      shutdownReason: 'uncaughtException',
    },
    {
      name: 'fatal exception in app.exit before the exit event',
      timing: 'before-exit-event',
      error: new TypeError('Object has been destroyed'),
      exitCode: 0,
      kind: 'crash-exit',
      shutdownReason: 'uncaughtException',
    },
    {
      name: 'fatal exception in app.exit after the exit event',
      timing: 'after-exit-event',
      error: new TypeError('Object has been destroyed'),
      exitCode: 0,
      kind: 'crash-exit',
      shutdownReason: 'uncaughtException',
    },
    {
      name: 'recoverable network error during cleanup',
      timing: 'cleanup',
      error: Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }),
      exitCode: 0,
      kind: 'clean',
      shutdownReason: 'before-quit',
    },
  ])('records the outcome of $name on the next startup', async ({
    error, exitCode, kind, shutdownReason, timing,
  }) => {
    const snapshot = snapshotProcessListeners([
      'SIGINT', 'SIGTERM', 'exit', 'uncaughtException', 'unhandledRejection',
    ]);
    const sigbreakBefore = new Set(process.listeners('SIGBREAK'));
    const previousUserData = electronPaths.userData;
    electronPaths.userData = watchdogTmpDir;
    vi.useFakeTimers({ toFake: ['setInterval'] });
    try {
      const lifecycle = await freshLifecycle();
      const diagnostics = await import('../startup-diagnostics');
      const { app } = await import('electron');
      diagnostics.initStartupDiagnostics();
      lifecycle.installQuitHandler();
      const onFatalShutdown = vi.fn();
      lifecycle.onFatalShutdown(onFatalShutdown);

      let finishCleanup!: () => void;
      const cleanup = new Promise<void>((resolve) => { finishCleanup = resolve; });
      const dispose = vi.fn(() => cleanup);
      lifecycle.onQuit('pending-cleanup', dispose, 'post-async');

      const [, beforeQuit] = (vi.mocked(app.on).mock.calls as unknown as Array<[
        string, (event: { preventDefault(): void }) => void,
      ]>).find(([event]) => event === 'before-quit')!;
      const event = { preventDefault: vi.fn() };
      beforeQuit(event);
      expect(event.preventDefault).toHaveBeenCalledOnce();
      expect(dispose).toHaveBeenCalledOnce();

      const [uncaughtException] = snapshot.added('uncaughtException');
      const raiseError = () => uncaughtException(error, 'uncaughtException');
      vi.mocked(app.exit).mockImplementationOnce((actualExitCode = 0) => {
        if (timing === 'before-exit-event') raiseError();
        for (const onExit of snapshot.added('exit')) onExit(actualExitCode);
        if (timing === 'after-exit-event') raiseError();
      });
      if (timing === 'cleanup') {
        raiseError();
        raiseError();
      }
      const repeatedQuit = { preventDefault: vi.fn() };
      beforeQuit(repeatedQuit);
      expect(app.exit).not.toHaveBeenCalled();
      finishCleanup();

      await vi.waitFor(() => expect(app.exit).toHaveBeenCalledOnce());
      const nextStart = new diagnostics.RunMarkerStore({
        dir: join(watchdogTmpDir, 'diagnostics', 'run-markers'),
        pid: process.pid + 1,
        version: 'next',
        isPidAlive: () => false,
      });
      expect(nextStart.analyzePreviousRuns()).toMatchObject([
        { kind, marker: { exitCode, shutdownReason, disposedAt: expect.any(String) } },
      ]);
      expect(onFatalShutdown.mock.calls).toEqual(
        kind === 'crash-exit' ? [['uncaughtException']] : [],
      );
      expect(dispose).toHaveBeenCalledOnce();
      expect(repeatedQuit.preventDefault).toHaveBeenCalledOnce();
    } finally {
      electronPaths.userData = previousUserData;
      vi.useRealTimers();
      for (const listener of process.listeners('SIGBREAK')) {
        if (!sigbreakBefore.has(listener)) process.removeListener('SIGBREAK', listener);
      }
      snapshot.restore();
    }
  });

  // Issue #9600: Electron terminates the process right after 'session-end' returns, so the
  // handler's own marker write is the only exit record the next start will see.
  it('win32 session-end records the exit reason so the next start does not see a crash', async () => {
    const snapshot = snapshotProcessListeners(['SIGINT', 'SIGTERM', 'exit', 'uncaughtException', 'unhandledRejection']);
    const sigbreakBefore = new Set(process.listeners('SIGBREAK'));
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    electronPaths.userData = watchdogTmpDir;
    vi.useFakeTimers({ toFake: ['setInterval'] }); // run-marker heartbeat must not outlive the tmp dir
    try {
      const lifecycle = await freshLifecycle();
      const diagnostics = await import('../startup-diagnostics');
      diagnostics.initStartupDiagnostics();
      lifecycle.prepareShutdownWatchdogScript({ platform: 'win32', tmpDir: watchdogTmpDir });
      Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
      lifecycle.installQuitHandler();
      Object.defineProperty(process, 'platform', platform);

      const { app } = await import('electron');
      const [, onWindowCreated] = (vi.mocked(app.on).mock.calls as unknown as Array<[string, (e: unknown, w: EventEmitter) => void]>)
        .find(([event]) => event === 'browser-window-created')!;
      const win = new EventEmitter();
      onWindowCreated({}, win);
      win.emit('session-end', { reasons: ['shutdown'] });

      const nextStart = new diagnostics.RunMarkerStore({
        dir: join(watchdogTmpDir, 'diagnostics', 'run-markers'),
        pid: process.pid + 1,
        version: 'next',
        isPidAlive: () => false,
      });
      expect(nextStart.analyzePreviousRuns()).toMatchObject([
        { kind: 'shutdown-incomplete', marker: { pid: process.pid, shutdownReason: 'session-end' } },
      ]);
      expect(app.exit).not.toHaveBeenCalled();
    } finally {
      Object.defineProperty(process, 'platform', platform);
      vi.useRealTimers();
      for (const listener of process.listeners('SIGBREAK')) {
        if (!sigbreakBefore.has(listener)) process.removeListener('SIGBREAK', listener);
      }
      snapshot.restore();
    }
  });

  // 回归依据：全网定时任务前置检查钩子 (cindy-schedule-hook) 按 pre-run-hook.ts 协议以
  // exit 2 正常跳过本轮时，Electron child-process-gone 在 Windows 上报 reason='crashed'
  // exitCode=2，在 macOS/Linux 上报 reason='abnormal-exit' exitCode=512 (waitpid 2<<8)。
  // 覆盖缺口：此前 lifecycle.test.ts 未覆盖 child-process-gone 分支，导致正常跳过被记为 ERROR。
  // 最小失败输入：installQuitHandler() 注册的 child-process-gone 收到 cindy-schedule-hook 的跳过事件。
  // tier: unit（经真实 installQuitHandler 入口驱动，无真实子进程）。
  describe('child-process-gone: cindy-schedule-hook protocol skip downgrade', () => {
    async function emitChildProcessGone(
      platformValue: NodeJS.Platform,
      details: {
        type: string;
        reason: string;
        exitCode: number;
        name?: string;
        serviceName?: string;
      },
    ) {
      const snapshot = snapshotProcessListeners([
        'SIGINT',
        'SIGTERM',
        'exit',
        'uncaughtException',
        'unhandledRejection',
      ]);
      const sigbreakBefore = new Set(process.listeners('SIGBREAK'));
      const platformDesc = Object.getOwnPropertyDescriptor(process, 'platform')!;
      mocks.logger.info.mockClear();
      mocks.logger.warn.mockClear();
      mocks.logger.error.mockClear();
      try {
        const lifecycle = await freshLifecycle();
        if (platformValue === 'win32') {
          lifecycle.prepareShutdownWatchdogScript({ platform: 'win32', tmpDir: watchdogTmpDir });
        }
        Object.defineProperty(process, 'platform', { ...platformDesc, value: platformValue });
        lifecycle.installQuitHandler();

        const { app } = await import('electron');
        const [, onChildProcessGone] = (
          vi.mocked(app.on).mock.calls as unknown as Array<
            [string, (event: unknown, d: typeof details) => void]
          >
        ).find(([event]) => event === 'child-process-gone')!;
        onChildProcessGone({}, details);
      } finally {
        Object.defineProperty(process, 'platform', platformDesc);
        for (const listener of process.listeners('SIGBREAK')) {
          if (!sigbreakBefore.has(listener)) process.removeListener('SIGBREAK', listener);
        }
        snapshot.restore();
      }
    }

    it.each([
      {
        label: 'win32 crashed exitCode=2',
        platform: 'win32' as const,
        details: {
          type: 'Utility',
          reason: 'crashed',
          exitCode: 2,
          name: 'cindy-schedule-hook',
          serviceName: 'node.mojom.NodeService',
        },
      },
      {
        label: 'win32 abnormal-exit exitCode=2',
        platform: 'win32' as const,
        details: {
          type: 'Utility',
          reason: 'abnormal-exit',
          exitCode: 2,
          name: 'cindy-schedule-hook',
          serviceName: 'node.mojom.NodeService',
        },
      },
      {
        label: 'darwin abnormal-exit exitCode=512 (waitpid 2<<8)',
        platform: 'darwin' as const,
        details: {
          type: 'Utility',
          reason: 'abnormal-exit',
          exitCode: 512,
          name: 'cindy-schedule-hook',
          serviceName: 'node.mojom.NodeService',
        },
      },
      {
        label: 'linux abnormal-exit exitCode=512 (waitpid 2<<8)',
        platform: 'linux' as const,
        details: {
          type: 'Utility',
          reason: 'abnormal-exit',
          exitCode: 512,
          name: 'cindy-schedule-hook',
          serviceName: 'node.mojom.NodeService',
        },
      },
    ])('downgrades $label to info without logging error', async ({ platform, details }) => {
      await emitChildProcessGone(platform, details);
      expect(mocks.logger.error).not.toHaveBeenCalled();
      expect(mocks.logger.info).toHaveBeenCalledWith(
        `child-process-gone: type=${details.type} reason=${details.reason} ` +
          `exitCode=${details.exitCode} name=${details.name} serviceName=${details.serviceName} ` +
          '(expected pre-run hook skip)',
      );
    });

    it.each([
      {
        label: 'win32 schedule-hook exitCode=1',
        platform: 'win32' as const,
        details: {
          type: 'Utility',
          reason: 'crashed',
          exitCode: 1,
          name: 'cindy-schedule-hook',
          serviceName: 'node.mojom.NodeService',
        },
      },
      {
        label: 'win32 schedule-hook negative exitCode=-1',
        platform: 'win32' as const,
        details: {
          type: 'Utility',
          reason: 'crashed',
          exitCode: -1,
          name: 'cindy-schedule-hook',
          serviceName: 'node.mojom.NodeService',
        },
      },
      {
        label: 'win32 schedule-hook exitCode=512 is a real failure on Windows',
        platform: 'win32' as const,
        details: {
          type: 'Utility',
          reason: 'crashed',
          exitCode: 512,
          name: 'cindy-schedule-hook',
          serviceName: 'node.mojom.NodeService',
        },
      },
      {
        label: 'win32 schedule-hook oom even with exitCode=2',
        platform: 'win32' as const,
        details: {
          type: 'Utility',
          reason: 'oom',
          exitCode: 2,
          name: 'cindy-schedule-hook',
          serviceName: 'node.mojom.NodeService',
        },
      },
      {
        label: 'win32 schedule-hook launch-failed even with exitCode=2',
        platform: 'win32' as const,
        details: {
          type: 'Utility',
          reason: 'launch-failed',
          exitCode: 2,
          name: 'cindy-schedule-hook',
          serviceName: 'node.mojom.NodeService',
        },
      },
      {
        label: 'darwin schedule-hook abnormal-exit exitCode=256 (exit 1)',
        platform: 'darwin' as const,
        details: {
          type: 'Utility',
          reason: 'abnormal-exit',
          exitCode: 256,
          name: 'cindy-schedule-hook',
          serviceName: 'node.mojom.NodeService',
        },
      },
      {
        label: 'darwin schedule-hook crashed signal exitCode=2 must not be swallowed',
        platform: 'darwin' as const,
        details: {
          type: 'Utility',
          reason: 'crashed',
          exitCode: 2,
          name: 'cindy-schedule-hook',
          serviceName: 'node.mojom.NodeService',
        },
      },
      {
        label: 'darwin schedule-hook oom even with exitCode=512',
        platform: 'darwin' as const,
        details: {
          type: 'Utility',
          reason: 'oom',
          exitCode: 512,
          name: 'cindy-schedule-hook',
          serviceName: 'node.mojom.NodeService',
        },
      },
      {
        label: 'win32 other utility cindy-ghost-node:* exitCode=2',
        platform: 'win32' as const,
        details: {
          type: 'Utility',
          reason: 'crashed',
          exitCode: 2,
          name: 'cindy-ghost-node:plugin-a',
          serviceName: 'node.mojom.NodeService',
        },
      },
      {
        label: 'darwin other utility cindy-ghost-node:* exitCode=512',
        platform: 'darwin' as const,
        details: {
          type: 'Utility',
          reason: 'abnormal-exit',
          exitCode: 512,
          name: 'cindy-ghost-node:plugin-a',
          serviceName: 'node.mojom.NodeService',
        },
      },
      {
        label: 'win32 non-Utility process with same name exitCode=2',
        platform: 'win32' as const,
        details: {
          type: 'GPU',
          reason: 'crashed',
          exitCode: 2,
          name: 'cindy-schedule-hook',
        },
      },
    ])('still logs error for $label', async ({ platform, details }) => {
      await emitChildProcessGone(platform, details);
      expect(mocks.logger.error).toHaveBeenCalledOnce();
      expect(mocks.logger.error).toHaveBeenCalledWith(
        expect.stringContaining(
          `child-process-gone: type=${details.type} reason=${details.reason} exitCode=${details.exitCode}`,
        ),
      );
      expect(mocks.logger.info).not.toHaveBeenCalledWith(
        expect.stringContaining('child-process-gone:'),
      );
    });
  });

  // 回归依据：生产 v0.1.159 win32（CN-YNGN-RESW / CN-5QNZ-8QKF）崩溃热路径下异步 WriteStream 未同步刷盘，
  // 导致 notifyFatalShutdown（crash-immediate）读盘与 app.exit 前核心崩溃日志丢失。
  // 同时必须守住 arm-first 不变量：外部硬杀 watchdog 始终先于同步刷盘布防，防止坏盘卡死时无人兜底。
  // 覆盖缺口：此前 lifecycle.test.ts 未断言 watchdog -> flushMainLogSync -> notifyFatalShutdown -> app.exit 的顺序契约，
  // 也未覆盖 win32 session-end 与退出中途 uncaughtException 的同步刷盘调用。
  // 最小失败输入：经真实 installQuitHandler 分别触发 uncaughtException、render-process-gone、session-end 与非致命分支。
  // tier: unit（Electron/logger/spawn mock，无真实子进程）。
  describe('fatal and exit hot-path synchronous log flushing order', () => {
    it.each(['uncaughtException', 'render-process-gone'] as const)(
      'arms watchdog before flushMainLogSync, flushes before notifyFatalShutdown and app.exit on %s',
      async (trigger) => {
        const snapshot = snapshotProcessListeners([
          'SIGINT', 'SIGTERM', 'exit', 'uncaughtException', 'unhandledRejection',
        ]);
        const sigbreakBefore = new Set(process.listeners('SIGBREAK'));
        vi.clearAllMocks();
        try {
          const events: string[] = [];
          mocks.spawn.mockImplementation(() => {
            events.push('watchdog-spawn');
            return { unref: vi.fn() };
          });
          mocks.flushMainLogSync.mockImplementation((opts?: { enterSyncMode?: boolean }) => {
            events.push(opts?.enterSyncMode ? 'flush-sync-mode' : 'flush');
          });

          const lifecycle = await freshLifecycle();
          const { app } = await import('electron');
          vi.mocked(app.exit).mockImplementation((code) => {
            events.push(`app-exit:${code}`);
          });
          lifecycle.onFatalShutdown((reason) => {
            events.push(`notify-fatal:${reason}`);
          });

          const mainContents = { id: 101, isDestroyed: () => false, getType: () => 'window' };
          const mainWin = Object.assign(new EventEmitter(), { webContents: mainContents });
          lifecycle.trackMainWindow(mainWin as unknown as Electron.BrowserWindow, () => false);
          lifecycle.installQuitHandler(50);

          if (trigger === 'uncaughtException') {
            const [onUncaught] = snapshot.added('uncaughtException');
            onUncaught(new Error('fatal-order-boom'), 'uncaughtException');
          } else {
            const [, onRenderGone] = (
              vi.mocked(app.on).mock.calls as unknown as Array<
                [string, (e: unknown, wc: typeof mainContents, d: { reason: string; exitCode: number }) => void]
              >
            ).find(([event]) => event === 'render-process-gone')!;
            onRenderGone({}, mainContents, { reason: 'crashed', exitCode: 2 });
          }

          await vi.waitFor(() => expect(app.exit).toHaveBeenCalledWith(1));

          const watchdogIdx = events.indexOf('watchdog-spawn');
          const firstFlushIdx = events.indexOf('flush-sync-mode');
          const notifyIdx = events.findIndex((e) => e.startsWith('notify-fatal:'));
          const exitIdx = events.indexOf('app-exit:1');

          expect(watchdogIdx).toBeGreaterThanOrEqual(0);
          expect(firstFlushIdx).toBeGreaterThan(watchdogIdx);
          expect(notifyIdx).toBeGreaterThan(firstFlushIdx);
          expect(exitIdx).toBeGreaterThan(notifyIdx);
          // disposer 结束之后、app.exit(1) 之前也必须再次同步刷盘。
          expect(events.slice(notifyIdx + 1, exitIdx)).toContain('flush-sync-mode');
        } finally {
          mocks.spawn.mockImplementation(() => ({ unref: vi.fn() }));
          mocks.flushMainLogSync.mockReset();
          for (const listener of process.listeners('SIGBREAK')) {
            if (!sigbreakBefore.has(listener)) process.removeListener('SIGBREAK', listener);
          }
          snapshot.restore();
        }
      },
    );

    it('flushes synchronously before notifyFatalShutdown on uncaughtException during active quit and on win32 session-end, while skipping non-fatal paths', async () => {
      const snapshot = snapshotProcessListeners([
        'SIGINT', 'SIGTERM', 'exit', 'uncaughtException', 'unhandledRejection',
      ]);
      const sigbreakBefore = new Set(process.listeners('SIGBREAK'));
      const platformDesc = Object.getOwnPropertyDescriptor(process, 'platform')!;
      vi.clearAllMocks();
      try {
        const events: string[] = [];
        mocks.flushMainLogSync.mockImplementation((opts?: { enterSyncMode?: boolean }) => {
          events.push(opts?.enterSyncMode ? 'flush-sync-mode' : 'flush');
        });

        const lifecycle = await freshLifecycle();
        lifecycle.prepareShutdownWatchdogScript({ platform: 'win32', tmpDir: watchdogTmpDir });
        Object.defineProperty(process, 'platform', { ...platformDesc, value: 'win32' });
        lifecycle.installQuitHandler(50);
        Object.defineProperty(process, 'platform', platformDesc);

        const { app } = await import('electron');
        const [onUncaught] = snapshot.added('uncaughtException');
        const [, onRenderGone] = (
          vi.mocked(app.on).mock.calls as unknown as Array<
            [string, (e: unknown, wc: { id: number; isDestroyed(): boolean; getType(): string }, d: { reason: string; exitCode: number }) => void]
          >
        ).find(([event]) => event === 'render-process-gone')!;

        // 非致命路径：瞬时网络错误与 webview guest 崩溃均不触发同步刷盘。
        onUncaught(Object.assign(new Error('connect ETIMEDOUT'), { code: 'ETIMEDOUT' }), 'uncaughtException');
        onRenderGone({}, { id: 999, isDestroyed: () => false, getType: () => 'webview' }, { reason: 'oom', exitCode: 1 });
        expect(mocks.flushMainLogSync).not.toHaveBeenCalled();

        // win32 session-end：返回前必须同步刷出主日志。
        const [, onWindowCreated] = (
          vi.mocked(app.on).mock.calls as unknown as Array<[string, (e: unknown, w: EventEmitter) => void]>
        ).find(([event]) => event === 'browser-window-created')!;
        const win = new EventEmitter();
        onWindowCreated({}, win);
        win.emit('session-end', { reasons: ['shutdown'] });
        expect(events).toEqual(['flush-sync-mode']);

        // 退出中途发生 uncaughtException：在 notifyFatalShutdown 之前同步刷盘。
        events.length = 0;
        let releaseQuit!: () => void;
        const holdQuit = new Promise<void>((r) => { releaseQuit = r; });
        lifecycle.onQuit('hold', () => holdQuit, 'async');
        lifecycle.onFatalShutdown((reason) => { events.push(`notify-fatal:${reason}`); });
        const [, beforeQuit] = (
          vi.mocked(app.on).mock.calls as unknown as Array<[string, (e: { preventDefault(): void }) => void]>
        ).find(([event]) => event === 'before-quit')!;
        beforeQuit({ preventDefault: vi.fn() });
        events.length = 0;

        onUncaught(new Error('crash-during-quit'), 'uncaughtException');
        expect(events).toEqual(['flush-sync-mode', 'notify-fatal:uncaughtException']);

        releaseQuit();
        await vi.waitFor(() => expect(app.exit).toHaveBeenCalledWith(1));
      } finally {
        Object.defineProperty(process, 'platform', platformDesc);
        mocks.flushMainLogSync.mockReset();
        for (const listener of process.listeners('SIGBREAK')) {
          if (!sigbreakBefore.has(listener)) process.removeListener('SIGBREAK', listener);
        }
        snapshot.restore();
      }
    });
  });
});
