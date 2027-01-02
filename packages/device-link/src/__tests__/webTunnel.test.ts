import { describe, expect, it } from 'vitest';
import {
  REMOTE_INVOKE_ALLOWLIST,
  WEB_TUNNEL_CHANNEL,
  WEB_TUNNEL_EXAMPLES,
  WEB_TUNNEL_READ_WAIT_MS,
  bypassInvokeScheduling,
  invokeIntendedHoldMs,
  isBestEffortTeardownInvoke,
  isPeerResetRetryableInvoke,
  isWebTunnelLinkInvoke,
  parseWebTunnelAuthorizeReply,
  parseWebTunnelRequest,
  resolveInvokePriority,
  textMentionsWebAddress,
  webTunnelAddress,
  webTunnelErrorCode,
} from '../index.js';

const tunnelId = 'tunnel_0123456789abcdef';
const grantId = 'grant_0123456789abcdef0';
const READ = [{ action: 'read', tunnelId, offset: 0 }];
const WRITE = [{ action: 'write', tunnelId, seq: 0, data: 'AA==' }];
const OPEN = [{ action: 'open', tunnelId, grantId }];
const AUTHORIZE = [{ action: 'authorize', sessionId: 'task-1', host: 'localhost', port: 5173 }];
const CLOSE = [{ action: 'close', tunnelId }];
const RELEASE = [{ action: 'release', grantId }];

describe('web tunnel wire format', () => {
  it('parses the shared examples and refuses every other host, port or shape', () => {
    for (const { input, expected } of WEB_TUNNEL_EXAMPLES.request.valid) expect(parseWebTunnelRequest(input)).toEqual(expected);
    for (const input of WEB_TUNNEL_EXAMPLES.request.invalid) expect(parseWebTunnelRequest(input), JSON.stringify(input)).toBeNull();
    expect(parseWebTunnelRequest({ ...AUTHORIZE[0], pluginPreview: true })).toEqual({ ...AUTHORIZE[0], pluginPreview: true });
    expect(parseWebTunnelRequest({ ...AUTHORIZE[0], pluginPreview: false })).toBeNull();
    expect(parseWebTunnelAuthorizeReply({ grantId, linkedOrigins: [] })).toEqual({ grantId, linkedOrigins: [] });
    expect(parseWebTunnelAuthorizeReply({ grantId, later: true })).toEqual({ grantId });
    expect(parseWebTunnelAuthorizeReply({ grantId: '../x' })).toBeNull();
    const linkedOrigins = ['http://127.0.0.1:8792', 'http://localhost'];
    expect(parseWebTunnelAuthorizeReply({ grantId, linkedOrigins })).toEqual({ grantId, linkedOrigins });
    for (const invalid of [
      ['http://127.0.0.1:8792/'], ['http://127.0.0.1:8792', 'http://127.0.0.1:8792'], ['http://10.0.0.5:1'], ['https://localhost:1'],
      ['http://localhost:80'], [1, 2, 3, 4].map((port) => `http://localhost:${port}`), 'http://localhost:1',
    ]) expect(parseWebTunnelAuthorizeReply({ grantId, linkedOrigins: invalid }), JSON.stringify(invalid)).toEqual({ grantId });
    expect(webTunnelErrorCode('[WEB_TUNNEL_LIMIT] four')).toBe('WEB_TUNNEL_LIMIT');
    expect(webTunnelErrorCode('[WEB_TUNNEL_SECRET] x')).toBeNull();
  });

  it.each([
    ['http://localhost:5173/app?x=1#top', { host: 'localhost', port: 5173 }],
    ['http://127.0.0.1:8080', { host: '127.0.0.1', port: 8080 }],
    ['http://LOCALHOST/', { host: 'localhost', port: 80 }],
    ['https://localhost:5173/', null],
    ['http://[::1]:5173/', null],
    ['http://0.0.0.0:5173/', null],
    ['http://127.0.0.2:5173/', null],
    ['http://192.0.2.10:5173/', null],
    ['http://localhost.example.com:5173/', null],
    ['http://user:secret@localhost:5173/', null],
    ['http://localhost:0/', null],
    ['file:///tmp/index.html', null],
    ['not a url', null],
    [undefined, null],
  ])('reads %s as %o', (url, expected) => {
    expect(webTunnelAddress(url)).toEqual(expected);
  });

  it.each([
    ['Ready at http://localhost:5173.', 5173, true],
    ['{"text":"line\\nhttp://localhost:5173\\nnext"}', 5173, true],
    ['[open](http://LocalHost:5173/app)', 5173, true],
    ['打开 http://localhost:5173，然后登录', 5173, true],
    ['http://localhost:51730', 5173, false],
    ['http://localhost:5173.example.com', 5173, false],
    ['http://localhost:5173@example.com', 5173, false],
    ['https://localhost:5173', 5173, false],
    ['localhost:5173', 5173, false],
    ['http://127.0.0.1:5173', 5173, false],
    ['http://localhost/', 80, true],
    ['http://localhost:80/', 80, true],
    ['http://localhost:8080/', 80, false],
    ['http://localhost.example.com/', 80, false],
  ])('finds the address in %s on port %i: %s', (text, port, expected) => {
    expect(textMentionsWebAddress(text, { host: 'localhost', port })).toBe(expected);
  });
});

describe('web tunnel invoke policy', () => {
  it('is allowed as an ordinary channel and keeps long reads and teardown out of the queue', () => {
    expect(REMOTE_INVOKE_ALLOWLIST.has(WEB_TUNNEL_CHANNEL)).toBe(true);
    for (const args of [READ, CLOSE, RELEASE]) expect(bypassInvokeScheduling({ channel: WEB_TUNNEL_CHANNEL, args })).toBe(true);
    for (const args of [WRITE, OPEN, AUTHORIZE]) expect(bypassInvokeScheduling({ channel: WEB_TUNNEL_CHANNEL, args })).toBe(false);
    expect(resolveInvokePriority(WEB_TUNNEL_CHANNEL)).toBe(resolveInvokePriority('device-link:ssh-tunnel:v1'));
  });

  it('holds and replays only reads, and opens the link only for authorize and open', () => {
    expect(invokeIntendedHoldMs(WEB_TUNNEL_CHANNEL, READ)).toBe(WEB_TUNNEL_READ_WAIT_MS);
    expect(invokeIntendedHoldMs(WEB_TUNNEL_CHANNEL, WRITE)).toBe(0);
    expect([READ, WRITE, OPEN, AUTHORIZE, CLOSE, RELEASE].map((args) => isPeerResetRetryableInvoke(WEB_TUNNEL_CHANNEL, args)))
      .toEqual([true, false, false, false, false, false]);
    expect([READ, WRITE, OPEN, AUTHORIZE, CLOSE, RELEASE].map((args) => isWebTunnelLinkInvoke(WEB_TUNNEL_CHANNEL, args)))
      .toEqual([false, false, true, true, false, false]);
    expect([READ, WRITE, OPEN, AUTHORIZE, CLOSE, RELEASE].map((args) => isBestEffortTeardownInvoke(WEB_TUNNEL_CHANNEL, args)))
      .toEqual([false, false, false, false, true, true]);
  });
});
