import { createLogger } from '../logger.js';
import type { DbClient } from './client/DbClient.js';

const log = createLogger('localDb/toolResultCompaction');

export async function compactSessionToolResults(options: {
  client: DbClient;
  drainWrites(): Promise<void>;
  sessionId: string;
}): Promise<void> {
  try {
    await options.drainWrites();
    const result = await options.client.tx('toolResults.compactSession', {
      sessionId: options.sessionId,
      now: Date.now(),
    });
    if (result.compactedRows > 0) {
      log.info('task tool results compacted', {
        sessionId: options.sessionId,
        rows: result.compactedRows,
        originalBytes: result.originalBytes,
      });
    }
  } catch (error) {
    log.warn('task tool result compaction failed', {
      sessionId: options.sessionId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}
