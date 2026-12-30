import { createLogger } from '../logger.js';

const log = createLogger('localDb');

export type UnsentInputDiagnosticStage = 'retain' | 'restore' | 'mutate';
export type UnsentInputDiagnosticReason =
  | 'failed_head_retired'
  | 'startup_revoked'
  | 'snapshot'
  | 'delete_applied'
  | 'retry_queued'
  | 'delete_stale'
  | 'retry_stale'
  | 'delete_missing'
  | 'retry_missing'
  | 'delete_failed'
  | 'retry_failed';

export function recordUnsentInputDiagnostic(
  stage: UnsentInputDiagnosticStage,
  reason: UnsentInputDiagnosticReason,
): void {
  log.info?.('unsent input diagnostic', { stage, reason });
}
