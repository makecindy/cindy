import { getCurrentDbClientSnapshot, type CurrentDbClientSnapshot } from '../localDb/client/current.js';
import { PluginCallRecords } from './pluginCallRecordsCore.js';

const stores = new WeakMap<CurrentDbClientSnapshot, {
  generation?: AbortSignal;
  service: PluginCallRecords;
}>();

export function initializeCallStore(recoveryGuard?: () => void, generation?: AbortSignal) {
  const db = getCurrentDbClientSnapshot();
  if (!db) return;
  const cached = stores.get(db);
  if (cached && cached.generation === generation) return;
  const service = new PluginCallRecords(db.client, () => {
    if (getCurrentDbClientSnapshot() !== db) throw new Error('OWNER_CHANGED');
  }, recoveryGuard);
  stores.set(db, { generation, service });
}

export function currentCallStore() {
  const db = getCurrentDbClientSnapshot();
  const service = db && stores.get(db)?.service;
  if (!service) throw new Error('CALL_STORE_UNAVAILABLE');
  return service;
}

export async function callRecordsRequest(stop: boolean, input: unknown, check: () => void) {
  const data = input as Record<string, unknown>;
  const sessionId = data?.sessionId;
  const db = getCurrentDbClientSnapshot();
  if (!db || typeof sessionId !== 'string' || !sessionId.trim() || sessionId.length > 256)
    throw new Error('INVALID_PARAMS');
  check();
  const session = await db.client.queryOne(
    "SELECT id FROM sessions WHERE id=? AND status!='deleted' AND remote_host_id IS NULL",
    [sessionId],
  );
  check();
  if (!session || db !== getCurrentDbClientSnapshot()) throw new Error('TASK_UNAVAILABLE');
  const service = currentCallStore();
  if (stop) {
    if (typeof data.callId !== 'string' || !data.callId || data.callId.length > 128)
      throw new Error('INVALID_PARAMS');
    const row = await service.stop({ sessionId, callId: data.callId }, check);
    check();
    if (!row.status) throw new Error('CALL_UNAVAILABLE');
    return { status: row.status };
  }
  const offset = data.offset ?? 0;
  if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0)
    throw new Error('INVALID_PARAMS');
  const filters: { toolUseId?: string; ghostId?: string; toolName?: string } = {};
  for (const key of ['toolUseId', 'ghostId', 'toolName'] as const) {
    const value = data[key];
    if (value === undefined) continue;
    if (typeof value !== 'string' || !value || value.length > 512) throw new Error('INVALID_PARAMS');
    filters[key] = value;
  }
  const result = await service.list(sessionId, offset, filters);
  check();
  return result;
}
