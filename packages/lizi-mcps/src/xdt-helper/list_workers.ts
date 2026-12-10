import type { OrcaRosterReceipt } from '../orca/rosterReceipt.js';
import { z } from 'zod';
import { BRAND_NAME } from '@cindy/maker-shared/branding';

import type { XdtHelperToolRegistry } from '../lizi_xdtHelperToolRegistry.js';
import type { ControlResult, ControlWorkerEngine } from '../lizi_xdtHelperMcpServer.js';
import { readWorkerCreationBatches, waitForWorkerCreationBatch, type WorkerBatchContext } from './create_workers.js';
import { okPayload, errorPayload } from './_payload.js';

export interface WorkerSummary {
  workerId: string;
  sessionId: string;
  role: string;
  agent: ControlWorkerEngine;
  model: string;
  effort: string | null;
  label: string | null;
  status: 'idle' | 'running' | 'done' | 'error';
  focused: boolean;
  idleSince: string | null;
}

export interface ListWorkersDeps extends OrcaRosterReceipt, Pick<WorkerBatchContext, 'getWorkerBatchStore'> {
  sessionId: string | undefined;
  getSessionContext?: () => {
    sessionId?: string;
  };
  listWorkers: (params: { leadSessionId: string }) => Promise<
    ControlResult<{ workers: WorkerSummary[] }>
  >;
}

const DESCRIPTION =
  '列出当前 team 所有 worker(role/agent/label/status/focused)。focused=true 是当前 UI 展示的。creation_batches 可找回本 Lead 的慢批次与各项首单回执，完成后保留一小时。';

export function registerListWorkersTool(
  registry: XdtHelperToolRegistry,
  deps: ListWorkersDeps,
): void {
  registry.register({
    name: 'list_workers',
    category: 'control',
    description: DESCRIPTION,
    inputShape: { wait_for_batch: z.string().uuid().optional().describe('等待当前 Lead 的指定创建批次结算，最多 25 秒；仍为 in_progress 时继续用同一 ID 等待。') },
    handler: async ({ wait_for_batch }) => {
      const ctx = deps.getSessionContext?.() ?? deps;
      if (!ctx.sessionId) {
        return errorPayload('LEAD_NOT_SUPPORTED', '当前 session 类型不支持作为 Lead。');
      }
      const store = deps.getWorkerBatchStore?.();
      if (wait_for_batch) await waitForWorkerCreationBatch(store, ctx.sessionId, wait_for_batch);
      const receipt = await deps.captureRosterReceipt?.(ctx.sessionId);
      const result = await deps.listWorkers({ leadSessionId: ctx.sessionId });
      if (!result.ok) {
        if (result.errorCode === 'HOST_NOT_READY') {
          return errorPayload('HOST_NOT_READY', `${BRAND_NAME} 主进程协同服务尚未就绪。`);
        }
        return errorPayload('INTERNAL', result.message);
      }
      const batches = store === deps.getWorkerBatchStore?.() ? readWorkerCreationBatches(store, ctx.sessionId) : [];
      receipt?.confirmRoster(result.workers);
      return okPayload({
        ...(batches.length ? { creation_batches: batches } : {}),
        workers: result.workers,
        count: result.workers.length,
      });
    },
  });
}
