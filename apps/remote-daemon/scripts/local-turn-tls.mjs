import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createSocket } from 'node:dgram';
import { once } from 'node:events';
import { createServer as createHttpServer } from 'node:http';
import { createServer } from 'node:net';
import path from 'node:path';
import { getCACertificates, setDefaultCACertificates } from 'node:tls';
import { createTurnIngress } from '../../../packages/device-link-relay/src/turnIngress.ts';

export async function localTurnTls(root, turn) {
  const generated = spawnSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=localhost',
    '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', '-', '-out', '-',
  ], { encoding: 'utf8' });
  assert.equal(generated.status, 0, 'OpenSSL must generate a temporary test certificate');
  const cert = generated.stdout.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/)?.[0];
  assert.ok(cert);
  const original = getCACertificates('default');
  const socketPath = process.platform === 'win32' ? '\\\\.\\pipe\\cindy-turn-' + randomUUID() : path.join(root, 't');
  const port = Number(/^turn:127\.0\.0\.1:(\d+)\?transport=udp$/.exec(turn.urls[0])?.[1]);
  assert.ok(port);
  const connections = new Set();
  const allocations = new Set();
  const backend = createServer(stream => {
    connections.add(stream);
    const udp = createSocket('udp4');
    allocations.add(udp);
    stream.on('error', () => stream.destroy());
    stream.on('close', () => { connections.delete(stream); udp.removeAllListeners('message'); });
    udp.on('error', () => stream.destroy());
    udp.on('message', packet => {
      stream.write(packet.subarray(0, 2));
      stream.write(packet.subarray(2));
    });
    udp.connect(port, '127.0.0.1', () => {
      let data = Buffer.alloc(0);
      stream.on('data', chunk => {
        data = Buffer.concat([data, chunk]);
        while (data.length >= 4) {
          const length = data.readUInt16BE(2);
          const size = data[0] < 64 ? 20 + length : 4 + Math.ceil(length / 4) * 4;
          if (data.length < size) break;
          udp.send(data.subarray(0, size));
          data = data.subarray(size);
        }
      });
    });
  });
  const ingress = createTurnIngress({ key: generated.stdout, cert }, createHttpServer(), socketPath);
  const close = () => {
    setDefaultCACertificates(original);
    ingress.closeConnections();
    ingress.server.close();
    for (const stream of connections) stream.destroy();
    for (const udp of allocations) udp.close();
    backend.close();
  };
  try {
    backend.listen(socketPath);
    await once(backend, 'listening');
    ingress.server.listen(0, '127.0.0.1');
    await once(ingress.server, 'listening');
    const url = `turns:127.0.0.1:${ingress.server.address().port}?transport=tcp`;
    return {
      server: { ...turn, urls: [url] },
      async checkUntrusted(attempt) {
        const rejected = once(ingress.server, 'tlsClientError', { signal: AbortSignal.timeout(5000) });
        await Promise.all([rejected, attempt()]);
        assert.equal(allocations.size, 0);
        setDefaultCACertificates([...original, cert]);
      },
      close,
    };
  } catch (error) {
    close();
    throw error;
  }
}
