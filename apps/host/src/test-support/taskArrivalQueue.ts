import type Database from 'better-sqlite3';
import type { SessionControlAdmission } from '../agent/session-control-admission.js';
import { createInputQueue } from '../agent/input-queue.mjs';
import { getSessionRowSnapshotStrict } from '../../../desktop/src/main/localDb/sessionDispatchSnapshot.js';
import { getPersistedInputClientIds, loadAgentInputQueueSnapshotState, saveAgentInputQueueSnapshot } from '../../../desktop/src/main/localDb/agentInputQueueSnapshots.js';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { createHostMessageStore } from '../message-store.js';
import { createFakeMaker } from './input-queue-maker.mjs';

export function createArrivalQueue(
  raw: Database.Database, sent: string[], sessionControlAdmission?: SessionControlAdmission,
  hooks: {
    beforeGoalStop?: (id: string) => Promise<unknown> | undefined;
    loadQueueSnapshot?: typeof loadAgentInputQueueSnapshotState;
  } = {},
) {
  raw.exec('CREATE TABLE IF NOT EXISTS bot_session_links(session_id TEXT, bot_id TEXT, role TEXT, route_key TEXT)');
  const maker = createFakeMaker();
  maker.onSent((id: string) => { sent.push(maker.getSession(id)!.sent.at(-1)); });
  const store = createHostMessageStore({ getOwner: getCurrentDbClientSnapshot, publish() {}, commitMediaRefs: async () => null });
  const { loadQueueSnapshot, ...restHooks } = hooks;
  const queue = createInputQueue({
    ...restHooks,
    sessionControlAdmission, getMaker: () => maker, hub: { publish() {} }, sent() {},
    readSession: getSessionRowSnapshotStrict, persistMessage: store,
    admitLocalRoute: async () => {}, readAuthorizationHistory: async () => [],
    loadQueueSnapshot: loadQueueSnapshot ?? loadAgentInputQueueSnapshotState, persistQueueSnapshot: saveAgentInputQueueSnapshot,
    getPersistedClientIds: getPersistedInputClientIds,
  });
  return Object.assign(queue, { maker });
}
