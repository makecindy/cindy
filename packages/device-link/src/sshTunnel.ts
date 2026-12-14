export const SSH_TUNNEL_CHANNEL = 'device-link:ssh-tunnel:v1';
export const SSH_TUNNEL_TRANSPORT = 'tunnel';
export const SSH_TUNNEL_MAX_CHUNK_BYTES = 32 * 1024;
export const SSH_TUNNEL_MAX_PER_CONTROLLER = 4;
export const SSH_TUNNEL_READ_WAIT_MS = 10_000;

export type SshTunnelRequest =
  | { action: 'open'; tunnelId: string }
  | { action: 'write'; tunnelId: string; seq: number; data: string }
  | { action: 'read'; tunnelId: string; offset: number }
  | { action: 'close'; tunnelId: string };

export interface SshTunnelOpenReply { tunnelId: string }
export interface SshTunnelWriteReply { seq: number }
export interface SshTunnelReadReply { offset: number; data: string; eof: boolean }
export interface SshTunnelCloseReply { closed: true }

export type SshTunnelErrorCode =
  | 'SSH_TUNNEL_UNAVAILABLE'
  | 'SSH_TUNNEL_INVALID'
  | 'SSH_TUNNEL_LIMIT'
  | 'SSH_TUNNEL_CLOSED';

const TUNNEL_ID = /^[A-Za-z0-9_-]{16,64}$/;
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;
const MAX_CHUNK_CHARS = Math.ceil(SSH_TUNNEL_MAX_CHUNK_BYTES / 3) * 4;

const record = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;

const isCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

export function isSshTunnelId(value: unknown): value is string {
  return typeof value === 'string' && TUNNEL_ID.test(value);
}

export function sshTunnelChunkBytes(data: unknown): number | null {
  if (typeof data !== 'string' || data.length > MAX_CHUNK_CHARS || data.length % 4 !== 0 || !BASE64.test(data)) return null;
  const padding = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0;
  const bytes = (data.length / 4) * 3 - padding;
  return bytes <= SSH_TUNNEL_MAX_CHUNK_BYTES ? bytes : null;
}

export function parseSshTunnelRequest(value: unknown): SshTunnelRequest | null {
  const root = record(value);
  if (!root || !isSshTunnelId(root.tunnelId)) return null;
  const tunnelId = root.tunnelId;
  switch (root.action) {
    case 'open': return { action: 'open', tunnelId };
    case 'close': return { action: 'close', tunnelId };
    case 'read': return isCount(root.offset) ? { action: 'read', tunnelId, offset: root.offset } : null;
    case 'write': {
      const bytes = sshTunnelChunkBytes(root.data);
      return isCount(root.seq) && bytes !== null && bytes > 0 ? { action: 'write', tunnelId, seq: root.seq, data: root.data as string } : null;
    }
    default: return null;
  }
}

export function parseSshTunnelOpenReply(value: unknown, tunnelId: string): SshTunnelOpenReply | null {
  const root = record(value);
  return root && root.tunnelId === tunnelId ? { tunnelId } : null;
}

export function parseSshTunnelWriteReply(value: unknown, seq: number): SshTunnelWriteReply | null {
  const root = record(value);
  return root && root.seq === seq ? { seq } : null;
}

export function parseSshTunnelReadReply(value: unknown, offset: number): SshTunnelReadReply | null {
  const root = record(value);
  if (!root || root.offset !== offset || typeof root.eof !== 'boolean' || sshTunnelChunkBytes(root.data) === null) return null;
  return { offset, data: root.data as string, eof: root.eof };
}

export function sshTunnelErrorCode(message: unknown): SshTunnelErrorCode | null {
  const match = typeof message === 'string' ? /\[(SSH_TUNNEL_[A-Z_]+)\]/.exec(message) : null;
  const code = match?.[1];
  return code === 'SSH_TUNNEL_UNAVAILABLE' || code === 'SSH_TUNNEL_INVALID' || code === 'SSH_TUNNEL_LIMIT' || code === 'SSH_TUNNEL_CLOSED'
    ? code : null;
}

function requestAction(channel: string, args: readonly unknown[] | undefined): unknown {
  if (channel !== SSH_TUNNEL_CHANNEL) return undefined;
  return record(args?.[0])?.action;
}

export function isSshTunnelOpenInvoke(channel: string, args: readonly unknown[] | undefined): boolean {
  return requestAction(channel, args) === 'open';
}

export function isSshTunnelReadInvoke(channel: string, args: readonly unknown[] | undefined): boolean {
  return requestAction(channel, args) === 'read';
}

export function isSshTunnelCloseInvoke(channel: string, args: readonly unknown[] | undefined): boolean {
  return requestAction(channel, args) === 'close';
}

export function isSshTunnelUnscheduledInvoke(channel: string, args: readonly unknown[] | undefined): boolean {
  const action = requestAction(channel, args);
  return action === 'read' || action === 'close';
}

export function sshTunnelInvokeHoldMs(channel: string, args: readonly unknown[] | undefined): number {
  return isSshTunnelReadInvoke(channel, args) ? SSH_TUNNEL_READ_WAIT_MS : 0;
}

const ID = 'tunnel_0123456789abcdef';
const FULL_CHUNK = 'A'.repeat(MAX_CHUNK_CHARS - 4) + 'AAA=';

export const SSH_TUNNEL_EXAMPLES = {
  request: {
    valid: [
      { input: { action: 'open', tunnelId: ID }, expected: { action: 'open', tunnelId: ID } },
      { input: { action: 'open', tunnelId: ID, future: 1 }, expected: { action: 'open', tunnelId: ID } },
      { input: { action: 'write', tunnelId: ID, seq: 0, data: 'U1NILTIuMC0=' }, expected: { action: 'write', tunnelId: ID, seq: 0, data: 'U1NILTIuMC0=' } },
      { input: { action: 'write', tunnelId: ID, seq: 7, data: 'AA==' }, expected: { action: 'write', tunnelId: ID, seq: 7, data: 'AA==' } },
      { input: { action: 'read', tunnelId: ID, offset: 0 }, expected: { action: 'read', tunnelId: ID, offset: 0 } },
      { input: { action: 'read', tunnelId: ID, offset: 65_536 }, expected: { action: 'read', tunnelId: ID, offset: 65_536 } },
      { input: { action: 'close', tunnelId: ID }, expected: { action: 'close', tunnelId: ID } },
    ],
    invalid: [
      null,
      [],
      { action: 'open' },
      { action: 'open', tunnelId: 'short' },
      { action: 'open', tunnelId: `${ID}/../x` },
      { action: 'connect', tunnelId: ID, host: '10.0.0.5', port: 22 },
      { action: 'write', tunnelId: ID, seq: 0, data: '' },
      { action: 'write', tunnelId: ID, seq: -1, data: 'AA==' },
      { action: 'write', tunnelId: ID, seq: 1.5, data: 'AA==' },
      { action: 'write', tunnelId: ID, seq: 0, data: 'AA=' },
      { action: 'write', tunnelId: ID, seq: 0, data: 'A\nA=' },
      { action: 'write', tunnelId: ID, seq: 0, data: `${FULL_CHUNK}AAAA` },
      { action: 'write', tunnelId: ID, seq: 0 },
      { action: 'read', tunnelId: ID },
      { action: 'read', tunnelId: ID, offset: '0' },
    ],
  },
  readReply: {
    valid: [
      { offset: 0, input: { offset: 0, data: '', eof: false }, expected: { offset: 0, data: '', eof: false } },
      { offset: 9, input: { offset: 9, data: FULL_CHUNK, eof: true, extra: 1 }, expected: { offset: 9, data: FULL_CHUNK, eof: true } },
    ],
    invalid: [
      { offset: 0, input: null },
      { offset: 0, input: { offset: 4, data: '', eof: false } },
      { offset: 0, input: { offset: 0, data: '', eof: 'no' } },
      { offset: 0, input: { offset: 0, data: `${FULL_CHUNK}AAAA`, eof: false } },
    ],
  },
} as const;
