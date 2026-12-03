import { mkdir, open, readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { PiWorkerBudgetCheckpoint } from './piWorkerBudgetBindings.js';

const workerIdPattern = /^[a-zA-Z0-9_-]{1,128}$/;

/** An append-only checkpoint. Its presence protects a Worker, never grants
 * access to funds or to an upstream credential. */
export function createPiWorkerBudgetCheckpoint(directory: string): PiWorkerBudgetCheckpoint {
  return {
    async listProtectedWorkers() {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const entries = await readdir(directory, { withFileTypes: true });
      if (entries.some((entry) => !entry.isFile() || !workerIdPattern.test(entry.name))) {
        throw new Error('Unexpected entry in the Worker budget checkpoint');
      }
      const markers = await Promise.all(entries.map(async ({ name }) => {
        const text = await readFile(join(directory, name), 'utf8');
        if (!text.trim()) return { workerSessionId: name };
        const parsed: unknown = JSON.parse(text);
        const lead = parsed && typeof parsed === 'object' ? (parsed as { lead?: unknown }).lead : undefined;
        // 旧标记（空文件）与损坏内容都按“未记录作用域”处理，仍保持受保护状态。
        return typeof lead === 'string' && workerIdPattern.test(lead)
          ? { workerSessionId: name, lead }
          : { workerSessionId: name };
      }));
      return markers;
    },
    async rememberProtectedWorker(workerSessionId, lead) {
      if (!workerIdPattern.test(workerSessionId)) throw new Error('Invalid protected Worker ID');
      if (lead !== undefined && !workerIdPattern.test(lead)) throw new Error('Invalid budget scope for protected Worker');
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const marker = await open(join(directory, workerSessionId), 'wx', 0o600);
      try {
        await marker.write(lead ? `${JSON.stringify({ lead })}\n` : '');
        await marker.sync();
      } finally {
        await marker.close();
      }
      // Persist the new directory entry before giving the Worker a sender.
      const parent = await open(directory, 'r');
      try {
        await parent.sync();
      } finally {
        await parent.close();
      }
    },
  };
}
