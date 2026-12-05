/**
 * backgroundCommands.test.ts —— 后台命令服务的启动准入校验与崩溃对账契约（无子进程部分）。
 *
 * 测试价值
 * - 生产入口与可观察结果:createBackgroundCommandService 创建即对账孤儿 meta
 *   （心跳过期的补投、活写者跳过、写回失败保留凭证、duplicate 一次性收尾）;
 *   start 拒绝非法命令（空命令/桌面键鼠模拟/日志目录不可建）。这些路径全部
 *   不 spawn 子进程,用内存桥 mock + 临时目录文件即可观察结果。
 * - Bug/规则依据:对账与凭证收尾回归自 2026-11-15 ab-old3 事故（孤儿补投）、
 *   Greptile P1（新鲜记录延后复查、定格写回失败保留原凭证、duplicate 命中即删）
 *   与 2026-12-04 打包事故（投递责任凭证的磁盘形态）的回归防线;桌面键鼠守卫
 *   与 Bash PreToolUse 同一判定。真实子进程、5MB 输出与心跳周期等待按工程
 *   规范 §3.2 进入 integration tier,见 backgroundCommands.integration.test.ts;
 *   脚手架共用 backgroundCommandsTestHarness.ts。
 * - 最小失败输入:空命令;桌面键鼠模拟命令;resolveLogDir 指向普通文件;心跳过期/
 *   活写者/写回必败/duplicate 四类 meta 形态。
 * - tier:unit(内存桥 mock + 临时目录文件,无子进程、无严格计时)。
 * - 实测耗时:本机 ~5s(7 用例)。
 */

import { access, mkdir, readFile, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { buildService, createTestLogDir, removeTestLogDir } from './backgroundCommandsTestHarness.js';

let logDir: string;

beforeEach(async () => {
  logDir = await createTestLogDir();
});

afterEach(async () => {
  await removeTestLogDir(logDir);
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
  buildService(capture, logDir); // 创建即对账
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
    buildService(capture, logDir, { reconcileRecheckDelayMs: 200 });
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
  buildService(capture, logDir);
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
  const service = buildService(capture, logDir);
  await vi.waitFor(() => expect(capture).toHaveBeenCalledTimes(1), { timeout: 5_000 });
  // 责任已交给队列里那一条：不再重试，凭证删除。
  await vi.waitFor(() => expect(access(metaPath)).rejects.toThrow(), { timeout: 5_000 });
  // real-wait: 断言 duplicate 后不再排重试是负向观察，只能真实等过一个重试周期。
  await new Promise((resolve) => setTimeout(resolve, 300));
  expect(capture).toHaveBeenCalledTimes(1);
  service.dispose();
});


it('桌面键鼠模拟命令直接拒绝且不 spawn（与 Bash PreToolUse 守卫同一判定）', async () => {
  const capture = vi.fn();
  const service = buildService(capture, logDir);

  const blocked = await service.start({
    sessionId: 'sess-desktop-input',
    command: "osascript -e 'tell application \"System Events\" to keystroke \"x\"'",
    cwd: logDir,
  });
  expect(blocked).toMatchObject({ ok: false, errorCode: 'DESKTOP_INPUT_BLOCKED' });
  // 拒绝发生在 spawn 之前:同步断言即可。
  expect(capture).not.toHaveBeenCalled();
});


it('日志目录建不出来:拒绝启动且不回注', async () => {
  const capture = vi.fn();
  // resolveLogDir 指向一个已存在的「文件」:mkdirSync(recursive) 必抛,服务应拒绝
  // 启动而不是静默跑一条无日志的命令。
  const blocker = path.join(logDir, 'not-a-dir');
  await writeFile(blocker, 'x');
  const service = buildService(capture, logDir, { resolveLogDir: () => blocker });

  const result = await service.start({
    sessionId: 'sess-log-fail',
    command: `${JSON.stringify(process.execPath)} -e "process.exit(0)"`,
    cwd: logDir,
  });
  expect(result).toMatchObject({ ok: false, errorCode: 'LOG_FAILED' });
  // 拒绝发生在 spawn 之前,回注不可能被触发;同步断言即可,无需真实等待。
  expect(capture).not.toHaveBeenCalled();
});

it('空命令直接拒绝且不回注（INVALID_ARGS 在 spawn 之前拦截）', async () => {
  const capture = vi.fn();
  const service = buildService(capture, logDir);

  await expect(service.start({ sessionId: 's', command: '   ', cwd: logDir })).resolves.toMatchObject({
    ok: false,
    errorCode: 'INVALID_ARGS',
  });
  // 拒绝路径不产生任何回注。
  expect(capture).not.toHaveBeenCalled();
});

