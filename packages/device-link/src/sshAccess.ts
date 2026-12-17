export const SSH_ACCESS_CHANNEL = 'device-link:ssh-access:v1';
export const SSH_ACCESS_ANNOUNCE_CHANNEL = 'device-link:ssh-access:announce';
export const SSH_ACCESS_VERSION = 1;
export const SSH_ACCESS_MAX_ADDRESSES = 8;
export const SSH_ACCESS_MAX_HOST_KEYS = 6;
export const SSH_ACCESS_MAX_KEY_TEXT_CHARS = 4096;

export type SshAccessRequest =
  | { action: 'status' }
  | { action: 'enroll'; requestId: string; publicKey: string }
  | { action: 'withdraw'; requestId: string };

export type SshAccessBlock = 'SSHD_UNREACHABLE' | 'REMOTE_LOGIN_OFF' | 'AUTHORIZED_KEYS_UNSUPPORTED' | 'PLATFORM_UNSUPPORTED';
export type SshAccessParsedBlock = SshAccessBlock | 'UNKNOWN';

export type SshAccessAddressKind = 'public' | 'lan' | 'mdns';
export interface SshAccessAddress { kind: SshAccessAddressKind; host: string }

export interface SshAccessEndpoint {
  user: string;
  port: number;
  addresses: SshAccessAddress[];
  hostKeys: string[];
}

export type SshAccessTransport = 'tunnel';

export interface SshAccessStatus<Block = SshAccessBlock> {
  version: number;
  enabled: boolean;
  blocked: Block | null;
  authorized: boolean;
  revision: number;
  endpoint: SshAccessEndpoint | null;
  transports?: SshAccessTransport[];
}

export interface SshAccessAnnounce {
  version: number;
  enabled: boolean;
  revision: number;
  authorized: boolean;
}

export type SshAccessErrorCode =
  | 'SSH_ACCESS_DISABLED'
  | 'SSH_ACCESS_INVALID'
  | 'SSH_ACCESS_KEY_IN_USE'
  | 'SSH_ACCESS_UNAVAILABLE'
  | 'SSH_ACCESS_WRITE_FAILED';

const REQUEST_ID = /^[A-Za-z0-9_-]{8,64}$/;
const ED25519_BASE64 = /^AAAAC3NzaC1lZDI1NTE5AAAAI[A-P][A-Za-z0-9+/]{42}$/;
const HOST_KEY = /^(?:ssh-ed25519|ecdsa-sha2-nistp(?:256|384|521)|ssh-rsa) [A-Za-z0-9+/]{16,1400}={0,2}$/;
const USER = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$/;
const IPV4 = /^(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;
const IPV6 = /^[0-9A-Fa-f:.]{2,45}$/;
const DNS_LABEL = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000a-\u001f\u007f]/;

const record = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;

export function isSshAccessHost(host: unknown): host is string {
  if (typeof host !== 'string' || !host || host.length > 253) return false;
  if (IPV4.test(host)) return true;
  if (host.includes(':')) return IPV6.test(host) && (host.match(/:/g)?.length ?? 0) >= 2;
  const name = host.endsWith('.') ? host.slice(0, -1) : host;
  return !!name && !/^[\d.]+$/.test(name) && name.split('.').every((label) => DNS_LABEL.test(label));
}

export function parseSshEd25519PublicKey(text: unknown): { publicKey: string; comment: string | null } | null {
  if (typeof text !== 'string' || text.length > SSH_ACCESS_MAX_KEY_TEXT_CHARS) return null;
  const line = text.replace(/\r?\n$/, '').replace(/^[ \t]+|[ \t]+$/g, '');
  if (!line || CONTROL.test(line)) return null;
  const match = /^ssh-ed25519[ \t]+(\S+)(?:[ \t]+(.*))?$/.exec(line);
  if (!match || !ED25519_BASE64.test(match[1]!)) return null;
  const comment = match[2]?.trim() || null;
  return { publicKey: `ssh-ed25519 ${match[1]}`, comment };
}

export function parseSshAccessRequest(value: unknown): SshAccessRequest | null {
  const root = record(value);
  if (!root) return null;
  if (root.action === 'status') return { action: 'status' };
  const requestId = typeof root.requestId === 'string' && REQUEST_ID.test(root.requestId) ? root.requestId : null;
  if (!requestId) return null;
  if (root.action === 'withdraw') return { action: 'withdraw', requestId };
  if (root.action !== 'enroll') return null;
  const key = parseSshEd25519PublicKey(root.publicKey);
  if (!key || key.comment !== null || key.publicKey !== root.publicKey) return null;
  return { action: 'enroll', requestId, publicKey: key.publicKey };
}

function parseEndpoint(value: unknown): SshAccessEndpoint | null {
  const root = record(value);
  if (!root || typeof root.user !== 'string' || !USER.test(root.user)) return null;
  const port = root.port;
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65_535) return null;
  const addresses: SshAccessAddress[] = [];
  for (const item of Array.isArray(root.addresses) ? root.addresses : []) {
    const row = record(item);
    if (!row || (row.kind !== 'public' && row.kind !== 'lan' && row.kind !== 'mdns') || !isSshAccessHost(row.host)) continue;
    if (addresses.some((known) => known.host === row.host)) continue;
    addresses.push({ kind: row.kind, host: row.host });
    if (addresses.length === SSH_ACCESS_MAX_ADDRESSES) break;
  }
  const hostKeys: string[] = [];
  for (const key of Array.isArray(root.hostKeys) ? root.hostKeys : []) {
    if (typeof key !== 'string' || !HOST_KEY.test(key) || hostKeys.includes(key)) continue;
    hostKeys.push(key);
    if (hostKeys.length === SSH_ACCESS_MAX_HOST_KEYS) break;
  }
  return { user: root.user, port, addresses, hostKeys };
}

const isRevision = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

export function parseSshAccessStatus(value: unknown): SshAccessStatus<SshAccessParsedBlock> | null {
  const root = record(value);
  if (!root || typeof root.enabled !== 'boolean' || typeof root.authorized !== 'boolean' || !isRevision(root.revision)) return null;
  const blocked = root.blocked === null || root.blocked === undefined ? null
    : root.blocked === 'SSHD_UNREACHABLE' || root.blocked === 'REMOTE_LOGIN_OFF'
      || root.blocked === 'AUTHORIZED_KEYS_UNSUPPORTED' || root.blocked === 'PLATFORM_UNSUPPORTED'
      ? root.blocked : 'UNKNOWN';
  const transports: SshAccessTransport[] = Array.isArray(root.transports) && root.transports.includes('tunnel') ? ['tunnel'] : [];
  return {
    version: typeof root.version === 'number' ? root.version : SSH_ACCESS_VERSION,
    enabled: root.enabled,
    blocked,
    authorized: root.authorized,
    revision: root.revision,
    endpoint: root.endpoint === null || root.endpoint === undefined ? null : parseEndpoint(root.endpoint),
    ...(transports.length ? { transports } : {}),
  };
}

export function parseSshAccessAnnounce(value: unknown): SshAccessAnnounce | null {
  const root = record(value);
  if (!root || typeof root.enabled !== 'boolean' || typeof root.authorized !== 'boolean' || !isRevision(root.revision)) return null;
  return {
    version: typeof root.version === 'number' ? root.version : SSH_ACCESS_VERSION,
    enabled: root.enabled,
    revision: root.revision,
    authorized: root.authorized,
  };
}

export function sshAccessErrorCode(message: unknown): SshAccessErrorCode | null {
  const match = typeof message === 'string' ? /\[(SSH_ACCESS_[A-Z_]+)\]/.exec(message) : null;
  const code = match?.[1];
  return code === 'SSH_ACCESS_DISABLED' || code === 'SSH_ACCESS_INVALID' || code === 'SSH_ACCESS_KEY_IN_USE'
    || code === 'SSH_ACCESS_UNAVAILABLE' || code === 'SSH_ACCESS_WRITE_FAILED' ? code : null;
}

const KEY_A = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIJfYPtO9L0UmsOJcs+BJ3iMNHFGtQIONiQHLRdZfuvr7';
const KEY_B = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMaGP9ZBWsUOAER5H5Zf4eYmzMBURk1Zj2heBDSMKSOi';
const ENDPOINT: SshAccessEndpoint = {
  user: 'ubuntu',
  port: 22,
  addresses: [{ kind: 'public', host: '203.0.113.7' }, { kind: 'lan', host: '10.0.0.5' }, { kind: 'mdns', host: 'studio.local' }],
  hostKeys: [KEY_B],
};

export const SSH_ACCESS_EXAMPLES = {
  publicKey: {
    valid: [
      { input: KEY_A, expected: { publicKey: KEY_A, comment: null } },
      { input: `${KEY_A} dash@laptop\n`, expected: { publicKey: KEY_A, comment: 'dash@laptop' } },
      { input: `  ${KEY_B}\twork key  `, expected: { publicKey: KEY_B, comment: 'work key' } },
    ],
    invalid: [
      '',
      `from="10.0.0.1" ${KEY_A}`,
      `command="/bin/true" ${KEY_A}`,
      `${KEY_A}\n${KEY_B}`,
      `${KEY_A}\r\n\r\n`,
      `${KEY_A} bad\u0000comment`,
      'ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAAAgQDP863DXU2kt+JxGl4OIGkm5niIiGGWywhJGTjR7FoN',
      'sk-ssh-ed25519@openssh.com AAAAGnNrLXNzaC1lZDI1NTE5QG9wZW5zc2guY29tAAAAIJfYPtO9L0UmsOJcs+BJ3iMNHFGtQIONiQHLRdZfuvr7',
      'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIJfYPtO9L0UmsOJcs+BJ3iMNHFGtQIONiQHLRdZfuvr',
      'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIJfYPtO9L0UmsOJcs+BJ3iMNHFGtQIONiQHLRdZfuvr7==',
      'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAQJfYPtO9L0UmsOJcs+BJ3iMNHFGtQIONiQHLRdZfuvr7',
      `${KEY_A} ${'x'.repeat(SSH_ACCESS_MAX_KEY_TEXT_CHARS)}`,
    ],
  },
  request: {
    valid: [
      { input: { action: 'status' }, expected: { action: 'status' } },
      { input: { action: 'status', future: true }, expected: { action: 'status' } },
      { input: { action: 'enroll', requestId: 'enroll-0001', publicKey: KEY_A }, expected: { action: 'enroll', requestId: 'enroll-0001', publicKey: KEY_A } },
      { input: { action: 'withdraw', requestId: 'withdraw_0001' }, expected: { action: 'withdraw', requestId: 'withdraw_0001' } },
    ],
    invalid: [
      null,
      [],
      { action: 'unknown' },
      { action: 'enroll', requestId: 'short', publicKey: KEY_A },
      { action: 'enroll', requestId: 'enroll-0001', publicKey: `${KEY_A} comment` },
      { action: 'enroll', requestId: 'enroll-0001', publicKey: `${KEY_A}\n` },
      { action: 'enroll', requestId: 'enroll-0001', publicKey: `no-pty ${KEY_A}` },
      { action: 'enroll', requestId: 'enroll-0001' },
      { action: 'withdraw', requestId: 'has space 0001' },
      { action: 'withdraw' },
    ],
  },
  status: {
    valid: [
      {
        input: { version: 1, enabled: true, blocked: null, authorized: true, revision: 42, endpoint: ENDPOINT },
        expected: { version: 1, enabled: true, blocked: null, authorized: true, revision: 42, endpoint: ENDPOINT },
      },
      {
        input: {
          version: 2, enabled: true, blocked: 'NEW_REASON', authorized: false, revision: 0, extra: { a: 1 },
          endpoint: { ...ENDPOINT, addresses: [{ kind: 'relay', host: 'r.example.com' }, { kind: 'lan', host: 'fd00::5' }] },
        },
        expected: {
          version: 2, enabled: true, blocked: 'UNKNOWN', authorized: false, revision: 0,
          endpoint: { ...ENDPOINT, addresses: [{ kind: 'lan', host: 'fd00::5' }] },
        },
      },
      {
        input: {
          version: 1, enabled: true, blocked: null, authorized: true, revision: 7,
          endpoint: { ...ENDPOINT, addresses: [{ kind: 'lan', host: 'a.local\nProxyCommand evil' }], hostKeys: [`${KEY_A}\nHost *`] },
        },
        expected: {
          version: 1, enabled: true, blocked: null, authorized: true, revision: 7,
          endpoint: { ...ENDPOINT, addresses: [], hostKeys: [] },
        },
      },
      {
        input: { version: 1, enabled: true, blocked: null, authorized: true, revision: 8, endpoint: { ...ENDPOINT, user: 'root\nHost *' } },
        expected: { version: 1, enabled: true, blocked: null, authorized: true, revision: 8, endpoint: null },
      },
      {
        input: { version: 1, enabled: false, blocked: 'PLATFORM_UNSUPPORTED', authorized: false, revision: 3, endpoint: null },
        expected: { version: 1, enabled: false, blocked: 'PLATFORM_UNSUPPORTED', authorized: false, revision: 3, endpoint: null },
      },
      {
        input: { version: 1, enabled: true, blocked: null, authorized: true, revision: 11, endpoint: ENDPOINT, transports: ['quic', 'tunnel', 'tunnel'] },
        expected: { version: 1, enabled: true, blocked: null, authorized: true, revision: 11, endpoint: ENDPOINT, transports: ['tunnel'] },
      },
      {
        input: { version: 1, enabled: true, blocked: null, authorized: true, revision: 12, endpoint: ENDPOINT, transports: 'tunnel' },
        expected: { version: 1, enabled: true, blocked: null, authorized: true, revision: 12, endpoint: ENDPOINT },
      },
    ],
    invalid: [
      null,
      { enabled: 'yes', blocked: null, authorized: true, revision: 1, endpoint: null },
      { enabled: true, blocked: null, authorized: true, revision: -1, endpoint: null },
      { enabled: true, blocked: null, authorized: true, revision: 1.5, endpoint: null },
      { enabled: true, blocked: null, revision: 1, endpoint: null },
    ],
  },
  announce: {
    valid: [
      { input: { version: 1, enabled: true, revision: 9, authorized: false }, expected: { version: 1, enabled: true, revision: 9, authorized: false } },
      { input: { enabled: false, revision: 0, authorized: false, extra: 'x' }, expected: { version: 1, enabled: false, revision: 0, authorized: false } },
    ],
    invalid: [null, { enabled: true, revision: '9', authorized: false }, { enabled: true, revision: 9 }],
  },
} as const;
