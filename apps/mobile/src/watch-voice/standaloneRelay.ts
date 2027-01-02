import {
  DL_VOICE_CALL_CHANNEL,
  DL_VOICE_CALL_EVENT_CHANNEL,
  PROTOCOL_VERSION,
  type Envelope,
  type InvokeResultPayload,
  type PushPayload,
  type RemoteVoiceCallPushPayload,
  type RemoteVoiceCallRequest,
} from '@cindy/device-link';
import {
  WATCH_VOICE_MAX_SESSIONS,
  type WatchApprovalDecision,
  type WatchApprovalItem,
  type WatchApprovalOutcome,
  type WatchSessionSummary,
  type WatchStandaloneAuthBundle,
  type WatchStandaloneAuthStatus,
  type WatchVoiceSelection,
  type WatchVoiceProtocol,
  type WatchVoiceSettingsSnapshot,
} from './protocol';
import { condenseWatchConclusion } from './taskProjections';
import { buildAuthoritativeWatchApprovalDecision, projectWatchApprovalItem } from './projections';
import type { PendingInteractionLike } from '@cindy/maker-shared/interaction';

export const WATCH_STANDALONE_EXPIRY_SKEW_MS = 30_000;
export const WATCH_STANDALONE_REFRESH_WINDOW_MS = 15 * 60 * 1_000;

export interface WatchStandaloneAuthStorage {
  load(): WatchStandaloneAuthBundle | null;
  save(bundle: WatchStandaloneAuthBundle): void;
  clear(): void;
}

export class MemoryWatchStandaloneAuthStorage implements WatchStandaloneAuthStorage {
  private bundle: WatchStandaloneAuthBundle | null = null;
  load(): WatchStandaloneAuthBundle | null {
    return this.bundle;
  }
  save(bundle: WatchStandaloneAuthBundle): void {
    this.bundle = bundle;
  }
  clear(): void {
    this.bundle = null;
  }
}

function validCredential(bundle: WatchStandaloneAuthBundle, now: number): boolean {
  if (bundle.version !== 1 || bundle.authScheme !== 'Bearer' || typeof bundle.accountId !== 'string' || !bundle.accountId.trim()
    || !['cn', 'global', 'dev'].includes(bundle.realm)
    || typeof bundle.accessToken !== 'string' || !/^[\x21-\x7e]+$/.test(bundle.accessToken)
    || !Array.isArray(bundle.knownHosts) || !Array.isArray(bundle.companions)
    || !Number.isSafeInteger(bundle.issuedAtMs) || bundle.issuedAtMs < 0 || bundle.issuedAtMs - now > 300_000
    || !Number.isSafeInteger(bundle.expiresAtMs) || bundle.expiresAtMs <= bundle.issuedAtMs
    || bundle.expiresAtMs - now <= WATCH_STANDALONE_EXPIRY_SKEW_MS) return false;
  try {
    const url = new URL(bundle.relayWsUrl);
    return url.protocol === 'wss:' && !!url.hostname && !url.username && !url.password
      && !url.search && !url.hash && url.pathname.endsWith('/api/device-link/ws');
  } catch {
    return false;
  }
}

export class WatchStandaloneAuthManager {
  private readonly listeners = new Set<() => void>();
  private revokedThrough = -1;

  constructor(
    private readonly storage: WatchStandaloneAuthStorage = new MemoryWatchStandaloneAuthStorage(),
    private readonly now: () => number = Date.now,
  ) {}

  store(bundle: WatchStandaloneAuthBundle): void {
    const previous = this.storage.load();
    if (bundle.issuedAtMs <= this.revokedThrough || (previous && previous.issuedAtMs > bundle.issuedAtMs)) return;
    this.storage.save(bundle);
    if (previous !== bundle) [...this.listeners].forEach((listener) => listener());
  }

  getBundle(): WatchStandaloneAuthBundle | null {
    return this.storage.load();
  }

  getValidBundle(): WatchStandaloneAuthBundle | null {
    const bundle = this.storage.load();
    return bundle && validCredential(bundle, this.now()) ? bundle : null;
  }

  remainingMs(bundle: WatchStandaloneAuthBundle): number {
    return Math.max(0, bundle.expiresAtMs - this.now() - WATCH_STANDALONE_EXPIRY_SKEW_MS);
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  needsProximityRefresh(): boolean {
    const bundle = this.storage.load();
    if (!bundle || !validCredential(bundle, this.now())) return true;
    return bundle.expiresAtMs - this.now() <= WATCH_STANDALONE_REFRESH_WINDOW_MS;
  }

  revoke(matchingAccountId?: string): boolean {
    const current = this.storage.load();
    if (matchingAccountId && current && current.accountId !== matchingAccountId) {
      return false;
    }
    this.revokedThrough = Math.max(this.revokedThrough, current?.issuedAtMs ?? this.now());
    this.storage.clear();
    [...this.listeners].forEach((listener) => listener());
    return true;
  }

  getStatus(): WatchStandaloneAuthStatus {
    const bundle = this.storage.load();
    if (!bundle) {
      return { provisioned: false, valid: false, reason: 'not_provisioned' };
    }
    const valid = validCredential(bundle, this.now());
    return {
      provisioned: true,
      valid,
      expiresAtMs: bundle.expiresAtMs,
      realm: bundle.realm,
      reason: valid ? 'ready' : 'expired',
    };
  }
}

export interface WatchStandaloneSocketLike {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onOpen(handler: () => void): void;
  onMessage(handler: (data: string) => void): void;
  onClose(handler: (code: number, reason: string) => void): void;
  onError(handler: (error: Error) => void): void;
}

export type WatchStandaloneSocketFactory = (
  url: string,
  headers: Record<string, string>,
) => WatchStandaloneSocketLike | Promise<WatchStandaloneSocketLike>;

export type WatchStandaloneRelayCallbacks = {
  onConnectedChanged?: (connected: boolean, error?: string) => void;
  onVoiceEvent?: (deviceId: string, payload: RemoteVoiceCallPushPayload) => void;
  onPush?: (deviceId: string, channel: string, payload: unknown) => void;
};

export class WatchStandaloneRelayClient {
  private socket: WatchStandaloneSocketLike | null = null;
  private connected = false;
  private openedPeers = new Set<string>();
  private readonly submitting = new Set<string>();
  private reqSeq = 0;
  private unsubscribe?: () => void;
  private expiry?: ReturnType<typeof setTimeout>;
  private pendingHello: { promise: Promise<boolean>; resolve: (ok: boolean) => void; timer: ReturnType<typeof setTimeout> } | null = null;
  private pendingLinks = new Map<
    string,
    { id: string; promise: Promise<boolean>; resolve: (ok: boolean) => void; timer: ReturnType<typeof setTimeout> }
  >();
  private pendingInvokes = new Map<
    string,
    {
      deviceId: string;
      resolve: (res: InvokeResultPayload) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();

  constructor(
    private readonly auth: WatchStandaloneAuthManager,
    private readonly createSocket: WatchStandaloneSocketFactory,
    private readonly callbacks: WatchStandaloneRelayCallbacks = {},
  ) {}

  isConnected(): boolean {
    return this.connected && this.socket !== null && this.auth.getValidBundle() !== null;
  }

  async connect(timeoutMs = 8_000): Promise<boolean> {
    const cred = this.auth.getValidBundle();
    if (!cred) {
      if (this.socket || this.pendingHello) this.disconnect('standalone_auth_expired');
      else this.callbacks.onConnectedChanged?.(false, 'standalone_auth_expired');
      return false;
    }
    if (this.isConnected()) return true;
    if (this.pendingHello) return this.pendingHello.promise;
    let finish!: (ok: boolean) => void;
    const promise = new Promise<boolean>((resolve) => { finish = resolve; });
    const timer = setTimeout(() => this.disconnect('standalone_network_unavailable'), timeoutMs);
    const attempt = { promise, resolve: finish, timer };
    this.pendingHello = attempt;
    this.unsubscribe = this.auth.onChange(() => this.disconnect('standalone_auth_expired'));
    const checkExpiry = () => {
      const remaining = this.auth.remainingMs(cred);
      if (remaining === 0) this.disconnect('standalone_auth_expired');
      else this.expiry = setTimeout(checkExpiry, Math.min(remaining, 2_147_483_647));
    };
    checkExpiry();
    void this.open(cred, () => this.pendingHello === attempt);
    return promise;
  }

  private async open(cred: WatchStandaloneAuthBundle, current: () => boolean): Promise<void> {
    try {
      const ws = await this.createSocket(cred.relayWsUrl, {
        Authorization: 'Bearer ' + cred.accessToken,
      });
      if (!current()) {
        ws.close(1000, 'watch_standalone_disconnect');
        return;
      }
      this.socket = ws;
      const fail = () => {
        if (this.socket === ws) this.disconnect('standalone_network_unavailable');
      };
      ws.onError(fail);
      ws.onClose(fail);
      ws.onMessage((text) => {
        if (this.socket !== ws) return;
        if (!this.auth.getValidBundle()) this.disconnect('standalone_auth_expired');
        else this.handleMessage(text);
      });
      ws.onOpen(() => {
        if (this.socket !== ws || !current()) return;
        const hello: Envelope = {
          v: PROTOCOL_VERSION,
          kind: 'hello',
          payload: {
            deviceName: 'Apple Watch',
            platform: 'watchos',
            app: 'cindy-watch',
            appVersion: '0.2.0',
            remoteControlEnabled: false,
            busy: false,
          },
        };
        try { ws.send(JSON.stringify(hello)); } catch { fail(); }
      });
    } catch {
      if (current()) this.disconnect('standalone_network_unavailable');
    }
  }

  disconnect(error?: string): void {
    const wasConnected = this.connected || this.socket !== null || this.pendingHello !== null;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    clearTimeout(this.expiry);
    this.expiry = undefined;
    this.connected = false;
    this.openedPeers.clear();
    if (this.pendingHello) {
      clearTimeout(this.pendingHello.timer);
      this.pendingHello.resolve(false);
      this.pendingHello = null;
    }
    for (const entry of this.pendingLinks.values()) {
      clearTimeout(entry.timer);
      entry.resolve(false);
    }
    this.pendingLinks.clear();
    for (const entry of this.pendingInvokes.values()) {
      clearTimeout(entry.timer);
      entry.resolve({
        ok: false,
        error: { code: 'NOT_CONNECTED', message: error ?? 'Standalone relay disconnected' },
      });
    }
    this.pendingInvokes.clear();
    const ws = this.socket;
    this.socket = null;
    try {
      ws?.close(1000, 'watch_standalone_disconnect');
    } catch {
    }
    if (wasConnected) {
      this.callbacks.onConnectedChanged?.(false, error);
    }
  }

  async ensureLink(deviceId: string, timeoutMs = 8_000): Promise<boolean> {
    const cred = this.auth.getValidBundle();
    if (!this.isConnected() || !this.socket || !cred || !deviceId) return false;
    if (deviceId !== cred.primaryDeviceId && !cred.knownHosts.some((host) => host?.deviceId === deviceId)
      && !cred.companions.some((item) => item?.deviceId === deviceId)) return false;
    const pending = this.pendingLinks.get(deviceId);
    if (pending) return pending.promise;
    if (this.openedPeers.has(deviceId)) return true;
    const id = `wlink-${++this.reqSeq}`;
    const env: Envelope = {
      v: PROTOCOL_VERSION,
      kind: 'link-open',
      id,
      dst: deviceId,
      payload: {
        controllerName: 'Apple Watch',
        protocolVersion: PROTOCOL_VERSION,
        appVersion: '0.2.0',
        capabilities: ['background-link-v1'],
      },
    };
    let finish!: (ok: boolean) => void;
    const promise = new Promise<boolean>((resolve) => { finish = resolve; });
    const timer = setTimeout(() => this.closePeer(deviceId), timeoutMs);
    this.pendingLinks.set(deviceId, { id, promise, resolve: finish, timer });
    try {
      this.socket.send(JSON.stringify(env));
    } catch {
      this.closePeer(deviceId);
    }
    return promise;
  }

  private closePeer(deviceId: string): void {
    this.openedPeers.delete(deviceId);
    const pending = this.pendingLinks.get(deviceId);
    if (pending) {
      clearTimeout(pending.timer);
      this.pendingLinks.delete(deviceId);
      pending.resolve(false);
    }
    for (const [id, request] of this.pendingInvokes) {
      if (request.deviceId !== deviceId) continue;
      clearTimeout(request.timer);
      this.pendingInvokes.delete(id);
      request.resolve({ ok: false, error: { code: 'DEVICE_OFFLINE', message: 'Host offline' } });
    }
  }

  async invoke<T = unknown>(
    deviceId: string,
    channel: string,
    args: unknown[],
    timeoutMs = 12_000,
  ): Promise<{ ok: true; result: T } | { ok: false; code: string; message: string }> {
    const socket = this.socket;
    const linked = await this.ensureLink(deviceId);
    if (!linked || !socket || socket !== this.socket || !this.isConnected() || !this.openedPeers.has(deviceId)) {
      return { ok: false, code: 'DEVICE_OFFLINE', message: 'Host computer unreachable in standalone mode' };
    }
    const id = `winv-${++this.reqSeq}`;
    const env: Envelope = {
      v: PROTOCOL_VERSION,
      kind: 'invoke',
      id,
      dst: deviceId,
      payload: { channel, args },
    };
    const res = await new Promise<InvokeResultPayload>((resolve) => {
      const timer = setTimeout(() => {
        this.pendingInvokes.delete(id);
        resolve({ ok: false, error: { code: 'INVOKE_TIMEOUT', message: 'Standalone invoke timed out' } });
      }, timeoutMs);
      this.pendingInvokes.set(id, { deviceId, resolve, timer });
      try {
        socket.send(JSON.stringify(env));
      } catch {
        clearTimeout(timer);
        this.pendingInvokes.delete(id);
        resolve({ ok: false, error: { code: 'NOT_CONNECTED', message: 'Send failed' } });
      }
    });
    if (res.ok) return { ok: true, result: res.result as T };
    return { ok: false, code: res.error.code, message: res.error.message };
  }

  async listSessions(deviceId: string): Promise<WatchSessionSummary[]> {
    const socket = this.socket;
    type Row = Record<string, unknown>;
    const [res, active] = await Promise.all([
      this.invoke<Row[]>(deviceId, 'local-db:sessions:list', [WATCH_VOICE_MAX_SESSIONS, 'active']),
      this.invoke<Row[] | { format: string; sessions: Row[] }>(deviceId, 'maker:list-active', [{ summary: true, snapshotVersion: 2 }]),
    ]);
    if (socket !== this.socket || !res.ok || !Array.isArray(res.result) || !active.ok) return [];
    const rows = Array.isArray(active.result) ? active.result
      : active.result?.format === 'active-sessions-v2' ? active.result.sessions : undefined;
    if (!Array.isArray(rows)) return [];
    const byId = new Map(rows.filter((row) => typeof row?.sessionId === 'string').map((row) => [row.sessionId, row]));
    return res.result.filter((row) => row && typeof row.id === 'string' && row.id
      && row.status !== 'archived' && row.status !== 'deleted').slice(0, WATCH_VOICE_MAX_SESSIONS).map((row) => {
      const state = byId.get(row.id);
      const phase = state?.activityPhase;
      const status: WatchSessionSummary['status'] = phase === 'needs-interaction' ? 'waiting_approval'
        : phase === 'running' || (!phase && state?.isTurnRunning === true) ? 'running'
        : phase === 'error' && state?.activityAttention !== false ? 'error' : 'idle';
      const preview = row.preview ?? row.lastMessagePreview;
      const updated = typeof row.updatedAt === 'string' ? Date.parse(row.updatedAt) : Number(row.updatedAtMs ?? row.updatedAt);
      return {
        id: String(row.id), deviceId, status,
        title: String(row.title ?? 'Session').slice(0, 160),
        preview: typeof preview === 'string' ? preview.slice(0, 240) : '',
        conclusion: typeof preview === 'string' ? condenseWatchConclusion(preview) : '',
        updatedAtMs: Math.max(updated || 0, Number(state?.activityLastActivityAtMs) || 0),
        pendingApprovalCount: 0,
      };
    });
  }

  async resolveApproval(
    deviceId: string,
    sessionId: string,
    requestId: string,
    decision: WatchApprovalDecision,
    item?: WatchApprovalItem,
  ): Promise<WatchApprovalOutcome> {
    const socket = this.socket;
    if (!socket || !requestId || this.submitting.has(requestId) || decision === 'always_allow') return 'failed';
    if (item && (item.requestId !== requestId || item.sessionId !== sessionId || item.deviceId !== deviceId)) return 'failed';
    this.submitting.add(requestId);
    try {
      const result = await this.invoke<Array<PendingInteractionLike & { sessionId?: string }>>(
        deviceId, 'maker:get-pending-interactions', [sessionId],
      );
      if (this.socket !== socket || !result.ok || !Array.isArray(result.result)) return 'failed';
      const matches = result.result.filter((entry) => entry?.request?.requestId === requestId);
      if (!matches.length) return 'already_resolved';
      const entry = matches[0];
      if (!entry || matches.length !== 1 || entry.retainedDraft || entry.request.kind !== 'permission'
        || (entry.sessionId && entry.sessionId !== sessionId)) return 'failed';
      const live = projectWatchApprovalItem(entry, { deviceId, sessionId, sessionTitle: item?.sessionTitle ?? '' });
      if (!live || (item && (live.toolName !== item.toolName || live.detail !== item.detail))) return 'failed';
      if (decision !== 'deny' && (decision !== 'allow_once' || !item || item.requiresPhone || live.requiresPhone
        || item.riskSummary || !['read', 'grep', 'glob', 'find', 'ls', 'bash', 'exec', 'shell', 'run_command', 'local_shell']
          .includes(live.toolName.toLowerCase()))) return 'failed';
      const payload = buildAuthoritativeWatchApprovalDecision(entry, decision);
      if (!payload) return 'failed';
      const resolved = await this.invoke(deviceId, 'maker:resolve-interaction', [requestId, payload]);
      const receipt = resolved.ok ? resolved.result as { accepted?: boolean; ok?: boolean } | null : null;
      if (this.socket !== socket || !resolved.ok || resolved.result === false
        || receipt?.accepted === false || receipt?.ok === false) return 'failed';
      return 'resolved';
    } finally {
      this.submitting.delete(requestId);
    }
  }

  async sendVoiceCallRequest<T = unknown>(
    deviceId: string,
    request: RemoteVoiceCallRequest,
  ): Promise<{ ok: true; result: T } | { ok: false; code: string; message: string }> {
    return this.invoke<T>(deviceId, DL_VOICE_CALL_CHANNEL, [request]);
  }

  async getVoiceSettings(
    deviceId: string,
    companionId: string,
    botId: string,
  ): Promise<WatchVoiceSettingsSnapshot> {
    const res = await this.sendVoiceCallRequest<{
      models?: Array<Record<string, unknown>>;
      selection?: WatchVoiceSelection | null;
      resolvedDefault?: WatchVoiceSelection | null;
    }>(deviceId, { op: 'get-settings', botId });
    if (!res.ok) {
      return {
        companionId,
        deviceId,
        models: [],
        selection: null,
        resolvedDefault: null,
        error: res.code === 'CHANNEL_NOT_ALLOWED' ? 'unsupported_host' : 'offline',
      };
    }
    const rawModels = Array.isArray(res.result.models) ? res.result.models : [];
    return {
      companionId,
      deviceId,
      models: rawModels.map((m) => ({
        id: String(m.id ?? ''),
        name: String(m.name ?? m.id ?? ''),
        providerId: String(m.providerId ?? ''),
        providerName: String(m.providerName ?? ''),
        ...(typeof m.agent === 'string'
          ? { agent: m.agent as 'claude-code' | 'codex' | 'pi' }
          : {}),
        protocol: (m.protocol as WatchVoiceProtocol) ?? 'openai-realtime',
        voices: Array.isArray(m.systemVoices)
          ? (m.systemVoices as Array<{ id: string; name: string }>).map((v) => ({
              id: v.id,
              name: v.name,
            }))
          : [],
      })),
      selection: res.result.selection ?? null,
      resolvedDefault: res.result.resolvedDefault ?? null,
    };
  }

  private handleMessage(rawText: string): void {
    let env: Envelope;
    try {
      env = JSON.parse(rawText) as Envelope;
    } catch {
      return;
    }
    if (!env || env.v !== PROTOCOL_VERSION || env.sharedTask !== undefined || env.providerShare !== undefined) return;
    if (!this.connected && env.kind !== 'hello-ack') return;

    switch (env.kind) {
      case 'hello-ack':
        if (this.pendingHello) {
          const ack = env.payload as { serverProtocolVersion?: number; userId?: string; deviceId?: string } | null;
          if (env.src || ack?.serverProtocolVersion !== PROTOCOL_VERSION
            || typeof ack.deviceId !== 'string' || !ack.deviceId || ack.userId !== this.auth.getValidBundle()?.accountId) {
            this.disconnect('standalone_network_unavailable');
            return;
          }
          clearTimeout(this.pendingHello.timer);
          this.connected = true;
          const { resolve } = this.pendingHello;
          this.pendingHello = null;
          this.callbacks.onConnectedChanged?.(true);
          resolve(true);
        }
        return;
      case 'link-accept':
        if (env.src) {
          const pending = this.pendingLinks.get(env.src);
          const ack = env.payload as { appVersion?: string; allowlistHash?: string } | null;
          if (pending && pending.id === env.id
            && typeof ack?.appVersion === 'string' && typeof ack.allowlistHash === 'string') {
            this.openedPeers.add(env.src);
            clearTimeout(pending.timer);
            this.pendingLinks.delete(env.src);
            pending.resolve(true);
          }
        }
        return;
      case 'link-close':
        if (env.src) this.closePeer(env.src);
        return;
      case 'presence-changed': {
        const snap = env.payload as { deviceId?: string; online?: boolean; remoteControlEnabled?: boolean };
        if (!env.src && snap?.deviceId && (snap.online === false || snap.remoteControlEnabled === false)) {
          this.closePeer(snap.deviceId);
        }
        return;
      }
      case 'invoke-result':
        if (env.id) {
          const pending = this.pendingInvokes.get(env.id);
          const result = env.payload as InvokeResultPayload | null;
          if (pending && pending.deviceId === env.src && typeof result?.ok === 'boolean'
            && (result.ok || (typeof result.error?.code === 'string' && typeof result.error.message === 'string'))) {
            clearTimeout(pending.timer);
            this.pendingInvokes.delete(env.id);
            pending.resolve(result);
          }
        }
        return;
      case 'relay-error': {
        const err = (env.payload ?? {}) as { code?: string; message?: string; dst?: string };
        if (env.id && this.pendingInvokes.has(env.id)) {
          const pending = this.pendingInvokes.get(env.id)!;
          if ((env.src && env.src !== pending.deviceId) || (err.dst && err.dst !== pending.deviceId)) return;
          clearTimeout(pending.timer);
          this.pendingInvokes.delete(env.id);
          pending.resolve({
            ok: false,
            error: {
              code: (err.code as 'INTERNAL') ?? 'INTERNAL',
              message: err.message ?? 'Relay error',
            },
          });
        } else if (err.dst && (!env.src || err.dst === env.src) && env.id && this.pendingLinks.get(err.dst)?.id === env.id) {
          const pending = this.pendingLinks.get(err.dst)!;
          clearTimeout(pending.timer);
          this.pendingLinks.delete(err.dst);
          pending.resolve(false);
        }
        return;
      }
      case 'push': {
        const push = env.payload as PushPayload | undefined;
        if (!env.src || !this.openedPeers.has(env.src) || !push || typeof push.channel !== 'string') return;
        if (push.channel === DL_VOICE_CALL_EVENT_CHANNEL) {
          this.callbacks.onVoiceEvent?.(env.src, push.payload as RemoteVoiceCallPushPayload);
        } else {
          this.callbacks.onPush?.(env.src, push.channel, push.payload);
        }
        return;
      }
    }
  }
}
