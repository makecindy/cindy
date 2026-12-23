import type { ModelGroupRouteNote } from '../../shared/modelGroups.js';
import { createLogger } from '../logger.js';

const log = createLogger('model-groups:route-note');

export interface ModelGroupRouteNotePorts {
  sessionExists(sessionId: string): Promise<boolean>;
  firstUserMessageAt(sessionId: string): Promise<number | null>;
  createNote(sessionId: string, row: { clientId: string; createdAt?: number; note: ModelGroupRouteNote }): Promise<void>;
  sleep(ms: number): Promise<void>;
}

const WAIT_ATTEMPTS = 40;
const WAIT_STEP_MS = 250;

export function modelGroupRouteNoteClientId(sessionId: string): string {
  return `model-group-route:${sessionId}`;
}

export async function acceptModelGroupRouteNote(
  ports: ModelGroupRouteNotePorts,
  sessionId: string,
  note: ModelGroupRouteNote,
  isCurrent: () => boolean,
): Promise<boolean> {
  if (!isCurrent() || !(await ports.sessionExists(sessionId))) return false;
  void (async () => {
    let createdAt: number | undefined;
    for (let attempt = 0; attempt < WAIT_ATTEMPTS && createdAt === undefined; attempt += 1) {
      if (!isCurrent()) return;
      const userAt = await ports.firstUserMessageAt(sessionId).catch(() => null);
      if (userAt !== null && Number.isFinite(userAt)) createdAt = userAt + 1;
      else await ports.sleep(WAIT_STEP_MS);
    }
    if (!isCurrent()) return;
    await ports.createNote(sessionId, {
      clientId: modelGroupRouteNoteClientId(sessionId),
      ...(createdAt !== undefined ? { createdAt } : {}),
      note,
    });
  })().catch((err: unknown) => log.warn('model group route note failed', {
    sessionId,
    err: err instanceof Error ? err.message : String(err),
  }));
  return true;
}
