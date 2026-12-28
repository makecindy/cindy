import type { HostIpcEntry, HostIpcSchema } from '../hostIpcRegistry.js';

const bool = { type: 'boolean' } as const;
const text = { type: 'string' } as const;
const number = { type: 'number' } as const;
const sessions = { type: 'object', properties: {
  at: number, supported: bool, terminated: number, unmapped: number,
} } as const;
const endpoint = { type: 'object', nullable: true, properties: {
  user: text, port: number, hostKeys: { type: 'array', items: text },
  addresses: { type: 'array', items: { type: 'object', properties: {
    kind: { ...text, enum: ['public', 'lan', 'mdns'] }, host: text,
  } } },
} } as const;
const state = { type: 'object', properties: {
  supported: bool, remoteControlEnabled: bool, setting: bool, defaultSetting: bool,
  customized: bool, cloudGuest: bool, enabled: bool, endpoint,
  blocked: { ...text, nullable: true, enum: ['SSHD_UNREACHABLE', 'REMOTE_LOGIN_OFF', 'AUTHORIZED_KEYS_UNSUPPORTED', 'PLATFORM_UNSUPPORTED'] },
  devices: { type: 'array', items: { type: 'object', properties: {
    deviceId: text, deviceName: { ...text, optional: true }, fingerprint: text, enrolledAt: number, active: bool,
  } } },
  manualKeys: { type: 'array', items: { type: 'object', properties: {
    fingerprint: text, label: text, addedAt: number, active: bool,
  } } },
  recordUnreadable: bool, lastSessionCleanup: { ...sessions, nullable: true }, endsDeviceSessions: bool,
} } as const;

function request(operation: string, fields: Record<string, HostIpcSchema> = {}): HostIpcSchema {
  return { type: 'object', properties: { operation: { ...text, enum: [operation] }, ...fields } };
}

export const localSshAccessEntry = {
  channel: 'ssh-access:request', contractVersion: 1, audience: ['local'], sender: 'trusted-app-renderer',
  nativeOnly: true, documentScope: 'connection', access: 'write', awaitsAcceptedWork: true,
  params: [{ type: 'oneOf', variants: [
    request('read'),
    request('set-enabled', { enabled: { ...bool, nullable: true } }),
    request('add-key', { publicKey: { ...text, maxLength: 4096 }, label: { ...text, optional: true, maxLength: 256 } }),
    request('remove-key', { fingerprint: text }),
    request('remove-device', { deviceId: { ...text, maxLength: 128 } }),
    request('end-sessions'),
  ] }],
  result: { type: 'oneOf', variants: [
    state,
    { type: 'object', properties: { state, fingerprint: text } },
    { type: 'object', properties: {
      state, revoked: bool, sessions: { ...sessions, nullable: true }, pending: { ...bool, optional: true, literal: true },
    } },
    { type: 'object', properties: { state, sessions } },
  ] },
} as const satisfies HostIpcEntry;
