import { afterEach, describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type IncomingHttpHeaders, type IncomingMessage } from 'node:http';
import { connect, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { API } from '@cindy/agent-net-protocol';
import { authorization } from '../client.js';
import { generateIdentity, issueCertificate } from '../identity.js';

const cleanups: Array<() => Promise<unknown> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const NETWORK = 'account:owner-account';
const PATH = API + '/directory?a=1';
interface Seen { method?: string; url?: string; headers: IncomingHttpHeaders; trailers: NodeJS.Dict<string>; body: string; }

async function forwarders() {
  const seen: Seen[] = [];
  const record = (req: IncomingMessage, body: string) => {
    seen.push({ method: req.method, url: req.url, headers: req.headers, trailers: req.trailers, body });
  };
  const backend = createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8').on('data', (chunk: string) => { body += chunk; }).on('end', () => { record(req, body); res.end('served'); });
  });
  backend.on('upgrade', (req, socket) => {
    record(req, '');
    socket.on('error', () => socket.destroy());
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
    socket.pipe(socket);
  });
  await new Promise<void>(resolve => backend.listen(0, '127.0.0.1', resolve));
  cleanups.push(() => { backend.closeAllConnections(); return new Promise<void>(resolve => backend.close(() => resolve())); });

  const dataDir = await mkdtemp(path.join(tmpdir(), 'cindy-agent-net-forward-'));
  cleanups.push(() => rm(dataDir, { recursive: true, force: true }));
  const child = spawn(process.execPath, ['--import', 'tsx', fileURLToPath(new URL('./helpers/forwardingProcess.ts', import.meta.url))], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)),
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, FORWARDING_PROCESS_OPTIONS: JSON.stringify({ dataDir, mediaDir: path.join(dataDir, 'media'),
      backendUrl: 'http://127.0.0.1:' + (backend.address() as AddressInfo).port, networkId: NETWORK }) },
  });
  const exited = once(child, 'exit');
  cleanups.push(async () => { child.kill('SIGKILL'); await exited; });
  let stderr = '';
  child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });
  const ready = await Promise.race([
    once(createInterface({ input: child.stdout }), 'line').then(([line]) => String(line)),
    exited.then(() => { throw new Error('forwarding process did not start: ' + stderr); }),
  ]);
  return { ports: JSON.parse(ready.slice('ready '.length)) as Record<'replica' | 'gateway', number>, seen };
}

async function exchange(port: number, request: string, tunnel: boolean): Promise<string> {
  const socket = connect(port, '127.0.0.1');
  let received = '', asked = false;
  socket.on('error', () => {});
  socket.on('data', (chunk: Buffer) => {
    received += chunk.toString('utf8');
    if (!tunnel || !received.includes('\r\n\r\n')) return;
    if (!asked) { asked = true; socket.write('through the tunnel'); }
    if (received.endsWith('through the tunnel')) socket.destroy();
  });
  socket.write(request);
  await once(socket, 'close');
  return received;
}

const kinds = {
  'a request without a body': { method: 'GET', headers: 'Connection: close\r\n', body: '' },
  'a request with a sized body': { method: 'POST', headers: 'Connection: close\r\nContent-Length: 5\r\n', body: 'hello' },
  'a chunked request': { method: 'POST', headers: 'Connection: close\r\nTransfer-Encoding: chunked\r\n', body: '5\r\nhello\r\n0\r\nX-Sum: 1\r\n\r\n' },
  'a WebSocket upgrade': { method: 'GET', body: '', headers: 'Connection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\n'
    + 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n' },
};
const cases = (['replica', 'gateway'] as const).flatMap(via => (Object.keys(kinds) as (keyof typeof kinds)[]).map(kind => ({ via, kind })));

describe('forwarding drops the Trailer header and trailer fields', () => {
  it.each(cases)('keeps everything else unchanged for $kind via $via', async ({ via, kind }) => {
    const { ports, seen } = await forwarders();
    const { method, headers, body } = kinds[kind], tunnel = kind === 'a WebSocket upgrade';
    const identity = generateIdentity('owner');
    const certificate = issueCertificate(generateKeyPairSync('ed25519').privateKey, { networkId: NETWORK, subject: 'owner-account', identity, role: 'owner' });
    const credential = authorization(identity, certificate, method, PATH, body && 'hello');
    const send = (extra: string) => exchange(ports[via], method + ' ' + PATH + ' HTTP/1.1\r\nHost: relay.example\r\nAuthorization: '
      + credential + '\r\nX-Custom: kept\r\n' + headers + extra + '\r\n' + body, tunnel);
    const statusLine = tunnel ? 'HTTP/1.1 101 Switching Protocols' : 'HTTP/1.1 200 OK';

    const plain = await send('');
    expect(plain.split('\r\n')[0]).toBe(statusLine);
    expect(plain).toContain(tunnel ? 'through the tunnel' : 'served');
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ method, url: PATH, trailers: {}, body: body && 'hello',
      headers: { host: 'relay.example', authorization: credential, 'x-custom': 'kept' } });

    expect((await send('Trailer: X-Sum\r\n')).split('\r\n')[0]).toBe(statusLine);
    expect((await send('')).split('\r\n')[0]).toBe(statusLine);
    expect(seen).toEqual([seen[0], seen[0], seen[0]]);
  });
});
