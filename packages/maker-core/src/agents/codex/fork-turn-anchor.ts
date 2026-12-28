import type { ActiveNativeTurn } from '../../types/capabilities.js';
import { Method, type ThreadTurnsListParams, type ThreadTurnsListResponse } from './app-server/protocol.js';

export async function resolveForkTurnAnchor(
  request: (method: string, params: ThreadTurnsListParams) => Promise<ThreadTurnsListResponse>,
  threadId: string,
  forkAtTimestampMs?: number,
): Promise<string> {
  if (forkAtTimestampMs === undefined) {
    throw new Error('Codex fork requires an unambiguous native anchor or event timestamp');
  }
  if (!Number.isFinite(forkAtTimestampMs) || forkAtTimestampMs <= 0) {
    throw new Error('Codex fork event timestamp is invalid');
  }
  let cursor: string | undefined;
  const seenCursors = new Set<string>();
  const seenTurns = new Set<string>();
  for (let page = 0; page < 100; page += 1) {
    const response = await request(Method.ThreadTurnsList, {
      threadId, ...(cursor ? { cursor } : {}),
      limit: 100,
      sortDirection: 'desc', itemsView: 'notLoaded',
    });
    if (!Array.isArray(response.data) || response.data.length === 0) break;
    for (const turn of response.data) {
      if (!turn.id || seenTurns.has(turn.id) || !['completed', 'failed', 'interrupted'].includes(turn.status)) {
        throw new Error('Codex fork requires a stable terminal turn history');
      }
      seenTurns.add(turn.id);
      if (typeof turn.startedAt !== 'number' || !Number.isFinite(turn.startedAt)) {
        throw new Error('Codex fork native turn timestamp is unavailable');
      }
      const eventSecond = Math.floor(forkAtTimestampMs / 1000);
      if (turn.startedAt === eventSecond) {
        throw new Error('Codex fork event overlaps an ambiguous native turn boundary');
      }
      if (turn.startedAt < eventSecond) return turn.id;
    }
    if (!response.nextCursor) break;
    if (seenCursors.has(response.nextCursor)) break;
    seenCursors.add(response.nextCursor);
    cursor = response.nextCursor;
  }
  throw new Error('Codex fork turn boundary is unavailable in native history');
}

export async function listCodexTerminalTurns(
  request: (method: string, params: ThreadTurnsListParams) => Promise<ThreadTurnsListResponse>,
  threadId: string,
): Promise<ActiveNativeTurn[]> {
  let cursor: string | undefined;
  const seenCursors = new Set<string>();
  const seenTurns = new Set<string>();
  const turns: ActiveNativeTurn[] = [];
  for (let page = 0; page < 100; page += 1) {
    const response = await request(Method.ThreadTurnsList, {
      threadId,
      ...(cursor ? { cursor } : {}),
      limit: 100,
      sortDirection: 'desc',
      itemsView: 'notLoaded',
    });
    if (!Array.isArray(response.data)) {
      throw new Error('Codex turn history response is invalid');
    }
    for (const turn of response.data) {
      if (!turn.id || seenTurns.has(turn.id) || !['completed', 'failed', 'interrupted'].includes(turn.status)) {
        throw new Error('Codex active turn probe requires a stable terminal turn history');
      }
      seenTurns.add(turn.id);
      turns.push({ id: turn.id, startedAt: turn.startedAt ?? null });
    }
    if (!response.nextCursor) {
      return turns.reverse();
    }
    if (seenCursors.has(response.nextCursor)) {
      throw new Error('Codex turn history pagination did not converge');
    }
    seenCursors.add(response.nextCursor);
    cursor = response.nextCursor;
  }
  throw new Error('Codex turn history pagination exceeded limit');
}

export async function listCodexTerminalTurnIds(
  request: (method: string, params: ThreadTurnsListParams) => Promise<ThreadTurnsListResponse>,
  threadId: string,
): Promise<string[]> {
  const turns = await listCodexTerminalTurns(request, threadId);
  return turns.map((turn) => turn.id);
}
