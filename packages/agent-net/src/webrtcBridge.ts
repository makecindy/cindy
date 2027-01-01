import {
  AGENT_NET_RTC_CAPACITY_ERROR,
  AGENT_NET_WEBRTC_MAX_DATAGRAM_BYTES,
  AGENT_NET_WEBRTC_MAX_SDP_BYTES,
  isAgentNetRtcCapacityError,
  validateAgentNetIceServers,
  type AgentNetIceServer,
  type AgentNetRtcIceTransportPolicy,
  type AgentNetRtcRoute,
  type AgentNetRtcRuntime,
  type AgentNetRtcSession,
  type AgentNetRtcSessionEvents,
} from './webrtcOverlay.js';

export type AgentNetRtcBridgeCommand = { id: string; connection: string } & (
  | { action: 'offer'; iceServers: AgentNetIceServer[]; iceTransportPolicy?: AgentNetRtcIceTransportPolicy }
  | { action: 'accept'; sdp: string; iceServers: AgentNetIceServer[] }
  | { action: 'answer'; sdp: string }
  | { action: 'send'; frame: Uint8Array }
  | { action: 'close' }
);

export type AgentNetRtcBridgeEvent =
  | { type: 'reply'; id: string; ok: boolean; value?: string; reason?: 'capacity' }
  | { type: 'open'; connection: string; route?: AgentNetRtcRoute; pairType?: string; pairGeneration?: number }
  | { type: 'route'; connection: string; route: AgentNetRtcRoute; pairType?: string; pairGeneration?: number }
  | { type: 'datagram'; connection: string; frame: Uint8Array }
  | { type: 'writable'; connection: string; ok: boolean }
  | { type: 'ack'; connection: string; bytes: number }
  | { type: 'closed'; connection: string; reason?: string };

const CONNECTION_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const DEFAULT_MAX_PEERS = 16;
const REPLY_TIMEOUT_MS = 10_000;
const MAX_IPC_INFLIGHT_BYTES = 512 * 1024;
const IPC_ACK_BATCH_BYTES = 64 * 1024;

function toUint8Array(value: unknown): Uint8Array | null {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  return null;
}

export function createAgentNetRtcBridge(options: { maxPeers?: number } = {}) {
  const maxPeers = options.maxPeers ?? DEFAULT_MAX_PEERS;
  let transport: ((command: AgentNetRtcBridgeCommand) => void) | undefined;
  let nextId = 0;
  const sessions = new Map<string, {
    events: AgentNetRtcSessionEvents;
    open: boolean;
    writable: boolean;
    ipcCongested: boolean;
    inflightBytes: number;
    earlyDatagrams: Uint8Array[];
  }>();
  const pending = new Map<
    string,
    { connection: string; resolve(value: string): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> }
  >();

  const close = (connection: string, notify = true, reason = 'channel-closed') => {
    const entry = sessions.get(connection);
    if (!entry) return;
    sessions.delete(connection);
    for (const [id, item] of pending) {
      if (item.connection === connection) {
        pending.delete(id);
        clearTimeout(item.timer);
        item.reject(new Error(reason === 'runtime-capacity' ? AGENT_NET_RTC_CAPACITY_ERROR : 'RTC_CHANNEL_CLOSED'));
      }
    }
    if (notify) {
      try { transport?.({ id: String(++nextId), connection, action: 'close' }); } catch { }
    }
    entry.events.closed(reason);
  };

  const invoke = (
    connection: string,
    payload:
      | { action: 'offer'; iceServers: AgentNetIceServer[]; iceTransportPolicy?: AgentNetRtcIceTransportPolicy }
      | { action: 'accept'; sdp: string; iceServers: AgentNetIceServer[] }
      | { action: 'answer'; sdp: string },
  ) =>
    new Promise<string>((resolve, reject) => {
      if (!sessions.has(connection) || !transport) {
        reject(new Error('RTC_RUNTIME_UNAVAILABLE'));
        return;
      }
      const id = String(++nextId);
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error('RTC_RUNTIME_TIMEOUT'));
        close(connection, true, 'runtime-timeout');
      }, REPLY_TIMEOUT_MS);
      (timer as { unref?: () => void }).unref?.();
      pending.set(id, { connection, resolve, reject, timer });
      try {
        transport({ id, connection, ...payload });
      } catch {
        close(connection, false, 'runtime-unavailable');
      }
    });

  const runtime: AgentNetRtcRuntime = {
    supportsIceTransportPolicy: true,
    create(connection, events): AgentNetRtcSession {
      if (!transport || sessions.has(connection)) {
        throw new Error('RTC_RUNTIME_UNAVAILABLE');
      }
      if (sessions.size >= maxPeers) throw new Error(AGENT_NET_RTC_CAPACITY_ERROR);
      const entry: {
        events: AgentNetRtcSessionEvents;
        open: boolean;
        writable: boolean;
        ipcCongested: boolean;
        inflightBytes: number;
        earlyDatagrams: Uint8Array[];
      } = { events, open: false, writable: true, ipcCongested: false, inflightBytes: 0, earlyDatagrams: [] };
      sessions.set(connection, entry);
      return {
        offer: (iceServers, offerOptions) =>
          invoke(connection, {
            action: 'offer',
            iceServers: [...iceServers],
            ...(offerOptions?.iceTransportPolicy === 'relay' ? { iceTransportPolicy: 'relay' } : {}),
          }),
        accept: (sdp, iceServers) => invoke(connection, { action: 'accept', sdp, iceServers: [...iceServers] }),
        answer: async (sdp) => { await invoke(connection, { action: 'answer', sdp }); },
        send(frame) {
          if (sessions.get(connection) !== entry || !entry.open || !entry.writable || !transport) return false;
          if (frame.byteLength < 1 || frame.byteLength > AGENT_NET_WEBRTC_MAX_DATAGRAM_BYTES) return false;
          if (entry.inflightBytes + frame.byteLength > MAX_IPC_INFLIGHT_BYTES) {
            entry.ipcCongested = true;
            return false;
          }
          entry.inflightBytes += frame.byteLength;
          try {
            transport({ id: String(++nextId), connection, action: 'send', frame });
            return true;
          } catch {
            close(connection, false, 'runtime-unavailable');
            return false;
          }
        },
        close: () => close(connection, true, 'channel-closed'),
      };
    },
    suspend() {
      for (const connection of [...sessions.keys()]) close(connection, true, 'suspended');
    },
  };

  return {
    runtime,
    attach(send: (command: AgentNetRtcBridgeCommand) => void) {
      transport = send;
      return () => {
        if (transport !== send) return;
        transport = undefined;
        for (const connection of [...sessions.keys()]) close(connection, false, 'runtime-unavailable');
      };
    },
    receive(value: unknown) {
      if (!value || typeof value !== 'object') return;
      const e = value as Record<string, unknown>;
      if (e.type === 'reply' && typeof e.id === 'string') {
        const item = pending.get(e.id);
        if (!item) return;
        pending.delete(e.id);
        clearTimeout(item.timer);
        if (
          e.ok === true &&
          (e.value === undefined || (typeof e.value === 'string' && e.value.length <= AGENT_NET_WEBRTC_MAX_SDP_BYTES))
        ) {
          item.resolve((e.value as string) ?? '');
        } else {
          const capacity = e.reason === 'capacity';
          item.reject(new Error(capacity ? AGENT_NET_RTC_CAPACITY_ERROR : 'RTC_RUNTIME_FAILED'));
          close(item.connection, true, capacity ? 'runtime-capacity' : 'runtime-failed');
        }
        return;
      }
      if (typeof e.connection !== 'string') return;
      const entry = sessions.get(e.connection);
      if (!entry) return;
      if (e.type === 'open') {
        if (!entry.open) {
          entry.open = true;
          entry.writable = true;
          entry.inflightBytes = 0;
          const route: AgentNetRtcRoute = e.route === 'turn' ? 'turn' : 'direct';
          const pairType = typeof e.pairType === 'string' ? e.pairType : undefined;
          const pairGeneration = typeof e.pairGeneration === 'number' && Number.isSafeInteger(e.pairGeneration) ? e.pairGeneration : undefined;
          entry.events.open({ route, ...(pairType ? { pairType } : {}), ...(pairGeneration !== undefined ? { pairGeneration } : {}) });
          if (entry.earlyDatagrams.length > 0 && sessions.get(e.connection) === entry) {
            const buffered = entry.earlyDatagrams.splice(0);
            for (const frame of buffered) {
              if (sessions.get(e.connection) !== entry || !entry.open) break;
              entry.events.datagram(frame);
            }
          }
        }
      } else if (e.type === 'route') {
        if (entry.open) {
          const route: AgentNetRtcRoute = e.route === 'turn' ? 'turn' : 'direct';
          const pairType = typeof e.pairType === 'string' ? e.pairType : undefined;
          const pairGeneration = typeof e.pairGeneration === 'number' && Number.isSafeInteger(e.pairGeneration) ? e.pairGeneration : undefined;
          entry.events.routeChanged?.(route, { ...(pairType ? { pairType } : {}), ...(pairGeneration !== undefined ? { pairGeneration } : {}) });
        }
      } else if (e.type === 'ack' && typeof e.bytes === 'number' && Number.isFinite(e.bytes) && e.bytes > 0) {
        entry.inflightBytes = Math.max(0, entry.inflightBytes - e.bytes);
        if (entry.ipcCongested && entry.inflightBytes <= MAX_IPC_INFLIGHT_BYTES / 2) {
          entry.ipcCongested = false;
          if (entry.writable) entry.events.writable?.(true);
        }
      } else if (e.type === 'writable' && typeof e.ok === 'boolean') {
        entry.writable = e.ok;
        if (!e.ok) {
          entry.events.writable?.(false);
        } else if (!entry.ipcCongested) {
          entry.events.writable?.(true);
        }
      } else if (e.type === 'closed') {
        close(e.connection, false, typeof e.reason === 'string' ? e.reason : 'channel-closed');
      } else if (e.type === 'datagram') {
        const frame = toUint8Array(e.frame);
        if (!frame || frame.byteLength < 1 || frame.byteLength > AGENT_NET_WEBRTC_MAX_DATAGRAM_BYTES) {
          return;
        }
        if (!entry.open) {
          if (entry.earlyDatagrams.length >= 16) entry.earlyDatagrams.shift();
          entry.earlyDatagrams.push(frame);
          return;
        }
        entry.events.datagram(frame);
      }
    },
  };
}

export function createAgentNetRtcHost(
  runtime: AgentNetRtcRuntime,
  emit: (event: AgentNetRtcBridgeEvent) => void,
  options: { maxPeers?: number } = {},
) {
  const maxPeers = options.maxPeers ?? DEFAULT_MAX_PEERS;
  const sessions = new Map<string, AgentNetRtcSession>();
  const pendingAckBytes = new Map<string, number>();

  const close = (connection: string) => {
    const session = sessions.get(connection);
    if (!session) return;
    sessions.delete(connection);
    pendingAckBytes.delete(connection);
    try { session.close(); } catch { }
  };

  return {
    async command(c: AgentNetRtcBridgeCommand) {
      if (!c || typeof c.connection !== 'string' || !CONNECTION_ID_RE.test(c.connection) || typeof c.id !== 'string') {
        return;
      }
      try {
        let session = sessions.get(c.connection);
        if (c.action === 'offer' || c.action === 'accept') {
          if (session) throw new Error('RTC_SESSION_LIMIT');
          if (sessions.size >= maxPeers) throw new Error(AGENT_NET_RTC_CAPACITY_ERROR);
          session = runtime.create(c.connection, {
            open: (info) => emit({
              type: 'open',
              connection: c.connection,
              ...(info?.route ? { route: info.route } : {}),
              ...(info?.pairType ? { pairType: info.pairType } : {}),
              ...(info?.pairGeneration !== undefined ? { pairGeneration: info.pairGeneration } : {}),
            }),
            routeChanged: (route, info) => emit({
              type: 'route',
              connection: c.connection,
              route,
              ...(info?.pairType ? { pairType: info.pairType } : {}),
              ...(info?.pairGeneration !== undefined ? { pairGeneration: info.pairGeneration } : {}),
            }),
            datagram: (frame) => emit({ type: 'datagram', connection: c.connection, frame }),
            writable: (ok) => {
              if (ok) {
                const bytes = pendingAckBytes.get(c.connection) ?? 0;
                if (bytes > 0) {
                  pendingAckBytes.set(c.connection, 0);
                  emit({ type: 'ack', connection: c.connection, bytes });
                }
              }
              emit({ type: 'writable', connection: c.connection, ok });
            },
            closed: (reason) => {
              if (sessions.has(c.connection)) {
                sessions.delete(c.connection);
                pendingAckBytes.delete(c.connection);
                emit({ type: 'closed', connection: c.connection, ...(reason ? { reason } : {}) });
              }
            },
          });
          sessions.set(c.connection, session);
        }
        if (c.action === 'close') {
          close(c.connection);
          return;
        }
        if (!session) throw new Error('RTC_SESSION_MISSING');
        if (c.action === 'send') {
          const frame = toUint8Array(c.frame);
          if (!frame || frame.byteLength < 1 || frame.byteLength > AGENT_NET_WEBRTC_MAX_DATAGRAM_BYTES) return;
          const ok = session.send(frame);
          const acked = (pendingAckBytes.get(c.connection) ?? 0) + frame.byteLength;
          if (!ok) {
            pendingAckBytes.set(c.connection, 0);
            emit({ type: 'ack', connection: c.connection, bytes: acked });
            emit({ type: 'writable', connection: c.connection, ok: false });
          } else if (acked >= IPC_ACK_BATCH_BYTES) {
            pendingAckBytes.set(c.connection, 0);
            emit({ type: 'ack', connection: c.connection, bytes: acked });
          } else {
            pendingAckBytes.set(c.connection, acked);
          }
          return;
        }
        let value: string | undefined;
        if (c.action === 'offer') {
          const iceServers = validateAgentNetIceServers(c.iceServers);
          value =
            c.iceTransportPolicy === 'relay'
              ? await session.offer(iceServers, { iceTransportPolicy: 'relay' })
              : await session.offer(iceServers);
        } else if (c.action === 'accept') {
          if (typeof c.sdp !== 'string' || !c.sdp || c.sdp.length > AGENT_NET_WEBRTC_MAX_SDP_BYTES) {
            throw new Error('RTC_INVALID_SDP');
          }
          const iceServers = validateAgentNetIceServers(c.iceServers);
          value = await session.accept(c.sdp, iceServers);
        } else if (c.action === 'answer') {
          if (typeof c.sdp !== 'string' || !c.sdp || c.sdp.length > AGENT_NET_WEBRTC_MAX_SDP_BYTES) {
            throw new Error('RTC_INVALID_SDP');
          }
          await session.answer(c.sdp);
        } else {
          throw new Error('RTC_UNKNOWN_ACTION');
        }
        emit({ type: 'reply', id: c.id, ok: true, ...(value ? { value } : {}) });
      } catch (error) {
        const capacity = isAgentNetRtcCapacityError(error);
        emit({ type: 'reply', id: c.id, ok: false, ...(capacity ? { reason: 'capacity' } : {}) });
        close(c.connection);
        emit({ type: 'closed', connection: c.connection, reason: capacity ? 'runtime-capacity' : 'runtime-failed' });
      }
    },
    dispose() {
      for (const connection of [...sessions.keys()]) close(connection);
    },
  };
}
