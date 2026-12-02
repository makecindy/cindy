import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { normalizeBotModelRoute, type BotModelRoute } from '../../shared/botModelChain.js';
import { ownerScopedUserDataPath } from '../appSessionState.js';
import { isGroupCindyTask } from './groupCollaborationSkill.js';
import { atomicWriteFileSync, readAtomicFileSync } from '../utils/atomicWriteFile.js';

function selectionPath(sessionId: string) {
  return ownerScopedUserDataPath('group-cindy-models', createHash('sha256').update(sessionId).digest('hex') + '.json');
}

/** Missing file identifies an upgraded task. Null opts into following Cindy; a route records a manual pick. */
export function readGroupCindyTaskSelection(sessionId: string): BotModelRoute | null | undefined {
  const raw = readAtomicFileSync(selectionPath(sessionId));
  if (!raw) return undefined;
  const stored = JSON.parse(raw) as { manual?: unknown };
  return normalizeBotModelRoute(stored.manual);
}

export function writeGroupCindyTaskSelection(sessionId: string, manual: BotModelRoute | null) {
  const target = selectionPath(sessionId);
  mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  atomicWriteFileSync(target, JSON.stringify({ manual }));
}

export async function rememberManualGroupCindyRoute(sessionId: string, read: () => Promise<{
  agentKind?: string | null; model?: string | null; providerId?: string | null;
  agentDeviceId?: string | null; effort?: string | null; fastMode?: unknown;
} | null | undefined>) {
  if (!isGroupCindyTask(sessionId)) return;
  const target = selectionPath(sessionId);
  const row = await read();
  if (!row?.model || selectionPath(sessionId) !== target) return;
  const route = normalizeBotModelRoute({ harness: row.agentKind === 'cc' ? 'claude' : row.agentKind,
    providerId: row.providerId, model: row.model, effort: row.effort, fastMode: row.fastMode,
    agentDeviceId: row.agentDeviceId });
  if (route) writeGroupCindyTaskSelection(sessionId, route);
}
