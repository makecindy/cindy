import { describe, expect, it } from 'vitest';
import {
  REMOTE_INVOKE_ALLOWLIST,
  SSH_ACCESS_ANNOUNCE_CHANNEL,
  SSH_ACCESS_CHANNEL,
  SSH_ACCESS_EXAMPLES,
  isSshAccessHost,
  isUnlinkedPushChannel,
  parseSshAccessAnnounce,
  parseSshAccessRequest,
  parseSshAccessStatus,
  parseSshEd25519PublicKey,
  resolveInvokePriority,
  sshAccessErrorCode,
} from '../index.js';

describe('SSH access wire protocol', () => {
  it('parses every shared valid example to its expected value and rejects every invalid one', () => {
    for (const row of SSH_ACCESS_EXAMPLES.publicKey.valid) expect(parseSshEd25519PublicKey(row.input), row.input).toEqual(row.expected);
    for (const input of SSH_ACCESS_EXAMPLES.publicKey.invalid) expect(parseSshEd25519PublicKey(input), JSON.stringify(input)).toBeNull();
    for (const row of SSH_ACCESS_EXAMPLES.request.valid) expect(parseSshAccessRequest(row.input)).toEqual(row.expected);
    for (const input of SSH_ACCESS_EXAMPLES.request.invalid) expect(parseSshAccessRequest(input), JSON.stringify(input)).toBeNull();
    for (const row of SSH_ACCESS_EXAMPLES.status.valid) expect(parseSshAccessStatus(row.input)).toEqual(row.expected);
    for (const input of SSH_ACCESS_EXAMPLES.status.invalid) expect(parseSshAccessStatus(input), JSON.stringify(input)).toBeNull();
    for (const row of SSH_ACCESS_EXAMPLES.announce.valid) expect(parseSshAccessAnnounce(row.input)).toEqual(row.expected);
    for (const input of SSH_ACCESS_EXAMPLES.announce.invalid) expect(parseSshAccessAnnounce(input), JSON.stringify(input)).toBeNull();
  });

  it('accepts only host names and addresses that cannot carry SSH config syntax', () => {
    for (const host of ['10.0.0.5', '203.0.113.7', 'fd00::5', '2001:db8::1', 'studio.local', 'host-1.example.com.'])
      expect(isSshAccessHost(host), host).toBe(true);
    for (const host of ['', 'a b', 'a.local\nHostName x', '-bad.example', '999.1.1.1', 'fe80::1%en0', 'x'.repeat(254), '1.2.3'])
      expect(isSshAccessHost(host), JSON.stringify(host)).toBe(false);
  });

  it('reads only the defined SSH access error codes out of an IPC error message', () => {
    expect(sshAccessErrorCode('[SSH_ACCESS_KEY_IN_USE] key belongs to another device')).toBe('SSH_ACCESS_KEY_IN_USE');
    expect(sshAccessErrorCode('[SSH_ACCESS_SOMETHING_NEW] x')).toBeNull();
    expect(sshAccessErrorCode('[AGENT_NET_SWITCH_BUSY] x')).toBeNull();
    expect(sshAccessErrorCode(undefined)).toBeNull();
  });

  it('registers the invoke as an allowlisted background request and the announce as a link-free push', () => {
    expect(REMOTE_INVOKE_ALLOWLIST.has(SSH_ACCESS_CHANNEL)).toBe(true);
    expect(REMOTE_INVOKE_ALLOWLIST.has(SSH_ACCESS_ANNOUNCE_CHANNEL)).toBe(false);
    expect(resolveInvokePriority(SSH_ACCESS_CHANNEL, undefined, [{ action: 'enroll' }])).toBe('background');
    expect(isUnlinkedPushChannel(SSH_ACCESS_ANNOUNCE_CHANNEL)).toBe(true);
    expect(isUnlinkedPushChannel(SSH_ACCESS_CHANNEL)).toBe(false);
  });
});
