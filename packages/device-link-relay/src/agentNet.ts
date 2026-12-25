import WebSocket from 'ws';
import { CLOSE_DEVICE_REMOVED, CLOSE_REPLACED } from './hub';
import type { RelayLogger } from './logger';
import type { StoredDevice } from './store';

export const AGENT_NET_RELAY_FEATURE = 'agent-net-relay-v1';
const FRAME_DATAGRAMS = 1;
export const AGENT_NET_MAX_FRAME_BYTES = 64 * 1024;
const MAX_DEVICE_ID_BYTES = 255;

export interface AgentNetLimits {
  maxBufferedBytes: number;
  idleTimeoutMs: number;
}

export const DEFAULT_AGENT_NET_LIMITS: AgentNetLimits = {
  maxBufferedBytes: 1024 * 1024,
  idleTimeoutMs: 90_000,
};

interface Session {
  ws: WebSocket;
  deviceId: string;
  alive: boolean;
}

export interface AgentNetStats {
  framesForwarded: number;
  bytesForwarded: number;
  framesDropped: number;
}

export function parseAgentNetFrame(frame: Buffer): { deviceId: string; body: number } | null {
  if (frame.length < 2 || frame[0] !== FRAME_DATAGRAMS) return null;
  const length = frame[1];
  const body = 2 + length;
  if (length === 0 || frame.length <= body + 2) return null;
  return { deviceId: frame.subarray(2, body).toString('utf8'), body };
}

export function encodeAgentNetFrame(deviceId: string, datagrams: Buffer): Buffer {
  const id = Buffer.from(deviceId, 'utf8');
  if (id.length === 0 || id.length > MAX_DEVICE_ID_BYTES) throw new Error('invalid device id');
  return Buffer.concat([Buffer.from([FRAME_DATAGRAMS, id.length]), id, datagrams]);
}

export class AgentNetHub {
  private readonly sessions = new Map<string, Session>();
  private readonly heartbeat: ReturnType<typeof setInterval>;
  readonly stats: AgentNetStats = { framesForwarded: 0, bytesForwarded: 0, framesDropped: 0 };

  constructor(
    private readonly logger: RelayLogger,
    private readonly limits: AgentNetLimits = DEFAULT_AGENT_NET_LIMITS,
  ) {
    this.heartbeat = setInterval(() => this.checkAlive(), Math.max(1_000, Math.floor(limits.idleTimeoutMs / 2)));
    this.heartbeat.unref?.();
  }

  get sessionCount(): number {
    return this.sessions.size;
  }

  attach(ws: WebSocket, device: StoredDevice): void {
    const previous = this.sessions.get(device.deviceId);
    const session: Session = { ws, deviceId: device.deviceId, alive: true };
    this.sessions.set(device.deviceId, session);
    if (previous) previous.ws.close(CLOSE_REPLACED, 'replaced by a newer connection');
    ws.on('error', () => undefined);
    ws.on('pong', () => {
      session.alive = true;
    });
    ws.on('message', (data, isBinary) => {
      const frame = Array.isArray(data) ? Buffer.concat(data) : Buffer.isBuffer(data) ? data : Buffer.from(data);
      if (!isBinary || frame.length > AGENT_NET_MAX_FRAME_BYTES) {
        this.stats.framesDropped += 1;
        return;
      }
      this.forward(session, frame);
    });
    ws.on('close', () => {
      if (this.sessions.get(device.deviceId) === session) this.sessions.delete(device.deviceId);
    });
  }

  private forward(from: Session, frame: Buffer): void {
    const parsed = parseAgentNetFrame(frame);
    const target = parsed && parsed.deviceId !== from.deviceId ? this.sessions.get(parsed.deviceId) : undefined;
    if (!parsed || !target || target.ws.readyState !== WebSocket.OPEN || target.ws.bufferedAmount > this.limits.maxBufferedBytes) {
      this.stats.framesDropped += 1;
      return;
    }
    const out = encodeAgentNetFrame(from.deviceId, frame.subarray(parsed.body));
    target.ws.send(out, { binary: true });
    this.stats.framesForwarded += 1;
    this.stats.bytesForwarded += out.length;
  }

  disconnectDevice(deviceId: string): void {
    const session = this.sessions.get(deviceId);
    if (!session) return;
    this.sessions.delete(deviceId);
    session.ws.close(CLOSE_DEVICE_REMOVED, 'device removed');
  }

  closeAll(code: number, reason: string): void {
    clearInterval(this.heartbeat);
    for (const session of [...this.sessions.values()]) session.ws.close(code, reason);
    this.sessions.clear();
  }

  private checkAlive(): void {
    for (const session of this.sessions.values()) {
      if (!session.alive) {
        this.logger.info('agent-net relay session timed out');
        session.ws.terminate();
        continue;
      }
      session.alive = false;
      session.ws.ping();
    }
  }
}
