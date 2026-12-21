import { createSocket } from 'node:dgram';
import { once } from 'node:events';
import { isIP } from 'node:net';
import { connect, type TLSSocket } from 'node:tls';

const LOOPBACK = '127.0.0.1';
const MAX_DATAGRAM = 65_507;
const ALLOCATE_REQUEST = 0x0003;
const STUN_COOKIE = 0x2112a442;
let nextWarning = 0;

function warn(stage: 'bind' | 'connect' | 'stream') {
  if (Date.now() < nextWarning) return;
  nextWarning = Date.now() + 60_000;
  console.warn('[cindy-remote-daemon] TURN TLS failed', stage);
}

function frameSize(data: Buffer): number {
  if (data.length < 4) return 0;
  const type = data.readUInt16BE(0);
  const length = data.readUInt16BE(2);
  if (type >= 0x4000 && type <= 0x7fff) return 4 + ((length + 3) & ~3);
  if (type > 0x3fff || length % 4) return -1;
  if (data.length < 8) return 0;
  return data.readUInt32BE(4) === STUN_COOKIE ? 20 + length : -1;
}

export async function openTurnTls(url: string, signal: AbortSignal): Promise<string | null> {
  const match = /^turns:([a-zA-Z0-9.-]+|\[[0-9a-fA-F:]+\]):(\d{1,5})\?transport=tcp$/.exec(url);
  if (!match || signal.aborted) return null;
  const host = match[1].replace(/^\[|\]$/g, '');
  const port = Number(match[2]);
  if (!port || port > 65535) return null;
  const udp = createSocket('udp4');
  let tls: TLSSocket | undefined;
  let sourcePort = 0;
  let closed = false;
  let pending: Buffer | undefined;
  const close = () => {
    if (closed) return;
    closed = true;
    signal.removeEventListener('abort', close);
    tls?.destroy();
    udp.close();
  };
  const fail = () => {
    if (!closed) warn(tls?.authorized ? 'stream' : 'connect');
    close();
  };
  try {
    udp.bind(0, LOOPBACK);
    await once(udp, 'listening');
  } catch {
    warn('bind');
    close();
    return null;
  }
  if (signal.aborted) {
    close();
    return null;
  }
  signal.addEventListener('abort', close, { once: true });
  udp.on('error', fail);
  udp.on('message', (packet, source) => {
    if (closed || source.address !== LOOPBACK || packet.length < 4 || frameSize(packet) !== packet.length) return;
    if (tls) {
      if (source.port === sourcePort && tls.authorized && !tls.writableNeedDrain) tls.write(packet);
      return;
    }
    if (packet.readUInt16BE(0) !== ALLOCATE_REQUEST) return;
    sourcePort = source.port;
    try {
      tls = connect({ host, port, servername: isIP(host) ? undefined : host, rejectUnauthorized: true });
    } catch {
      return fail();
    }
    tls.setTimeout(10_000, fail);
    tls.once('secureConnect', () => {
      if (closed || !tls?.authorized) return fail();
      tls.setTimeout(60_000);
      tls.write(packet);
    });
    tls.on('error', fail);
    tls.once('close', close);
    tls.on('data', (chunk: Buffer) => {
      if (closed) return;
      let data = pending ? Buffer.concat([pending, chunk]) : chunk;
      while (data.length) {
        const size = frameSize(data);
        if (size < 0 || size > MAX_DATAGRAM) return fail();
        if (!size || data.length < size) break;
        if (udp.getSendQueueSize() < MAX_DATAGRAM) udp.send(data.subarray(0, size), sourcePort, LOOPBACK);
        data = data.subarray(size);
      }
      pending = data.length ? data : undefined;
    });
  });
  return `turn:${LOOPBACK}:${udp.address().port}?transport=udp`;
}
