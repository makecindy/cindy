import { convertAgentsMd } from './converters/agents-md.js';
import { convertMcp } from './converters/mcp.js';
import { convertAgents } from './converters/agents.js';
import { convertHooks } from './converters/hooks.js';
import type { MigrationItem, MigrationStepEvent, MigrationStepStatus } from './types.js';

export interface ConvertSummary {
  total: number;
  successCount: number;
  skippedCount: number;
  failedCount: number;
}

export type StepCallback = (ev: MigrationStepEvent) => void;

export async function convertAll(
  items: MigrationItem[],
  onStep: StepCallback,
  assertBeforeWrite?: () => void,
  assertDeliveryCurrent = assertBeforeWrite,
): Promise<ConvertSummary> {
  let successCount = 0;
  let skippedCount = 0;
  let failedCount = 0;

  let denied = false;
  const check = () => {
    try { assertBeforeWrite?.(); }
    catch (error) { denied = true; throw error; }
  };
  for (const [index, item] of items.entries()) {
    assertBeforeWrite?.();
    onStep({ itemId: item.id, status: 'running' });
    assertBeforeWrite?.();

    let status: MigrationStepStatus;
    let detail: string | undefined;
    let manualHeaders: string[] | undefined;

    try {
      const outcome = await dispatch(item, assertBeforeWrite && check);
      status = outcome.status;
      detail = outcome.detail;
      manualHeaders = outcome.manualHeaders;
    } catch (err) {
      if (denied) throw err;
      status = 'failed';
      detail = err instanceof Error ? err.message : String(err);
    }

    if (status === 'success') successCount += 1;
    else if (status === 'skipped') skippedCount += 1;
    else if (status === 'failed') failedCount += 1;

    const verify = status === 'success' && index === items.length - 1 ? assertDeliveryCurrent : assertBeforeWrite;
    verify?.();
    onStep({
      itemId: item.id,
      status,
      detail,
      ...(manualHeaders?.length ? { manualHeaders, target: item.target } : {}),
    });
    verify?.();
  }

  return { total: items.length, successCount, skippedCount, failedCount };
}

async function dispatch(
  item: MigrationItem,
  assertBeforeWrite?: () => void,
): Promise<{ status: MigrationStepStatus; detail?: string; manualHeaders?: string[] }> {
  switch (item.kind) {
    case 'agents-md':
      return convertAgentsMd(item, assertBeforeWrite);
    case 'agents':
      return convertAgents(item, assertBeforeWrite);
    case 'hooks':
      return convertHooks(item, assertBeforeWrite);
    case 'mcp':
      return convertMcp(item, assertBeforeWrite);
    default: {
      const _exhaustive: never = item.kind;
      void _exhaustive;
      return { status: 'failed', detail: '未知 kind' };
    }
  }
}
