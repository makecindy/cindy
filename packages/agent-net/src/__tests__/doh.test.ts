import { describe, expect, it, vi } from 'vitest';
import {
  isFakeIp, isIpv4Literal, parseDohIpv4, parseDohIpv4All, resolveHostViaFetchDoh, resolveHostsViaFetchDoh,
  resolveUdpServerCandidatesPortable, resolveUdpServerPortable, selectRelayServerAddress, splitHostPort,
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
        { type: 1, data: '198.51.100.88' },
        { type: 1, data: '203.0.113.42' },
      ],
    }))).toBe('203.0.113.42');
    expect(parseDohIpv4All(JSON.stringify({
      Status: 0,
      Answer: [
        { type: 5, data: 'alias.example.' },
        { type: 1, data: '198.18.1.2' },
        { type: 1, data: '203.0.113.42' },
        { type: 1, data: '198.51.100.88' },
        { type: 1, data: '203.0.113.42' },
      ],
    }))).toEqual(['203.0.113.42', '198.51.100.88']);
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
      return new Response(JSON.stringify({
        Status: 0,
        Answer: [
          { type: 1, data: '198.51.100.77' },
          { type: 1, data: '203.0.113.88' },
          { type: 1, data: '198.51.100.77' },
        ],
      }), { status: 200 });
    }) as unknown as typeof fetch;

    expect(await resolveUdpServerPortable('relay.example.com:3478', {
      systemLookup: async () => '198.18.0.42',
      fetchImpl: fetchMock,
    })).toBe('198.51.100.77:3478');
    expect(await resolveUdpServerCandidatesPortable('relay.example.com:3478', {
      systemLookup: async () => '198.18.0.42',
      fetchImpl: fetchMock,
    })).toEqual(['198.51.100.77:3478', '203.0.113.88:3478']);
    expect(await resolveHostsViaFetchDoh('relay.example.com', { fetchImpl: fetchMock })).toEqual(['198.51.100.77', '203.0.113.88']);
    expect(fetchMock).toHaveBeenCalled();

    expect(selectRelayServerAddress('A', ['A', 'B', 'C'], true)).toBe('B');
    expect(selectRelayServerAddress('B', ['B', 'A', 'C'], true)).toBe('C');
    expect(selectRelayServerAddress('C', ['C', 'B', 'A'], true)).toBe('A');

    expect(await resolveUdpServerPortable('relay.example.com:3478', {
      systemLookup: async () => '198.19.0.12',
      resolveReal: async () => null,
    })).toBe('198.19.0.12:3478');

    expect(await resolveUdpServerPortable('slow.example.com:3478', {
      systemLookup: () => new Promise<string | null>(() => undefined),
      timeoutMs: 10,
    })).toBe('slow.example.com:3478');

    expect(await resolveHostViaFetchDoh('relay.example.com', {
      fetchImpl: vi.fn(async () => { throw new Error('offline'); }) as unknown as typeof fetch,
      timeoutMs: 50,
    })).toBeNull();
  });
});
