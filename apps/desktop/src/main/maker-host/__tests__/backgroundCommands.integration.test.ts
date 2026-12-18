import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { closeSync, openSync } from 'node:fs';
import fs from 'node:fs';
import { access, readFile, readdir, stat, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import {
  BACKGROUND_COMMAND_LOG_CAP_BYTES,
  BACKGROUND_COMMAND_MAX_CONCURRENT,
} from '../background-commands.js';
import { buildService, createTestLogDir, removeTestLogDir } from './backgroundCommandsTestHarness.js';
import * as processTree from '../../scheduler-host/proc-util.js';
import * as windowsProcess from '../../scheduler-host/windows-background-process.js';

const receiptReadFault = vi.hoisted(() => ({ path: null as string | null, attempts: 0, onAttempt: null as (() => void) | null }));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, readFile: new Proxy(actual.readFile, {
    apply(target, thisArg, args) {
      if (args[0] === receiptReadFault.path) {
        receiptReadFault.attempts++;
        receiptReadFault.onAttempt?.();
        return Promise.reject(Object.assign(new Error('temporary receipt read failure'), { code: 'EIO' }));
      }
      return Reflect.apply(target, thisArg, args);
    },
  }) };
});

function interceptTermination() {
  const realKill = processTree.killProcessTree;
  const execute = vi.fn<typeof realKill>(realKill);
  const posix = vi.spyOn(processTree, 'killProcessTree').mockImplementation(execute);
  const realSpawn = windowsProcess.spawnWindowsBackgroundProcess;
  const windows = vi.spyOn(windowsProcess, 'spawnWindowsBackgroundProcess').mockImplementation((...args) => {
    const owned = realSpawn(...args);
    return {
      ...owned,
      terminate: (settled) => execute(undefined, { kill: () => owned.terminate(settled) } as never, settled),
    };
  });
  const restore = () => { posix.mockRestore(); windows.mockRestore(); };
  const real = (pid: Parameters<typeof realKill>[0], child: Parameters<typeof realKill>[1], callback: Parameters<typeof realKill>[2]) => {
    if (process.platform === 'win32') child.kill();
    else realKill(pid, child, callback);
  };
  execute.mockImplementation(real);
  return Object.assign(execute, { restore, real });
}

let logDir: string;

beforeEach(async () => {
  logDir = await createTestLogDir();
});

afterEach(async () => {
  await removeTestLogDir(logDir);
});

const longRunningCommand = `${JSON.stringify(process.execPath)} -e "console.log('child-ready'); setTimeout(() => process.exit(0), 30_000)"`;

async function waitForChildReady(result: Awaited<ReturnType<ReturnType<typeof buildService>['start']>>) {
  if (!result.ok) throw new Error('start should succeed');
  await vi.waitFor(async () => expect(await readFile(result.logPath, 'utf8')).toContain('child-ready'), { timeout: 5_000 });
}

function firstReport(capture: ReturnType<typeof vi.fn>) {
  expect(capture).toHaveBeenCalledTimes(1);
  return capture.mock.calls[0][0] as {
    sessionId: string;
    text: string;
    persistedContent: string;
    origin: { kind: string; scheduleId: string; scheduleName: string };
    inheritTargetPlanMode?: boolean;
    terminalOutcome?: string;
    sessionClearedAt?: number | null;
  };
}

it('命令退出后回注一次完成报告:退出码、日志尾部、scheduler origin', async () => {
  const capture = vi.fn();
  const service = buildService(capture, logDir);
  const result = await service.start({
    sessionId: 'sess-1',
    sessionClearedAt: 123,
    command: `${JSON.stringify(process.execPath)} -e "setTimeout(() => { console.log('gate-output-line'); console.log('\\u001b[32mgate-tail-line\\u001b[0m'); process.exit(3) }, 500)"`,
    cwd: logDir,
  });
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error('start should succeed');
  expect(result.completed).toBeUndefined();

  await vi.waitFor(() => expect(capture).toHaveBeenCalledTimes(1), { timeout: 10_000 });
  const report = firstReport(capture);
  expect(report.sessionId).toBe('sess-1');
  expect(report.sessionClearedAt).toBe(123);
  expect(report.terminalOutcome).toBe('failed');
  expect(report.text).toContain('状态：exit 3');
  expect(report.text).toContain('gate-output-line');
  expect(report.text).toContain('完整日志：');
  expect(report.persistedContent).toContain('后台命令完成');
  expect(report.persistedContent).toContain('exit 3');
  expect(report.persistedContent).toContain('末尾「gate-output-line」「gate-tail-line」');
  expect(report.persistedContent).not.toContain('\u001b');
  expect(report.origin).toMatchObject({ kind: 'scheduler', scheduleName: '后台命令' });
  expect(report.origin.scheduleId).toMatch(/^bgcmd:bg-/);
  expect(report.inheritTargetPlanMode).toBe(true);
  const logText = await readFile((result as { ok: true; logPath: string }).logPath, 'utf8');
  expect(logText).toContain('gate-output-line');
  expect(service.runningCount()).toBe(0);
});

it('keeps the execution identity after process release until durable report handoff', async () => {
  let acknowledge: (() => void) | undefined;
  const capture = vi.fn(async (request: { onSnapshotPersisted?: () => void }) => {
    acknowledge = request.onSnapshotPersisted;
    return { clientId: 'c1' };
  });
  const service = buildService(capture, logDir);
  try {
    const started = await service.start({ sessionId: 'task', sessionClearedAt: 42, cwd: logDir,
      command: `${JSON.stringify(process.execPath)} -e "setTimeout(() => console.log('done'), 500)"` });
    if (!started.ok || started.completed) throw new Error('expected asynchronous execution');
    await vi.waitFor(() => expect(capture).toHaveBeenCalledOnce(), { timeout: 10_000 });
    expect(service.ownedCount()).toBe(0);
    expect(await service.ownsExecution('task', started.runId, 42)).toBe(true);
    expect(await service.ownsExecution('other', started.runId, 42)).toBe(false);
    expect(await service.ownsExecution('task', started.runId, 43)).toBe(false);
    acknowledge?.();
    await vi.waitFor(async () => expect(await service.ownsExecution('task', started.runId, 42)).toBe(false));
  } finally { await service.dispose(); }
});

it('宿主中断遗言：flushTerminationReports 投「宿主中断」报告，持久队列跨重启可达；dispose 纯杀树不重复投', async () => {
  const capture = vi.fn();
  const service = buildService(capture, logDir);
  const started = await service.start({
    sessionId: 'sess-flush',
    command: longRunningCommand,
    cwd: logDir,
  });
  await waitForChildReady(started);
  await service.flushTerminationReports();
  expect(capture).toHaveBeenCalledTimes(1);
  const report = capture.mock.calls[0]?.[0] as {
    sessionId?: string;
    text?: string;
    persistedContent?: string;
    terminalOutcome?: string;
  };
  expect(report.sessionId).toBe('sess-flush');
  expect(report.terminalOutcome).toBe('observation-lost');
  expect(report.text).toContain('观察中断');
  expect(report.persistedContent).toContain('后台命令观察中断');
  await service.dispose();
  // real-wait: 断言「不再产生第二份报告」是负向观察，杀树到 exit 回调的间隔只能真实等待。
  await new Promise((resolve) => setTimeout(resolve, 400));
  expect(capture).toHaveBeenCalledTimes(1);
});

it('dispose 停投递心跳：已受理未落盘的报告不再续写 mtime（下个实例按陈旧接管）', async () => {
  const capture = vi.fn();
  capture.mockImplementation(async () => ({ clientId: 'c-dispose-hb' }));
  const service = buildService(capture, logDir);
  const started = await service.start({
    sessionId: 'sess-dispose-hb',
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
  await service.dispose();
  // real-wait: 「心跳不再前进」是负向观察，心跳周期 2s，等过一个周期再比 mtime。
  await new Promise((resolve) => setTimeout(resolve, 2_600));
  const after = (await stat(metaFile)).mtimeMs;
  expect(Math.abs(after - before)).toBeLessThan(100);
  const kept = JSON.parse(await readFile(metaFile, 'utf8')) as { report?: unknown };
  expect(kept.report).toEqual(metaBefore.report);
});

it('暂停队列时退出：遗言没进队列就不删 meta，留给下次启动对账（报告不随进程死亡丢失）', async () => {
  const capture = vi.fn();
  let accepting = false;
  const service = buildService(capture, logDir, {
    enqueueReport: async () => (accepting ? { duplicate: true } : { retry: true }),
  });
  const started = await service.start({
    sessionId: 'sess-pause',
    command: longRunningCommand,
    cwd: logDir,
  });
  await waitForChildReady(started);
  if (!started.ok) throw new Error('start should succeed');
  const metaPath = `${started.logPath}.meta.json`;
  await expect(access(metaPath)).resolves.toBeUndefined();
  await service.flushTerminationReports();
  await expect(access(metaPath)).resolves.toBeUndefined();
  expect(capture).not.toHaveBeenCalled();
  await service.dispose();
  // real-wait: 断言 meta 未被删除是负向观察，需等杀树引发的 exit 回调走完。
  await new Promise((resolve) => setTimeout(resolve, 400));
  await expect(access(metaPath)).resolves.toBeUndefined();
  accepting = true;
  const capture2 = vi.fn();
  const longAgo = new Date(Date.now() - 60_000);
  await utimes(metaPath, longAgo, longAgo);
  const revived = buildService(capture2, logDir);
  await vi.waitFor(() => expect(capture2).toHaveBeenCalledTimes(1), { timeout: 5_000 });
  const report = capture2.mock.calls[0]?.[0] as { sessionId?: string; text?: string; persistedContent?: string };
  expect(report.sessionId).toBe('sess-pause');
  expect(report.persistedContent).toContain('后台命令完成');
  expect(report.text).toContain('宿主请求终止');
  expect(report.text).toContain('完整日志：');
  expect(report.text).not.toContain('观察中断');
  await vi.waitFor(() => expect(access(metaPath)).rejects.toThrow(), { timeout: 5_000 });
  await revived.dispose();
});

it('preserves natural completion when a concurrent shutdown handoff fails', async () => {
  let rejectHandoff!: (error: Error) => void;
  const capture = vi.fn()
    .mockImplementationOnce(() => new Promise((_, reject) => { rejectHandoff = reject; }))
    .mockImplementation(async (request: { onSnapshotPersisted?: () => void }) => {
      request.onSnapshotPersisted?.();
      return { clientId: 'observed' };
    });
  const service = buildService(capture, logDir);
  const realRename = fs.renameSync;
  const rename = vi.spyOn(fs, 'renameSync');
  let releaseReader = false;
  let blockedWrites = 0;
  try {
    const started = await service.start({
      sessionId: 'handoff-race',
      command: `${JSON.stringify(process.execPath)} -e "console.log('child-ready'); const t = setInterval(() => { if (require('fs').existsSync('finish')) { clearInterval(t); console.log('observed-tail'); process.exit(7) } }, 20)"`,
      cwd: logDir,
    });
    if (!started.ok) throw new Error('start should succeed');
    await waitForChildReady(started);
    const metaPath = `${started.logPath}.meta.json`;
    rename.mockImplementation((from, to) => {
      if (to === metaPath && !releaseReader) {
        blockedWrites += 1;
        queueMicrotask(() => { releaseReader = true; });
        throw Object.assign(new Error('metadata reader still open'), { code: 'EBUSY' });
      }
      return realRename(from, to);
    });
    const flushing = service.flushTerminationReports();
    await vi.waitFor(() => expect(capture).toHaveBeenCalledTimes(1));
    await writeFile(path.join(logDir, 'finish'), '');
    await vi.waitFor(async () => {
      const meta = JSON.parse(await readFile(metaPath, 'utf8'));
      expect(meta.state).toBe('settled');
      expect(meta.report.text).toContain('exit 7');
      expect(meta.report.text).toContain('observed-tail');
    }, { timeout: 5_000 });
    expect(blockedWrites).toBe(1);
    expect(capture).toHaveBeenCalledTimes(1);
    rejectHandoff(new Error('queue unavailable'));
    await flushing;
    await vi.waitFor(() => expect(capture).toHaveBeenCalledTimes(2), { timeout: 5_000 });
    expect(capture.mock.calls[1][0].text).toContain('exit 7');
    await vi.waitFor(() => expect(access(metaPath)).rejects.toThrow());
  } finally {
    rename.mockRestore();
    await service.dispose();
  }
}, 15_000);

it('投递责任凭证：settle 定格报告进 meta，队列受理后才删；崩溃窗口内重启补投真实结果', async () => {
  const capture = vi.fn();
  let calls = 0;
  const handoff = Promise.withResolvers<void>();
  capture.mockImplementation(async (request: { onSnapshotPersisted?: () => void }) => {
    calls += 1;
    if (calls <= 1) return { retry: true } as const;
    await handoff.promise;
    request.onSnapshotPersisted?.();
    return { clientId: 'c1' };
  });
  const service = buildService(capture, logDir, {
    reportRetryDelayMs: 800,
    reportRetryMaxDelayMs: 800,
    startGraceMs: 0,
  });
  const started = await service.start({
    sessionId: 'sess-ledger',
    command: `${JSON.stringify(process.execPath)} -e "console.log('ledger-tail-line'); process.exit(7)"`,
    cwd: logDir,
  });
  if (!started.ok) throw new Error('start should succeed');
  expect(started.completed).toBeUndefined();
  const metaPath = `${started.logPath}.meta.json`;
  try {
    await vi.waitFor(async () => {
      const settled = JSON.parse(await readFile(metaPath, 'utf8')) as {
        state?: string;
        report?: { text?: string; persistedContent?: string; terminalOutcome?: string };
      };
      expect(settled.state).toBe('settled');
      expect(settled.report?.text).toContain('exit 7');
      expect(settled.report?.text).toContain('ledger-tail-line');
      expect(settled.report?.persistedContent).toContain('后台命令完成');
      expect(settled.report?.terminalOutcome).toBe('failed');
    }, { timeout: 10_000 });
  } finally {
    handoff.resolve();
  }
  await vi.waitFor(() => expect(access(metaPath)).rejects.toThrow(), { timeout: 10_000 });
  await service.dispose();

  const crashLog = path.join(logDir, 'bg-crashwindow.log');
  const crashMeta = `${crashLog}.meta.json`;
  await writeFile(
    crashMeta,
    JSON.stringify({
      sessionId: 'sess-ledger',
      sessionClearedAt: 42,
      command: 'crash-window-cmd',
      runId: 'crashwindow1',
      logPath: crashLog,
      startedAt: Date.now() - 60_000,
      state: 'settled',
      report: {
        text: '〔后台命令完成〕崩溃窗口定格 失败（exit 7） 尾行 crash-tail-line',
        persistedContent: '崩溃窗口定格',
        terminalOutcome: 'failed',
      },
    }),
    'utf8',
  );
  const longAgo = new Date(Date.now() - 60_000);
  await utimes(crashMeta, longAgo, longAgo);
  const capture2 = vi.fn();
  const revived = buildService(capture2, logDir);
  await vi.waitFor(() => expect(capture2).toHaveBeenCalledTimes(1), { timeout: 5_000 });
  const report = capture2.mock.calls[0]?.[0] as {
    sessionId?: string;
    text?: string;
    persistedContent?: string;
    terminalOutcome?: string;
    sessionClearedAt?: number | null;
  };
  expect(report.sessionId).toBe('sess-ledger');
  expect(report.sessionClearedAt).toBe(42);
  expect(report.text).toContain('崩溃窗口定格');
  expect(report.text).toContain('crash-tail-line');
  expect(report.text).not.toContain('观察中断');
  expect(report.persistedContent).toContain('崩溃窗口定格');
  expect(report.terminalOutcome).toBe('failed');
  await vi.waitFor(() => expect(access(crashMeta)).rejects.toThrow(), { timeout: 5_000 });
  await revived.dispose();
}, 20_000);

it('retries unreadable recovery receipts without deleting them', async () => {
  const metaPath = path.join(logDir, 'bg-unreadable.meta.json');
  const receipt = JSON.stringify({
    sessionId: 'retry-session', command: 'retry-command', runId: 'unreadable',
    logPath: path.join(logDir, 'bg-unreadable'), startedAt: Date.now() - 60_000,
    state: 'settled', report: { text: 'recovered report', persistedContent: 'recovered report' },
  });
  await writeFile(metaPath, receipt);
  const old = new Date(Date.now() - 60_000);
  await utimes(metaPath, old, old);
  receiptReadFault.path = metaPath;
  receiptReadFault.attempts = 0;
  const firstAttempt = new Promise<void>(resolve => { receiptReadFault.onAttempt = resolve; });
  const capture = vi.fn();
  const service = buildService(capture, logDir, { reconcileRecheckDelayMs: 50 });
  try {
    await firstAttempt;
    expect(receiptReadFault.attempts).toBeGreaterThan(0);
    expect(fs.readFileSync(metaPath, 'utf8')).toBe(receipt);
    expect(capture).not.toHaveBeenCalled();
    receiptReadFault.path = null;
    await vi.waitFor(() => expect(capture).toHaveBeenCalledTimes(1), { timeout: 5000 });
    expect(capture.mock.calls[0]?.[0]).toMatchObject({ text: 'recovered report' });
  } finally {
    receiptReadFault.path = null;
    receiptReadFault.onAttempt = null;
    await service.dispose();
  }
}, 10000);

it('投递责任凭证：内存受理不删 meta，落盘确认才删；用户删队列行则作废（不留给对账复活）', async () => {
  const capture = vi.fn();
  let lastRequest: { onSnapshotPersisted?: () => void; onDiscarded?: () => void } | undefined;
  capture.mockImplementation(async (request: typeof lastRequest) => {
    lastRequest = request;
    return { clientId: 'c-persist' };
  });
  const service = buildService(capture, logDir, { startGraceMs: 0 });
  const started = await service.start({
    sessionId: 'sess-persist',
    command: `${JSON.stringify(process.execPath)} -e "console.log('persist-tail'); process.exit(0)"`,
    cwd: logDir,
  });
  if (!started.ok) throw new Error('start should succeed');
  expect(started.completed).toBeUndefined();
  const metaPath = `${started.logPath}.meta.json`;
  await vi.waitFor(() => expect(capture).toHaveBeenCalledTimes(1), { timeout: 10_000 });
  await vi.waitFor(async () => {
    const raw = await readFile(metaPath, 'utf8');
    expect(raw).toContain('"settled"');
  }, { timeout: 10_000 });
  expect(lastRequest?.onSnapshotPersisted).toBeTypeOf('function');
  lastRequest?.onSnapshotPersisted?.();
  await vi.waitFor(() => expect(access(metaPath)).rejects.toThrow(), { timeout: 5_000 });
  await service.dispose();

  const capture2 = vi.fn();
  let rejected: { onDiscarded?: () => void } | undefined;
  capture2.mockImplementation(async (request: typeof rejected) => {
    rejected = request;
    return { clientId: 'c-discard' };
  });
  const service2 = buildService(capture2, logDir, { startGraceMs: 0 });
  const second = await service2.start({
    sessionId: 'sess-discard',
    command: `${JSON.stringify(process.execPath)} -e "process.exit(0)"`,
    cwd: logDir,
  });
  if (!second.ok) throw new Error('start should succeed');
  expect(second.completed).toBeUndefined();
  const metaPath2 = `${second.logPath}.meta.json`;
  await vi.waitFor(() => expect(capture2).toHaveBeenCalledTimes(1), { timeout: 10_000 });
  rejected?.onDiscarded?.();
  await vi.waitFor(() => expect(access(metaPath2)).rejects.toThrow(), { timeout: 5_000 });
  await service2.dispose();
}, 35_000);

it('会话不可逆接受也算持久交接：空闲会话当场派发的补投不会永留凭证', async () => {
  const capture = vi.fn();
  let last: { onSnapshotPersisted?: () => void; onAcceptedCommit?: () => void } | undefined;
  capture.mockImplementation(async (request: typeof last) => {
    last = request;
    return { clientId: 'c-commit' };
  });
  const service = buildService(capture, logDir, { startGraceMs: 0 });
  const started = await service.start({
    sessionId: 'sess-commit',
    command: `${JSON.stringify(process.execPath)} -e "process.exit(0)"`,
    cwd: logDir,
  });
  if (!started.ok) throw new Error('start should succeed');
  expect(started.completed).toBeUndefined();
  const metaPath = `${started.logPath}.meta.json`;
  await vi.waitFor(() => expect(capture).toHaveBeenCalledTimes(1), { timeout: 10_000 });
  expect(last?.onAcceptedCommit).toBeTypeOf('function');
  await vi.waitFor(
    async () => expect(JSON.parse(await readFile(metaPath, 'utf8')).state).toBe('settled'),
    { timeout: 10_000 },
  );
  last?.onAcceptedCommit?.();
  await vi.waitFor(() => expect(access(metaPath)).rejects.toThrow(), { timeout: 5_000 });
  await service.dispose();
}, 35_000);

it('受理宽限窗：窗口内退出的命令结果同步返回，不再回注（秒败不占轮次）', async () => {
  const capture = vi.fn();
  const service = buildService(capture, logDir, { startGraceMs: 2_000 });
  const failed = await service.start({
    sessionId: 'sess-grace',
    command: `${JSON.stringify(process.execPath)} -e "console.log('grace-out'); process.exit(3)"`,
    cwd: logDir,
  });
  if (!failed.ok || !failed.completed) throw new Error('expected in-grace completion');
  expect(failed.completed.code).toBe(3);
  expect(failed.completed.tail).toContain('grace-out');
  expect(failed.completed.timedOut).toBe(false);
  expect(capture).not.toHaveBeenCalled();
  expect(service.runningCount()).toBe(0);
  await vi.waitFor(() => expect(access(`${failed.logPath}.meta.json`)).rejects.toThrow(), {
    timeout: 2_000,
  });
});

it('受理宽限窗内被体量巡检杀树：同步结果带 outputCapped，不回注', async () => {
  const capture = vi.fn();
  const service = buildService(capture, logDir, { startGraceMs: 2_000 });
  const result = await service.start({
    sessionId: 'sess-grace-cap',
    command: `${JSON.stringify(process.execPath)} -e "process.stdout.write('x'.repeat(6 * 1024 * 1024)); setInterval(() => {}, 10_000)"`,
    cwd: logDir,
  });
  if (!result.ok || !result.completed) throw new Error('expected in-grace completion');
  expect(result.completed.outputCapped).toBe(true);
  expect(result.completed.code === 0).toBe(false);
  expect(result.completed.tail.length).toBeGreaterThan(0);
  expect(capture).not.toHaveBeenCalled();
});

it('受理宽限窗内被超时硬顶杀树：timedOut 原因随同步结果带回，不回注', async () => {
  const capture = vi.fn();
  const service = buildService(capture, logDir, { startGraceMs: 2_000 });
  const result = await service.start({
    sessionId: 'sess-grace-timeout',
    command: `${JSON.stringify(process.execPath)} -e "setInterval(() => {}, 10_000)"`,
    cwd: logDir,
    timeoutMs: 300,
  });
  if (!result.ok || !result.completed) throw new Error('expected in-grace completion');
  expect(result.completed.timedOut).toBe(true);
  expect(result.completed.outputCapped).toBe(false);
  expect(result.completed.code === 0).toBe(false);
  expect(capture).not.toHaveBeenCalled();
});

it('秒死命令不堵名额：满额退出后第 9 条立即起得来（2026-11-13 事故回归）', async () => {
  const capture = vi.fn();
  const service = buildService(capture, logDir);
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
  const ninth = await start();
  expect(ninth).toMatchObject({ ok: false, errorCode: 'TOO_MANY_RUNS' });
  await vi.waitFor(() => expect(capture).toHaveBeenCalledTimes(BACKGROUND_COMMAND_MAX_CONCURRENT), {
    timeout: 15_000,
  });
  const next = await start();
  expect(next.ok).toBe(true);
  await vi.waitFor(
    () => expect(capture).toHaveBeenCalledTimes(BACKGROUND_COMMAND_MAX_CONCURRENT + 1),
    { timeout: 15_000 },
  );
});

it('根进程退出后受管理的后代仍占名额，确认作用域释放后才归还', async () => {
  const capture = vi.fn();
  const service = buildService(capture, logDir);
  const started = await service.start({
    sessionId: 'sess-descendant-slot',
    command: `${JSON.stringify(process.execPath)} -e "require('child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore', detached: ${process.platform === "win32"} }); setTimeout(() => { console.log('root-ready'); process.exit(0) }, 500)"`,
    cwd: logDir,
  });
  expect(started).toMatchObject({ ok: true });
  if (!started.ok) throw new Error('start should succeed');
  try {
    await vi.waitFor(async () => expect(await readFile(started.logPath, 'utf8')).toContain('root-ready'), { timeout: 5_000 });
    expect(capture).not.toHaveBeenCalled();
    expect(service.runningCount()).toBe(1);
  } finally {
    await service.dispose();
  }
  expect(service.runningCount()).toBe(0);
}, 20_000);

it('natural root completion retires Windows governance without a later tree kill', async () => {
  const warn = vi.fn();
  const capture = vi.fn();
  const service = buildService(capture, logDir, { startGraceMs: 0, logger: { info: () => {}, warn } });
  const started = await service.start({
    sessionId: 'sess-1',
    command: `${JSON.stringify(process.execPath)} -e "process.exit(0)"`,
    cwd: logDir,
    timeoutMs: 3_000,
  });
  expect(started).toMatchObject({ ok: true });
  if (!started.ok) throw new Error('start should succeed');
  expect(started.completed).toBeUndefined();
  await vi.waitFor(() => expect(capture).toHaveBeenCalledTimes(1), { timeout: 10_000 });
  expect(service.runningCount()).toBe(0);
  const kill = vi.spyOn(processTree, 'killProcessTree');
  try {
    await service.dispose();
    if (process.platform === 'win32') expect(kill).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('hard cap reached'), expect.anything());
  } finally {
    kill.mockRestore();
  }
});

it('in-grace completion preserves observed exit independently of termination confirmation', async () => {
  const capture = vi.fn();
  const kill = interceptTermination().mockImplementation((_pid, _child, callback) => {
    callback?.(false);
  });
  const service = buildService(capture, logDir, { startGraceMs: 9_000 });
  try {
    const result = await service.start({
      sessionId: 'finalized-result',
      command: `${JSON.stringify(process.execPath)} -e "setTimeout(() => { console.log('final-tail'); process.exit(3) }, 1600)"`,
      cwd: logDir,
      timeoutMs: 1_000,
    });
    if (!result.ok) throw new Error('start should succeed');
    expect(kill).toHaveBeenCalled();
    expect(result.completed).toMatchObject({ code: 3, timedOut: true, tail: expect.stringContaining('final-tail') });
    expect(capture).not.toHaveBeenCalled();
  } finally {
    kill.mockImplementation(kill.real);
    await service.dispose();
    kill.restore();
  }
}, 15_000);

it('reports a bounded timeout once even when process release is delayed', async () => {
  const capture = vi.fn();
  const kill = interceptTermination().mockImplementation((_pid, _child, callback) => {
    callback?.(false);
  });
  const service = buildService(capture, logDir, { startGraceMs: 0 });
  try {
    const result = await service.start({
      sessionId: 'late-result',
      command: `${JSON.stringify(process.execPath)} -e "setTimeout(() => { console.log('late-tail'); process.exit(7) }, 8000)"`,
      cwd: logDir,
      timeoutMs: 1_000,
    });
    if (!result.ok) throw new Error('start should succeed');
    await vi.waitFor(() => expect(capture).toHaveBeenCalledTimes(1), { timeout: 10_000 });
    const report = firstReport(capture);
    expect(report.sessionId).toBe('late-result');
    expect(report.origin.scheduleId).toBe(`bgcmd:${result.runId}`);
    expect(report.text).toContain(`运行 ID：${result.runId}`);
    expect(report.text).toContain('超过时限');
    expect(report.text).toContain('退出结果未知');
    expect(report.text).toContain('进程树终止未确认');
    expect(service.ownedCount()).toBe(1);
    await service.whenReleased();
    expect(await readFile(result.logPath, 'utf8')).toContain('late-tail');
    expect(capture).toHaveBeenCalledTimes(1);
  } finally {
    kill.mockImplementation(kill.real);
    await service.dispose();
    kill.restore();
  }
}, 20_000);

it('reports abnormal root exit even when descendants prevent scope release', async () => {
  const capture = vi.fn();
  const kill = interceptTermination().mockImplementation((_pid, _child, callback) => { callback?.(false); });
  const service = buildService(capture, logDir, { startGraceMs: 0 });
  try {
    const result = await service.start({
      sessionId: 'failed-root',
      command: `${JSON.stringify(process.execPath)} -e "require('child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 15000)'], { stdio: 'ignore', detached: ${process.platform === 'win32'} }); setTimeout(() => process.exit(7), 500)"`,
      cwd: logDir,
      timeoutMs: 60_000,
    });
    if (!result.ok) throw new Error('start should succeed');
    await vi.waitFor(() => expect(capture).toHaveBeenCalledTimes(1), { timeout: 10_000 });
    expect(firstReport(capture)).toMatchObject({ sessionId: 'failed-root', origin: { scheduleId: `bgcmd:${result.runId}` } });
    expect(firstReport(capture).text).toContain('exit 7');
    expect(firstReport(capture).text).toContain('进程树终止未确认');
    expect(firstReport(capture).text).not.toContain('超过时限');
    expect(service.ownedCount()).toBe(1);
  } finally {
    kill.mockImplementation(kill.real);
    await service.dispose();
    await service.whenReleased();
    kill.restore();
  }
  expect(capture).toHaveBeenCalledTimes(1);
}, 20_000);

it('投递诊断：运行中条目可见，dispose 丢弃的回注进入诊断态', async () => {
  const warn = vi.fn();
  const capture = vi.fn();
  const service = buildService(capture, logDir, { logger: { info: () => {}, warn } });
  const result = await service.start({
    sessionId: 'sess-1',
    command: longRunningCommand,
    cwd: logDir,
  });
  await waitForChildReady(result);
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error('start should succeed');
  const running = service.getStatusSnapshot();
  expect(running.entries).toHaveLength(1);
  expect(running.entries[0]).toMatchObject({ runId: result.runId, sessionId: 'sess-1', active: true });
  expect(running.entries[0].logPath).toBe(result.logPath);
  expect(running.pendingReports).toHaveLength(0);
  await service.dispose();
  const disposed = service.getStatusSnapshot();
  expect(disposed.entries).toHaveLength(0);
  expect(disposed.pendingReports).toHaveLength(0);
}, 10_000);

it('投递诊断：回注 retry 对快照可见，受理后收尾；首次 retry 留痕', async () => {
  const warn = vi.fn();
  let calls = 0;
  const capture = vi.fn(async (request: { onSnapshotPersisted?: () => void }) => {
    calls += 1;
    if (calls <= 2) return { retry: true } as const;
    queueMicrotask(() => request.onSnapshotPersisted?.());
    return { clientId: 'c1' };
  });
  const service = buildService(capture, logDir, {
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
  await vi.waitFor(() => expect(capture).toHaveBeenCalledTimes(1), { timeout: 10_000 });
  const pending = service.getStatusSnapshot().pendingReports;
  expect(pending).toHaveLength(1);
  expect(pending[0]).toMatchObject({ runId: result.runId, sessionId: 'sess-1', state: 'retrying', attempts: 1 });
  expect(warn).toHaveBeenCalledWith(
    '[background-command] report delivery retrying: session queue did not accept (busy or paused)',
    expect.objectContaining({ runId: result.runId, attempts: 1 }),
  );
  await vi.waitFor(() => expect(service.getStatusSnapshot().pendingReports).toHaveLength(0), {
    timeout: 10_000,
  });
  expect(capture).toHaveBeenCalledTimes(3);
  expect(warn).toHaveBeenCalledTimes(1);
}, 10_000);

it('投递诊断：滞留报告遇 dispose 落 discarded 诊断态', async () => {
  const capture = vi.fn(async () => ({ retry: true } as const));
  const service = buildService(capture, logDir, {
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
  await service.dispose();
  await vi.waitFor(
    () => expect(service.getStatusSnapshot().pendingReports).toMatchObject([
      { runId: result.runId, state: 'discarded' },
    ]),
    { timeout: 10_000 },
  );
}, 10_000);

it('队列暂停 retry 不按次数丢弃:退避轮询直到投递成功', async () => {
  let calls = 0;
  const capture = vi.fn(async () => {
    calls += 1;
    return calls <= 12 ? ({ retry: true } as const) : { clientId: 'c1' };
  });
  const service = buildService(capture, logDir, {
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

it('exit 0 如实报码并只回注一次（空命令拒绝在 unit 层覆盖）', async () => {
  const capture = vi.fn();
  const service = buildService(capture, logDir);

  const okRun = await service.start({
    sessionId: 'sess-2',
    command: `${JSON.stringify(process.execPath)} -e "setTimeout(() => process.exit(0), 500)"`,
    cwd: logDir,
  });
  expect(okRun.ok).toBe(true);
  await vi.waitFor(() => expect(capture).toHaveBeenCalledTimes(1), { timeout: 10_000 });
  expect(firstReport(capture).text).toContain('状态：exit 0');
  expect(capture).toHaveBeenCalledTimes(1);
});

it('超上限的输出:体量巡检杀树,文件有界,报告标记超限(fd 直写后无转写截断)', async () => {
  const capture = vi.fn();
  const service = buildService(capture, logDir);
  const result = await service.start({
    sessionId: 'sess-3',
    command: `${JSON.stringify(process.execPath)} -e "setInterval(() => process.stdout.write('x'.repeat(256 * 1024)), 20)"`,
    cwd: logDir,
  });
  expect(result.ok).toBe(true);

  await vi.waitFor(() => expect(capture).toHaveBeenCalledTimes(1), { timeout: 30_000 });
  const report = firstReport(capture);
  expect(report.text).toContain('输出超过');
  expect(report.text).toContain('终止');
  expect(report.text).not.toContain('状态：exit 0');
  const logPath = (result as { ok: true; logPath: string }).logPath;
  const { stat: statFile } = await import('node:fs/promises');
  const info = await statFile(logPath);
  expect(info.size).toBeGreaterThan(BACKGROUND_COMMAND_LOG_CAP_BYTES);
  expect(info.size).toBeLessThan(BACKGROUND_COMMAND_LOG_CAP_BYTES * 5);
});

it('长输出命令:报告尾部取自文件末尾,结论行不丢(fd 直写后无内存尾部)', async () => {
  const capture = vi.fn();
  const service = buildService(capture, logDir);
  const result = await service.start({
    sessionId: 'sess-tail',
    command: `${JSON.stringify(process.execPath)} -e "setTimeout(() => { for(let i=1;i<=10000;i++)console.log('line-'+String(i).padStart(5,'0'));console.log('final-tail-line') }, 300)"`,
    cwd: logDir,
  });
  expect(result.ok).toBe(true);

  await vi.waitFor(() => expect(capture).toHaveBeenCalledTimes(1), { timeout: 30_000 });
  const report = firstReport(capture);
  expect(report.text).toContain('final-tail-line');
  expect(report.text).toContain('line-10000');
  expect(report.text).not.toContain('line-00001');
});

it('dispose(账号边界):释放并发名额、丢弃在途报告、拒绝新启动', async () => {
  const capture = vi.fn();
  const service = buildService(capture, logDir);
  const started = await service.start({
    sessionId: 'sess-boundary',
    command: longRunningCommand,
    cwd: logDir,
  });
  await waitForChildReady(started);
  expect(started).toMatchObject({ ok: true });
  expect(service.runningCount()).toBe(1);

  const disposal = service.dispose();
  expect(service.dispose()).toBe(disposal);
  await disposal;
  await service.flushTerminationReports();
  expect(service.runningCount()).toBe(0);
  const again = await service.start({
    sessionId: 'sess-boundary',
    command: `${JSON.stringify(process.execPath)} -e "process.exit(0)"`,
    cwd: logDir,
  });
  expect(again).toMatchObject({ ok: false, errorCode: 'DISPOSED' });

  // real-wait: 验证「被杀进程的退出回调不再触发投递」需要真实等待窗口。
  await new Promise((resolve) => setTimeout(resolve, 500));
  expect(capture).not.toHaveBeenCalled();
}, 10_000);

it.each(['missing callback', 'failed callback', 'success without exit'] as const)('dispose bounds an unconfirmed tree termination (%s) and retries without another dispose', async (failure) => {
  const warn = vi.fn();
  const capture = vi.fn();
  const service = buildService(capture, logDir, { logger: { warn } });
  const kill = interceptTermination();
  const started = await service.start({ sessionId: 'sess-retry-kill', command: longRunningCommand, cwd: logDir });
  await waitForChildReady(started);
  if (!started.ok) throw new Error('start should succeed');
  let pendingCallback: ((confirmed: boolean) => void) | undefined;
  kill.mockClear();
  kill.mockImplementation((_pid, _child, callback) => {
    if (failure === 'missing callback') pendingCallback = callback;
    else callback?.(failure === 'success without exit');
  });
  try {
    const first = service.dispose();
    expect(service.dispose()).toBe(first);
    await first;
    expect(kill).toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('termination unconfirmed'), { runId: started.runId });
    expect(service.runningCount()).toBe(0);
    expect(capture).not.toHaveBeenCalled();
    expect(JSON.parse(await readFile(`${started.logPath}.meta.json`, 'utf8'))).toMatchObject({ state: 'settled' });
    expect(service.getStatusSnapshot().entries).toHaveLength(0);
    const attemptsBeforeRecovery = kill.mock.calls.length;
    kill.mockImplementation(kill.real);
    await vi.waitFor(() => expect(service.getStatusSnapshot().pendingReports).toMatchObject([
      { runId: started.runId, state: 'discarded' },
    ]), { timeout: 15_000 });
    const report = JSON.parse(await readFile(`${started.logPath}.meta.json`, 'utf8')).report;
    expect(report.text).toContain('宿主请求终止');
    expect(report.persistedContent).toContain('释放未确认');
    await service.whenReleased();
    expect(kill.mock.calls.length).toBeGreaterThan(attemptsBeforeRecovery);
    const attemptsAfterRelease = kill.mock.calls.length;
    pendingCallback?.(true);
    await service.dispose();
    expect(kill).toHaveBeenCalledTimes(attemptsAfterRelease);
  } finally {
    pendingCallback?.(false);
    kill.mockImplementation(kill.real);
    await service.dispose();
    await service.whenReleased();
    kill.restore();
  }
  expect(service.getStatusSnapshot().entries).toHaveLength(0);
  expect(capture).not.toHaveBeenCalled();
}, 20_000);

it('重启后孤儿日志:巡检把不在册的超限日志截回上限(体量兜底随服务存活)', async () => {
  const orphanLog = path.join(logDir, 'bg-orphan-sim.log');
  const fd = openSync(orphanLog, 'a');
  const writer = spawn(
    process.execPath,
    ['-e', "setInterval(() => process.stdout.write('x'.repeat(512 * 1024)), 50)"],
    { stdio: ['ignore', fd, fd] },
  );
  closeSync(fd);
  const closed = once(writer, 'close');
  const service = buildService(vi.fn(), logDir);
  try {
    await service.start({
      sessionId: 'sess-orphan',
      command: `${JSON.stringify(process.execPath)} -e "process.exit(0)"`,
      cwd: logDir,
    });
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
        expect(size).toBeLessThan(BACKGROUND_COMMAND_LOG_CAP_BYTES + 15 * 1024 * 1024);
      },
      { timeout: 20_000, interval: 500 },
    );
  } finally {
    writer.kill();
    await closed;
    await service.dispose();
  }
}, 40_000);

const isWindows = process.platform === 'win32';

(isWindows ? it : it.skip)('默认 bash 落在 Git Bash 而非 WSL(2026-11-14 口径事故回归)', async () => {
  const capture = vi.fn();
  const service = buildService(capture, logDir, { startGraceMs: 2_000 });
  const result = await service.start({ sessionId: 'sess-bash', command: 'uname -s', cwd: logDir });
  if (!result.ok || !result.completed) throw new Error('expected in-grace completion');
  expect(result.completed.tail).toContain('MINGW');
  expect(result.completed.code).toBe(0);
  expect(capture).not.toHaveBeenCalled();
});

(isWindows ? it : it.skip)('shell=powershell:命令由 PowerShell 解释,退出码与输出如实回注', async () => {
  const capture = vi.fn();
  const service = buildService(capture, logDir);
  const result = await service.start({
    sessionId: 'sess-ps',
    shell: 'powershell',
    command: 'Write-Output ps-shell-line; exit 3',
    cwd: logDir,
  });
  expect(result.ok).toBe(true);

  await vi.waitFor(() => expect(capture).toHaveBeenCalledTimes(1), { timeout: 10_000 });
  expect(firstReport(capture).text).toContain('状态：exit 3');
  const logText = await readFile((result as { ok: true; logPath: string }).logPath, 'utf8');
  expect(logText).toContain('ps-shell-line');
});
