import { eq } from 'drizzle-orm';

import {
  getMirrorCache,
  MAX_CACHED_TEXT_CHARS,
} from '../device-link/mirrorCacheStore.js';
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../appSessionState.js';
import { listSubagentRuns } from '../localDb/subagentRuns.js';
import { getCurrentDbClientSnapshot, getDbClient } from '../localDb/client/current.js';
import { botSessionLinks, sessions } from '../localDb/schema.js';
import type { RsbWindowContext } from '../../shared/rightSidebarWindow.js';

export function contextFromLocalSessionRow(row: {
  id: string;
  workingDir: string | null;
  remoteHostId: string | null;
  agentKind: string;
  botId?: string | null;
  botRole?: string | null;
}): RsbWindowContext {
  return {
    sessionId: row.id,
    workdir: row.workingDir ?? null,
    remoteHostId: row.remoteHostId ?? null,
    deviceLinkDeviceId: null,
    available: true,
    subagentsAvailable: row.agentKind === 'pi' && !row.remoteHostId,
    ...(row.botId ? { botOwner: { botId: row.botId, canonical: row.botRole === 'canonical' } } : {}),
  };
}

function workdirFromDeviceLinkMirror(session: Record<string, unknown>): string | null {
  const raw =
    typeof session.workingDir === 'string'
      ? session.workingDir
      : typeof session.worktreePath === 'string'
        ? session.worktreePath
        : null;
  if (!raw || raw.length >= MAX_CACHED_TEXT_CHARS) return null;
  return raw;
}

export function contextFromDeviceLinkMirror(
  deviceId: string,
  session: Record<string, unknown>,
): RsbWindowContext | null {
  const sessionId = typeof session.id === 'string' ? session.id : '';
  if (!deviceId || !sessionId) return null;
  const workdir = workdirFromDeviceLinkMirror(session);
  return {
    sessionId,
    workdir,
    remoteHostId: null,
    deviceLinkDeviceId: deviceId,
    available: true,
    subagentsAvailable: false,
  };
}

export async function resolveRsbHostContextFromSession(
  sessionId: string,
): Promise<RsbWindowContext | null> {
  if (!sessionId || isAppSessionBoundaryPending()) return null;
  const snapshot = getCurrentDbClientSnapshot();
  const owner = activeOwnerScopeKey();
  const current = () => !isAppSessionBoundaryPending()
    && activeOwnerScopeKey() === owner && getCurrentDbClientSnapshot() === snapshot;
  let row: Awaited<ReturnType<typeof readLocalSessionRow>>;
  try {
    row = await readLocalSessionRow(sessionId);
  } catch (error) {
    if (!current()) return null;
    const mirrored = await readDeviceLinkMirrorContext(sessionId);
    if (!current()) return null;
    if (mirrored) return mirrored;
    throw error;
  }
  if (!current()) return null;
  if (row) {
    const context = contextFromLocalSessionRow(row);
    if (row.agentKind !== 'acp' || row.remoteHostId) return context;
    const page = await listSubagentRuns(sessionId, { providers: ['acp'], limit: 1 });
    return current() ? { ...context, subagentsAvailable: Boolean(page?.runs.length) } : null;
  }
  const mirrored = await readDeviceLinkMirrorContext(sessionId);
  return current() ? mirrored : null;
}

async function readLocalSessionRow(sessionId: string) {
  const rows = await getDbClient()
    .drizzle.select({
      id: sessions.id,
      workingDir: sessions.workingDir,
      remoteHostId: sessions.remoteHostId,
      agentKind: sessions.agentKind,
      status: sessions.status,
      botId: botSessionLinks.botId,
      botRole: botSessionLinks.role,
    })
    .from(sessions)
    .leftJoin(botSessionLinks, eq(botSessionLinks.sessionId, sessions.id))
    .where(eq(sessions.id, sessionId))
    .limit(1);
  const row = rows[0];
  return row && row.status !== 'deleted' ? row : null;
}

async function readDeviceLinkMirrorContext(sessionId: string): Promise<RsbWindowContext | null> {
  try {
    const devices = await getMirrorCache().readSessionList();
    for (const device of devices) {
      const session = device.sessions.find((item) => item.id === sessionId);
      if (!session) continue;
      return contextFromDeviceLinkMirror(device.deviceId, session);
    }
  } catch {
    return null;
  }
  return null;
}
