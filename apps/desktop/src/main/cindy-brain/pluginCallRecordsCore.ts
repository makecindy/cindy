import type { PluginCallRow } from '../../shared/pluginCall.js';
import { randomUUID } from 'node:crypto';
import type { DbClient } from '../localDb/client/DbClient.js';
import type {
  CallKey,
  CallDecision,
  CallAction,
  PluginCallTx,
} from '../localDb/worker/opHandlers/pluginCallTx.js';

type Registration = Omit<Extract<PluginCallTx, { action: 'register' }>, 'boot' | 'action'>;
type Store = Pick<DbClient, 'tx' | 'query'>;
export class PluginCallRecords {
  private readonly boot = randomUUID();
  private readonly queues = new Map<string, Promise<void>>();
  private readonly waits = new Map<string, () => void>();
  private ready?: Promise<CallDecision>;

  constructor(
    private readonly db: Store,
    private readonly check: () => void,
    recoveryGuard?: () => void,
  ) {
    this.recover(recoveryGuard);
  }

  private recover(guard?: () => void) {
    const attempt = this.write({ action: 'recover', boot: this.boot }, guard);
    this.ready = attempt;
    void attempt.catch(() => {
      if (this.ready === attempt) this.ready = undefined;
      console.warn('PLUGIN_CALL_RECOVERY_FAILED');
    });
    return attempt;
  }

  private async write(body: PluginCallTx, guard?: () => void): Promise<CallDecision> {
    this.check();
    guard?.();
    const result = await this.db.tx('pluginCall.execute', body, undefined, () => {
      this.check();
      guard?.();
    });
    this.check();
    return result;
  }

  private enqueue<T>(id: string, operation: () => Promise<T>, guard?: () => void) {
    const result = (this.queues.get(id) ?? Promise.resolve()).then(async () => {
      await (this.ready ?? this.recover(guard));
      this.check();
      return operation();
    });
    const clear = () => {
      if (this.queues.get(id) === tail) this.queues.delete(id);
    };
    const tail = result.then(clear, clear);
    this.queues.set(id, tail);
    return result;
  }

  async register(data: Registration, guard?: () => void) {
    const check = () => {
      this.check();
      guard?.();
    };
    const { callId, sessionId } = data;
    let wake!: () => void;
    const stopped = new Promise<null>((resolve) => {
      wake = () => resolve(null);
    });
    await this.enqueue(callId, async () => {
      if (this.waits.has(callId)) throw new Error('CALL_EXISTS');
      this.waits.set(callId, wake);
      try {
        await this.write({ ...data, action: 'register', boot: this.boot }, guard);
      } catch (error) {
        this.waits.delete(callId);
        throw error;
      }
    }, guard);
    const update = (action: CallAction, receipt = false, executionId?: unknown) =>
      this.enqueue(callId, async () => {
        const id =
          typeof executionId === 'string' && /^[A-Za-z0-9._:@/-]{1,128}$/.test(executionId)
            ? executionId
            : undefined;
        if (executionId !== undefined && !id) console.warn('PLUGIN_EXECUTION_ID_INVALID');
        const row = await this.write({
          action,
          callId,
          sessionId,
          boot: this.boot,
          receipt,
          executionId: id,
        }, guard);
        if (id && row.executionId && id !== row.executionId) console.warn('PLUGIN_EXECUTION_ID_CONFLICT');
        return row;
      }, guard);
    return { stopped, update, release: () => this.waits.delete(callId), check };
  }

  stop({ sessionId, callId }: CallKey, check = this.check) {
    return this.enqueue(callId, async () => {
      check();
      let result: CallDecision;
      try {
        result = await this.write({ action: 'stop', sessionId, callId, boot: this.boot }, check);
      } catch (error) {
        this.check();
        check();
        const [row] = await this.db.query<{ status: string }>(
          'SELECT status FROM plugin_call_records WHERE session_id=? AND call_id=?',
          [sessionId, callId],
        );
        this.check();
        check();
        if (!row || row.status === 'waiting_delivery') throw error;
        result = { changed: false, status: row.status };
      }
      if (result.status === 'delivery_stopped') this.waits.get(callId)?.();
      return result;
    }, check);
  }

  async list(
    sessionId: string,
    offset: number,
    filters: { toolUseId?: string; ghostId?: string; toolName?: string } = {},
  ) {
    if (!this.ready) throw new Error('PLUGIN_CALL_RECOVERY_FAILED');
    await this.ready;
    this.check();
    const rows = await this.db.query<PluginCallRow>(
      `SELECT call_id AS callId, session_id AS sessionId,
      ghost_id AS ghostId, logical_ghost_id AS logicalGhostId, plugin_name AS pluginName, tool_name AS toolName,
      tool_use_id AS toolUseId, status, execution_id AS executionId, error_code AS errorCode,
      created_at AS createdAt, dispatched_at AS dispatchedAt, accepted_at AS acceptedAt,
      settled_at AS settledAt, cancelled_at AS cancelledAt, updated_at AS updatedAt
      FROM plugin_call_records WHERE session_id=? AND (? IS NULL OR tool_use_id=?)
      AND (? IS NULL OR ghost_id=? OR logical_ghost_id=?) AND (? IS NULL OR tool_name=?)
      ORDER BY created_at,call_id LIMIT 101 OFFSET ?`,
      [
        sessionId,
        filters.toolUseId ?? null,
        filters.toolUseId ?? null,
        filters.ghostId ?? null,
        filters.ghostId ?? null,
        filters.ghostId ?? null,
        filters.toolName ?? null,
        filters.toolName ?? null,
        offset,
      ],
    );
    this.check();
    return { records: rows.slice(0, 100), next: rows.length > 100 ? offset + 100 : null };
  }
}
export type Delivery = Awaited<ReturnType<PluginCallRecords['register']>>;
