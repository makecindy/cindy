import type Database from 'better-sqlite3';
import type { PluginTaskReceipt } from '../../../../desktop/src/main/maker-ipc/pluginTaskService.js';
import { getCurrentDbClientSnapshot, type CurrentDbClientSnapshot } from '../../../../desktop/src/main/localDb/client/current.js';

function deny(): never {
  throw new Error('[PERMISSION_DENIED] Unstarted plugin task changed');
}

function read(db: Database.Database, receipt: PluginTaskReceipt, created: number) {
  const row = db.prepare(`SELECT s.rowid AS sessionRow, p.rowid AS receiptRow, s.updated_at AS revision,
      s.permission_mode AS mode, s.agent_kind, s.provider_id, s.model, s.effort, s.fast_mode, s.working_dir,
      s.workspace_kind, s.project_dir, s.extra_dirs, s.writable_dirs, s.pending_model_choice
    FROM sessions s JOIN plugin_task_requests p ON p.id = s.id
    WHERE s.id = ? AND s.created_at = ? AND s.source = 'plugin' AND s.status = 'active'
      AND s.remote_host_id IS NULL AND s.agent_device_id IS NULL AND s.orca_role IS NULL
      AND s.hidden_at IS NULL AND s.cleared_at IS NULL AND s.plan_mode_enabled = 0
      AND s.active_turn_started_at IS NULL AND s.last_turn_ended_at IS NULL
      AND s.scheduled_model_baseline IS NULL AND s.sdk_session_id IS NULL
      AND p.plugin_id = ? AND p.operation = 'create' AND p.target_id = '' AND p.request_key = ?
      AND p.revision = ? AND p.created_at = ? AND p.fingerprint = ? AND p.payload = ?
      AND NOT EXISTS (SELECT 1 FROM messages WHERE session_id = s.id)
      AND NOT EXISTS (SELECT 1 FROM plugin_task_requests WHERE target_id = s.id AND operation = 'send')
      AND NOT EXISTS (SELECT 1 FROM bot_session_links WHERE session_id = s.id)`).get(
    receipt.id, created, receipt.pluginId, receipt.requestKey, receipt.revision, receipt.createdAt,
    receipt.fingerprint, receipt.payload);
  if (!row || typeof row !== 'object' || !('revision' in row) || !Number.isSafeInteger(row.revision) ||
      !('mode' in row) || typeof row.mode !== 'string') deny();
  const { revision, mode, ...identity } = row;
  return { revision, mode, identity: JSON.stringify(identity) };
}

interface ColdTaskLifetime {
  isLive(id: string): boolean;
  watchStart(id: string, invalidate: () => void): () => void;
}

export function captureColdPluginTask(snapshot: CurrentDbClientSnapshot, source: PluginTaskReceipt,
  created: number, activity: ColdTaskLifetime) {
  const receipt = Object.freeze({ ...source });
  if (receipt.operation !== 'create' || receipt.targetId !== '' || !receipt.id || !receipt.pluginId ||
      !receipt.requestKey || !Number.isSafeInteger(created) || activity.isLive(receipt.id)) deny();
  const payload: unknown = JSON.parse(receipt.payload);
  if (!payload || typeof payload !== 'object' || Array.isArray(payload) ||
      ('ownershipRevoked' in payload && payload.ownershipRevoked !== false)) deny();
  const { client } = snapshot;
  function database<T>(fn: (db: Database.Database) => T) {
    if (getCurrentDbClientSnapshot() !== snapshot || !client.withMemberDatabase) deny();
    return client.withMemberDatabase(fn);
  }
  const { handle, initial } = database(db => ({ handle: new WeakRef(db), initial: read(db, receipt, created) }));
  if (initial.revision !== created) deny();
  let invalid = false;
  let release: (() => void) | undefined;
  const ended = new AbortController();
  function retire() {
    ended.abort();
    const finish = release;
    release = undefined;
    finish?.();
  }
  function invalidate() {
    invalid = true;
    retire();
  }
  function inspect(db: Database.Database) {
    if (invalid || activity.isLive(receipt.id) || getCurrentDbClientSnapshot() !== snapshot || db !== handle.deref()) deny();
    const state = read(db, receipt, created);
    if (state.identity !== initial.identity) deny();
    return state;
  }
  function assertCurrent() {
    try {
      database(db => {
        const state = inspect(db);
        if (state.mode !== initial.mode ||
            state.revision !== initial.revision) deny();
      });
    } catch {
      invalidate();
      deny();
    }
  }
  release = activity.watchStart(receipt.id, invalidate);
  assertCurrent();
  return { receipt, invalidate, assertCurrent, inspect, retire, ended: ended.signal };
}

export type ColdPluginTask = ReturnType<typeof captureColdPluginTask>;
