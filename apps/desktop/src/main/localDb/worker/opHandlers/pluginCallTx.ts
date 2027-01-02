import type Database from 'better-sqlite3';

export type CallAction =
  | 'dispatch'
  | 'stop'
  | 'delivery_failed'
  | 'sent'
  | 'accepted'
  | 'succeeded'
  | 'failed'
  | 'timed_out'
  | 'runtime_cancelled';

export type CallKey = { sessionId: string; callId: string };
export type PluginCallTx = { boot: string } & (
  | { action: 'recover' }
  | (CallKey & {
      action: 'register';
      ghostId: string;
      logicalGhostId: string;
      pluginName: string;
      toolName: string;
      toolUseId?: string;
    })
  | (CallKey & { action: CallAction; executionId?: string; receipt?: boolean })
);

export interface CallDecision {
  changed: boolean;
  status?: string;
  executionId?: string | null;
}

export function runPluginCallTransaction(db: Database.Database, raw: unknown): CallDecision {
  const body = raw as PluginCallTx;
  return db
    .transaction(() => {
      const now = Date.now();
      const { action, boot } = body;
      if (action === 'recover') {
        const { changes } = db
          .prepare(
            `UPDATE plugin_call_records SET
        status=CASE WHEN status='waiting_delivery' THEN 'delivery_failed' ELSE 'sent_receipt_unknown' END,
        error_code='HOST_RESTARTED', settled_at=CASE WHEN status='waiting_delivery' THEN ? END, updated_at=?
        WHERE boot_generation<>? AND status IN ('waiting_delivery','dispatching')`,
          )
          .run(now, now, boot);
        return { changed: changes > 0 };
      }
      const key = [body.sessionId, body.callId, boot];
      if (action === 'register') {
        if (
          !db
            .prepare("SELECT id FROM sessions WHERE id=? AND status!='deleted' AND remote_host_id IS NULL")
            .get(body.sessionId)
        )
          throw new Error('TASK_UNAVAILABLE');
        db.prepare(
          `INSERT INTO plugin_call_records
        (session_id,call_id,boot_generation,ghost_id,logical_ghost_id,plugin_name,tool_name,tool_use_id,status,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?,'waiting_delivery',?,?)`,
        ).run(
          ...key,
          body.ghostId,
          body.logicalGhostId,
          body.pluginName,
          body.toolName,
          body.toolUseId ?? null,
          now,
          now,
        );
        return { changed: true, status: 'waiting_delivery' };
      }
      const allowed = {
        stop: ['waiting_delivery'],
        dispatch: ['waiting_delivery'],
        sent: ['dispatching'],
        delivery_failed: ['waiting_delivery', 'dispatching'],
      };
      const from =
        action === 'stop' || action === 'dispatch' || action === 'sent' || action === 'delivery_failed'
          ? allowed[action]
          : ['dispatching', 'sent_receipt_unknown', 'accepted'];
      const status =
        action === 'stop'
          ? 'delivery_stopped'
          : action === 'dispatch'
            ? 'dispatching'
            : action === 'sent'
              ? 'sent_receipt_unknown'
              : action;
      const receipt = action === 'accepted' || body.receipt === true;
      const id =
        receipt && typeof body.executionId === 'string' && /^[A-Za-z0-9._:@/-]{1,128}$/.test(body.executionId)
          ? body.executionId
          : null;
      const terminal = !['dispatch', 'sent', 'accepted'].includes(action);
      const { changes } = db
        .prepare(
          `UPDATE plugin_call_records SET status=?, updated_at=?,
      dispatched_at=COALESCE(dispatched_at,?), cancelled_at=?, settled_at=?,
      accepted_at=COALESCE(accepted_at,?), execution_id=COALESCE(execution_id,?), error_code=?
      WHERE session_id=? AND call_id=? AND boot_generation=? AND status IN (${from.map(() => '?').join(',')})
      AND (status<>? OR (execution_id IS NULL AND ? IS NOT NULL))`,
        )
        .run(
          status,
          now,
          action === 'dispatch' ? now : null,
          action === 'stop' ? now : null,
          terminal ? now : null,
          receipt ? now : null,
          id,
          terminal && action !== 'stop' && action !== 'succeeded' ? action.toUpperCase() : null,
          ...key,
          ...from,
          status,
          id,
        );
      const row = db
        .prepare(
          'SELECT status, execution_id AS executionId FROM plugin_call_records WHERE session_id=? AND call_id=?',
        )
        .get(body.sessionId, body.callId) as Pick<CallDecision, 'status' | 'executionId'> | undefined;
      return { changed: changes === 1, ...row };
    })
    .immediate();
}
