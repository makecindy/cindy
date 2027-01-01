import { createLogger } from '../logger.js';
import type { DbClient } from './client/DbClient.js';
import type { CompactSessionToolResultsArgs, CompactSessionToolResultsResult } from './client/tx/types.js';

const log = createLogger('localDb/toolResultCompaction');

export const TOOL_RESULT_COMPACTION_BATCH_ROWS = 100;

const batchTurns = new WeakMap<DbClient, Promise<void>>();

async function runInBatchTurn<T>(client: DbClient, batch: () => Promise<T>): Promise<T> {
  const previous = batchTurns.get(client);
  let release!: () => void;
  batchTurns.set(client, new Promise<void>((resolve) => { release = resolve; }));
  await previous;
  try {
    return await batch();
  } finally {
    setImmediate(release);
  }
}

function controlledErrorCode(error: unknown): string {
  const code = error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined;
  return typeof code === 'string' && /^[A-Z][A-Z0-9_]{1,63}$/.test(code) ? code : 'UNKNOWN';
}

export async function compactSessionToolResults(options: {
  client: DbClient;
  drainWrites(): Promise<void>;
  sessionId: string;
  assertCurrent?: () => void;
}): Promise<void> {
  const { client, sessionId, assertCurrent } = options;
  let compactedRows = 0;
  let originalBytes = 0;
  let stage: 'authorize' | 'drain' | 'batch' = 'authorize';
  try {
    assertCurrent?.();
    stage = 'drain';
    await options.drainWrites();
    const now = Date.now();
    let afterCreatedAt = -Number.MAX_VALUE;
    let afterRowid = 0;
    for (;;) {
      const result = await runInBatchTurn<CompactSessionToolResultsResult>(client, () => {
        stage = 'authorize';
        assertCurrent?.();
        stage = 'batch';
        const args: CompactSessionToolResultsArgs = {
          sessionId,
          now,
          afterCreatedAt,
          afterRowid,
          maxScanRows: TOOL_RESULT_COMPACTION_BATCH_ROWS,
          maxCompactRows: TOOL_RESULT_COMPACTION_BATCH_ROWS,
        };
        return assertCurrent
          ? client.tx('toolResults.compactSession', args, [], assertCurrent)
          : client.tx('toolResults.compactSession', args);
      });
      compactedRows += result.compactedRows;
      originalBytes += result.originalBytes;
      if (!result.hasMore || result.nextAfterCreatedAt === undefined || result.nextAfterRowid === undefined) break;
      if (result.nextAfterCreatedAt < afterCreatedAt
        || (result.nextAfterCreatedAt === afterCreatedAt && result.nextAfterRowid <= afterRowid)) {
        throw Object.assign(new Error('compaction cursor did not advance'), { code: 'COMPACTION_CURSOR_STALLED' });
      }
      afterCreatedAt = result.nextAfterCreatedAt;
      afterRowid = result.nextAfterRowid;
    }
    if (compactedRows > 0) {
      log.info('task tool results compacted', { sessionId, rows: compactedRows, originalBytes });
    }
  } catch (error) {
    log.warn('task tool result compaction failed', {
      sessionId,
      rows: compactedRows,
      stage,
      code: controlledErrorCode(error),
    });
  }
}
