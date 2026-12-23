import { Agent as HttpAgent, type ClientRequestArgs } from 'node:http';
import { Agent as HttpsAgent, type AgentOptions } from 'node:https';
import { connect as netConnect, isIPv4, isIPv6, type Socket, type TcpSocketConnectOpts } from 'node:net';
import type { Duplex } from 'node:stream';

import {
  formatAuthority,
  SOCKS5_CREDENTIAL_MAX_BYTES,
  stripIpv6Brackets,
  type OutboundProxyTarget,
} from './outbound-proxy.js';

const SOCKS5_HANDSHAKE_TIMEOUT_MS = 15 * 1000;

const SOCKS5_CONNECT_ATTEMPT_TIMEOUT_MS = 2500;

const VERSION = 0x05;
const AUTH_NONE = 0x00;
const AUTH_USERPASS = 0x02;
const AUTH_NONE_ACCEPTABLE = 0xff;
const USERPASS_SUBNEGOTIATION_VERSION = 0x01;
const CMD_CONNECT = 0x01;
const ATYP_IPV4 = 0x01;
const ATYP_DOMAIN = 0x03;
const ATYP_IPV6 = 0x04;
const REP_SUCCEEDED = 0x00;

function replyErrorText(rep: number): string {
  switch (rep) {
    case 0x01: return 'general SOCKS server failure';
    case 0x02: return 'connection not allowed by ruleset';
    case 0x03: return 'network unreachable';
    case 0x04: return 'host unreachable';
    case 0x05: return 'connection refused';
    case 0x06: return 'TTL expired';
    case 0x07: return 'command not supported';
    case 0x08: return 'address type not supported';
    default: return `unknown reply code 0x${rep.toString(16).padStart(2, '0')}`;
  }
}

export function ipv6ToBytes(address: string): Buffer | null {
  const bare = address.split('%')[0];
  const doubleColon = bare.indexOf('::');
  const headText = doubleColon === -1 ? bare : bare.slice(0, doubleColon);
  const tailText = doubleColon === -1 ? '' : bare.slice(doubleColon + 2);

  const toGroups = (text: string): number[] | null => {
    if (!text) return [];
    const groups: number[] = [];
    for (const part of text.split(':')) {
      if (!part) return null;
      if (part.includes('.')) {
        if (!isIPv4(part)) return null;
        const octets = part.split('.').map(Number);
        groups.push((octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]);
        continue;
      }
      if (!/^[0-9a-fA-F]{1,4}$/.test(part)) return null;
      groups.push(parseInt(part, 16));
    }
    return groups;
  };

  const head = toGroups(headText);
  const tail = toGroups(tailText);
  if (!head || !tail) return null;
  const fill = 8 - head.length - tail.length;
  if (doubleColon === -1 ? fill !== 0 : fill < 0) return null;
  const groups = [...head, ...new Array<number>(Math.max(fill, 0)).fill(0), ...tail];
  if (groups.length !== 8) return null;
  const out = Buffer.alloc(16);
  groups.forEach((group, i) => out.writeUInt16BE(group, i * 2));
  return out;
}

function encodeDestination(rawHost: string): Buffer | null {
  const host = stripIpv6Brackets(rawHost);
  if (isIPv4(host)) {
    return Buffer.concat([Buffer.of(ATYP_IPV4), Buffer.from(host.split('.').map(Number))]);
  }
  if (isIPv6(host)) {
    const bytes = ipv6ToBytes(host);
    return bytes ? Buffer.concat([Buffer.of(ATYP_IPV6), bytes]) : null;
  }
  const domain = Buffer.from(host, 'utf8');
  if (domain.length === 0 || domain.length > 255) return null;
  return Buffer.concat([Buffer.of(ATYP_DOMAIN, domain.length), domain]);
}

function boundAddressLength(atyp: number, domainLength: number): number | null {
  if (atyp === ATYP_IPV4) return 4;
  if (atyp === ATYP_IPV6) return 16;
  if (atyp === ATYP_DOMAIN) return domainLength;
  return null;
}

function createSocketReader(socket: Socket): {
  read: (n: number) => Promise<Buffer>;
  fail: (err: Error) => void;
  release: () => void;
} {
  let buffered: Buffer = Buffer.alloc(0);
  let waiter: { need: number; resolve: (b: Buffer) => void; reject: (e: Error) => void } | null = null;
  let terminalError: Error | null = null;

  const settleIfReady = (): void => {
    if (!waiter || buffered.length < waiter.need) return;
    const { need, resolve } = waiter;
    waiter = null;
    resolve(buffered.subarray(0, need));
    buffered = buffered.subarray(need);
  };
  const onData = (chunk: Buffer): void => {
    buffered = buffered.length === 0 ? chunk : Buffer.concat([buffered, chunk]);
    settleIfReady();
  };
  socket.on('data', onData);

  return {
    read(n: number): Promise<Buffer> {
      return new Promise<Buffer>((resolve, reject) => {
        if (terminalError) { reject(terminalError); return; }
        if (waiter) { reject(new Error('socks5: concurrent read')); return; }
        waiter = { need: n, resolve, reject };
        settleIfReady();
      });
    },
    fail(err: Error): void {
      terminalError ??= err;
      const pending = waiter;
      waiter = null;
      pending?.reject(err);
    },
    release(): void {
      socket.off('data', onData);
      if (buffered.length > 0 && !socket.destroyed) socket.unshift(buffered);
    },
  };
}

export interface Socks5ConnectOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
}

export async function socks5Connect(
  proxy: OutboundProxyTarget,
  destHost: string,
  destPort: number,
  options?: Socks5ConnectOptions,
): Promise<Socket> {
  const authority = formatAuthority(destHost, destPort);
  const fail = (message: string, cause?: unknown): Error =>
    new Error(`outbound proxy ${proxy.url} ${message}`, cause === undefined ? undefined : { cause });

  if (options?.signal?.aborted) {
    throw fail(`CONNECT ${authority} aborted`);
  }

  const destination = encodeDestination(destHost);
  if (!destination) throw fail(`cannot encode destination ${authority}`);

  const timeoutMs = options?.timeoutMs ?? SOCKS5_HANDSHAKE_TIMEOUT_MS;
  const connectOptions: TcpSocketConnectOpts & { autoSelectFamilyAttemptTimeout?: number } = {
    host: proxy.hostname,
    port: proxy.port,
    autoSelectFamilyAttemptTimeout: Math.min(SOCKS5_CONNECT_ATTEMPT_TIMEOUT_MS, timeoutMs),
  };
  const socket = netConnect(connectOptions);
  socket.setNoDelay(true);
  const reader = createSocketReader(socket);

  let timedOut = false;
  let aborted = false;
  const onAbort = (): void => {
    aborted = true;
    const err = fail(`CONNECT ${authority} aborted`);
    reader.fail(err);
    socket.destroy(err);
  };
  options?.signal?.addEventListener('abort', onAbort, { once: true });

  const timer = setTimeout(() => {
    timedOut = true;
    const err = fail(`CONNECT ${authority} timed out`);
    reader.fail(err);
    socket.destroy(err);
  }, timeoutMs);
  timer.unref?.();

  const onError = (err: Error): void => {
    reader.fail(
      aborted
        ? fail(`CONNECT ${authority} aborted`)
        : timedOut
          ? fail(`CONNECT ${authority} timed out`)
          : fail(`unreachable: ${err.message}`, err),
    );
  };
  const onClose = (): void => {
    reader.fail(
      aborted
        ? fail(`CONNECT ${authority} aborted`)
        : timedOut
          ? fail(`CONNECT ${authority} timed out`)
          : fail(`closed the connection during the SOCKS5 handshake`),
    );
  };
  socket.on('error', onError);
  socket.on('close', onClose);

  try {
    await new Promise<void>((resolve, reject) => {
      if (!socket.connecting) { resolve(); return; }
      socket.once('connect', resolve);
      socket.once('error', (err: Error) => reject(fail(`unreachable: ${err.message}`, err)));
      socket.once('close', () => reject(fail('unreachable: connection closed')));
    });

    const methods = proxy.username ? [AUTH_NONE, AUTH_USERPASS] : [AUTH_NONE];
    socket.write(Buffer.from([VERSION, methods.length, ...methods]));
    const greeting = await reader.read(2);
    if (greeting[0] !== VERSION) throw fail(`is not a SOCKS5 proxy (server version 0x${greeting[0].toString(16)})`);
    const method = greeting[1];
    if (method === AUTH_NONE_ACCEPTABLE) {
      throw fail(proxy.username
        ? 'rejected both anonymous and username/password authentication'
        : 'requires authentication but none is configured');
    }

    if (method === AUTH_USERPASS) {
      if (!proxy.username) throw fail('requires username/password authentication but none is configured');
      const user = Buffer.from(proxy.username, 'utf8');
      const pass = Buffer.from(proxy.password ?? '', 'utf8');
      if (user.length > SOCKS5_CREDENTIAL_MAX_BYTES || pass.length > SOCKS5_CREDENTIAL_MAX_BYTES) {
        throw fail(`credentials exceed the RFC 1929 limit of ${SOCKS5_CREDENTIAL_MAX_BYTES} bytes`);
      }
      socket.write(Buffer.concat([
        Buffer.of(USERPASS_SUBNEGOTIATION_VERSION, user.length),
        user,
        Buffer.of(pass.length),
        pass,
      ]));
      const authReply = await reader.read(2);
      if (authReply[0] !== USERPASS_SUBNEGOTIATION_VERSION) {
        throw fail(`returned an unexpected auth subnegotiation version 0x${authReply[0].toString(16).padStart(2, '0')}`);
      }
      if (authReply[1] !== 0x00) throw fail('rejected the username/password credentials');
    } else if (method !== AUTH_NONE) {
      throw fail(`selected unsupported authentication method 0x${method.toString(16).padStart(2, '0')}`);
    }

    const portBytes = Buffer.alloc(2);
    portBytes.writeUInt16BE(destPort);
    socket.write(Buffer.concat([Buffer.of(VERSION, CMD_CONNECT, 0x00), destination, portBytes]));

    const reply = await reader.read(4);
    if (reply[1] !== REP_SUCCEEDED) {
      throw fail(`CONNECT ${authority} failed: ${replyErrorText(reply[1])}`);
    }
    const atyp = reply[3];
    const domainLength = atyp === ATYP_DOMAIN ? (await reader.read(1))[0] : 0;
    const addrLength = boundAddressLength(atyp, domainLength);
    if (addrLength === null) throw fail(`returned an unsupported bound address type 0x${atyp.toString(16)}`);
    await reader.read(addrLength + 2);

    clearTimeout(timer);
    options?.signal?.removeEventListener('abort', onAbort);
    socket.off('error', onError);
    socket.off('close', onClose);
    reader.release();
    return socket;
  } catch (err) {
    clearTimeout(timer);
    options?.signal?.removeEventListener('abort', onAbort);
    socket.off('error', onError);
    socket.off('close', onClose);
    reader.release();
    socket.on('error', () => {});
    socket.destroy();
    throw err instanceof Error ? err : new Error(String(err));
  }
}

export class Socks5HttpsAgent extends HttpsAgent {
  private readonly proxy: OutboundProxyTarget;

  constructor(proxy: OutboundProxyTarget, opts?: AgentOptions) {
    super({ keepAlive: true, ...opts });
    this.proxy = proxy;
  }

  override createConnection(
    options: ClientRequestArgs,
    callback?: (err: Error | null, stream: Duplex) => void,
  ): Duplex | null | undefined {
    if (!callback) throw new Error('Socks5HttpsAgent requires callback-style createConnection');
    const settle = callback as (err: Error | null, stream?: Duplex) => void;
    socks5Connect(this.proxy, options.host ?? 'localhost', Number(options.port) || 443)
      .then((socket) => {
        try {
          const tlsSocket = (HttpsAgent.prototype as unknown as {
            createConnection: (opts: unknown) => Duplex;
          }).createConnection.call(this, { ...options, socket });
          settle(null, tlsSocket);
        } catch (err) {
          socket.destroy();
          settle(err instanceof Error ? err : new Error(String(err)));
        }
      })
      .catch((err: unknown) => settle(err instanceof Error ? err : new Error(String(err))));
    return undefined;
  }
}

export class Socks5HttpAgent extends HttpAgent {
  private readonly proxy: OutboundProxyTarget;

  constructor(proxy: OutboundProxyTarget, opts?: AgentOptions) {
    super({ keepAlive: true, ...opts });
    this.proxy = proxy;
  }

  override createConnection(
    options: ClientRequestArgs,
    callback?: (err: Error | null, stream: Duplex) => void,
  ): Duplex | null | undefined {
    if (!callback) throw new Error('Socks5HttpAgent requires callback-style createConnection');
    const settle = callback as (err: Error | null, stream?: Duplex) => void;
    socks5Connect(this.proxy, options.host ?? 'localhost', Number(options.port) || 80)
      .then((socket) => settle(null, socket))
      .catch((err: unknown) => settle(err instanceof Error ? err : new Error(String(err))));
    return undefined;
  }
}
