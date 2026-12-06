import { createServer as createHttpServer } from 'node:http';
import { createConnection, createServer as createTcpServer, type AddressInfo, type Socket } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { Agent, fetch as undiciFetch, getGlobalDispatcher, setGlobalDispatcher } from 'undici';

import { createOutboundTransport } from '../outbound-fetch.js';
import { configureUndiciHttp1GlobalDispatcher } from '../undiciHttp1Policy.js';
import { createRefinerHttpDispatcher } from '../../voice-input/refinerHttpDispatcher.js';

interface ParsedClientHello {
  alpn: string[];
  sni: string | null;
}

/** Parses TLS ClientHello SNI (0x0000) and ALPN (0x0010) extensions from raw bytes. */
function parseTlsClientHello(buf: Buffer): ParsedClientHello | null {
  if (buf.length < 9 || buf[0] !== 0x16) return null;
  const recordLen = buf.readUInt16BE(3);
  if (buf.length < 5 + recordLen) return null;
  let offset = 5;
  if (buf[offset] !== 0x01) return null; // ClientHello
  offset += 4; // handshake header
  offset += 2 + 32; // legacy_version + random
  if (offset >= buf.length) return null;
  const sessionIdLen = buf[offset]!;
  offset += 1 + sessionIdLen;
  if (offset + 2 > buf.length) return null;
  const cipherSuitesLen = buf.readUInt16BE(offset);
  offset += 2 + cipherSuitesLen;
  if (offset + 1 > buf.length) return null;
  const compressionLen = buf[offset]!;
  offset += 1 + compressionLen;
  if (offset + 2 > buf.length) return { alpn: [], sni: null };
  const extensionsEnd = Math.min(buf.length, offset + 2 + buf.readUInt16BE(offset));
  offset += 2;

  const alpn: string[] = [];
  let sni: string | null = null;
  while (offset + 4 <= extensionsEnd) {
    const extType = buf.readUInt16BE(offset);
    const extLen = buf.readUInt16BE(offset + 2);
    const extStart = offset + 4;
    const extEnd = extStart + extLen;
    if (extEnd > extensionsEnd) break;

    if (extType === 0x0000 && extLen >= 5) {
      // server_name extension
      let p = extStart + 2; // list length
      while (p + 3 <= extEnd) {
        const nameType = buf[p]!;
        const nameLen = buf.readUInt16BE(p + 1);
        p += 3;
        if (p + nameLen > extEnd) break;
        if (nameType === 0x00) sni = buf.subarray(p, p + nameLen).toString('ascii');
        p += nameLen;
      }
    } else if (extType === 0x0010 && extLen >= 2) {
      // ALPN extension
      let p = extStart + 2; // list length
      while (p + 1 <= extEnd) {
        const protoLen = buf[p]!;
        p += 1;
        if (p + protoLen > extEnd) break;
        alpn.push(buf.subarray(p, p + protoLen).toString('ascii'));
        p += protoLen;
      }
    }
    offset = extEnd;
  }
  return { alpn, sni };
}

/** Captures the first TLS ClientHello on a loopback TCP listener, then closes the socket. */
async function startClientHelloCaptureServer(): Promise<{
  port: number;
  nextHello: () => Promise<ParsedClientHello>;
  close: () => Promise<void>;
}> {
  const pendingResolvers: Array<(hello: ParsedClientHello) => void> = [];
  const captured: ParsedClientHello[] = [];

  const server = createTcpServer((socket: Socket) => {
    const chunks: Buffer[] = [];
    socket.on('data', (chunk) => {
      chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
      const parsed = parseTlsClientHello(Buffer.concat(chunks));
      if (!parsed) return;
      socket.destroy();
      const resolve = pendingResolvers.shift();
      if (resolve) resolve(parsed);
      else captured.push(parsed);
    });
    socket.on('error', () => {});
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;

  return {
    port,
    nextHello: () => {
      const queued = captured.shift();
      if (queued) return Promise.resolve(queued);
      return new Promise<ParsedClientHello>((resolve) => {
        pendingResolvers.push(resolve);
      });
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

/** Minimal HTTP CONNECT proxy forwarding every CONNECT tunnel to `targetPort` on 127.0.0.1. */
async function startHttpConnectProxy(targetPort: number): Promise<{
  url: string;
  close: () => Promise<void>;
}> {
  const server = createHttpServer();
  server.on('connect', (_req, clientSocket, head) => {
    const upstream = createConnection({ host: '127.0.0.1', port: targetPort }, () => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length > 0) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    upstream.on('error', () => clientSocket.destroy());
    clientSocket.on('error', () => upstream.destroy());
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

/** Minimal no-auth SOCKS5 proxy forwarding every CONNECT command to `targetPort` on 127.0.0.1. */
async function startSocks5Proxy(targetPort: number): Promise<{
  url: string;
  close: () => Promise<void>;
}> {
  const server = createTcpServer((clientSocket) => {
    let stage: 'greeting' | 'request' | 'tunnel' = 'greeting';
    let upstream: Socket | null = null;
    clientSocket.on('data', (chunk) => {
      if (stage === 'greeting') {
        stage = 'request';
        clientSocket.write(Buffer.from([0x05, 0x00]));
        return;
      }
      if (stage === 'request') {
        stage = 'tunnel';
        upstream = createConnection({ host: '127.0.0.1', port: targetPort }, () => {
          clientSocket.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]));
          upstream!.pipe(clientSocket);
        });
        upstream.on('error', () => clientSocket.destroy());
        return;
      }
      if (upstream) upstream.write(chunk);
    });
    clientSocket.on('error', () => upstream?.destroy());
    clientSocket.on('close', () => upstream?.destroy());
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `socks5://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

const silentLog = { warn: () => {}, debug: () => {} };

describe('undici HTTP/1.1-only policy (prevents node:http2 SendPendingData OOM)', () => {
  const originalGlobalDispatcher = getGlobalDispatcher();
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    setGlobalDispatcher(originalGlobalDispatcher);
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn().catch(() => {});
    }
  });

  it('proves bare undici v8 Agent offers h2 while configureUndiciHttp1GlobalDispatcher pins ALPN to http/1.1', async () => {
    const capture = await startClientHelloCaptureServer();
    cleanups.push(() => capture.close());

    // Control: bare undici v8 Agent advertises h2 by default.
    const defaultAgent = new Agent();
    cleanups.push(() => defaultAgent.close());
    const controlHelloPromise = capture.nextHello();
    await undiciFetch(`https://127.0.0.1:${capture.port}/control`, { dispatcher: defaultAgent }).catch(() => {});
    const controlHello = await controlHelloPromise;
    expect(controlHello.alpn).toContain('h2');

    // Fix: global dispatcher installed at desktop startup advertises HTTP/1.1 only.
    const installed = configureUndiciHttp1GlobalDispatcher();
    cleanups.push(() => installed.close());
    const globalHelloPromise = capture.nextHello();
    await undiciFetch(`https://127.0.0.1:${capture.port}/global`).catch(() => {});
    const globalHello = await globalHelloPromise;
    expect(globalHello.alpn).toEqual(['http/1.1']);
  });

  it('keeps outbound-fetch direct, HTTP CONNECT proxy, and SOCKS5 proxy paths on HTTP/1.1 while preserving SNI', async () => {
    const capture = await startClientHelloCaptureServer();
    cleanups.push(() => capture.close());
    const httpProxy = await startHttpConnectProxy(capture.port);
    cleanups.push(() => httpProxy.close());
    const socksProxy = await startSocks5Proxy(capture.port);
    cleanups.push(() => socksProxy.close());

    // 1. Direct outboundUndiciFetch path (no global dispatcher override needed).
    const directTransport = createOutboundTransport(async () => null, silentLog);
    cleanups.push(async () => directTransport.resetOutboundFetchStateForTest());
    const directHelloPromise = capture.nextHello();
    await directTransport.outboundUndiciFetch(`https://127.0.0.1:${capture.port}/direct`).catch(() => {});
    const directHello = await directHelloPromise;
    expect(directHello.alpn).toEqual(['http/1.1']);

    // 2. HTTP CONNECT proxy path: ALPN must exclude h2 AND SNI must still carry the upstream hostname.
    const httpProxyTransport = createOutboundTransport(async () => httpProxy.url, silentLog);
    cleanups.push(async () => httpProxyTransport.resetOutboundFetchStateForTest());
    const httpProxyHelloPromise = capture.nextHello();
    await httpProxyTransport.outboundUndiciFetch('https://api.cindy.test/v1/check').catch(() => {});
    const httpProxyHello = await httpProxyHelloPromise;
    expect(httpProxyHello.alpn).toEqual(['http/1.1']);
    expect(httpProxyHello.sni).toBe('api.cindy.test');

    // 3. SOCKS5 proxy path: ALPN must exclude h2 AND SNI must carry the upstream hostname.
    const socksTransport = createOutboundTransport(async () => socksProxy.url, silentLog);
    cleanups.push(async () => socksTransport.resetOutboundFetchStateForTest());
    const socksHelloPromise = capture.nextHello();
    await socksTransport.outboundUndiciFetch('https://socks.cindy.test/v1/check').catch(() => {});
    const socksHello = await socksHelloPromise;
    expect(socksHello.alpn).toEqual(['http/1.1']);
    expect(socksHello.sni).toBe('socks.cindy.test');
  });

  it('pins createRefinerHttpDispatcher to HTTP/1.1', async () => {
    const capture = await startClientHelloCaptureServer();
    cleanups.push(() => capture.close());

    const refinerDispatcher = createRefinerHttpDispatcher();
    cleanups.push(() => refinerDispatcher.close());
    const helloPromise = capture.nextHello();
    await undiciFetch(`https://127.0.0.1:${capture.port}/refine`, { dispatcher: refinerDispatcher }).catch(() => {});
    const hello = await helloPromise;
    expect(hello.alpn).toEqual(['http/1.1']);
  });

  it('keeps a 307 redirect from a proxy to direct HTTPS on HTTP/1.1 in Node Host', async () => {
    const capture = await startClientHelloCaptureServer();
    cleanups.push(capture.close);
    const directUrl = `https://127.0.0.1:${capture.port}/direct`;
    const redirectServer = createHttpServer((request, response) => {
      request.resume();
      request.on('end', () => {
        response.writeHead(307, { location: directUrl, connection: 'close' });
        response.end();
      });
    });
    await new Promise<void>((resolve) => redirectServer.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => new Promise<void>((resolve) => redirectServer.close(() => resolve())));
    const proxy = await startSocks5Proxy((redirectServer.address() as AddressInfo).port);
    cleanups.push(proxy.close);
    const transport = createOutboundTransport(async () => proxy.url, silentLog);
    cleanups.push(async () => transport.resetOutboundFetchStateForTest());
    // Host uses the npm undici default unless a dispatcher is passed explicitly.
    const defaultAgent = new Agent();
    cleanups.push(() => defaultAgent.close());
    setGlobalDispatcher(defaultAgent);

    const redirected = transport.outboundUndiciFetch('http://proxy-target.cindy.test/start', {
      method: 'POST',
      body: 'payload',
      signal: AbortSignal.timeout(2_000),
    });
    await expect(redirected).rejects.toMatchObject({ cause: { code: 'ECONNRESET' } });
    expect((await capture.nextHello()).alpn).toEqual(['http/1.1']);
  });
});
