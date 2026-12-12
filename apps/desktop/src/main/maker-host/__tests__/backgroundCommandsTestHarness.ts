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
  if (capture.getMockImplementation() === undefined) {
    capture.mockImplementation(async (request: { onSnapshotPersisted?: () => void }) => {
      queueMicrotask(() => request.onSnapshotPersisted?.());
      return { clientId: 'c1' };
    });
  }
  const deps: BackgroundCommandServiceDeps = {
    enqueueReport: capture,
    resolveLogDir: () => logDir,
    logger: noopLogger,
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
