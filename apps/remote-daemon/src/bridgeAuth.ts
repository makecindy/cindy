import crypto from 'node:crypto';
import type { WebSocket } from 'ws';

export const BRIDGE_AUTH_TIMEOUT_MS = 5_000;
export const BRIDGE_AUTH_MAX_BYTES = 4_096;

export interface BridgeIdentity {
  token: string;
  instanceId: string;
}

type AuthMessage = Record<string, unknown>;

const HEX_256 = /^[0-9a-f]{64}$/;

function isHex256(value: unknown): value is string {
  return typeof value === 'string' && HEX_256.test(value);
}

function prove(identity: BridgeIdentity, role: 'daemon' | 'client', clientNonce: string, daemonNonce: string): string {
  return crypto.createHmac('sha256', identity.token)
    .update(JSON.stringify(['cindy-remote-daemon-bridge-v1', role, identity.instanceId, clientNonce, daemonNonce]))
    .digest('hex');
}

function matches(expected: string, actual: unknown): boolean {
  return isHex256(actual) && crypto.timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(actual, 'hex'));
}

function runHandshake(ws: WebSocket, step: (message: AuthMessage) => boolean): Promise<void> {
  return new Promise((resolve, reject) => {
    const finish = (error?: Error) => {
      clearTimeout(timer);
      ws.off('message', onMessage);
      ws.off('close', onClose);
      ws.off('error', finish);
      if (!error) return resolve();
      reject(error);
      ws.terminate();
    };
    const onMessage = (data: unknown) => {
      try {
        if (step(JSON.parse(String(data)) as AuthMessage)) finish();
      } catch {
        finish(new Error('REMOTE_DAEMON_AUTH_FAILED'));
      }
    };
    const onClose = () => finish(new Error('REMOTE_DAEMON_AUTH_FAILED'));
    const timer = setTimeout(() => finish(new Error('REMOTE_DAEMON_HANDSHAKE_TIMEOUT')), BRIDGE_AUTH_TIMEOUT_MS);
    timer.unref?.();
    ws.on('error', () => {});
    ws.once('error', finish);
    ws.on('message', onMessage);
    ws.once('close', onClose);
  });
}

function requireProof(valid: boolean): asserts valid {
  if (!valid) throw new Error('REMOTE_DAEMON_AUTH_FAILED');
}

export function authenticateDaemon(ws: WebSocket, identity: BridgeIdentity): Promise<void> {
  const clientNonce = crypto.randomBytes(32).toString('hex');
  let daemonProven = false;
  ws.once('open', () => ws.send(JSON.stringify({ type: 'auth-start', nonce: clientNonce })));
  return runHandshake(ws, (message) => {
    if (daemonProven) {
      requireProof(message.type === 'auth-ok');
      return true;
    }
    const daemonNonce = message.nonce;
    requireProof(message.type === 'auth-challenge' && isHex256(daemonNonce) &&
      matches(prove(identity, 'daemon', clientNonce, daemonNonce), message.proof));
    daemonProven = true;
    ws.send(JSON.stringify({ type: 'auth-proof', proof: prove(identity, 'client', clientNonce, daemonNonce as string) }));
    return false;
  });
}

export function authenticateClient(ws: WebSocket, identity: BridgeIdentity): Promise<void> {
  const daemonNonce = crypto.randomBytes(32).toString('hex');
  let clientNonce: string | null = null;
  return runHandshake(ws, (message) => {
    if (clientNonce === null) {
      const nonce = message.nonce;
      requireProof(message.type === 'auth-start' && isHex256(nonce));
      clientNonce = nonce as string;
      ws.send(JSON.stringify({
        type: 'auth-challenge', nonce: daemonNonce, proof: prove(identity, 'daemon', clientNonce, daemonNonce),
      }));
      return false;
    }
    requireProof(message.type === 'auth-proof' &&
      matches(prove(identity, 'client', clientNonce, daemonNonce), message.proof));
    ws.send(JSON.stringify({ type: 'auth-ok' }));
    return true;
  });
}

export interface DaemonApiResponse {
  status: number;
  body: unknown;
}

export interface DaemonApiOptions {
  method?: 'GET' | 'POST';
  body?: Record<string, unknown>;
  timeoutMs?: number;
}

export class DaemonApiChannel {
  private readonly pending = new Map<string, {
    resolve: (response: DaemonApiResponse) => void;
    reject: (error: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }>();

  constructor(private readonly ws: WebSocket) {
    ws.once('close', () => {
      for (const id of [...this.pending.keys()]) this.take(id)?.reject(new Error('REMOTE_DAEMON_NOT_CONNECTED'));
    });
  }

  private take(id: string) {
    const waiter = this.pending.get(id);
    if (!waiter) return undefined;
    this.pending.delete(id);
    clearTimeout(waiter.timer);
    return waiter;
  }

  request(path: string, { method = 'GET', body, timeoutMs = 45_000 }: DaemonApiOptions = {}): Promise<DaemonApiResponse> {
    if (this.ws.readyState !== this.ws.OPEN) return Promise.reject(new Error('REMOTE_DAEMON_NOT_CONNECTED'));
    const id = crypto.randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.take(id)?.reject(new Error('REMOTE_DAEMON_REQUEST_TIMEOUT')), timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer });
      this.ws.send(JSON.stringify({ type: 'api-request', id, method, path, ...(body ? { body } : {}) }), (error) => {
        if (error) this.take(id)?.reject(error);
      });
    });
  }

  settle(message: { id: string; status: number; body?: unknown }): void {
    this.take(message.id)?.resolve({ status: message.status, body: message.body });
  }
}
