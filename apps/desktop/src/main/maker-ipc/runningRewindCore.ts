import { createHash } from 'node:crypto';
import { isIpcError } from '../../shared/ipc-errors.js';
import { requireString, throwIpcError } from '../utils/ipcValidate.js';

type LiveSession = {
  instanceId: string;
  getTurnGeneration(): number;
  getProviderInitiatedTurnRevision(): number;
  isTurnRunning(): boolean;
};

type RunningRewindPorts = {
  getSession(id: string): LiveSession | undefined;
  currentDb(): { client: { queryOne<T>(sql: string, params: unknown[]): Promise<T | undefined> } } | null;
};

function expired(): never {
  throwIpcError('PRECONDITION_FAILED', 'Rewind preview expired');
}

async function runningTarget(sessionId: string, clientId: string, ports: RunningRewindPorts) {
  const snapshot = ports.currentDb();
  const session = ports.getSession(sessionId);
  if (!snapshot || !session?.isTurnRunning()) return expired();
  const generation = session.getTurnGeneration();
  const providerRevision = session.getProviderInitiatedTurnRevision();
  const check = () => {
    if (snapshot !== ports.currentDb() || session !== ports.getSession(sessionId)
      || !session.isTurnRunning() || generation !== session.getTurnGeneration()
      || providerRevision !== session.getProviderInitiatedTurnRevision()) expired();
  };
  const row = await snapshot.client.queryOne<{ id: string; batch: number }>(
    `SELECT m.id, CASE WHEN m.agent_meta IS NULL THEN 0
      WHEN json_valid(m.agent_meta) THEN json_extract(m.agent_meta, '$.queuedBatchHeadClientId') IS NOT NULL
      ELSE 1 END AS batch
     FROM messages m JOIN sessions s ON s.id = m.session_id
     WHERE m.session_id = ? AND m.client_id = ? AND m.role = 'user' AND m.rewind_at IS NULL
       AND s.status = 'active' AND (s.cleared_at IS NULL OR m.created_at > s.cleared_at) LIMIT 1`,
    [sessionId, clientId],
  );
  check();
  if (!row) return expired();
  const turn = row.batch ? null : createHash('sha256')
    .update(JSON.stringify([session.instanceId, generation, providerRevision, sessionId, clientId, row.id]))
    .digest('hex');
  return { turn, check };
}

export async function previewRunningRewind(
  error: unknown, options: unknown, sessionId: string, clientId: string, ports: RunningRewindPorts,
) {
  if (!isIpcError(error) || error.code !== 'SESSION_RUNNING' ||
    !options || typeof options !== 'object' || !('runningConfirmation' in options) || options.runningConfirmation !== 1) {
    throw error;
  }
  const { turn } = await runningTarget(sessionId, clientId, ports);
  return { canRewind: false, code: 'SESSION_RUNNING', runningTurn: turn };
}

export async function bindRewindTarget(
  sessionId: string, target: unknown, options: unknown, ports: RunningRewindPorts,
) {
  if (!target || typeof target !== 'object') return { clientId: requireString(target, 'clientId') };
  if (!('clientId' in target) || !('runningTurn' in target) || !options || typeof options !== 'object'
    || !('stopIfRunning' in options) || options.stopIfRunning !== true
    || !('allowFileRestore' in options) || options.allowFileRestore !== false) return expired();
  const clientId = requireString(target.clientId, 'clientId');
  const { turn, check } = await runningTarget(sessionId, clientId, ports);
  if (!turn || turn !== target.runningTurn) return expired();
  return { clientId, check };
}
