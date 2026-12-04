/**
 * backgroundCommands.test.ts —— 后台命令服务的完成回注契约。
 *
 * 测试价值
 * - 生产入口与可观察结果:createBackgroundCommandService.start 用真实子进程跑
 *   shell 命令;命令退出后宿主通过 enqueueReport(scheduler 撞忙排队桥)收到
 *   「后台命令完成」报告 —— 退出码语义、日志尾部、投递 origin 是本功能的
 *   核心对外契约,坏了等于回调通道静默失灵。
 * - Bug/规则依据:新能力(工程规则 docs/dev-rules/engineering-conventions.md
 *   §3.2);契约 = 完成必报、退出码正确、每 run 只报一次。
 * - 现有覆盖缺口:新模块,无既有覆盖。
 * - 最小失败输入:退出码非 0 且带输出的短命令;启动参数缺失;不存在 cwd。
 * - tier:unit(真实短命子进程 + 临时目录,无网络/DB)。
 * - 最小失败输入还包括：持续输出超过 5MB 上限的命令（验体量巡检杀树 + 文件有界）、
 *   输出超过 64KB 尾窗的命令（验报告尾部取自文件末尾，长输出的结论不丢）；
 *   日志目录不可建（验拒绝启动不静默无日志）；命令退出后名额立即让出（2026-11-13
 *   事故：win32 名额占到硬顶，秒死命令堵满全局 8 槽），治理计时器不随名额失效。
 * - 最小失败输入还包括：默认 bash 在 Windows 上必须落 Git Bash 而非 WSL（2026-11-14
 *   口径事故回归：旧实现 spawn(shell:true) 落 cmd，裸 bash 解析到 WSL，前台能跑的
 *   命令后台必死）；shell=powershell 时命令由 PowerShell 解释（EncodedCommand 免
 *   转义）。shell 菜单与前台 bash/powershell 工具同源。
 * - 最小失败输入还包括：受理宽限窗内退出的命令（秒败/短命令）——结果作为工具结果
 *   同步返回且不再回注（2026-11-14 回投时机收口：病态短尾巴走前台语义，秒败不占
 *   轮次），窗口后仍运行的转后台照旧回注。
 * - 最小失败输入还包括：宿主退出/重启时在跑命令没有回注（2026-11-15 ab-old3
 *   事故：报告所有权只在发起实例内存里，宿主一死会话永久等待）——退出遗言
 *   （flushTerminationReports 萰持久队列，重启后送达）与启动对账（meta 心跳
 *   过期的孤儿补投，投后删 meta 一次性；新鲜心跳跳过多实例活写者）。
 * - 2026-12-04 打包事故（报告入队后滞留，宿主重启即永久丢失）补充的第二层：
 *   meta 从「运行中凭证」升级为「投递责任凭证」——settle 时把定格的真实报告
 *   写进 meta（不删），队列受理成功才删；崩溃/重启落在投递窗口内时，启动对账
 *   凭 meta 补投真实结果而非「结果未知」。
 * - 实测耗时：本机 < 40s（18 用例，含 5MB 输出用例、名额让出等待、宽限窗（同步完成/超限/超时）、宿主中断遗言与启动对账、两个 shell 用例）。
 */

import { spawn } from 'node:child_process';
import { closeSync, openSync } from 'node:fs';
import { access, mkdir, mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import {
  BACKGROUND_COMMAND_LOG_CAP_BYTES,
  BACKGROUND_COMMAND_MAX_CONCURRENT,
  createBackgroundCommandService,
  type BackgroundCommandServiceDeps,
} from '../background-commands.js';

const noopLogger = { info: () => {}, warn: () => {} };

let logDir: string;

beforeEach(async () => {
  logDir = await mkdtemp(path.join(tmpdir(), 'bg-cmd-test-'));
});

afterEach(async () => {
  // Windows 上刚被杀的进程树可能仍持着日志文件句柄，rm 立即跑会 EBUSY；
  // 有限重试等句柄释放（清理时机问题，不是断言问题）。
  for (let i = 0; i < 6; i += 1) {
    try {
      await rm(logDir, { recursive: true, force: true });
      break;
    } catch (error) {
      if (i === 5) throw error;
      // real-wait: 清理重试等待被杀进程树的句柄释放，无事件可等。
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
});

function buildService(
  capture: ReturnType<typeof vi.fn>,
  resolveLogDir?: () => string,
  depsOverride?: Partial<BackgroundCommandServiceDeps>,
) {
  // 用例自带实现时不覆盖(如 retry 序列);裸 vi.fn() 才兑默认成功实现。
  if (capture.getMockImplementation() === undefined) {
    // 默认桥 mock 模仿真实桥的两段确认:内存受理(返 clientId)后,队列快照写盘
    // 成功才触发 onSnapshotPersisted。真实协调器里这两步之间可能隔一次磁盘 IO,
    // 用例可注入不触发落盘确认的桥验证「受理不删凭证」。
    capture.mockImplementation(async (request: { onSnapshotPersisted?: () => void }) => {
      queueMicrotask(() => request.onSnapshotPersisted?.());
      return { clientId: 'c1' };
    });
  }
  // 服务实例终身绑定创建时的目录:生产里一个实例就是一个账号的目录,孤儿巡检
  // 不能随模块级可变变量漂移到别的目录(否则会截掉在其它用例中在册的日志)。
  const boundLogDir = resolveLogDir ? null : logDir;
  const deps: BackgroundCommandServiceDeps = {
    // 排队桥的最小形状:成功受理即返 clientId。
    enqueueReport: capture,
    resolveLogDir: resolveLogDir ?? (boundLogDir ? () => boundLogDir : () => logDir),
    logger: noopLogger,
    // 默认窄宽限窗：绝大多数用例走「仍运行的转后台」路径；宽限窗同步路径由
    // 专门用例注入大窗验证。
    startGraceMs: 60,
    ...depsOverride,
  };
  return createBackgroundCommandService(deps);
}

function firstReport(capture: ReturnType<typeof vi.fn>) {
  expect(capture).toHaveBeenCalledTimes(1);
  return capture.mock.calls[0][0] as {
    sessionId: string;
    text: string;
    persistedContent: string;
    origin: { kind: string; scheduleId: string; scheduleName: string };
    inheritTargetPlanMode?: boolean;
  };
}

it('命令退出后回注一次完成报告:退出码、日志尾部、scheduler origin', async () => {
  const capture = vi.fn();
  const service = buildService(capture);
  const result = await service.start({
    sessionId: 'sess-1',
    // 活过宽限窗（buildService 默认 60ms）：走后台路径，报告照旧回注。
    command: `${JSON.stringify(process.execPath)} -e "setTimeout(() => { console.log('gate-output-line'); console.log('\\u001b[32mgate-tail-line\\u001b[0m'); process.exit(3) }, 500)"`,
    cwd: logDir,
  });
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error('start should succeed');
  expect(result.completed).toBeUndefined();

  await vi.waitFor(() => expect(capture).toHaveBeenCalledTimes(1), { timeout: 10_000 });
  const report = firstReport(capture);
  expect(report.sessionId).toBe('sess-1');
  expect(report.text).toContain('状态：exit 3');
  expect(report.text).toContain('gate-output-line');
  expect(report.text).toContain('完整日志：');
  expect(report.persistedContent).toContain('后台命令完成');
  // 摘要行要把「结果」先亮出来：退出码 + 末尾输出行（命令本身排后面）。
  expect(report.persistedContent).toContain('exit 3');
  // 末尾取最后两行（报错行 + 自己的收尾 echo 都要看得到），且剥掉颜色转义。
  expect(report.persistedContent).toContain('末尾「gate-output-line」「gate-tail-line」');
  expect(report.persistedContent).not.toContain('\u001b');
  expect(report.origin).toMatchObject({ kind: 'scheduler', scheduleName: '后台命令' });
  expect(report.origin.scheduleId).toMatch(/^bgcmd:bg-/);
  expect(report.inheritTargetPlanMode).toBe(true);
  // 日志文件真实存在且含命令输出。
  const logText = await readFile((result as { ok: true; logPath: string }).logPath, 'utf8');
  expect(logText).toContain('gate-output-line');
  // 报告即名额让出：命令退出后并发名额立即回收，秒死命令不再堵住新命令
  // （2026-11-13 事故回归：旧口径 win32 名额占到硬顶，全局 8 槽被死命令堵满）。
  // 治理不随名额走：POSIX 组探测照旧等树死透，win32 硬顶计时器照旧到点留痕。
  expect(service.runningCount()).toBe(0);
});

it('宿主中断遗言：flushTerminationReports 投「宿主中断」报告，持久队列跨重启可达；dispose 纯杀树不重复投', async () => {
  const capture = vi.fn();
  const service = buildService(capture);
  await service.start({
    sessionId: 'sess-flush',
    command: `${JSON.stringify(process.execPath)} -e "setTimeout(() => process.exit(0), 30_000)"`,
    cwd: logDir,
  });
  await service.flushTerminationReports();
  expect(capture).toHaveBeenCalledTimes(1);
  const report = capture.mock.calls[0]?.[0] as {
    sessionId?: string;
    text?: string;
    persistedContent?: string;
  };
  expect(report.sessionId).toBe('sess-flush');
  expect(report.text).toContain('观察中断');
  expect(report.persistedContent).toContain('后台命令观察中断');
  // dispose 纯杀树：退出流程在遗言之后调用它，不会产生第二份报告。
  service.dispose();
  // real-wait: 断言「不再产生第二份报告」是负向观察，杀树到 exit 回调的间隔只能真实等待。
  await new Promise((resolve) => setTimeout(resolve, 400));
  expect(capture).toHaveBeenCalledTimes(1);
});

it('启动对账：心跳过期的孤儿 meta 补投「宿主中断」报告并删除', async () => {
  const staleLog = path.join(logDir, 'bg-crashtest.log');
  const staleMeta = `${staleLog}.meta.json`;
  await writeFile(staleLog, 'stale-partial-out\n', 'utf8');
  await writeFile(
    staleMeta,
    JSON.stringify({
      sessionId: 'sess-crash',
      command: 'bash /tmp/ab-old3.sh',
      runId: 'bg-crashtest',
      logPath: staleLog,
      startedAt: Date.now() - 60_000,
    }),
    'utf8',
  );
  const stale = new Date(Date.now() - 60_000);
  await utimes(staleMeta, stale, stale);
  const capture = vi.fn();
  buildService(capture); // 创建即对账
  await vi.waitFor(() => expect(capture).toHaveBeenCalledTimes(1), { timeout: 5_000 });
  const report = capture.mock.calls[0]?.[0] as { sessionId?: string; text?: string };
  expect(report.sessionId).toBe('sess-crash');
  expect(report.text).toContain('观察中断');
  expect(report.text).toContain('ab-old3.sh');
  // 受理后删 meta：一次性(deliverReport 在受理分支里删,等它落地)。
  await vi.waitFor(() => expect(access(staleMeta)).rejects.toThrow(), { timeout: 5_000 });
});

it('对账的新鲜记录延后复查：活写者 mtime 前进=跳过，死残留=接管补投', async () => {
  // 两个心跳「看似新鲜」的 meta：A 有活写者每 100ms touch（模拟并存实例），
  // B 的写者已死（快速重开场景）。复查时 A 的 mtime 前进过=真活写者跳过；
  // B 没动=死残留，接管补投（回归 Greptile P1：新鲜记录不再被永久跳过）。
  const liveLog = path.join(logDir, 'bg-freshlive.log');
  const liveMeta = `${liveLog}.meta.json`;
  const deadLog = path.join(logDir, 'bg-freshdead.log');
  const deadMeta = `${deadLog}.meta.json`;
  for (const [log, meta, runId, sessionId] of [
    [liveLog, liveMeta, 'bg-freshlive', 'sess-fresh-live'],
    [deadLog, deadMeta, 'bg-freshdead', 'sess-fresh-dead'],
  ] as const) {
    await writeFile(log, 'out\n', 'utf8');
    await writeFile(
      meta,
      JSON.stringify({
        sessionId,
        command: `cmd-${runId}`,
        runId,
        logPath: log,
        startedAt: Date.now() - 60_000,
      }),
      'utf8',
    );
  }
  const toucher = setInterval(() => {
    void utimes(liveMeta, new Date(), new Date()).catch(() => {});
  }, 100);
  toucher.unref?.();
  try {
    const capture = vi.fn();
    buildService(capture, undefined, { reconcileRecheckDelayMs: 200 });
    // 复查时点(200ms)后：死残留被接管补投；活写者仍被跳过。
    await vi.waitFor(() => expect(capture).toHaveBeenCalledTimes(1), { timeout: 5_000 });
    const report = capture.mock.calls[0]?.[0] as { sessionId?: string };
    expect(report.sessionId).toBe('sess-fresh-dead');
    await vi.waitFor(() => expect(access(deadMeta)).rejects.toThrow(), { timeout: 5_000 });
    await expect(access(liveMeta)).resolves.toBeUndefined();
  } finally {
    clearInterval(toucher);
  }
});

it('对账定格写回失败：原凭证保留、照常补投（宁双投不丢投）', async () => {
  // running 态孤儿 meta + 日志在盘。让定格写回必然失败：同路径预置同名目录，
  // writeFile(临时文件)在所有平台都报 EISDIR——回归 Greptile P1：旧实现先截断
  // 唯一副本、写失败再删，报告读进内存却永远投不出去。新口径：任何写失败都
  // 保留原记录（仍是 running 态可证未被动过）并照常补投。
  const log = path.join(logDir, 'bg-reconcile-wfail.log');
  const meta = `${log}.meta.json`;
  await writeFile(log, 'wfail-out\n', 'utf8');
  await writeFile(
    meta,
    JSON.stringify({
      sessionId: 'sess-wfail',
      command: 'reconcile --wfail',
      runId: 'bg-reconcile-wfail',
      logPath: log,
      startedAt: Date.now() - 60_000,
    }),
    'utf8',
  );
  const stale = new Date(Date.now() - 60_000);
  await utimes(meta, stale, stale);
  await mkdir(`${meta}.reconcile.tmp`);
  // 桥只受理不触发落盘确认：本用例只关心「写失败不阻断补投、不毁凭证」
  // 这一段，凭证不能被收尾路径提前删掉。
  const capture = vi.fn();
  capture.mockImplementation(async () => ({ clientId: 'c-wfail' }));
  buildService(capture);
  await vi.waitFor(() => expect(capture).toHaveBeenCalledTimes(1), { timeout: 5_000 });
  const report = capture.mock.calls[0]?.[0] as { sessionId?: string; text?: string };
  expect(report.sessionId).toBe('sess-wfail');
  expect(report.text).toContain('观察中断');
  expect(report.text).toContain('reconcile --wfail');
  // 原凭证一字未动：仍是 running 态（若被截断重写会变 settled）；真实对账按
  // 原记录（连同日志）再补一遍，不丢投。
  const kept = JSON.parse(await readFile(meta, 'utf8')) as { state?: string; runId?: string };
  expect(kept.state).toBeUndefined();
  expect(kept.runId).toBe('bg-reconcile-wfail');
});

it('dispose 停投递心跳：已受理未落盘的报告不再续写 mtime（下个实例按陈旧接管）', async () => {
  // real command 走完整链路：桥只受理不落盘确认，报告滞留在内存队列；此时
  // dispose（账号边界）——修复 Greptile P1：心跳闭包不在 running 表里，旧实现
  // 清不到它，mtime 永久前进，切回本账号的新实例把无主记录当活写者永远跳过。
  // 断言 dispose 后 mtime 冻结（2.6s > 心跳周期 2s 仍不动）= 责任已交出。
  const capture = vi.fn();
  capture.mockImplementation(async () => ({ clientId: 'c-dispose-hb' }));
  const service = buildService(capture);
  const started = await service.start({
    sessionId: 'sess-dispose-hb',
    // 活过宽限窗（buildService 默认 60ms）：走后台路径，投递心跳才存在。
    command: `${JSON.stringify(process.execPath)} -e "setTimeout(() => process.exit(0), 300)"`,
    cwd: logDir,
    timeoutMs: 10_000,
  });
  expect(started.ok).toBe(true);
  if (!started.ok) throw new Error('start should succeed');
  await vi.waitFor(() => expect(capture).toHaveBeenCalledTimes(1), { timeout: 10_000 });
  const dirEntries = await readdir(logDir);
  const metaName = dirEntries.find((name) => name.startsWith('bg-') && name.endsWith('.meta.json'));
  expect(metaName).toBeDefined();
  const metaFile = path.join(logDir, metaName!);
  const metaBefore = JSON.parse(await readFile(metaFile, 'utf8')) as { report?: unknown };
  expect(metaBefore.report).toBeDefined();
  const before = (await stat(metaFile)).mtimeMs;
  service.dispose();
  // real-wait: 「心跳不再前进」是负向观察，心跳周期 2s，等过一个周期再比 mtime。
  await new Promise((resolve) => setTimeout(resolve, 2_600));
  const after = (await stat(metaFile)).mtimeMs;
  expect(Math.abs(after - before)).toBeLessThan(100);
  // 凭证不动：dispose 停表不删 meta，下个实例按陈旧接管补投。
  const kept = JSON.parse(await readFile(metaFile, 'utf8')) as { report?: unknown };
  expect(kept.report).toEqual(metaBefore.report);
});

it('暂停队列时退出：遗言没进队列就不删 meta，留给下次启动对账（报告不随进程死亡丢失）', async () => {
  const capture = vi.fn();
  let accepting = false;
  const service = buildService(capture, undefined, {
    enqueueReport: async () => (accepting ? { duplicate: true } : { retry: true }),
  });
  const started = await service.start({
    sessionId: 'sess-pause',
    command: `${JSON.stringify(process.execPath)} -e "setTimeout(() => process.exit(0), 30_000)"`,
    cwd: logDir,
  });
  if (!started.ok) throw new Error('start should succeed');
  const metaPath = `${started.logPath}.meta.json`;
  await expect(access(metaPath)).resolves.toBeUndefined(); // start 写了旁车
  await service.flushTerminationReports(); // 队列暂停：预算内等不进队列
  // 遗言没进队列：meta 保留（settle 只在队列受理后删），交给下次启动对账。
  await expect(access(metaPath)).resolves.toBeUndefined();
  expect(capture).not.toHaveBeenCalled();
  service.dispose(); // 杀树触发的 exit 会把定格报告写进 meta：仍保留，切回账号时补投
  // real-wait: 断言 meta 未被删除是负向观察，需等杀树引发的 exit 回调走完。
  await new Promise((resolve) => setTimeout(resolve, 400));
  await expect(access(metaPath)).resolves.toBeUndefined();
  // 重启（新实例，同一 logDir）+队列恢复：对账补投，一次性。
  accepting = true;
  const capture2 = vi.fn();
  const revived = buildService(capture2, () => logDir);
  const longAgo = new Date(Date.now() - 60_000);
  await utimes(metaPath, longAgo, longAgo); // 心跳随旧实例死亡已过期
  await vi.waitFor(() => expect(capture2).toHaveBeenCalledTimes(1), { timeout: 5_000 });
  const report = capture2.mock.calls[0]?.[0] as { sessionId?: string; text?: string; persistedContent?: string };
  expect(report.sessionId).toBe('sess-pause');
  // dispose 杀树的 exit 被 settle 观察到,定格的是确定结果:「被宿主终止」——
  // 命令是宿主亲手杀的,不是「结果未知」,也不能定格成命令自身失败。
  expect(report.persistedContent).toContain('后台命令完成');
  expect(report.text).toContain('被宿主终止');
  expect(report.text).not.toContain('观察中断');
  await vi.waitFor(() => expect(access(metaPath)).rejects.toThrow(), { timeout: 5_000 });
  revived.dispose();
});

it('投递责任凭证：settle 定格报告进 meta，队列受理后才删；崩溃窗口内重启补投真实结果', async () => {
  // 前半段：报告滞留（队列恒拒）时 meta 带真实结果存活——宿主此刻崩溃也不丢。
  const capture = vi.fn();
  let calls = 0;
  capture.mockImplementation(async (request: { onSnapshotPersisted?: () => void }) => {
    calls += 1;
    // 受理那一笔像真实桥一样确认落盘;retry 那笔不确认。
    if (calls <= 1) return { retry: true } as const;
    queueMicrotask(() => request.onSnapshotPersisted?.());
    return { clientId: 'c1' };
  });
  const service = buildService(capture, undefined, {
    // 真实退避 60s 起步，用例注入短退避验证「retry→受理→删 meta」完整生命周期；
    // 800ms 的滞留窗足够轮询读到 settled 内容，不会和受理竞速。
    reportRetryDelayMs: 800,
    reportRetryMaxDelayMs: 800,
  });
  const started = await service.start({
    sessionId: 'sess-ledger',
    command: `${JSON.stringify(process.execPath)} -e "console.log('ledger-tail-line'); process.exit(7)"`,
    cwd: logDir,
  });
  if (!started.ok) throw new Error('start should succeed');
  const metaPath = `${started.logPath}.meta.json`;
  // settle 后 meta 仍在，且已从 running 翻转为 settled + 定格真实报告。
  await vi.waitFor(
    async () => {
      const raw = await readFile(metaPath, 'utf8');
      expect(raw).toContain('"settled"');
    },
    { timeout: 10_000 },
  );
  const settled = JSON.parse(await readFile(metaPath, 'utf8')) as {
    state?: string;
    report?: { text?: string; persistedContent?: string };
  };
  expect(settled.state).toBe('settled');
  expect(settled.report?.text).toContain('exit 7');
  expect(settled.report?.text).toContain('ledger-tail-line');
  expect(settled.report?.persistedContent).toContain('后台命令完成');
  // 队列受理成功 → 投递责任解除，meta 才删除。
  await vi.waitFor(() => expect(access(metaPath)).rejects.toThrow(), { timeout: 10_000 });
  service.dispose();

  // 后半段：手工落一份「崩溃窗口」的 settled meta（模拟：settle 之后、队列受理
  // 之前宿主死亡——上一段的 meta 已随受理删除，正好说明责任链闭合）。
  const crashLog = path.join(logDir, 'bg-crashwindow.log');
  const crashMeta = `${crashLog}.meta.json`;
  await writeFile(
    crashMeta,
    JSON.stringify({
      sessionId: 'sess-ledger',
      command: 'crash-window-cmd',
      runId: 'crashwindow1',
      logPath: crashLog,
      startedAt: Date.now() - 60_000,
      state: 'settled',
      report: {
        text: '〔后台命令完成〕崩溃窗口定格 失败（exit 7） 尾行 crash-tail-line',
        persistedContent: '崩溃窗口定格',
      },
    }),
    'utf8',
  );
  const longAgo = new Date(Date.now() - 60_000);
  await utimes(crashMeta, longAgo, longAgo); // 心跳随旧实例死亡已过期
  const capture2 = vi.fn();
  const revived = buildService(capture2, () => logDir);
  await vi.waitFor(() => expect(capture2).toHaveBeenCalledTimes(1), { timeout: 5_000 });
  const report = capture2.mock.calls[0]?.[0] as {
    sessionId?: string;
    text?: string;
    persistedContent?: string;
  };
  expect(report.sessionId).toBe('sess-ledger');
  expect(report.text).toContain('崩溃窗口定格');
  expect(report.text).toContain('crash-tail-line');
  expect(report.text).not.toContain('观察中断');
  expect(report.persistedContent).toContain('崩溃窗口定格');
  // 一次性认领：meta 已删(受理分支删除,等它落地),重启不再补投第二份。
  await vi.waitFor(() => expect(access(crashMeta)).rejects.toThrow(), { timeout: 5_000 });
  revived.dispose();
}, 20_000);

it('投递责任凭证：内存受理不删 meta，落盘确认才删；用户删队列行则作废（不留给对账复活）', async () => {
  // 桥受理但不确认落盘(模拟队列快照写失败 / 协调器重试中):凭证必须仍在盘上。
  const capture = vi.fn();
  let lastRequest: { onSnapshotPersisted?: () => void; onDiscarded?: () => void } | undefined;
  capture.mockImplementation(async (request: typeof lastRequest) => {
    lastRequest = request;
    return { clientId: 'c-persist' };
  });
  const service = buildService(capture);
  const started = await service.start({
    sessionId: 'sess-persist',
    command: `${JSON.stringify(process.execPath)} -e "console.log('persist-tail'); process.exit(0)"`,
    cwd: logDir,
  });
  if (!started.ok) throw new Error('start should succeed');
  const metaPath = `${started.logPath}.meta.json`;
  await vi.waitFor(() => expect(capture).toHaveBeenCalledTimes(1), { timeout: 10_000 });
  // 已受理、未落盘:meta 仍在(含定格报告),崩溃对账还能接管。
  await vi.waitFor(async () => {
    const raw = await readFile(metaPath, 'utf8');
    expect(raw).toContain('"settled"');
  }, { timeout: 10_000 });
  expect(lastRequest?.onSnapshotPersisted).toBeTypeOf('function');
  // 落盘确认到达 → 投递责任解除,凭证删除。
  lastRequest?.onSnapshotPersisted?.();
  await vi.waitFor(() => expect(access(metaPath)).rejects.toThrow(), { timeout: 5_000 });
  service.dispose();

  // 后半段:主人明确拒收(删队列行 / stop 清队列)→ 停表、删凭证,不留给对账复活。
  const capture2 = vi.fn();
  let rejected: { onDiscarded?: () => void } | undefined;
  capture2.mockImplementation(async (request: typeof rejected) => {
    rejected = request;
    return { clientId: 'c-discard' };
  });
  const service2 = buildService(capture2);
  const second = await service2.start({
    sessionId: 'sess-discard',
    command: `${JSON.stringify(process.execPath)} -e "process.exit(0)"`,
    cwd: logDir,
  });
  if (!second.ok) throw new Error('start should succeed');
  const metaPath2 = `${second.logPath}.meta.json`;
  await vi.waitFor(() => expect(capture2).toHaveBeenCalledTimes(1), { timeout: 10_000 });
  rejected?.onDiscarded?.();
  await vi.waitFor(() => expect(access(metaPath2)).rejects.toThrow(), { timeout: 5_000 });
  service2.dispose();
});

it('会话不可逆接受也算持久交接：空闲会话当场派发的补投不会永留凭证', async () => {
  // 空闲会话的入队会当场派发，这条补投可能再也不写队列快照：只有「会话已不可逆
  // 接受」这条证明能收尾。缺它就会凭证、心跳与诊断记录永驻，下次重启重复唤醒
  // 旧报告（Greptile P1）。
  const capture = vi.fn();
  let last: { onSnapshotPersisted?: () => void; onAcceptedCommit?: () => void } | undefined;
  capture.mockImplementation(async (request: typeof last) => {
    last = request;
    return { clientId: 'c-commit' }; // 内存受理，落盘确认永不到来
  });
  const service = buildService(capture);
  const started = await service.start({
    sessionId: 'sess-commit',
    command: `${JSON.stringify(process.execPath)} -e "process.exit(0)"`,
    cwd: logDir,
  });
  if (!started.ok) throw new Error('start should succeed');
  const metaPath = `${started.logPath}.meta.json`;
  await vi.waitFor(() => expect(capture).toHaveBeenCalledTimes(1), { timeout: 10_000 });
  expect(last?.onAcceptedCommit).toBeTypeOf('function');
  await vi.waitFor(
    async () => expect(JSON.parse(await readFile(metaPath, 'utf8')).state).toBe('settled'),
    { timeout: 10_000 },
  );
  last?.onAcceptedCommit?.();
  await vi.waitFor(() => expect(access(metaPath)).rejects.toThrow(), { timeout: 5_000 });
  service.dispose();
});

it('对账补投命中 duplicate：磁盘上已有同一条，凭证交接后就删（重启不重复唤醒）', async () => {
  // 旧行为：duplicate 什也么不登记、什么也不收尾 → 只要同名的队列行长期排队，
  // meta 就永远删不掉，每次重启都重跟一遍旧报告。
  const logPath = path.join(logDir, 'bg-dupmeta.log');
  const metaPath = `${logPath}.meta.json`;
  await writeFile(
    metaPath,
    JSON.stringify({
      sessionId: 'sess-dupmeta',
      command: 'dup-meta-cmd',
      runId: 'dupmeta1',
      logPath,
      startedAt: Date.now() - 60_000,
      state: 'settled',
      report: { text: '重复唤醒定格 尾行 dup-tail', persistedContent: '重复唤醒定格' },
    }),
    'utf8',
  );
  const longAgo = new Date(Date.now() - 60_000);
  await utimes(metaPath, longAgo, longAgo);
  const capture = vi.fn().mockResolvedValue({ duplicate: true });
  const service = buildService(capture, () => logDir);
  await vi.waitFor(() => expect(capture).toHaveBeenCalledTimes(1), { timeout: 5_000 });
  // 责任已交给队列里那一条：不再重试，凭证删除。
  await vi.waitFor(() => expect(access(metaPath)).rejects.toThrow(), { timeout: 5_000 });
  // real-wait: 断言 duplicate 后不再排重试是负向观察，只能真实等过一个重试周期。
  await new Promise((resolve) => setTimeout(resolve, 300));
  expect(capture).toHaveBeenCalledTimes(1);
  service.dispose();
});

it('受理宽限窗：窗口内退出的命令结果同步返回，不再回注（秒败不占轮次）', async () => {
  const capture = vi.fn();
  // 大宽限窗：node 启动远快于窗口，必走同步路径。
  const service = buildService(capture, undefined, { startGraceMs: 2_000 });
  const failed = await service.start({
    sessionId: 'sess-grace',
    command: `${JSON.stringify(process.execPath)} -e "console.log('grace-out'); process.exit(3)"`,
    cwd: logDir,
  });
  if (!failed.ok || !failed.completed) throw new Error('expected in-grace completion');
  expect(failed.completed.code).toBe(3);
  expect(failed.completed.tail).toContain('grace-out');
  expect(failed.completed.timedOut).toBe(false);
  // 工具结果即报告：不再有「后台命令完成」回注；名额随 exit 即时让出。
  expect(capture).not.toHaveBeenCalled();
  expect(service.runningCount()).toBe(0);
  // 同步消费解除投递责任：200ms 定格延迟后 meta 删除，崩溃对账不再需要它。
  await vi.waitFor(() => expect(access(`${failed.logPath}.meta.json`)).rejects.toThrow(), {
    timeout: 2_000,
  });
});

it('受理宽限窗内被体量巡检杀树：同步结果带 outputCapped，不回注', async () => {
  const capture = vi.fn();
  const service = buildService(capture, undefined, { startGraceMs: 2_000 });
  // 写 6MB 后挂住:capPoll(500ms)看到超限杀树,exit 落在宽限窗内。
  const result = await service.start({
    sessionId: 'sess-grace-cap',
    command: `${JSON.stringify(process.execPath)} -e "process.stdout.write('x'.repeat(6 * 1024 * 1024)); setInterval(() => {}, 10_000)"`,
    cwd: logDir,
  });
  if (!result.ok || !result.completed) throw new Error('expected in-grace completion');
  expect(result.completed.outputCapped).toBe(true);
  expect(result.completed.code === 0).toBe(false);
  expect(result.completed.tail.length).toBeGreaterThan(0);
  // 同步消费即报告：不再回注。
  expect(capture).not.toHaveBeenCalled();
});

it('受理宽限窗内被超时硬顶杀树：timedOut 原因随同步结果带回，不回注', async () => {
  const capture = vi.fn();
  const service = buildService(capture, undefined, { startGraceMs: 2_000 });
  const result = await service.start({
    sessionId: 'sess-grace-timeout',
    command: `${JSON.stringify(process.execPath)} -e "setInterval(() => {}, 10_000)"`,
    cwd: logDir,
    timeoutMs: 300,
  });
  // 最小失败输入：超时硬顶的 exit 也走同一条 settle 通道——
  // timedOut 硬编码 false 会把超时原因吞成普通失败（2026-11-14 review 回归）。
  if (!result.ok || !result.completed) throw new Error('expected in-grace completion');
  expect(result.completed.timedOut).toBe(true);
  expect(result.completed.outputCapped).toBe(false);
  expect(result.completed.code === 0).toBe(false);
  // 同步消费即报告：不再回注。
  expect(capture).not.toHaveBeenCalled();
});

it('秒死命令不堵名额：满额退出后第 9 条立即起得来（2026-11-13 事故回归）', async () => {
  const capture = vi.fn();
  const service = buildService(capture);
  // 活过宽限窗的命令：运行期占名额，退出即让出。
  const start = () =>
    service.start({
      sessionId: 'sess-1',
      command: `${JSON.stringify(process.execPath)} -e "setTimeout(() => process.exit(0), 1500)"`,
      cwd: logDir,
    });
  const receipts = await Promise.all(
    Array.from({ length: BACKGROUND_COMMAND_MAX_CONCURRENT }, () => start()),
  );
  for (const receipt of receipts) {
    if (!receipt.ok) throw new Error('start should succeed');
    expect(receipt.completed).toBeUndefined();
  }
  // 满额运行中：第 9 条 TOO_MANY_RUNS（旧口径在这里也会拒绝，但名额要到硬顶才释放）。
  const ninth = await start();
  expect(ninth).toMatchObject({ ok: false, errorCode: 'TOO_MANY_RUNS' });
  // 满额全部退出回注后，名额应全部让出：下一条立即起得来
  // （旧口径 win32 在这里仍直接拒绝）。
  await vi.waitFor(() => expect(capture).toHaveBeenCalledTimes(BACKGROUND_COMMAND_MAX_CONCURRENT), {
    timeout: 15_000,
  });
  const next = await start();
  expect(next.ok).toBe(true);
  // 第 9 条也等它退出回注:子进程 cwd 在临时目录里,不等会让 afterEach 清目录时
  // 撞 win32 的 EBUSY。
  await vi.waitFor(
    () => expect(capture).toHaveBeenCalledTimes(BACKGROUND_COMMAND_MAX_CONCURRENT + 1),
    { timeout: 15_000 },
  );
});

it('名额让出后治理仍在：win32 硬顶到点留痕，POSIX 组探测等树死透', async () => {
  const warn = vi.fn();
  const capture = vi.fn();
  const service = buildService(capture, undefined, { logger: { info: () => {}, warn } });
  // 子进程立即退出：硬顶只留“命令已退出”的留痕分支，不把机器负载（首次扫描
  // 重启后的 node_modules 可能喷发百毫秒）掺进用例成败。
  await service.start({
    sessionId: 'sess-1',
    command: `${JSON.stringify(process.execPath)} -e "process.exit(0)"`,
    cwd: logDir,
    // 硬顶给到 3s：子进程立即退出，但整机负载（同文件其它用例在并发 spawn）
    // 会把 node 启动推到 1s 以上，窄窗口会让断言落到「硬顶时仍存活」那条分支。
    timeoutMs: 3_000,
  });
  await vi.waitFor(() => expect(capture).toHaveBeenCalledTimes(1), { timeout: 10_000 });
  // 名额已让出；治理条目仍在：win32 到硬顶留痕（杀树对已退出命令是空操作，
  // 只做日志与整体移除）；POSIX 探测到树死透后整体移除，不再有到点留痕。
  expect(service.runningCount()).toBe(0);
  if (process.platform === 'win32') {
    await vi.waitFor(
      () => expect(warn).toHaveBeenCalledWith(expect.stringContaining('hard cap reached'), expect.anything()),
      { timeout: 10_000 },
    );
  }
});

it('投递诊断：运行中条目可见，dispose 丢弃的回注进入诊断态', async () => {
  const warn = vi.fn();
  const capture = vi.fn();
  const service = buildService(capture, undefined, { logger: { info: () => {}, warn } });
  const result = await service.start({
    sessionId: 'sess-1',
    command: `${JSON.stringify(process.execPath)} -e "setTimeout(() => process.exit(0), 30_000)"`,
    cwd: logDir,
  });
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error('start should succeed');
  // 运行中：条目在册且 active；报告未生成，无滞留项。
  const running = service.getStatusSnapshot();
  expect(running.entries).toHaveLength(1);
  expect(running.entries[0]).toMatchObject({ runId: result.runId, sessionId: 'sess-1', active: true });
  expect(running.entries[0].logPath).toBe(result.logPath);
  expect(running.pendingReports).toHaveLength(0);
  // dispose（切号/退出）：运行条目清空；运行中的报告被静默丢弃（切号边界不投旧账号）。
  service.dispose();
  const disposed = service.getStatusSnapshot();
  expect(disposed.entries).toHaveLength(0);
  expect(disposed.pendingReports).toHaveLength(0);
}, 10_000);

it('投递诊断：回注 retry 对快照可见，受理后收尾；首次 retry 留痕', async () => {
  const warn = vi.fn();
  let calls = 0;
  const capture = vi.fn(async (request: { onSnapshotPersisted?: () => void }) => {
    calls += 1;
    // 受理那一笔像真实桥一样确认落盘(受理 → 落盘 → 收尾)。
    if (calls <= 2) return { retry: true } as const;
    queueMicrotask(() => request.onSnapshotPersisted?.());
    return { clientId: 'c1' };
  });
  const service = buildService(capture, undefined, {
    logger: { info: () => {}, warn },
    reportRetryDelayMs: 200,
    reportRetryMaxDelayMs: 200,
  });
  const result = await service.start({
    sessionId: 'sess-1',
    command: `${JSON.stringify(process.execPath)} -e "setTimeout(() => process.exit(0), 250)"`,
    cwd: logDir,
  });
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error('start should succeed');
  // 退出后第一次投递被队列拒收：滞留对快照可见（retrying），首次 retry 有宿主日志。
  await vi.waitFor(() => expect(capture).toHaveBeenCalledTimes(1), { timeout: 10_000 });
  const pending = service.getStatusSnapshot().pendingReports;
  expect(pending).toHaveLength(1);
  expect(pending[0]).toMatchObject({ runId: result.runId, sessionId: 'sess-1', state: 'retrying', attempts: 1 });
  expect(warn).toHaveBeenCalledWith(
    '[background-command] report delivery retrying: session queue did not accept (busy or paused)',
    expect.objectContaining({ runId: result.runId, attempts: 1 }),
  );
  // 第二次仍 retry（不再重复打点），第三次受理：滞留项收尾清空。
  await vi.waitFor(() => expect(service.getStatusSnapshot().pendingReports).toHaveLength(0), {
    timeout: 10_000,
  });
  expect(capture).toHaveBeenCalledTimes(3);
  expect(warn).toHaveBeenCalledTimes(1);
}, 10_000);

it('投递诊断：滞留报告遇 dispose 落 discarded 诊断态', async () => {
  const capture = vi.fn(async () => ({ retry: true } as const));
  const service = buildService(capture, undefined, {
    reportRetryDelayMs: 200,
    reportRetryMaxDelayMs: 200,
  });
  const result = await service.start({
    sessionId: 'sess-1',
    command: `${JSON.stringify(process.execPath)} -e "setTimeout(() => process.exit(0), 250)"`,
    cwd: logDir,
  });
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error('start should succeed');
  await vi.waitFor(() => expect(capture).toHaveBeenCalledTimes(1), { timeout: 10_000 });
  // 报告滞留期间服务被作废：下一次 attempt 看到 disposed，落 discarded 诊断态
  // （诊断快照能看到「报告被丢弃」，宿主日志也有 WARN，不再无声消失）。
  service.dispose();
  await vi.waitFor(
    () => expect(service.getStatusSnapshot().pendingReports).toMatchObject([
      { runId: result.runId, state: 'discarded' },
    ]),
    { timeout: 10_000 },
  );
}, 10_000);

it('队列暂停 retry 不按次数丢弃:退避轮询直到投递成功', async () => {
  // 前 12 次返回 retry(超过旧上限 10 次 = 暂停超 10 分钟),之后恢复受理:
  // 回归 Greptile P1——暂停中的队列会持续 retry,报告必须等恢复后投出去。
  // 注入恒定 1ms 间隔(首间隔与封顶配套),13 次调用总真实等待 <100ms。
  let calls = 0;
  const capture = vi.fn(async () => {
    calls += 1;
    return calls <= 12 ? ({ retry: true } as const) : { clientId: 'c1' };
  });
  const service = buildService(capture, undefined, {
    reportRetryDelayMs: 1,
    reportRetryMaxDelayMs: 1,
  });
  const result = await service.start({
    sessionId: 'sess-1',
    command: `${JSON.stringify(process.execPath)} -e "setTimeout(() => process.exit(0), 500)"`,
    cwd: logDir,
  });
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error('start should succeed');
  expect(result.completed).toBeUndefined();
  await vi.waitFor(() => expect(capture).toHaveBeenCalledTimes(13), { timeout: 10_000 });
  const last = capture.mock.settledResults[12];
  expect(last.type).toBe('fulfilled');
  expect((last.value as { clientId?: string }).clientId).toBe('c1');
});

it('exit 0 如实报码;空命令直接拒绝且不回注', async () => {
  const capture = vi.fn();
  const service = buildService(capture);

  const okRun = await service.start({
    sessionId: 'sess-2',
    command: `${JSON.stringify(process.execPath)} -e "setTimeout(() => process.exit(0), 500)"`,
    cwd: logDir,
  });
  expect(okRun.ok).toBe(true);
  await vi.waitFor(() => expect(capture).toHaveBeenCalledTimes(1), { timeout: 10_000 });
  expect(firstReport(capture).text).toContain('状态：exit 0');

  await expect(service.start({ sessionId: 's', command: '   ', cwd: logDir })).resolves.toMatchObject({
    ok: false,
    errorCode: 'INVALID_ARGS',
  });
  // 拒绝路径不产生任何回注。
  expect(capture).toHaveBeenCalledTimes(1);
});

it('桌面键鼠模拟命令直接拒绝且不 spawn（与 Bash PreToolUse 守卫同一判定）', async () => {
  const capture = vi.fn();
  const service = buildService(capture);

  const blocked = await service.start({
    sessionId: 'sess-desktop-input',
    command: "osascript -e 'tell application \"System Events\" to keystroke \"x\"'",
    cwd: logDir,
  });
  expect(blocked).toMatchObject({ ok: false, errorCode: 'DESKTOP_INPUT_BLOCKED' });
  // 拒绝发生在 spawn 之前:同步断言即可。
  expect(capture).not.toHaveBeenCalled();
});

it('超上限的输出:体量巡检杀树,文件有界,报告标记超限(fd 直写后无转写截断)', async () => {
  const capture = vi.fn();
  const service = buildService(capture);
  const result = await service.start({
    sessionId: 'sess-3',
    // 每 20ms 写 256KB:一个 500ms 巡检周期内越限,杀树后文件有界。
    command: `${JSON.stringify(process.execPath)} -e "setInterval(() => process.stdout.write('x'.repeat(256 * 1024)), 20)"`,
    cwd: logDir,
  });
  expect(result.ok).toBe(true);

  await vi.waitFor(() => expect(capture).toHaveBeenCalledTimes(1), { timeout: 30_000 });
  const report = firstReport(capture);
  // 杀树不是成功退出:报告必须说明超限被终止。
  expect(report.text).toContain('输出超过');
  expect(report.text).toContain('终止');
  expect(report.text).not.toContain('状态：exit 0');
  const logPath = (result as { ok: true; logPath: string }).logPath;
  const { stat: statFile } = await import('node:fs/promises');
  const info = await statFile(logPath);
  // 杀树时越限写仍在途:巡检间隔 + kill 落地延迟内的在途写入都算越冲。CI 上
  // 实测过 3×cap(调度抖动让 500ms 巡检晚到),上界给 5×cap —— 体量上限是护栏,
  // 只保证「写不穿磁盘」的量级,不是字节级合同。
  expect(info.size).toBeGreaterThan(BACKGROUND_COMMAND_LOG_CAP_BYTES);
  expect(info.size).toBeLessThan(BACKGROUND_COMMAND_LOG_CAP_BYTES * 5);
});

it('长输出命令:报告尾部取自文件末尾,结论行不丢(fd 直写后无内存尾部)', async () => {
  const capture = vi.fn();
  const service = buildService(capture);
  const result = await service.start({
    sessionId: 'sess-tail',
    // 10000 行 ≈ 110KB,超过 64KB 尾窗:验证尾部读的是文件末尾而非开头。
    // 显式延后输出:命令活过 60ms 宽限窗,确定走后台回注路径(不依赖子进程快慢)。
    command: `${JSON.stringify(process.execPath)} -e "setTimeout(() => { for(let i=1;i<=10000;i++)console.log('line-'+String(i).padStart(5,'0'));console.log('final-tail-line') }, 300)"`,
    cwd: logDir,
  });
  expect(result.ok).toBe(true);

  await vi.waitFor(() => expect(capture).toHaveBeenCalledTimes(1), { timeout: 30_000 });
  const report = firstReport(capture);
  expect(report.text).toContain('final-tail-line');
  expect(report.text).toContain('line-10000');
  // 头部行已被尾窗裁掉:报告里不该再出现第一行。
  expect(report.text).not.toContain('line-00001');
});

it('日志目录建不出来:拒绝启动且不回注', async () => {
  const capture = vi.fn();
  // resolveLogDir 指向一个已存在的「文件」:mkdirSync(recursive) 必抛,服务应拒绝
  // 启动而不是静默跑一条无日志的命令。
  const blocker = path.join(logDir, 'not-a-dir');
  await writeFile(blocker, 'x');
  const service = buildService(capture, () => blocker);

  const result = await service.start({
    sessionId: 'sess-log-fail',
    command: `${JSON.stringify(process.execPath)} -e "process.exit(0)"`,
    cwd: logDir,
  });
  expect(result).toMatchObject({ ok: false, errorCode: 'LOG_FAILED' });
  // 拒绝发生在 spawn 之前,回注不可能被触发;同步断言即可,无需真实等待。
  expect(capture).not.toHaveBeenCalled();
});

it('dispose(账号边界):释放并发名额、丢弃在途报告、拒绝新启动', async () => {
  // 切号后旧账号的运行不能占住名额(新账号 TOO_MANY_RUNS),报告也不能落进新账号。
  const capture = vi.fn();
  const service = buildService(capture);
  const started = await service.start({
    sessionId: 'sess-boundary',
    command: `${JSON.stringify(process.execPath)} -e "setTimeout(() => process.exit(0), 30_000)"`,
    cwd: logDir,
  });
  expect(started).toMatchObject({ ok: true });
  expect(service.runningCount()).toBe(1);

  service.dispose();
  expect(service.runningCount()).toBe(0);
  // 名额已清:同实例再 start 被拒(生产里切号后是重建单例,这里验旧实例不可复用)。
  const again = await service.start({
    sessionId: 'sess-boundary',
    command: `${JSON.stringify(process.execPath)} -e "process.exit(0)"`,
    cwd: logDir,
  });
  expect(again).toMatchObject({ ok: false, errorCode: 'DISPOSED' });

  // 被杀的命令不会再回注报告。这里必须等真实的退出事件传播（kill 是异步的），
  // 用不到 fake timers；报告链自身还有 grace timer，短窗口不可靠。
  // real-wait: 验证「被杀进程的退出回调不再触发投递」需要真实等待窗口。
  await new Promise((resolve) => setTimeout(resolve, 500));
  expect(capture).not.toHaveBeenCalled();
}, 10_000);

it('重启后孤儿日志:巡检把不在册的超限日志截回上限(体量兜底随服务存活)', async () => {
  // 模拟重启后的孤儿:fd 直写进程不在任何注册表里(与真实孤儿形态一致)。
  const orphanLog = path.join(logDir, 'bg-orphan-sim.log');
  const fd = openSync(orphanLog, 'a');
  const writer = spawn(
    process.execPath,
    ['-e', "setInterval(() => process.stdout.write('x'.repeat(512 * 1024)), 50)"],
    { stdio: ['ignore', fd, fd] },
  );
  // 新服务实例 = 重启后的空注册表;巡检由本用例 start() 启动(因果必须自建,
  // 不能賍同文件其它用例泄漏的模块级 poll)。
  const service = buildService(vi.fn());
  await service.start({
    sessionId: 'sess-orphan',
    command: `${JSON.stringify(process.execPath)} -e "process.exit(0)"`,
    cwd: logDir,
  });
  // 先让日志真超过上限,否则起步阶段的小文件就能满足下界断言、截断根本没被验证。
  await vi.waitFor(
    async () => {
      const { size } = await stat(orphanLog);
      expect(size).toBeGreaterThan(BACKGROUND_COMMAND_LOG_CAP_BYTES);
    },
    { timeout: 20_000, interval: 500 },
  );
  await vi.waitFor(
    async () => {
      const { size } = await stat(orphanLog);
      // 10MB/s 写者 × 1s 巡检:上界 = cap + 一个巡检周期的越冲,不可能写穿。
      expect(size).toBeLessThan(BACKGROUND_COMMAND_LOG_CAP_BYTES + 15 * 1024 * 1024);
    },
    { timeout: 20_000, interval: 500 },
  );
  writer.kill();
  closeSync(fd);
}, 40_000);

const isWindows = process.platform === 'win32';

(isWindows ? it : it.skip)('默认 bash 落在 Git Bash 而非 WSL(2026-11-14 口径事故回归)', async () => {
  const capture = vi.fn();
  // 大宽限窗：bash 启动远快于窗口，走同步路径——尾部直接可断言，不等回注。
  const service = buildService(capture, undefined, { startGraceMs: 2_000 });
  const result = await service.start({ sessionId: 'sess-bash', command: 'uname -s', cwd: logDir });
  if (!result.ok || !result.completed) throw new Error('expected in-grace completion');
  // Git Bash 的 uname 是 MINGW*；WSL 里是 Linux——这条就是「后台口径与前台 bash
  // 工具同源」的可观察判据。同步消费即报告：不再回注。
  expect(result.completed.tail).toContain('MINGW');
  expect(result.completed.code).toBe(0);
  expect(capture).not.toHaveBeenCalled();
});

(isWindows ? it : it.skip)('shell=powershell:命令由 PowerShell 解释,退出码与输出如实回注', async () => {
  const capture = vi.fn();
  const service = buildService(capture);
  const result = await service.start({
    sessionId: 'sess-ps',
    shell: 'powershell',
    // EncodedCommand 通道:分号/引号不经 Node argv 转义,写什么执行什么。
    command: 'Write-Output ps-shell-line; exit 3',
    cwd: logDir,
  });
  expect(result.ok).toBe(true);

  await vi.waitFor(() => expect(capture).toHaveBeenCalledTimes(1), { timeout: 10_000 });
  expect(firstReport(capture).text).toContain('状态：exit 3');
  const logText = await readFile((result as { ok: true; logPath: string }).logPath, 'utf8');
  expect(logText).toContain('ps-shell-line');
});
