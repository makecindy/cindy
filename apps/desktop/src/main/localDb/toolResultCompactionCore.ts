import { createLogger } from '../logger.js';
import type { DbClient } from './client/DbClient.js';
import { runAsBackgroundDbRpc } from './client/rpcAdmission.js';

const log = createLogger('localDb/toolResultCompaction');

export async function compactSessionToolResults(options: {
  client: DbClient;
  drainWrites(): Promise<void>;
  sessionId: string;
  assertCurrent?: () => void;
}): Promise<void> {
  try {
    options.assertCurrent?.();
    await options.drainWrites();
    options.assertCurrent?.();
    const args = {
      sessionId: options.sessionId,
      now: Date.now(),
    };
    const result = options.assertCurrent
      ? await runAsBackgroundDbRpc(() => options.client.tx('toolResults.compactSession', args, [], options.assertCurrent))
      : await runAsBackgroundDbRpc(() => options.client.tx('toolResults.compactSession', args));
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
