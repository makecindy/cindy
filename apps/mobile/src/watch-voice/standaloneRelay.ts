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
import type {
  WatchApprovalDecision,
  WatchApprovalItem,
  WatchApprovalOutcome,
  WatchSessionSummary,
  WatchStandaloneAuthBundle,
  WatchStandaloneAuthStatus,
  WatchVoiceSelection,
  WatchVoiceSettingsSnapshot,
} from './protocol';

export const WATCH_STANDALONE_EXPIRY_SKEW_MS = 30_000;
export const WATCH_STANDALONE_REFRESH_WINDOW_MS = 15 * 60 * 1_000;

/**
 * Abstract credential storage backend for Watch standalone mode.
 * On watchOS this maps to `CindyWatchKeychainCredentialStore`
 * (`kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly`); in unit/e2e tests an
 * in-memory store verifies provisioning, expiry, refresh, and logout revocation.
 */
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

export class WatchStandaloneAuthManager {
  constructor(
    private readonly storage: WatchStandaloneAuthStorage = new MemoryWatchStandaloneAuthStorage(),
    private readonly now: () => number = Date.now,
  ) {}

  store(bundle: WatchStandaloneAuthBundle): void {
    this.storage.save(bundle);
  }

  getBundle(): WatchStandaloneAuthBundle | null {
    return this.storage.load();
  }

  getValidBundle(): WatchStandaloneAuthBundle | null {
    const bundle = this.storage.load();
    if (!bundle) return null;
    if (bundle.version !== 1 || bundle.authScheme !== 'Bearer' || !bundle.accessToken) return null;
    if (!/^wss?:\/\//.test(bundle.relayWsUrl)) return null;
    if (bundle.expiresAtMs - this.now() <= WATCH_STANDALONE_EXPIRY_SKEW_MS) return null;
    return bundle;
  }

  needsProximityRefresh(): boolean {
    const bundle = this.storage.load();
    if (!bundle) return true;
    return bundle.expiresAtMs - this.now() <= WATCH_STANDALONE_REFRESH_WINDOW_MS;
  }

  revoke(matchingAccountId?: string): boolean {
    const current = this.storage.load();
    if (matchingAccountId && current && current.accountId !== matchingAccountId) {
      return false;
    }
    this.storage.clear();
    return true;
  }

  getStatus(): WatchStandaloneAuthStatus {
    const bundle = this.storage.load();
    if (!bundle) {
      return { provisioned: false, valid: false, reason: 'not_provisioned' };
    }
    const valid = bundle.expiresAtMs - this.now() > WATCH_STANDALONE_EXPIRY_SKEW_MS;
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

/**
 * TypeScript mirror of `WatchStandaloneRelayClient` (`WatchStandaloneRelayClient.swift`).
 * Connects directly to Cindy's Device-Link v1 WebSocket relay (`/api/device-link/ws`)
 * when iPhone is away, enabling standalone session listing, permission approvals,
 * voice settings, and realtime voice calls over Wi-Fi / Cellular.
 */
export class WatchStandaloneRelayClient {
  private socket: WatchStandaloneSocketLike | null = null;
  private connected = false;
  private openedPeers = new Set<string>();
  private reqSeq = 0;
  private pendingHello: { resolve: (ok: boolean) => void; timer: ReturnType<typeof setTimeout> } | null = null;
  private pendingLinks = new Map<
    string,
    { resolve: (ok: boolean) => void; timer: ReturnType<typeof setTimeout> }
  >();
  private pendingInvokes = new Map<
    string,
    {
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
    return this.connected && this.socket !== null;
  }

  async connect(timeoutMs = 8_000): Promise<boolean> {
    const cred = this.auth.getValidBundle();
    if (!cred) {
      this.callbacks.onConnectedChanged?.(false, 'standalone_auth_expired');
      return false;
    }
    if (this.connected && this.socket) return true;
    this.disconnect();

    let ws: WatchStandaloneSocketLike;
    try {
      ws = await this.createSocket(cred.relayWsUrl, {
        Authorization: `${cred.authScheme} ${cred.accessToken}`,
      });
    } catch {
      this.callbacks.onConnectedChanged?.(false, 'standalone_network_unavailable');
      return false;
    }

    this.socket = ws;
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        this.pendingHello = null;
        this.disconnect('standalone_network_unavailable');
        resolve(false);
      }, timeoutMs);
      this.pendingHello = { resolve, timer };

      ws.onOpen(() => {
        if (this.socket !== ws) return;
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
        ws.send(JSON.stringify(hello));
      });
      ws.onMessage((text) => {
        if (this.socket !== ws) return;
        this.handleMessage(text);
      });
      ws.onError(() => {
        if (this.socket !== ws) return;
        this.disconnect('standalone_network_unavailable');
      });
      ws.onClose(() => {
        if (this.socket !== ws) return;
        this.disconnect('standalone_network_unavailable');
      });
    });
  }

  disconnect(error?: string): void {
    const wasConnected = this.connected || this.socket !== null;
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
      /* ignore close errors */
    }
    if (wasConnected) {
      this.callbacks.onConnectedChanged?.(false, error);
    }
  }

  async ensureLink(deviceId: string, timeoutMs = 8_000): Promise<boolean> {
    if (!this.isConnected() || !this.socket) return false;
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
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        this.pendingLinks.delete(deviceId);
        resolve(false);
      }, timeoutMs);
      this.pendingLinks.set(deviceId, { resolve, timer });
      try {
        this.socket!.send(JSON.stringify(env));
      } catch {
        clearTimeout(timer);
        this.pendingLinks.delete(deviceId);
        resolve(false);
      }
    });
  }

  async invoke<T = unknown>(
    deviceId: string,
    channel: string,
    args: unknown[],
    timeoutMs = 12_000,
  ): Promise<{ ok: true; result: T } | { ok: false; code: string; message: string }> {
    const linked = await this.ensureLink(deviceId);
    if (!linked || !this.socket) {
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
      this.pendingInvokes.set(id, { resolve, timer });
      try {
        this.socket!.send(JSON.stringify(env));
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
    const res = await this.invoke<Array<Record<string, unknown>>>(deviceId, 'local-db:sessions:list', ['active']);
    if (!res.ok || !Array.isArray(res.result)) return [];
    return res.result.slice(0, 16).map((row) => ({
      id: String(row.id ?? ''),
      deviceId,
      title: String(row.title ?? 'Session').slice(0, 160),
      preview: typeof row.preview === 'string' ? row.preview.slice(0, 240) : '',
      status: (row.status === 'error' ? 'error' : 'idle') as WatchSessionSummary['status'],
      updatedAtMs:
        typeof row.updatedAt === 'string'
          ? Date.parse(row.updatedAt) || Date.now()
          : typeof row.updatedAtMs === 'number'
            ? row.updatedAtMs
            : Date.now(),
      pendingApprovalCount: 0,
    })).filter((s) => Boolean(s.id));
  }

  async resolveApproval(
    deviceId: string,
    sessionId: string,
    requestId: string,
    decision: WatchApprovalDecision,
    item?: WatchApprovalItem,
  ): Promise<WatchApprovalOutcome> {
    const pendingRes = await this.invoke<Array<{ request?: Record<string, unknown> }>>(
      deviceId,
      'maker:get-pending-interactions',
      [sessionId],
    );
    if (!pendingRes.ok || !Array.isArray(pendingRes.result)) return 'failed';
    const matched = pendingRes.result.find(
      (entry) => entry?.request?.requestId === requestId && entry?.request?.kind === 'permission',
    );
    if (!matched) return 'already_resolved';

    const suggestions = Array.isArray(matched.request?.suggestions)
      ? (matched.request!.suggestions as Array<Record<string, unknown>>).filter(
          (s) => s && typeof s === 'object' && s.destination === 'session',
        )
      : [];
    const allowAlways =
      decision === 'always_allow' &&
      suggestions.length > 0 &&
      !item?.riskSummary;
    const payload =
      decision === 'deny'
        ? { kind: 'permission', behavior: 'deny', reason: 'User denied on Apple Watch' }
        : {
            kind: 'permission',
            behavior: 'allow',
            ...(allowAlways ? { permissionUpdates: suggestions } : {}),
          };

    const resolveRes = await this.invoke(deviceId, 'maker:resolve-interaction', [requestId, payload]);
    return resolveRes.ok ? 'resolved' : 'failed';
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
        protocol: (m.protocol as 'openai-realtime' | 'qwen-audio-realtime' | 'glm-realtime') ?? 'openai-realtime',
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
    if (!env || env.v !== PROTOCOL_VERSION) return;

    switch (env.kind) {
      case 'hello-ack':
        if (this.pendingHello) {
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
          this.openedPeers.add(env.src);
          const pending = this.pendingLinks.get(env.src);
          if (pending) {
            clearTimeout(pending.timer);
            this.pendingLinks.delete(env.src);
            pending.resolve(true);
          }
        }
        return;
      case 'link-close':
        if (env.src) {
          this.openedPeers.delete(env.src);
          const pending = this.pendingLinks.get(env.src);
          if (pending) {
            clearTimeout(pending.timer);
            this.pendingLinks.delete(env.src);
            pending.resolve(false);
          }
        }
        return;
      case 'invoke-result':
        if (env.id) {
          const pending = this.pendingInvokes.get(env.id);
          if (pending) {
            clearTimeout(pending.timer);
            this.pendingInvokes.delete(env.id);
            pending.resolve(env.payload as InvokeResultPayload);
          }
        }
        return;
      case 'relay-error': {
        const err = (env.payload ?? {}) as { code?: string; message?: string; dst?: string };
        if (env.id && this.pendingInvokes.has(env.id)) {
          const pending = this.pendingInvokes.get(env.id)!;
          clearTimeout(pending.timer);
          this.pendingInvokes.delete(env.id);
          pending.resolve({
            ok: false,
            error: {
              code: (err.code as 'INTERNAL') ?? 'INTERNAL',
              message: err.message ?? 'Relay error',
            },
          });
        } else if (err.dst && this.pendingLinks.has(err.dst)) {
          const pending = this.pendingLinks.get(err.dst)!;
          clearTimeout(pending.timer);
          this.pendingLinks.delete(err.dst);
          pending.resolve(false);
        }
        return;
      }
      case 'push': {
        const push = env.payload as PushPayload | undefined;
        if (!env.src || !push || typeof push.channel !== 'string') return;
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
