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
  buildService(capture, logDir);
  await vi.waitFor(() => expect(capture).toHaveBeenCalledTimes(1), { timeout: 5_000 });
  const report = capture.mock.calls[0]?.[0] as { sessionId?: string; text?: string; persistedContent?: string };
  expect(report.sessionId).toBe('sess-crash');
  expect(report.text).toContain('观察中断');
  expect(report.text).toContain('资源状态：进程树终止未确认');
  expect(report.persistedContent).toContain('资源释放未确认');
  expect(report.text).not.toContain('后台命令完成');
  expect(report.text).toContain('ab-old3.sh');
  await vi.waitFor(() => expect(access(staleMeta)).rejects.toThrow(), { timeout: 5_000 });
});


it('对账的新鲜记录延后复查：活写者 mtime 前进=跳过，死残留=接管补投', async () => {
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
  const capture = vi.fn();
  capture.mockImplementation(async () => ({ clientId: 'c-wfail' }));
  buildService(capture, logDir);
  await vi.waitFor(() => expect(capture).toHaveBeenCalledTimes(1), { timeout: 5_000 });
  const report = capture.mock.calls[0]?.[0] as { sessionId?: string; text?: string };
  expect(report.sessionId).toBe('sess-wfail');
  expect(report.text).toContain('观察中断');
  expect(report.text).toContain('reconcile --wfail');
  const kept = JSON.parse(await readFile(meta, 'utf8')) as { state?: string; runId?: string };
  expect(kept.state).toBeUndefined();
  expect(kept.runId).toBe('bg-reconcile-wfail');
});


it('对账补投命中 duplicate：磁盘上已有同一条，凭证交接后就删（重启不重复唤醒）', async () => {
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
  await vi.waitFor(() => expect(access(metaPath)).rejects.toThrow(), { timeout: 5_000 });
  // real-wait: 断言 duplicate 后不再排重试是负向观察，只能真实等过一个重试周期。
  await new Promise((resolve) => setTimeout(resolve, 300));
  expect(capture).toHaveBeenCalledTimes(1);
  await service.dispose();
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
  expect(capture).not.toHaveBeenCalled();
});


it('日志目录建不出来:拒绝启动且不回注', async () => {
  const capture = vi.fn();
  const blocker = path.join(logDir, 'not-a-dir');
  await writeFile(blocker, 'x');
  const service = buildService(capture, logDir, { resolveLogDir: () => blocker });

  const result = await service.start({
    sessionId: 'sess-log-fail',
    command: `${JSON.stringify(process.execPath)} -e "process.exit(0)"`,
    cwd: logDir,
  });
  expect(result).toMatchObject({ ok: false, errorCode: 'LOG_FAILED' });
  expect(capture).not.toHaveBeenCalled();
});

it('空命令直接拒绝且不回注（INVALID_ARGS 在 spawn 之前拦截）', async () => {
  const capture = vi.fn();
  const service = buildService(capture, logDir);

  await expect(service.start({ sessionId: 's', command: '   ', cwd: logDir })).resolves.toMatchObject({
    ok: false,
    errorCode: 'INVALID_ARGS',
  });
  expect(capture).not.toHaveBeenCalled();
});
