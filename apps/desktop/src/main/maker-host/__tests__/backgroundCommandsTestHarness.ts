/**
 * backgroundCommandsTestHarness.ts —— backgroundCommands 单测/integration 测试共用的脚手架。
 *
 * 服务实例终身绑定创建时的日志目录（生产里一个实例就是一个账号的目录，孤儿
 * 巡检不能随模块级可变变量漂移），所以 buildService 显式接收 logDir 而不是读
 * 共享可变量；unit 与 integration 两个 tier 各自持有自己的临时目录与生命周期。
 */

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, vi } from 'vitest';

import { createBackgroundCommandService, type BackgroundCommandServiceDeps } from '../background-commands.js';

export const noopLogger = { info: () => {}, warn: () => {} };

export function createTestLogDir(): Promise<string> {
  return mkdtemp(path.join(tmpdir(), 'bg-cmd-test-'));
}

export async function removeTestLogDir(logDir: string): Promise<void> {
  // Windows 上刚被杀的进程树可能仍持着日志文件句柄，rm 立即跑会 EBUSY；
  // 有限重试等句柄释放（清理时机问题，不是断言问题）。无子进程的 unit 用例
  // 第一次 rm 就成功，重试只是给 integration tier 留的。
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
}

export function buildService(
  capture: ReturnType<typeof vi.fn>,
  logDir: string,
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
  const deps: BackgroundCommandServiceDeps = {
    // 排队桥的最小形状:成功受理即返 clientId。
    enqueueReport: capture,
    resolveLogDir: () => logDir,
    logger: noopLogger,
    // 默认窄宽限窗：绝大多数用例走「仍运行的转后台」路径；宽限窗同步路径由
    // 专门用例注入大窗验证。
    startGraceMs: 60,
    ...depsOverride,
  };
  return createBackgroundCommandService(deps);
}

export function firstReport(capture: ReturnType<typeof vi.fn>) {
  expect(capture).toHaveBeenCalledTimes(1);
  return capture.mock.calls[0][0] as {
    sessionId: string;
    text: string;
    persistedContent: string;
    origin: { kind: string; scheduleId: string; scheduleName: string };
    inheritTargetPlanMode?: boolean;
  };
}
