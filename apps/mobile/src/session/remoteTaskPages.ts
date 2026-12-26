import { sessionMatchesProjectDir } from '@cindy/maker-shared/mobile-home';
import type { RemoteInvoke } from '@/device-link/mobileMakerTransport';
import { isTeammateTask } from './teammateTaskSource';
import type { RemoteSession } from './types';

type Status = 'active' | 'archived' | 'all';
type Cursor = { id: string; updatedAt: number };

export interface RemoteTaskPages {
  filter: Status;
  cursors: { status: Status; before: Cursor }[];
  legacy: boolean;
  expandedAt?: number;
}

const MAX_BATCHES_PER_TAP = 5;

function readPage(result: unknown, previous?: Cursor) {
  const page = result as { sessions?: RemoteSession[]; nextCursor?: Cursor | null } | null;
  if (!Array.isArray(page?.sessions)) throw new Error('Invalid remote task page');
  const cursor = page.nextCursor;
  if (cursor !== null && (
    !cursor || typeof cursor.id !== 'string' || !cursor.id || !Number.isSafeInteger(cursor.updatedAt)
    || cursor.updatedAt < 0 || !page.sessions.some(row => row.id === cursor.id)
    || (previous && (cursor.updatedAt > previous.updatedAt
      || (cursor.updatedAt === previous.updatedAt && cursor.id >= previous.id)))
  )) throw new Error('Invalid remote task cursor');
  return { sessions: page.sessions, cursor };
}

export function firstRemoteTaskPage(result: unknown, status: Status, pages: RemoteTaskPages, limit: number): RemoteSession[] {
  if (Array.isArray(result)) {
    if (result.length >= limit) pages.legacy = true;
    return result;
  }
  const { sessions, cursor } = readPage(result);
  if (cursor) pages.cursors.push({ status, before: cursor });
  return sessions;
}

export async function readEarlierTaskPages(input: {
  deviceId: string;
  invoke: RemoteInvoke;
  pages: RemoteTaskPages;
  current(): boolean;
  projectWorkingDir?: string;
  limit: number;
}) {
  const { deviceId, invoke, pages, current, projectWorkingDir, limit } = input;
  const sessions: RemoteSession[] = [];
  let cursors = pages.cursors;
  let legacy = pages.legacy;
  for (let batch = 0; batch < MAX_BATCHES_PER_TAP && cursors.length; batch++) {
    const next: RemoteTaskPages['cursors'] = [];
    for (const { status, before } of cursors) {
      if (!current()) return null;
      const result = await invoke(deviceId, 'local-db:sessions:list', [
        limit, status, { taskPage: true, fresh: true, before },
      ]);
      if (!current()) return null;
      if (Array.isArray(result)) {
        legacy = true;
        continue;
      }
      const page = readPage(result, before);
      if (page.cursor) next.push({ status, before: page.cursor });
      sessions.push(...page.sessions.filter(row => row.source !== 'bot' || isTeammateTask(row)));
    }
    cursors = next;
    if (sessions.some(row => !projectWorkingDir || sessionMatchesProjectDir(row, projectWorkingDir))) break;
  }
  return { sessions, pages: { filter: pages.filter, cursors, legacy, expandedAt: Date.now() } };
}
