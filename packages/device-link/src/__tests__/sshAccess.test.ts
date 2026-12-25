import { describe, expect, it } from 'vitest';
import {
  REMOTE_INVOKE_ALLOWLIST,
  SSH_ACCESS_ANNOUNCE_CHANNEL,
  SSH_ACCESS_CHANNEL,
  SSH_ACCESS_EXAMPLES,
  SSH_TUNNEL_CHANNEL,
  SSH_TUNNEL_EXAMPLES,
  SSH_TUNNEL_MAX_CHUNK_BYTES,
  SSH_TUNNEL_READ_WAIT_MS,
  bypassInvokeScheduling,
  invokeIntendedHoldMs,
  isBestEffortTeardownInvoke,
  isPeerResetRetryableInvoke,
  isSshAccessHost,
  isSshTunnelCloseInvoke,
  isSshTunnelOpenInvoke,
  isUnlinkedPushChannel,
  parseSshAccessAnnounce,
  parseSshAccessRequest,
  parseSshAccessStatus,
  parseSshEd25519PublicKey,
  parseSshTunnelOpenReply,
  parseSshTunnelReadReply,
  parseSshTunnelRequest,
  parseSshTunnelWriteReply,
  resolveInvokePriority,
  sshAccessErrorCode,
  sshTunnelChunkBytes,
  sshTunnelErrorCode,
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

describe('SSH tunnel wire protocol', () => {
  const ID = 'tunnel_0123456789abcdef';

  it('parses every shared tunnel example to its expected value and rejects every invalid one', () => {
    for (const row of SSH_TUNNEL_EXAMPLES.request.valid) expect(parseSshTunnelRequest(row.input)).toEqual(row.expected);
    for (const input of SSH_TUNNEL_EXAMPLES.request.invalid) expect(parseSshTunnelRequest(input), JSON.stringify(input)?.slice(0, 120)).toBeNull();
    for (const row of SSH_TUNNEL_EXAMPLES.readReply.valid) expect(parseSshTunnelReadReply(row.input, row.offset)).toEqual(row.expected);
    for (const row of SSH_TUNNEL_EXAMPLES.readReply.invalid) expect(parseSshTunnelReadReply(row.input, row.offset)).toBeNull();
  });

  it('bounds a chunk to 32 KiB of strict base64 and answers only the open and write it asked for', () => {
    expect(sshTunnelChunkBytes('')).toBe(0);
    expect(sshTunnelChunkBytes('AAAA')).toBe(3);
    expect(sshTunnelChunkBytes('AA==')).toBe(1);
    expect(sshTunnelChunkBytes('A'.repeat(Math.ceil(SSH_TUNNEL_MAX_CHUNK_BYTES / 3) * 4))).toBeNull();
    expect(sshTunnelChunkBytes('AA-_')).toBeNull();
    expect(parseSshTunnelOpenReply({ tunnelId: ID }, ID)).toEqual({ tunnelId: ID });
    expect(parseSshTunnelOpenReply({ tunnelId: `${ID}x` }, ID)).toBeNull();
    expect(parseSshTunnelWriteReply({ seq: 3 }, 3)).toEqual({ seq: 3 });
    expect(parseSshTunnelWriteReply({ seq: 2 }, 3)).toBeNull();
  });

  it('reads only the defined tunnel error codes out of an IPC error message', () => {
    expect(sshTunnelErrorCode('[SSH_TUNNEL_LIMIT] too many tunnels')).toBe('SSH_TUNNEL_LIMIT');
    expect(sshTunnelErrorCode('[SSH_TUNNEL_SOMETHING_NEW] x')).toBeNull();
    expect(sshTunnelErrorCode('[SSH_ACCESS_INVALID] x')).toBeNull();
    expect(sshTunnelErrorCode(null)).toBeNull();
  });

  it('allowlists the tunnel on the normal lane, holds a read like a long poll and keeps reads off the slot queue', () => {
    const read = { channel: SSH_TUNNEL_CHANNEL, args: [{ action: 'read', tunnelId: ID, offset: 0 }] };
    const write = { channel: SSH_TUNNEL_CHANNEL, args: [{ action: 'write', tunnelId: ID, seq: 0, data: 'AA==' }] };
    expect(REMOTE_INVOKE_ALLOWLIST.has(SSH_TUNNEL_CHANNEL)).toBe(true);
    for (const payload of [read, write]) expect(resolveInvokePriority(payload.channel, undefined, payload.args)).toBe('foreground');
    expect(bypassInvokeScheduling(read)).toBe(true);
    const open = { channel: SSH_TUNNEL_CHANNEL, args: [{ action: 'open', tunnelId: ID }] };
    const close = { channel: SSH_TUNNEL_CHANNEL, args: [{ action: 'close', tunnelId: ID }] };
    expect(bypassInvokeScheduling(close)).toBe(true);
    expect(isSshTunnelOpenInvoke(open.channel, open.args)).toBe(true);
    expect(isSshTunnelOpenInvoke(read.channel, read.args)).toBe(false);
    expect(isSshTunnelOpenInvoke(write.channel, write.args)).toBe(false);
    expect(isSshTunnelOpenInvoke(close.channel, close.args)).toBe(false);
    expect(isSshTunnelCloseInvoke(close.channel, close.args)).toBe(true);
    expect(isBestEffortTeardownInvoke(close.channel, close.args)).toBe(true);
    expect(isSshTunnelCloseInvoke(read.channel, read.args)).toBe(false);
    expect(isSshTunnelCloseInvoke(write.channel, write.args)).toBe(false);
    expect(isBestEffortTeardownInvoke(open.channel, open.args)).toBe(false);
    expect(isBestEffortTeardownInvoke(read.channel, read.args)).toBe(false);
    expect(isBestEffortTeardownInvoke(write.channel, write.args)).toBe(false);
    expect(bypassInvokeScheduling(write)).toBe(false);
    expect(invokeIntendedHoldMs(read.channel, read.args)).toBe(SSH_TUNNEL_READ_WAIT_MS);
    expect(invokeIntendedHoldMs(write.channel, write.args)).toBe(0);
    expect(isPeerResetRetryableInvoke(read.channel, read.args)).toBe(true);
    expect(isPeerResetRetryableInvoke(write.channel, write.args)).toBe(false);
  });
});
