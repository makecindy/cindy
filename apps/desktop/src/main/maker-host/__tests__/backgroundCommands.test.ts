import { access, mkdir, readFile, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { buildService, createTestLogDir, removeTestLogDir } from './backgroundCommandsTestHarness.js';
import { createSchedulerQueueBridge } from '../../maker-ipc/schedulerQueueBridge.js';
import { createQueuedAcceptedCallbacks } from '../../maker-ipc/queuedAcceptedCallbacks.js';
import type { AgentInputQueuedMessage } from '../../../shared/agentInputQueue.js';
import type { BackgroundCommandReportRequest } from '../background-commands.js';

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

it.each([false, true])('rechecks the durable receipt before recovering a result after restart (delivered=%s)', async delivered => {
  const runId = 'bg-restart';
  const logPath = path.join(logDir, runId + '.log');
  const metaPath = logPath + '.meta.json';
  await writeFile(metaPath, JSON.stringify({
    sessionId: 'task', runId, logPath, command: 'test', state: 'settled',
    report: { text: 'original exit', persistedContent: 'completed' },
  }));
  const stale = new Date(Date.now() - 60_000);
  await utimes(metaPath, stale, stale);
  const capture = vi.fn();
  const hasDelivered = vi.fn().mockRejectedValueOnce(new Error('DB busy')).mockResolvedValue(delivered);
  const service = buildService(capture, logDir, { hasDelivered, reconcileRecheckDelayMs: 10 });
  try {
    await vi.waitFor(() => expect(access(metaPath)).rejects.toThrow());
    expect(hasDelivered).toHaveBeenCalledTimes(2);
    expect(hasDelivered).toHaveBeenCalledWith('task', 'bgcmd:' + runId);
    expect(capture).toHaveBeenCalledTimes(delivered ? 0 : 1);
    if (!delivered) expect(capture.mock.calls[0][0]).toMatchObject({ clientId: 'bgcmd:' + runId, text: 'original exit' });
  } finally {
    await service.dispose();
  }
});


it.each([
  '状态：exit 7。完整日志，可用 terminal_read 读取。',
  '状态：exit 7\n日志尾部：\n---\nold-output\n---\n完整日志：previous-path',
])('重启补投使用日志文件路径，不注入新旧格式中的日志内容 (%#)', async text => {
  const logPath = path.join(logDir, 'bg-recovered.log');
  const file = logPath + '.meta.json';
  await writeFile(file, JSON.stringify({
    sessionId: 'recovered', runId: 'bg-recovered', logPath, command: 'test', state: 'settled',
    report: { text, persistedContent: 'exit 7 · 末尾「old-output」' },
  }));
  const stale = new Date(Date.now() - 60_000);
  await utimes(file, stale, stale);
  const capture = vi.fn();
  const service = buildService(capture, logDir);
  try {
    await vi.waitFor(() => expect(capture).toHaveBeenCalledOnce());
    const report = capture.mock.calls[0][0];
    expect(report.text).toContain('exit 7');
    expect(report.text).toContain(logPath);
    expect(report.text).not.toMatch(/old-output|terminal_read/);
  } finally {
    await service.dispose();
  }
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
    clearInterval(toucher);
    await writeFile(liveMeta, JSON.stringify({
      sessionId: 'sess-fresh-live', runId: 'bg-freshlive', command: 'cmd-bg-freshlive', logPath: liveLog,
      state: 'settled', report: { text: 'actual terminal result', persistedContent: 'actual terminal result' },
    }));
    await vi.waitFor(() => expect(capture).toHaveBeenCalledTimes(2), { timeout: 5_000 });
    expect(capture.mock.calls[1][0]).toMatchObject({ sessionId: 'sess-fresh-live', text: 'actual terminal result' });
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

it.each(['before retry', 'during retry lookup'] as const)('committed delivery cancels snapshot-failure retry %s', async timing => {
  const sessionId = 'sess-report-commit';
  const runId = 'bg-report-commit';
  const logPath = path.join(logDir, `${runId}.log`);
  const metaPath = `${logPath}.meta.json`;
  await writeFile(logPath, 'completed\n');
  await writeFile(metaPath, JSON.stringify({ sessionId, runId, command: 'test', logPath,
    startedAt: Date.now() - 60_000, state: 'settled', report: { text: 'completed', persistedContent: 'completed' } }));
  const stale = new Date(Date.now() - 60_000);
  await utimes(metaPath, stale, stale);

  const accepted = createQueuedAcceptedCallbacks();
  let queued: AgentInputQueuedMessage | undefined;
  const firstEnqueue = Promise.withResolvers<void>();
  const lookupGate = Promise.withResolvers<void>();
  const getSessionMeta = vi.fn(async () => {
    if (timing === 'during retry lookup' && getSessionMeta.mock.calls.length > 1) await lookupGate.promise;
    return {};
  });
  const enqueue = vi.fn(async (request: Parameters<Parameters<typeof createSchedulerQueueBridge>[0]['enqueue']>[0]) => {
    request.assertDispatchCurrent?.();
    accepted.register(request.clientId, request.onAccepted, request.onAcceptedRollback, request.onAcceptedCommit);
    queued = {
      clientId: request.clientId, text: request.message, persistedContent: request.persistedContent, origin: request.origin,
      model: 'test', effort: '', permissionMode: 'ask', workingDir: logDir,
      createOpts: { agentKind: 'pi', model: 'test', workingDir: logDir, permissionMode: 'ask', userPrompt: '', makerMemoryEnabled: true, displayReasoning: 'summarized' },
      chatMessage: { clientId: request.clientId, role: 'user', content: request.persistedContent },
    };
  });
  const bridge = createSchedulerQueueBridge({
    coordinator: {
      ensureQueueRestored: async () => {}, isQueueRestored: () => true, isQueuePaused: () => false,
      hasPendingQueuedWork: () => !!queued, hasQueuedItemWhere: (_sid, predicate) => !!queued && predicate(queued), remove: () => { throw new Error('unexpected remove'); },
    },
    isSessionBusy: () => true, getSessionMeta,
    getSessionRowSnapshot: async () => ({ status: 'active', title: null, userSendAt: null, workingDir: logDir, workspaceKind: null, providerId: null }),
    createId: () => 'report-client', discardWatchers: new Map(), preparations: new Map(), enqueue,
  });
  const capture = vi.fn(async (request: BackgroundCommandReportRequest) => {
    await bridge.enqueuePrompt(request);
    firstEnqueue.resolve();
    throw new Error('snapshot temporarily unavailable');
  });
  const retryMs = 500;
  const service = buildService(capture, logDir, { reportRetryDelayMs: retryMs, reportRetryMaxDelayMs: retryMs });
  try {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await firstEnqueue.promise;
    await vi.advanceTimersByTimeAsync(0);
    expect(service.getStatusSnapshot().pendingReports).toMatchObject([{ runId, state: 'failed' }]);
    if (timing === 'during retry lookup') {
      await vi.advanceTimersByTimeAsync(retryMs);
      expect(getSessionMeta).toHaveBeenCalledTimes(2);
    }
    expect(queued).toBeDefined();
    const original = queued!;
    expect(original.clientId).toBe('bgcmd:' + runId);
    await accepted.run(sessionId, original);
    await accepted.settle(sessionId, { persistUserMessage: { clientId: original.clientId, content: original.persistedContent, delivery: 'turn' } },
      { kind: 'session-dispatch', source: 'test', dispatched: true });
    queued = undefined;
    lookupGate.resolve();
    await vi.advanceTimersByTimeAsync(retryMs + 1);
    await vi.waitFor(() => expect(access(metaPath)).rejects.toThrow());
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(capture).toHaveBeenCalledTimes(timing === 'before retry' ? 1 : 2);
    expect(service.getStatusSnapshot().pendingReports).toEqual([]);
  } finally {
    lookupGate.resolve();
    vi.useRealTimers();
    await service.dispose();
  }
});


it('桌面键鼠模拟命令直接拒绝且不 spawn（与 Bash PreToolUse 守卫同一判定）', async () => {
  const capture = vi.fn();
  const service = buildService(capture, logDir);

  const blocked = await service.start({
    sessionId: 'sess-desktop-input',
    program: { command: 'osascript', args: ['-e', 'tell application "System Events" to keystroke "x"'] },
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
    program: { command: process.execPath, args: ['-e', 'process.exit(0)'] },
    cwd: logDir,
  });
  expect(result).toMatchObject({ ok: false, errorCode: 'LOG_FAILED' });
  expect(capture).not.toHaveBeenCalled();
});

it('空命令直接拒绝且不回注（INVALID_ARGS 在 spawn 之前拦截）', async () => {
  const capture = vi.fn();
  const service = buildService(capture, logDir);

  await expect(service.start({ sessionId: 's', program: { command: '   ', args: [] }, cwd: logDir })).resolves.toMatchObject({
    ok: false,
    errorCode: 'INVALID_ARGS',
  });
  expect(capture).not.toHaveBeenCalled();
});
