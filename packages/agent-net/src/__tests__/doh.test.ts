/**
 * 测试价值
 * - 生产入口与可观察结果：跨平台无 Node 依赖的 `resolveUdpServerPortable` / `resolveHostViaFetchDoh` / `isFakeIp` / `parseDohIpv4`
 *   （被 Desktop `stun.ts` 与 Mobile `agentNetRuntime.ts` 共用），验证普通/局域网域名直通不走外部 DoH、Fake-IP `198.18.0.0/15` 经直连 IP DoH 避让、
 *   以及 DoH 失败或系统 DNS 超时时的安全回退。
 * - Bug／规则依据：透明代理 Fake-IP 避让规则（Desktop `stun.ts` 2026-11-22），同步覆盖移动端 STUN 与中转 UDP 解析。
 * - 现有覆盖缺口：此前仅测试 Node 侧 `stun.ts`，缺少跨平台 fetch-based DoH 竞速与私有局域网直通测试。
 * - 最小失败输入：正常/局域网解析、`198.18.0.42` 命中 Fake-IP、单 DoH 500 竞速回退与超时回退。
 * - tier：unit（全内存 mock fetch，实测 < 20ms）。
 */
import { describe, expect, it, vi } from 'vitest';
import {
  isFakeIp, isIpv4Literal, parseDohIpv4, resolveHostViaFetchDoh, resolveUdpServerPortable, splitHostPort,
} from '../doh.js';

describe('portable Fake-IP and DoH UDP server resolution', () => {
  it('validates IPv4 literals, Fake-IP 198.18.0.0/15, splitHostPort, and DoH JSON parsing', () => {
    expect(isIpv4Literal('192.168.1.1')).toBe(true);
    expect(isIpv4Literal('0.0.0.0')).toBe(true);
    expect(isIpv4Literal('01.2.3.4')).toBe(false);
    expect(isIpv4Literal('256.0.0.1')).toBe(false);
    expect(isIpv4Literal('2001:db8::1')).toBe(false);

    expect(isFakeIp('198.18.0.1')).toBe(true);
    expect(isFakeIp('198.19.255.254')).toBe(true);
    expect(isFakeIp('198.17.0.1')).toBe(false);
    expect(isFakeIp('198.20.0.1')).toBe(false);
    expect(isFakeIp('203.0.113.10')).toBe(false);

    expect(splitHostPort('relay.example.com:3478')).toEqual(['relay.example.com', 3478]);
    expect(splitHostPort('[2001:db8::1]:3478')).toEqual(['2001:db8::1', 3478]);

    expect(parseDohIpv4(JSON.stringify({
      Status: 0,
      Answer: [
        { type: 5, data: 'alias.example.' },
        { type: 1, data: '198.18.1.2' },
        { type: 1, data: '203.0.113.42' },
      ],
    }))).toBe('203.0.113.42');
    expect(parseDohIpv4(JSON.stringify({ Status: 3, Answer: [{ type: 1, data: '203.0.113.42' }] }))).toBeNull();
    expect(parseDohIpv4('not-json')).toBeNull();
  });

  it('passes IP literals and normal or private LAN system DNS answers through without calling DoH', async () => {
    const systemLookup = vi.fn(async (host: string) => (host === 'nas.local' ? '192.168.68.59' : '203.0.113.9'));
    const resolveReal = vi.fn(async () => '1.2.3.4');

    expect(await resolveUdpServerPortable('203.0.113.1:3478', { systemLookup, resolveReal })).toBe('203.0.113.1:3478');
    expect(await resolveUdpServerPortable('[2001:db8::1]:3478', { systemLookup, resolveReal })).toBe('[2001:db8::1]:3478');
    expect(await resolveUdpServerPortable('nas.local:3478', { systemLookup, resolveReal })).toBe('192.168.68.59:3478');
    expect(await resolveUdpServerPortable('relay.example.com:3478', { systemLookup, resolveReal })).toBe('203.0.113.9:3478');
    expect(resolveReal).not.toHaveBeenCalled();
  });

  it('bypasses Fake-IP 198.18.0.0/15 via DoH and falls back cleanly on DoH failure or lookup timeout', async () => {
    const fetchMock = vi.fn(async (url: string | URL | Request) => {
      const target = String(url);
      if (target.startsWith('https://223.5.5.5/')) {
        return new Response('server error', { status: 500 });
      }
      return new Response(JSON.stringify({ Status: 0, Answer: [{ type: 1, data: '198.51.100.77' }] }), { status: 200 });
    }) as unknown as typeof fetch;

    expect(await resolveUdpServerPortable('relay.example.com:3478', {
      systemLookup: async () => '198.18.0.42',
      fetchImpl: fetchMock,
    })).toBe('198.51.100.77:3478');
    expect(fetchMock).toHaveBeenCalled();

    // When DoH returns no usable real IPv4, keep the system lookup result rather than throwing.
    expect(await resolveUdpServerPortable('relay.example.com:3478', {
      systemLookup: async () => '198.19.0.12',
      resolveReal: async () => null,
    })).toBe('198.19.0.12:3478');

    // When system DNS returns null or times out, return the original host:port for engine fallback.
    expect(await resolveUdpServerPortable('slow.example.com:3478', {
      systemLookup: () => new Promise<string | null>(() => undefined),
      timeoutMs: 10,
    })).toBe('slow.example.com:3478');

    // Direct resolveHostViaFetchDoh aborts/returns null if all endpoints fail.
    expect(await resolveHostViaFetchDoh('relay.example.com', {
      fetchImpl: vi.fn(async () => { throw new Error('offline'); }) as unknown as typeof fetch,
      timeoutMs: 50,
    })).toBeNull();
  });
});
