import { useCallback, useEffect, useRef, useState } from 'react';
import type { HostConnectionApi, HostConnectionState } from '@cindy/maker-shared/host-event-stream';

import { getDataOwnerGeneration } from '../contexts/dataOwnerGeneration';
import { sessionCreateIntent } from './sessionCreateIntent';

let createOnHost: ReturnType<typeof sessionCreateIntent<SessionInfo>> | undefined;

let attachment: HostConnectionState | undefined;
let observedHost: HostConnectionApi | undefined;
let unsubscribeHost: (() => void) | undefined;

function captureCreationValidity() {
  const startedOn = attachment;
  const owner = getDataOwnerGeneration();
  return () => attachment === startedOn && getDataOwnerGeneration() === owner;
}

function hostCreateIntent() {
  return createOnHost ??= sessionCreateIntent<SessionInfo>({
    storage: window.sessionStorage,
    scope: () => JSON.stringify([attachment?.instanceId, getDataOwnerGeneration()]),
    captureValidity: captureCreationValidity,
    newId: () => crypto.randomUUID(),
    workspaceKind: directory => window.electronAPI.maker.resolveWorkspaceKind(directory),
    digest: async value => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))),
      byte => byte.toString(16).padStart(2, '0')).join(''),
  });
}

interface MakerEvent {
  type: string;
  data: unknown;
  source?: string;
}

interface SessionInfo {
  sessionId: string;
  agentKind: 'claude-code' | 'codex' | 'pi';
  workDir: string;
  capabilities: unknown;
}

interface CreateSessionParams {
  agentKind: 'claude-code' | 'codex' | 'pi';
  workingDir: string;
  model: string;
  effort?: 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra' | 'persistent';
  fastMode?: boolean | 'ultrafast';
  permissionMode?: 'ask' | 'auto' | 'bypassPermissions' | 'acceptEdits' | 'plan' | 'default';
  systemPrompt?: string;
  displayReasoning?: 'off' | 'summarized' | 'full';
}

type MakerSendResult = { accepted: boolean };

export interface UseMakerSession {
  session: SessionInfo | null;
  events: Array<{ id: number; sessionId: string; event: MakerEvent }>;
  status: string;
  error: string | null;
  isReady: boolean;
  createSession: (params: CreateSessionParams) => Promise<SessionInfo>;
  send: (text: string, attachments?: Array<{ type: 'image' | 'file'; path: string; mimeType?: string }>) => Promise<MakerSendResult>;
  abort: () => Promise<void>;
  close: () => Promise<void>;
  clearEvents: () => void;
}

interface MakerApi {
  createSession: (opts: CreateSessionParams & { title?: string; workspaceKind?: 'project' | 'dialogue'; id?: string; intentStartedAt?: number; intentScope?: { instance?: string; dataOwnerId: string | null; ownerGeneration: number } }) => Promise<SessionInfo>;
  send: (sid: string, message: { type: 'user'; content: unknown }) => Promise<MakerSendResult>;
  abortSession: (sid: string) => Promise<void>;
  closeSession: (sid: string) => Promise<void>;
  onEvent: (cb: (data: unknown) => void) => () => void;
  onStatusChanged: (cb: (data: unknown) => void) => () => void;
  onInteractionRequest: (cb: (data: unknown) => void) => () => void;
  onInteractionDismissed: (cb: (data: unknown) => void) => () => void;
  resolveInteraction: (
    requestId: string,
    decision: Record<string, unknown>,
  ) => Promise<void>;
}

function getMakerApi(): MakerApi | null {
  const api = (window as unknown as { electronAPI?: { maker?: MakerApi } }).electronAPI?.maker;
  return api ?? null;
}

export function useMakerSession(): UseMakerSession {
  const [session, setSession] = useState<SessionInfo | null>(null);
  const [events, setEvents] = useState<Array<{ id: number; sessionId: string; event: MakerEvent }>>([]);
  const [status, setStatus] = useState('idle');
  const [error, setError] = useState<string | null>(null);
  const eventIdRef = useRef(0);
  const sessionIdRef = useRef<string | null>(null);
  const latestCreation = useRef(0);

  const api = getMakerApi();
  const isReady = api !== null;

  useEffect(() => {
    const host = window.electronAPI.hostClientMode ? window.electronAPI.hostConnection : undefined;
    if (host === observedHost) return;
    unsubscribeHost?.();
    observedHost = host;
    attachment = undefined;
    unsubscribeHost = host?.onStateChanged(state => {
      const next = state.status === 'connected' ? state : undefined;
      if (next?.instanceId !== attachment?.instanceId || next?.connection !== attachment?.connection) attachment = next;
    });
  }, []);

  useEffect(() => {
    if (!api) return;
    const off = api.onEvent((data: unknown) => {
      const payload = data as { sessionId: string; event: MakerEvent };
      if (sessionIdRef.current && payload.sessionId !== sessionIdRef.current) return;
      eventIdRef.current += 1;
      setEvents((prev) => [...prev, { id: eventIdRef.current, ...payload }]);
    });
    return off;
  }, [api]);

  useEffect(() => {
    if (!api) return;
    const off = api.onStatusChanged((data: unknown) => {
      const payload = data as { sessionId: string; status: string };
      if (sessionIdRef.current && payload.sessionId !== sessionIdRef.current) return;
      setStatus(payload.status);
    });
    return off;
  }, [api]);

  useEffect(() => {
    if (!api) return;
    const off = api.onInteractionRequest((data: unknown) => {
      const payload = data as { sessionId: string; request: { requestId: string; kind?: string } };
      if (sessionIdRef.current && payload.sessionId !== sessionIdRef.current) return;
      const kind = payload.request.kind ?? 'permission';
      const decision = kind === 'ask_user_question'
        ? { kind: 'ask_user_question', answers: {} }
        : { kind, behavior: 'deny', reason: 'maker-experimental: interactive UI not wired' };
      void api.resolveInteraction(payload.request.requestId, decision);
    });
    return off;
  }, [api]);

  const createSession = useCallback(async (params: CreateSessionParams) => {
    if (!api) throw new Error('window.electronAPI.maker not available');
    const sequence = ++latestCreation.current;
    const isValid = window.electronAPI.hostClientMode ? captureCreationValidity() : () => true;
    setError(null);
    setEvents([]);
    eventIdRef.current = 0;
    const owner = getDataOwnerGeneration();
    try {
      const opts = { ...params, title: 'Maker Experimental' };
      const instance = attachment?.instanceId;
      if (window.electronAPI.hostClientMode && (!owner.dataOwnerId || !instance))
        throw new Error('[PRECONDITION_FAILED] Host session is not ready');
      const intentScope = { instance, dataOwnerId: owner.dataOwnerId, ownerGeneration: owner.generation };
      const info = window.electronAPI.hostClientMode
        ? await hostCreateIntent()(opts, (id, intentStartedAt, workspaceKind) => api.createSession({ ...opts, id, intentStartedAt, workspaceKind, intentScope }))
        : await api.createSession(opts);
      if (!isValid()) throw new Error('[OWNER_CHANGED] Task creation scope changed');
      if (latestCreation.current === sequence) {
        sessionIdRef.current = info.sessionId;
        setSession(info);
        setStatus('active');
      }
      return info;
    } catch (e) {
      if (latestCreation.current === sequence && isValid()) setError(String(e));
      throw e;
    }
  }, [api]);

  const send = useCallback(async (
    text: string,
    attachments?: Array<{ type: 'image' | 'file'; path: string; mimeType?: string }>,
  ) => {
    if (!api) throw new Error('maker api not available');
    if (!sessionIdRef.current) throw new Error('no active session');
    const content = attachments && attachments.length > 0
      ? [
          { type: 'text', text },
          ...attachments.map((a) => ({ type: a.type, path: a.path, mimeType: a.mimeType })),
        ]
      : text;
    const result = await api.send(sessionIdRef.current, { type: 'user', content });
    return result;
  }, [api]);

  const abort = useCallback(async () => {
    if (!api || !sessionIdRef.current) return;
    await api.abortSession(sessionIdRef.current);
  }, [api]);

  const close = useCallback(async () => {
    if (!api || !sessionIdRef.current) return;
    await api.closeSession(sessionIdRef.current);
    sessionIdRef.current = null;
    setSession(null);
    setStatus('closed');
  }, [api]);

  const clearEvents = useCallback(() => {
    setEvents([]);
    eventIdRef.current = 0;
  }, []);

  return {
    session,
    events,
    status,
    error,
    isReady,
    createSession,
    send,
    abort,
    close,
    clearEvents,
  };
}
