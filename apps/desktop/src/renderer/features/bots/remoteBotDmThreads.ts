import { useEffect, useState, useSyncExternalStore } from 'react';

import { getDataOwnerGeneration, isDataOwnerGenerationCurrent, subscribeDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import type { Session } from '@/lib/ccAgent.types';

export interface RemoteBotDmThreadProjection {
  id: string;
  role?: string;
  status?: string;
  title?: string;
  threadRoot?: { rootSessionId: string; rootClientId: string };
}

export interface RemoteBotDmThreadProfile {
  id: string;
  name: string;
  avatar: string | null;
  avatarColor: string | null;
  dmThreadsSupported: boolean;
  canonicalSessionId: string | null;
  sessions: RemoteBotDmThreadProjection[];
}

export interface RemoteBotDmThreadEnsureResult {
  ok: boolean;
  sessionId?: string;
  errorCode?: string;
  created?: boolean;
}

export type RemoteBotDmThreadResolveResult =
  | { ok: true; session: Session }
  | { ok: false; kind: 'unavailable' | 'rootUnavailable' | 'failed' };

export function parseRemoteBotDmThreadProfile(raw: unknown): RemoteBotDmThreadProfile | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const row = raw as Record<string, unknown>;
  if (typeof row.id !== 'string' || !row.id) return null;
  const sessions: RemoteBotDmThreadProjection[] = [];
  if (Array.isArray(row.sessions)) {
    for (const entry of row.sessions) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
      const session = entry as Record<string, unknown>;
      if (typeof session.id !== 'string' || !session.id) continue;
      const root = session.threadRoot && typeof session.threadRoot === 'object'
        ? session.threadRoot as Record<string, unknown> : null;
      sessions.push({
        id: session.id,
        ...(typeof session.role === 'string' ? { role: session.role } : {}),
        ...(typeof session.status === 'string' ? { status: session.status } : {}),
        ...(typeof session.title === 'string' && session.title ? { title: session.title } : {}),
        ...(root && typeof root.rootSessionId === 'string' && typeof root.rootClientId === 'string'
          ? { threadRoot: { rootSessionId: root.rootSessionId, rootClientId: root.rootClientId } } : {}),
      });
    }
  }
  return {
    id: row.id,
    name: typeof row.name === 'string' ? row.name : '',
    avatar: typeof row.avatar === 'string' ? row.avatar : null,
    avatarColor: typeof row.avatarColor === 'string' ? row.avatarColor : null,
    dmThreadsSupported: row.dmThreadsSupported === true,
    canonicalSessionId: typeof row.canonicalSessionId === 'string' && row.canonicalSessionId ? row.canonicalSessionId : null,
    sessions,
  };
}

export function useRemoteBotDmThreadProfile(
  deviceId: string | null | undefined,
  botId: string | null | undefined,
  enabled: boolean,
  canonicalSessionId: string | null | undefined,
) {
  const owner = useSyncExternalStore(subscribeDataOwnerGeneration, getDataOwnerGeneration);
  const key = JSON.stringify([owner.dataOwnerId, owner.generation, deviceId ?? null, botId ?? null, canonicalSessionId ?? null, enabled]);
  const [state, setState] = useState<{ key: string; profile: RemoteBotDmThreadProfile | null }>();
  useEffect(() => {
    if (!enabled || !deviceId || !botId) return;
    let cancelled = false;
    const currentOwner = getDataOwnerGeneration();
    void window.electronAPI.deviceLink.invoke(deviceId, 'local-db:bots:get', [botId]).then((raw) => {
      if (cancelled || !isDataOwnerGenerationCurrent(currentOwner)) return;
      setState({ key, profile: parseRemoteBotDmThreadProfile(raw) });
    }).catch(() => {
      if (cancelled || !isDataOwnerGenerationCurrent(currentOwner)) return;
      setState({ key, profile: null });
    });
    return () => { cancelled = true; };
  }, [botId, deviceId, enabled, key]);
  const profile = state?.key === key ? state.profile : undefined;
  const supported = enabled && !!deviceId && !!profile && profile.id === botId
    && profile.dmThreadsSupported && !!canonicalSessionId && profile.canonicalSessionId === canonicalSessionId;
  return { profile, supported };
}

export async function ensureRemoteBotDmThread(
  deviceId: string,
  body: { botId: string; rootSessionId: string; rootClientId: string; title?: string },
): Promise<RemoteBotDmThreadEnsureResult> {
  const value = await window.electronAPI.deviceLink.invoke(deviceId, 'local-db:bots:dm-thread:ensure', [body]);
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { ok: false };
  const row = value as Record<string, unknown>;
  return {
    ok: row.ok === true,
    ...(typeof row.sessionId === 'string' && row.sessionId ? { sessionId: row.sessionId } : {}),
    ...(typeof row.errorCode === 'string' ? { errorCode: row.errorCode } : {}),
    ...(typeof row.created === 'boolean' ? { created: row.created } : {}),
  };
}

export async function readRemoteBotDmThreadSession(deviceId: string, sessionId: string): Promise<Session> {
  const value = await window.electronAPI.deviceLink.invoke(deviceId, 'local-db:sessions:get', [sessionId]);
  const session = value as Session | null;
  if (!session || session.id !== sessionId || session.source !== 'bot' || session.status !== 'active') {
    throw new Error('Invalid remote topic session');
  }
  return session;
}

export function commitRemoteBotDmThreadSession(deviceId: string, deviceName: string | null | undefined, session: Session): void {
  const existing = remoteProjectsStore.getSessionDeviceId(session.id);
  if (existing && existing !== deviceId) throw new Error('Conflicting remote topic owner');
  remoteProjectsStore.pinSessionOrigin(deviceId, session.id);
  remoteProjectsStore.addSessionDetail(deviceId, session);
}

export async function resolveRemoteBotDmThreadSession(input: {
  deviceId: string;
  botId: string;
  rootSessionId: string;
  rootClientId: string;
  title?: string;
  isCurrent: () => boolean;
  knownSessionId?: string | null;
}): Promise<RemoteBotDmThreadResolveResult> {
  let sessionId = input.knownSessionId ?? null;
  let session: Session | null = null;
  if (sessionId) {
    try {
      session = await readRemoteBotDmThreadSession(input.deviceId, sessionId);
    } catch {
      session = null;
      sessionId = null;
    }
  }
  if (!sessionId) {
    if (!input.isCurrent()) return { ok: false, kind: 'failed' };
    let result: RemoteBotDmThreadEnsureResult;
    try {
      result = await ensureRemoteBotDmThread(input.deviceId, {
        botId: input.botId,
        rootSessionId: input.rootSessionId,
        rootClientId: input.rootClientId,
        ...(input.title ? { title: input.title } : {}),
      });
    } catch (error) {
      return { ok: false, kind: isRemoteTopicUnavailable(error) ? 'unavailable' : 'failed' };
    }
    if (!result.ok || !result.sessionId) {
      return { ok: false, kind: result.errorCode === 'ROOT_UNAVAILABLE' ? 'rootUnavailable' : 'failed' };
    }
    if (!input.isCurrent()) return { ok: false, kind: 'failed' };
    sessionId = result.sessionId;
    try {
      session = await readRemoteBotDmThreadSession(input.deviceId, sessionId);
    } catch (error) {
      return { ok: false, kind: isRemoteTopicUnavailable(error) ? 'unavailable' : 'failed' };
    }
  }
  if (!session) return { ok: false, kind: 'failed' };
  return { ok: true, session };
}

function isRemoteTopicUnavailable(error: unknown): boolean {
  const code = extractCode(error);
  if (code === 'UNSUPPORTED_CAPABILITY' || code === 'DEVICE_LINK_CHANNEL_NOT_ALLOWED') return true;
  const text = error instanceof Error ? error.message : String(error ?? '');
  return /\[(?:UNSUPPORTED_CAPABILITY|DEVICE_LINK_CHANNEL_NOT_ALLOWED|CHANNEL_NOT_ALLOWED)\]/.test(text)
    || /no local IPC handler for channel/.test(text);
}

function extractCode(error: unknown): string | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const row = error as { code?: unknown; message?: unknown };
  if (typeof row.code === 'string') return row.code;
  if (typeof row.message === 'string') {
    const match = /\[([A-Z0-9_]+)\]/.exec(row.message);
    if (match) return match[1];
  }
  return undefined;
}
