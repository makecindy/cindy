import { createServer as createHttpServer, request as httpRequest, type Server as HttpServer } from 'node:http';
import { createServer as createHttpsServer, request as httpsRequest } from 'node:https';
import { generate as generateSelfSignedCert } from 'selfsigned';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';

import type { OutboundProxyTarget } from './outbound-proxy.js';
import { ipv6ToBytes, socks5Connect, Socks5HttpAgent, Socks5HttpsAgent } from './socks5.js';
import { listenOnAvailableLoopbackPort } from './test-loopback-server.js';
import { startSocks5Stub as startStub, type Socks5Stub, type Socks5StubOptions } from './test-socks5-stub.js';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function startSocks5Stub(options: Socks5StubOptions = {}): Promise<Socks5Stub> {
  const stub = await startStub(options);
  cleanups.push(() => stub.close());
  return stub;
}

function target(port: number, credentials?: { username: string; password: string }): OutboundProxyTarget {
  return {
    kind: 'socks5',
    url: `socks5://127.0.0.1:${port}`,
    hostname: '127.0.0.1',
    port,
    ...credentials,
  };
}

describe('ipv6ToBytes', () => {
  it('expands compressed forms and embedded IPv4', () => {
    expect(ipv6ToBytes('::1')?.toString('hex')).toBe('00000000000000000000000000000001');
    expect(ipv6ToBytes('2001:db8::1')?.toString('hex')).toBe('20010db8000000000000000000000001');
    expect(ipv6ToBytes('::ffff:1.2.3.4')?.toString('hex')).toBe('00000000000000000000ffff01020304');
    expect(ipv6ToBytes('fe80::1%en0')?.toString('hex')).toBe('fe800000000000000000000000000001');
    expect(ipv6ToBytes('2001:0db8:0000:0000:0000:0000:0000:0001')?.toString('hex'))
      .toBe('20010db8000000000000000000000001');
  });

  it('rejects malformed input instead of emitting a wrong address', () => {
    expect(ipv6ToBytes('2001:db8')).toBeNull();
    expect(ipv6ToBytes('gggg::1')).toBeNull();
    expect(ipv6ToBytes('1:2:3:4:5:6:7:8:9')).toBeNull();
  });
});

describe('socks5Connect', () => {
  it('hands the destination domain to the proxy verbatim (ATYP=0x03, no local DNS)', async () => {
    const stub = await startSocks5Stub();
    const socket = await socks5Connect(target(stub.port), 'llm-proxy.example.invalid', 443);
    socket.destroy();

    expect(stub.requests).toEqual([{ atyp: 0x03, host: 'llm-proxy.example.invalid', port: 443 }]);
    expect(stub.offeredMethods).toEqual([[0x00]]);
  });

  it('encodes IPv4 / IPv6 literals with their own address types', async () => {
    const v4 = await startSocks5Stub();
    (await socks5Connect(target(v4.port), '93.184.216.34', 8443)).destroy();
    expect(v4.requests).toEqual([{ atyp: 0x01, host: '93.184.216.34', port: 8443 }]);

    const v6 = await startSocks5Stub();
    (await socks5Connect(target(v6.port), '2001:db8::1', 443)).destroy();
    expect(v6.requests).toEqual([{ atyp: 0x04, host: '2001:db8:0:0:0:0:0:1', port: 443 }]);
  });

  it('strips IPv6 brackets before classifying the destination', async () => {
    const stub = await startSocks5Stub();
    (await socks5Connect(target(stub.port), '[2001:db8::1]', 443)).destroy();
    expect(stub.requests).toEqual([{ atyp: 0x04, host: '2001:db8:0:0:0:0:0:1', port: 443 }]);
  });

  it('performs RFC 1929 username/password authentication with raw credentials', async () => {
    const stub = await startSocks5Stub({ requireAuth: true });
    const socket = await socks5Connect(
      target(stub.port, { username: 'user', password: 'p@ss' }),
      'upstream.invalid',
      443,
    );
    socket.destroy();

    expect(stub.offeredMethods).toEqual([[0x00, 0x02]]);
    expect(stub.credentials).toEqual([{ username: 'user', password: 'p@ss' }]);
  });

  it('reads bound addresses of every reply type so tunnel bytes stay clean', async () => {
    for (const replyAddressType of ['ipv4', 'domain', 'ipv6'] as const) {
      const upstream = createHttpServer((_req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ replyAddressType }));
      });
      const upstreamPort = await listenOnAvailableLoopbackPort(upstream);
      cleanups.push(() => new Promise<void>((r) => upstream.close(() => r())));
      const stub = await startSocks5Stub({ tunnelToPort: upstreamPort, replyAddressType });
      const agent = new Socks5HttpAgent(target(stub.port));
      cleanups.push(() => agent.destroy());

      const body = await new Promise<string>((resolve, reject) => {
        const req = httpRequest({ host: 'upstream.invalid', port: 80, path: '/probe', agent }, (res) => {
          let text = '';
          res.setEncoding('utf8');
          res.on('data', (chunk: string) => { text += chunk; });
          res.on('end', () => resolve(text));
        });
        req.on('error', reject);
        req.end();
      });
      expect(JSON.parse(body)).toEqual({ replyAddressType });
    }
  });

  it('surfaces authentication failure, method rejection, refusal and unreachable proxies distinctly', async () => {
    const authFail = await startSocks5Stub({ requireAuth: true, authShouldFail: true });
    await expect(socks5Connect(target(authFail.port, { username: 'u', password: 'bad' }), 'x.invalid', 443))
      .rejects.toThrow(/rejected the username\/password credentials/);

    const noMethod = await startSocks5Stub({ rejectAllMethods: true });
    await expect(socks5Connect(target(noMethod.port), 'x.invalid', 443))
      .rejects.toThrow(/requires authentication but none is configured/);

    const refused = await startSocks5Stub({ replyCode: 0x05 });
    await expect(socks5Connect(target(refused.port), 'x.invalid', 443))
      .rejects.toThrow(/CONNECT x\.invalid:443 failed: connection refused/);

    const hostUnreachable = await startSocks5Stub({ replyCode: 0x04 });
    await expect(socks5Connect(target(hostUnreachable.port), 'x.invalid', 443))
      .rejects.toThrow(/CONNECT x\.invalid:443 failed: host unreachable/);

    await expect(socks5Connect(target(1), 'x.invalid', 443))
      .rejects.toThrow(/outbound proxy socks5:\/\/127\.0\.0\.1:1 unreachable/);
  });

  it('fails fast on credentials too long for the RFC 1929 length prefix', async () => {
    const stub = await startSocks5Stub({ requireAuth: true });
    await expect(socks5Connect(target(stub.port, { username: 'u'.repeat(256), password: 'p' }), 'x.invalid', 443))
      .rejects.toThrow(/credentials exceed the RFC 1929 limit of 255 bytes/);
    await expect(socks5Connect(target(stub.port, { username: 'u', password: 'p'.repeat(256) }), 'x.invalid', 443))
      .rejects.toThrow(/credentials exceed the RFC 1929 limit of 255 bytes/);
  });

  it('rejects an auth reply whose subnegotiation version is not 0x01', async () => {
    const stub = await startSocks5Stub({ requireAuth: true, authReplyVersion: 0x05 });
    await expect(socks5Connect(target(stub.port, { username: 'u', password: 'p' }), 'x.invalid', 443))
      .rejects.toThrow(/unexpected auth subnegotiation version 0x05/);
  });

  it('fails immediately when the proxy hangs up mid-handshake instead of waiting for the timeout', async () => {
    const stub = await startSocks5Stub({ closeAfterConnect: true });
    await expect(socks5Connect(target(stub.port), 'x.invalid', 443))
      .rejects.toThrow(/closed the connection during the SOCKS5 handshake/);
    expect(stub.requests).toEqual([{ atyp: 0x03, host: 'x.invalid', port: 443 }]);
  });

  it('rejects destinations that cannot be encoded instead of sending a truncated one', async () => {
    const stub = await startSocks5Stub();
    await expect(socks5Connect(target(stub.port), `${'a'.repeat(256)}.invalid`, 443))
      .rejects.toThrow(/cannot encode destination/);
  });
});

describe('Socks5HttpAgent', () => {
  it('sends origin-form requests to the real upstream (no absolute-form, no Host rewrite)', async () => {
    const seen: Array<{ url: string; host?: string }> = [];
    const upstream = createHttpServer((req, res) => {
      seen.push({ url: req.url ?? '', host: req.headers.host });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    const upstreamPort = await listenOnAvailableLoopbackPort(upstream);
    cleanups.push(() => new Promise<void>((r) => upstream.close(() => r())));
    const stub = await startSocks5Stub({ tunnelToPort: upstreamPort });
    const agent = new Socks5HttpAgent(target(stub.port));
    cleanups.push(() => agent.destroy());

    const status = await new Promise<number>((resolve, reject) => {
      const req = httpRequest({ host: 'gateway.invalid', port: 8080, path: '/v1/messages', agent }, (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode ?? 0));
      });
      req.on('error', reject);
      req.end();
    });

    expect(status).toBe(200);
    expect(seen).toEqual([{ url: '/v1/messages', host: 'gateway.invalid:8080' }]);
    expect(stub.requests).toEqual([{ atyp: 0x03, host: 'gateway.invalid', port: 8080 }]);
  });
});

describe('Socks5HttpsAgent', () => {
  let tlsKey = '';
  let tlsCert = '';
  beforeAll(async () => {
    const pems = await generateSelfSignedCert([{ name: 'commonName', value: 'upstream.test' }], {
      keySize: 2048,
      algorithm: 'sha256',
      extensions: [
        { name: 'basicConstraints', cA: true },
        { name: 'subjectAltName', altNames: [{ type: 2, value: 'upstream.test' }] },
      ],
    });
    tlsKey = pems.private;
    tlsCert = pems.cert;
  });

  it('completes end-to-end TLS over the tunnel and reuses the keep-alive connection', async () => {
    const tls = createHttpsServer({ key: tlsKey, cert: tlsCert }, (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    const tlsPort = await listenOnAvailableLoopbackPort(tls as unknown as HttpServer);
    cleanups.push(() => new Promise<void>((r) => tls.close(() => r())));
    const stub = await startSocks5Stub({ tunnelToPort: tlsPort });
    const agent = new Socks5HttpsAgent(target(stub.port));
    cleanups.push(() => agent.destroy());

    const request = (): Promise<number> => new Promise<number>((resolve, reject) => {
      const req = httpsRequest(
        { host: '127.0.0.1', port: tlsPort, path: '/probe', agent, ca: tlsCert, servername: 'upstream.test' },
        (res) => {
          res.resume();
          res.on('end', () => resolve(res.statusCode ?? 0));
        },
      );
      req.on('error', reject);
      req.end();
    });

    expect(await request()).toBe(200);
    expect(await request()).toBe(200);
    expect(stub.requests).toEqual([{ atyp: 0x01, host: '127.0.0.1', port: tlsPort }]);
  });

  it('surfaces handshake failures as request errors', async () => {
    const stub = await startSocks5Stub({ replyCode: 0x02 });
    const agent = new Socks5HttpsAgent(target(stub.port));
    cleanups.push(() => agent.destroy());

    await expect(new Promise<number>((resolve, reject) => {
      const req = httpsRequest({ host: 'upstream.invalid', port: 443, path: '/probe', agent }, (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode ?? 0));
      });
      req.on('error', reject);
      req.end();
    })).rejects.toThrow(/CONNECT upstream\.invalid:443 failed: connection not allowed by ruleset/);
  });
});
